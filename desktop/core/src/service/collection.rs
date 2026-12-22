use super::*;
use axum::{
    http::Method,
    response::{IntoResponse, Response},
    Json,
};
use image::{AnimationDecoder, ImageFormat, ImageReader};
use sha2::{Digest, Sha256};
use std::{io::Cursor, sync::Mutex};
static STORE: Mutex<()> = Mutex::new(());
fn format(fmt: &str) -> Result<(&'static str, &'static str)> {
    Ok(match fmt {
        "PNG" => ("png", "image/png"),
        "GIF" => ("gif", "image/gif"),
        "JPEG" => ("jpg", "image/jpeg"),
        "WEBP" => ("webp", "image/webp"),
        "BMP" => ("bmp", "image/bmp"),
        _ => return Err("invalid image".into()),
    })
}
fn inspect(bytes: &[u8]) -> Result<Value> {
    if bytes.is_empty() || bytes.len() > 25 * 1024 * 1024 {
        return Err("invalid size".into());
    }
    let f = image::guess_format(bytes)?;
    let (w, h) = ImageReader::with_format(Cursor::new(bytes), f).into_dimensions()?;
    let pixels = u64::from(w) * u64::from(h);
    if pixels == 0 || pixels > 40_000_000 {
        return Err("invalid image dimensions".into());
    }
    let mut frames = 0;
    if f == ImageFormat::Gif {
        for frame in image::codecs::gif::GifDecoder::new(Cursor::new(bytes))?.into_frames() {
            frames += 1;
            if frames > 500 || pixels * frames > 300_000_000 {
                return Err("too many frames".into());
            }
            frame?;
        }
    } else {
        ImageReader::with_format(Cursor::new(bytes), f).decode()?;
        frames = 1
    }
    if frames == 0 {
        return Err("empty image".into());
    }
    let fmt = match f {
        ImageFormat::Jpeg => "JPEG",
        ImageFormat::Png => "PNG",
        ImageFormat::Gif => "GIF",
        ImageFormat::WebP => "WEBP",
        ImageFormat::Bmp => "BMP",
        _ => return Err("format".into()),
    };
    let id = format!("{:x}", Sha256::digest(bytes));
    Ok(
        json!({"id":id,"width":w,"height":h,"format":fmt,"mime":format(fmt)?.1,"size":bytes.len(),"frames":frames,"animated":frames>1,"created_at":now()}),
    )
}
fn valid(s: &str) -> bool {
    (16..=80).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric())
}
fn index(root: &Path) -> Result<Value> {
    let path = root.join("index.json");
    if !path.try_exists()? {
        return Ok(json!({"version":1,"items":[]}));
    }
    let doc: Value = serde_json::from_slice(&fs::read(path)?)?;
    if !doc["items"].is_array() {
        return Err("invalid index".into());
    }
    Ok(doc)
}
fn blob(root: &Path, row: &Value) -> Option<PathBuf> {
    let id = row["id"].as_str().filter(|v| valid(v))?;
    let ext = format(row["format"].as_str()?).ok()?.0;
    let name = format!("{id}.{ext}");
    let path = root.join("blobs").join(name);
    if !path.is_file()
        || !path
            .canonicalize()
            .ok()?
            .starts_with(root.canonicalize().ok()?)
    {
        return None;
    }
    Some(path)
}
fn public(root: &Path, group: &str, row: &Value) -> Option<Value> {
    let id = row["id"].as_str().filter(|v| valid(v))?;
    let mut out = row.clone();
    let local = blob(root, row).is_some();
    let url = format!("/api/{group}/{id}/raw");
    if group == "favorites" {
        if !local {
            return None;
        }
        out["url"] = json!(url)
    } else {
        out["local"] = json!(local);
        out["preview"] = if local {
            json!(url)
        } else {
            json!(format!(
                "/api/proxy?u={}",
                crate::message::escape(row["preview_url"].as_str()?)
            ))
        };
        for key in ["blob", "preview_url", "original_url"] {
            out.as_object_mut()?.remove(key);
        }
    }
    Some(out)
}
impl ChatService {
    fn source_image(&self, gid: i64, mid: &str, idx: usize) -> Result<String> {
        if !self.groups.contains(&gid) || self.recalled(gid, mid) {
            return Err("invalid source".into());
        }
        let item = History::open(&self.db)?
            .by_mids(Some(gid), vec![mid.into()])?
            .pop()
            .map(display)
            .ok_or("missing message")?;
        let u = item["images"][idx].as_str().ok_or("no image")?;
        Ok(reqwest::Url::parse("http://localhost/")?
            .join(u)?
            .query_pairs()
            .find(|(k, _)| k == "u")
            .ok_or("invalid image")?
            .1
            .into_owned())
    }
    pub fn collection(
        &self,
        method: Method,
        route: &str,
        p: &Params,
        bytes: &[u8],
    ) -> Result<Response> {
        let a = self.account.as_ref().ok_or("offline")?;
        let mut parts = route.split('/');
        let group = parts.next().ok_or("missing")?;
        if !matches!(group, "favorites" | "stickers") {
            return Err("scope".into());
        }
        let root = a.root.join(group);
        if root.exists() && !root.canonicalize()?.starts_with(a.root.canonicalize()?) {
            return Err("scope".into());
        }
        let action = parts.next().unwrap_or_default();
        let mut name = p.get("name").map(String::as_str).unwrap_or("表情");
        let loaded;
        let data = if method == Method::POST && action == "from-message" {
            let v: Value = serde_json::from_slice(bytes)?;
            let url = self.source_image(
                integer(&v["gid"]).ok_or("gid")?,
                v["mid"].as_str().ok_or("mid")?,
                v["index"].as_u64().unwrap_or_default() as usize,
            )?;
            loaded = media::fetch(a, &url, 25 * 1024 * 1024)?.0;
            &loaded[..]
        } else {
            bytes
        };
        let _lock = STORE.lock().map_err(|_| "busy")?;
        let mut doc = index(&root)?;
        let rows = doc["items"].as_array_mut().ok_or("index")?;
        let kind = parts.next();
        if parts.next().is_some() {
            return Err("unexpected path".into());
        }
        match (method, action, kind) {
            (Method::GET, "", None) => {
                let visible = rows
                    .iter()
                    .filter_map(|r| public(&root, group, r))
                    .collect::<Vec<_>>();
                Ok(Json(json!({"items":visible})).into_response())
            }
            (Method::GET, id, Some("raw")) => {
                let row = rows.iter().find(|r| r["id"] == id).ok_or("missing")?;
                let data = fs::read(blob(&root, row).ok_or("missing")?)?;
                let size = data.len() as u64;
                Ok(media::binary(
                    data,
                    format(row["format"].as_str().ok_or("mime")?)?.1,
                    "",
                    size,
                    None,
                ))
            }
            (Method::DELETE, id, None) if valid(id) => {
                let idx = rows.iter().position(|r| r["id"] == id).ok_or("missing")?;
                let removed = rows.remove(idx);
                media::save(&root.join("index.json"), &serde_json::to_vec(&doc)?)?;
                if let Some(path) = blob(&root, &removed) {
                    fs::remove_file(path)?
                }
                Ok(Json(json!({"ok":true,"id":id})).into_response())
            }
            (Method::POST, "upload" | "from-message", None) => {
                let mut row = inspect(data)?;
                let id = row["id"].as_str().unwrap().to_string();
                let ext = format(row["format"].as_str().unwrap())?.0;
                let file = format!("{id}.{ext}");
                name = name.rsplit(['/', '\\']).next().unwrap_or_default();
                row["name"] = json!(name
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(120)
                    .collect::<String>());
                row["source"] = json!(if action == "upload" {
                    "upload"
                } else {
                    "message"
                });
                if group == "stickers" {
                    row["blob"] = json!(file);
                    row["pid"] = json!("")
                }
                let duplicate = rows.iter().find(|r| r["id"] == id).cloned();
                if duplicate.is_none() && rows.len() >= 500 {
                    return Err("collection full".into());
                }
                let blobs = root.join("blobs");
                if blobs.exists() && !blobs.canonicalize()?.starts_with(root.canonicalize()?) {
                    return Err("scope".into());
                }
                media::save(&blobs.join(file), data)?;
                if duplicate.is_none() {
                    rows.insert(0, row.clone());
                    media::save(&root.join("index.json"), &serde_json::to_vec(&doc)?)?
                }
                let item = public(&root, group, duplicate.as_ref().unwrap_or(&row));
                Ok(
                    Json(json!({"ok":true,"item":item,"duplicate":duplicate.is_some()}))
                        .into_response(),
                )
            }
            _ => Err("unknown request".into()),
        }
    }
    pub(super) fn sticker(&self, body: &Value) -> Result<String> {
        let a = self.account.as_ref().ok_or("offline")?;
        if let Some(pid) = body["pid"].as_str().filter(|s| valid(s)) {
            return Ok(pid.into());
        }
        let data = if let Some(sid) = body["sid"].as_str().filter(|s| valid(s)) {
            let root = a.root.join("stickers");
            let doc = index(&root)?;
            let row = doc["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["id"] == sid)
                .ok_or("missing")?;
            if let Some(pid) = row["pid"].as_str().filter(|s| valid(s)) {
                return Ok(pid.into());
            }
            fs::read(blob(&root, row).ok_or("missing")?)?
        } else {
            let url = self.source_image(
                integer(&body["source_gid"]).ok_or("gid")?,
                body["mid"].as_str().ok_or("mid")?,
                0,
            )?;
            let pid = url
                .split('?')
                .next()
                .unwrap_or_default()
                .rsplit('/')
                .next()
                .unwrap_or_default()
                .split('.')
                .next()
                .unwrap_or_default();
            if valid(pid) && sina(&url) {
                return Ok(pid.into());
            }
            media::fetch(a, &url, 10 * 1024 * 1024)?.0
        };
        upload(a, &data)
    }
}

fn sina(url: &str) -> bool {
    reqwest::Url::parse(url).is_ok_and(|u| u.host_str().is_some_and(|h| h.ends_with(".sinaimg.cn")))
}
pub(super) fn upload(a: &account::Account, data: &[u8]) -> Result<String> {
    use reqwest::blocking::{
        multipart::{Form, Part},
        Client,
    };
    if data.len() > 10 * 1024 * 1024 {
        return Err("sticker too large".into());
    }
    let meta = inspect(data)?;
    let (ext, mime) = format(meta["format"].as_str().ok_or("format")?)?;
    let part = Part::bytes(data.to_vec())
        .file_name(format!("sticker.{ext}"))
        .mime_str(mime)?;
    let cb = format!(
        "http://weibo.com/aj/static/upimgback.html?_wv=5&callback=STK_ijax_{}",
        now()
    );
    let out = Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(std::time::Duration::from_secs(60))
        .build()?
        .post("https://picupload.service.weibo.com/interface/pic_upload.php")
        .header("Cookie", &a.cookie)
        .header("Referer", "https://weibo.com/")
        .header("Origin", "https://weibo.com")
        .query(&[
            ("mime", mime),
            ("data", "base64"),
            ("url", "0"),
            ("markpos", "1"),
            ("logo", ""),
            ("nick", "0"),
            ("marks", "1"),
            ("app", "miniblog"),
            ("cb", &cb),
        ])
        .multipart(Form::new().part("pic1", part))
        .send()?
        .error_for_status()?
        .text()?;
    let start = out.find(r#"{"code""#).ok_or("response")?;
    let doc = serde_json::Deserializer::from_str(&out[start..])
        .into_iter::<Value>()
        .next()
        .ok_or("response")??;
    if doc["code"] != "A20001" {
        return Err("upload refused".into());
    }
    Ok(doc["data"]["pics"]
        .as_object()
        .ok_or("pics")?
        .values()
        .filter(|v| v["ret"] == 1)
        .find_map(|v| v["pid"].as_str().filter(|s| valid(s)))
        .ok_or("pid")?
        .to_string())
}
