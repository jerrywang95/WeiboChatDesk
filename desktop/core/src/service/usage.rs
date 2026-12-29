//! 存储空间：分类统计、可清理计划、持确认凭证的清理。默认拒绝删除。
//!
//! 规则（见 docs/ARCHIVE-AND-HISTORY.md）：
//!   * `media/**`、`favorites/**`、`stickers/**`、数据库、配置、阅读水位、档案等是**归档/个人数据**，永不清理；
//!   * `cache/**` 是唯一可能出现「可再生副本」的位置，并且必须逐件验证：
//!       - `cache/native/<64hex>`、`cache/proxy/<2hex>/<40hex>.*`：只有内容摘要与某份受保护归档原件完全一致
//!         （即只是同一内容的缓存副本）才可清理；未知来源一律「待确认」保留；
//!       - `cache/native/<64hex>.<suffix>`（.mime / .local.jpg / .full.jpg / .mp3 / .upright.mp4）：派生件，
//!         原件存在且可解码 / 本机转换器可用时才算可再生；
//!   * 统计生成短期「清理计划」（绑定账号与清单指纹），清理只处理计划中仍合格的条目，删前在锁内再次核对。
use super::*;
use dedup::{commit_guard, id, plain};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, fs::File, io::Read};

const MAX_HASH: u64 = 256 * 1024 * 1024;
const TEMP_AGE_MS: i64 = 24 * 3600 * 1000;

fn hex_n(s: &str, n: usize) -> bool {
    s.len() == n && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn ext_of(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default()
}
fn kind_of_ext(e: &str) -> &'static str {
    match e {
        "jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp" | "ico" | "svg" | "heic" | "heif"
        | "tif" | "tiff" | "avif" => "image",
        "mp4" | "mov" | "webm" | "m4v" | "avi" | "mkv" | "3gp" | "m2ts" => "video",
        "amr" | "mp3" | "wav" | "ogg" | "m4a" | "flac" | "aac" | "silk" => "audio",
        _ => "file",
    }
}
fn category_for(kind: &str) -> &'static str {
    match kind {
        "image" => "images",
        "video" => "video",
        "audio" => "voice",
        _ => "files",
    }
}
fn walk(p: &Path, depth: u8, visit: &mut impl FnMut(&Path)) {
    if plain(p, false) {
        visit(p);
        return;
    }
    if depth == 0 || !plain(p, true) {
        return;
    }
    if let Ok(rd) = fs::read_dir(p) {
        for ent in rd.flatten() {
            walk(&ent.path(), depth - 1, visit)
        }
    }
}
/// (dev, ino, links, size, mtime_ms)
fn stat(p: &Path) -> Option<(u64, u64, u64, u64, i64)> {
    let f = File::open(p).ok()?;
    let (dev, ino, links) = id(&f).ok()?;
    let m = f.metadata().ok()?;
    let mtime = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    Some((dev, ino, links, m.len(), mtime))
}
fn sha256_file(p: &Path, limit: u64) -> Option<String> {
    let mut f = File::open(p).ok()?;
    if f.metadata().ok()?.len() > limit {
        return None;
    }
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(format!("{:x}", h.finalize()))
}
/// 可以按名字认定为「应用临时残片」的，只限于 cache/native 下的已知临时目录 / 文件；
/// 不再凭任意 `.tmp` 结尾或目录名就删。
fn rel_is_temp(rel: &str) -> bool {
    let Some(name) = rel.strip_prefix("cache/native/") else {
        return false;
    };
    name.starts_with("heic-")
        || name.starts_with(".dedup-")
        || name.contains("/.dedup-")
        || (!name.contains('/') && name.ends_with(".tmp"))
}
/// 实际重建一次到临时目录，产出非空才算「可恢复」——不能只看 ffmpeg -version。
fn verify_rebuild(base: &Path, kind: &str) -> bool {
    let Some(dir) = base.parent() else {
        return false;
    };
    let build = |out: &str, f: &dyn Fn(&Path) -> bool| -> bool {
        let Ok(tmp) = tempfile::tempdir_in(dir) else {
            return false;
        };
        let dst = tmp.path().join(out);
        f(&dst) && dst.metadata().map(|m| m.is_file() && m.len() > 0).unwrap_or(false)
    };
    match kind {
        "jpeg" => {
            if !super::file_media::looks_heif(base).unwrap_or(false) {
                return false;
            }
            build("rebuild.jpg", &|dst| {
                super::file_media::convert_heic(base, dst, dir).is_ok()
            })
        }
        "mp3" => build("rebuild.mp3", &|dst| super::file_media::convert_voice(base, dst).is_ok()),
        "upright" => build("rebuild.mp4", &|dst| super::file_media::convert(base, dst, true).is_ok()),
        _ => false,
    }
}
fn hash_open(f: &mut File) -> Option<String> {
    use std::io::{Read, Seek, SeekFrom};
    f.seek(SeekFrom::Start(0)).ok()?;
    let mut h = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(format!("{:x}", h.finalize()))
}
/// 删除前（资源锁内）重新打开候选文件：身份（dev/ino/links/size/mtime）与**真实字节摘要**都要与计划一致。
/// 同长度、同 mtime 的原地改写也要拦住——不能用统计时缓存的摘要授权删除。
fn verify_candidate_now(path: &Path, dev: u64, ino: u64, links: u64, size: u64, mtime: i64, sha: &str) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let Ok((d, i, l)) = id(&f) else {
        return false;
    };
    let Ok(m) = f.metadata() else {
        return false;
    };
    if (d, i, l) != (dev, ino, links) || m.len() != size || sha.is_empty() {
        return false;
    }
    let mt = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    mt == mtime && hash_open(&mut f).as_deref() == Some(sha)
}
/// 清理目标（归档原件）重新打开核对大小与真实摘要（离线读取要切过去的那份）。
fn verify_target_now(path: &Path, size: u64, sha: &str) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let Ok(m) = f.metadata() else {
        return false;
    };
    m.len() == size && !sha.is_empty() && hash_open(&mut f).as_deref() == Some(sha)
}
/// 归档扩展名 → MIME（登记内容别名时给离线读取用）
fn mime_of_rel(rel: &str) -> &'static str {
    let name = rel.rsplit('/').next().unwrap_or("");
    match ext_of(name).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "heic" | "heif" => "image/heic",
        "avif" => "image/avif",
        "mp4" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "amr" => "audio/amr",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "wav" => "audio/wav",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}
fn inside_cache(rel: &str) -> bool {
    rel.starts_with("cache/") && !rel.split('/').any(|p| p == ".." || p == "." || p.is_empty())
}

/// `cache/native/<64hex>[.<suffix>]` → (base_key, suffix)
fn native_key(rel: &str) -> Option<(&str, &str)> {
    let name = rel.strip_prefix("cache/native/")?;
    if name.contains('/') {
        return None;
    }
    let (base, suffix) = match name.split_once('.') {
        Some((b, s)) => (b, s),
        None => (name, ""),
    };
    hex_n(base, 64).then_some((base, suffix))
}
fn proxy_key(rel: &str) -> bool {
    let rest = match rel.strip_prefix("cache/proxy/") {
        Some(r) => r,
        None => return false,
    };
    let mut parts = rest.split('/');
    let (Some(shard), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let Some((stem, _)) = name.split_once('.') else {
        return false;
    };
    hex_n(shard, 2) && hex_n(stem, 40) && stem.starts_with(shard)
}

const DERIVED_SUFFIX: [&str; 5] = ["mime", "local.jpg", "full.jpg", "mp3", "upright.mp4"];

fn load_asset_cache(conn: &Connection) -> HashMap<String, (String, u64, i64)> {
    let mut m = HashMap::new();
    if let Ok(mut st) =
        conn.prepare("SELECT path,sha256,size,mtime FROM assets WHERE state='ok' AND sha256<>''")
    {
        if let Ok(rows) = st.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, i64>(3)?,
            ))
        }) {
            for (p, sha, size, mt) in rows.flatten() {
                m.insert(p, (sha, size as u64, mt));
            }
        }
    }
    m
}
fn hash_cached(
    p: &Path,
    rel: &str,
    size: u64,
    mtime: i64,
    cache: &HashMap<String, (String, u64, i64)>,
) -> Option<String> {
    if let Some((sha, s, mt)) = cache.get(rel) {
        if *s == size && *mt == mtime && !sha.is_empty() {
            return Some(sha.clone());
        }
    }
    sha256_file(p, MAX_HASH)
}

fn program_dir_usage() -> u64 {
    let mut total = 0u64;
    let mut seen = std::collections::HashSet::new();
    let Ok(exe) = std::env::current_exe() else {
        return 0;
    };
    let Some(dir) = exe
        .parent()
        .filter(|_| exe.file_name().is_some_and(|n| n == "native.exe"))
    else {
        return 0;
    };
    for name in ["native.exe", "WeiboChatDesk.exe", "storage.exe", "runtime", "LICENSE"] {
        walk(&dir.join(name), 10, &mut |p| {
            if let Some((_, ino, _, size, _)) = stat(p) {
                if seen.insert(ino) {
                    total += size
                }
            }
        });
    }
    total
}

/// 被消息 / media_files / 收藏引用的相对路径（这些文件是「正在用」的，不能当缓存清理）。
struct Refs {
    counts: HashMap<String, usize>,
}
impl Refs {
    fn load(conn: &Connection, root: &Path) -> Refs {
        let mut counts: HashMap<String, usize> = HashMap::new();
        for sql in [
            "SELECT COALESCE(media_local_path,'') FROM messages WHERE COALESCE(media_local_path,'')<>''",
            "SELECT COALESCE(local_path,'') FROM media_files WHERE COALESCE(local_path,'')<>''",
        ] {
            if let Ok(mut st) = conn.prepare(sql) {
                if let Ok(rows) = st.query_map([], |r| r.get::<_, String>(0)) {
                    for p in rows.flatten() {
                        *counts
                            .entry(format!("media/{}", p.trim_start_matches(['/', '\\'])))
                            .or_default() += 1;
                    }
                }
            }
        }
        for group in ["favorites", "stickers"] {
            walk(&root.join(group), 4, &mut |p| {
                if let Ok(rel) = p.strip_prefix(root) {
                    *counts
                        .entry(rel.to_string_lossy().replace('\\', "/"))
                        .or_default() += 1;
                }
            });
        }
        Refs { counts }
    }
    fn referenced(&self, rel: &str) -> bool {
        self.counts.contains_key(rel)
    }
}

/// (role, kind)：role ∈ archive | personal | cache
fn classify(rel: &str) -> (&'static str, &'static str) {
    if rel == "messages.db" || rel.starts_with("messages.db-") {
        return ("personal", "database");
    }
    if rel.starts_with("media/") {
        return ("archive", kind_of_ext(&ext_of(rel)));
    }
    if rel.starts_with("favorites/") || rel.starts_with("stickers/") {
        return ("archive", "favorite");
    }
    if rel.starts_with("cache/") {
        if !inside_cache(rel) {
            return ("cache", "other");
        }
        if let Some((_, suffix)) = native_key(rel) {
            return match suffix {
                "" => ("cache", "copy"),
                s if DERIVED_SUFFIX.contains(&s) => ("cache", "derived"),
                _ => ("cache", "other"),
            };
        }
        if proxy_key(rel) {
            return ("cache", "copy");
        }
        return ("cache", "other");
    }
    ("personal", "other")
}

struct Row {
    rel: String,
    path: PathBuf,
    size: u64,
    dev: u64,
    ino: u64,
    links: u64,
    mtime: i64,
    role: &'static str,
    kind: &'static str,
    bytes: u64, // 首次见到该 inode 时的大小（去重后）
}

impl ChatService {
    fn storage_scan(&self) -> Result<Value> {
        let a = self.account.as_ref().ok_or("offline")?;
        let root = &a.root;
        if !plain(root, true) {
            return Err("账号目录不可用".into());
        }
        let mut conn = Connection::open(&self.db)?;
        conn.busy_timeout(std::time::Duration::from_secs(20))?;
        let refs = Refs::load(&conn, root);
        let cache = load_asset_cache(&conn);
        let mut seen: HashMap<(u64, u64), u64> = HashMap::new();
        let mut shared = 0u64;
        let mut rows: Vec<Row> = vec![];
        walk(root, 14, &mut |p| {
            let Ok(rel) = p.strip_prefix(root) else { return };
            let rel = rel.to_string_lossy().replace('\\', "/");
            let Some((dev, ino, links, size, mtime)) = stat(p) else {
                return;
            };
            let (role, kind) = classify(&rel);
            rows.push(Row {
                rel,
                path: p.to_path_buf(),
                size,
                dev,
                ino,
                links,
                mtime,
                role,
                kind,
                bytes: 0,
            });
        });
        // 同一个 inode（硬链接 / 同一物理文件）只计一次：归档与个人数据优先记账，缓存副本记 shared。
        rows.sort_by_key(|r| match r.role {
            "archive" => 0u8,
            "personal" => 1,
            _ => 2,
        });
        for r in &mut rows {
            if seen.contains_key(&(r.dev, r.ino)) {
                shared += r.size;
                r.bytes = 0;
            } else {
                seen.insert((r.dev, r.ino), r.size);
                r.bytes = r.size;
            }
        }
        // 归档原件的摘要集合：用来判断缓存是否只是同一内容的副本
        let mut archive_hashes: std::collections::HashSet<(u64, String)> = Default::default();
        let mut archive_sha: HashMap<String, String> = HashMap::new();
        let mut archive_inodes: std::collections::HashSet<(u64, u64)> = Default::default();
        for r in &rows {
            if r.role == "archive" && r.kind != "favorite" {
                if let Some(sha) = hash_cached(&r.path, &r.rel, r.size, r.mtime, &cache) {
                    archive_hashes.insert((r.size, sha.clone()));
                    archive_inodes.insert((r.dev, r.ino));
                    archive_sha.insert(r.rel.clone(), sha);
                }
            }
        }
        // 归档原件索引：摘要相同 → 一份归档路径（清理副本前登记内容别名时指向它）
        let mut sha_target: HashMap<(u64, String), String> = Default::default();
        for r in &rows {
            if r.role == "archive" && r.kind != "favorite" {
                if let Some(sha) = archive_sha.get(&r.rel) {
                    sha_target.entry((r.size, sha.clone())).or_insert_with(|| r.rel.clone());
                }
            }
        }
        // ── 分类统计 ─────────────────────────────────────────────────
        let mut cats: HashMap<&'static str, u64> = HashMap::new();
        let mut database = 0u64;
        let mut cache_bytes = 0u64; // 可清理候选（可再生副本）
        let mut unknown_bytes = 0u64; // 待确认
        let by_rel: HashMap<&str, &Row> = rows.iter().map(|r| (r.rel.as_str(), r)).collect();
        let mut candidates: Vec<Value> = vec![];
        for r in &rows {
            match r.role {
                "archive" => {
                    let cat = if r.kind == "favorite" {
                        "favorites"
                    } else {
                        category_for(r.kind)
                    };
                    *cats.entry(cat).or_default() += r.bytes;
                }
                "personal" => {
                    if r.kind == "database" {
                        database += r.bytes;
                        *cats.entry("database").or_default() += r.bytes;
                    } else {
                        *cats.entry("other").or_default() += r.bytes;
                    }
                }
                _ => {}
            }
        }
        // 第一遍：内容副本与超龄临时残片。
        // 副本（copy）**仅 SHA 相同不足以证明可读**：要求能证明「原 URL 离线读取可切到归档」——
        // ① cache/native/<64hex> 且找到同大小同摘要的归档原件（清理时登记内容别名 asset_aliases，
        //    离线读同一 URL 时切到那份归档）；② 与归档原件同一个 inode 的硬链接副本（内容仍由
        //    归档路径持有，删除只去掉重复目录项）。两条都不满足的留在「待确认」。
        let mut elig: HashMap<String, (&'static str, String, String, String)> = HashMap::new();
        for r in &rows {
            if r.role != "cache" || refs.referenced(&r.rel) {
                continue;
            }
            match r.kind {
                "copy" => {
                    let Some(sha) = hash_cached(&r.path, &r.rel, r.size, r.mtime, &cache) else {
                        continue;
                    };
                    let is_native_base = native_key(&r.rel).is_some_and(|(_, suf)| suf.is_empty());
                    if is_native_base {
                        if let Some(target) = sha_target.get(&(r.size, sha.clone())) {
                            elig.insert(
                                r.rel.clone(),
                                ("copy", sha.clone(), target.clone(), mime_of_rel(target).to_string()),
                            );
                        }
                    } else if r.links > 1 && archive_inodes.contains(&(r.dev, r.ino)) {
                        elig.insert(r.rel.clone(), ("copy", sha, String::new(), String::new()));
                    }
                }
                "other" => {
                    if rel_is_temp(&r.rel) && now() - r.mtime >= TEMP_AGE_MS {
                        if let Some(sha) = sha256_file(&r.path, 1024 * 1024 * 1024) {
                            elig.insert(r.rel.clone(), ("temp", sha, String::new(), String::new()));
                        }
                    }
                }
                _ => {}
            }
        }
        // 第二遍：派生件。
        // - `.mime` 与原件一组保护：原件可清理（copy）时连带清理（别名里记了 mime），否则不单独删；
        // - local.jpg / full.jpg / mp3 / upright.mp4：只有原件保留且**实际重建成功**才可清理。
        for r in &rows {
            if r.role != "cache" || r.kind != "derived" || refs.referenced(&r.rel) {
                continue;
            }
            // 后缀要用 native_key 的完整后缀（`local.jpg` / `full.jpg` / `upright.mp4`）；
            // 按最后一个点截只剩 jpg/mp4，永远匹配不到派生件 → 漏计可清理空间。
            let Some((base, suffix)) = native_key(&r.rel) else {
                continue;
            };
            let base_rel = format!("cache/native/{base}");
            if suffix == "mime" {
                if elig.contains_key(&base_rel) {
                    if let Some(sha) = sha256_file(&r.path, 1024 * 1024) {
                        elig.insert(r.rel.clone(), ("mime", sha, String::new(), String::new()));
                    }
                }
                continue;
            }
            if elig.contains_key(&base_rel) {
                continue;
            }
            let Some(src) = by_rel.get(base_rel.as_str()) else {
                continue;
            };
            let kind = match suffix {
                "local.jpg" | "full.jpg" => "jpeg",
                "mp3" => "mp3",
                "upright.mp4" => "upright",
                _ => continue,
            };
            if verify_rebuild(&src.path, kind) {
                if let Some(sha) = sha256_file(&r.path, 1024 * 1024 * 1024) {
                    elig.insert(r.rel.clone(), (kind, sha, String::new(), String::new()));
                }
            }
        }
        // 第三遍：汇总（未确认可清理的缓存计入「待确认」）
        for r in &rows {
            if r.role != "cache" {
                continue;
            }
            match elig.get(&r.rel) {
                Some((kind, sha, alias, mime)) => {
                    cache_bytes += r.bytes;
                    candidates.push(json!({
                        "path": r.rel, "size": r.size, "dev": r.dev, "ino": r.ino,
                        "links": r.links, "mtime": r.mtime, "sha256": sha, "kind": kind,
                        "alias": alias, "mime": mime,
                    }));
                }
                None => {
                    unknown_bytes += r.bytes;
                    *cats.entry("unknown").or_default() += r.bytes;
                }
            }
        }
        // ── 可释放估算：只有「本次会移除该 inode 的全部硬链接」才计入字节 ──
        let mut by_inode: HashMap<(u64, u64), (u64, Vec<usize>)> = HashMap::new();
        for (i, c) in candidates.iter().enumerate() {
            let key = (c["dev"].as_u64().unwrap_or(0), c["ino"].as_u64().unwrap_or(0));
            by_inode
                .entry(key)
                .or_insert_with(|| (c["links"].as_u64().unwrap_or(0), vec![]))
                .1
                .push(i);
        }
        let mut reclaim = 0u64;
        for (links, idxs) in by_inode.values() {
            if *links == idxs.len() as u64 {
                for i in idxs {
                    reclaim += candidates[*i]["size"].as_u64().unwrap_or(0);
                }
            }
        }
        // ── 写回 assets（下次复用摘要；也留下核对记录）──
        {
            let tx = conn.transaction()?;
            {
                let mut ins = tx.prepare(
                    "INSERT INTO assets(path,sha256,size,role,kind,dev,ino,links,mtime,state,checked_at) VALUES(?,?,?,?,?,?,?,?,?,'ok',?)
                     ON CONFLICT(path) DO UPDATE SET sha256=excluded.sha256,size=excluded.size,role=excluded.role,kind=excluded.kind,dev=excluded.dev,ino=excluded.ino,links=excluded.links,mtime=excluded.mtime,state='ok',checked_at=excluded.checked_at",
                )?;
                let ts = now();
                for r in &rows {
                    let sha = archive_sha.get(&r.rel).cloned().unwrap_or_default();
                    ins.execute(params![
                        r.rel, sha, r.size as i64, r.role, r.kind, r.dev as i64, r.ino as i64,
                        r.links as i64, r.mtime, ts
                    ])?;
                }
            }
            tx.commit()?;
        }
        // ── 清理计划（绑定账号 + 账号根 + 清单指纹）──
        let fp = format!(
            "{}:{}:{}",
            a.uid,
            root.to_string_lossy().to_lowercase(),
            format!("{:x}", Sha256::digest(Value::Array(candidates.clone()).to_string().as_bytes()))
        );
        let plan_id: String = format!("{:x}", Sha256::digest(format!("{fp}:{}", now()).as_bytes()))
            .chars()
            .take(24)
            .collect();
        {
            let tx = conn.transaction()?;
            tx.execute("UPDATE storage_plans SET status='expired' WHERE status='active'", [])?;
            tx.execute(
                "INSERT OR REPLACE INTO storage_plans(id,created_at,fingerprint,items,bytes,status) VALUES(?,?,?,?,?,'active')",
                params![
                    plan_id,
                    now(),
                    fp,
                    Value::Array(candidates.clone()).to_string(),
                    reclaim as i64
                ],
            )?;
            tx.commit()?;
        }
        let cat = |k: &str| -> u64 { cats.get(k).copied().unwrap_or(0) };
        let program = program_dir_usage();
        let (images, video, voice, files, favorites, other, unknown) = (
            cat("images"),
            cat("video"),
            cat("voice"),
            cat("files"),
            cat("favorites"),
            cat("other"),
            cat("unknown"),
        );
        let media_total = images + video + voice + files;
        Ok(json!({
            // 兼容旧字段：已归档媒体 / 缓存（待确认+可再生）/ 其他 / 可释放
            "program": program,
            "database": database,
            "media": media_total,
            "cache": unknown_bytes + cache_bytes,
            "other": favorites + other,
            "shared": shared,
            "reclaim": reclaim,
            "removed": 0, "freed": 0, "skipped": 0,
            "categories": {
                "program": program, "database": database, "images": images, "video": video,
                "voice": voice, "files": files, "favorites": favorites, "other": other,
                "unknown": unknown, "cache": cache_bytes,
            },
            "plan_id": plan_id,
            "plan_bytes": reclaim,
            "plan_items": candidates.len(),
            "scanned_at": now(),
        }))
    }

    pub(super) fn storage_usage(&self) -> Result<Value> {
        self.storage_scan()
    }

    /// 按计划清理：只处理计划里仍然合格的条目（身份、摘要、引用、原件都要再核一遍）。
    pub(super) fn storage_clean(&self, body: &Value) -> Result<Value> {
        // 清理会删缓存副本 / 新增内容别名：本地画质解析与别名校验缓存整体作废
        self.invalidate_video_cache();
        let a = self.account.as_ref().ok_or("offline")?;
        let root = &a.root;
        let plan_id = body["plan_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 64)
            .ok_or("清理计划已过期，请重新统计")?;
        let conn = Connection::open(&self.db)?;
        conn.busy_timeout(std::time::Duration::from_secs(20))?;
        let row: Option<(String, String, String)> = {
            use rusqlite::OptionalExtension;
            conn.query_row(
                "SELECT fingerprint,items,status FROM storage_plans WHERE id=?",
                [plan_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()?
        };
        let Some((fp, items_json, status)) = row else {
            return Err("清理计划已过期，请重新统计".into());
        };
        let expect_prefix = format!("{}:{}:", a.uid, root.to_string_lossy().to_lowercase());
        if status != "active" || !fp.starts_with(&expect_prefix) {
            return Err("清理计划已过期，请重新统计".into());
        }
        let items: Vec<Value> = serde_json::from_str(&items_json).unwrap_or_default();
        let planned: std::collections::HashSet<&str> =
            items.iter().filter_map(|i| i["path"].as_str()).collect();
        let refs = Refs::load(&conn, root);
        let cache = load_asset_cache(&conn);
        // 当前账号根下的全部文件快照（用来核对身份 / 重新计算摘要）
        let mut by_rel: HashMap<String, (PathBuf, u64, u64, u64, u64, i64)> = HashMap::new();
        walk(root, 14, &mut |p| {
            let Ok(rel) = p.strip_prefix(root) else { return };
            let Some((dev, ino, links, size, mtime)) = stat(p) else {
                return;
            };
            by_rel.insert(
                rel.to_string_lossy().replace('\\', "/"),
                (p.to_path_buf(), dev, ino, links, size, mtime),
            );
        });
        // 重新计算归档摘要（防止统计后原件被替换）
        let mut archive_hashes: std::collections::HashSet<(u64, String)> = Default::default();
        let mut archive_inodes: std::collections::HashSet<(u64, u64)> = Default::default();
        for (rel, (p, dev, ino, _, size, mtime)) in &by_rel {
            if rel.starts_with("media/") || rel.starts_with("favorites/") || rel.starts_with("stickers/") {
                if let Some(sha) = hash_cached(p, rel, *size, *mtime, &cache) {
                    archive_hashes.insert((*size, sha));
                    archive_inodes.insert((*dev, *ino));
                }
            }
        }
        let (mut removed, mut freed, mut skipped, mut failed) = (0u64, 0u64, 0u64, 0u64);
        // 先处理副本（登记别名），再处理 .mime（依赖原件已删），最后才是其余派生件
        let mut order: Vec<usize> = (0..items.len()).collect();
        order.sort_by_key(|i| match items[*i]["kind"].as_str().unwrap_or("") {
            "copy" => 0u8,
            "mime" => 1,
            _ => 2,
        });
        for idx in order {
            let item = &items[idx];
            let rel = item["path"].as_str().unwrap_or("");
            if !inside_cache(rel) {
                skipped += 1;
                continue;
            }
            let Some((path, dev, ino, links, cur_size, cur_mtime)) = by_rel.get(rel) else {
                skipped += 1;
                continue;
            };
            let same = item["ino"].as_u64() == Some(*ino)
                && item["dev"].as_u64() == Some(*dev)
                && item["links"].as_u64() == Some(*links)
                && item["size"].as_u64() == Some(*cur_size)
                && item["mtime"].as_i64() == Some(*cur_mtime);
            if !same || refs.referenced(rel) {
                skipped += 1;
                continue;
            }
            // 与下载 / 解码共用同一把资源锁（cache/native/<key> 的 key 就是 64hex 文件名）
            let lock_key = native_key(rel).map(|(k, _)| k.to_string());
            let flight = lock_key.as_deref().map(|k| a.flights.get(k));
            let guard = match &flight {
                Some(l) => match l.try_lock() {
                    Ok(g) => Some(g),
                    Err(_) => {
                        skipped += 1;
                        continue;
                    }
                },
                None => None,
            };
            let kind = item["kind"].as_str().unwrap_or("");
            // 派生件的原件必须仍然存在，且不在本次计划里（否则删了就没法重建）
            let source_ok = || -> bool {
                native_key(rel)
                    .map(|(b, _)| format!("cache/native/{b}"))
                    .is_some_and(|b| !planned.contains(b.as_str()) && by_rel.contains_key(&b))
            };
            let sha = item["sha256"].as_str().unwrap_or("");
            // ① 资源锁内（同一 key 的写入 / 下载 / 解码都被挡住）重新打开候选核对身份 + 真实字节摘要；
            //    读盘与重建都在全局提交锁之外做，避免长时间持锁。
            let self_ok = plain(&root.join("cache"), true)
                && path.parent().is_some_and(|p| plain(p, true))
                && plain(path, false)
                && verify_candidate_now(path, *dev, *ino, *links, *cur_size, *cur_mtime, sha);
            // ② 各类额外条件
            let extra_ok = self_ok
                && match kind {
                    "copy" => {
                        if let Some(trel) = item["alias"].as_str().filter(|s| !s.is_empty()) {
                            // 原 URL 离线读取要能切到归档：目标同样重新打开核对大小与真实摘要
                            let tp = root.join(trel);
                            plain(&tp, false) && verify_target_now(&tp, *cur_size, sha)
                        } else {
                            *links > 1 && archive_inodes.contains(&(*dev, *ino))
                        }
                    }
                    "mime" => {
                        // 与原始响应一组：只有原件在本次计划里且已经删掉、别名已登记，才连带删 .mime
                        native_key(rel).is_some_and(|(b, _)| {
                            let base_rel = format!("cache/native/{b}");
                            let gone = !root.join(&base_rel).exists();
                            let alias_ok: i64 = conn
                                .query_row(
                                    "SELECT COUNT(*) FROM asset_aliases WHERE key=?",
                                    [b],
                                    |r| r.get(0),
                                )
                                .unwrap_or(0);
                            planned.contains(base_rel.as_str()) && gone && alias_ok == 1
                        })
                    }
                    "jpeg" | "mp3" | "upright" => {
                        source_ok()
                            && native_key(rel)
                                .and_then(|(b, _)| by_rel.get(format!("cache/native/{b}").as_str()))
                                .is_some_and(|(bp, ..)| verify_rebuild(bp, kind))
                    }
                    "temp" => now() - cur_mtime >= TEMP_AGE_MS && rel_is_temp(rel),
                    _ => false,
                };
            if !extra_ok {
                // 文件已变 / 无法确认稳定 → 跳过：不更新别名、不连带删除 .mime
                skipped += 1;
                drop(guard);
                continue;
            }
            // ③ 只在真正动手前才拿全局提交锁；锁内只做快速身份复核 + 别名登记 + 删除
            let _commit = commit_guard();
            let still = plain(path, false)
                && stat(path).is_some_and(|s| {
                    s.0 == *dev && s.1 == *ino && s.2 == *links && s.3 == *cur_size && s.4 == *cur_mtime
                });
            if !still {
                skipped += 1;
                drop(guard);
                continue;
            }
            if kind == "copy" {
                if let Some(trel) = item["alias"].as_str().filter(|s| !s.is_empty()) {
                    // 先登记内容别名（key → 归档原件），再删副本：离线读同一 URL 时才能切过去
                    let b = native_key(rel).map(|(b, _)| b).unwrap_or("");
                    if conn
                        .execute(
                            "INSERT OR REPLACE INTO asset_aliases(key,path,mime,sha256,size,created_at) VALUES(?,?,?,?,?,?)",
                            params![
                                b,
                                trel,
                                item["mime"].as_str().unwrap_or(""),
                                sha,
                                *cur_size as i64,
                                now()
                            ],
                        )
                        .is_err()
                    {
                        skipped += 1;
                        drop(guard);
                        continue;
                    }
                }
            }
            match fs::remove_file(path) {
                Ok(()) => {
                    removed += 1;
                    if *links == 1 {
                        freed += *cur_size;
                    }
                }
                Err(_) => failed += 1,
            }
            drop(guard);
        }
        let _ = conn.execute("UPDATE storage_plans SET status='done' WHERE id=?", [plan_id]);
        Ok(json!({
            "ok": true, "removed": removed, "freed": freed, "skipped": skipped, "failed": failed,
            "plan_id": plan_id,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(home: &Path, uid: i64) -> ChatService {
        ChatService::enter(
            home,
            json!({"action":"enter","uid":uid.to_string(),"name":"甲","cookie":"private-fake-ticket",
                "picked":[{"id":"101","name":"一群"},{"id":"102","name":"二群"}],
                "joined":[{"id":"101","name":"一群"},{"id":"102","name":"二群"}]}),
            tokio::sync::broadcast::channel(32).0,
        )
        .unwrap()
    }
    fn put(root: &Path, rel: &str, bytes: &[u8]) -> PathBuf {
        let p = root.join(rel);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(&p, bytes).unwrap();
        p
    }
    const PNG: &[u8] = b"\x89PNG\r\n\x1a\narchive-original";
    /// 真实可解码的小视频（64x64 / 1s / H.264 / faststart，2.8KB；由 ffmpeg 生成后入库）
    const TINY_MP4: &[u8] = include_bytes!("../../tests/fixtures/tiny.mp4");
    const PNG2: &[u8] = b"\x89PNG\r\n\x1a\nsecond-original";
    const KEY: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

    fn cand_paths(d: &ChatService, plan_id: &str) -> Vec<String> {
        let conn = Connection::open(&d.db).unwrap();
        let s: String = conn
            .query_row("SELECT items FROM storage_plans WHERE id=?", [plan_id], |r| r.get(0))
            .unwrap();
        let v: Value = serde_json::from_str(&s).unwrap();
        v.as_array().unwrap().iter().map(|c| c["path"].as_str().unwrap().to_string()).collect()
    }

    #[test]
    fn only_verified_derived_copies_are_reclaimable() {
        // S01：cache 里唯一的图片（无归档原件）→ 待确认，保留
        // S03：受保护原图 + 与它硬链接的缓存副本 + 独立可重建转码 + 未分类旧文件
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let root = d.account.as_ref().unwrap().root.clone();
        let media = put(&root, "media/101/orig.png", PNG);
        let cached = root.join("cache/proxy/ab/ab00000000000000000000000000000000000000.jpg");
        fs::create_dir_all(cached.parent().unwrap()).unwrap();
        fs::hard_link(&media, &cached).unwrap();
        let orphan = put(&root, "cache/native/aaaa", PNG2); // 旧的低清图，没有归档原件
        let old_junk = put(&root, "cache/legacy.bin", b"unclassified-legacy");
        let raw = put(&root, &format!("cache/native/{KEY}"), b"AMRBYTES");
        let mp3 = put(&root, &format!("cache/native/{KEY}.mp3"), b"MP3BYTES");
        let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let id = info["plan_id"].as_str().unwrap().to_string();
        let paths = cand_paths(&d, &id);
        let rel = |p: &Path| p.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        assert!(!paths.contains(&rel(&orphan)), "唯一缓存副本必须保留（待确认）");
        assert!(!paths.contains(&rel(&old_junk)));
        assert!(paths.contains(&rel(&cached)), "与归档原件同内容的缓存副本可清理");
        assert!(!paths.contains(&rel(&raw)), "原始响应缓存本身不清理");
        assert!(
            !paths.contains(&rel(&mp3)),
            "只看 ffmpeg -version 不够：源不是真 AMR、实际重建失败 → .mp3 保留（待确认）"
        );
        // 可释放字节不含硬链接副本（links=2 → 删了也不释放空间）；唯一可清理的是硬链接副本，释放 0
        assert_eq!(info["reclaim"].as_u64().unwrap(), 0);
        // 清理后：硬链接副本删了，原件内容不变；未分类与唯一副本保留
        let res = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":d.account.as_ref().unwrap().cred,"plan_id":id}))
            .unwrap();
        assert!(res["removed"].as_u64().unwrap() >= 1);
        assert!(!cached.exists());
        assert_eq!(fs::read(&media).unwrap(), PNG);
        assert!(orphan.exists());
        assert!(old_junk.exists());
        assert!(raw.exists());
        // 计划只能确认一次
        assert!(d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":d.account.as_ref().unwrap().cred,"plan_id":id}))
            .is_err());
    }

    #[test]
    fn classification_counts_protected_data_and_legacy_route_is_disabled() {
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 78);
        let root = d.account.as_ref().unwrap().root.clone();
        put(&root, "media/101/pic.jpg", PNG);
        put(&root, "media/files/报告.pdf", b"%PDF-1.4 test file content");
        put(&root, "favorites/blobs/fav.png", PNG2);
        put(&root, "profiles/123.md", b"# profile");
        let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let c = &info["categories"];
        assert_eq!(c["database"].as_u64().unwrap(), info["database"].as_u64().unwrap());
        assert!(c["images"].as_u64().unwrap() >= PNG.len() as u64);
        assert!(c["files"].as_u64().unwrap() >= 20);
        assert!(c["favorites"].as_u64().unwrap() >= PNG2.len() as u64);
        assert_eq!(info["reclaim"].as_u64().unwrap(), 0, "没有可验证的派生副本时不得报告可释放");
        // 旧清理接口必须拒绝（旧客户端只传 confirm 不得直接删除）
        assert!(d.api("storage/clear-cache", Params::new(), json!({"confirm":true,"sess":d.account.as_ref().unwrap().cred})).is_err());
        assert!(root.join("media/101/pic.jpg").exists());
        let id = info["plan_id"].as_str().unwrap();
        assert!(d.api("storage/clean", Params::new(), json!({"confirm":true,"sess":"wrong","plan_id":id})).is_err());
        assert!(d.api("storage/clean", Params::new(), json!({"confirm":false,"sess":d.account.as_ref().unwrap().cred,"plan_id":id})).is_err());
    }

    #[test]
    fn stale_plan_and_changed_files_are_skipped() {
        // S04：统计后归档原件被同大小文件替换 → 副本核对不上（摘要变了）→ 跳过
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 79);
        let root = d.account.as_ref().unwrap().root.clone();
        let orig = put(&root, "media/101/orig.jpg", PNG);
        let rel_copy = format!("cache/native/{KEY}");
        let copy = put(&root, &rel_copy, PNG);
        let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let id = info["plan_id"].as_str().unwrap().to_string();
        assert_eq!(info["reclaim"].as_u64().unwrap(), PNG.len() as u64, "同内容副本可清理（清理时登记内容别名）");
        fs::write(&orig, b"\x89PNG\r\n\x1a\narchive-replaced").unwrap();
        let res = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":d.account.as_ref().unwrap().cred,"plan_id":id}))
            .unwrap();
        assert_eq!(res["removed"].as_u64().unwrap(), 0);
        assert_eq!(res["skipped"].as_u64().unwrap(), 1);
        assert!(copy.exists());
        assert_eq!(
            Connection::open(&d.db).unwrap().query_row::<i64, _, _>("SELECT COUNT(*) FROM asset_aliases", [], |r| r.get(0)).unwrap(),
            0,
            "核对失败时不能登记别名"
        );
        // 把原件恢复成与副本一致的内容 → 重新统计 → 这次能清理，别名指向归档、离线读仍可用
        fs::write(&orig, PNG).unwrap();
        let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let id = info["plan_id"].as_str().unwrap().to_string();
        let res = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":d.account.as_ref().unwrap().cred,"plan_id":id}))
            .unwrap();
        assert_eq!(res["removed"].as_u64().unwrap(), 1);
        assert!(!copy.exists());
        assert_eq!(
            Connection::open(&d.db).unwrap().query_row::<String, _, _>("SELECT path FROM asset_aliases WHERE key=?", [KEY], |r| r.get(0)).unwrap(),
            "media/101/orig.jpg"
        );
        assert!(d.api("storage/clean", Params::new(), json!({"confirm":true,"sess":d.account.as_ref().unwrap().cred,"plan_id":"deadbeef"})).is_err());
    }

    #[test]
    fn qa064_offline_after_clear() {
        // QA-064 P0：唯一的缓存配图（无归档原件）+ .mime；清理不得把 .mime 单独删掉导致离线打不开
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let url = "https://wx4.sinaimg.cn/large/test.png";
        let key = format!("{:x}", Sha256::digest(url.as_bytes()));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(3, 3).write_to(&mut out, image::ImageFormat::Png).unwrap();
        put(&a.root, &format!("cache/native/{key}"), &out.into_inner());
        put(&a.root, &format!("cache/native/{key}.mime"), b"image/png");
        assert!(a.flights.mock.set(Box::new(|_| Err("offline".into()))).is_ok());
        let q = Params::from([("u".to_string(), url.to_string())]);
        assert_eq!(d.media("proxy", &q, "").unwrap().status(), 200);
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let paths = cand_paths(&d, plan["plan_id"].as_str().unwrap());
        assert!(paths.is_empty(), "唯一可读的缓存配图（含 .mime）不在清理计划里：{:?}", paths);
        d.api("storage/clean", Params::new(), json!({"confirm":true,"sess":a.cred,"plan_id":plan["plan_id"]})).unwrap();
        assert_eq!(d.media("proxy", &q, "").unwrap().status(), 200, "清理后同一请求离线仍可读");
    }

    #[test]
    fn copy_clean_registers_alias_and_offline_url_keeps_working() {
        // 「已归档同内容、不同地址」：缓存副本清理前登记内容别名 → 原 URL 离线读取切到归档
        use sha2::{Digest, Sha256};
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 76);
        let a = d.account.as_ref().unwrap();
        let url = "https://wx3.sinaimg.cn/large/card.png";
        let key = format!("{:x}", Sha256::digest(url.as_bytes()));
        let orig = put(&a.root, "media/101/archived.png", PNG);
        put(&a.root, &format!("cache/native/{key}"), PNG);
        put(&a.root, &format!("cache/native/{key}.mime"), b"image/png");
        assert!(a.flights.mock.set(Box::new(|_| Err("offline".into()))).is_ok());
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let paths = cand_paths(&d, plan["plan_id"].as_str().unwrap());
        assert!(paths.contains(&format!("cache/native/{key}")), "副本可清理：{:?}", paths);
        assert!(paths.contains(&format!("cache/native/{key}.mime")), "同组的 .mime 连带清理：{:?}", paths);
        let res = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":a.cred,"plan_id":plan["plan_id"]}))
            .unwrap();
        assert_eq!(res["removed"].as_u64().unwrap(), 2, "副本 + .mime 一起删");
        assert!(orig.exists());
        let q = Params::from([("u".to_string(), url.to_string())]);
        assert_eq!(d.media("proxy", &q, "").unwrap().status(), 200, "清理后原 URL 离线读取切到归档（别名）");
        assert_eq!(fs::read(&orig).unwrap(), PNG, "原件摘要不变");
    }

    #[test]
    fn qa064_only_copy_after_same_metadata_edit() {
        // QA-064 round2 P0：统计后缓存被原地改写（等长、恢复 mtime、身份不变）→ 删除前重算真实摘要必须拦住
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let data = b"first-version";
        let unique = b"other-version";
        assert_eq!(data.len(), unique.len());
        put(&a.root, "media/101/a.jpg", data);
        let path = put(&a.root, &format!("cache/native/{KEY}"), data);
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let before = stat(&path).unwrap();
        let modified = path.metadata().unwrap().modified().unwrap();
        fs::write(&path, unique).unwrap();
        File::options().write(true).open(&path).unwrap().set_modified(modified).unwrap();
        assert_eq!(stat(&path).unwrap(), before, "身份 / 大小 / 链接数 / mtime 全一致");
        let result = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":a.cred,"plan_id":plan["plan_id"]}))
            .unwrap();
        assert_eq!(result["removed"].as_u64().unwrap(), 0, "真实字节已变 → 不得删除：{}", result);
        assert_eq!(result["skipped"].as_u64().unwrap(), 1);
        assert_eq!(fs::read(&path).ok().as_deref(), Some(unique.as_slice()), "新的唯一内容必须保留");
        let n: i64 = Connection::open(&d.db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM asset_aliases", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 0, "跳过的副本不能登记别名");
    }

    #[test]
    fn qa064_direct_video_offline() {
        // QA-064 round2 P0：直链视频清理副本后，断网时 Range 读取仍能经内容别名从归档供给
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        // 离线哨兵：该域名被本地拒绝，绝不会真的发请求
        let url = "https://offline.invalid/clip.mp4";
        let key = format!("{:x}", Sha256::digest(url.as_bytes()));
        let bytes = b"\0\0\0\x18ftypmp42\0\0\0\0mp42isom";
        let orig = put(&a.root, "media/101/clip.mp4", bytes);
        put(&a.root, &format!("cache/native/{key}"), bytes);
        put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
        let q = Params::from([("u".to_string(), url.to_string())]);
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206);
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let result = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":a.cred,"plan_id":plan["plan_id"]}))
            .unwrap();
        assert_eq!(result["removed"].as_u64().unwrap(), 2, "副本 + .mime 一起清理：{}", result);
        assert!(orig.exists(), "归档仍在");
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206, "清理后同请求离线 206（别名切到归档）");
    }


    #[test]
    fn qa064_real_video_ranges_and_oid_offline() {
        // QA-064 round2 P0 验收延伸：真实可解码的本地视频；断网后直链 / Range / oid 都能经内容别名从归档读
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 75);
        let a = d.account.as_ref().unwrap();
        let bytes = TINY_MP4.to_vec();
        assert!(bytes.len() > 1000 && bytes.get(4..8) == Some(&b"ftyp"[..]), "真实 mp4 夹具：{} 字节", bytes.len());
        let url = "https://offline.invalid/clip.mp4";
        let key = format!("{:x}", Sha256::digest(url.as_bytes()));
        put(&a.root, "media/101/clip.mp4", &bytes);
        put(&a.root, &format!("cache/native/{key}"), &bytes);
        put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
        // oid 来源映射（oid → 画质 / cache_id / 实际源 URL）+ 另一份同内容副本
        let cid = "777-hd";
        let okey = format!("{:x}", Sha256::digest(cid.as_bytes()));
        put(&a.root, &format!("cache/native/{okey}"), &bytes);
        put(&a.root, &format!("cache/native/{okey}.mime"), b"video/mp4");
        Connection::open(&d.db)
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO video_sources(oid,quality,cache_id,url,created_at) VALUES('777','hd',?,'https://offline.invalid/oid.mp4',0)",
                rusqlite::params![cid],
            )
            .unwrap();
        let q = Params::from([("u".to_string(), url.to_string())]);
        let qo = Params::from([("oid".to_string(), "777".to_string())]);
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206);
        assert_eq!(d.media("video", &q, "bytes=500-599").unwrap().status(), 206);
        assert_eq!(d.media("video", &qo, "bytes=0-9").unwrap().status(), 206, "oid 先走本地来源映射");
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let result = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":a.cred,"plan_id":plan["plan_id"]}))
            .unwrap();
        assert!(result["removed"].as_u64().unwrap() >= 4, "两份副本 + 两个 .mime：{}", result);
        // 断网（offline.invalid 被本地拒绝）：直链 / 中段 Range / oid 全部还能从归档读
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206, "直链离线 Range");
        assert_eq!(d.media("video", &q, "bytes=500-599").unwrap().status(), 206, "直链离线中段 Range");
        assert_eq!(d.media("video", &qo, "bytes=0-9").unwrap().status(), 206, "oid 离线（来源映射 + 内容别名）");
    }


    #[test]
    fn qa064_other_quality_offline() {
        // QA-064 round3：同一 oid 多个画质各存一条映射（(oid,quality) 联合主键），离线指定/默认画质都能本地命中
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let oid = "1034:123456789";
        let bytes = b"\0\0\0\x18ftypmp42\0\0\0\0mp42isom";
        {
            let db = Connection::open(&d.db).unwrap();
            for quality in ["720p", "1080p"] {
                let cid = format!("{oid}-{quality}");
                let key = format!("{:x}", Sha256::digest(cid.as_bytes()));
                put(&a.root, &format!("cache/native/{key}"), bytes);
                put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
                db.execute(
                    "INSERT OR REPLACE INTO video_sources(oid,quality,cache_id,url,duration,created_at) VALUES(?,?,?,'https://offline.invalid/oid.mp4',12,0)",
                    rusqlite::params![oid, quality, cid],
                )
                .unwrap();
            }
        }
        let n: i64 = Connection::open(&d.db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM video_sources WHERE oid=?", [oid], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2, "两档画质各保留一条映射（旧实现会互相覆盖）");
        for quality in ["1080p", "720p"] {
            let q = Params::from([("oid".to_string(), oid.to_string()), ("q".to_string(), quality.to_string())]);
            assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206, "{quality} 离线命中");
        }
        // 默认画质（不带 q）：本地有任一画质可用就直接用，不联网
        let qd = Params::from([("oid".to_string(), oid.to_string())]);
        assert_eq!(d.media("video", &qd, "bytes=0-9").unwrap().status(), 206, "默认画质离线命中本地版本");
    }

    #[test]
    fn qa064_expired_source_retries_metadata() {
        // QA-064 round3：映射在但本地文件没了 / 映射过期 → 不用旧 URL 直接联网，而是重取元信息
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let oid = "1034:123456789";
        Connection::open(&d.db)
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO video_sources(oid,quality,cache_id,url,duration,created_at) VALUES(?,'720p','1034:123456789-720p','https://offline.invalid/expired',0,0)",
                [oid],
            )
            .unwrap();
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        let reason = d.media("video", &q, "bytes=0-9").unwrap_err().to_string();
        assert_eq!(reason, "mock offline metadata request", "缺本地文件时进入元信息刷新（而不是拿旧 URL 去联网）");
    }

    #[test]
    fn qa064_broken_or_missing_source_derived_is_kept() {
        // 低优先级：派生件后缀要识别完整后缀；原件缺失或重建失败必须保留
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 78);
        let a = d.account.as_ref().unwrap();
        // 原件不是 HEIC → convert_heic 必失败 → .local.jpg / .full.jpg 保留
        put(&a.root, &format!("cache/native/{KEY}"), PNG);
        put(&a.root, &format!("cache/native/{KEY}.local.jpg"), b"jpegbytes");
        put(&a.root, &format!("cache/native/{KEY}.full.jpg"), b"jpegbytes");
        // 原件缺失（只有派生件）→ 保留
        let orphan = format!("cache/native/{}.mp3", KEY.replace('0', "9"));
        put(&a.root, &orphan, b"mp3bytes");
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let paths = cand_paths(&d, plan["plan_id"].as_str().unwrap());
        assert!(paths.is_empty(), "重建失败 / 原件缺失的派生件不得进计划：{:?}", paths);
    }

    #[test]
    fn qa064_upright_derived_is_cleaned_when_rebuild_verified() {
        // 完整后缀 `upright.mp4` 被识别；原件保留且实际重建成功 → 可清理
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 79);
        let a = d.account.as_ref().unwrap();
        let bytes = TINY_MP4.to_vec();
        put(&a.root, &format!("cache/native/{KEY}"), &bytes);
        let derived = put(&a.root, &format!("cache/native/{KEY}.upright.mp4"), &bytes);
        let plan = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        let paths = cand_paths(&d, plan["plan_id"].as_str().unwrap());
        assert!(paths.contains(&format!("cache/native/{KEY}.upright.mp4")), "upright.mp4 派生件应可清理：{:?}", paths);
        assert!(!paths.contains(&format!("cache/native/{KEY}")), "原件本身保留");
        let _ = derived;
        let result = d
            .api("storage/clean", Params::new(), json!({"confirm":true,"sess":a.cred,"plan_id":plan["plan_id"]}))
            .unwrap();
        assert!(result["removed"].as_u64().unwrap() >= 1, "{}", result);
        assert!(!a.root.join(format!("cache/native/{KEY}.upright.mp4")).exists(), "派生件已清");
        assert!(a.root.join(format!("cache/native/{KEY}")).exists(), "原件还在");
    }


    #[test]
    fn qa064_legacy_no_mapping() {
        // QA-064 round4：旧版（0.6.3）按 sha256(oid-画质) 存文件但无 video_sources 映射 → 仍能离线读，命中补索引
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let oid = "1034:123456789";
        for quality in ["720p", "1080p"] {
            let cid = format!("{oid}-{quality}");
            let key = format!("{:x}", Sha256::digest(cid.as_bytes()));
            put(&a.root, &format!("cache/native/{key}"), TINY_MP4);
            put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
        }
        let n0: i64 = Connection::open(&d.db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM video_sources WHERE oid=?", [oid], |r| r.get(0))
            .unwrap();
        assert_eq!(n0, 0, "前提：没有任何映射记录");
        for quality in ["1080p", "720p"] {
            let q = Params::from([("oid".to_string(), oid.to_string()), ("q".to_string(), quality.to_string())]);
            let response = d.media("video", &q, "bytes=0-9");
            assert_eq!(response.unwrap().status(), 206, "{quality} 旧缓存离线命中");
        }
        // 默认画质（不带 q）也能从旧缓存里选出一档本地可播的
        let qd = Params::from([("oid".to_string(), oid.to_string())]);
        assert_eq!(d.media("video", &qd, "bytes=0-9").unwrap().status(), 206, "默认画质命中旧缓存");
        let n: i64 = Connection::open(&d.db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM video_sources WHERE oid=?", [oid], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 2, "命中后补了索引（两档各一行）");
        // 离线画质菜单：断网（mock 元信息请求失败）仍返回两档本地可用画质，default 与实际播放一致
        let info = d.api("videoinfo", qd, Value::Null).unwrap();
        assert_eq!(info["qualities"].as_array().unwrap().len(), 2, "{}", info);
        assert_eq!(info["default"].as_str(), Some("720p"), "初始标签 = 实际默认播放档：{}", info);
    }

    #[test]
    fn qa064_legacy_picker() {
        // QA-064 round4：有映射时离线画质菜单与默认档保持一致；默认档优先 720p
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let oid = "1034:123456789";
        {
            let db = Connection::open(&d.db).unwrap();
            for quality in ["1080p", "720p"] {
                let cid = format!("{oid}-{quality}");
                let key = format!("{:x}", Sha256::digest(cid.as_bytes()));
                put(&a.root, &format!("cache/native/{key}"), TINY_MP4);
                put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
                db.execute(
                    "INSERT OR REPLACE INTO video_sources(oid,quality,cache_id,url,duration,created_at) VALUES(?,?,?,'https://offline.invalid/oid.mp4',12,0)",
                    rusqlite::params![oid, quality, cid],
                )
                .unwrap();
            }
        }
        for quality in ["1080p", "720p"] {
            let q = Params::from([("oid".to_string(), oid.to_string()), ("q".to_string(), quality.to_string())]);
            assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206, "{quality} 离线命中");
        }
        let qd = Params::from([("oid".to_string(), oid.to_string())]);
        assert_eq!(d.media("video", &qd, "bytes=0-9").unwrap().status(), 206, "默认画质离线命中本地版本");
        let info = d.api("videoinfo", qd, Value::Null).unwrap();
        assert_eq!(info["qualities"].as_array().unwrap().len(), 2, "{}", info);
        let default = info["default"].as_str().unwrap().to_string();
        assert!(info["qualities"].as_array().unwrap().iter().any(|q| q.as_str() == Some(default.as_str())), "default 在列表里");
        assert_eq!(default, "720p", "默认档优先 720p，且与无 q 请求实际播放一致：{}", info);
    }


    #[test]
    fn qa064_videoinfo_uncached_uses_remote() {
        // QA-064 round4：没有任何本地版本的视频 → videoinfo 走远端查询（去掉 urls，只给画质/默认档/时长）
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let q = Params::from([("oid".to_string(), "1034:000000002".to_string())]);
        let info = d.api("videoinfo", q, Value::Null).unwrap();
        assert_eq!(info["ok"].as_bool(), Some(true));
        assert_eq!(info["qualities"].as_array().unwrap().len(), 2, "远端画质列表：{}", info);
        assert_eq!(info["default"].as_str(), Some("720p"));
        assert_eq!(info["duration"].as_f64(), Some(15.0));
        assert!(info.get("urls").is_none(), "不暴露直链：{}", info);
        // 远端不可达且无本地版本 → 原样报错（mock 桩）
        let q2 = Params::from([("oid".to_string(), "1034:123456789".to_string())]);
        let err = d.api("videoinfo", q2, Value::Null).unwrap_err().to_string();
        assert_eq!(err, "mock offline metadata request");
    }

    #[test]
    fn qa064_videoinfo_merges_remote_with_local() {
        // 本地只有 480p 旧缓存（无映射）+ 远端有 720p/1080p → 菜单合并三档；初始标签 = 实际默认播放档（本地 480p）
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let oid = "1034:000000002";
        let cid = format!("{oid}-480p");
        let key = format!("{:x}", Sha256::digest(cid.as_bytes()));
        put(&a.root, &format!("cache/native/{key}"), TINY_MP4);
        put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        let info = d.api("videoinfo", q.clone(), Value::Null).unwrap();
        let qs: Vec<String> = info["qualities"].as_array().unwrap().iter().filter_map(|v| v.as_str().map(str::to_owned)).collect();
        assert_eq!(qs, vec!["480p", "720p", "1080p"], "本地档 + 远端档合并排序：{}", info);
        assert_eq!(info["default"].as_str(), Some("480p"), "初始标签 = 本地实际默认播放档：{}", info);
        assert_eq!(info["title"].as_str(), Some("远端标题"), "联网时保留远端元信息");
        // 实际不带 q 的播放也选 480p 旧缓存（本地优先），与标签一致
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206);
        let rows: Vec<(String, String)> = {
            let c = Connection::open(&d.db).unwrap();
            let mut st = c.prepare("SELECT quality,cache_id FROM video_sources WHERE oid=? ORDER BY quality").unwrap();
            let v = st.query_map([oid], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().flatten().collect();
            v
        };
        assert_eq!(rows, vec![("480p".to_string(), cid)], "旧缓存命中后补了一条 480p 索引");
    }


    fn seed_qa5(d: &ChatService, quality: &str, longer: bool) {
        let a = d.account.as_ref().unwrap();
        let key = format!("{:x}", Sha256::digest(format!("1034:123456789-{quality}").as_bytes()));
        let mut mp4 = TINY_MP4.to_vec();
        if longer {
            mp4.extend_from_slice(b"\0\0\0\x08free");
        }
        put(&a.root, &format!("cache/native/{key}"), &mp4);
        put(&a.root, &format!("cache/native/{key}.mime"), b"video/mp4");
    }

    #[test]
    fn qa5_unknown_label_q0_offline() {
        // QA-064 round5：旧版未知标签（q0）无索引 → 默认播放 / 菜单 / 显式 q 都从旧键发现
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        seed_qa5(&d, "q0", false);
        let q = Params::from([("oid".to_string(), "1034:123456789".to_string())]);
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206, "默认播放发现 q0");
        let menu = d.api("videoinfo", q.clone(), Value::Null).unwrap();
        assert_eq!(menu["default"].as_str(), Some("q0"), "菜单默认档 = q0：{}", menu);
        assert_eq!(menu["qualities"], json!(["q0"]), "菜单列出旧版未知档：{}", menu);
        let mut explicit = q.clone();
        explicit.insert("q".to_string(), "q0".to_string());
        assert_eq!(d.media("video", &explicit, "bytes=0-9").unwrap().status(), 206, "显式 q0");
        let n: i64 = Connection::open(&d.db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM video_sources WHERE oid='1034:123456789' AND quality='q0'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(n, 1, "发现后补了 q0 索引");
    }

    #[test]
    fn qa5_partial_index_order_independent() {
        // QA-064 round5：先索引一档再请求另一档（部分索引）→ 默认播放与菜单默认档必须一致，
        // 且与请求顺序无关（全量枚举 + 统一优先级，一次解析把两档都补进索引）。
        for explicit_first in [true, false] {
            let tmp = tempfile::tempdir().unwrap();
            let d = session(tmp.path(), 77);
            seed_qa5(&d, "1080p", true);   // 2816 字节
            seed_qa5(&d, "720p", false);   // 2808 字节
            let q = Params::from([("oid".to_string(), "1034:123456789".to_string())]);
            let mut explicit = q.clone();
            explicit.insert("q".to_string(), "1080p".to_string());
            if explicit_first {
                assert_eq!(d.media("video", &explicit, "bytes=0-9").unwrap().status(), 206);
            }
            let actual = d.media("video", &q, "bytes=0-9").unwrap();
            let menu = d.api("videoinfo", q.clone(), Value::Null).unwrap();
            let default = menu["default"].as_str().unwrap().to_string();
            explicit.insert("q".to_string(), default.clone());
            let indicated = d.media("video", &explicit, "bytes=0-9").unwrap();
            assert_eq!(
                actual.headers()["content-range"],
                indicated.headers()["content-range"],
                "显式优先={}：实际默认档与菜单标签不一致 menu={}",
                explicit_first,
                menu
            );
            assert_eq!(default, "720p", "默认档统一优先 720p：{}", menu);
            assert_eq!(menu["qualities"], json!(["720p", "1080p"]), "两档都应出现在菜单：{}", menu);
            let n: i64 = Connection::open(&d.db)
                .unwrap()
                .query_row("SELECT COUNT(*) FROM video_sources WHERE oid='1034:123456789'", [], |r| r.get(0))
                .unwrap();
            assert_eq!(n, 2, "一次解析把两档旧键都补进索引（不再一档一档来）");
        }
    }

    #[test]
    fn qa5_resolution_is_cached_until_invalidated() {
        // QA-064 round5：解析结果按 oid 缓存（Range 请求不再逐项探测），清理 / 新下载后失效重算
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let oid = "1034:123456789";
        seed_qa5(&d, "720p", false);
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206);
        assert_eq!(d.api("videoinfo", q.clone(), Value::Null).unwrap()["qualities"], json!(["720p"]));
        // 新增另一档缓存文件（不经过本进程接口）→ 缓存的解析结果不变
        seed_qa5(&d, "1080p", true);
        assert_eq!(d.api("videoinfo", q.clone(), Value::Null).unwrap()["qualities"], json!(["720p"]), "命中缓存不重新探测");
        // 清理后缓存失效 → 重新解析看到两档
        d.invalidate_video_cache();
        assert_eq!(d.api("videoinfo", q.clone(), Value::Null).unwrap()["qualities"], json!(["720p", "1080p"]), "失效后重算");
    }


    #[test]
    fn qa5_concurrent_resolution_consistent() {
        // QA-064 round5：并发请求（默认档 / 显式档同时来）得到一致结果
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        seed_qa5(&d, "1080p", true);
        seed_qa5(&d, "720p", false);
        let q = Params::from([("oid".to_string(), "1034:123456789".to_string())]);
        let mut e = q.clone();
        e.insert("q".to_string(), "1080p".to_string());
        let out: Vec<(bool, String)> = std::thread::scope(|sc| {
            let d = &d;
            let q = &q;
            let e = &e;
            let hs: Vec<_> = (0..6)
                .map(|i| {
                    sc.spawn(move || {
                        let explicit = i % 2 == 1;
                        let r = if explicit { d.media("video", e, "bytes=0-9") } else { d.media("video", q, "bytes=0-9") }.unwrap();
                        assert_eq!(r.status(), 206);
                        (explicit, r.headers()["content-range"].to_str().unwrap().to_string())
                    })
                })
                .collect();
            hs.into_iter().map(|h| h.join().unwrap()).collect()
        });
        let def: Vec<&String> = out.iter().filter(|(ex, _)| !*ex).map(|(_, h)| h).collect();
        let exp: Vec<&String> = out.iter().filter(|(ex, _)| *ex).map(|(_, h)| h).collect();
        assert!(def.iter().all(|h| *h == def[0]), "并发默认请求结果一致：{:?}", out);
        assert!(exp.iter().all(|h| *h == exp[0]), "并发显式请求结果一致：{:?}", out);
        assert_eq!(def[0], "bytes 0-9/2808", "默认档统一为 720p：{:?}", out);
        assert_eq!(exp[0], "bytes 0-9/2816", "显式 1080p：{:?}", out);
        let menu = d.api("videoinfo", q, Value::Null).unwrap();
        assert_eq!(menu["default"].as_str(), Some("720p"));
    }


    #[tokio::test]
    async fn qa7_commit_after_menu_offline() {
        // QA-064 round7：菜单在下载完成前查过（无本地 → 空结果不缓存），完整文件落盘后无需手动失效即可离线播放
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let oid = "1034:123456789";
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        let a = d.account.as_ref().unwrap();
        let key = format!("{:x}", Sha256::digest(format!("{oid}-720p").as_bytes()));
        let dest = a.root.join("cache/native").join(key);
        fs::create_dir_all(dest.parent().unwrap()).unwrap();
        d.t_remember_video(oid, "720p", 10.0);
        assert!(d.api("videoinfo", q.clone(), Value::Null).is_err(), "文件还没落盘且远端不可达");
        let body = d.t_pipe_save(oid, dest.clone(), TINY_MP4, TINY_MP4.len() as u64);
        axum::body::to_bytes(body, 10000).await.unwrap();
        assert_eq!(fs::read(&dest).unwrap(), TINY_MP4, "完整文件已提交");
        let after = d.media("video", &q, "bytes=0-9");
        assert_eq!(after.unwrap().status(), 206, "下载提交后直接离线可播（无手动清缓存）");
        let menu = d.api("videoinfo", q, Value::Null).unwrap();
        assert_eq!(menu["qualities"], json!(["720p"]));
    }

    #[tokio::test]
    async fn qa7_other_quality_download_invalidates_menu() {
        // 已有一档缓存（菜单已缓存该档），新下载另一档完整落盘后 → 菜单自动看到两档
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let oid = "1034:123456789";
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        let a = d.account.as_ref().unwrap();
        let k720 = format!("{:x}", Sha256::digest(format!("{oid}-720p").as_bytes()));
        put(&a.root, &format!("cache/native/{k720}"), TINY_MP4);
        put(&a.root, &format!("cache/native/{k720}.mime"), b"video/mp4");
        let menu = d.api("videoinfo", q.clone(), Value::Null).unwrap();
        assert_eq!(menu["qualities"], json!(["720p"]), "先只有 720p 且已缓存");
        let k1080 = format!("{:x}", Sha256::digest(format!("{oid}-1080p").as_bytes()));
        let dest = a.root.join("cache/native").join(k1080);
        let mut longer = TINY_MP4.to_vec();
        longer.extend_from_slice(b"\0\0\0\x08free");
        // 用真实 hook 的 pipe（需要 &'static，测试里泄漏一份）
        let data: &'static [u8] = Box::leak(longer.into_boxed_slice());
        let body = d.t_pipe_save(oid, dest.clone(), data, data.len() as u64);
        axum::body::to_bytes(body, 10000).await.unwrap();
        assert!(dest.is_file());
        let menu = d.api("videoinfo", q.clone(), Value::Null).unwrap();
        assert_eq!(menu["qualities"], json!(["720p", "1080p"]), "新下载提交后菜单看到两档：{}", menu);
        assert_eq!(menu["default"].as_str(), Some("720p"), "默认档不变（统一优先级）");
    }

    #[tokio::test]
    async fn qa7_interrupted_download_keeps_cache() {
        // 下载中断（长度对不上）→ 不落盘、不触发失效，原缓存与菜单不变
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let oid = "1034:123456789";
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        let a = d.account.as_ref().unwrap();
        let k720 = format!("{:x}", Sha256::digest(format!("{oid}-720p").as_bytes()));
        put(&a.root, &format!("cache/native/{k720}"), TINY_MP4);
        put(&a.root, &format!("cache/native/{k720}.mime"), b"video/mp4");
        assert_eq!(d.api("videoinfo", q.clone(), Value::Null).unwrap()["qualities"], json!(["720p"]));
        let k1080 = format!("{:x}", Sha256::digest(format!("{oid}-1080p").as_bytes()));
        let dest = a.root.join("cache/native").join(k1080);
        let body = d.t_pipe_save(oid, dest.clone(), TINY_MP4, TINY_MP4.len() as u64 + 5);
        axum::body::to_bytes(body, 10000).await.unwrap();
        assert!(!dest.exists(), "不完整响应不落盘");
        let menu = d.api("videoinfo", q.clone(), Value::Null).unwrap();
        assert_eq!(menu["qualities"], json!(["720p"]), "菜单不受影响");
        assert_eq!(d.media("video", &q, "bytes=0-9").unwrap().status(), 206, "原缓存仍可离线播放");
    }

    #[test]
    fn qa7_concurrent_menu_during_commit() {
        // 并发：菜单一直在查的同时新下载提交 → 代次阻止旧查询回填，最终菜单稳定看到两档
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let oid = "1034:123456789";
        let q = Params::from([("oid".to_string(), oid.to_string())]);
        let a = d.account.as_ref().unwrap();
        let k720 = format!("{:x}", Sha256::digest(format!("{oid}-720p").as_bytes()));
        put(&a.root, &format!("cache/native/{k720}"), TINY_MP4);
        put(&a.root, &format!("cache/native/{k720}.mime"), b"video/mp4");
        assert_eq!(d.api("videoinfo", q.clone(), Value::Null).unwrap()["qualities"], json!(["720p"]));
        let k1080 = format!("{:x}", Sha256::digest(format!("{oid}-1080p").as_bytes()));
        let dest = a.root.join("cache/native").join(k1080);
        let mut longer = TINY_MP4.to_vec();
        longer.extend_from_slice(b"\0\0\0\x08free");
        let data: &'static [u8] = Box::leak(longer.into_boxed_slice());
        let stop = std::sync::atomic::AtomicBool::new(false);
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        std::thread::scope(|sc| {
            let (d, q, stop) = (&d, &q, &stop);
            let reader = sc.spawn(move || {
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = d.api("videoinfo", q.clone(), Value::Null);
                }
            });
            let body = d.t_pipe_save(oid, dest.clone(), data, data.len() as u64);
            rt.block_on(async { axum::body::to_bytes(body, 10000).await.unwrap() });
            stop.store(true, std::sync::atomic::Ordering::Relaxed);
            reader.join().unwrap();
        });
        let menu = d.api("videoinfo", q.clone(), Value::Null).unwrap();
        assert_eq!(menu["qualities"], json!(["720p", "1080p"]), "并发查询 + 提交后缓存不再停留在旧结果：{}", menu);
        let default = menu["default"].as_str().unwrap().to_string();
        let mut ex = q.clone();
        ex.insert("q".to_string(), default);
        assert_eq!(
            d.media("video", &q, "bytes=0-9").unwrap().headers()["content-range"],
            d.media("video", &ex, "bytes=0-9").unwrap().headers()["content-range"],
            "默认播放与菜单 default 一致"
        );
    }

    #[test]
    fn qa7_changed_alias_rejected() {
        // QA-064 round7：原地改一个字节 + 还原修改时间 → 别名读取必须重新校验并拒绝（不清缓存也要发现）
        let tmp = tempfile::tempdir().unwrap();
        let d = session(tmp.path(), 77);
        let a = d.account.as_ref().unwrap();
        let p = put(&a.root, "media/101/alias.mp4", TINY_MP4);
        let key = format!("{:x}", Sha256::digest(b"1034:123456789-720p"));
        let sha = format!("{:x}", Sha256::digest(TINY_MP4));
        Connection::open(&d.db)
            .unwrap()
            .execute(
                "INSERT INTO asset_aliases(key,path,mime,sha256,size) VALUES(?,'media/101/alias.mp4','video/mp4',?,?)",
                rusqlite::params![key, sha, TINY_MP4.len() as i64],
            )
            .unwrap();
        assert!(d.t_alias_ok(&key), "首次校验通过");
        assert!(d.t_alias_ok(&key), "未改动时复用校验结果（不重复整文件摘要）");
        let t = p.metadata().unwrap().modified().unwrap();
        let mut changed = TINY_MP4.to_vec();
        changed[100] ^= 1;
        fs::write(&p, changed).unwrap();
        std::fs::File::options().write(true).open(&p).unwrap().set_modified(t).unwrap();
        assert!(!d.t_alias_ok(&key), "同大小同 mtime 的原地改写必须被识破");
        d.invalidate_video_cache();
        assert!(!d.t_alias_ok(&key));
    }

}
