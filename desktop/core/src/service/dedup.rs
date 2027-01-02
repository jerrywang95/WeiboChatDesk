//! Share only identical image data. Cache names remain disposable, media names
//! remain authoritative. No database changes, sidecar references or content store.
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{
        mpsc::{sync_channel, SyncSender},
        Mutex, MutexGuard, OnceLock,
    },
    thread,
    time::Duration,
};

static COMMIT: Mutex<()> = Mutex::new(());
pub(super) fn commit_guard() -> MutexGuard<'static, ()> {
    COMMIT.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Default)]
pub(super) struct Images(OnceLock<SyncSender<PathBuf>>);
impl Images {
    pub fn start(&self, root: &Path) {
        let root = root.to_owned();
        self.0.get_or_init(|| {
            let (tx, rx) = sync_channel::<PathBuf>(2048);
            let _ = thread::Builder::new()
                .name("image-dedup".into())
                .spawn(move || {
                    let mut index = Index::default();
                    // All expensive reads stay off the request, database and UI threads.
                    for sub in ["media", "cache/native", "cache/proxy"] {
                        let dir = root.join(sub);
                        if !plain(&root.join(sub.split('/').next().unwrap()), true) {
                            continue;
                        }
                        visit(&dir, sub != "cache/native", &mut |p| index.add(&root, p));
                    }
                    for path in rx {
                        index.add(&root, path);
                    }
                });
            tx
        });
    }
    pub fn record(&self, path: &Path) {
        if let Some(tx) = self.0.get() {
            let _ = tx.try_send(path.to_owned());
        }
    }
}
pub(super) fn plain(path: &Path, dir: bool) -> bool {
    let Ok(m) = fs::symlink_metadata(path) else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    if dir {
        m.is_dir()
    } else {
        m.is_file()
    }
}
fn visit(dir: &Path, nested: bool, f: &mut impl FnMut(PathBuf)) {
    if !plain(dir, true) {
        return;
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            if nested {
                visit(&e.path(), false, f)
            } else {
                f(e.path())
            }
        }
    }
}
fn hash(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn kind(root: &Path, p: &Path) -> Option<bool> {
    let rel = p.strip_prefix(root).ok()?;
    let mut parts = rel.iter().map(|s| s.to_str());
    let base = parts.next()??;
    let sub = parts.next()??;
    let shard = if (base, sub) == ("cache", "proxy") {
        if !plain(&root.join("cache/proxy"), true) {
            return None;
        }
        parts.next()??
    } else {
        ""
    };
    let name = parts.next()??;
    if parts.next().is_some()
        || !plain(&root.join(base), true)
        || !plain(p.parent()?, true)
        || !plain(p, false)
    {
        return None;
    }
    let stem = p.file_stem()?.to_str()?;
    let pic = matches!(
        p.extension().and_then(|s| s.to_str()),
        Some("jpg" | "jpeg" | "png" | "gif" | "webp" | "bmp")
    );
    match (base, sub) {
        ("media", "images") if pic => Some(true),
        ("media", gid) if pic && gid.bytes().all(|b| b.is_ascii_digit()) && hash(stem, 64) => {
            Some(true)
        }
        ("cache", "native") if hash(name, 64) => Some(false),
        ("cache", "proxy")
            if pic && hash(shard, 2) && hash(stem, 40) && stem.starts_with(shard) =>
        {
            Some(false)
        }
        _ => None,
    }
}
#[derive(Default)]
struct Index {
    media: HashMap<u64, Vec<PathBuf>>,
    cache: HashMap<u64, Vec<PathBuf>>,
}
impl Index {
    fn add(&mut self, root: &Path, path: PathBuf) {
        let Some(media) = kind(root, &path) else {
            return;
        };
        let Ok(m) = path.metadata() else { return };
        let size = m.len();
        if !(1..=100 * 1024 * 1024).contains(&size) {
            return;
        }
        let (own, other) = if media {
            (&mut self.media, &self.cache)
        } else {
            (&mut self.cache, &self.media)
        };
        let bucket = own.entry(size).or_default();
        if !bucket.contains(&path) {
            bucket.push(path.clone())
        }
        if let Some(candidates) = other.get(&size) {
            for candidate in candidates {
                let (src, dst) = if media {
                    (&path, candidate)
                } else {
                    (candidate, &path)
                };
                if share(root, src, dst).unwrap_or(false) && !media {
                    break;
                }
            }
        }
    }
}

#[cfg(windows)]
pub(super) fn id(f: &File) -> io::Result<(u64, u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed File keeps its handle alive and info is writable.
    if unsafe { GetFileInformationByHandle(f.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        info.dwVolumeSerialNumber as u64,
        (info.nFileIndexHigh as u64) << 32 | info.nFileIndexLow as u64,
        info.nNumberOfLinks as u64,
    ))
}
#[cfg(unix)]
pub(super) fn id(f: &File) -> io::Result<(u64, u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = f.metadata()?;
    Ok((m.dev(), m.ino(), m.nlink()))
}
fn stamp(f: &File) -> io::Result<((u64, u64, u64), u64, std::time::SystemTime)> {
    let m = f.metadata()?;
    Ok((id(f)?, m.len(), m.modified()?))
}
fn share(root: &Path, src: &Path, dst: &Path) -> io::Result<bool> {
    if kind(root, src) != Some(true) || kind(root, dst) != Some(false) {
        return Ok(false);
    }
    #[cfg(windows)]
    for p in [src, dst] {
        let mut zone = p.as_os_str().to_owned();
        zone.push(":Zone.Identifier");
        if Path::new(&zone).try_exists()? {
            return Ok(false);
        }
    }
    let mut a = File::open(src)?;
    let mut b = File::open(dst)?;
    let before = stamp(&a)?;
    let old = stamp(&b)?;
    if before.1 != old.1 || old.1 == 0 || old.1 > 100 * 1024 * 1024 {
        return Ok(false);
    }
    let (_, _, links) = old.0;
    if links > 1 {
        return Ok(true);
    }
    let mut left = vec![0u8; old.1.min(65536) as usize];
    let mut right = vec![0u8; left.len()];
    let mut remaining = old.1;
    while remaining > 0 {
        let n = left.len().min(remaining as usize);
        a.read_exact(&mut left[..n])?;
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n]
            || (remaining == old.1 && image::guess_format(&left[..n]).is_err())
        {
            return Ok(false);
        }
        remaining -= n as u64;
    }
    // Release comparison handles before replacing a link. Revalidate both
    // paths under the commit lock below, including their file identities.
    drop((a, b));
    // Stage on the destination volume. Unsupported filesystems and sharing
    // violations leave both originals untouched. Never unlink the destination.
    let dir = tempfile::Builder::new()
        .prefix(".dedup-")
        .tempdir_in(dst.parent().unwrap())?;
    let link = dir.path().join("image");
    {
        let _guard = commit_guard();
        if kind(root, src) != Some(true)
            || kind(root, dst) != Some(false)
            || stamp(&File::open(src)?)? != before
            || stamp(&File::open(dst)?)? != old
        {
            return Ok(false);
        }
        fs::hard_link(src, &link)?;
        fs::rename(&link, dst)?;
    }
    thread::sleep(Duration::from_millis(2));
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn put(p: &Path, bytes: &[u8]) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        super::super::file_media::save(p, bytes).unwrap();
    }
    fn links(p: &Path) -> u64 {
        id(&File::open(p).unwrap()).unwrap().2
    }
    const PIC: &[u8] = b"\x89PNG\r\n\x1a\ncontent";
    const ALT: &[u8] = b"\x89PNG\r\n\x1a\nchanged";
    #[test]
    fn both_orders_replacement_and_eviction() {
        for reverse in [false, true] {
            let tmp = tempfile::tempdir().unwrap();
            let r = tmp.path();
            let m = r.join("media/123").join(format!("{}.png", "b".repeat(64)));
            let c = r.join("cache/native").join("c".repeat(64));
            let mut ix = Index::default();
            for path in if reverse { [&c, &m] } else { [&m, &c] } {
                put(path, PIC);
                ix.add(r, path.to_owned());
            }
            assert_eq!(links(&m), 2);
            ix.add(r, c.clone());
            assert_eq!(links(&m), 2);
            put(&c, ALT);
            ix.add(r, c.clone());
            assert_eq!(links(&m), 1);
            assert_eq!(fs::read(&m).unwrap(), PIC);
            put(&c, PIC);
            ix.add(r, c.clone());
            assert_eq!(links(&m), 2);
            fs::remove_file(&c).unwrap();
            assert_eq!(fs::read(&m).unwrap(), PIC);
        }
    }
    #[test]
    fn startup_legacy_and_live_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let m = root.join("media/images/fid.jpg");
        let legacy = root
            .join("cache/proxy/ab")
            .join(format!("ab{}.jpg", "1".repeat(38)));
        let c = root.join("cache/native").join("d".repeat(64));
        for p in [&m, &legacy] {
            put(p, PIC)
        }
        let worker = Images::default();
        worker.start(root);
        put(&c, PIC);
        worker.record(&c);
        for _ in 0..200 {
            if links(&m) == 3 {
                break;
            }
            thread::sleep(Duration::from_millis(10))
        }
        assert_eq!(links(&m), 3);
        put(&m, ALT);
        assert_eq!(fs::read(&c).unwrap(), PIC);
        assert_eq!(fs::read(&legacy).unwrap(), PIC);
    }
    #[cfg(windows)]
    #[test]
    fn marked_downloads_are_excluded() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        let m = r.join("media/123").join(format!("{}.jpg", "a".repeat(64)));
        let c = r.join("cache/native").join("e".repeat(64));
        put(&m, PIC);
        put(&c, PIC);
        let mut zone = m.as_os_str().to_owned();
        zone.push(":Zone.Identifier");
        fs::write(zone, b"[ZoneTransfer]\r\nZoneId=3").unwrap();
        assert!(!share(r, &m, &c).unwrap());
        assert_eq!(links(&m), 1);
    }
    #[test]
    fn unmanaged_or_different_files_never_merge() {
        let tmp = tempfile::tempdir().unwrap();
        let r = tmp.path();
        let m = r.join("media/images/f.jpg");
        let c = r.join("cache/native").join("e".repeat(64));
        put(&m, PIC);
        put(&c, ALT);
        assert!(!share(r, &m, &c).unwrap());
        for path in [
            "cache/native/other",
            "cache/html-preview/x.jpg",
            "cache/proxy/ab/unrelated.jpg",
            "media/files/doc.jpg",
        ] {
            let p = r.join(path);
            put(&p, PIC);
            assert!(!share(r, &m, &p).unwrap());
            assert!(!share(r, &p, &c).unwrap());
        }
        assert_eq!(links(&m), 1);
        assert_eq!(fs::read(&c).unwrap(), ALT);
    }
}
