use super::*;
use axum::http::Method;
use std::{sync::Mutex, time::Duration};
static LOCK: Mutex<()> = Mutex::new(());
fn valid_session(s: &Value) -> bool {
    let check = |key: &str, lo, hi, extra: &str| {
        s[key].as_str().is_some_and(|v| {
            (lo..=hi).contains(&v.len())
                && v.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || extra.contains(c as char))
        })
    };
    check("gsid", 20, 512, "_.-")
        && check("s", 4, 64, "")
        && s["uid"]
            .as_str()
            .is_some_and(|u| (5..=20).contains(&u.len()) && u.bytes().all(|b| b.is_ascii_digit()))
}
fn pid(v: &str) -> bool {
    (16..=80).contains(&v.len()) && v.bytes().all(|b| b.is_ascii_alphanumeric())
}
fn public(v: &Value) -> Option<Value> {
    let id = v["value"].as_str().filter(|s| pid(s))?;
    let pic = &v["pic_info"];
    let image = |key: &str, size: &str| {
        let url = pic[key]
            .as_str()
            .filter(|u| {
                reqwest::Url::parse(u)
                    .is_ok_and(|u| u.host_str().is_some_and(|h| h.ends_with(".sinaimg.cn")))
            })
            .map(str::to_string)
            .unwrap_or_else(|| format!("https://wx1.sinaimg.cn/{size}/{id}.jpg"));
        format!("/api/proxy?u={}", crate::message::escape(&url))
    };
    let original = image("original_pic", "large");
    let preview = image("thumbnail_pic", "orj100");
    let animated = original.contains(".gif") || preview.contains(".gif");
    let mut sizes = pic["thumbnail_size"]
        .as_str()
        .unwrap_or_default()
        .split(['*', '×', 'x'])
        .map(|v| v.trim().parse::<u32>().unwrap_or_default());
    Some(
        json!({"id":id,"pid":id,"name":"官方表情","source":"official","width":sizes.next().unwrap_or_default(),"height":sizes.next().unwrap_or_default(),"format":if animated{"GIF"}else{"JPEG"},"animated":animated,"preview":preview,"original":original}),
    )
}
fn post(s: &Value, act: &str, items: &Value) -> Result<Value> {
    let mut params: Value = serde_json::from_str(include_str!("official_params.json"))?;
    for k in ["uid", "gsid", "s"] {
        params[k] = s[k].clone()
    }
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .timeout(Duration::from_secs(30))
        .build()?;
    let response = client
        .post("https://api.weibo.cn/2/!/groupchat/update_self_emotion")
        .query(&params)
        .header(
            "User-Agent",
            s["ua"]
                .as_str()
                .filter(|v| !v.is_empty())
                .unwrap_or("Weibo/103101 (iPad; iOS 18.7.1; Scale/2.00)"),
        )
        .form(&[("act", act), ("emotions", &items.to_string())])
        .send()
        .map_err(|_| "unconfirmed")?
        .error_for_status()
        .map_err(|_| "not accepted")?;
    let doc: Value = serde_json::from_slice(&response.bytes().map_err(|_| "unconfirmed")?)?;
    if !doc.is_object()
        || (!doc["errno"].is_null() && doc["errno"] != "" && integer(&doc["errno"]) != Some(0))
        || doc["error"].as_str().is_some_and(|v| !v.is_empty())
    {
        return Err("not accepted".into());
    }
    Ok(doc)
}
fn modify(
    id: &str,
    delete: bool,
    mut submit: impl FnMut(&str, &Value) -> Result<Value>,
) -> Result<Value> {
    if !pid(id) {
        return Err("pid".into());
    }
    let mut result = submit(
        "1",
        &json!([{"gif_type":3,"value":id,"id":0,"type":136,"forbid":false,"price":0}]),
    )?;
    let rows = result["emotions"].as_array_mut().ok_or("missing list")?;
    if !rows.iter().any(|r| r["value"] == id) {
        return Err("unconfirmed".into());
    }
    if delete {
        rows.retain(|r| r["value"] != id);
        if submit("0", &json!(rows))?["result"] != true {
            return Err("unconfirmed".into());
        }
    }
    Ok(result["emotions"].take())
}
impl ChatService {
    pub fn official(&self, method: Method, route: &str, p: &Params, bytes: &[u8]) -> Result<Value> {
        let a = self.account.as_ref().ok_or("offline")?;
        let _guard = LOCK.lock().map_err(|_| "busy")?;
        let path = a.root.join("official_session.json");
        let cache = a.root.join("official_stickers/index.json");
        let action = route.strip_prefix("official-stickers/").unwrap_or_default();
        if action == "session" && method == Method::POST {
            if bytes.len() > 4096 {
                return Err("size".into());
            }
            let session: Value = serde_json::from_slice(bytes)?;
            if !valid_session(&session) {
                return Err("invalid session".into());
            }
            let clean = json!({"uid":session["uid"],"s":session["s"],"gsid":session["gsid"],"ua":session["ua"].as_str().unwrap_or_default().chars().take(200).collect::<String>()});
            media::save(&path, &serde_json::to_vec(&clean)?)?;
            return Ok(json!({"ok":true,"configured":true,"uid":session["uid"]}));
        }
        let session: Value = fs::read(&path)
            .ok()
            .and_then(|v| serde_json::from_slice(&v).ok())
            .unwrap_or_default();
        if !valid_session(&session) {
            return if method == Method::GET {
                Ok(json!({"configured":false,"items":[],"uid":"","hidden":0}))
            } else {
                Err("not configured".into())
            };
        }
        let uid = &session["uid"];
        let old: Value = fs::read(&cache)
            .ok()
            .and_then(|v| serde_json::from_slice(&v).ok())
            .unwrap_or_default();
        let mut rows = if old["uid"] == *uid && old["items"].is_array() {
            old["items"].clone()
        } else {
            json!([])
        };
        let mut probe = Value::Null;
        let mut item = Value::Null;
        if method != Method::GET {
            if p.get("expect_uid").map(String::as_str) != uid.as_str() {
                return Err("uid mismatch".into());
            }
            let id = match (method.clone(), action) {
                (Method::POST, "refresh") => {
                    let first = rows
                        .as_array()
                        .unwrap()
                        .iter()
                        .find_map(public)
                        .ok_or("no probe")?;
                    probe = first;
                    probe["id"].as_str().unwrap().to_owned()
                }
                (Method::POST, "add") => serde_json::from_slice::<Value>(bytes)?["pid"]
                    .as_str()
                    .ok_or("pid")?
                    .to_owned(),
                (Method::POST, "upload") => collection::upload(a, bytes)?,
                (Method::DELETE, key) if pid(key) => key.into(),
                _ => return Err("wrong method".into()),
            };
            rows = modify(&id, method == Method::DELETE, |act, list| {
                post(&session, act, list)
            })?;
            media::save(
                &cache,
                &serde_json::to_vec(
                    &json!({"version":1,"uid":uid,"items":rows,"updated_at":now()}),
                )?,
            )?;
            item = rows
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["value"] == id)
                .and_then(public)
                .unwrap_or_default()
        }
        let visible = rows
            .as_array()
            .unwrap()
            .iter()
            .filter_map(public)
            .collect::<Vec<_>>();
        Ok(
            json!({"configured":true,"ok":true,"items":visible,"item":item,"probe":probe,"uid":uid,"hidden":rows.as_array().unwrap().len()-visible.len()}),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserve_non_image_items() {
        let id = "abcdefgh12345678";
        let hidden = json!({"type":134,"value":"https://t.cn/X","extra":2});
        let mut calls = 0;
        let result = modify(id, true, |act, data| {
            calls += 1;
            if act == "1" {
                return Ok(json!({"emotions":[{"value":id},hidden]}));
            }
            assert_eq!(data, &json!([hidden]));
            Ok(json!({"result":true}))
        })
        .unwrap();
        assert_eq!(result, json!([hidden]));
        assert_eq!(calls, 2)
    }
}
