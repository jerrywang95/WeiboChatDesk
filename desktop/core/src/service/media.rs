use super::*;
use axum::{
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use reqwest::{blocking::Client, redirect::Policy, Url};
use sha2::{Digest, Sha256};
use std::{
    io::{Read, Seek, SeekFrom},
    time::Duration,
};

fn allowed(host: &str, list: &[&str]) -> bool {
    list.iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}
fn target(url: &Url) -> Result<bool> {
    let host = url.host_str().ok_or("host")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !allowed(
            host,
            &[
                "sinaimg.cn",
                "sina.com.cn",
                "sina.com",
                "weibo.com",
                "weibo.cn",
                "sinajs.cn",
                "weibocdn.com",
                "qpic.cn",
                "hdslb.com",
            ],
        )
    {
        return Err("host denied".into());
    }
    Ok(url.scheme() == "https" && allowed(host, &["weibo.com", "weibo.cn"]))
}
fn referer(url: &Url) -> &'static str {
    if url
        .host_str()
        .is_some_and(|h| h == "qpic.cn" || h.ends_with(".qpic.cn"))
    {
        // 微信图床有防盗链：带微博 Referer 只会拿回占位图。
        "https://mp.weixin.qq.com/"
    } else {
        "https://weibo.com/"
    }
}
fn open_remote(
    a: &account::Account,
    source: &str,
    range: &str,
) -> Result<reqwest::blocking::Response> {
    let client=Client::builder().redirect(Policy::none()).connect_timeout(Duration::from_secs(15)).timeout(Duration::from_secs(if range.is_empty(){120}else{300})).user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36").build()?;
    let mut url = Url::parse(source)?;
    for _ in 0..6 {
        let auth = target(&url)?;
        let mut req = client
            .get(url.clone())
            .header("Referer", referer(&url));
        if auth {
            req = req.header("Cookie", &a.cookie)
        }
        if !range.is_empty() {
            if !regex::Regex::new(r"^bytes=[0-9]{0,18}-[0-9]{0,18}$")?.is_match(range)
                || range == "bytes=-"
            {
                return Err("invalid range".into());
            }
            req = req.header("Range", range);
        }
        let res = req.send()?;
        if res.status().is_redirection() {
            url = url.join(res.headers().get("location").ok_or("redirect")?.to_str()?)?;
            continue;
        }
        return Ok(res.error_for_status()?);
    }
    Err("redirect limit".into())
}
pub(super) fn fetch(a: &account::Account, source: &str, limit: u64) -> Result<(Vec<u8>, String)> {
    let (bytes, mime, _) = fetch_meta(a, source, limit)?;
    Ok((bytes, mime))
}
/// 同 `fetch`，额外带回服务端 Content-Disposition 里的文件名（可能为空）。
pub(super) fn fetch_named(a: &account::Account, source: &str, limit: u64) -> Result<(Vec<u8>, String, String)> {
    fetch_meta(a, source, limit)
}
fn fetch_meta(a: &account::Account, source: &str, limit: u64) -> Result<(Vec<u8>, String, String)> {
    let res = open_remote(a, source, "")?;
    let mime = res
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .to_string();
    let cd = res
        .headers()
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let name = sanitize_name(&filename_from_disposition(cd));
    if res.content_length().is_some_and(|n| n > limit) {
        return Err("too large".into());
    }
    let mut bytes = vec![];
    res.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit || bytes.is_empty() {
        return Err("invalid payload".into());
    }
    Ok((bytes, mime, name))
}
const INLINE_FILE_EXTS: &[&str] = &[
    "pdf", "html", "htm", "xhtml", "txt", "md", "markdown", "log", "json", "jsonl", "xml",
    "svg", "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "mp3", "wav", "ogg", "m4a",
    "flac", "mp4", "webm", "m4v", "mov",
];
const BLOCKED_OPEN_EXTS: &[&str] = &[
    "exe", "bat", "cmd", "com", "scr", "pif", "msi", "msp", "ps1", "psm1", "vbs", "vbe", "js",
    "jse", "wsf", "wsh", "hta", "lnk", "reg", "cpl", "jar", "inf", "scf", "url",
];

/// 文件消息的占位文本（与网页版 weibo_im/db.py 的 _GENERIC_FILE_TEXT 保持一致）。
const GENERIC_FILE_TEXT: &[&str] = &[
    "", "文件消息", "分享文件", "文件", "群文件", "下载文件", "未命名文件", "[文件]", "File message",
];
pub(super) fn is_generic_file_text(text: &str) -> bool {
    GENERIC_FILE_TEXT.contains(&text.trim())
}

pub(super) fn file_ext(name: &str) -> String {
    name.trim()
        .rsplit_once('.')
        .map(|(_, e)| e.trim().to_ascii_lowercase())
        .filter(|e| (1..=8).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric()))
        .unwrap_or_default()
}

pub(super) fn mime_for(name: &str) -> Option<&'static str> {
    Some(match file_ext(name).as_str() {
        "pdf" => "application/pdf",
        "html" | "htm" => "text/html",
        "xhtml" => "application/xhtml+xml",
        "txt" | "md" | "markdown" | "log" => "text/plain",
        "json" | "jsonl" => "application/json",
        "xml" => "text/xml",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "ogg" => "audio/ogg",
        "m4a" => "audio/mp4",
        "flac" => "audio/flac",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "zip" => "application/zip",
        "csv" => "text/csv",
        "rtf" => "application/rtf",
        "epub" => "application/epub+zip",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "7z" => "application/x-7z-compressed",
        "rar" => "application/vnd.rar",
        _ => return None,
    })
}

pub(super) fn sanitize_name(name: &str) -> String {
    let base = name.replace('\\', "/");
    let base = base.rsplit('/').next().unwrap_or_default();
    let mut out: String = base
        .chars()
        .map(|c| {
            if c.is_control() || matches!(c, '"' | '\\' | '/' | ':' | '*' | '?' | '<' | '>' | '|') {
                '_'
            } else {
                c
            }
        })
        .collect();
    out = out.trim_matches(|c: char| c == ' ' || c == '.').to_string();
    if out.is_empty() {
        return String::new();
    }
    if out.chars().count() > 180 {
        let ext = file_ext(&out);
        let suffix = if ext.is_empty() {
            String::new()
        } else {
            format!(".{ext}")
        };
        let keep = 180usize.saturating_sub(suffix.chars().count());
        out = out
            .chars()
            .take(keep)
            .collect::<String>()
            .trim_end_matches('.')
            .to_string()
            + &suffix;
    }
    out
}

fn disposition(inline: bool, name: &str) -> String {
    let mut ascii: String = name
        .chars()
        .filter(|c| c.is_ascii() && !c.is_ascii_control())
        .map(|c| if c == '"' { '\'' } else { c })
        .collect();
    ascii = ascii.trim().to_string();
    let stem = ascii.rsplit_once('.').map(|(s, _)| s).unwrap_or(&ascii);
    if stem.trim_matches(|c: char| " _.-".contains(c)).is_empty() {
        let ext = file_ext(name);
        ascii = if ext.is_empty() {
            "download".to_string()
        } else {
            format!("download.{ext}")
        };
    }
    format!(
        "{}; filename=\"{}\"; filename*=UTF-8''{}",
        if inline { "inline" } else { "attachment" },
        ascii,
        crate::message::escape(name)
    )
}

fn is_active_doc(mime: &str) -> bool {
    matches!(
        mime,
        "text/html" | "application/xhtml+xml" | "image/svg+xml" | "text/xml"
            | "application/xml" | "application/octet-stream"
    )
}

pub(super) fn binary(
    bytes: Vec<u8>,
    mime: &str,
    name: &str,
    total: u64,
    start: Option<u64>,
) -> Response {
    let mt = mime
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let safe: &str = if matches!(
        mt.as_str(),
        "image/jpeg"
            | "image/png"
            | "image/gif"
            | "image/webp"
            | "image/bmp"
            | "image/x-icon"
            | "image/svg+xml"
            | "video/mp4"
            | "video/webm"
            | "video/quicktime"
            | "audio/mpeg"
            | "audio/amr"
            | "audio/mp4"
            | "audio/wav"
            | "audio/ogg"
            | "audio/flac"
            | "application/pdf"
            | "text/plain"
            | "text/csv"
            | "text/html"
            | "application/xhtml+xml"
            | "text/xml"
            | "application/json"
            | "application/rtf"
            | "application/zip"
            | "application/x-7z-compressed"
            | "application/vnd.rar"
            | "application/epub+zip"
            | "application/msword"
            | "application/vnd.ms-excel"
            | "application/vnd.ms-powerpoint"
            | "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            | "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            | "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    ) {
        &mt
    } else {
        "application/octet-stream"
    };
    let length = bytes.len() as u64;
    let mut response = bytes.into_response();
    if let Some(from) = start {
        *response.status_mut() = StatusCode::PARTIAL_CONTENT;
        response.headers_mut().insert(
            header::CONTENT_RANGE,
            format!("bytes {from}-{}/{total}", from + length - 1)
                .parse()
                .unwrap(),
        );
    }
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, safe.parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::ACCEPT_RANGES, "bytes".parse().unwrap());
    if is_active_doc(safe) {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"
                .parse()
                .unwrap(),
        );
    }
    let safe_name = sanitize_name(name);
    if !safe_name.is_empty() {
        let inline = INLINE_FILE_EXTS.contains(&file_ext(&safe_name).as_str());
        headers.insert(
            header::CONTENT_DISPOSITION,
            disposition(inline, &safe_name).parse().unwrap(),
        );
    } else if safe == "application/octet-stream" {
        headers.insert(
            header::CONTENT_DISPOSITION,
            "attachment; filename=\"download\"".parse().unwrap(),
        );
    }
    response
}
fn serve(path: &Path, mime: &str, name: &str, range: &str) -> Result<Response> {
    let mime = mime_for(name).unwrap_or(mime);
    let mut f = fs::File::open(path)?;
    let len = f.metadata()?.len();
    let mut start = None;
    let mut end = len;
    if let Some((l, r)) = range.strip_prefix("bytes=").and_then(|v| v.split_once('-')) {
        let offset = if l.is_empty() {
            len.saturating_sub(r.parse()?)
        } else {
            l.parse()?
        };
        if !r.is_empty() && !l.is_empty() {
            end = r.parse::<u64>()?.saturating_add(1).min(len)
        }
        if offset >= end {
            return Ok((
                StatusCode::RANGE_NOT_SATISFIABLE,
                [(header::CONTENT_RANGE, format!("bytes */{len}"))],
            )
                .into_response());
        }
        f.seek(SeekFrom::Start(offset))?;
        start = Some(offset);
    }
    let n = end - start.unwrap_or_default();
    if n > 1024 * 1024 {
        let mut res = binary(Vec::new(), mime, name, len, None);
        if let Some(first) = start {
            *res.status_mut() = StatusCode::PARTIAL_CONTENT;
            res.headers_mut().insert(
                header::CONTENT_RANGE,
                format!("bytes {first}-{}/{len}", end - 1).parse()?,
            );
        }
        res.headers_mut().insert(header::CONTENT_LENGTH, n.into());
        *res.body_mut() = pipe(f.take(n), None);
        return Ok(res);
    }
    let mut bytes = vec![];
    f.take(n).read_to_end(&mut bytes)?;
    if bytes.len() as u64 != n {
        return Err("file changed".into());
    }
    Ok(binary(bytes, mime, name, len, start))
}
fn convert_voice(src: &Path, dst: &Path) -> Result<()> {
    let exe = std::env::current_exe()?
        .parent()
        .ok_or("location")?
        .join("runtime/media/ffmpeg.exe");
    let mut cmd = std::process::Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let temp = tempfile::NamedTempFile::new_in(dst.parent().ok_or("cache")?)?;
    if !cmd
        .args([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-protocol_whitelist",
            "file",
            "-f",
            "amr",
            "-i",
        ])
        .arg(src)
        .args(["-vn", "-f", "mp3"])
        .arg(temp.path())
        .status()?
        .success()
    {
        return Err("audio conversion failed".into());
    }
    temp.persist(dst)?;
    Ok(())
}
pub(super) fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let parent = path.parent().ok_or("parent")?;
    fs::create_dir_all(parent)?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}
impl ChatService {
    pub fn media(&self, route: &str, p: &Params, range: &str) -> Result<Response> {
        let a = self.account.as_ref().ok_or("offline")?;
        let arg = |k: &str| p.get(k).map(String::as_str).unwrap_or_default();
        let mut url = arg("u").to_owned();
        let name = arg("name");
        if route == "media" || route == "audio" {
            let h = History::open(&self.db)?;
            let (gid,origin,path)=h.0.query_row(if route=="audio"{"SELECT gid,media_orig_url,media_local_path FROM messages WHERE mid=? AND media_type=4"}else{"SELECT gid,media_orig_url,media_local_path FROM messages WHERE fid=? AND fid<>'' LIMIT 1"},[if route=="audio"{arg("mid")}else{arg("fid")}],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)))?;
            if !self.groups.contains(&gid) {
                return Err("group".into());
            }
            if route == "media" && !path.is_empty() {
                let actual = local_file(&a.root, &path)?;
                if looks_heif(&actual)? {
                    // 本地已下载的 iPhone 原图（.HEIC）同样过不了 Chromium 的解码器：
                    // 与 /api/proxy 一样转成 JPEG（缓存到 cache/native），不能原样下发。
                    let cache_root = a.root.join("cache/native");
                    fs::create_dir_all(&cache_root)?;
                    let key = format!("{:x}", Sha256::digest(path.as_bytes()));
                    let jpg = cache_root.join(format!("{key}.local.jpg"));
                    if !jpg.is_file() {
                        let temp = tempfile::NamedTempFile::new_in(&cache_root)?;
                        if convert_heic(&actual, temp.path(), &cache_root).is_ok()
                            && temp.as_file().metadata()?.len() > 0
                        {
                            temp.persist(&jpg)?;
                        }
                    }
                    if jpg.is_file() {
                        return serve(&jpg, "image/jpeg", name, range);
                    }
                }
                let stored = actual
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default();
                let mime = mime_for(name)
                    .or_else(|| mime_for(stored))
                    .unwrap_or("application/octet-stream");
                return serve(&actual, mime, name, range);
            }
            url = origin;
        }
        if route == "fileinfo" {
            return fileinfo(a, &url, name);
        }
        let mut duration = arg("dur").parse::<f64>().unwrap_or_default();
        let mut cache_id = url.clone();
        if route == "video" && !arg("oid").is_empty() {
            let info = remote::video(arg("oid"))?;
            duration = info["duration"].as_f64().unwrap_or_default();
            let quality = if info["urls"][arg("q")].is_string() {
                arg("q")
            } else {
                info["default"].as_str().ok_or("quality")?
            };
            url = info["urls"][quality].as_str().ok_or("video")?.to_owned();
            cache_id = format!("{}-{quality}", arg("oid"));
        }
        let key = format!("{:x}", Sha256::digest(cache_id.as_bytes()));
        let root = a.root.join("cache/native");
        fs::create_dir_all(&root)?;
        if !root.canonicalize()?.starts_with(a.root.canonicalize()?) {
            return Err("cache".into());
        }
        let file = root.join(&key);
        let info = file.with_extension("mime");
        if route == "video" && arg("rv") != "2" && !(file.is_file() && info.is_file()) {
            let upstream = open_remote(a, &url, range)?;
            return stream_mp4(upstream, if duration <= 600. { Some(file) } else { None });
        }
        let mime = if file.is_file() && info.is_file() {
            fs::read_to_string(info)?
        } else {
            let (bytes, typ) = fetch(a, &url, 256 * 1024 * 1024)?;
            save(&file, &bytes)?;
            save(&info, typ.as_bytes())?;
            typ
        };
        if route == "proxy" && looks_heif(&file)? {
            // iPhone 原图（msget imageType=origin）常是 HEIC，Chromium 不能解码：转成 JPEG 再下发。
            // v2：FFmpeg 7.1 会把 HEIC 的 tile grid 当 48 个独立 512×512 视频流、只解码第一块；
            // 这里改为逐块解出再用 ispe 拼回完整尺寸，缓存文件名也换掉，避开旧的 512×512 坏图。
            let jpg = root.join(format!("{key}.full.jpg"));
            if !jpg.is_file() {
                let temp = tempfile::NamedTempFile::new_in(&root)?;
                if convert_heic(&file, temp.path(), &root).is_ok() && temp.as_file().metadata()?.len() > 0 {
                    temp.persist(&jpg)?;
                }
            }
            if jpg.is_file() {
                return serve(&jpg, "image/jpeg", name, range);
            }
        }
        if route == "audio" && arg("raw") != "1" {
            let mp3 = file.with_extension("mp3");
            if !mp3.exists() {
                convert_voice(&file, &mp3)?
            }
            return serve(&mp3, "audio/mpeg", "", range);
        }
        if route == "video" && arg("rv") == "2" {
            let normalized = file.with_extension("upright.mp4");
            if !normalized.exists() {
                let temp = tempfile::NamedTempFile::new_in(&root)?;
                if convert(&file, temp.path(), true).is_ok() {
                    temp.persist(&normalized)?;
                }
            }
            if normalized.exists() {
                return serve(&normalized, "video/mp4", "", range);
            }
        }
        serve(
            &file,
            if route == "video" { "video/mp4" } else { &mime },
            name,
            range,
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn cookie_scope() {
        for (s, expected) in [
            ("https://upload.api.weibo.com/2/", Some(true)),
            ("http://weibo.com/", Some(false)),
            ("https://wx1.sinaimg.cn/a", Some(false)),
            ("https://evilweibo.com/a", None),
            ("https://weibo.com@127.0.0.1/", None),
            ("https://weibo.com:8443/", None),
        ] {
            assert_eq!(target(&Url::parse(s).unwrap()).ok(), expected)
        }
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn filename_from_disposition(cd: &str) -> String {
    let lower = cd.to_ascii_lowercase();
    if let Some(idx) = lower.find("filename*") {
        let rest = &cd[idx + 9..];
        if let Some(eq) = rest.find('=') {
            let mut value = rest[eq + 1..]
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .trim_matches('"')
                .to_string();
            if let Some(pos) = value.find("''") {
                value = value[pos + 2..].to_string();
            }
            return percent_decode(&value);
        }
    }
    if let Some(idx) = lower.find("filename") {
        let rest = &cd[idx + 8..];
        if let Some(eq) = rest.find('=') {
            let value = rest[eq + 1..]
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .trim_matches('"');
            return percent_decode(&value.replace('+', " "));
        }
    }
    String::new()
}

/// HEIC/HEIF 转 JPEG，支持 tiled HEIC（iPhone 原图常见）：
/// FFmpeg 7.1 的 mov 解复用器把 HEIC tile grid 拆成 N 个瓦片流，一次 `-map 0:v`
/// 能把所有瓦片写成 PNG；再用容器里的 `ispe` 尺寸算出列/行拼回完整大图。
/// 非 tiled 的普通 HEIC 只有一个流，直接编码即可。
fn convert_heic(src: &Path, dest: &Path, cache_root: &Path) -> Result<()> {
    const MAX_SIDE: u32 = 4096;
    let dir = tempfile::Builder::new().prefix("heic-").tempdir_in(cache_root)?;
    let pattern = dir.path().join("t_%04d.png");
    let mut cmd = ffmpeg()?;
    cmd.args(["-y", "-v", "error", "-i"])
        .arg(src)
        .args(["-map", "0:v", "-c:v", "png"])
        .arg(&pattern);
    let out = cmd.output()?;
    if !out.status.success() {
        return Err("heic decode".into());
    }
    let mut paths: Vec<_> = fs::read_dir(dir.path())?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("png"))
        .collect();
    paths.sort();
    if paths.is_empty() {
        return Err("heic empty".into());
    }
    let tiles = paths
        .iter()
        .map(|p| image::open(p).map_err(|_| "heic tile decode"))
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let (tw, th) = (tiles[0].width(), tiles[0].height());
    if tw == 0 || th == 0 || tiles.iter().any(|t| t.width() != tw || t.height() != th) {
        return Err("heic tile size".into());
    }
    let mut img = if tiles.len() == 1 {
        tiles[0].to_rgb8()
    } else {
        // 解析 ISO BMFF 的 ispe 盒子（20 字节：size/type/verflags/width/height），
        // 找能和瓦片数/尺寸对上的完整图尺寸；瓦片按 row-major 排列（HEIF grid 规范）。
        let raw = fs::read(src)?;
        let mut candidates: Vec<(u32, u32)> = Vec::new();
        let mut i = 12usize;
        while i + 20 <= raw.len() {
            if raw[i + 4..i + 8] == *b"ispe"
                && u32::from_be_bytes(raw[i..i + 4].try_into().unwrap()) == 20
            {
                let w = u32::from_be_bytes(raw[i + 12..i + 16].try_into().unwrap());
                let h = u32::from_be_bytes(raw[i + 16..i + 20].try_into().unwrap());
                if w > 0 && h > 0 && w <= 20000 && h <= 20000 {
                    candidates.push((w, h));
                }
            }
            i += 1;
        }
        let count = tiles.len();
        let mut pick: Option<(u32, u32, u32, u32)> = None; // w,h,cols,rows
        for (w, h) in candidates {
            let cols = (w + tw - 1) / tw;
            let rows = (h + th - 1) / th;
            if cols >= 1
                && rows >= 1
                && (cols as usize) * (rows as usize) == count
                && w <= cols * tw
                && h <= rows * th
            {
                if pick.map_or(true, |(pw, ph, _, _)| (w as u64 * h as u64) > (pw as u64 * ph as u64)) {
                    pick = Some((w, h, cols, rows));
                }
            }
        }
        let (w, h, cols, _rows) = pick.ok_or("heic grid")?;
        let mut canvas = image::RgbImage::new(w, h);
        for (idx, tile) in tiles.iter().enumerate() {
            let x = ((idx as u32) % cols) * tw;
            let y = ((idx as u32) / cols) * th;
            image::imageops::replace(&mut canvas, &tile.to_rgb8(), x as i64, y as i64);
        }
        canvas
    };
    if img.width() > MAX_SIDE || img.height() > MAX_SIDE {
        let scale = MAX_SIDE as f64 / img.width().max(img.height()) as f64;
        let nw = ((img.width() as f64 * scale).round() as u32).max(1);
        let nh = ((img.height() as f64 * scale).round() as u32).max(1);
        img = image::imageops::resize(&img, nw, nh, image::imageops::FilterType::Lanczos3);
    }
    let file = std::fs::File::create(dest)?;
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(
        std::io::BufWriter::new(file),
        88,
    );
    enc.encode_image(&img)?;
    Ok(())
}

fn looks_heif(path: &Path) -> Result<bool> {
    use std::io::Read;
    let mut handle = fs::File::open(path)?;
    let mut head = [0u8; 12];
    let n = handle.read(&mut head)?;
    if n < 12 || &head[4..8] != b"ftyp" {
        return Ok(false);
    }
    let brand = &head[8..12];
    Ok([
        b"heic".as_slice(),
        b"heix",
        b"hevc",
        b"hevx",
        b"heim",
        b"heis",
        b"hevm",
        b"hevs",
        b"mif1",
        b"msf1",
    ]
    .iter()
    .any(|b| brand.eq_ignore_ascii_case(*b)))
}

fn fileinfo(a: &account::Account, url: &str, hint: &str) -> Result<Response> {
    static CACHE: LazyLock<std::sync::Mutex<HashMap<String, (i64, Value)>>> =
        LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));
    {
        let cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((at, v)) = cache.get(url) {
            if now() - *at < 3_600_000 {
                return Ok(Json(v.clone()).into_response());
            }
        }
    }
    let res = open_remote(a, url, "")?;
    let headers = res.headers();
    let cd = headers
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let mut name = sanitize_name(&filename_from_disposition(cd));
    if name.is_empty() {
        name = sanitize_name(hint);
    }
    let size = headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let ctype = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_string();
    let value = json!({"name": name, "size": size, "content_type": ctype});
    {
        let mut cache = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if cache.len() > 512 {
            cache.clear();
        }
        cache.insert(url.to_string(), (now(), value.clone()));
    }
    Ok(Json(value).into_response())
}

#[cfg(windows)]
#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteW(
        hwnd: *mut std::ffi::c_void,
        lpoperation: *const u16,
        lpfile: *const u16,
        lpparameters: *const u16,
        lpdirectory: *const u16,
        nshowcmd: i32,
    ) -> *mut std::ffi::c_void;
}

fn local_file(root: &Path, raw: &str) -> Result<PathBuf> {
    if raw.is_empty() {
        return Err("empty path".into());
    }
    let media = root.join("media").canonicalize()?;
    let path = media.join(raw).canonicalize()?;
    if !media.starts_with(root.canonicalize()?) || !path.starts_with(&media) || !path.is_file() {
        return Err("outside media".into());
    }
    Ok(path)
}
impl ChatService {
    pub(super) fn open_file(&self, url: &str) -> Result<Value> {
        let a = self.account.as_ref().ok_or("offline")?;
        let target = Url::parse("http://localhost/")?.join(url)?;
        let (actual, display_name) = if target.path() == "/api/media" {
            let fid = target
                .query_pairs()
                .find(|(k, _)| k == "fid")
                .map(|(_, v)| v.into_owned())
                .filter(|v| !v.is_empty())
                .ok_or("缺少文件地址")?;
            let h = History::open(&self.db)?;
            let (gid, path, text) = h.0.query_row(
                "SELECT gid,media_local_path,text FROM messages WHERE fid=? AND media_type=5 LIMIT 1",
                [fid],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    ))
                },
            )?;
            if !self.groups.contains(&gid) {
                return Err("文件不在当前群列表中".into());
            }
            let actual = local_file(&a.root, &path)?;
            let name = target
                .query_pairs()
                .find(|(k, _)| k == "name")
                .map(|(_, v)| v.into_owned())
                .filter(|v| !v.is_empty())
                .unwrap_or_else(|| {
                    let t = text.trim().trim_start_matches("[文件]").trim();
                    t.rsplit(['/', '\\']).next().unwrap_or_default().to_string()
                });
            (actual, name)
        } else if let Some(rel) = target.path().strip_prefix("/media/") {
            let actual = local_file(&a.root, &percent_decode(rel))?;
            (actual, String::new())
        } else {
            return Err("只能打开本地媒体文件".into());
        };
        let stored_ext = actual
            .extension()
            .and_then(|v| v.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let name_ext = file_ext(&display_name);
        if BLOCKED_OPEN_EXTS.contains(&stored_ext.as_str())
            || BLOCKED_OPEN_EXTS.contains(&name_ext.as_str())
        {
            return Err("出于安全考虑，该类型文件不直接打开；请另存后自行处理".into());
        }
        #[cfg(windows)]
        {
            let path = actual.to_str().ok_or("路径不可用")?;
            let verb: Vec<u16> = "open\0".encode_utf16().collect();
            let file: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
            // 与 Python os.startfile 等价：交给 ShellExecuteW 用系统默认程序打开。
            let r = unsafe {
                ShellExecuteW(
                    std::ptr::null_mut(),
                    verb.as_ptr(),
                    file.as_ptr(),
                    std::ptr::null(),
                    std::ptr::null(),
                    1,
                )
            };
            if (r as isize) <= 32 {
                return Err("无法用系统程序打开该文件；请另存后自行处理".into());
            }
            Ok(json!({"ok":true}))
        }
        #[cfg(not(windows))]
        {
            Err("unsupported platform".into())
        }
    }
    pub(super) fn render(&self, h: &History, records: Vec<Record>) -> Result<Value> {
        if self.account.is_none() {
            return Ok(items(records));
        }
        let a = self.account.as_ref().unwrap();
        let mut recalled = HashMap::new();
        let mut result = vec![];
        let mut stmt=h.0.prepare_cached("SELECT recall_mids,coalesce(recall_by,''),sender_name,raw_json FROM messages WHERE gid=? AND msg_type=331 ORDER BY id")?;
        let mut seen = std::collections::HashSet::new();
        for record in records {
            let v = raw_record(record);
            let gid = integer(&v["gid"]).ok_or("gid")?;
            if !self.groups.contains(&gid) {
                continue;
            }
            if seen.insert(gid) {
                let mut rows = stmt.query([gid])?;
                while let Some(row) = rows.next()? {
                    let mids: Value =
                        serde_json::from_str(&row.get::<_, String>(0)?).unwrap_or_default();
                    let mut by = row.get::<_, String>(1)?;
                    // 旧归档里 recall_by 列可能为空（推送只在 raw.info.recall_text 里写了撤回人）；
                    // 与 Python recall_map 同口径：有 recall_text 才用 sender_name 署名。
                    if by.trim().is_empty() {
                        let raw: Value = serde_json::from_str(&row.get::<_, String>(3)?)
                            .unwrap_or(Value::Null);
                        let rt = raw["info"]["recall_text"]
                            .as_str()
                            .or_else(|| raw["recall_text"].as_str())
                            .unwrap_or("")
                            .trim();
                        if !rt.is_empty() {
                            by = row.get::<_, String>(2)?;
                        }
                    }
                    for m in mids.as_array().into_iter().flatten() {
                        let id = m
                            .as_str()
                            .map(str::to_owned)
                            .unwrap_or_else(|| m.to_string());
                        recalled.insert((gid, id), by.clone());
                    }
                }
            }
            let mid = v["mid"].as_str().unwrap_or_default();
            let by = recalled.get(&(gid, mid.to_owned())).map(String::as_str);
            let mut note = "一条消息被撤回".to_string();
            if v["msg_type"] == 331 {
                let mids: Value =
                    serde_json::from_str(v["recall_mids"].as_str().unwrap_or_default())
                        .unwrap_or_default();
                let mut authors = std::collections::HashSet::new();
                for id in mids
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    let author =
                        h.0.query_row(
                            "SELECT sender_name FROM messages WHERE gid=? AND mid=?",
                            params![gid, id],
                            |r| r.get::<_, String>(0),
                        )
                        .unwrap_or_default();
                    authors.insert(author);
                }
                if authors.len() == 1 {
                    if let Some(name) = authors.iter().next().filter(|s| !s.is_empty()) {
                        note = format!("{name} 的一条消息被撤回")
                    }
                }
            }
            let mut local = String::new();
            let mut size = 0;
            if matches!(integer(&v["media_type"]), Some(1 | 5)) {
                if let Some(fid) = v["fid"].as_str().filter(|v| !v.is_empty()) {
                    if let Ok(file) =
                        local_file(&a.root, v["media_local_path"].as_str().unwrap_or_default())
                    {
                        local = format!("/api/media?fid={}", crate::message::escape(fid));
                        size = file.metadata()?.len() as i64;
                    }
                }
            }
            if let Some(item) = crate::message::display(&v, &local, size, &note, by) {
                result.push(item)
            }
        }
        Ok(json!(result))
    }
}

pub(super) fn ffmpeg() -> Result<std::process::Command> {
    let bin = std::env::current_exe()?
        .parent()
        .ok_or("directory")?
        .join("runtime/media/ffmpeg.exe");
    #[cfg(test)]
    let bin = if bin.exists() {
        bin
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../target/codec/ffmpeg-7.1.3/ffmpeg.exe")
    };
    let mut cmd = std::process::Command::new(bin);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.args(["-nostdin", "-hide_banner", "-protocol_whitelist", "file"]);
    Ok(cmd)
}
pub(super) fn convert(src: &Path, dest: &Path, video: bool) -> Result<()> {
    use std::process::Stdio;
    let mut cmd = ffmpeg()?;
    cmd.args(["-y", "-v", "error", "-i"]).arg(src);
    if video {
        cmd.args([
            "-map",
            "0:v:0",
            "-map",
            "0:a:0?",
            "-c:v",
            "libx264",
            "-threads",
            "3",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
        ]);
    } else {
        cmd.args([
            "-frames:v",
            "1",
            "-q:v",
            "3",
            "-f",
            "image2",
            "-c:v",
            "mjpeg",
        ]);
    }
    let mut child = cmd
        .arg(dest)
        .stderr(Stdio::null())
        .stdout(Stdio::null())
        .spawn()?;
    let started = std::time::Instant::now();
    loop {
        if let Some(code) = child.try_wait()? {
            if code.success() && dest.metadata()?.len() > 0 {
                return Ok(());
            }
            return Err("codec".into());
        }
        if started.elapsed() > Duration::from_secs(180) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("codec timeout".into());
        }
        std::thread::sleep(Duration::from_millis(60));
    }
}
pub(super) fn jpeg(path: &Path, dest: &Path) -> Result<()> {
    if let Ok(img) = image::ImageReader::open(path)?
        .with_guessed_format()?
        .decode()
    {
        img.into_rgb8()
            .save_with_format(dest, image::ImageFormat::Jpeg)?;
        Ok(())
    } else {
        convert(path, dest, false)
    }
}
fn image_sender_allowed(whitelist: &str, sender_id: i64) -> bool {
    let raw = whitelist.trim();
    raw.is_empty()
        || raw
            .split(',')
            .filter_map(|part| part.trim().parse::<i64>().ok())
            .any(|uid| uid == sender_id)
}
impl account::Account {
    pub(super) fn enqueue(&self, msg: &Value) -> Result<()> {
        let Some(kind @ (1 | 5)) = integer(&msg["media_type"]) else {
            return Ok(());
        };
        let Some(fid) = msg["fid"].as_str().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let conn = Connection::open(&self.db)?;
        if kind == 1 {
            // 与网页版下载器一致：图片下载白名单（config.image_whitelist，空=全部下载）。
            let whitelist: String = conn
                .query_row(
                    "SELECT value FROM config WHERE key='image_whitelist'",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or_default();
            let sender = integer(&msg["sender_id"]).unwrap_or_default();
            if !image_sender_allowed(&whitelist, sender) {
                return Ok(());
            }
        }
        conn.execute("INSERT OR IGNORE INTO media_files(fid,gid,mid,media_type,orig_url,created_at) VALUES(?,?,?,?,?,?)",params![fid,integer(&msg["gid"]),msg["mid"].as_str(),kind,msg["media_orig_url"].as_str(),now()])?;
        Ok(())
    }
    pub(super) fn download_one(&self) -> Result<bool> {
        let mut conn = Connection::open(&self.db)?;
        conn.busy_timeout(Duration::from_secs(10))?;
        let mut next = None;
        for g in self
            .picked
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| integer(&v["id"]))
        {
            use rusqlite::OptionalExtension;
            next=conn.query_row("SELECT f.fid,f.orig_url,f.media_type,m.text FROM media_files f JOIN messages m ON m.mid=f.mid AND m.gid=f.gid WHERE f.gid=? AND f.media_type IN(1,5) AND f.status IN('pending','failed') AND f.attempts<3 AND f.orig_url<>'' ORDER BY f.attempts,f.id DESC LIMIT 1",[g],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?,g))).optional()?;
            if next.is_some() {
                break;
            }
        }
        let Some((fid, url, kind, title, gid)) = next else {
            return Ok(false);
        };
        conn.execute(
            "UPDATE media_files SET attempts=attempts+1,status='failed' WHERE fid=?",
            [&fid],
        )?;
        let (bytes, mime, server_name) = fetch_named(self, &url, 100 * 1024 * 1024)?;
        if mime.starts_with("text/html") || mime.starts_with("application/json") {
            return Err("not media".into());
        }
        // 文件消息：真实文件名优先取服务端 Content-Disposition，其次消息文本（网页版同款兜底）。
        let display = if kind == 1 {
            String::new()
        } else if !file_ext(&server_name).is_empty() {
            server_name
        } else if !file_ext(&title).is_empty() {
            sanitize_name(&title)
        } else {
            String::new()
        };
        let ext = if kind == 1 {
            image::guess_format(&bytes)?
                .extensions_str()
                .first()
                .copied()
                .unwrap_or("jpg")
                .to_string()
        } else if !display.is_empty() && !file_ext(&display).is_empty() {
            file_ext(&display)
        } else {
            "bin".to_string()
        };
        let root = self.root.join("media").join(gid.to_string());
        fs::create_dir_all(&root)?;
        if !root.canonicalize()?.starts_with(self.root.canonicalize()?) {
            return Err("media scope".into());
        }
        let filename = format!("{:x}.{ext}", Sha256::digest(fid.as_bytes()));
        let path = root.join(&filename);
        // Local paths are relative to the account's media root, including for external DBs.
        let relative = format!("{gid}/{filename}");
        save(&path, &bytes)?;
        let tx = conn.transaction()?;
        tx.execute("UPDATE media_files SET local_path=?,status='done',downloaded_at=?,file_size=? WHERE fid=?",params![relative,now(),bytes.len() as i64,fid])?;
        if kind == 5 && !display.is_empty() && is_generic_file_text(&title) {
            // 消息文本还是「分享文件」这类占位符：下载拿到真实文件名后顺手改回，免得不显示扩展名。
            tx.execute(
                "UPDATE messages SET media_local_path=?, text=? WHERE fid=? AND gid=?",
                params![relative, &display, fid, gid],
            )?;
        } else {
            tx.execute(
                "UPDATE messages SET media_local_path=? WHERE fid=? AND gid=?",
                params![relative, fid, gid],
            )?;
        }
        tx.commit()?;
        Ok(true)
    }
}

// Bounded producer: a slow player must never accumulate an entire video in RAM.
struct Chunks(tokio::sync::mpsc::Receiver<std::io::Result<axum::body::Bytes>>);
impl futures_core::Stream for Chunks {
    type Item = std::io::Result<axum::body::Bytes>;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}
fn pipe(mut reader: impl Read + Send + 'static, cache: Option<(PathBuf, u64)>) -> axum::body::Body {
    use std::io::Write;
    let (tx, rx) = tokio::sync::mpsc::channel(4);
    std::thread::spawn(move || {
        let mut temp = cache
            .as_ref()
            .and_then(|(path, _)| tempfile::NamedTempFile::new_in(path.parent()?).ok());
        let mut buf = vec![0u8; 64 * 1024];
        let mut received = 0u64;
        loop {
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) => {
                    let _ = tx.blocking_send(Err(e));
                    return;
                }
            };
            received += n as u64;
            if tx
                .blocking_send(Ok(axum::body::Bytes::copy_from_slice(&buf[..n])))
                .is_err()
            {
                return;
            }
            if temp
                .as_mut()
                .is_some_and(|t| t.write_all(&buf[..n]).is_err())
            {
                temp = None
            }
        }
        if let (Some(temp), Some((dest, expected))) = (temp, cache) {
            if received == expected && temp.persist(&dest).is_ok() {
                let _ = save(&dest.with_extension("mime"), b"video/mp4");
            }
        }
    });
    axum::body::Body::from_stream(Chunks(rx))
}
fn stream_mp4(res: reqwest::blocking::Response, dest: Option<PathBuf>) -> Result<Response> {
    let status = res.status();
    let len = res.content_length();
    let mut response = binary(vec![], "video/mp4", "", 0, None);
    response.headers_mut().remove(header::CONTENT_LENGTH);
    *response.status_mut() = status;
    for header in [header::CONTENT_RANGE, header::CONTENT_LENGTH] {
        if let Some(v) = res.headers().get(&header) {
            response.headers_mut().insert(header, v.clone());
        }
    }
    let full = if status == StatusCode::OK {
        true
    } else {
        let range = res
            .headers()
            .get(header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default();
        len.is_some_and(|n| n > 0 && range == format!("bytes 0-{}/{n}", n - 1))
    };
    let cache = dest
        .zip(len)
        .filter(|(_, n)| full && *n > 0 && *n <= 256 * 1024 * 1024);
    *response.body_mut() = pipe(res, cache);
    Ok(response)
}

#[cfg(test)]
mod playback_tests {
    use super::*;
    #[tokio::test]
    async fn incomplete_response_is_never_cached() {
        let tmp = tempfile::tempdir().unwrap();
        let bytes = vec![27; 2 * 1024 * 1024];
        let path = tmp.path().join("video");
        let partial = pipe(
            std::io::Cursor::new(bytes.clone()),
            Some((path.clone(), bytes.len() as u64 + 1)),
        );
        let result = axum::body::to_bytes(partial, bytes.len()).await.unwrap();
        assert_eq!(&result[..], &bytes);
        assert!(!path.exists());
        let complete = pipe(
            std::io::Cursor::new(bytes.clone()),
            Some((path.clone(), bytes.len() as u64)),
        );
        axum::body::to_bytes(complete, bytes.len()).await.unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
        let part = serve(&path, "video/mp4", "", "bytes=123-").unwrap();
        assert_eq!(part.status(), 206);
        assert_eq!(
            part.headers()["content-length"],
            (bytes.len() - 123).to_string()
        );
        assert_eq!(
            &axum::body::to_bytes(part.into_body(), bytes.len())
                .await
                .unwrap()[..],
            &bytes[123..]
        );
    }
    #[test]
    fn image_whitelist_parsing() {
        assert!(image_sender_allowed("", 42));
        assert!(image_sender_allowed("  ", 42));
        assert!(image_sender_allowed("7, 42,99", 42));
        assert!(!image_sender_allowed("7,99", 42));
        assert!(!image_sender_allowed("7,bad", 42));
    }
}
