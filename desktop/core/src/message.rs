pub(crate) mod cards;
use crate::{attitude, search, text};
use regex::Regex;
use serde_json::{json, Value};
use std::sync::LazyLock;
static VAR: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\{\{([A-Za-z0-9_]+)\.DATA\}\}").unwrap());
static SOURCE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[?&]source=([0-9]+)").unwrap());

fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn string(v: &Value) -> String {
    if v.is_null() {
        return String::new();
    }
    v.as_str()
        .map(str::to_string)
        .unwrap_or_else(|| v.to_string())
}
fn int(v: &Value) -> i64 {
    v.as_i64().or_else(|| s(v).parse().ok()).unwrap_or_default()
}
fn parse(v: &Value) -> Value {
    serde_json::from_str(s(v)).unwrap_or_default()
}
pub(crate) fn escape(url: &str) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(url.len());
    for b in url.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) {
            out.push(b as char)
        } else {
            let _ = write!(out, "%{b:02X}");
        }
    }
    out
}
fn proxy(url: &str) -> String {
    if url.is_empty() {
        String::new()
    } else {
        format!("/api/proxy?u={}", escape(url))
    }
}
fn children(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array()
        .into_iter()
        .flatten()
        .chain(v.as_object().into_iter().flat_map(|o| o.values()))
}
fn find<'a>(v: &'a Value, name: &str, depth: u8) -> Option<&'a Value> {
    if depth > 8 {
        return None;
    }
    v.get(name)
        .or_else(|| children(v).find_map(|c| find(c, name, depth + 1)))
}
fn avatar(raw: &Value) -> String {
    let mut stack = vec![raw];
    for _ in 0..50 {
        let Some(node) = stack.pop() else { break };
        if node["from_user"].is_object() {
            for k in [
                "profile_image_url",
                "avatar_large",
                "profile_image_url_large",
                "avatar",
            ] {
                let u = s(&node["from_user"][k]);
                if u.starts_with("http") {
                    return proxy(u.split('?').next().unwrap_or_default());
                }
            }
            stack.push(&node["from_user"]);
        }
        stack.extend(children(node).filter(|v| v.is_object() || v.is_array()));
    }
    String::new()
}
fn render(t: &str, d: &Value) -> String {
    VAR.replace_all(t, |c: &regex::Captures| {
        let v = &d[&c[1]];
        string(if v.is_object() { &v["value"] } else { v })
    })
    .trim()
    .to_string()
}
fn links(objects: &Value) -> Vec<Value> {
    let mut out = vec![];
    for obj in objects.as_array().into_iter().flatten() {
        let short = match s(&obj["url_ori"]) {
            "" => s(&obj["info"]["url_short"]),
            v => v,
        }
        .trim();
        let long = s(&obj["info"]["url_long"]).trim();
        let platform = [long, short].into_iter().find_map(|url| {
            let u = reqwest::Url::parse(url).ok()?;
            let host = u.host_str()?;
            search::platform(host.strip_prefix("www.").unwrap_or(host))
        });
        if let Some(key) = platform {
            out.push(json!({"u":short,"l":long,"p":key}));
        }
    }
    out
}

fn basename(p: &str) -> &str {
    p.rsplit(['/', '\\']).next().unwrap_or_default()
}
fn ext(p: &str) -> bool {
    p.rsplit_once('.').is_some_and(|(_, e)| {
        (1..=8).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}
fn image_file(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, e)| {
        matches!(
            e.to_ascii_lowercase().as_str(),
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp"
        )
    })
}
pub(crate) fn filename(text: &str, path: &str, url: &str) -> String {
    let title = basename(text.trim().strip_prefix("[文件]").unwrap_or(text).trim());
    if ext(title) {
        return title.to_string();
    }
    let mut name = basename(path)
        .replace('+', " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    if let Some((base, extension)) = name.rsplit_once('.') {
        if let Some((prefix, n)) = base.rsplit_once('.') {
            if n.len() >= 10 && n.bytes().all(|b| b.is_ascii_digit()) {
                name = format!("{prefix}.{extension}");
            }
        }
    }
    if ext(&name) && !name.to_lowercase().ends_with(".bin") {
        return name;
    }
    if !matches!(
        title,
        "" | "分享文件" | "文件消息" | "文件" | "群文件" | "下载文件" | "未命名文件"
    ) {
        return title.to_owned();
    }
    let remote = basename(url.split('?').next().unwrap_or_default());
    if ext(remote) {
        remote.into()
    } else {
        "未命名文件".into()
    }
}
fn card_is_weibo(card: &Value) -> bool {
    if card["kind"].as_str() == Some("weibo") {
        return true;
    }
    let url = s(&card["url"]).trim();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .unwrap_or_default();
    let host = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .split(':')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    host == "weibo.com"
        || host == "weibo.cn"
        || host.ends_with(".weibo.com")
        || host.ends_with(".weibo.cn")
}

/// 一条消息「被引用时」应该复制到「」里的文本（与 backend/quoting.py::quote_source 同口径）。
/// 媒体/卡片只取类型名；PNG 等按图片渲染的文件消息也算「图片」。
pub fn quote_source(message: &Value) -> Option<String> {
    let kind = message["kind"].as_str().unwrap_or("normal");
    if matches!(kind, "system" | "recall") {
        return None;
    }
    if kind == "redpacket" {
        return Some("红包".into());
    }
    let mtype = int(&message["media_type"]);
    if mtype == 15 {
        return Some("动画表情".into());
    }
    let placeholder = match kind {
        "image" => "图片",
        "voice" => "语音",
        "file" => "文件",
        "video" => "视频",
        _ => "",
    };
    if !placeholder.is_empty() {
        return Some(placeholder.into());
    }
    if matches!(kind, "card" | "minicard") {
        let card = message["cards"]
            .as_array()
            .and_then(|a| a.first())
            .cloned()
            .unwrap_or_else(|| json!({}));
        return Some(if card_is_weibo(&card) { "微博" } else { "链接" }.into());
    }
    let text = s(&message["text"]);
    if text.trim().is_empty()
        && message["images"]
            .as_array()
            .is_some_and(|a| !a.is_empty())
    {
        return Some("图片".into());
    }
    Some(text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn file_row(text: &str) -> Value {
        json!({"id":1,"mid":"m1","gid":1,"msg_type":321,"msg_type_name":"","media_type":5,
            "sender_id":1,"sender_name":"u","text":text,"fid":"f1",
            "media_orig_url":"https://upload.api.weibo.com/2/mss/msget?fid=f1&source=209678993",
            "url_objects":"[]","pic_infos":"","raw_json":"{}","attitude_data":"",
            "created_at":1,"recall_mids":"","recall_by":""})
    }
    #[test]
    fn image_file_messages_render_as_images() {
        let local = "/api/media?fid=f1";
        let png = display(&file_row("截图.PNG"), local, 12, "", None).unwrap();
        assert_eq!(png["kind"], "image");
        assert_eq!(png["images"][0], local);
        assert!(png["file"].is_null());
        let jpg = display(&file_row("照片.jpg"), local, 12, "", None).unwrap();
        assert_eq!(jpg["kind"], "image");
        let pdf = display(&file_row("报告.pdf"), local, 12, "", None).unwrap();
        assert_eq!(pdf["kind"], "file");
        assert_eq!(pdf["file"]["name"], "报告.pdf");
        let pending = display(&file_row("分享文件"), "", 0, "", None).unwrap();
        assert_eq!(pending["kind"], "file");
        let pending_png = display(&file_row("分享文件"), "/api/media?fid=f1", 0, "", None).unwrap();
        assert_eq!(pending_png["kind"], "file");
    }
    #[test]
    fn raw_text_uses_interface_content_before_processed_text() {
        let row = json!({"raw_json":"{\"info\":{\"content\":\"原文[太阳] @群友 http://t.cn/x\"}}","text":"加工后的文本"});
        assert_eq!(raw_text(&row), "原文[太阳] @群友 http://t.cn/x");
        let flat = json!({"raw_json":"{\"content\":\"旧版顶层原文\"}","text":"后处理"});
        assert_eq!(raw_text(&flat), "旧版顶层原文");
        let recall = json!({"raw_json":"{\"info\":{\"recall_text\":\"群友 撤回了一条消息\"}}","text":""});
        assert_eq!(raw_text(&recall), "群友 撤回了一条消息");
        let tmpl = json!({"raw_json":"{\"info\":{\"template\":\"恭喜{{nick.DATA}}\"}}","text":"恭喜群友"});
        assert_eq!(raw_text(&tmpl), "恭喜{{nick.DATA}}");
        let fallback = json!({"raw_json":"{}","text":"兜底正文"});
        assert_eq!(raw_text(&fallback), "兜底正文");
    }
    #[test]
    fn quote_source_uses_media_placeholders() {
        let local = "/api/media?fid=f1";
        let png = display(&file_row("截图.PNG"), local, 12, "", None).unwrap();
        assert_eq!(quote_source(&png).as_deref(), Some("图片"));
        let pdf = display(&file_row("报告.pdf"), local, 12, "", None).unwrap();
        assert_eq!(quote_source(&pdf).as_deref(), Some("文件"));
        let text = json!({"kind":"normal","media_type":0,"text":"原来的正文","images":[]});
        assert_eq!(quote_source(&text).as_deref(), Some("原来的正文"));
        assert_eq!(
            quote_source(&json!({"kind":"card","cards":[{"url":"https://weibo.com/u/1"}]})).as_deref(),
            Some("微博")
        );
        assert_eq!(
            quote_source(&json!({"kind":"card","cards":[{"url":"https://example.com/a"}]})).as_deref(),
            Some("链接")
        );
    }
}

/// 接口原始报文里的消息正文（不加工：保留 [表情] 码 / 原始 @ / URL / 引用拼接文本 / 模板占位符）。
/// 与 backend/store.py::raw_text_of 同口径；供「原文」档位与「查看原文」弹窗使用。
pub fn raw_text(d: &Value) -> String {
    let raw = parse(&d["raw_json"]);
    fn pickmap(obj: &Value) -> String {
        if !obj.is_object() {
            return String::new();
        }
        if let Some(v) = obj["content"].as_str().filter(|v| !v.trim().is_empty()) {
            return v.to_owned();
        }
        if let Some(info) = obj.get("info").filter(|v| v.is_object()) {
            if let Some(v) = info["content"].as_str().filter(|v| !v.trim().is_empty()) {
                return v.to_owned();
            }
            for key in ["recall_text", "template"] {
                if let Some(v) = info[key].as_str().filter(|v| !v.trim().is_empty()) {
                    return v.to_owned();
                }
            }
        }
        for key in ["recall_text", "template"] {
            if let Some(v) = obj[key].as_str().filter(|v| !v.trim().is_empty()) {
                return v.to_owned();
            }
        }
        String::new()
    }
    let txt = pickmap(&raw);
    let txt = if txt.is_empty() { s(&d["text"]).to_owned() } else { txt };
    txt.trim().to_owned()
}

pub fn display(
    d: &Value,
    local: &str,
    size: i64,
    note: &str,
    recalled_by: Option<&str>,
) -> Option<Value> {
    let kind = match int(&d["msg_type"]) {
        0 => 321,
        n => n,
    };
    let media = int(&d["media_type"]);
    let text = s(&d["text"]);
    let sender = s(&d["sender_name"]);
    let mid = string(&d["mid"]);
    let raw = parse(&d["raw_json"]);
    let objects = parse(&d["url_objects"]);
    let q = text::parse(text);
    let mut out = json!({
        "id":d["id"],"mid":mid,"gid":d["gid"],"ts":int(&d["created_at"]),"sender_id":int(&d["sender_id"]),
        "sender_name":sender,"avatar":avatar(&raw),"msg_type":kind,"msg_type_name":s(&d["msg_type_name"]),
        "media_type":media,"text":text,"raw_text":raw_text(d),"own_text":q["own"],"quote":q["quote"],"kind":"normal",
        "images":[],"file":null,"cards":[],"links":links(&objects),"video":null,"recall_mids":[],
        "recall_by":s(&d["recall_by"]),"system_text":""
    });
    if kind == 100 {
        let body = match text.trim() {
            "" => "发布了新微博",
            v => v.strip_prefix('我').unwrap_or(v),
        };
        out["kind"] = json!("system");
        out["system_text"] = json!(if sender.trim().is_empty() {
            body.to_owned()
        } else {
            format!("{} {body}", sender.trim())
        });
        return Some(out);
    }
    if int(&d["sender_id"]) == 5394206608 {
        out["kind"] = json!("system");
        out["system_text"] = json!(match text.trim() {
            "" => "系统通知",
            v => v,
        });
        let data = if raw["data"].is_object() {
            &raw["data"]
        } else {
            &raw["info"]["data"]
        };
        for v in data.as_object().into_iter().flat_map(|o| o.values()) {
            let label = string(&v["value"]);
            if !label.is_empty() && s(&v["scheme"]).starts_with("http") && text.contains(&label) {
                out["system_link"] = json!({"text":label,"url":v["scheme"]});
                break;
            }
        }
        let tmpl = {
            let a = s(&raw["info"]["template"]);
            if a.trim().is_empty() { s(&raw["template"]).trim().to_string() } else { a.trim().to_string() }
        };
        if !tmpl.is_empty() {
            let td = if raw["info"]["data"].is_object() { &raw["info"]["data"] } else { &raw["data"] };
            out["system_template"] = json!(tmpl);
            out["system_data"] = if td.is_object() { td.clone() } else { json!({}) };
        }
        return Some(out);
    }
    for src in [&raw, &raw["info"]] {
        let template = s(&src["template"]).trim();
        if !template.is_empty() {
            let mut msg = text.trim().to_string();
            if msg.is_empty() || msg.contains("{{") {
                let rendered = render(template, &src["data"]);
                if !rendered.is_empty() {
                    msg = rendered
                }
            }
            out["kind"] = json!("system");
            out["system_text"] = json!(if msg.is_empty() { template } else { &msg });
            out["system_template"] = json!(template);
            out["system_data"] = if src["data"].is_object() { src["data"].clone() } else { json!({}) };
            return Some(out);
        }
    }
    let original = s(&d["media_orig_url"]);
    let link = if local.is_empty() {
        proxy(original)
    } else {
        local.to_string()
    };
    if kind != 321 {
        let recall = matches!(kind, 331 | 344);
        out["kind"] = json!(if recall { "recall" } else { "system" });
        if kind == 344 {
            out["recall_self"] = json!(true)
        }
        let tmpl = s(&d["template"]);
        let data = parse(&d["template_data"]);
        let mut msg = if tmpl.is_empty() {
            text.trim().to_string()
        } else {
            render(tmpl, &data)
        };
        if recall && msg.is_empty() {
            let src = if raw["info"].is_object() {
                &raw["info"]
            } else {
                &raw
            };
            let src = if src["data"].is_object() {
                &src["data"]
            } else {
                src
            };
            msg = s(&src["recall_text"]).trim().to_string();
            if msg.is_empty() {
                msg = note.into()
            } else {
                out["recall_by"] = json!(sender.trim());
            }
        }
        out["system_text"] = json!(msg);
        out["template"] = json!(tmpl);
        out["template_data"] = if data.is_null() { json!({}) } else { data };
    } else {
        match media {
            10 | 11 | 13 | 14 | 15 => cards::fill(&mut out, media, d, &raw, &objects),
            1 => {
                out["kind"] = json!("image");
                if !link.is_empty() {
                    out["images"] = json!([link]);
                }
                if let Some(v) = find(&raw, "live_photo_video_fid", 0) {
                    let fid = string(v);
                    let fid = fid.trim();
                    if !fid.is_empty() && fid.bytes().all(|b| b.is_ascii_digit()) {
                        let src = SOURCE
                            .captures(original)
                            .map(|m| m[1].to_string())
                            .unwrap_or_else(|| "209678993".to_string());
                        let url = escape(&format!(
                            "https://upload.api.weibo.com/2/mss/msget?fid={fid}&source={src}"
                        ));
                        out["live"] = json!({"video":format!("/api/video?u={url}&rv=2")});
                    }
                }
            }
            4 => {
                out["kind"] = json!("voice");
                let u = format!("/api/audio?mid={}", escape(mid.trim()));
                out["voice"] = if mid.trim().is_empty() {
                    json!({"play":"","raw":"","note":"语音消息"})
                } else {
                    json!({"play":u,"raw":format!("{u}&raw=1"),"note":""})
                };
            }
            5 => {
                let name = filename(text, s(&d["media_local_path"]), original);
                if image_file(&name) && !link.is_empty() {
                    // 以文件消息发的图片（png/jpg/…）：官方客户端按图片消息显示。
                    out["kind"] = json!("image");
                    out["images"] = json!([link]);
                } else {
                    let mut url = link;
                    if !url.is_empty() {
                        url.push(if url.contains('?') { '&' } else { '?' });
                        url.push_str("name=");
                        url.push_str(&escape(&name));
                    }
                    out["kind"] = json!("file");
                    out["file"] = json!({"name":name,"url":url,"local":!local.is_empty(),"size":size});
                    #[cfg(windows)]
                    if !mid.is_empty() {
                        out["file"]["file_mid"] = json!(mid);
                    }
                }
            }
            16 => out["kind"] = json!("redpacket"),
            _ => {
                let mut images = vec![];
                if media == 9 {
                    for obj in objects.as_array().into_iter().flatten() {
                        for pid in obj["object"]["object"]["pic_ids"]
                            .as_array()
                            .into_iter()
                            .flatten()
                        {
                            let pid = string(pid);
                            if !pid.trim().is_empty() && images.len() < 9 {
                                images.push(proxy(&format!(
                                    "https://wx1.sinaimg.cn/large/{}.gif",
                                    pid.trim()
                                )))
                            }
                        }
                    }
                    if !images.is_empty() {
                        out["kind"] = json!("image");
                    }
                }
                if images.is_empty() && text.trim().is_empty() {
                    for pic in parse(&d["pic_infos"]).as_array().into_iter().flatten() {
                        if let Some(url) = ["original_pic", "bmiddle_pic", "thumbnail_pic"]
                            .into_iter()
                            .map(|key| s(&pic[key]))
                            .find(|u| u.starts_with("http"))
                        {
                            images.push(proxy(url));
                            break;
                        }
                    }
                }
                out["images"] = json!(images);
            }
        }
    }
    out["recall_mids"] = json!(parse(&d["recall_mids"])
        .as_array()
        .into_iter()
        .flatten()
        .map(string)
        .collect::<Vec<_>>());
    if let Some(name) = recalled_by {
        out["recalled"] = json!(true);
        out["recalled_by"] = json!(name);
    }
    out["attitudes"] = json!(attitude::extract(&raw, &parse(&d["attitude_data"])));
    Some(out)
}
