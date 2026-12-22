#![windows_subsystem = "windows"]
//! Installer-only helper. Never open the network or initialize WebView2.
//! 所有破坏性操作先做归属判定：只处理 ConfirmedOwned；Unknown 一律保留；损坏/不安全路径明确失败。
#[path = "../migration_recovery.rs"]
mod recovery;
#[path = "../data_rules.rs"]
mod rules;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{self, Error, ErrorKind, Result, Write},
    path::{Component, Path, PathBuf},
    thread,
    time::Duration,
};

const POINTER: &str = "desktop-location.json";
const MARK: &str = ".wcd-data";
const BACKUP_PREFIX: &str = "WeiboChatDesk-backup-";
const BACKUP_REGISTRY: &str = "desktop-backups.json";
const BACKUP_MANIFEST: &str = ".webochatdesk-backup-manifest.json";

fn require(ok: bool) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(Error::other("invalid data directory"))
    }
}

fn plain(path: &Path) -> Result<()> {
    match rules::ensure_plain(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn check(path: &Path) -> Result<()> {
    require(path.is_absolute() && path.parent().is_some())?;
    for c in path.components() {
        match c {
            Component::ParentDir => return require(false),
            Component::Normal(name) => {
                let s = name.to_str().ok_or_else(|| Error::other("invalid path"))?;
                require(!s.contains(':') && !s.ends_with([' ', '.']))?;
            }
            #[cfg(windows)]
            Component::Prefix(p) => require(matches!(p.kind(), std::path::Prefix::Disk(_)))?,
            _ => (),
        }
    }
    for p in path.ancestors() {
        plain(p)?;
    }
    Ok(())
}

fn current(base: &Path) -> Result<(PathBuf, bool)> {
    let pointer = base.join(POINTER);
    plain(&pointer)?;
    if !pointer.try_exists()? {
        return Ok((base.to_owned(), false));
    }
    let data: Value = serde_json::from_slice(&fs::read(pointer)?)?;
    let root = PathBuf::from(data["path"].as_str().unwrap_or_default());
    check(&root)?;
    let key = data["id"].as_str().unwrap_or_default();
    let mark = root.join(MARK);
    plain(&mark)?;
    require(
        key.len() == 32
            && key.bytes().all(|b| b.is_ascii_hexdigit())
            && fs::read_to_string(mark)? == key,
    )?;
    Ok((root, true))
}

fn hash(path: &Path) -> Result<[u8; 32]> {
    let mut h = Sha256::new();
    io::copy(&mut File::open(path)?, &mut h)?;
    Ok(h.finalize().into())
}

fn tree(src: &Path, dest: Option<&Path>) -> Result<()> {
    plain(src)?;
    let meta = fs::symlink_metadata(src)?;
    require(meta.is_dir())?;
    if let Some(d) = dest {
        fs::create_dir(d)?;
    }
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let p = entry.path();
        plain(&p)?;
        let target = dest.map(|d| d.join(entry.file_name()));
        let m = fs::symlink_metadata(&p)?;
        if m.is_dir() {
            tree(&p, target.as_deref())?;
        } else {
            require(m.is_file())?;
            if let Some(d) = target {
                fs::copy(&p, &d)?;
                require(hash(&p)? == hash(&d)?)?;
            }
        }
    }
    Ok(())
}

/// 复制一个属于本程序的数据条目（普通文件或目录），并在移走源数据前校验内容完整。
fn copy_item(src: &Path, dest: &Path) -> Result<()> {
    plain(src)?;
    let meta = fs::symlink_metadata(src)?;
    if meta.is_dir() {
        tree(src, Some(dest))
    } else if meta.is_file() {
        fs::copy(src, dest)?;
        require(hash(src)? == hash(dest)?)
    } else {
        Err(Error::other("unsupported data entry"))
    }
}

/// 删除单个条目；Windows 下 WebView2 / 杀毒软件可能短暂占用文件，有限重试。
fn remove_item(path: &Path) -> Result<()> {
    plain(path)?;
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    require(meta.is_file())?;
    let mut last: Option<io::Error> = None;
    for attempt in 0..20u64 {
        let r = if meta.is_file() {
            fs::remove_file(path)
        } else {
            Err(Error::other("unsupported data entry"))
        };
        match r {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last = Some(e);
                if attempt < 19 {
                    thread::sleep(Duration::from_millis(120));
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| Error::other("remove failed")))
}

/// 读取并验证账号清单（仅支持主文件有效，主文件损坏时停止破坏性操作）。
fn read_registry(root: &Path) -> Result<rules::RegistrySets> {
    let meta_path = root.join(rules::ACCOUNTS_META);
    let meta_cleared = if meta_path.try_exists()? {
        plain(&meta_path)?;
        let m = fs::symlink_metadata(&meta_path)?;
        if !m.is_file() {
            return Err(Error::other(
                "accounts.meta.json 不是普通文件，已停止操作以保护登录数据",
            ));
        }
        let v: Value = serde_json::from_slice(&fs::read(&meta_path)?)
            .map_err(|_| Error::other("accounts.meta.json 损坏，已停止操作以保护登录数据"))?;
        if v["app"] != "WeiboChatDesk" || v["v"].as_i64() != Some(1) {
            return Err(Error::other(
                "accounts.meta.json 内容无效，已停止操作以保护登录数据",
            ));
        }
        Some(v["cleared"].as_bool().ok_or_else(|| {
            Error::other("accounts.meta.json 缺少 cleared，已停止操作以保护登录数据")
        })?)
    } else {
        None
    };
    let primary = root.join(rules::ACCOUNTS_FILE);
    if primary.try_exists()? {
        plain(&primary)?;
        let m = fs::symlink_metadata(&primary)?;
        if !m.is_file() {
            // 同名目录属于用户自己的文件，不当作账号清单。
            return Ok(rules::RegistrySets::default());
        }
        let v: Value = serde_json::from_slice(&fs::read(&primary)?)
            .map_err(|_| Error::other("accounts.json 不是有效 JSON，已停止操作以保护登录数据"))?;
        let parsed = rules::parse_registry_value(&v).map_err(|e| {
            Error::other(format!(
                "accounts.json 无效（{e}），已停止操作以保护登录数据"
            ))
        })?;
        if parsed.partial {
            return Err(Error::other(format!(
                "accounts.json 存在损坏/冲突记录（{}），已停止操作以保护登录数据",
                parsed.issues.join("; ")
            )));
        }
        return Ok(rules::RegistrySets::from_entries(
            parsed.entries.iter().map(|e| e.profile.as_str()),
            parsed.entries.iter().map(|e| e.uid.as_str()),
        ));
    }
    if meta_cleared == Some(true) {
        // 明确清除过账号：旧 .bak 不得重新激活旧账号映射。
        return Ok(rules::RegistrySets::default());
    }
    let backup = root.join(rules::ACCOUNTS_BACKUP);
    if backup.try_exists()? {
        plain(&backup)?;
        let m = fs::symlink_metadata(&backup)?;
        if m.is_file() {
            let v: Value = serde_json::from_slice(&fs::read(&backup)?).map_err(|_| {
                Error::other("accounts.json 缺失且备份损坏，已停止操作以保护登录数据")
            })?;
            let parsed = rules::parse_registry_value(&v).map_err(|_| {
                Error::other("accounts.json 缺失且备份无效，已停止操作以保护登录数据")
            })?;
            if parsed.partial {
                return Err(Error::other(
                    "accounts.json 备份存在损坏记录，已停止操作以保护登录数据",
                ));
            }
            return Ok(rules::RegistrySets::from_entries(
                parsed.entries.iter().map(|e| e.profile.as_str()),
                parsed.entries.iter().map(|e| e.uid.as_str()),
            ));
        }
    }
    if meta_cleared == Some(false) {
        return Err(Error::other(
            "accounts.json 缺失但记录显示账号未清空，已停止操作以保护登录数据",
        ));
    }
    Ok(rules::RegistrySets::default())
}

/// 单个迁移/清理项的内容清单条目（迁移完整性校验用：大小 + SHA256）。
#[derive(Debug, Clone)]
struct ManifestEntry {
    rel: PathBuf,
    is_dir: bool,
    size: u64,
    sha: [u8; 32],
}

/// 已确认属于本程序的条目计划：`items` 相对数据根目录；混合账号目录只列出确认属于本程序的子条目。
#[derive(Debug, Default)]
struct OwnedPlan {
    items: Vec<PathBuf>,
    manifest: Vec<ManifestEntry>,
    /// 混有无法确认归属条目、已走「选择性」处理的账号目录（用于清理后的空目录收尾）。
    mixed_accounts: Vec<String>,
    /// 给用户看的中性提示（哪些目录里有无法确认归属的文件被保留）。
    notes: Vec<String>,
}

fn manifest_of(root: &Path, rel: &Path, out: &mut Vec<ManifestEntry>) -> Result<()> {
    let p = root.join(rel);
    plain(&p).map_err(|e| Error::other(format!("{} 路径不安全：{e}", rel.display())))?;
    let m = fs::symlink_metadata(&p)
        .map_err(|e| Error::other(format!("无法读取 {}：{e}", rel.display())))?;
    if m.is_dir() {
        out.push(ManifestEntry {
            rel: rel.to_owned(),
            is_dir: true,
            size: 0,
            sha: [0u8; 32],
        });
        let mut kids: Vec<fs::DirEntry> = fs::read_dir(&p)
            .map_err(|e| Error::other(format!("无法枚举 {}：{e}", rel.display())))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        kids.sort_by_key(|e| e.file_name());
        for kid in kids {
            manifest_of(root, &rel.join(kid.file_name()), out)?;
        }
    } else {
        require(m.is_file())?;
        let sha = hash(&p).map_err(|e| {
            Error::other(format!(
                "无法读取 {} 计算校验值（可能被其他程序占用）：{e}",
                rel.display()
            ))
        })?;
        out.push(ManifestEntry {
            rel: rel.to_owned(),
            is_dir: false,
            size: m.len(),
            sha,
        });
    }
    Ok(())
}

/// 按清单逐项复核：目录在、文件大小与 SHA256 一致。返回首个不一致的条目原因。
fn verify_manifest(root: &Path, manifest: &[ManifestEntry]) -> std::result::Result<(), String> {
    for m in manifest {
        let p = root.join(&m.rel);
        let meta =
            fs::symlink_metadata(&p).map_err(|e| format!("缺少 {}（{e}）", m.rel.display()))?;
        if m.is_dir {
            if !meta.is_dir() {
                return Err(format!("{} 不是目录", m.rel.display()));
            }
            continue;
        }
        if !meta.is_file() {
            return Err(format!("{} 不是普通文件", m.rel.display()));
        }
        if meta.len() != m.size {
            return Err(format!(
                "{} 大小不一致（期望 {}，实际 {}）",
                m.rel.display(),
                m.size,
                meta.len()
            ));
        }
        let sha = hash(&p).map_err(|e| format!("无法读取 {}：{e}", m.rel.display()))?;
        if sha != m.sha {
            return Err(format!("{} 内容校验值不一致", m.rel.display()));
        }
    }
    Ok(())
}

/// 扫描数据根目录，生成迁移/清理计划（只含已确认属于本程序的条目）。
/// 关键原则：
/// - 未登记、无有效标记、无本程序专属证据的目录（Unknown）一律不进入计划（保留不动）；
/// - 已登记/有标记但混有未知文件的账号目录 → 只列确认属于本程序的顶层条目（选择性处理），未知条目留在原处；
/// - 无法可靠检查（Unverified：数据库被占用/损坏等）与归属冲突（损坏标记、路径不安全）直接报错中止；
/// - 已登记账号的目录存在时，其应用数据必须全部进入计划（否则报错，绝不静默跳过）。
fn build_plan(root: &Path) -> Result<OwnedPlan> {
    let mut plan = OwnedPlan::default();
    plain(root)?;
    let m = fs::symlink_metadata(root)?;
    require(m.is_dir())?;
    let reg = read_registry(root)?;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(s) = name.to_str() else {
            continue;
        };
        let p = root.join(s);
        if rules::is_app_control_file(s) {
            plain(&p)?;
            let meta = match fs::symlink_metadata(&p) {
                Ok(m) => m,
                Err(e) if e.kind() == ErrorKind::NotFound => continue,
                Err(e) => return Err(e),
            };
            if meta.is_file() {
                plan.items.push(PathBuf::from(s));
            }
            continue;
        }
        if s == "offline" {
            continue;
        }
        if rules::valid_profile(s)
            || rules::valid_account_dir(s)
            || matches!(s, "preview" | "shell")
        {
            match rules::classify_entry(root, s, &reg) {
                Ok(rules::Ownership::ConfirmedOwned) => plan.items.push(PathBuf::from(s)),
                Ok(rules::Ownership::ConfirmedMixed(unknown)) => {
                    if !rules::valid_account_dir(s) {
                        // 登录目录 / shell / preview 等 WebView 数据目录：无法可靠拆分应用数据与用户文件，
                        // 采用「安全中止」：在任何正式数据变更之前报错，绝不静默跳过，也绝不整体递归删除。
                        return Err(Error::other(format!(
                            "{s} 混有无法确认归属的内容（{}）：WebView 数据无法安全拆分，已停止操作；原数据未发生任何变更。请将无法确认归属的文件移出该目录后重试。",
                            unknown.join("、")
                        )));
                    }
                    let owned = rules::account_owned_entries(&p).map_err(|e| {
                        Error::other(format!(
                            "{s}：无法确定目录中属于本程序的数据（{e}）；已停止操作，原数据未发生变化。"
                        ))
                    })?;
                    plan.notes.push(format!(
                        "提示：账号目录 {s} 中存在无法确认归属的内容（{}），将保留在原目录不动；仅处理其中确认属于本程序的数据。",
                        unknown.join("、")
                    ));
                    plan.mixed_accounts.push(s.to_string());
                    for e in owned {
                        plan.items.push(PathBuf::from(s).join(e));
                    }
                }
                Ok(rules::Ownership::Unknown) => {
                    if rules::valid_account_dir(s) && rules::account_ownership_hint(&p) {
                        plan.notes.push(format!(
                            "提示：目录 {s} 含疑似本程序配置字段，但缺少可靠归属证据（未登记、无归属标记、无可验证的本程序数据库），已按用户数据原样保留，未迁移/未清理。"
                        ));
                    }
                }
                Ok(rules::Ownership::Unverified(reason)) => {
                    return Err(Error::other(format!(
                        "{reason}。\n为避免遗漏或误删数据，本次操作已停止，原数据未发生任何变更。请退出占用该数据的程序、检查该目录后重试。"
                    )));
                }
                Err(e) => {
                    return Err(Error::other(format!(
                        "{e}。\n为避免遗漏或误删数据，本次操作已停止，原数据未发生任何变更。"
                    )))
                }
            }
        }
    }
    // offline/preview、offline/shell 嵌套应用目录
    let offline = root.join("offline");
    plain(&offline)?;
    if offline.try_exists()? && fs::symlink_metadata(&offline)?.is_dir() {
        for child in ["preview", "shell"] {
            match rules::classify_offline_child(root, child) {
                Ok(rules::Ownership::ConfirmedOwned) => {
                    plan.items.push(PathBuf::from("offline").join(child));
                }
                Ok(rules::Ownership::Unknown) => {}
                Ok(rules::Ownership::Unverified(reason)) => {
                    return Err(Error::other(format!(
                        "offline/{child}：{reason}。已停止操作，原数据未发生任何变更。"
                    )));
                }
                Ok(_) => {}
                Err(e) => {
                    return Err(Error::other(format!(
                        "{e}。已停止操作，原数据未发生任何变更。"
                    )))
                }
            }
        }
    }
    // 已登记账号的目录若存在，其可确认数据必须全部被计划覆盖（不得静默遗漏）。
    for d in &reg.account_dirs {
        let p = root.join(d);
        match fs::symlink_metadata(&p) {
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => continue, // 新账号尚未产生数据：正常
            Err(e) => return Err(Error::other(format!("无法读取 {d}：{e}"))),
        }
        if !fs::symlink_metadata(&p)?.is_dir() {
            continue; // 已在 classify_entry 报「同名文件占用」冲突错
        }
        let covered = plan.items.iter().any(|it| item_starts_with_ci(it, d));
        if !covered {
            let owned =
                rules::account_owned_entries(&p).map_err(|e| Error::other(format!("{d}：{e}")))?;
            if !owned.is_empty() {
                return Err(Error::other(format!(
                    "已登记账号目录 {d} 中的本程序数据（{}）未能纳入迁移计划，已停止操作；原数据未发生任何变更。",
                    owned.join("、")
                )));
            }
        }
    }
    // 已登记登录目录若存在，必须整目录进入计划（登录数据不允许选择性拆分/静默跳过）。
    for p in &reg.profiles {
        let path = root.join(p);
        match fs::symlink_metadata(&path) {
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(Error::other(format!("无法读取登录目录 {p}：{e}"))),
        }
        if !plan.items.iter().any(|it| item_eq_ci(it, p)) {
            return Err(Error::other(format!(
                "已登记登录目录 {p} 存在但未能纳入操作计划（归属无法确认或不是普通目录），已停止操作；原数据未发生任何变更。"
            )));
        }
    }
    plan.items.sort();
    plan.items.dedup();
    let mut manifest = Vec::new();
    for rel in &plan.items {
        manifest_of(root, rel, &mut manifest).map_err(|e| {
            Error::other(format!(
                "迁移前检查失败（{}）：{e}。已停止操作，原数据未发生任何变更。",
                rel.display()
            ))
        })?;
    }
    // 清单必须表达完整目录树：为深层条目补齐隐式祖先目录（仅作为结构条目，不代表内容授权）。
    let mut have: std::collections::HashSet<String> = manifest
        .iter()
        .map(|m| rel_key(&m.rel).to_ascii_lowercase())
        .collect();
    let mut extra: Vec<ManifestEntry> = Vec::new();
    for m in &manifest {
        let comps: Vec<_> = m.rel.components().collect();
        if comps.len() < 2 {
            continue;
        }
        let mut cur = PathBuf::new();
        for c in &comps[..comps.len() - 1] {
            cur.push(c.as_os_str());
            let key = rel_key(&cur).to_ascii_lowercase();
            if have.insert(key) {
                extra.push(ManifestEntry {
                    rel: cur.clone(),
                    is_dir: true,
                    size: 0,
                    sha: [0u8; 32],
                });
            }
        }
    }
    manifest.extend(extra);
    plan.manifest = manifest;
    Ok(plan)
}

/// Windows 语义的路径相等/前缀比较（逐组件 ASCII 大小写不敏感）。
fn path_components(p: &Path) -> Vec<String> {
    p.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect()
}

fn item_eq_ci(item: &Path, name: &str) -> bool {
    path_components(item) == path_components(Path::new(name))
}

fn item_starts_with_ci(item: &Path, name: &str) -> bool {
    let (a, b) = (path_components(item), path_components(Path::new(name)));
    !a.is_empty() && a.len() >= b.len() && a[..b.len()] == b[..]
}

fn overlap(a: &Path, b: &Path) -> bool {
    let lower = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
    let (a, b) = (lower(a), lower(b));
    a.starts_with(&b) || b.starts_with(&a)
}

fn random_hex() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| Error::other("randomness unavailable"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or_else(|| Error::other("invalid path"))?;
    let tmp = tempfile::NamedTempFile::new_in(parent)?;
    (&tmp).write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let tmp_path = tmp.into_temp_path();
    fs::rename(&tmp_path, path)?;
    let _ = tmp_path.keep();
    Ok(())
}

#[derive(Clone, Debug)]
struct BackupEntry {
    path: String,
    backup_id: String,
    created_at: u64,
}

fn backup_registry_path(base: &Path) -> PathBuf {
    base.join(BACKUP_REGISTRY)
}

fn read_backup_registry(base: &Path) -> Result<Vec<BackupEntry>> {
    let path = backup_registry_path(base);
    plain(&path)?;
    if !path.try_exists()? {
        return Ok(vec![]);
    }
    let meta = fs::symlink_metadata(&path)?;
    if !meta.is_file() {
        return Err(Error::other("历史备份登记文件不是普通文件"));
    }
    let v: Value = serde_json::from_slice(&fs::read(&path)?)
        .map_err(|_| Error::other("历史备份登记文件损坏，已停止清理备份"))?;
    if v["app"] != "WeiboChatDesk" || v["v"].as_i64() != Some(1) {
        return Err(Error::other("历史备份登记文件无效，已停止清理备份"));
    }
    let rows = v["backups"]
        .as_array()
        .ok_or_else(|| Error::other("历史备份登记文件缺少 backups 数组"))?;
    let mut out = vec![];
    for row in rows {
        let Some(p) = row["path"].as_str().filter(|s| !s.is_empty()) else {
            return Err(Error::other("历史备份登记条目缺少 path，已停止清理备份"));
        };
        let Some(id) = row["backup_id"]
            .as_str()
            .filter(|s| s.len() >= 16 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            return Err(Error::other(
                "历史备份登记条目 backup_id 无效，已停止清理备份",
            ));
        };
        out.push(BackupEntry {
            path: p.to_string(),
            backup_id: id.to_string(),
            created_at: row["created_at"].as_u64().unwrap_or(0),
        });
    }
    Ok(out)
}

fn save_backup_registry(base: &Path, entries: &[BackupEntry]) -> Result<()> {
    let rows: Vec<Value> = entries
        .iter()
        .map(|e| {
            json!({
                "path": e.path,
                "backup_id": e.backup_id,
                "created_at": e.created_at,
            })
        })
        .collect();
    let data = serde_json::to_vec_pretty(&json!({
        "app": "WeiboChatDesk",
        "v": 1,
        "backups": rows,
    }))?;
    let path = backup_registry_path(base);
    if entries.is_empty() {
        if path.try_exists()? {
            fs::remove_file(&path)?;
        }
        return Ok(());
    }
    atomic_write(&path, &data)
}

fn record_backup(base: &Path, backup: &Path, backup_id: &str) -> Result<()> {
    let mut entries = read_backup_registry(base)?;
    let path_str = backup.to_string_lossy().to_string();
    if !entries.iter().any(|e| e.path == path_str) {
        entries.push(BackupEntry {
            path: path_str,
            backup_id: backup_id.to_string(),
            created_at: std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
        });
    }
    save_backup_registry(base, &entries)
}

fn dir_size_safe(path: &Path) -> Result<u64> {
    plain(path)?;
    let meta = fs::symlink_metadata(path)?;
    if meta.is_file() {
        return Ok(meta.len());
    }
    if !meta.is_dir() {
        return Err(Error::other("unsupported entry"));
    }
    let mut total = 0u64;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        total = total.saturating_add(dir_size_safe(&entry.path())?);
    }
    Ok(total)
}

fn backup_name_ok(name: &str) -> bool {
    name.strip_prefix(BACKUP_PREFIX).is_some_and(|s| {
        !s.is_empty() && s.len() <= 32 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    })
}

fn rel_key(p: &Path) -> String {
    p.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_string()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn rel_from_key(key: &str) -> std::result::Result<PathBuf, String> {
    if key.is_empty()
        || key.len() > 1024
        || key.starts_with('/')
        || key.starts_with('\\')
        || key.contains('\\')
        || key.contains(':')
    {
        return Err(format!("备份清单包含非法相对路径：{key}"));
    }
    let mut out = PathBuf::new();
    for part in key.split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.ends_with([' ', '.'])
            || part.len() > 255
        {
            return Err(format!("备份清单包含非法相对路径：{key}"));
        }
        out.push(part);
    }
    Ok(out)
}

fn sha_hex(sha: &[u8; 32]) -> String {
    sha.iter().map(|b| format!("{b:02x}")).collect()
}

/// 创建备份后写入备份清单：记录备份 ID/实例/时间及每个条目（相对路径、类型、大小、SHA256）。
/// 之后清理备份时以清单为准做完整性校验——新增/改动/缺失任何内容都会拒绝清理并保留。
fn write_backup_manifest(
    backup: &Path,
    backup_id: &str,
    instance: &str,
    manifest: &[ManifestEntry],
    mark: Option<(u64, [u8; 32])>,
) -> Result<()> {
    let mut rows: Vec<Value> = manifest
        .iter()
        .map(|m| {
            if m.is_dir {
                json!({"path": rel_key(&m.rel), "dir": true})
            } else {
                json!({"path": rel_key(&m.rel), "size": m.size, "sha256": sha_hex(&m.sha)})
            }
        })
        .collect();
    if let Some((size, sha)) = mark {
        rows.push(json!({"path": MARK, "size": size, "sha256": sha_hex(&sha)}));
    }
    let created_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let data = serde_json::to_vec_pretty(&json!({
        "app": "WeiboChatDesk",
        "v": 1,
        "kind": "migration-backup-manifest",
        "backup_id": backup_id,
        "instance": instance,
        "created_at": created_at,
        "entries": rows,
    }))?;
    atomic_write(&backup.join(BACKUP_MANIFEST), &data)
}

fn read_backup_manifest(
    backup: &Path,
    expected_id: &str,
    expected_instance: &str,
) -> std::result::Result<Vec<ManifestEntry>, String> {
    let path = backup.join(BACKUP_MANIFEST);
    plain(&path).map_err(|e| format!("备份清单路径不安全：{e}"))?;
    let meta = fs::symlink_metadata(&path).map_err(|_| {
        "缺少备份清单（旧版本备份或清单丢失），无法验证归属，已保留不清理".to_string()
    })?;
    if !meta.is_file() {
        return Err("备份清单不是普通文件".into());
    }
    if meta.len() > 64 * 1024 * 1024 {
        return Err("备份清单过大".into());
    }
    let raw = fs::read(&path).map_err(|e| format!("读取备份清单失败：{e}"))?;
    let v: Value = serde_json::from_slice(&raw).map_err(|_| "备份清单不是有效 JSON".to_string())?;
    if v["app"] != "WeiboChatDesk"
        || v["v"].as_i64() != Some(1)
        || v["kind"] != "migration-backup-manifest"
    {
        return Err("备份清单格式或版本无效".into());
    }
    if v["backup_id"].as_str() != Some(expected_id) {
        return Err("备份清单的 backup_id 与登记不一致".into());
    }
    if v["instance"].as_str() != Some(expected_instance) {
        return Err("备份清单实例与备份归属标记不一致".into());
    }
    let rows = v["entries"].as_array().ok_or("备份清单缺少 entries")?;
    let mut out: Vec<ManifestEntry> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for row in rows {
        let Some(p) = row["path"].as_str() else {
            return Err("备份清单条目缺少 path".into());
        };
        let rel = rel_from_key(p)?;
        if !seen.insert(p.to_ascii_lowercase()) {
            return Err(format!("备份清单存在重复路径（Windows 大小写等价）：{p}"));
        }
        if row["dir"].as_bool().unwrap_or(false) {
            out.push(ManifestEntry {
                rel,
                is_dir: true,
                size: 0,
                sha: [0u8; 32],
            });
            continue;
        }
        let Some(size) = row["size"].as_u64() else {
            return Err(format!("备份清单条目 {p} 缺少 size"));
        };
        let Some(hexs) = row["sha256"].as_str() else {
            return Err(format!("备份清单条目 {p} 缺少 sha256"));
        };
        if hexs.len() != 64 || !hexs.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("备份清单条目 {p} 的 sha256 无效"));
        }
        let mut sha = [0u8; 32];
        for i in 0..32 {
            sha[i] = u8::from_str_radix(&hexs[i * 2..i * 2 + 2], 16)
                .map_err(|_| format!("备份清单条目 {p} 的 sha256 解析失败"))?;
        }
        out.push(ManifestEntry {
            rel,
            is_dir: false,
            size,
            sha,
        });
    }
    if out.is_empty() {
        return Err("备份清单为空".into());
    }
    Ok(out)
}

/// 备份完整性校验：清单内条目必须存在且大小/哈希一致；备份目录里不得出现清单外的新增内容；
/// 任何符号链接/重解析点/特殊文件一律拒绝。
fn verify_backup_integrity(
    backup: &Path,
    entries: &[ManifestEntry],
) -> std::result::Result<(), String> {
    verify_manifest(backup, entries)?;
    let mut expected: std::collections::HashSet<String> = entries
        .iter()
        .map(|e| rel_key(&e.rel).to_ascii_lowercase())
        .collect();
    expected.insert(BACKUP_MANIFEST.to_lowercase());
    expected.insert(rules::BACKUP_MARKER.to_lowercase());
    for child in fs::read_dir(backup).map_err(|e| format!("无法枚举备份目录：{e}"))? {
        let child = child.map_err(|e| e.to_string())?;
        let name = child.file_name();
        let Some(name) = name.to_str() else {
            return Err("备份目录含非 UTF-8 名称".into());
        };
        if !expected.contains(&name.to_ascii_lowercase()) {
            return Err(format!(
                "备份中出现了无法确认归属的新增内容（{name}），已保留该备份不清理"
            ));
        }
    }
    fn walk(
        root: &Path,
        rel: &Path,
        expected: &std::collections::HashSet<String>,
    ) -> std::result::Result<(), String> {
        let p = root.join(rel);
        plain(&p).map_err(|e| format!("{} 路径不安全：{e}", rel.display()))?;
        let m = fs::symlink_metadata(&p).map_err(|e| format!("无法读取 {}：{e}", rel.display()))?;
        if m.is_dir() {
            for child in fs::read_dir(&p).map_err(|e| format!("无法枚举 {}：{e}", rel.display()))?
            {
                let child = child.map_err(|e| e.to_string())?;
                let crel = rel.join(child.file_name());
                let key = rel_key(&crel).to_ascii_lowercase();
                if !expected.contains(&key) {
                    return Err(format!(
                        "备份中出现了无法确认归属的新增内容（{key}），已保留该备份不清理"
                    ));
                }
                walk(root, &crel, expected)?;
            }
        } else if !m.is_file() {
            return Err(format!("{} 不是普通文件或目录", rel.display()));
        }
        Ok(())
    }
    for entry in entries {
        if entry.is_dir {
            walk(backup, &entry.rel, &expected)?;
        }
    }
    Ok(())
}

/// 验证备份目录能确认归属，并返回其大小。失败时不得删除。
fn validate_backup(
    entry: &BackupEntry,
    active_root: &Path,
) -> std::result::Result<(PathBuf, u64, Vec<ManifestEntry>), String> {
    let path = PathBuf::from(&entry.path);
    check(&path).map_err(|e| format!("路径无效或不安全：{e}"))?;
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return Err("备份目录名无效".into());
    };
    if !backup_name_ok(name) {
        return Err("不是本程序备份目录名".into());
    }
    let m = fs::symlink_metadata(&path).map_err(|e| format!("无法读取备份目录：{e}"))?;
    if m.is_symlink() || !m.is_dir() {
        return Err("备份路径不是普通目录".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return Err("备份目录是 Windows 重解析点".into());
        }
    }
    // 不允许删除当前活动数据目录，也不允许备份是活动目录的祖先。
    let active = active_root.to_string_lossy().to_lowercase();
    let p = path.to_string_lossy().to_lowercase();
    if active == p
        || active.starts_with(&(p.clone() + "\\"))
        || active.starts_with(&(p.clone() + "/"))
    {
        return Err("与当前活动数据目录重叠，拒绝清理".into());
    }
    let marker = rules::read_owner_marker_marker(&path, rules::BACKUP_MARKER);
    let backup_instance = match marker {
        rules::MarkerState::Valid(m) => {
            if m.kind != rules::KIND_BACKUP {
                return Err("备份标记类型不符".into());
            }
            if m.backup_id != entry.backup_id {
                return Err("备份标记标识与登记不一致".into());
            }
            m.instance
        }
        rules::MarkerState::Missing => return Err("缺少有效备份归属标记，无法确认归属".into()),
        rules::MarkerState::Invalid(reason) => return Err(format!("备份归属标记损坏：{reason}")),
    };
    // 按备份清单校验（清单必须与备份 ID/实例一致；逐项哈希；新增/修改/缺失/链接一律拒绝清理）。
    let manifest = read_backup_manifest(&path, &entry.backup_id, &backup_instance)?;
    verify_backup_integrity(&path, &manifest)?;
    let size = dir_size_safe(&path).map_err(|e| format!("无法读取备份目录大小：{e}"))?;
    let mut entries = manifest;
    for file in [BACKUP_MANIFEST, rules::BACKUP_MARKER] {
        manifest_of(&path, Path::new(file), &mut entries).map_err(|e| e.to_string())?;
    }
    Ok((path, size, entries))
}

fn configure(
    base: &Path,
    program: &Path,
    dest: &Path,
    commit: impl FnOnce(&Path, &Path) -> Result<()>,
) -> Result<()> {
    for path in [base, program, dest] {
        check(path)?;
    }
    fs::create_dir_all(base)?;
    recovery::recover(base)?;
    let (old, marked) = current(base)?;
    for data in [base, &old, dest] {
        require(!overlap(program, data))?;
    }
    if dest == old && marked {
        return Ok(());
    }
    if dest != old {
        require(!overlap(dest, &old) && (dest == base || !overlap(dest, base)))?;
        if dest.try_exists()? {
            require(if dest == base {
                build_plan(dest)?.items.is_empty()
            } else {
                fs::read_dir(dest)?.next().is_none()
            })?;
        }
    }
    // 读取账号清单（损坏/部分损坏时直接失败，避免把已登记目录当 Unknown 遗漏或误判）。
    let _registry = read_registry(&old)?;
    // 预检：生成完整迁移计划（归属判断、混合目录选择性条目、已登记账号覆盖检查、哈希清单）。任何问题都在
    // 这里（尚未修改任何文件之前）报错中止。
    let plan = if dest == old {
        OwnedPlan::default()
    } else {
        build_plan(&old)?
    };
    for note in &plan.notes {
        eprintln!("{note}");
    }
    let items = plan.items.clone();
    fs::create_dir_all(dest)?;
    let marker = dest.join(MARK);
    plain(&marker)?;
    require(!marker.try_exists()?)?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| Error::other("randomness unavailable"))?;
    let key = format!("{:032x}", u128::from_le_bytes(random));
    let backup_id = random_hex()?;
    let stage = tempfile::Builder::new()
        .prefix(".wcd-copy-")
        .tempdir_in(dest)?;
    for rel in &items {
        #[cfg(test)]
        if fault::take("copy") && Some(rel) == items.first() {
            return Err(Error::other("注入的复制失败（测试）"));
        }
        let target = stage.path().join(rel);
        fs::create_dir_all(target.parent().unwrap())?;
        copy_item(&old.join(rel), &target).map_err(|e| {
            Error::other(format!(
                "复制 {} 失败：{e}。已停止迁移，原数据未发生变化。",
                rel.display()
            ))
        })?;
    }
    #[cfg(test)]
    if fault::take("stage_verify") {
        return Err(Error::other("注入的预校验失败（测试）"));
    }
    verify_manifest(stage.path(), &plan.manifest).map_err(|e| {
        Error::other(format!(
            "迁移预校验失败（{e}）。已停止迁移，原数据未发生变化。"
        ))
    })?;
    let mut accounts = std::collections::BTreeSet::new();
    for rel in &items {
        if let Some(name) = rel
            .iter()
            .next()
            .and_then(|v| v.to_str())
            .filter(|v| rules::valid_account_dir(v))
        {
            accounts.insert(name);
        }
    }
    for name in accounts {
        rules::content::prepare_account_copy(&old.join(name), &stage.path().join(name))?;
    }
    // Only the copied config and database can change during normalization.
    // Closing a staged SQLite connection may checkpoint and remove WAL/SHM.
    let mut publish_items = Vec::new();
    for rel in &items {
        if !stage.path().join(rel).try_exists()?
            && rel.file_name().is_some_and(|f| {
                f.eq_ignore_ascii_case("messages.db-wal")
                    || f.eq_ignore_ascii_case("messages.db-shm")
            })
        {
            continue;
        }
        publish_items.push(rel.clone());
    }
    let mut published = Vec::new();
    for rel in &publish_items {
        manifest_of(stage.path(), rel, &mut published)?;
    }
    let mut ptr = tempfile::NamedTempFile::new_in(base)?;
    write!(ptr, "{}", json!({"path":dest,"id":key}))?;
    ptr.as_file().sync_all()?;
    let backup = old.join(format!("{BACKUP_PREFIX}{}", &key[..10]));
    let mut moves = Vec::new();
    let mut made = Vec::new();
    let mut new_marker = false;
    let mut backup_marker_written = false;
    let mut backup_manifest_written = false;
    let mut journal_written = false;
    let result = (|| {
        for rel in &publish_items {
            let from = stage.path().join(rel);
            let to = dest.join(rel);
            require(!to.try_exists()?)?;
            let parent = to.parent().unwrap();
            plain(parent)?;
            if !parent.try_exists()? {
                fs::create_dir(parent)?;
                made.push(parent.to_owned());
            }
            fs::rename(&from, &to)?;
            moves.push((from, to));
        }
        #[cfg(test)]
        if fault::verify_fail() {
            // 模拟迁移后校验失败（仅单元测试）：篡改目标里的首个文件
            if let Some(m) = plan.manifest.iter().find(|m| !m.is_dir) {
                fs::write(dest.join(&m.rel), b"corrupted-by-fault-injection")?;
            }
        }
        verify_manifest(dest, &published)
            .map_err(|e| Error::other(format!("迁移完成校验失败（{e}）。")))?;
        let mut file = File::create_new(&marker)?;
        new_marker = true;
        file.write_all(key.as_bytes())?;
        file.sync_all()?;
        if !items.is_empty() || marked {
            let mark_info = if marked {
                let mp = old.join(MARK);
                Some((fs::metadata(&mp)?.len(), hash(&mp)?))
            } else {
                None
            };
            fs::create_dir(&backup)?;
            made.push(backup.clone());
            rules::write_backup_marker(&backup, &backup_id, &old, dest)?;
            backup_marker_written = true;
            let backup_instance =
                match rules::read_owner_marker_marker(&backup, rules::BACKUP_MARKER) {
                    rules::MarkerState::Valid(m) => m.instance,
                    _ => return Err(Error::other("备份归属标记校验失败。")),
                };
            #[cfg(test)]
            if fault::take("backup_manifest") {
                return Err(Error::other("注入的备份清单写入失败（测试）"));
            }
            write_backup_manifest(
                &backup,
                &backup_id,
                &backup_instance,
                &plan.manifest,
                mark_info,
            )?;
            backup_manifest_written = true;
            recovery::begin(base, &old, dest, &key, &backup_id, &items, marked)?;
            journal_written = true;
            for rel in items
                .iter()
                .cloned()
                .chain(marked.then(|| PathBuf::from(MARK)))
            {
                let from = old.join(&rel);
                let to = backup.join(&rel);
                let parent = to.parent().unwrap();
                if !parent.try_exists()? {
                    fs::create_dir(parent)?;
                    made.push(parent.to_owned());
                }
                fs::rename(&from, &to)?;
                moves.push((from, to));
            }
            verify_manifest(&backup, &plan.manifest)
                .map_err(|e| Error::other(format!("迁移备份校验失败（{e}）。")))?;
        }
        commit(ptr.path(), &base.join(POINTER))
    })();
    if let Err(original) = result {
        // 回滚每一步都检查结果；任何一步失败 -> 保留所有标记/备份作为恢复线索，明确报告未恢复状态。
        let mut rollback_failures: Vec<String> = Vec::new();
        for (from, to) in moves.into_iter().rev() {
            #[cfg(test)]
            if fault::take("rollback") {
                rollback_failures.push(format!("注入的回滚失败：{}", from.display()));
                continue;
            }
            if from.try_exists().unwrap_or(true) {
                rollback_failures.push(format!("恢复位置已占用：{}", from.display()));
                continue;
            }
            if let Err(e) = fs::rename(&to, &from) {
                rollback_failures.push(format!(
                    "无法恢复 {} → {}：{e}",
                    to.display(),
                    from.display()
                ));
            }
        }
        if rollback_failures.is_empty() && journal_written {
            if let Err(e) = verify_manifest(&old, &plan.manifest)
                .map_err(Error::other)
                .and_then(|_| recovery::finish(base))
            {
                rollback_failures.push(e.to_string());
            }
        }
        if rollback_failures.is_empty() {
            if backup_manifest_written {
                if let Err(e) = fs::remove_file(backup.join(BACKUP_MANIFEST)) {
                    if e.kind() != ErrorKind::NotFound {
                        rollback_failures.push(format!("无法移除备份清单：{e}"));
                    }
                }
            }
            if backup_marker_written {
                if let Err(e) = fs::remove_file(backup.join(rules::BACKUP_MARKER)) {
                    if e.kind() != ErrorKind::NotFound {
                        rollback_failures.push(format!("无法移除备份标记：{e}"));
                    }
                }
            }
            if new_marker {
                if let Err(e) = fs::remove_file(&marker) {
                    if e.kind() != ErrorKind::NotFound {
                        rollback_failures.push(format!("无法移除归属标记：{e}"));
                    }
                }
            }
            for p in made.into_iter().rev() {
                if let Err(e) = fs::remove_dir(&p) {
                    if e.kind() != ErrorKind::NotFound {
                        rollback_failures.push(format!("无法移除空目录 {}：{e}", p.display()));
                    }
                }
            }
        }
        if rollback_failures.is_empty() {
            return Err(original);
        }
        return Err(Error::other(format!(
            "{original}\n\n回滚未能完全完成（请勿删除任何目录，数据仍在磁盘上）：\n  {}\n  原数据目录：{}；目标目录：{}；备份目录：{}。\n  请重新启动应用以重试恢复，若无法恢复请保留以上目录。",
            rollback_failures.join("\n  "),
            old.display(),
            dest.display(),
            backup.display()
        )));
    }
    result?;
    if backup_marker_written {
        if let Err(e) = record_backup(base, &backup, &backup_id) {
            eprintln!("警告：备份已创建但登记失败（不会自动清理）：{e}");
        }
    }
    if journal_written {
        recovery::finish(base)?;
    }
    Ok(())
}

// Only unlink verified leaves. A late arrival makes remove_dir fail instead of
// silently expanding the deletion scope to include the new file.
fn erase_manifest(root: &Path, entries: &[ManifestEntry], keep_parents: &[String]) -> Result<()> {
    verify_manifest(root, entries).map_err(Error::other)?;
    let mut sorted: Vec<_> = entries.iter().collect();
    sorted.sort_by_key(|e| {
        let name = e.rel.file_name().unwrap_or_default().to_string_lossy();
        let priority = if e.is_dir {
            4
        } else if rules::is_app_control_file(&name) {
            3
        } else if name == rules::OWNER_MARKER
            || name == rules::BACKUP_MARKER
            || name == BACKUP_MANIFEST
        {
            2
        } else if name.eq_ignore_ascii_case("messages.db") {
            1
        } else {
            0
        };
        (priority, std::cmp::Reverse(e.rel.components().count()))
    });
    for m in sorted {
        let p = root.join(&m.rel);
        check(&p)?;
        if m.is_dir {
            if !keep_parents.iter().any(|dir| m.rel == Path::new(dir)) {
                fs::remove_dir(&p)?;
            }
        } else {
            verify_manifest(root, std::slice::from_ref(m)).map_err(Error::other)?;
            require(fs::symlink_metadata(&p)?.is_file())?;
            remove_item(&p)?;
        }
    }
    Ok(())
}

fn purge(base: &Path, expected: &Path) -> Result<()> {
    check(base)?;
    let (root, marked) = current(base)?;
    require(marked && root == expected)?;
    let _registry = read_registry(&root)?;
    let plan = build_plan(&root)?;
    for note in &plan.notes {
        eprintln!("{note}");
    }
    let mut keep = plan.mixed_accounts.clone();
    keep.push("offline".into());
    erase_manifest(&root, &plan.manifest, &keep).map_err(|e| {
        Error::other(format!(
            "清理失败：{e}。已停止清理；数据目录指针与恢复信息保留，稍后可重试。"
        ))
    })?;
    // 混合账号目录里确认属于本程序的条目删完后，目录若已空则一并移除（非空时 remove_dir 会失败，安全）。
    for acct in &plan.mixed_accounts {
        let p = root.join(acct);
        if let Ok(meta) = fs::symlink_metadata(&p) {
            if meta.is_dir() && !meta.is_symlink() {
                let _ = fs::remove_dir(&p);
            }
        }
    }
    // 删除完成后重新扫描；枚举/检查失败或仍有已确认的应用数据残留都不能报成功。
    let left = build_plan(&root)?;
    if !left.items.is_empty() {
        return Err(Error::other(format!(
            "残留应用数据：{}；清理未完成，数据目录指针与恢复信息保留。",
            left.items
                .iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join("、")
        )));
    }
    fs::remove_file(base.join(POINTER))?;
    fs::remove_file(root.join(MARK))
}

fn scan_unregistered_backups(
    base: &Path,
    root: &Path,
    known: &[BackupEntry],
) -> Result<Vec<PathBuf>> {
    let mut out = vec![];
    let mut seen = std::collections::HashSet::new();
    for dir in [base, root] {
        plain(dir)?;
        if !dir.try_exists()? {
            continue;
        }
        if !fs::symlink_metadata(dir)?.is_dir() {
            continue;
        }
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if !name.starts_with(BACKUP_PREFIX) {
                continue;
            }
            let p = entry.path();
            let key = p.to_string_lossy().to_lowercase();
            if known.iter().any(|k| k.path.to_lowercase() == key) || !seen.insert(key) {
                continue;
            }
            out.push(p);
        }
    }
    Ok(out)
}

fn backups_info(base: &Path, expected: &Path) -> Result<()> {
    check(base)?;
    let (root, marked) = current(base)?;
    require(marked && root == expected)?;
    let entries = read_backup_registry(base)?;
    let mut confirmed = vec![];
    let mut unconfirmed = vec![];
    let mut total_size = 0u64;
    for e in &entries {
        match validate_backup(e, &root) {
            Ok((p, size, _)) => {
                total_size = total_size.saturating_add(size);
                confirmed.push((p, size));
            }
            Err(reason) => unconfirmed.push((PathBuf::from(&e.path), reason)),
        }
    }
    for p in scan_unregistered_backups(base, &root, &entries)? {
        unconfirmed.push((p, "未登记或无法确认归属，已保留".into()));
    }
    println!(
        "已确认历史迁移备份：{} 个，共 {} 字节",
        confirmed.len(),
        total_size
    );
    for (p, size) in &confirmed {
        println!("{}（{} 字节）", p.display(), size);
    }
    if !unconfirmed.is_empty() {
        println!("以下同名目录无法确认归属，不会自动删除，请手动确认：");
        for (p, reason) in &unconfirmed {
            println!("{}（{}）", p.display(), reason);
        }
    }
    Ok(())
}

fn purge_backups(base: &Path, expected: &Path) -> Result<()> {
    check(base)?;
    let (root, marked) = current(base)?;
    require(marked && root == expected)?;
    let entries = read_backup_registry(base)?;
    if entries.is_empty() {
        return Ok(());
    }
    // 先验证所有登记备份；任一无法确认归属都不删除任何备份。
    let mut validated = vec![];
    for e in &entries {
        let (p, _, manifest) = validate_backup(e, &root).map_err(|reason| {
            Error::other(format!(
                "无法确认历史备份归属（{}），已停止删除备份",
                reason
            ))
        })?;
        validated.push((e.clone(), p, manifest));
    }
    let mut remaining = entries.clone();
    for (entry, path, manifest) in validated {
        if let Err(e) = erase_manifest(&path, &manifest, &[]).and_then(|_| fs::remove_dir(&path)) {
            let _ = save_backup_registry(base, &remaining);
            return Err(Error::other(format!(
                "删除历史备份失败（{}）：{e}",
                path.display()
            )));
        }
        if path.try_exists()? {
            let _ = save_backup_registry(base, &remaining);
            return Err(Error::other(format!(
                "删除历史备份后仍检测到残留：{}",
                path.display()
            )));
        }
        remaining.retain(|x| !(x.path == entry.path && x.backup_id == entry.backup_id));
        save_backup_registry(base, &remaining)?;
    }
    Ok(())
}

fn run() -> Result<()> {
    let args = std::env::args_os().collect::<Vec<_>>();
    let action = args.get(1).and_then(|a| a.to_str()).unwrap_or("");
    if matches!(action, "backups-info" | "purge-backups") {
        require(args.len() == 4 && !Path::new(&args[2]).join(recovery::JOURNAL).try_exists()?)?;
        require(args.len() == 4)?;
        let base = Path::new(&args[2]);
        let expected = Path::new(&args[3]);
        return match action {
            "backups-info" => backups_info(base, expected),
            _ => purge_backups(base, expected),
        };
    }
    require(args.len() == 4)?;
    let base = Path::new(&args[2]);
    let dest = Path::new(&args[3]);
    check(base)?;
    if action == "configure" {
        fs::create_dir_all(base)?;
    }
    let mut locks = vec![];
    for name in ["instance.lock", "offline/instance.lock"] {
        let path = base.join(name);
        check(&path)?;
        if name == "instance.lock" || path.try_exists()? {
            let guard = File::options()
                .create(name == "instance.lock")
                .truncate(false)
                .write(true)
                .open(path)?;
            guard.try_lock().map_err(|_| Error::other("app running"))?;
            locks.push(guard);
        }
    }
    if action == "recover" {
        return recovery::recover(base);
    }
    require(action == "configure" || !base.join(recovery::JOURNAL).try_exists()?)?;
    match action {
        "configure" => configure(
            base,
            std::env::current_exe()?.parent().unwrap(),
            dest,
            |a, b| fs::rename(a, b),
        ),
        "purge" => purge(base, dest),
        _ => require(false),
    }
}

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        println!("{e}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod fault {
    use std::cell::Cell;
    thread_local! {
        static VERIFY_FAIL: Cell<bool> = const { Cell::new(false) };
        static STAGE: Cell<Option<&'static str>> = const { Cell::new(None) };
    }
    pub fn set_verify_fail(v: bool) {
        VERIFY_FAIL.with(|f| f.set(v));
    }
    pub fn verify_fail() -> bool {
        VERIFY_FAIL.with(|f| f.replace(false))
    }
    pub fn set_stage(stage: &'static str) {
        STAGE.with(|f| f.set(Some(stage)));
    }
    pub fn take(stage: &str) -> bool {
        STAGE.with(|f| {
            if f.get() == Some(stage) {
                f.set(None);
                true
            } else {
                false
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn rename(a: &Path, b: &Path) -> Result<()> {
        fs::rename(a, b)
    }
    fn write_marker(p: &Path, kind: &str) -> String {
        fs::create_dir_all(p).unwrap();
        rules::ensure_owner_marker(p, kind, None).unwrap()
    }
    #[test]
    fn migrate_and_rollback() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("群聊 数据");
        let app = temp.path().join("程序");
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
        write_marker(&base.join("login-webview-4"), rules::KIND_PROFILE);
        write_marker(&base.join("offline/preview"), rules::KIND_PREVIEW);
        let files = [
            "login-webview/Cookies",
            "login-webview-2/Cookies",
            "login-webview-4/EBWebView/Default/Cookies",
            "accounts.json",
            "offline/preview/media/1",
            "offline/preview/EBWebView/Default/Cookies",
        ];
        for rel in files {
            let p = base.join(rel);
            fs::create_dir_all(p.parent().unwrap())?;
            fs::write(p, rel)?;
        }
        make_app_db(&base.join("account-123/messages.db"));
        make_app_db(&base.join("account-456/messages.db"));
        fs::write(
            base.join("accounts.json"),
            r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"}]}"#,
        )?;
        fs::write(base.join("keep"), "keep")?;
        configure(&base, &app, &base, rename)?;
        assert!(configure(&base, &app, &dest, |_, _| Err(Error::other(
            "commit failed"
        )))
        .is_err());
        assert_eq!(current(&base)?.0, base);
        assert!(fs::read_dir(&dest)?.next().is_none());
        for path in [&dest, &dest, &base] {
            configure(&base, &app, path, rename)?;
            assert_eq!(current(&base)?.0, *path);
            for rel in files {
                assert!(path.join(rel).is_file(), "missing {rel}");
            }
        }
        assert!(purge(&base, &dest).is_err());
        purge(&base, &base)?;
        assert!(base.join("keep").is_file());
        for rel in files {
            assert!(!base.join(rel).exists(), "{rel}");
        }
        Ok(())
    }

    #[test]
    fn reject_invalid_targets() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("other");
        let app = temp.path().join("app");
        fs::create_dir(&dest)?;
        fs::write(dest.join("keep"), "test")?;
        for invalid in [
            &dest,
            &app,
            &base.join("child"),
            temp.path(),
            &app.join("data"),
        ] {
            assert!(configure(&base, &app, invalid, rename).is_err());
        }
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        configure(&base, &app, &base, rename)?;
        fs::write(base.join(MARK), "bad")?;
        assert!(purge(&base, &base).is_err());
        assert!(dest.join("keep").exists());
        Ok(())
    }

    #[test]
    fn ignores_unrelated_files_and_requires_ownership_evidence() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let app = temp.path().join("app");
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
        fs::create_dir_all(base.join("login-webview-personal"))?;
        fs::write(base.join("login-webview-personal/photos.txt"), "photos")?;
        fs::create_dir_all(base.join("login-webview-backup"))?;
        fs::write(base.join("login-webview-backup/private.txt"), "private")?;
        fs::create_dir_all(base.join("shell"))?;
        fs::write(base.join("shell/notes.txt"), "notes")?;
        fs::create_dir_all(base.join("preview"))?;
        fs::write(base.join("preview/photos.jpg"), "jpg")?;
        fs::create_dir_all(base.join("offline/preview"))?;
        fs::write(base.join("offline/preview/user.txt"), "user")?;
        fs::create_dir_all(base.join("account-123"))?;
        make_app_db(&base.join("account-123/messages.db"));
        fs::create_dir_all(base.join("account-999"))?;
        fs::write(base.join("account-999/notes.txt"), "user")?;
        fs::write(
            base.join("accounts.json"),
            r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"}]}"#,
        )?;
        fs::write(base.join("keep.txt"), "keep")?;
        configure(&base, &app, &base, rename)?;
        purge(&base, &base)?;
        assert_eq!(
            fs::read_to_string(base.join("login-webview-personal/photos.txt"))?,
            "photos"
        );
        assert_eq!(
            fs::read_to_string(base.join("login-webview-backup/private.txt"))?,
            "private"
        );
        assert_eq!(fs::read_to_string(base.join("shell/notes.txt"))?, "notes");
        assert_eq!(fs::read_to_string(base.join("preview/photos.jpg"))?, "jpg");
        assert_eq!(
            fs::read_to_string(base.join("offline/preview/user.txt"))?,
            "user"
        );
        assert_eq!(
            fs::read_to_string(base.join("account-999/notes.txt"))?,
            "user"
        );
        assert_eq!(fs::read_to_string(base.join("keep.txt"))?, "keep");
        assert!(!base.join("login-webview").exists());
        assert!(!base.join("account-123").exists());
        assert!(!base.join("accounts.json").exists());
        Ok(())
    }

    fn make_app_db(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let c = rusqlite::Connection::open(path).unwrap();
        c.execute_batch(
            "CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE groups(gid INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
             CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT NOT NULL UNIQUE, gid INTEGER NOT NULL,
                 sender_id INTEGER NOT NULL DEFAULT 0, sender_name TEXT DEFAULT '', text TEXT DEFAULT '', created_at INTEGER NOT NULL);
             INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at) VALUES('m1',100,7,'甲','hi',1700000000000);",
        )
        .unwrap();
    }

    fn full_accounts_json() -> &'static str {
        r#"{"v":1,"last":"456","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview-2"}]}"#
    }

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn backups_of(base: &Path) -> Vec<PathBuf> {
        fs::read_dir(base)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("WeiboChatDesk-backup-")
            })
            .collect()
    }

    #[test]
    fn selective_mixed_account_migration_and_purge_preserves_user_files() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("新数据");
        let app = temp.path().join("程序");
        write(&base.join("accounts.json"), full_accounts_json());
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
        make_app_db(&base.join("account-123/messages.db"));
        write(&base.join("account-123/notes.txt"), "user notes");
        write(&base.join("account-123/photo.jpg"), "user photo");
        make_app_db(&base.join("account-456/messages.db"));
        write(
            &base.join("account-456/config.json"),
            r#"{"watched_gids":[100],"send_enabled":true,"db_path":"C:\\x\\messages.db"}"#,
        );
        write(&base.join("keep.txt"), "keep");
        let db_bytes = fs::read(base.join("account-123/messages.db"))?;
        let notes_before = fs::read(base.join("account-123/notes.txt"))?;
        let photo_before = fs::read(base.join("account-123/photo.jpg"))?;

        configure(&base, &app, &dest, rename)?;
        assert_eq!(current(&base)?.0, dest);
        // 应用数据完整迁移（逐字节一致），配置/登录/账号清单都在
        assert_eq!(fs::read(dest.join("account-123/messages.db"))?, db_bytes);
        assert!(dest.join("account-456/messages.db").is_file());
        assert!(dest.join("accounts.json").is_file());
        assert!(
            dest.join("login-webview/Cookies").is_file() || dest.join("login-webview").is_dir()
        );
        // 用户额外文件留在原目录，不被迁移也不被删
        assert!(!dest.join("account-123/notes.txt").exists());
        assert!(!dest.join("account-123/photo.jpg").exists());
        assert_eq!(fs::read(base.join("account-123/notes.txt"))?, notes_before);
        assert_eq!(fs::read(base.join("account-123/photo.jpg"))?, photo_before);
        assert!(!base.join("account-123/messages.db").exists());
        assert!(!base.join("account-123/config.json").exists());
        // 原数据（含用户文件）进了备份，未直接消失
        let backups = backups_of(&base);
        assert_eq!(backups.len(), 1);
        assert_eq!(
            fs::read(backups[0].join("account-123/messages.db"))?,
            db_bytes
        );
        assert!(!backups[0].join("account-123/notes.txt").exists());
        assert!(base.join("keep.txt").is_file());

        // 清理：应用数据全部清掉，用户文件仍在
        purge(&base, &dest)?;
        assert!(!dest.join("accounts.json").exists());
        assert!(!dest.join("account-123").exists());
        assert!(!dest.join("account-456").exists());
        assert!(!base.join("desktop-location.json").exists());
        assert_eq!(fs::read(base.join("account-123/notes.txt"))?, notes_before);
        assert_eq!(fs::read(base.join("account-123/photo.jpg"))?, photo_before);
        assert!(base.join("keep.txt").is_file());
        Ok(())
    }

    #[test]
    fn verify_failure_rolls_back_everything_and_retry_succeeds() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("新数据");
        let app = temp.path().join("程序");
        write(&base.join("accounts.json"), full_accounts_json());
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
        make_app_db(&base.join("account-123/messages.db"));
        let before = fs::read(base.join("account-123/messages.db"))?;
        fault::set_verify_fail(true);
        let err = configure(&base, &app, &dest, rename).unwrap_err();
        assert!(err.to_string().contains("校验"), "{err}");
        // 指针未变、原数据完好、目标目录没有半成品、没有标记/备份
        assert_eq!(current(&base)?.0, base);
        assert!(!base.join("desktop-location.json").exists());
        assert_eq!(fs::read(base.join("account-123/messages.db"))?, before);
        assert!(base.join("accounts.json").is_file());
        assert!(!dest.join("account-123/messages.db").exists());
        assert!(!dest.join(".wcd-data").exists());
        assert!(backups_of(&base).is_empty());
        assert!(!base
            .join("account-123")
            .read_dir()?
            .any(|e| e.is_ok() && e.unwrap().file_name() == ".webochatdesk-owner.json"));
        // 再跑一次正常迁移成功
        configure(&base, &app, &dest, rename)?;
        assert_eq!(current(&base)?.0, dest);
        assert_eq!(fs::read(dest.join("account-123/messages.db"))?, before);
        Ok(())
    }

    #[test]
    fn rollback_failure_is_reported_and_keeps_recovery_artifacts() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("dest");
        let app = temp.path().join("app");
        write(&base.join("accounts.json"), full_accounts_json());
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        write(&base.join("login-webview/Cookies"), "c1");
        write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
        write(&base.join("login-webview-2/Cookies"), "c2");
        make_app_db(&base.join("account-123/messages.db"));
        make_app_db(&base.join("account-456/messages.db"));
        let before = fs::read(base.join("account-123/messages.db"))?;
        fault::set_stage("rollback");
        let e = configure(&base, &app, &dest, |_, _| {
            Err(Error::other("commit failed"))
        })
        .unwrap_err();
        let msg = e.to_string();
        assert!(msg.contains("回滚未能完全完成"), "{msg}");
        assert!(msg.contains("请勿删除任何目录"), "{msg}");
        assert!(msg.contains(&base.display().to_string()), "{msg}");
        // 指针未写入、恢复现场（备份目录 + 备份标记）必须保留
        assert!(!base.join("desktop-location.json").exists());
        let backups = backups_of(&base);
        assert_eq!(backups.len(), 1, "回滚失败时必须保留备份目录");
        assert!(backups[0].join(rules::BACKUP_MARKER).is_file());
        // 注入失败的那一项仍留在备份中，其余已回滚
        let stuck_in_backup = backups[0].join("account-123/messages.db");
        let restored = base.join("account-123/messages.db");
        assert!(
            (stuck_in_backup.is_file() && fs::read(&stuck_in_backup)? == before)
                || (restored.is_file() && fs::read(&restored)? == before),
            "数据必须仍然完整存在（备份或原位）"
        );
        assert!(base.join(recovery::JOURNAL).exists());
        recovery::recover(&base)?;
        recovery::recover(&base)?;
        assert!(!base.join(recovery::JOURNAL).exists());
        assert_eq!(fs::read(&restored)?, before);
        assert!(base.join("login-webview-2/Cookies").is_file());
        Ok(())
    }

    #[test]
    fn manifest_verification_detects_tamper_size_and_missing() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path();
        write(&root.join("account-1/messages.db"), "payload");
        write(&root.join("accounts.json"), "{}");
        let mut m = Vec::new();
        manifest_of(root, Path::new("account-1"), &mut m)?;
        manifest_of(root, Path::new("accounts.json"), &mut m)?;
        assert!(verify_manifest(root, &m).is_ok());
        // 内容被改
        write(&root.join("account-1/messages.db"), "PWNED!!");
        assert!(verify_manifest(root, &m).is_err());
        // 大小变了
        write(
            &root.join("account-1/messages.db"),
            "longer-than-before-payload",
        );
        assert!(verify_manifest(root, &m).is_err());
        // 文件丢失
        write(&root.join("account-1/messages.db"), "payload");
        fs::remove_file(root.join("accounts.json"))?;
        assert!(verify_manifest(root, &m).is_err());
        Ok(())
    }

    #[test]
    fn registered_account_path_conflict_and_busy_db_stop_before_changes() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("新数据");
        let app = temp.path().join("程序");
        // 已登记账号目录被同名普通文件占用 -> 冲突错误，不迁移
        write(
            &base.join("accounts.json"),
            r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview-2"}]}"#,
        );
        write(&base.join("login-webview"), "file-not-dir");
        write(&base.join("account-123"), "ordinary file");
        let e = configure(&base, &app, &dest, rename).unwrap_err();
        assert!(e.to_string().contains("account-123"), "{e}");
        assert_eq!(current(&base)?.0, base);
        // 修正为真实目录后，数据库被独占锁占用 -> 明确失败，原数据不动
        fs::remove_file(base.join("account-123"))?;
        make_app_db(&base.join("account-123/messages.db"));
        let db = base.join("account-123/messages.db");
        let bytes = fs::read(&db)?;
        let hold = rusqlite::Connection::open(&db).unwrap();
        hold.busy_timeout(Duration::from_millis(50)).unwrap();
        hold.execute_batch("BEGIN EXCLUSIVE; UPDATE messages SET text = text;")
            .unwrap();
        let e = configure(&base, &app, &dest, rename).unwrap_err();
        assert!(e.to_string().contains("messages.db"), "{e}");
        assert!(!base.join("desktop-location.json").exists());
        assert_eq!(fs::read(&db)?, bytes);
        drop(hold);
        configure(&base, &app, &dest, rename)?;
        assert_eq!(current(&base)?.0, dest);
        Ok(())
    }

    #[test]
    fn unregistered_user_dirs_are_never_migrated_or_purged_and_new_account_without_db_ok(
    ) -> Result<()> {
        let temp = tempfile::tempdir()?;
        let base = temp.path().join("default");
        let dest = temp.path().join("新数据");
        let app = temp.path().join("程序");
        write(&base.join("accounts.json"), full_accounts_json());
        write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
        write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
        // 已登记账号（新账号还没建库：只有 config）
        write(
            &base.join("account-123/config.json"),
            r#"{"watched_gids":[]}"#,
        );
        // 未登记的用户目录：通用文件名，不得迁移/删除
        write(&base.join("account-789/media/photos.jpg"), "photo");
        write(&base.join("account-987/config.json"), r#"{"theme":"dark"}"#);
        write(&base.join("account-888/messages.db"), "not sqlite");
        make_app_db(&base.join("account-456/messages.db")); // 456 已登记 -> 正常迁移
        configure(&base, &app, &dest, rename)?;
        assert!(dest.join("account-123/config.json").is_file());
        assert!(dest.join("account-456/messages.db").is_file());
        for rel in [
            "account-789/media/photos.jpg",
            "account-987/config.json",
            "account-888/messages.db",
        ] {
            assert!(base.join(rel).is_file(), "user file moved: {rel}");
            assert!(!dest.join(rel).exists(), "user file migrated: {rel}");
        }
        purge(&base, &dest)?;
        for rel in [
            "account-789/media/photos.jpg",
            "account-987/config.json",
            "account-888/messages.db",
        ] {
            assert!(base.join(rel).is_file(), "user file deleted: {rel}");
        }
        Ok(())
    }

    #[test]
    fn fault_injection_stages_all_rollback_and_retry() -> Result<()> {
        for stage in ["copy", "stage_verify", "verify_dest", "backup_manifest"] {
            let temp = tempfile::tempdir()?;
            let base = temp.path().join("default");
            let dest = temp.path().join("新数据");
            let app = temp.path().join("程序");
            write(&base.join("accounts.json"), full_accounts_json());
            write_marker(&base.join("login-webview"), rules::KIND_PROFILE);
            write(&base.join("login-webview/Cookies"), "c1");
            write_marker(&base.join("login-webview-2"), rules::KIND_PROFILE);
            write(
                &base.join("login-webview-2/EBWebView/Default/Cookies"),
                "c2",
            );
            make_app_db(&base.join("account-123/messages.db"));
            make_app_db(&base.join("account-456/messages.db"));
            write(&base.join("keep.txt"), "keep");
            let before = fs::read(base.join("account-123/messages.db"))?;
            if stage == "verify_dest" {
                fault::set_verify_fail(true);
            } else {
                fault::set_stage(stage);
            }
            let e = configure(&base, &app, &dest, rename).unwrap_err();
            assert!(
                e.to_string().contains("注入") || e.to_string().contains("校验"),
                "{stage}: {e}"
            );
            // 回滚不变量：指针不变、原数据完整、无半成品、无备份/清单残留
            assert_eq!(current(&base)?.0, base, "{stage}");
            assert!(!base.join("desktop-location.json").exists(), "{stage}");
            assert_eq!(
                fs::read(base.join("account-123/messages.db"))?,
                before,
                "{stage}"
            );
            assert_eq!(
                read_text(&base.join("login-webview-2/EBWebView/Default/Cookies"))?,
                "c2",
                "{stage}"
            );
            assert!(base.join("accounts.json").is_file(), "{stage}");
            assert!(!dest.join("account-123").exists(), "{stage}");
            assert!(!dest.join(".wcd-data").exists(), "{stage}");
            assert!(backups_of(&base).is_empty(), "{stage}");
            assert!(
                !base.join("account-123/.webochatdesk-owner.json").exists(),
                "{stage}"
            );
            // 重试成功
            configure(&base, &app, &dest, rename)?;
            assert_eq!(current(&base)?.0, dest, "{stage}");
            assert_eq!(
                fs::read(dest.join("account-123/messages.db"))?,
                before,
                "{stage}"
            );
        }
        Ok(())
    }

    fn read_text(p: &Path) -> Result<String> {
        Ok(fs::read_to_string(p)?)
    }

    #[test]
    fn randomized_safety_matrix_keeps_user_data_and_migrates_owned_data() -> Result<()> {
        let mut lcg: u64 = 0x5eed_1234_abcd_ef01;
        let mut next = move || {
            lcg = lcg
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (lcg >> 33) as u32
        };
        let mut scenarios = 0usize;
        for seed in 0..500u32 {
            let temp = tempfile::tempdir()?;
            let base = temp.path().join("base");
            let dest = temp.path().join("dest");
            let app = temp.path().join("app");
            // 随机决定已登记账号（1~2 个）与登记 profile
            let n_acc = 1 + (next() % 2) as usize;
            let mut accounts = Vec::new();
            let mut profiles = Vec::new();
            let mut owned_files: Vec<(PathBuf, Vec<u8>)> = Vec::new();
            let mut user_files: Vec<(PathBuf, Vec<u8>)> = Vec::new();
            for i in 0..n_acc {
                let uid = format!("{}", 100usize + i + (seed % 7) as usize * 10);
                let profile = format!("login-webview-{}", i + 2);
                accounts.push((uid.clone(), profile.clone()));
                profiles.push(profile);
            }
            let accounts_json = serde_json::json!({
                "v": 1, "last": accounts[0].0,
                "accounts": accounts.iter().map(|(u, p)| serde_json::json!({"uid": u, "name": "N", "profile": p})).collect::<Vec<_>>()
            });
            let acc_bytes = serde_json::to_vec(&accounts_json)?;
            fs::create_dir_all(&base)?;
            fs::write(base.join("accounts.json"), &acc_bytes)?;
            owned_files.push((PathBuf::from("accounts.json"), acc_bytes));
            for (uid, profile) in accounts.iter() {
                let adir = base.join(format!("account-{uid}"));
                fs::create_dir_all(&adir)?;
                make_app_db(&adir.join("messages.db"));
                let db_bytes = fs::read(adir.join("messages.db"))?;
                owned_files.push((
                    PathBuf::from(format!("account-{uid}/messages.db")),
                    db_bytes,
                ));
                // 50%：已登记账号混入用户文件（选择性迁移）
                if next() % 2 == 0 {
                    let n = format!("user-notes-{uid}.txt");
                    let body = format!("user content {seed} {uid}");
                    fs::write(adir.join(&n), &body)?;
                    user_files.push((
                        PathBuf::from(format!("account-{uid}/{n}")),
                        body.into_bytes(),
                    ));
                }
                let pdir = base.join(profile);
                fs::create_dir_all(pdir.join("EBWebView/Default/Network"))?;
                let ck = format!("cookie-{uid}");
                fs::write(pdir.join("EBWebView/Default/Network/Cookies"), &ck)?;
                owned_files.push((
                    PathBuf::from(format!("{profile}/EBWebView/Default/Network/Cookies")),
                    ck.into_bytes(),
                ));
            }
            // 未登记用户目录：通用文件名组合，永远不得迁移/删除
            let user_dirs = [
                ("account-789", vec!["config.json", "media/photos.jpg"]),
                ("account-988", vec!["messages.db", "notes.txt"]),
                ("login-webview-personal", vec!["photos.txt"]),
                ("shell", vec!["notes.txt"]),
            ];
            for (d, files) in user_dirs {
                if next() % 3 == 0 {
                    continue;
                } // 随机出现
                for f in files {
                    let p = base.join(d).join(f);
                    fs::create_dir_all(p.parent().unwrap())?;
                    let body = if f == "config.json" {
                        r#"{"db_path":"photos.db","media_root":"media","cache_root":"cache"}"#
                            .to_string()
                    } else {
                        format!("private {seed} {d} {f}")
                    };
                    fs::write(&p, &body)?;
                    user_files.push((PathBuf::from(d).join(f), body.into_bytes()));
                }
            }
            let keep = format!("keep-{seed}.txt");
            write(&base.join(&keep), "keep");
            user_files.push((PathBuf::from(&keep), b"keep".to_vec()));

            configure(&base, &app, &dest, rename).unwrap_or_else(|e| {
                panic!("seed {seed}: 配置迁移失败: {e}");
            });
            assert_eq!(current(&base)?.0, dest, "seed {seed}");
            // 不变量 1/2/3/4：用户文件原样留在源目录、未被迁移、内容未变；应用数据完整进目标
            for (rel, body) in &user_files {
                assert_eq!(
                    fs::read(base.join(rel))
                        .unwrap_or_else(|_| panic!("seed {seed}: 用户文件丢失 {}", rel.display())),
                    *body,
                    "seed {seed}: 用户文件被改动 {}",
                    rel.display()
                );
                assert!(
                    !dest.join(rel).exists(),
                    "seed {seed}: 用户文件被迁移 {}",
                    rel.display()
                );
            }
            for (rel, body) in &owned_files {
                assert_eq!(
                    fs::read(dest.join(rel))
                        .unwrap_or_else(|_| panic!("seed {seed}: 应用数据缺失 {}", rel.display())),
                    *body,
                    "seed {seed}: 应用数据内容不一致 {}",
                    rel.display()
                );
            }
            // 清理：只清应用数据，用户文件仍在
            purge(&base, &dest).unwrap_or_else(|e| panic!("seed {seed}: 清理失败: {e}"));
            assert!(!base.join("desktop-location.json").exists(), "seed {seed}");
            for (rel, body) in &user_files {
                assert_eq!(
                    fs::read(base.join(rel)).unwrap_or_else(|_| panic!(
                        "seed {seed}: 清理后用户文件丢失 {}",
                        rel.display()
                    )),
                    *body,
                    "seed {seed}: 清理后用户文件被改动 {}",
                    rel.display()
                );
            }
            for (rel, _) in &owned_files {
                assert!(
                    !dest.join(rel).exists(),
                    "seed {seed}: 清理后应用数据残留 {}",
                    rel.display()
                );
            }
            scenarios += 1;
        }
        assert_eq!(scenarios, 500);
        Ok(())
    }
}
