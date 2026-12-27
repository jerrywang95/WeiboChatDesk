use super::*;
use std::sync::Mutex;

const MIB: u64 = 1024 * 1024;
const KEY: &str = "desktop_file_settings";

fn valid(v: &Value) -> bool {
    v["auto"].is_boolean()
        && matches!(v["limit"].as_u64(), Some(1..=100))
        && matches!(v["click"].as_str(), Some("save" | "open"))
}

pub(in crate::service) fn file_settings(db: &Connection) -> Value {
    db.query_row("SELECT value FROM config WHERE key=?", [KEY], |r| {
        r.get::<_, String>(0)
    })
    .ok()
    .and_then(|s| serde_json::from_str(&s).ok())
    .filter(valid)
    .unwrap_or_else(|| json!({"auto":true,"limit":100,"click":"save"}))
}

fn update_policy(db: &mut Connection, v: &Value) -> Result<Value> {
    if !valid(v) {
        return Err("文件设置无效".into());
    }
    let tx = db.transaction()?;
    let old = file_settings(&tx);
    let next = json!({"auto":v["auto"],"limit":v["limit"],"click":v["click"]});
    tx.execute(
        "INSERT OR REPLACE INTO config(key,value,updated_at) VALUES(?,?,?)",
        params![KEY, next.to_string(), now()],
    )?;
    if next["auto"] == true
        && (old["auto"] != true || next["limit"].as_u64() > old["limit"].as_u64())
    {
        tx.execute(
            "UPDATE media_files SET status='pending' WHERE media_type=5 AND status='deferred'",
            [],
        )?;
    }
    tx.commit()?;
    Ok(next)
}

fn excluded(ext: &str) -> bool {
    matches!(
        ext,
        "png"
            | "jpg"
            | "jpeg"
            | "gif"
            | "webp"
            | "bmp"
            | "ico"
            | "svg"
            | "avif"
            | "heic"
            | "heif"
            | "tif"
            | "tiff"
            | "mp4"
            | "webm"
            | "m4v"
            | "mov"
            | "avi"
            | "mkv"
            | "flv"
            | "wmv"
            | "mpg"
            | "mpeg"
            | "3gp"
            | "m2ts"
    )
}

fn limit(policy: Option<&Value>, ext: &str) -> Option<u64> {
    match policy {
        None => Some(u64::MAX),
        Some(_) if excluded(ext) => Some(100 * MIB),
        Some(p) if p["auto"] == true => Some(p["limit"].as_u64()? * MIB),
        _ => None,
    }
}

// 同一附件的后台任务和手动点击共用锁，下载中不占用 SQLite 写事务。
static LOCKS: LazyLock<[Mutex<()>; 32]> = LazyLock::new(|| std::array::from_fn(|_| Mutex::new(())));
fn file_lock(fid: &str) -> std::sync::MutexGuard<'static, ()> {
    LOCKS[Sha256::digest(fid.as_bytes())[0] as usize % LOCKS.len()]
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

impl ChatService {
    pub(in crate::service) fn save_file_settings(&self, v: &Value) -> Result<Value> {
        let mut db = Connection::open(&self.db)?;
        db.busy_timeout(Duration::from_secs(5))?;
        update_policy(&mut db, v)
    }

    #[cfg(windows)]
    pub(in crate::service) fn open_attachment(&self, h: &History, mid: &str) -> Result<Value> {
        let a = self.account.as_ref().ok_or("offline")?;
        let (gid,fid,title,path,url):(i64,String,String,String,String)=h.0.query_row(
            "SELECT gid,coalesce(fid,''),coalesce(text,''),coalesce(media_local_path,''),coalesce(media_orig_url,'') FROM messages WHERE mid=? AND media_type=5",
            [mid],|r| Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?)))?;
        if mid.is_empty() || fid.is_empty() || !self.groups.contains(&gid) {
            return Err("附件不可用".into());
        }
        let (actual, name) = if let Ok(p) = local_file(&a.root, &path) {
            (p, crate::message::filename(&title, &path, &url))
        } else {
            let mut db = Connection::open(&self.db)?;
            db.busy_timeout(Duration::from_secs(5))?;
            if file_settings(&db)["click"] != "open" {
                return Err("文件尚未下载，请另存为".into());
            }
            a.download_attachment(&mut db, gid, &fid, &url, &title, None)?
                .ok_or("附件获取失败")?
        };
        let ext = file_ext(&name);
        let stored = file_ext(&actual.to_string_lossy());
        if ext.is_empty()
            || stored.is_empty()
            || BLOCKED_OPEN_EXTS.contains(&ext.as_str())
            || BLOCKED_OPEN_EXTS.contains(&stored.as_str())
        {
            return Err("此类型文件仅支持另存为".into());
        }
        if matches!(ext.as_str(), "html" | "htm" | "xhtml") {
            return html::open(&a.root, &actual, &name);
        }
        self.launch_file(&actual, &name)
    }
}

fn copy_limited(mut input: impl Read, output: &mut fs::File, max: u64) -> Result<Option<u64>> {
    let size = std::io::copy(&mut input.by_ref().take(max.saturating_add(1)), output)?;
    if size == 0 {
        return Err("附件为空".into());
    }
    Ok((size <= max).then_some(size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn policy_and_unknown_length() {
        let off = json!({"auto":false,"limit":2,"click":"open"});
        let on = json!({"auto":true,"limit":2,"click":"save"});
        assert_eq!(limit(Some(&off), "pdf"), None);
        assert_eq!(limit(Some(&on), "zip"), Some(2 * MIB));
        assert_eq!(limit(None, "zip"), Some(u64::MAX));
        for ext in ["jpg", "heic", "mov", "mp4"] {
            assert_eq!(limit(Some(&off), ext), Some(100 * MIB));
        }
        let mut temp = tempfile::tempfile().unwrap();
        assert_eq!(copy_limited(&b"1234"[..], &mut temp, 4).unwrap(), Some(4));
        assert_eq!(copy_limited(&b"12345"[..], &mut temp, 4).unwrap(), None);
    }
}

impl account::Account {
    pub(super) fn download_attachment(
        &self,
        db: &mut Connection,
        gid: i64,
        fid: &str,
        url: &str,
        title: &str,
        policy: Option<&Value>,
    ) -> Result<Option<(PathBuf, String)>> {
        let _guard = file_lock(fid);
        let existing:String=db.query_row("SELECT coalesce(media_local_path,'') FROM messages WHERE gid=? AND fid=? AND media_type=5 ORDER BY length(media_local_path) DESC LIMIT 1",params![gid,fid],|r|r.get(0))?;
        if let Ok(p) = local_file(&self.root, &existing) {
            db.execute(
                "UPDATE media_files SET status='done',local_path=? WHERE fid=? AND gid=?",
                params![existing, fid, gid],
            )?;
            return Ok(Some((p, crate::message::filename(title, &existing, url))));
        }
        let defer = |db: &mut Connection| -> Result<Option<(PathBuf, String)>> {
            let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if policy.is_some_and(|p| *p != file_settings(&tx)) {
                return Ok(None); // 用户刚改了设置，下一轮按新设置重新判断。
            }
            tx.execute(
                "UPDATE media_files SET status='deferred' WHERE fid=? AND gid=? AND status!='done'",
                params![fid, gid],
            )?;
            tx.commit()?;
            Ok(None)
        };
        let hint = file_ext(title);
        if !hint.is_empty() && limit(policy, &hint).is_none() {
            return defer(db);
        }
        let result = (|| -> Result<Option<_>> {
            let res = open_remote(self, url, "")?;
            let header = |key: &str| {
                res.headers()
                    .get(key)
                    .and_then(|s| s.to_str().ok())
                    .unwrap_or("")
            };
            let server = sanitize_name(&filename_from_disposition(header("content-disposition")));
            let name = if !file_ext(&server).is_empty() {
                server
            } else {
                sanitize_name(title)
            };
            let ext = file_ext(&name);
            let Some(max) = limit(policy, &ext) else {
                return Ok(None);
            };
            if res.content_length().is_some_and(|n| n > max) {
                return Ok(None);
            }
            let mime = header("content-type").to_ascii_lowercase();
            if (mime.starts_with("text/html") && !matches!(ext.as_str(), "html" | "htm" | "xhtml"))
                || (mime.starts_with("application/json")
                    && !matches!(ext.as_str(), "json" | "jsonl"))
            {
                return Err("服务器未返回对应附件".into());
            }
            let dir = self.root.join("media").join(gid.to_string());
            fs::create_dir_all(&dir)?;
            if !dir.canonicalize()?.starts_with(self.root.canonicalize()?) {
                return Err("附件目录无效".into());
            }
            let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
            let Some(size) = copy_limited(res, tmp.as_file_mut(), max)? else {
                return Ok(None);
            };
            if policy.is_some() && !limit(Some(&file_settings(db)), &ext).is_some_and(|n| size <= n)
            {
                return Ok(None);
            }
            #[cfg(windows)]
            {
                let mut zone = tmp.path().as_os_str().to_os_string();
                zone.push(":Zone.Identifier");
                // 不支持 NTFS 附加数据流的归档盘仍可保存文件。
                let _ = fs::write(zone, b"[ZoneTransfer]\r\nZoneId=3\r\n");
            }
            let suffix = if ext.is_empty() { "bin" } else { &ext };
            let filename = format!("{:x}.{suffix}", Sha256::digest(fid.as_bytes()));
            let relative = format!("{gid}/{filename}");
            let path = dir.join(filename);
            tmp.persist(&path)?;
            Ok(Some((path, relative, name, size)))
        })();
        let (path, rel, name, size) = match result {
            Ok(Some(data)) => data,
            Ok(None) => return defer(db),
            Err(e) => {
                if policy.is_some() {
                    db.execute("UPDATE media_files SET attempts=attempts+1,status='failed' WHERE fid=? AND gid=?",params![fid,gid])?;
                }
                return Err(e);
            }
        };
        let size = i64::try_from(size)?;
        let tx = db.transaction()?;
        tx.execute("UPDATE media_files SET local_path=?,status='done',downloaded_at=?,file_size=? WHERE fid=? AND gid=?",params![rel,now(),size,fid,gid])?;
        tx.execute(
            "UPDATE messages SET media_local_path=? WHERE fid=? AND gid=? AND media_type=5",
            params![rel, fid, gid],
        )?;
        if is_generic_file_text(title) && !file_ext(&name).is_empty() {
            tx.execute(
                "UPDATE messages SET text=? WHERE fid=? AND gid=? AND text=? AND media_type=5",
                params![name, fid, gid, title],
            )?;
        }
        tx.commit()?;
        if policy.is_some() {
            let mut q = db.prepare(
                "SELECT CAST(mid AS TEXT) FROM messages WHERE gid=? AND fid=? AND media_type=5",
            )?;
            for mid in q
                .query_map(params![gid, fid], |r| r.get::<_, String>(0))?
                .flatten()
            {
                self.notify(json!({"type":"file_ready","gid":gid,"mid":mid}));
            }
        }
        Ok(Some((path, name)))
    }
}
