use crate::history::{marks, History, Record};
use rusqlite::{functions::FunctionFlags, params_from_iter, types::Value as Param, Result};
use serde_json::Value;
use std::{collections::BTreeSet, sync::LazyLock};

static RULES: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("search_rules.json")).unwrap());
fn list(v: &Value) -> Vec<&str> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect()
}
fn string(v: &Value) -> &str {
    v.as_str().unwrap_or_default().trim()
}
fn escaped(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
pub(crate) fn is_packet(raw: &str) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(raw) else {
        return false;
    };
    [&v, &v["info"], &v["data"]].iter().any(|m| {
        let flag = &m["is_redenvelope"];
        flag == true
            || flag.as_f64().is_some_and(|n| n.trunc() == 1.)
            || matches!(string(flag).to_lowercase().as_str(), "true" | "yes" | "1")
    })
}
fn mention(text: &str, name: &str) -> bool {
    let target = format!("@{name}");
    text.match_indices(&target).any(|(i, _)| {
        !text[..i]
            .chars()
            .next_back()
            .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
            && !text[i + target.len()..]
                .chars()
                .next()
                .is_some_and(|c| c.is_alphanumeric() || c == '_')
    })
}
fn hint(q: &str, f: &Value, sender: bool) -> &'static str {
    let kinds = list(&f["kinds"]).into_iter().collect::<BTreeSet<_>>();
    let flags = list(&f["flags"]);
    let k = if kinds.len() == 1 {
        *kinds.first().unwrap()
    } else {
        ""
    };
    let platform = string(&f["platform"]).to_lowercase();
    let domain = !string(&f["domain"]).is_empty();
    let host = !RULES["platforms"][&platform].is_null();
    let kind_index = RULES["covers"][k].as_str().unwrap_or(match k {
        "image" | "video" | "voice" | "file" | "link" | "mini" | "emoji" | "redpacket" => {
            "idx_msg_gid_mtype_ctime"
        }
        "weibo" | "recall" | "system" => "idx_msg_gid_stype_ctime",
        "assistant" => "idx_msg_gid_sender_ctime",
        _ => "",
    });
    if !q.is_empty() {
        let mut candidates = vec![];
        if host {
            candidates.push((
                RULES["platform_est"][&platform].as_i64().unwrap_or(5000),
                "idx_msg_link_host",
            ));
        }
        if domain {
            candidates.push((3000, "idx_msg_link_host"));
        }
        if !kind_index.is_empty() {
            candidates.push((RULES["est"][k].as_i64().unwrap_or(50000), kind_index));
        }
        if !string(&f["ext"]).is_empty() {
            candidates.push((
                RULES["est"]["file"].as_i64().unwrap_or(50000),
                "idx_msg_gid_mtype_ctime",
            ));
        }
        if flags.contains(&"attitude") {
            candidates.push((6606, "idx_msg_attitude"));
        }
        return candidates
            .into_iter()
            .min()
            .map(|v| v.1)
            .unwrap_or("idx_msg_search");
    }
    if domain || host {
        return "idx_msg_link_host";
    }
    if !flags.is_empty() && !kind_index.is_empty() {
        return kind_index;
    }
    if flags.contains(&"attitude") && kinds.is_empty() {
        return "idx_msg_attitude";
    }
    if k == "assistant" || (sender && kinds.is_empty()) {
        return "idx_msg_gid_sender_ctime";
    }
    if !kinds.is_empty() && kinds.iter().all(|v| matches!(*v, "system" | "recall")) {
        return "idx_msg_gid_stype_ctime";
    }
    if matches!(k, "video" | "redpacket") {
        return "idx_msg_gid_mtype_ctime";
    }
    ""
}

impl History {
    pub fn search(&self, gids: &[i64], request: &Value) -> Result<Vec<Record>> {
        let f = &request["filters"];
        let q = string(&request["q"]);
        let mut conditions = vec![format!("gid IN ({})", marks(gids.len()))];
        let mut args: Vec<Param> = gids.iter().copied().map(Param::Integer).collect();
        if !q.is_empty() {
            conditions.push(r"text LIKE ? ESCAPE '\'".to_owned());
            args.push(format!("%{}%", escaped(q)).into());
        }
        for (key, cond) in [
            ("sender_id", "sender_id=?"),
            ("ts_from", "created_at>=?"),
            ("ts_to", "created_at<?"),
        ] {
            if let Some(n) = request[key].as_i64().filter(|v| *v != 0) {
                conditions.push(cond.into());
                args.push(n.into());
            }
        }
        let kinds = list(&f["kinds"])
            .into_iter()
            .filter_map(|k| RULES["kinds"][k].as_str())
            .collect::<Vec<_>>();
        if !kinds.is_empty() {
            conditions.push(format!("({})", kinds.join(" OR ")));
        }
        let flags = FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_UTF8;
        for flag in list(&f["flags"]) {
            if flag == "at_me" {
                let name = string(&f["at_name"]);
                if name.is_empty() {
                    continue;
                }
                self.0
                    .create_scalar_function("wcd_mention", 2, flags, |ctx| {
                        Ok(mention(
                            &ctx.get::<Option<String>>(0)?.unwrap_or_default(),
                            &ctx.get::<String>(1)?,
                        ))
                    })?;
                conditions.push("wcd_mention(text,?)".into());
                args.push(name.to_string().into());
                if let Some(uid) = f["own_uid"].as_i64().filter(|n| *n != 0) {
                    conditions.push("sender_id != ?".into());
                    args.push(uid.into());
                }
            } else if let Some(cond) = RULES["flags"][flag].as_str() {
                conditions.push(cond.into());
            }
        }
        let ext = string(&f["ext"]).trim_start_matches('.').to_lowercase();
        if !ext.is_empty() {
            conditions.push(r"media_type=5 AND lower(text) LIKE ? ESCAPE '\'".into());
            args.push(format!("%.{}", escaped(&ext)).into());
        }
        let platform = string(&f["platform"]).to_lowercase();
        let hosts = list(&RULES["platforms"][&platform]);
        if !hosts.is_empty() {
            conditions.push(format!(
                "link_host != '' AND link_host IN ({})",
                marks(hosts.len())
            ));
            args.extend(hosts.into_iter().map(|s| Param::Text(s.to_owned())));
        }
        let domain = string(&f["domain"]).to_lowercase();
        if !domain.is_empty() {
            conditions.push("link_host != '' AND link_host=?".into());
            args.push(
                domain
                    .strip_prefix("www.")
                    .unwrap_or(&domain)
                    .to_string()
                    .into(),
            );
        }
        if !platform.is_empty() || !domain.is_empty() {
            self.0
                .create_scalar_function("wcd_packet", 1, flags, |ctx| {
                    Ok(is_packet(
                        &ctx.get::<Option<String>>(0)?.unwrap_or_default(),
                    ))
                })?;
            conditions
                .push("NOT (media_type=16 OR (media_type=13 AND wcd_packet(raw_json)))".into());
        }
        let hours = list(&f["hours"])
            .into_iter()
            .flat_map(|k| {
                RULES["hours"][k]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_i64)
            })
            .collect::<BTreeSet<_>>();
        if !hours.is_empty() {
            conditions.push(format!(
                "CAST(((created_at/1000+28800)%86400)/3600 AS INTEGER) IN ({})",
                marks(hours.len())
            ));
            args.extend(hours.into_iter().map(Param::Integer));
        }
        for word in list(&f["exclude"]).into_iter().take(5) {
            conditions.push(r"text NOT LIKE ? ESCAPE '\'".into());
            args.push(format!("%{}%", escaped(word)).into());
        }
        if conditions.len() == 1 {
            return Ok(vec![]);
        }
        let asc = string(&request["order"]).eq_ignore_ascii_case("asc");
        let (dir, op) = if asc { ("ASC", ">") } else { ("DESC", "<") };
        if let Some(ts) = request["cursor_ts"].as_i64().filter(|n| *n != 0) {
            args.push(ts.into());
            if let Some(id) = request["cursor_id"].as_i64().filter(|n| *n != 0) {
                conditions.push(format!("(created_at,id){op}(?,?)"));
                args.push(id.into());
            } else {
                conditions.push(format!("created_at{op}?"));
            }
        }
        let index = hint(q, f, request["sender_id"].as_i64().is_some_and(|n| n != 0));
        let index = if !index.is_empty()
            && self.0.query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name=? AND type='index')",
                [index],
                |r| r.get::<_, bool>(0),
            )? {
            format!(" INDEXED BY {index}")
        } else {
            String::new()
        };
        let sql = format!(
            "SELECT id FROM messages{index} WHERE {} ORDER BY created_at {dir},id {dir} LIMIT ?",
            conditions.join(" AND ")
        );
        args.push(request["limit"].as_i64().unwrap_or(50).max(1).into());
        let mut stmt = self.0.prepare(&sql)?;
        let ids = stmt
            .query_map(params_from_iter(args), |row| row.get(0))?
            .collect::<Result<Vec<_>>>()?;
        self.fetch(gids, &ids)
    }
}

#[derive(Default)]
struct Counts {
    positions: std::collections::HashMap<String, usize>,
    entries: Vec<(String, i64)>,
}
impl Counts {
    fn add(&mut self, key: String, n: i64) {
        let i = self.positions.entry(key.clone()).or_insert_with(|| {
            self.entries.push((key, 0));
            self.entries.len() - 1
        });
        self.entries[*i].1 += n;
    }
    fn top(mut self, field: &str) -> Vec<Value> {
        self.entries.sort_by_key(|v| std::cmp::Reverse(v.1));
        self.entries
            .into_iter()
            .take(if field == "key" { usize::MAX } else { 40 })
            .map(|(k, n)| {
                let mut v = serde_json::json!({(field):k,"count":n});
                if field == "key" {
                    v["label"] = RULES["labels"][&k].clone();
                }
                v
            })
            .collect()
    }
}

impl History {
    pub fn facets(&self, gids: &[i64]) -> Result<Value> {
        let mut exts = Counts::default();
        let mut domains = Counts::default();
        let mut platforms = Counts::default();
        let scope = format!("gid IN ({})", marks(gids.len()));
        let mut files = self.0.prepare(&format!(
            "SELECT text FROM messages WHERE {scope} AND media_type=5"
        ))?;
        let mut rows = files.query(params_from_iter(gids))?;
        while let Some(row) = rows.next()? {
            let name = row.get::<_, Option<String>>(0)?.unwrap_or_default();
            if let Some((_, ext)) = name.rsplit_once('.') {
                let ext = ext.trim().to_lowercase();
                if (1..=8).contains(&ext.chars().count()) && ext.chars().all(char::is_alphanumeric)
                {
                    exts.add(ext, 1);
                }
            }
        }
        if self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='link_host')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            for (filter, column, group) in [
                ("NOT IN (13,16)", "COUNT(*)", "GROUP BY link_host"),
                ("=13", "raw_json", ""),
            ] {
                let mut links=self.0.prepare(&format!("SELECT link_host,{column} FROM messages WHERE {scope} AND link_host!='' AND media_type {filter} {group}"))?;
                let mut rows = links.query(params_from_iter(gids))?;
                while let Some(row) = rows.next()? {
                    let host = row.get::<_, String>(0)?.trim().to_lowercase();
                    if host.is_empty() {
                        continue;
                    }
                    let n = if group.is_empty() {
                        if is_packet(&row.get::<_, Option<String>>(1)?.unwrap_or_default()) {
                            continue;
                        }
                        1
                    } else {
                        row.get(1)?
                    };
                    domains.add(host, n);
                }
            }
        }
        for (host, n) in &domains.entries {
            if let Some((key, _)) = RULES["platforms"]
                .as_object()
                .unwrap()
                .iter()
                .find(|(_, hosts)| list(hosts).contains(&host.as_str()))
            {
                platforms.add(key.to_owned(), *n);
            }
        }
        Ok(
            serde_json::json!({"exts":exts.top("ext"),"domains":domains.top("host"),"platforms":platforms.top("key")}),
        )
    }
}
pub fn platform(host: &str) -> Option<&'static str> {
    RULES["platforms"]
        .as_object()?
        .iter()
        .find(|(_, hosts)| list(hosts).contains(&host))
        .map(|(k, _)| k.as_str())
}
