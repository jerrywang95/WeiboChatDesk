use rusqlite::{params_from_iter, types::Value as Sql, Connection, OpenFlags, Result};
use serde_json::{json, Value};
use std::{path::Path, sync::LazyLock, time::Duration};

static TYPES: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("message_types.json")).unwrap());
fn present(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(m) => !m.is_empty(),
    }
}
fn text(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        _ => v.to_string(),
    }
}
fn number(v: &Value) -> Result<i64> {
    match v {
        Value::Null => Ok(0),
        Value::Bool(b) => Ok(*b as i64),
        Value::String(s) => s.trim().parse().map_err(|_| rusqlite::Error::InvalidQuery),
        _ => v.as_i64().ok_or(rusqlite::Error::InvalidQuery),
    }
}
/// 形如 `xxx.pdf` 的带扩展名文本（1~8 位字母数字）。
fn has_ext(s: &str) -> bool {
    s.trim().rsplit_once('.').is_some_and(|(_, e)| {
        (1..=8).contains(&e.len()) && e.bytes().all(|b| b.is_ascii_alphanumeric())
    })
}
// Keep the pre-existing JSON spacing: SQLite partial indexes match serialized fragments.
fn dump(v: &Value) -> String {
    match v {
        Value::Array(a) => format!("[{}]", a.iter().map(dump).collect::<Vec<_>>().join(", ")),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, v)| format!("{}: {}", json!(k), dump(v)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        _ => v.to_string(),
    }
}
pub fn parse(raw: &Value, default_gid: i64) -> std::result::Result<Option<Value>, &'static str> {
    let number =
        |value: &Value| number(value).map_err(|_| "invalid literal for integer message field");
    if !raw.is_object() {
        return Err("invalid message format");
    }
    let info = &raw["info"];
    let pick = |key: &str| {
        if present(&info[key]) {
            &info[key]
        } else {
            &raw[key]
        }
    };
    let kind = if present(info) {
        raw.get("sub_type")
            .filter(|v| present(v))
            .or_else(|| info.get("type"))
    } else {
        raw.get("type")
    };
    let kind = kind.map(number).transpose()?.unwrap_or(321);
    if matches!(kind, 332 | 9999) {
        return Ok(None);
    }
    let mut mid = text(pick("id"));
    if mid.is_empty() || mid == "0" {
        mid = text(&info["current_version"]);
    }
    if mid.is_empty() && kind == 331 {
        mid = text(
            info.get("time")
                .or_else(|| raw.get("time"))
                .unwrap_or(&json!(0)),
        );
    }
    if mid.is_empty() {
        return Ok(None);
    }
    let gid = if present(&info["gid"]) || raw.get("gid").is_some() {
        number(pick("gid"))?
    } else {
        default_gid
    };
    let sender = pick("from_user");
    let sender_id = number(
        sender
            .get("id")
            .or_else(|| info.get("from_uid"))
            .unwrap_or(&raw["from_uid"]),
    )?;
    let sender_name = text(&sender["screen_name"]);
    let mut media = number(pick("media_type"))?;
    if media == 13 && text(&raw["content"]).contains("收到红包消息") {
        media = 16
    }
    let fid = text(pick("fids").get(0).unwrap_or_else(|| pick("fid")));
    let mut url = String::new();
    if !fid.is_empty() {
        url = format!("https://upload.api.weibo.com/2/mss/msget?fid={fid}&source=209678993");
        if media == 1 {
            url.push_str("&imageType=origin");
        }
    }
    let pics = match pick("pic_infos") {
        Value::Array(a) => json!(a),
        v if v.is_object() && present(v) => json!([v]),
        _ => json!([]),
    };
    let links = pick("url_objects");
    let data = &info["data"];
    let mut template = json!({});
    if let Some(obj) = data.as_object() {
        for (k, v) in obj {
            if v.is_object() {
                let mut row = json!({});
                for key in ["value", "scheme", "color"] {
                    row[key] = v.get(key).cloned().unwrap_or(json!(""));
                }
                template[k] = row;
            } else {
                template[k] = v.clone();
            }
        }
    }
    let mut recalls = vec![];
    let mut recall_by = sender_name.clone();
    if kind == 331 {
        recall_by = text(&info["recall_sender_name"]);
        if let Some(a) = info["ids"].as_array() {
            recalls.extend(a.iter().map(text));
        } else if present(&info["ids"]) {
            recalls.push(text(&info["ids"]));
        }
    }
    let attitude = if data.get("attitudes").is_some() {
        json!({"mid":data.get("mid").cloned().unwrap_or(json!("")),"attitudes":data["attitudes"],"users":data.get("users").cloned().unwrap_or(json!({}))})
    } else if present(&info["attitude_info"]) {
        info["attitude_info"].clone()
    } else {
        json!({})
    };
    let annotations = info.get("annotations").unwrap_or(&info["ext_text"]);
    let time = pick("time");
    let mut ts = if time.is_string() { 0 } else { number(time)? };
    if ts < 1_000_000_000_000 {
        ts = ts.checked_mul(1000).ok_or("invalid message format")?;
    }
    Ok(Some(json!({
        "mid":mid,"gid":gid,"msg_type":kind,"msg_type_name":TYPES.get(kind.to_string()).cloned().unwrap_or_else(||json!(format!("未知({kind})"))),
        "media_type":media,"sender_id":sender_id,"sender_name":sender_name,"text":text(pick("content")),
        "fid":fid,"media_orig_url":url,"media_local_path":"","url_objects":if links.is_array(){dump(links)}else{"[]".into()},
        "pic_infos":dump(&pics),"template":text(&info["template"]),"template_data":dump(&template),
        "recall_mids":dump(&json!(recalls)),"recall_by":recall_by,"attitude_data":dump(&attitude),
        "faith_status":number(&info["faith_status"])?,"faith_icon":text(&info["faith_icon"]),"group_name":text(&info["group_name"]),
        "annotations":if annotations.is_object(){dump(annotations)}else{"{}".into()},"created_at":ts,"raw_json":dump(raw)
    })))
}

pub(crate) const FIELDS:&str="mid,gid,msg_type,msg_type_name,media_type,sender_id,sender_name,text,fid,media_orig_url,media_local_path,url_objects,pic_infos,template,template_data,recall_mids,recall_by,attitude_data,faith_status,faith_icon,group_name,annotations,created_at,saved_at,raw_json";

/// FIELDS 顺序的绑定参数；历史补录与实时入库共用同一份字段口径。
pub(crate) fn field_values(msg: &Value, now: i64) -> rusqlite::Result<Vec<Sql>> {
    let mut values = vec![];
    for key in FIELDS.split(',') {
        let val = &msg[key];
        values.push(match key {
            "gid" | "media_type" | "sender_id" | "faith_status" | "created_at" => {
                Sql::Integer(number(val)?)
            }
            "msg_type" if val.is_null() => Sql::Integer(321),
            "msg_type" => Sql::Integer(number(val)?),
            "saved_at" => Sql::Integer(now),
            "recall_mids" if val.is_null() => Sql::Text("[]".into()),
            "template_data" | "attitude_data" | "annotations" if val.is_null() => {
                Sql::Text("{}".into())
            }
            _ => Sql::Text(text(val)),
        });
    }
    Ok(values)
}

pub struct Archive(Connection);
impl Archive {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.busy_timeout(Duration::from_secs(30))?;
        conn.execute_batch("PRAGMA foreign_keys=ON")?;
        Ok(Self(conn))
    }
    pub fn save(&self, msg: &Value, now: i64) -> Result<bool> {
        self.save_with(msg, now, false)
    }
    /// `history=true`：仅「获取全部历史消息」补录（history_only=1，不计入本机未读）。
    pub fn save_with(&self, msg: &Value, now: i64, history: bool) -> Result<bool> {
        if !present(&msg["mid"]) {
            return Err(rusqlite::Error::InvalidQuery);
        }
        let values = field_values(msg, now)?;
        let sql = if history {
            format!(
                "INSERT OR IGNORE INTO messages ({FIELDS},history_only) VALUES ({},1)",
                crate::history::marks(values.len())
            )
        } else {
            format!(
                "INSERT OR IGNORE INTO messages ({FIELDS}) VALUES ({})",
                crate::history::marks(values.len())
            )
        };
        let changed = self
            .0
            .prepare_cached(&sql)?
            .execute(params_from_iter(values))?;
        if changed == 0 {
            if !history {
                // 实时/增量再次收到同一条：这条消息属于正常接收，按原有规则参与未读与提醒。
                let _ = self.0.execute(
                    "UPDATE messages SET history_only=0 WHERE mid=? AND history_only=1",
                    [text(&msg["mid"])],
                );
            }
            // 直播推送的文件/媒体消息只有占位文本（「分享文件」等），真实文件名要等历史回填。
            // INSERT OR IGNORE 会让占位文本永久留下，UI 只能显示「未命名文件」。
            // 这里允许用带扩展名的历史文本升级占位行。（仅升级文本，其它字段一律不动。）
            let new_text = text(&msg["text"]);
            if has_ext(&new_text) {
                self.0.execute(
                    "UPDATE messages SET text=?1 WHERE mid=?2 AND (text IS NULL OR text='' \
                     OR text IN ('分享文件','分享图片','分享视频','分享语音','File message'))",
                    rusqlite::params![new_text, text(&msg["mid"])],
                )?;
            }
        }
        Ok(changed != 0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn duplicate_and_write_failure() {
        let db = Archive(Connection::open_in_memory().unwrap());
        let msg = parse(
            &json!({"id":9007199254740993u64,"content":"消息","time":1700000000}),
            12,
        )
        .unwrap()
        .unwrap();
        assert_eq!(msg["mid"], "9007199254740993");
        assert_eq!(msg["created_at"], 1700000000000i64);
        assert!(db.save(&msg, 1).is_err());
        db.0.execute_batch(&format!("CREATE TABLE messages({FIELDS}, UNIQUE(mid))"))
            .unwrap();
        assert!(db.save(&msg, 2).unwrap());
        assert!(!db.save(&msg, 3).unwrap());
        db.0.execute_batch("PRAGMA query_only=ON").unwrap();
        assert!(db.save(&msg, 4).is_err());
    }

    #[test]
    fn placeholder_file_text_is_upgraded_from_history() {
        let db = Archive(Connection::open_in_memory().unwrap());
        db.0.execute_batch(&format!("CREATE TABLE messages({FIELDS}, UNIQUE(mid))"))
            .unwrap();
        let live = parse(
            &json!({"id":7,"media_type":5,"content":"分享文件","time":1700000000}),
            12,
        )
        .unwrap()
        .unwrap();
        assert!(db.save(&live, 1).unwrap());
        let hist = parse(
            &json!({"id":7,"media_type":5,"content":"报告.pdf","time":1700000000}),
            12,
        )
        .unwrap()
        .unwrap();
        assert!(!db.save(&hist, 2).unwrap());
        let text: String = db
            .0
            .query_row("SELECT text FROM messages WHERE mid='7'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(text, "报告.pdf");
    }
}
