//! AI 配置（设置 → AI 与人物）与人物档案 AI 更新（profiles/<uid>.md）。
//! 与 Python 版 backend/ai_settings.py + backend/profile_ai.py 保持同一口径：
//! API Key 不回传明文；提示词存在 config.json 的 ai.profile_prompt；更新前备份旧档案。
use super::*;
use crate::history::History;
use chrono::{Local, TimeZone};
use rusqlite::params_from_iter;
use std::io::Write;
use std::time::Duration;

const DEFAULT_PROMPT: &str = include_str!("profile_prompt.txt");
const BACKUP_DIR: &str = "_backups";
const SYSTEM_SENDER: i64 = 5394206608;

fn mask(s: &str) -> String {
    let t = s.trim();
    if t.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = t.chars().collect();
    if chars.len() <= 8 {
        return format!("已配置（{}）", "•".repeat(chars.len()));
    }
    let first: String = chars[..3].iter().collect();
    let last: String = chars[chars.len() - 4..].iter().collect();
    format!("{first}…{last}")
}

fn fmt_num(n: i64) -> String {
    let neg = n < 0;
    let digits = n.abs().to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    if neg {
        format!("-{out}")
    } else {
        out
    }
}

fn clip(s: &str, n: usize) -> String {
    let chars: Vec<char> = s.chars().collect();
    if chars.len() <= n {
        s.to_string()
    } else {
        let mut t: String = chars[..n.saturating_sub(1)].iter().collect();
        t.push('…');
        t
    }
}

fn profile_dir(a: &account::Account) -> PathBuf {
    a.root.join("profiles")
}

fn count_profiles(dir: &Path) -> usize {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            name.strip_suffix(".md")
                .is_some_and(|uid| uid.len() >= 5 && uid.bytes().all(|b| b.is_ascii_digit()))
        })
        .count()
}

pub(super) fn public_info(a: &account::Account) -> Result<Value> {
    let path = a.root.join("config.json");
    let (snap, cfg_msg) = match crate::directory::Config::read(&path) {
        Ok(c) => (Some(c), String::new()),
        Err(_) => (
            None,
            "未找到可编辑的 config.json，请先完成首次配置。".to_string(),
        ),
    };
    let ai = super::ai::settings(a).unwrap_or_else(|_| {
        json!({
            "key":"","tkey":"","key_source":"none","tav_source":"none",
            "base":"https://api.deepseek.com/v1","url":"","model":"deepseek-flash",
            "enabled":false,"limit":2000,"raw_enabled":true,"http_proxy":""
        })
    });
    let raw_ai = snap
        .as_ref()
        .map(|c| c.data["ai"].clone())
        .unwrap_or_else(|| json!({}));
    let saved_prompt = raw_ai["profile_prompt"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_string();
    let prompt = if saved_prompt.is_empty() {
        DEFAULT_PROMPT.to_string()
    } else {
        saved_prompt.clone()
    };
    let key = ai["key"].as_str().unwrap_or("");
    let tkey = ai["tkey"].as_str().unwrap_or("");
    let dir = profile_dir(a);
    Ok(json!({
        "ok": true,
        "demo": false,
        "can_edit": snap.is_some(),
        "revision": snap.as_ref().map(|c| c.revision.clone()).unwrap_or_default(),
        "message": cfg_msg,
        "configured": ai["enabled"] == true,
        "enabled": ai["raw_enabled"] == true,
        "base_url": ai["base"],
        "model": ai["model"],
        "api_key_configured": !key.is_empty(),
        "api_key_hint": mask(key),
        "api_key_source": ai["key_source"],
        "key_blocked": ai["key_blocked"],
        "key_blocked_reason": ai["key_blocked_reason"],
        "base_origin": ai["base_origin"],
        "key_origin": ai["key_origin"],
        "api_key_origin": ai["key_origin"],
        "tavily_configured": !tkey.is_empty(),
        "tavily_hint": mask(tkey),
        "tavily_source": ai["tav_source"],
        "http_proxy": ai["http_proxy"],
        "max_tokens": ai["limit"],
        "profile_prompt": prompt,
        "profile_prompt_is_default": saved_prompt.is_empty(),
        "default_profile_prompt": DEFAULT_PROMPT,
        "profiles_dir": dir.to_string_lossy(),
        "profiles_dir_exists": dir.is_dir(),
        "profiles_count": count_profiles(&dir)
    }))
}

pub(super) fn demo_info() -> Value {
    json!({
        "ok": true,
        "demo": true,
        "can_edit": false,
        "revision": "",
        "message": "演示模式仅使用示例数据，不修改 AI 配置。",
        "configured": false,
        "enabled": true,
        "base_url": "https://api.deepseek.com/v1",
        "model": "deepseek-flash",
        "api_key_configured": false,
        "api_key_hint": "",
        "api_key_source": "none",
        "key_blocked": false,
        "key_blocked_reason": "",
        "base_origin": "https://api.deepseek.com:443",
        "key_origin": "",
        "tavily_configured": false,
        "tavily_hint": "",
        "tavily_source": "none",
        "http_proxy": "",
        "max_tokens": 2000,
        "profile_prompt": DEFAULT_PROMPT,
        "profile_prompt_is_default": true,
        "default_profile_prompt": DEFAULT_PROMPT,
        "profiles_dir": "内置示例",
        "profiles_dir_exists": true,
        "profiles_count": DATA["profiles"].as_object().map(|m| m.len()).unwrap_or(0)
    })
}

fn clean_text(v: &Value, label: &str, max: usize) -> Result<String> {
    let s = v
        .as_str()
        .ok_or_else(|| format!("{label}必须是文本。"))?
        .trim()
        .to_string();
    if s.is_empty() {
        return Err(format!("{label}不能为空。").into());
    }
    if s.chars().count() > max {
        return Err(format!("{label}过长（最多 {max} 个字符）。").into());
    }
    if s.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err(format!("{label}不能包含换行或控制字符。").into());
    }
    Ok(s)
}

fn clean_secret(v: &Value, label: &str) -> Result<String> {
    let s = v
        .as_str()
        .ok_or_else(|| format!("{label}必须是文本。"))?
        .trim()
        .to_string();
    if s.is_empty() {
        return Ok(String::new());
    }
    if s.chars().count() > 4096 {
        return Err(format!("{label}过长。").into());
    }
    if s.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("{label}不能包含空白或换行。").into());
    }
    Ok(s)
}

pub(super) fn save_settings(a: &account::Account, body: &Value) -> Result<Value> {
    if !body.is_object() {
        return Err("请求体必须是 JSON 对象。".into());
    }
    let path = a.root.join("config.json");
    let snap = crate::directory::Config::read(&path)
        .map_err(|_| "找不到可编辑的 config.json（或配置文件损坏），请先完成首次配置。")?;
    let base_rev = body["base_revision"].as_str().unwrap_or("");
    if !base_rev.trim().is_empty() && base_rev.trim() != snap.revision {
        return Err("配置文件已被其他窗口或手动修改，请重新加载后再保存。".into());
    }
    let existing = if snap.data["ai"].is_object() {
        snap.data["ai"].clone()
    } else {
        json!({})
    };
    let mut ai = existing.clone();
    let mut changed = false;
    let old_base = existing["base_url"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("https://api.deepseek.com/v1")
        .trim_end_matches('/')
        .to_string();
    let old_origin = super::ai::url_origin(&old_base);
    let old_bound_present = existing.get("api_key_origin").is_some();
    let old_bound = existing
        .get("api_key_origin")
        .and_then(Value::as_str)
        .map(str::to_string);
    let mut new_base = old_base.clone();
    let mut base_touched = false;
    let mut new_key: Option<String> = None;
    let mut clear_key = false;
    let mut rebind_key = false;
    {
        let obj = ai.as_object_mut().unwrap();
        if let Some(v) = body.get("enabled") {
            let b = v.as_bool().ok_or("启用开关必须是布尔值。")?;
            obj.insert("enabled".into(), json!(b));
            changed = true;
        }
        if let Some(v) = body.get("base_url") {
            let s = clean_text(v, "服务地址（Base URL）", 500)?;
            new_base = super::ai::validate_base_url(&s)?;
            obj.insert("base_url".into(), json!(new_base));
            base_touched = true;
            changed = true;
        }
        if let Some(v) = body.get("model") {
            let s = clean_text(v, "模型名称", 200)?;
            obj.insert("model".into(), json!(s));
            changed = true;
        }
        if let Some(v) = body.get("api_key") {
            let s = clean_secret(v, "API Key")?;
            if !s.is_empty() {
                new_key = Some(s);
            }
        }
        if let Some(v) = body.get("clear_api_key") {
            if !v.is_null() {
                clear_key = v.as_bool().ok_or("clear_api_key 必须是布尔值。")?;
            }
        }
        if let Some(v) = body.get("rebind_key") {
            rebind_key = v.as_bool().ok_or("rebind_key 必须是布尔值。")?;
        }
        if new_key.is_some() && clear_key {
            return Err("不能同时填写新的 API Key 并清除密钥。".into());
        }
        if let Some(v) = body.get("tavily_api_key") {
            let s = clean_secret(v, "Tavily API Key")?;
            if !s.is_empty() {
                obj.insert("tavily_api_key".into(), json!(s));
                changed = true;
            }
        }
        if body.get("clear_tavily_key").and_then(Value::as_bool) == Some(true) {
            let had = obj
                .get("tavily_api_key")
                .and_then(Value::as_str)
                .unwrap_or("")
                .len()
                > 0;
            if had {
                obj.insert("tavily_api_key".into(), json!(""));
                changed = true;
            }
        }
        if let Some(v) = body.get("http_proxy") {
            let s = if v.is_null() {
                String::new()
            } else {
                let raw = v.as_str().ok_or("AI 代理地址必须是文本。")?.trim();
                if raw.chars().count() > 500 {
                    return Err("AI 代理地址过长（最多 500 个字符）。".into());
                }
                if raw.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
                    return Err("AI 代理地址不能包含换行或控制字符。".into());
                }
                let low = raw.to_lowercase();
                if !raw.is_empty()
                    && !(low.starts_with("http://")
                        || low.starts_with("https://")
                        || low.starts_with("socks5://"))
                {
                    return Err("AI 代理地址需以 http://、https:// 或 socks5:// 开头。".into());
                }
                raw.to_string()
            };
            obj.insert("http_proxy".into(), json!(s));
            changed = true;
        }
        if let Some(v) = body.get("max_tokens") {
            if v.is_boolean() {
                return Err("最大回复长度必须是整数。".into());
            }
            let n = integer(v).ok_or("最大回复长度必须是整数。")?;
            if !(100..=32000).contains(&n) {
                return Err("最大回复长度需在 100–32000 之间。".into());
            }
            obj.insert("max_tokens".into(), json!(n));
            changed = true;
        }
        if body.get("reset_profile_prompt").and_then(Value::as_bool) == Some(true) {
            if obj.remove("profile_prompt").is_some() {
                changed = true;
            }
        } else if let Some(v) = body.get("profile_prompt") {
            if !v.is_string() {
                return Err("人物档案提示词必须是文本。".into());
            }
            let p = v.as_str().unwrap().trim().to_string();
            if p.is_empty() {
                return Err("人物档案提示词不能为空；想恢复默认请点「恢复默认提示词」。".into());
            }
            if p.chars().count() > 12000 {
                return Err("人物档案提示词过长（最多 12000 字符）。".into());
            }
            if obj.get("profile_prompt").and_then(Value::as_str) != Some(p.as_str()) {
                obj.insert("profile_prompt".into(), json!(p));
                changed = true;
            }
        }
    }
    // 密钥与服务来源（scheme + host + 有效端口）绑定：来源变化时旧来源的 Key（含环境变量、
    // 外部密钥文件）一律停用，必须重新填写或显式 rebind_key=true 才能沿用。
    let new_origin = super::ai::url_origin(&new_base);
    {
        let obj = ai.as_object_mut().unwrap();
        if let Some(k) = new_key {
            let origin = new_origin
                .as_deref()
                .ok_or("服务地址（Base URL）格式无效，无法绑定 API Key。")?;
            if obj.get("api_key").and_then(Value::as_str) != Some(k.as_str()) {
                obj.insert("api_key".into(), json!(k));
                changed = true;
            }
            if obj.get("api_key_origin").and_then(Value::as_str) != Some(origin) {
                obj.insert("api_key_origin".into(), json!(origin));
                changed = true;
            }
        } else if clear_key {
            if obj
                .get("api_key")
                .and_then(Value::as_str)
                .map(|s| !s.is_empty())
                .unwrap_or(false)
            {
                obj.insert("api_key".into(), json!(""));
                changed = true;
            }
            if obj.get("api_key_origin").and_then(Value::as_str) != Some("") {
                obj.insert("api_key_origin".into(), json!(""));
                changed = true;
            }
        } else if rebind_key {
            let origin = new_origin
                .as_deref()
                .ok_or("服务地址（Base URL）格式无效，无法重新绑定 API Key。")?;
            if obj.get("api_key_origin").and_then(Value::as_str) != Some(origin) {
                obj.insert("api_key_origin".into(), json!(origin));
                changed = true;
            }
        } else {
            let same_origin = old_origin.is_some() && old_origin == new_origin;
            let origin_ok = if old_bound_present {
                old_bound
                    .as_deref()
                    .is_some_and(|b| !b.is_empty() && Some(b) == new_origin.as_deref())
                    && same_origin
            } else {
                same_origin
            };
            if !origin_ok {
                if obj
                    .get("api_key")
                    .and_then(Value::as_str)
                    .map(|s| !s.is_empty())
                    .unwrap_or(false)
                {
                    obj.insert("api_key".into(), json!(""));
                    changed = true;
                }
                if obj.get("api_key_origin").and_then(Value::as_str) != Some("") {
                    obj.insert("api_key_origin".into(), json!(""));
                    changed = true;
                }
            } else if base_touched && !old_bound_present {
                if let Some(origin) = new_origin.as_deref() {
                    if obj.get("api_key_origin").and_then(Value::as_str) != Some(origin) {
                        obj.insert("api_key_origin".into(), json!(origin));
                        changed = true;
                    }
                }
            }
        }
    }
    if !changed {
        let mut out = public_info(a)?;
        out["saved"] = json!(false);
        return Ok(out);
    }
    match crate::directory::Config::save_ai(&path, ai, base_rev) {
        Ok(r) => {
            // 保存后重新计算：configured / api_key_hint / profile_prompt / key_blocked 必须是新值
            let mut out = public_info(a)?;
            out["revision"] = r["revision"].clone();
            out["saved"] = json!(true);
            Ok(out)
        }
        Err("conflict") => {
            return Err("配置文件已被其他窗口或手动修改，请重新加载后再保存。".into())
        }
        Err("write_verify") => return Err("配置写入后校验失败，请检查 config.json 写权限。".into()),
        Err(_) => return Err("AI 配置写入失败（目录权限/磁盘问题），配置未改变。".into()),
    }
}

#[derive(Clone, Default)]
struct Cand {
    uid: String,
    name: String,
    name_ts: i64,
    total: i64,
    last_ts: i64,
    groups: Vec<(i64, i64)>,
    has_profile: bool,
    intro: String,
    last_update: String,
}

fn group_names(h: &History) -> HashMap<i64, String> {
    let mut out = HashMap::new();
    if let Ok(mut stmt) = h.0.prepare("SELECT gid,name FROM groups") {
        if let Ok(rows) = stmt.query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            ))
        }) {
            for (gid, name) in rows.flatten() {
                out.insert(
                    gid,
                    if name.trim().is_empty() {
                        gid.to_string()
                    } else {
                        name
                    },
                );
            }
        }
    }
    out
}

fn sender_rows(h: &History, groups: &[i64], uid: Option<i64>) -> Vec<(i64, i64, String, i64, i64)> {
    let mut out: Vec<(i64, i64, String, i64, i64)> = vec![];
    if groups.is_empty() {
        return out;
    }
    let marks = crate::history::marks(groups.len());
    let (sql, mut params): (String, Vec<i64>) = if let Some(u) = uid {
        let mut p = groups.to_vec();
        p.push(u);
        (
            format!("SELECT gid,sender_id,name,cnt,last_ts FROM group_senders WHERE gid IN ({marks}) AND sender_id=?"),
            p,
        )
    } else {
        (
            format!("SELECT gid,sender_id,name,cnt,last_ts FROM group_senders WHERE gid IN ({marks}) AND sender_id!=0"),
            groups.to_vec(),
        )
    };
    let read =
        |stmt: &mut rusqlite::Statement<'_>, p: &[i64]| -> Vec<(i64, i64, String, i64, i64)> {
            stmt.query_map(params_from_iter(p.iter()), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, i64>(1)?,
                    r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                ))
            })
            .map(|rows| rows.flatten().collect())
            .unwrap_or_default()
        };
    if let Ok(mut stmt) = h.0.prepare(&sql) {
        out = read(&mut stmt, &params);
    }
    if !out.is_empty() {
        return out;
    }
    // 老库没有 group_senders / 汇总表为空：退回 messages 聚合
    let (sql2, params2): (String, Vec<i64>) = if let Some(u) = uid {
        let mut p = groups.to_vec();
        p.push(u);
        (
            format!(
                r#"SELECT gid,sender_id,MAX(sender_name) name,COUNT(*) cnt,MAX(created_at) last_ts
                       FROM messages WHERE gid IN ({marks}) AND sender_id=? GROUP BY gid,sender_id"#
            ),
            p,
        )
    } else {
        (
            format!(
                r#"SELECT gid,sender_id,MAX(sender_name) name,COUNT(*) cnt,MAX(created_at) last_ts
                       FROM messages WHERE gid IN ({marks}) AND sender_id!=0 GROUP BY gid,sender_id"#
            ),
            groups.to_vec(),
        )
    };
    params = params2;
    if let Ok(mut stmt) = h.0.prepare(&sql2) {
        out = read(&mut stmt, &params);
    }
    out
}

pub(super) fn candidates(a: &account::Account, h: &History, groups: &[i64]) -> Result<Value> {
    let dir = profile_dir(a);
    let mut map: HashMap<String, Cand> = HashMap::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for e in entries.flatten() {
            let fname = e.file_name().to_string_lossy().to_string();
            let Some(uid) = fname.strip_suffix(".md") else {
                continue;
            };
            if uid.len() < 5 || !uid.bytes().all(|b| b.is_ascii_digit()) {
                continue;
            }
            let Ok(text) = fs::read_to_string(e.path()) else {
                continue;
            };
            let p = crate::text::profile(&text, uid);
            map.insert(
                uid.to_string(),
                Cand {
                    uid: uid.to_string(),
                    name: p["name"].as_str().unwrap_or(uid).to_string(),
                    total: p["total"].as_i64().unwrap_or(0),
                    has_profile: true,
                    intro: p["intro"].as_str().unwrap_or("").to_string(),
                    last_update: p["last_update"].as_str().unwrap_or("").to_string(),
                    ..Default::default()
                },
            );
        }
    }
    let mut agg: HashMap<i64, Cand> = HashMap::new();
    for (gid, sid, name, cnt, last_ts) in sender_rows(h, groups, None) {
        if sid <= 0 || sid == SYSTEM_SENDER {
            continue;
        }
        let c = agg.entry(sid).or_insert_with(|| Cand {
            uid: sid.to_string(),
            ..Default::default()
        });
        c.total += cnt;
        if !name.is_empty() && last_ts > c.name_ts {
            c.name = name;
            c.name_ts = last_ts;
        }
        if last_ts > c.last_ts {
            c.last_ts = last_ts;
        }
        c.groups.push((gid, cnt));
    }
    let gnames = group_names(h);
    let mut items: Vec<Cand> = vec![];
    let mut all_uids: Vec<String> = agg.keys().map(|k| k.to_string()).collect();
    for k in map.keys() {
        if !agg.contains_key(&k.parse::<i64>().unwrap_or(0)) {
            all_uids.push(k.clone());
        }
    }
    all_uids.sort();
    all_uids.dedup();
    for uid in all_uids {
        let prof = map.get(&uid);
        let mut c = if let Some(a2) = agg.remove(&uid.parse::<i64>().unwrap_or(0)) {
            a2
        } else {
            Cand {
                uid: uid.clone(),
                ..Default::default()
            }
        };
        if let Some(p) = prof {
            c.has_profile = true;
            if c.name.is_empty() {
                c.name = p.name.clone();
            }
            if c.total <= 0 {
                c.total = p.total;
            }
            c.intro = p.intro.clone();
            c.last_update = p.last_update.clone();
        } else {
            c.has_profile = false;
        }
        if c.name.is_empty() {
            c.name = uid.clone();
        }
        c.groups.sort_by(|a2, b2| b2.1.cmp(&a2.1));
        items.push(c);
    }
    items.sort_by(|a2, b2| {
        b2.has_profile
            .cmp(&a2.has_profile)
            .then(b2.total.cmp(&a2.total))
            .then(a2.name.to_lowercase().cmp(&b2.name.to_lowercase()))
    });
    let mut out: Vec<Value> = vec![];
    let mut others = 0usize;
    for c in items {
        if !c.has_profile {
            if others >= 500 {
                continue;
            }
            others += 1;
        }
        let gs: Vec<Value> = c
            .groups
            .iter()
            .map(|(gid, cnt)| {
                json!({
                    "gid": gid,
                    "name": gnames.get(gid).cloned().unwrap_or_else(|| gid.to_string()),
                    "count": cnt
                })
            })
            .collect();
        out.push(json!({
            "uid": c.uid,
            "name": c.name,
            "total": c.total,
            "last_ts": c.last_ts,
            "groups": gs,
            "has_profile": c.has_profile,
            "profile_intro": c.intro,
            "profile_last_update": c.last_update
        }));
    }
    Ok(json!({
        "ok": true,
        "items": out,
        "total": out.len(),
        "profiles_dir": dir.to_string_lossy(),
        "profiles_dir_exists": dir.is_dir()
    }))
}

fn own_text(text: &str, media_type: i64, msg_type: i64) -> String {
    if matches!(msg_type, 331 | 344 | 100) {
        return String::new();
    }
    let parsed = text::parse(text);
    let mut own = parsed["own"].as_str().unwrap_or("").to_string();
    own = own.split_whitespace().collect::<Vec<_>>().join(" ");
    if own.is_empty() {
        own = match media_type {
            1 => "[图片]".into(),
            2 => "[表情]".into(),
            4 => "[语音]".into(),
            5 => "[文件]".into(),
            10 => "[视频]".into(),
            15 => "[动画表情]".into(),
            16 => "[红包]".into(),
            _ => String::new(),
        };
    }
    own
}

fn fmt_ms(ms: i64) -> String {
    Local
        .timestamp_millis_opt(ms)
        .single()
        .map(|dt| dt.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default()
}

fn normalize_markdown(
    raw: &str,
    uid: &str,
    name: &str,
    total: i64,
    created: &str,
    today: &str,
) -> Result<String> {
    let text = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines: Vec<String> = text.trim().lines().map(str::to_string).collect();
    if lines
        .first()
        .map(|l| l.trim_start().starts_with("```"))
        .unwrap_or(false)
    {
        lines.remove(0);
    }
    while lines
        .last()
        .map(|l| l.trim().starts_with("```"))
        .unwrap_or(false)
    {
        lines.pop();
    }
    if let Some(idx) = lines.iter().position(|l| l.trim_start().starts_with("# ")) {
        if idx > 0 {
            lines = lines[idx..].to_vec();
        }
    }
    if lines
        .first()
        .map(|l| l.trim_start().starts_with("# "))
        .unwrap_or(false)
    {
        lines.remove(0);
    }
    while lines.first().map(|l| l.trim().is_empty()).unwrap_or(false) {
        lines.remove(0);
    }
    while lines
        .first()
        .map(|l| l.trim_start().starts_with('>'))
        .unwrap_or(false)
    {
        lines.remove(0);
        while lines.first().map(|l| l.trim().is_empty()).unwrap_or(false) {
            lines.remove(0);
        }
    }
    let body = lines.join("\n").trim().to_string();
    let has_section = regex::Regex::new(r"(?m)^##\s+\S")
        .map(|re| re.is_match(&body))
        .unwrap_or(false);
    if body.chars().count() < 20 || !has_section {
        return Err(
            "AI 返回的内容不是完整的人物档案（缺少简介/分节），请检查提示词或更换模型后重试。"
                .into(),
        );
    }
    let safe_name = name.replace(['\r', '\n'], " ").trim().to_string();
    let safe_name = if safe_name.is_empty() {
        uid.to_string()
    } else {
        safe_name
    };
    let created = if created.trim().is_empty() {
        today
    } else {
        created.trim()
    };
    Ok(format!(
        "# {safe_name}（uid={uid}）\n\n> 创建于 {created} ｜ 最后更新：{today} ｜ 累计消息：{} ｜ 持续更新中\n\n{body}\n",
        fmt_num(total)
    ))
}

fn update_index(dir: &Path, uid: &str, name: &str, today: &str, total: i64, created: &str) {
    let idx = dir.join("index.json");
    let Ok(raw) = fs::read_to_string(&idx) else {
        return;
    };
    let Ok(Value::Object(mut data)) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let mut entry = data
        .get(uid)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    entry
        .entry("seeded".to_string())
        .or_insert_with(|| json!(if created.is_empty() { today } else { created }));
    entry.insert("name".into(), json!(name));
    entry.insert("last_update".into(), json!(today));
    entry.insert("total_msgs".into(), json!(total));
    data.insert(uid.to_string(), Value::Object(entry));
    if let Ok(s) = serde_json::to_string_pretty(&Value::Object(data)) {
        let _ = fs::write(idx, format!("{s}\n"));
    }
}

fn friendly_status(status: u16, detail: &str) -> String {
    let d = clip(detail.trim(), 160);
    match status {
        401 | 403 => format!("AI 服务鉴权失败（HTTP {status}）：请检查 API Key 是否正确、是否与模型/服务地址匹配。"),
        404 => "AI 接口不存在（HTTP 404）：请检查服务地址（Base URL）和模型名称是否正确。".into(),
        429 => "AI 服务请求过于频繁或额度不足（HTTP 429），请稍后重试。".into(),
        400..=499 => format!("AI 服务拒绝了请求（HTTP {status}）{}", if d.is_empty() { "。".into() } else { format!("：{d}") }),
        _ => format!("AI 请求失败：服务端暂时不可用（HTTP {status}，已自动重试）。稍后重试即可；持续失败可检查代理节点。"),
    }
}

fn call_ai(ai: &Value, prompt: &str, material: &str) -> Result<String> {
    if ai["key_blocked"].as_bool() == Some(true) {
        let why = if ai["key_blocked_reason"] == "insecure_http" {
            "AI 服务地址是不安全的明文 HTTP，已禁止发送 API Key；请改用 HTTPS 或本机地址（localhost / 127.0.0.1 / [::1]）。"
        } else {
            "AI 服务地址已变更，原 API Key 已停用；请到 设置 → AI 与人物 重新填写 API Key 或勾选重新绑定后再试。"
        };
        return Err(why.into());
    }
    let client = super::ai::http_client(ai, Duration::from_secs(240))?;
    let url = ai["url"].as_str().unwrap_or("");
    let key = ai["key"].as_str().unwrap_or("");
    let limit = integer(&ai["limit"]).unwrap_or(2000);
    let max_tokens = 4096.max(limit.clamp(2000, 8192));
    let body = json!({
        "model": ai["model"],
        "messages": [
            {"role": "system", "content": prompt},
            {"role": "user", "content": material}
        ],
        "temperature": 0.4,
        "max_tokens": max_tokens,
        "stream": false
    })
    .to_string();
    let mut last_err =
        String::from("AI 请求失败：网络连接异常（已自动重试 3 次）。请确认代理/网络正常。");
    for attempt in 0..3u64 {
        match client
            .post(url)
            .bearer_auth(key)
            .header("Content-Type", "application/json")
            .body(body.clone())
            .send()
        {
            Ok(resp) => {
                let st = resp.status();
                let text = resp.text().unwrap_or_default();
                if st.is_success() {
                    let data: Value = serde_json::from_str(&text).map_err(|_| {
                        "AI 服务返回了无法解析的数据，请检查服务地址是否为 OpenAI 兼容接口。"
                    })?;
                    let content = data["choices"][0]["message"]["content"]
                        .as_str()
                        .unwrap_or("")
                        .to_string();
                    if content.trim().is_empty() {
                        return Err("AI 返回了空内容，请稍后重试。".into());
                    }
                    return Ok(content);
                }
                let detail = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|v| {
                        v["error"]["message"]
                            .as_str()
                            .map(str::to_string)
                            .or_else(|| v["error"].as_str().map(str::to_string))
                    })
                    .unwrap_or_default();
                last_err = friendly_status(st.as_u16(), &detail);
                if st.is_client_error() && st.as_u16() != 429 {
                    return Err(last_err.into());
                }
            }
            Err(_) => {
                last_err = "AI 请求失败：网络连接异常（已自动重试 3 次）。请确认代理/网络正常，或在设置里填写 AI 请求代理。".into();
            }
        }
        if attempt < 2 {
            std::thread::sleep(Duration::from_millis(800 * (1u64 << attempt)));
        }
    }
    Err(last_err.into())
}

pub(super) fn update(
    a: &account::Account,
    h: &History,
    groups: &[i64],
    body: &Value,
) -> Result<Value> {
    let uid_s = body["uid"]
        .as_str()
        .map(str::trim)
        .unwrap_or("")
        .to_string();
    if uid_s.len() < 5 || !uid_s.bytes().all(|b| b.is_ascii_digit()) {
        return Err("uid 必须是至少 5 位数字。".into());
    }
    let uid: i64 = uid_s.parse().map_err(|_| "uid 无效。")?;
    // 从设置页直接点更新时，把当前提示词一并保存（与 Python 版一致）；详情页入口不传 prompt，用已保存的
    let body_prompt = body["prompt"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut ai_revision: Option<String> = None;
    if let Some(p) = &body_prompt {
        let mut sb = json!({"profile_prompt": p});
        if let Some(br) = body["base_revision"].as_str() {
            if !br.is_empty() {
                sb["base_revision"] = json!(br);
            }
        }
        let saved = save_settings(a, &sb)?;
        ai_revision = saved["revision"].as_str().map(str::to_string);
    }
    let ai = super::ai::settings(a)?;
    if ai["key_blocked"] == true {
        let why = if ai["key_blocked_reason"] == "insecure_http" {
            "AI 服务地址是不安全的明文 HTTP，已禁止发送 API Key；请改用 HTTPS 或本机地址（localhost / 127.0.0.1 / [::1]）。"
        } else {
            "AI 服务地址已变更，原 API Key 已停用；请到 设置 → AI 与人物 重新填写 API Key 或勾选重新绑定后再试。"
        };
        return Err(why.into());
    }
    if ai["enabled"] != true {
        return Err(
            "未配置 AI 服务：请先在 设置 → AI 与人物 中填写 API Key、服务地址和模型并保存。".into(),
        );
    }
    let dir = profile_dir(a);
    let path = dir.join(format!("{uid_s}.md"));
    let old_md = if path.is_file() {
        fs::read_to_string(&path).unwrap_or_default()
    } else {
        String::new()
    };
    let old_profile = if old_md.trim().is_empty() {
        None
    } else {
        Some(text::profile(&old_md, &uid_s))
    };
    let prompt = if let Some(p) = body_prompt {
        p
    } else {
        let saved_prompt = crate::directory::Config::read(&a.root.join("config.json"))
            .ok()
            .and_then(|c| {
                c.data["ai"]["profile_prompt"]
                    .as_str()
                    .map(|s| s.trim().to_string())
            })
            .unwrap_or_default();
        if saved_prompt.is_empty() {
            DEFAULT_PROMPT.to_string()
        } else {
            saved_prompt
        }
    };
    if prompt.chars().count() > 12000 {
        return Err("人物档案提示词过长（最多 12000 字符）。".into());
    }
    let counts = sender_rows(h, groups, Some(uid));
    let recent: Vec<(i64, String, String, i64, i64, i64)> = {
        let mut rows_out = vec![];
        let (sql, params): (String, Vec<i64>) = if groups.is_empty() {
            (
                "SELECT gid,sender_name,text,media_type,msg_type,created_at FROM messages WHERE sender_id=? ORDER BY created_at DESC,id DESC LIMIT 320".into(),
                vec![uid],
            )
        } else {
            let marks = crate::history::marks(groups.len());
            let mut p = vec![uid];
            p.extend_from_slice(groups);
            (
                format!("SELECT gid,sender_name,text,media_type,msg_type,created_at FROM messages WHERE sender_id=? AND gid IN ({marks}) ORDER BY created_at DESC,id DESC LIMIT 320"),
                p,
            )
        };
        if let Ok(mut stmt) = h.0.prepare(&sql) {
            if let Ok(rows) = stmt.query_map(params_from_iter(params.iter()), |r| {
                Ok((
                    r.get::<_, i64>(0)?,
                    r.get::<_, Option<String>>(1)?.unwrap_or_default(),
                    r.get::<_, Option<String>>(2)?.unwrap_or_default(),
                    r.get::<_, Option<i64>>(3)?.unwrap_or(0),
                    r.get::<_, Option<i64>>(4)?.unwrap_or(0),
                    r.get::<_, Option<i64>>(5)?.unwrap_or(0),
                ))
            }) {
                rows_out = rows.flatten().collect();
            }
        }
        rows_out
    };
    let mut total: i64 = counts.iter().map(|(_, _, _, cnt, _)| *cnt).sum();
    if total <= 0 {
        total = recent.len() as i64;
    }
    let mut name = recent
        .iter()
        .find(|(_, n, _, _, _, _)| !n.trim().is_empty())
        .map(|(_, n, _, _, _, _)| n.trim().to_string())
        .unwrap_or_default();
    if name.is_empty() {
        if let Some((_, _, n, _, _)) = counts
            .iter()
            .filter(|(_, _, n, _, _)| !n.trim().is_empty())
            .max_by_key(|(_, _, _, _, ts)| *ts)
        {
            name = n.trim().to_string();
        }
    }
    if name.is_empty() {
        name = old_profile
            .as_ref()
            .and_then(|p| p["name"].as_str().map(str::to_string))
            .unwrap_or_else(|| uid_s.clone());
    }
    if old_profile.is_none() && total <= 0 && recent.is_empty() {
        return Err(format!("在监控群的归档里没有找到这个成员（UID {uid_s}）的发言记录。").into());
    }
    let gnames = group_names(h);
    let mut sorted_counts = counts.clone();
    sorted_counts.sort_by_key(|(_, _, _, cnt, _)| -cnt);
    let group_stats: Vec<String> = sorted_counts
        .iter()
        .map(|(gid, _, _, cnt, _)| {
            format!(
                "{} {} 条",
                gnames.get(gid).cloned().unwrap_or_else(|| gid.to_string()),
                cnt
            )
        })
        .collect();
    let today = Local::now().format("%Y-%m-%d").to_string();
    let old_block = if old_md.trim().is_empty() {
        "【现有档案】\n（无，请根据素材新建一份人物档案）".to_string()
    } else {
        format!(
            "【现有档案】（底稿；素材没覆盖的旧事实尽量保留，矛盾处更新）\n{}",
            clip(old_md.trim(), 10000)
        )
    };
    let mut lines: Vec<String> = vec![];
    let mut used = 0usize;
    let budget = 16000usize;
    for (gid, _, raw_text, media_type, msg_type, ts) in recent.iter() {
        let own = own_text(raw_text, *media_type, *msg_type);
        if own.is_empty() {
            continue;
        }
        let gname = gnames.get(gid).cloned().unwrap_or_else(|| gid.to_string());
        let line = format!("[{}] [{}] {}", fmt_ms(*ts), gname, clip(&own, 600));
        let len = line.chars().count() + 1;
        if used + len > budget && !lines.is_empty() {
            break;
        }
        lines.push(line);
        used += len;
    }
    lines.reverse();
    let messages_block = format!(
        "【聊天记录素材】（按时间从旧到新；仅本人真实发言，引用段已剔除）\n{}",
        if lines.is_empty() {
            "（最近没有本人发言）".to_string()
        } else {
            lines.join("\n")
        }
    );
    let material = format!(
        "【成员信息】\n昵称：{}\nUID：{}\n累计消息：{}\n群分布：{}\n更新日期：{}\n\n{}\n\n{}",
        name,
        uid_s,
        total,
        if group_stats.is_empty() {
            "（无统计）".to_string()
        } else {
            group_stats.join("；")
        },
        today,
        old_block,
        messages_block
    );
    let content = call_ai(&ai, &prompt, &material)?;
    let created = regex::Regex::new(r"创建于\s*([0-9-]+)")
        .ok()
        .and_then(|re| re.captures(&old_md))
        .map(|c| c[1].to_string())
        .unwrap_or_else(|| today.clone());
    let md = normalize_markdown(&content, &uid_s, &name, total, &created, &today)?;
    fs::create_dir_all(&dir)?;
    let mut backup_name = String::new();
    if path.is_file() {
        let bdir = dir.join(BACKUP_DIR);
        fs::create_dir_all(&bdir)?;
        let stamp = Local::now().format("%Y%m%d-%H%M%S").to_string();
        let bp = bdir.join(format!("{uid_s}-{stamp}.md"));
        fs::copy(&path, &bp)?;
        backup_name = bp
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default();
    }
    let crlf = md.replace("\r\n", "\n").replace('\n', "\r\n");
    let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
    tmp.write_all(crlf.as_bytes())?;
    tmp.as_file().sync_all()?;
    tmp.persist(&path).map_err(|_| "写入人物档案失败。")?;
    update_index(&dir, &uid_s, &name, &today, total, &created);
    let new_text = fs::read_to_string(&path)?;
    let prof = text::profile(&new_text, &uid_s);
    let mut out = json!({
        "ok": true,
        "uid": uid_s,
        "name": name,
        "message": format!("已更新 {name} 的人物档案{}", if backup_name.is_empty() { "" } else { "（旧版已备份）" }),
        "backup": backup_name,
        "profile": prof
    });
    if let Some(rev) = ai_revision {
        out["ai_revision"] = json!(rev);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn normalize_profile_markdown() {
        let raw = "```markdown\n# 老名字（uid=12345）\n\n> 旧的元信息\n\n**简介**：测试成员。\n\n## 档案卡\n- 坐标：北京\n\n## 经典台词\n- 「真话」\n```";
        let out = normalize_markdown(raw, "12345", "甲", 1234, "2020-01-01", "2026-12-20").unwrap();
        assert!(out.starts_with("# 甲（uid=12345）\n\n> 创建于 2020-01-01 ｜ 最后更新：2026-12-20 ｜ 累计消息：1,234 ｜ 持续更新中\n\n"));
        assert!(out.contains("## 档案卡"));
        assert!(!out.contains("```"));
        assert!(
            normalize_markdown("随便说点什么，没有分节", "12345", "甲", 1, "", "2026-12-20")
                .is_err()
        );
    }

    #[test]
    fn mask_hides_secret() {
        assert_eq!(mask("sk-1234567890abcd"), "sk-…abcd");
        assert_eq!(mask(""), "");
        assert_eq!(mask("short"), "已配置（•••••）");
    }

    fn test_account() -> (tempfile::TempDir, account::Account) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        fs::write(
            root.join("config.json"),
            r#"{"watched_gids":[],"ai":{"base_url":"https://api.deepseek.com/v1","model":"m1","api_key":"","max_tokens":2000}}"#,
        )
        .unwrap();
        let (events, _) = tokio::sync::broadcast::channel(4);
        let a = account::Account {
            root: root.clone(),
            db: root.join("messages.db"),
            uid: 1,
            name: "t".into(),
            cookie: String::new(),
            cred: String::new(),
            picked: json!([]),
            joined: json!([]),
            status: Mutex::new(json!({})),
            live_enabled: false,
            download: false,
            catchup: String::new(),
            interval: 0,
            stale: 0,
            flights: Default::default(),
            images: Default::default(),
            video_memo: Default::default(),
            syncing: std::sync::atomic::AtomicBool::new(false),
            wake: std::sync::atomic::AtomicBool::new(false),
            events,
        };
        (tmp, a)
    }

    #[test]
    fn key_is_bound_to_origin_and_never_leaks_to_new_service() {
        let (_tmp, a) = test_account();
        let base_a = "http://127.0.0.1:9401/v1";
        let r = save_settings(
            &a,
            &json!({"api_key":"sk-unit-A-1111","base_url":base_a,"model":"m1"}),
        )
        .unwrap();
        assert_eq!(r["configured"], true);
        assert_eq!(r["api_key_hint"], "sk-…1111");
        assert_eq!(r["key_blocked"], false);
        assert_eq!(r["api_key_origin"], "http://127.0.0.1:9401");
        let _ = save_settings(&a, &json!({"model":"m2"})).unwrap();
        let _ = save_settings(&a, &json!({"base_url":"http://127.0.0.1:9401/v2"})).unwrap();
        let ai = super::super::ai::settings(&a).unwrap();
        assert_eq!(ai["key"], "sk-unit-A-1111");
        assert_eq!(ai["base"], "http://127.0.0.1:9401/v2");
        let r = save_settings(&a, &json!({"base_url":"http://127.0.0.1:9402/v1"})).unwrap();
        assert_eq!(r["configured"], false);
        assert_eq!(r["key_blocked"], true);
        assert_eq!(r["api_key_configured"], false);
        let raw = fs::read_to_string(a.root.join("config.json")).unwrap();
        assert!(!raw.contains("sk-unit-A-1111"));
        let ai = super::super::ai::settings(&a).unwrap();
        assert_eq!(ai["key"], "");
        assert_eq!(ai["key_blocked"], true);
        let r = save_settings(&a, &json!({"api_key":"sk-unit-B-2222"})).unwrap();
        assert_eq!(r["configured"], true);
        assert_eq!(r["api_key_hint"], "sk-…2222");
    }

    #[test]
    fn explicit_rebind_and_plain_http_and_env_source() {
        let (_tmp, a) = test_account();
        let base_a = "http://127.0.0.1:9411/v1";
        let base_b = "http://127.0.0.1:9412/v1";
        save_settings(&a, &json!({"api_key":"sk-rebind-3333","base_url":base_a})).unwrap();
        let r = save_settings(&a, &json!({"base_url":base_b,"rebind_key":true})).unwrap();
        assert_eq!(r["configured"], true);
        assert_eq!(r["api_key_origin"], "http://127.0.0.1:9412");
        assert_eq!(r["key_blocked"], false);
        let e = save_settings(&a, &json!({"base_url":"http://example.com/v1"})).unwrap_err();
        assert!(e.to_string().contains("明文 HTTP"));
        let env_name = "WCD_TEST_AI_KEY_ISOLATION";
        std::env::set_var(env_name, "sk-env-old-4444");
        fs::write(
            a.root.join("config.json"),
            format!(r#"{{"watched_gids":[],"ai":{{"base_url":"{base_a}","model":"m1","api_key":"","api_key_env":"{env_name}","max_tokens":2000}}}}"#),
        )
        .unwrap();
        let ai = super::super::ai::settings(&a).unwrap();
        assert_eq!(ai["key"], "sk-env-old-4444");
        assert_eq!(ai["key_source"], "env");
        let _ = save_settings(&a, &json!({"base_url":base_b})).unwrap();
        let ai = super::super::ai::settings(&a).unwrap();
        assert_eq!(ai["key"], "");
        assert_eq!(ai["key_blocked"], true);
        let _ = save_settings(&a, &json!({"api_key":"sk-new-5555"})).unwrap();
        let ai = super::super::ai::settings(&a).unwrap();
        assert_eq!(ai["key"], "sk-new-5555");
        assert_eq!(ai["key_source"], "config");
        std::env::remove_var(env_name);
    }
}
