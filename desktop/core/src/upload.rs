//! WebIM file platform and multimedia uploads, with bounded memory and no retries.
use md5::{Digest, Md5};
use reqwest::{
    blocking::{
        multipart::{Form, Part},
        Client, RequestBuilder,
    },
    redirect::Policy,
};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{Read, Seek},
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, &'static str>;
const NETWORK: &str = "上传失败，请检查网络";
const IO: &str = "文件无法读取或上传期间已改变";
const BAD: &str = "微博未确认上传结果";
const SOURCE: &str = "209678993";

fn checked(request: RequestBuilder) -> Result<Value> {
    let response = request.send().map_err(|_| NETWORK)?;
    let status = response.status();
    let data: Value =
        serde_json::from_slice(&response.bytes().map_err(|_| NETWORK)?).map_err(|_| BAD)?;
    if data["error_code"] == 21301 || data["error_code"] == "21301" {
        return Err("expired");
    }
    if !status.is_success()
        || !data.is_object()
        || data["error"].as_str().is_some_and(|s| !s.is_empty())
            && data["result"] != true
            && data["id"].is_null()
    {
        return Err(BAD);
    }
    Ok(data)
}
fn field(v: &Value) -> Option<String> {
    match v {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}
fn chunks(
    mut file: impl Read,
    size: u64,
    chunk: u64,
    mut send: impl FnMut(u64, u64, Vec<u8>) -> Result<Value>,
) -> Result<String> {
    let mut fid = None;
    let mut start = 0;
    while start < size {
        let len = chunk.clamp(64 * 1024, 100 * 1024 * 1024).min(size - start);
        let mut blob = vec![0; len as usize];
        file.read_exact(&mut blob).map_err(|_| IO)?;
        let data = send(start, 100 * (start + len) / size, blob)?;
        if let Some(id) = field(&data["fid"]) {
            fid = Some(id);
        }
        start += len;
    }
    fid.ok_or(BAD)
}

pub fn upload(
    cookie: &str,
    gid: i64,
    path: &Path,
    name: &str,
    image: bool,
    video: Option<(i64, i64, i64)>,
) -> Result<String> {
    if cookie.is_empty() || gid <= 0 || name.contains(['\r', '\n']) {
        return Err(BAD);
    }
    let mut file = File::open(path).map_err(|_| IO)?;
    let size = file.metadata().map_err(|_| IO)?.len();
    if size == 0 || size > 100 * 1024 * 1024 {
        return Err("文件为空或超过上传限制");
    }
    let mut hash = Md5::new();
    std::io::copy(&mut file, &mut hash).map_err(|_| IO)?;
    file.rewind().map_err(|_| IO)?;
    let md5 = format!("{:x}", hash.finalize());
    let client=Client::builder().https_only(true).redirect(Policy::none()).retry(reqwest::retry::never())
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36")
        .build().map_err(|_|NETWORK)?;
    let post = |url: &'static str, timeout| {
        let request = client
            .post(url)
            .timeout(Duration::from_secs(timeout))
            .header("Origin", "https://api.weibo.com")
            .header("Referer", "https://api.weibo.com/chat")
            .header("Accept", "application/json, text/plain, */*");
        // The upload session is carried by the CDN upload token, not the browser cookie.
        if url.starts_with("https://api.weibo.com/") {
            request.header("Cookie", cookie)
        } else {
            request
        }
    };
    let mut form = vec![
        ("source", SOURCE.to_string()),
        ("length", size.to_string()),
        ("name", name.to_owned()),
        ("md5", md5.clone()),
        ("check", md5.clone()),
        (
            "extprops",
            json!({"uploadType":3,"recipientId":gid}).to_string(),
        ),
    ];
    let (endpoint, default_kb) = if let Some((w, h, dur)) = video {
        form.push(("type", "dm_attachment_video".into()));
        form.push((
            "mediaprops",
            json!({"raw_md5":md5,"video_type":"dm_video","screenshot":0,"width":w,"height":h,
            "duration":dur,"dm_video_props":{"togid":gid,"touid":0,"gid":0}})
            .to_string(),
        ));
        ("https://api.weibo.com/webim/2/multimedia/init.json", 4096)
    } else {
        form.push((
            "type",
            if image {
                "dm_attachment_pic"
            } else {
                "dm_attachment_default"
            }
            .into(),
        ));
        form.push((
            "t",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .to_string(),
        ));
        ("https://api.weibo.com/webim/fileplatform/init.json", 1024)
    };
    let init = checked(post(endpoint, 30).form(&form))?;
    let token = field(&init["fileToken"]).ok_or(BAD)?;
    let kb = field(&init["length"])
        .and_then(|n| n.parse::<u64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(default_kb);
    chunks(
        file,
        size,
        kb.saturating_mul(1024),
        |start, percent, blob| {
            let fields = [
                ("source", SOURCE.to_owned()),
                ("filelength", size.to_string()),
                ("filetoken", token.clone()),
                ("startloc", start.to_string()),
                ("selectId", gid.to_string()),
                ("percent", percent.to_string()),
            ];
            if video.is_some() {
                let auth = field(&init["auth"]).ok_or(BAD)?;
                let check = format!("{:x}", Md5::digest(&blob));
                checked(
                    post(
                        "https://up.video.weibocdn.com/2/multimedia/upload.json",
                        300,
                    )
                    .query(&fields)
                    .query(&[
                        ("filecheck", &md5),
                        ("check", &md5),
                        ("sectioncheck", &check),
                    ])
                    .header("X-Up-Auth", auth)
                    .header("Content-Type", "application/octet-stream")
                    .body(blob),
                )
            } else {
                let form = fields
                    .into_iter()
                    .fold(Form::new().text("filecheck", ""), |f, (k, v)| f.text(k, v));
                checked(
                    post(
                        "https://api.weibo.com/webim/uploadx.json?source=209678993&is_chunk=1",
                        180,
                    )
                    .multipart(form.part("file", Part::bytes(blob).file_name(name.to_owned()))),
                )
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn boundaries() {
        let bytes = vec![1; 131073];
        let mut seen = vec![];
        let fid = chunks(bytes.as_slice(), 131073, 65536, |offset, percent, blob| {
            seen.push((offset, percent, blob.len()));
            Ok(if percent == 100 {
                json!({"fid":"abc"})
            } else {
                json!({})
            })
        })
        .unwrap();
        assert_eq!(seen, [(0, 49, 65536), (65536, 99, 65536), (131072, 100, 1)]);
        assert_eq!(fid, "abc");
        assert_eq!(chunks(&b"x"[..], 2, 65536, |_, _, _| panic!()), Err(IO));
        assert_eq!(
            chunks(&b"x"[..], 1, 65536, |_, _, _| Ok(json!({}))),
            Err(BAD)
        );
    }
}
