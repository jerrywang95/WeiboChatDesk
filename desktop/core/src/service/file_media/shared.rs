use super::*;
use std::sync::{Mutex, Weak};
const LIMIT: u64 = 100 * 1024 * 1024;

#[derive(Default)]
pub(crate) struct Flights {
    locks: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    #[cfg(test)]
    pub mock: std::sync::OnceLock<Box<dyn Fn(&str) -> Result<(Vec<u8>, String)> + Send + Sync>>,
}
impl Flights {
    pub(crate) fn get(&self, key: &str) -> Arc<Mutex<()>> {
        let mut locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(active) = locks.get(key).and_then(Weak::upgrade) {
            return active;
        }
        if locks.len() >= 256 {
            locks.retain(|_, v| v.strong_count() > 0);
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(key.to_owned(), Arc::downgrade(&lock));
        lock
    }
}
pub(super) fn load(a: &account::Account, url: &str, limit: u64) -> Result<(Vec<u8>, String)> {
    #[cfg(test)]
    if let Some(mock) = a.flights.mock.get() {
        return mock(url);
    }
    fetch(a, url, limit)
}
impl ChatService {
    pub(super) fn archived_image(&self, url: &str) -> Option<(PathBuf, String)> {
        let parsed = Url::parse(url).ok()?;
        if parsed.host_str() != Some("upload.api.weibo.com") || parsed.path() != "/2/mss/msget" {
            return None;
        }
        let fid = parsed
            .query_pairs()
            .find(|(k, _)| k == "fid")?
            .1
            .into_owned();
        let a = self.account.as_ref()?;
        let conn =
            Connection::open_with_flags(&self.db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .ok()?;
        let (gid,path,size):(i64,String,i64)=conn.query_row(
            "SELECT gid,local_path,file_size FROM media_files WHERE fid=? AND orig_url=? AND media_type=1 AND status='done'",
            params![fid,url],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).ok()?;
        if !self.groups.contains(&gid) || size == 0 {
            return None;
        }
        let actual = local_file(&a.root, &path).ok()?;
        let mime = mime_for(&path)?;
        if !mime.starts_with("image/") || actual.metadata().ok()?.len() != size as u64 {
            return None;
        }
        Some((actual, mime.to_owned()))
    }
}

pub(super) struct Original {
    pub ext: &'static str,
    data: Vec<u8>,
    cache: Option<(PathBuf, fs::File, u64)>,
}
fn extension(format: image::ImageFormat) -> &'static str {
    format.extensions_str().first().copied().unwrap_or("jpg")
}
fn cached(root: &Path, key: &str) -> Result<Option<Original>> {
    let dir = root.join("cache/native");
    let p = dir.join(key);
    let plain = crate::service::dedup::plain;
    if !plain(&root.join("cache"), true)
        || !plain(&dir, true)
        || !plain(&p, false)
        || !plain(&p.with_extension("mime"), false)
    {
        return Ok(None);
    }
    let file = fs::File::open(&p)?;
    let n = file.metadata()?.len();
    if n > LIMIT {
        return Err("too large".into());
    }
    let ext = if looks_heif(&p)? {
        "heic"
    } else {
        let reader =
            image::ImageReader::new(std::io::BufReader::new(&file)).with_guessed_format()?;
        let Some(format) = reader.format() else {
            return Ok(None);
        };
        if reader.into_dimensions().is_err() {
            return Ok(None);
        }
        extension(format)
    };
    Ok(Some(Original {
        ext,
        data: Vec::new(),
        cache: Some((p, file, n)),
    }))
}
pub(super) fn original(a: &account::Account, url: &str, key: &str) -> Result<Original> {
    target(&Url::parse(url)?)?;
    if let Some(hit) = cached(&a.root, key)? {
        return Ok(hit);
    }
    let (data, _) = load(a, url, LIMIT)?;
    Ok(Original {
        ext: if heif_header(&data) {
            "heic"
        } else {
            extension(image::guess_format(&data)?)
        },
        data,
        cache: None,
    })
}
impl Original {
    pub(super) fn install(self, dest: &Path) -> Result<u64> {
        let size = self.data.len() as u64;
        if let Some((cache, mut file, n)) = self.cache {
            // Stage a link, never expose a partially written archive. A cache
            // eviction or a volume without hard links falls back to local bytes.
            if let Ok(tmp) = tempfile::tempdir_in(dest.parent().ok_or("media")?) {
                let link = tmp.path().join("original");
                if fs::hard_link(&cache, &link).is_ok()
                    && fs::symlink_metadata(&link)?.is_file()
                    && crate::service::dedup::id(&fs::File::open(&link)?)?
                        == crate::service::dedup::id(&file)?
                    && fs::rename(&link, dest).is_ok()
                {
                    return Ok(n);
                }
            }
            file.seek(SeekFrom::Start(0))?;
            let mut tmp = tempfile::NamedTempFile::new_in(dest.parent().ok_or("media")?)?;
            if std::io::copy(&mut file.take(n + 1), tmp.as_file_mut())? != n {
                return Err("image changed".into());
            }
            tmp.as_file().sync_all()?;
            tmp.persist(dest)?;
            return Ok(n);
        }
        save(dest, &self.data)?;
        Ok(size)
    }
}
