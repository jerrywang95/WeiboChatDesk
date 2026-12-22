use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Result};
use serde_json::{json, Value};
use std::{path::Path, time::Duration};

fn digits(v: &Value) -> Option<String> {
    let s = if let Some(s) = v.as_str() {
        s.trim().to_owned()
    } else {
        v.as_u64()?.to_string()
    };
    (!s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())).then_some(s)
}
fn row(it: &Value, strict: bool) -> Option<Value> {
    if let Some(s) = it.as_str() {
        return (!s.trim().is_empty()).then(|| json!({"name":s.trim(),"count":0}));
    }
    let name = it["name"].as_str()?;
    if name.trim().is_empty() {
        return None;
    }
    let count = if it["count"].is_null() {
        0
    } else {
        match digits(&it["count"]).and_then(|s| s.parse::<u64>().ok()) {
            Some(n) => n,
            None if strict => return None,
            None => 0,
        }
    };
    let mut item = json!({"name":if strict{name.trim()}else{name},"count":count});
    let sel = &it["selected"];
    if sel == 1 || sel == true || matches!(sel.as_str(), Some("1" | "true" | "True")) {
        item["selected"] = json!(1)
    } else if sel == 0 || sel == false || matches!(sel.as_str(), Some("0" | "false" | "False")) {
        item["selected"] = json!(0)
    }
    Some(item)
}
pub fn push(data: &Value) -> Option<Value> {
    let info = &data["info"];
    let d = &info["data"];
    if data["type"] != "groupchat"
        || (data["sub_type"] != 9999 && data["sub_type"] != "9999")
        || info["type"] != "attitude_update"
        || (!d.is_null() && !d.is_object())
    {
        return None;
    }
    let gid = digits(&info["gid"])?.parse::<i64>().ok()?;
    if gid <= 0 {
        return None;
    }
    if !d["gid"].is_null() && d["gid"] != "" && digits(&d["gid"])?.parse::<i64>().ok()? != gid {
        return None;
    }
    let mut mid = None;
    for value in [&d["mid"], &info["mid"], &info["id"]] {
        if value.is_null() || value.as_str().is_some_and(|s| s.trim().is_empty()) {
            continue;
        }
        let id = digits(value)?;
        if id.trim_matches('0').is_empty() || mid.as_ref().is_some_and(|prev| prev != &id) {
            return None;
        }
        mid = Some(id);
    }
    let src = if d.get("attitudes").is_some() {
        d
    } else {
        info
    };
    let users = match &src["users"] {
        Value::Null => json!({}),
        Value::Object(u) => json!(u),
        _ => return None,
    };
    let items = src["attitudes"]
        .as_array()?
        .iter()
        .map(|it| row(it, true))
        .collect::<Option<Vec<_>>>()?;
    Some(json!({"gid":gid,"mid":mid?,"attitudes":items,"users":users}))
}

pub fn extract(raw: &Value, ad: &Value) -> Vec<Value> {
    let rows = |v: &Value| {
        v.as_array()
            .into_iter()
            .flatten()
            .filter_map(|it| row(it, false))
            .collect::<Vec<_>>()
    };
    if ad["_wcd_live_attitude"] == true && ad["attitudes"].is_array() {
        return rows(&ad["attitudes"]);
    }
    let info = &raw["info"];
    for h in [
        raw,
        info,
        &info["data"],
        &raw["data"],
        &raw["annotations"]["push_proc_ext"],
        &info["annotations"]["push_proc_ext"],
        ad,
    ] {
        for src in [&h["attitude_info"], h] {
            let result = rows(&src["attitudes"]);
            if !result.is_empty() {
                return result;
            }
        }
    }
    vec![]
}

pub fn update(path: &Path, gid: i64, mid: &str, payload: &str) -> Result<Value> {
    let mut db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(Duration::from_secs(30))?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let target = tx
        .query_row("SELECT gid FROM messages WHERE mid=? LIMIT 1", [mid], |r| {
            r.get::<_, i64>(0)
        })
        .optional()?;
    if target != Some(gid) {
        return Ok(
            json!({"ok":false,"reason":if target.is_none(){"not_found"}else{"gid_conflict"}}),
        );
    }
    let n = tx.execute(
        "UPDATE messages SET attitude_data=? WHERE mid=? AND gid=?",
        params![payload, mid, gid],
    )?;
    tx.commit()?;
    if n == 0 {
        return Ok(json!({"ok":false,"reason":"not_updated"}));
    }
    Ok(json!({"ok":true,"gid":gid,"mid":mid}))
}
