use super::*;
use std::os::windows::ffi::OsStringExt;

const LIMIT: u64 = 100 * 1024 * 1024;

#[link(name = "shlwapi")]
extern "system" {
    fn AssocQueryStringW(
        flags: u32,
        kind: i32,
        assoc: *const u16,
        extra: *const u16,
        buf: *mut u16,
        size: *mut u32,
    ) -> i32;
}

// 查询 HTTPS 默认浏览器，不依赖 .html 文件关联（可能是编辑器）。
fn browser() -> Result<PathBuf> {
    let protocol: Vec<u16> = "https\0".encode_utf16().collect();
    let mut buf = vec![0u16; 32768];
    let mut size = buf.len() as u32;
    // ASSOCF_IS_PROTOCOL, ASSOCSTR_EXECUTABLE
    let hr = unsafe {
        AssocQueryStringW(
            4096,
            2,
            protocol.as_ptr(),
            std::ptr::null(),
            buf.as_mut_ptr(),
            &mut size,
        )
    };
    let end = buf.iter().position(|&n| n == 0).unwrap_or(0);
    let path = PathBuf::from(std::ffi::OsString::from_wide(&buf[..end]));
    if hr != 0
        || !path.is_absolute()
        || !path.is_file()
        || file_ext(&path.to_string_lossy()) != "exe"
    {
        return Err("未找到默认浏览器，请另存后打开".into());
    }
    Ok(path)
}

fn html_name(name: &str) -> bool {
    matches!(file_ext(name).as_str(), "html" | "htm" | "xhtml")
}

fn stage(root: &Path, bytes: &[u8], name: &str) -> Result<PathBuf> {
    if !html_name(name) || bytes.is_empty() || bytes.len() as u64 > LIMIT {
        return Err("附件不是有效的 HTML 文件或超过 100 MiB".into());
    }
    let dir = root.join("cache/html-preview");
    fs::create_dir_all(&dir)?;
    if !dir.canonicalize()?.starts_with(root.canonicalize()?) {
        return Err("缓存目录无效".into());
    }
    // 只清理本功能生成的旧副本，不动原附件。
    for entry in fs::read_dir(&dir)?.flatten() {
        let n = entry.file_name();
        let n = n.to_string_lossy();
        if n.starts_with("preview-")
            && html_name(&n)
            && entry.file_type().is_ok_and(|t| t.is_file())
            && entry
                .metadata()
                .and_then(|m| m.modified())
                .is_ok_and(|t| t.elapsed().is_ok_and(|age| age.as_secs() > 86400))
        {
            let _ = fs::remove_file(entry.path());
        }
    }
    let suffix = if file_ext(name) == "xhtml" {
        ".xhtml"
    } else {
        ".html"
    };
    let mut file = tempfile::Builder::new()
        .prefix("preview-")
        .suffix(suffix)
        .tempfile_in(dir)?;
    std::io::Write::write_all(&mut file, bytes)?;
    let mut zone = file.path().as_os_str().to_os_string();
    zone.push(":Zone.Identifier");
    fs::write(zone, b"[ZoneTransfer]\r\nZoneId=3\r\n")?;
    Ok(file.into_temp_path().keep()?)
}

pub(super) fn open(root: &Path, path: &Path, name: &str) -> Result<Value> {
    let app = browser()?;
    // 新附件已经以正确扩展名落盘，只有旧缓存的 .bin 等需要补扩展名。
    let file = if html_name(&path.to_string_lossy()) {
        path.to_owned()
    } else {
        let mut bytes = Vec::new();
        fs::File::open(path)?
            .take(LIMIT + 1)
            .read_to_end(&mut bytes)?;
        stage(root, &bytes, name)?
    };
    let url = Url::from_file_path(file).map_err(|_| "文件路径无效")?;
    std::process::Command::new(app).arg(url.as_str()).spawn()?;
    Ok(json!({"ok":true}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "requires a configured desktop browser; does not launch it"]
    fn resolve_browser_only() {
        assert!(browser().unwrap().is_file());
    }
    #[test]
    fn isolated_html_copy() {
        let root = tempfile::tempdir().unwrap();
        let data = b"<html>test</html>";
        let file = stage(root.path(), data, "../demo.HTM").unwrap();
        assert!(file.starts_with(root.path().join("cache/html-preview")));
        assert_eq!(fs::read(file).unwrap(), data);
        assert!(stage(root.path(), data, "demo.html.exe").is_err());
        assert!(stage(root.path(), data, "demo.hta").is_err());
    }
}
