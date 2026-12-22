//! Group directory and configuration. Do not pass raw membership records to the webview.
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, fs, io::Write, path::Path, sync::Mutex};

static WRITE: Mutex<()> = Mutex::new(());
type Result<T> = std::result::Result<T, &'static str>;
fn number(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_i64() {
        return Some(n);
    }
    let s = v.as_str()?.trim();
    if !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse().ok()
}
fn ids(v: &Value) -> Vec<i64> {
    let mut seen = HashSet::new();
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(number)
        .filter(|n| *n != 0 && seen.insert(*n))
        .collect()
}
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
pub fn members(data: &Value, full: bool) -> Value {
    let owner = number(&data["owner"]).unwrap_or_default();
    let admins = ids(&data["admins"]);
    let guests = ids(&data["guests"]);
    let mut out = json!({"owner":owner,"admins":admins,"guests":guests});
    if !full {
        return out;
    }
    let mut items = vec![];
    for m in data["member_infos"].as_array().into_iter().flatten() {
        let Some(uid) = number(&m["uid"]).filter(|n| *n != 0) else {
            continue;
        };
        let name = match string(&m["screen_name"]) {
            "" => uid.to_string(),
            s => s.to_owned(),
        };
        let jp = match string(&m["jp"]) {
            "" => string(&m["qp"]),
            s => s,
        }
        .trim();
        let (admin, guest) = (admins.contains(&uid), guests.contains(&uid));
        let role = if uid == owner {
            "owner"
        } else if admin {
            "admin"
        } else if guest {
            "guest"
        } else {
            "member"
        };
        let rank = if uid == owner {
            0
        } else if admin {
            1
        } else {
            2
        };
        let sort = if jp.is_empty() {
            name.to_lowercase()
        } else {
            jp.to_lowercase()
        };
        let row = json!({"sender_id":uid,"sender_name":name,"jp":jp,"role":role,"owner":uid==owner,"admin":admin,"guest":guest});
        items.push(((rank, sort, name, uid), row));
    }
    items.sort_by(|a, b| a.0.cmp(&b.0));
    out["items"] = Value::Array(items.into_iter().map(|(_, v)| v).collect());
    out["member_count"] = json!(number(&data["member_count"]).unwrap_or_default());
    out["source"] = json!("official");
    out
}
pub fn joined(raw: &Value) -> Value {
    let mut seen = HashSet::new();
    let mut rows = vec![];
    for item in raw.as_array().into_iter().flatten() {
        let Some(gid) = number(&item["id"])
            .or_else(|| number(&item["gid"]))
            .filter(|n| *n > 0 && seen.insert(*n))
        else {
            continue;
        };
        let mut name = string(&item["name"])
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        if name.is_empty() {
            name = format!("群 {gid}")
        }
        if name.chars().count() > 80 {
            name = name.chars().take(79).collect::<String>() + "…"
        }
        let mut row = json!({"gid":gid,"name":name});
        if let Some(count) = item["member_count"].as_u64() {
            row["member_count"] = json!(count)
        }
        rows.push(row);
    }
    Value::Array(rows)
}

pub struct Config {
    pub data: Value,
    pub revision: String,
    pub watched: Vec<i64>,
}
impl Config {
    pub fn read(path: &Path) -> Result<Self> {
        let bytes = fs::read(path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "config_missing"
            } else {
                "config_unreadable"
            }
        })?;
        let raw = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        let data: Value = serde_json::from_slice(raw).map_err(|_| "config_corrupt")?;
        if !data.is_object() {
            return Err("config_corrupt");
        }
        let mut watched = vec![];
        if !data["watched_gids"].is_null() {
            for v in data["watched_gids"].as_array().ok_or("config_invalid")? {
                let n = number(v).filter(|n| *n > 0).ok_or("config_invalid")?;
                if !watched.contains(&n) {
                    watched.push(n);
                }
            }
        }
        Ok(Self {
            data,
            revision: format!("{:x}", Sha256::digest(&bytes)),
            watched,
        })
    }
    pub fn save_ai(path: &Path, ai: Value, base: &str) -> Result<Value> {
        let _guard = WRITE.lock().map_err(|_| "write_failed")?;
        let mut snap = Self::read(path)?;
        if !base.trim().is_empty() && base.trim() != snap.revision {
            return Err("conflict");
        }
        let changed = snap.data["ai"] != ai;
        if changed {
            snap.data["ai"] = ai;
            let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("write_failed")?)
                .map_err(|_| "write_failed")?;
            serde_json::to_writer_pretty(&mut tmp, &snap.data).map_err(|_| "write_failed")?;
            tmp.flush().map_err(|_| "write_failed")?;
            tmp.as_file().sync_all().map_err(|_| "write_failed")?;
            if Self::read(path)?.revision != snap.revision {
                return Err("conflict");
            }
            tmp.persist(path).map_err(|_| "write_failed")?;
            snap = Self::read(path).map_err(|_| "write_verify")?;
        }
        Ok(json!({"written":changed,"revision":snap.revision}))
    }
    pub fn save(path: &Path, selected: Vec<i64>, base: &str) -> Result<Value> {
        let _guard = WRITE.lock().map_err(|_| "write_failed")?;
        let mut snap = Self::read(path)?;
        if base.trim() != snap.revision {
            return Err("conflict");
        }
        let mut wanted = vec![];
        for n in selected {
            if !(1..=9007199254740991).contains(&n) {
                return Err("invalid_gids");
            }
            if !wanted.contains(&n) {
                wanted.push(n)
            }
        }
        if wanted.is_empty() {
            return Err("empty");
        }
        let changed = wanted != snap.watched;
        if changed {
            snap.data["watched_gids"] = json!(wanted);
            let mut tmp = tempfile::NamedTempFile::new_in(path.parent().ok_or("write_failed")?)
                .map_err(|_| "write_failed")?;
            serde_json::to_writer_pretty(&mut tmp, &snap.data).map_err(|_| "write_failed")?;
            tmp.flush().map_err(|_| "write_failed")?;
            tmp.as_file().sync_all().map_err(|_| "write_failed")?;
            if Self::read(path)?.revision != snap.revision {
                return Err("conflict");
            }
            tmp.persist(path).map_err(|_| "write_failed")?;
            snap = Self::read(path).map_err(|_| "write_verify")?;
            if snap.watched != wanted {
                return Err("write_verify");
            }
        }
        Ok(json!({"written":changed,"revision":snap.revision,"pending":wanted}))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn guarded_save() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("config.json");
        fs::write(
            &path,
            "\u{feff}{\"watched_gids\":[\"123\"],\"theme\":\"深色\"}",
        )
        .unwrap();
        let rev = Config::read(&path).unwrap().revision;
        assert_eq!(
            Config::save(&path, vec![123], &rev).unwrap()["written"],
            false
        );
        assert!(Config::save(&path, vec![9007199254740992], &rev).is_err());
        assert_eq!(
            Config::save(&path, vec![4, 5, 4], &rev).unwrap()["pending"],
            json!([4, 5])
        );
        assert_eq!(Config::save(&path, vec![123], &rev), Err("conflict"));
        assert_eq!(Config::read(&path).unwrap().data["theme"], "深色");
    }
}
