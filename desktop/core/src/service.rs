//! Shared local API. The fixture mode has no credentials or remote access.
mod account;
mod ai;
mod collection;
mod live;
mod dedup;
mod usage;
mod history_sync;
mod file_media;
use file_media as media;
mod official;
mod profile_ai;
mod remote;
mod write;
use crate::{
    history::{History, Record},
    read, text,
};
use rusqlite::{params, types::Value as Cell, Connection};
use serde_json::{json, Value};
use std::sync::Arc;
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;
pub type Params = HashMap<String, String>;
static DATA: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("demo.json")).unwrap());
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
pub struct ChatService {
    account: Option<Arc<account::Account>>,
    db: PathBuf,
    read: PathBuf,
    groups: Vec<i64>,
    started: i64,
}
fn integer(v: &Value) -> Option<i64> {
    v.as_i64().or_else(|| v.as_str()?.parse().ok())
}
fn raw_record(record: Record) -> Value {
    let v = Value::Object(
        record
            .into_iter()
            .map(|(k, v)| {
                (
                    k,
                    match v {
                        Cell::Integer(n) => json!(n),
                        Cell::Text(s) => json!(s),
                        _ => Value::Null,
                    },
                )
            })
            .collect(),
    );
    v
}
fn s_field(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap_or("").to_owned()
}
fn display(record: Record) -> Value {
    let v = raw_record(record);
    crate::message::display(&v, "", 0, "", None).unwrap_or_default()
}
fn items(rows: Vec<Record>) -> Value {
    Value::Array(rows.into_iter().map(display).collect())
}

static VIEW_STATE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

impl ChatService {
    fn view_state_path(&self) -> PathBuf {
        match &self.account {
            Some(a) => a.root.join("view_state.json"),
            None => self.db.parent().unwrap_or(Path::new(".")).join("view_state.json"),
        }
    }
    fn view_state(&self) -> Value {
        fs::read(self.view_state_path())
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .filter(|v| v.is_object())
            .unwrap_or_else(|| json!({}))
    }
    fn save_view_state(&self, body: &Value) -> Result<Value> {
        let map = body
            .get("posmap")
            .and_then(Value::as_object)
            .ok_or("invalid view state")?;
        if map.len() > 200 {
            return Err("too many entries".into());
        }
        let last: String = body
            .get("last")
            .and_then(Value::as_str)
            .unwrap_or("")
            .chars()
            .take(32)
            .collect();
        let last_ts = integer(&body["last_ts"]).unwrap_or(0);
        let doc = json!({"v":1,"posmap":map,"last":last,"last_ts":last_ts});
        let data = serde_json::to_vec(&doc)?;
        if data.len() > 256 * 1024 {
            return Err("view state too large".into());
        }
        let path = self.view_state_path();
        if let Some(dir) = path.parent() {
            fs::create_dir_all(dir)?;
        }
        let _guard = VIEW_STATE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let tmp = path.with_extension(format!("json.tmp{}", std::process::id()));
        fs::write(&tmp, &data)?;
        if let Err(e) = fs::rename(&tmp, &path) {
            let _ = fs::remove_file(&tmp);
            return Err(e.into());
        }
        Ok(json!({"ok": true}))
    }
    pub fn create(root: &Path) -> Result<Self> {
        fs::create_dir_all(root)?;
        let db = root.join("messages.db");
        let started = now();
        let groups = DATA["groups"]
            .as_array()
            .unwrap()
            .iter()
            .map(|g| g["gid"].as_i64().unwrap())
            .collect::<Vec<_>>();
        let mut c = Connection::open(&db)?;
        let tx = c.transaction()?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='messages')",
            [],
            |r| r.get::<_, bool>(0),
        )? {
            tx.execute_batch(include_str!("demo.sql"))?;
            for g in DATA["groups"].as_array().unwrap() {
                tx.execute(
                    "INSERT INTO groups(gid,name,owner_id,member_count) VALUES(?,?,?,4)",
                    params![
                        integer(&g["gid"]),
                        g["name"].as_str(),
                        integer(&g["owner_id"])
                    ],
                )?;
            }
            for (i, row) in DATA["script"].as_array().unwrap().iter().enumerate() {
                let sender = integer(&row[1]).unwrap();
                let ts = started / 60000 * 60000 - 172800000 + integer(&row[3]).unwrap() * 60000;
                tx.execute("INSERT INTO messages(mid,gid,msg_type_name,sender_id,sender_name,text,created_at,saved_at) VALUES(?,?,'聊天消息',?,?,?,?,?)",
                    params![(9000000000000000u64+i as u64).to_string(),integer(&row[0]),sender,DATA["people"][sender.to_string()].as_str(),row[2].as_str(),ts,ts])?;
            }
        }
        // Older preview databases have no history_only column. Preserve their demo rows
        // and add the same default used by fresh previews and real account databases.
        let has_history_only = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='history_only')",
            [],
            |row| row.get::<_, bool>(0),
        )?;
        if !has_history_only {
            tx.execute("ALTER TABLE messages ADD COLUMN history_only INTEGER NOT NULL DEFAULT 0", [])?;
        }
        tx.commit()?;
        let read = root.join("read.db");
        read::init(&read)?;
        Ok(Self {
            account: None,
            db,
            read,
            groups,
            started,
        })
    }
    fn bootstrap(&self, h: &History) -> Result<Value> {
        let mut water = read::get_all(&self.read)?;
        let mut groups = self
            .account
            .as_ref()
            .map(|a| crate::directory::joined(&a.picked))
            .unwrap_or_else(|| DATA["groups"].clone());
        let (mut owners, mut admins, mut guests) = (json!({}), json!({}), json!({}));
        for g in groups.as_array_mut().unwrap() {
            let gid = integer(&g["gid"]).unwrap();
            let last = h.latest(gid)?;
            if water.get(&gid).copied().unwrap_or_default() == 0 && last > 0 {
                water.insert(gid, read::mark_read(&self.read, gid, last, now())?);
            }
            let ts = water.get(&gid).copied().unwrap_or_default();
            let (total, unread) = h.0.query_row(
                "SELECT COUNT(*),COUNT(*) FILTER(WHERE created_at>? AND COALESCE(history_only,0)=0) FROM messages WHERE gid=?",
                [ts, gid],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?)),
            )?;
            let preview = h
                .fetch(&[gid], &h.page(&[gid], None, false, 1)?)?
                .pop()
                .map(display)
                .unwrap_or_default();
            g["preview"] = json!(preview["own_text"]
                .as_str()
                .unwrap_or("")
                .replace('\n', " ")
                .chars()
                .take(80)
                .collect::<String>());
            g["avatar"] = json!("");
            g["admins"] = json!([]);
            g["last_ts"] = json!(last);
            g["total"] = json!(total);
            g["unread"] = json!(unread);
            if let Some(a) = &self.account {
                let row = a
                    .picked
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|v| integer(&v["id"]) == Some(gid))
                    .ok_or("group missing")?;
                let roles = crate::directory::members(row, false);
                let k = gid.to_string();
                g["owner_id"] = roles["owner"].clone();
                g["admins"] = roles["admins"].clone();
                owners[&k] = roles["owner"].clone();
                admins[&k] = roles["admins"].clone();
                guests[&k] = roles["guests"].clone();
                if let Some(u) = row["avatar"].as_str().filter(|u| u.starts_with("https://")) {
                    g["avatar"] = json!(u)
                }
            } else {
                g["member_count"] = json!(4);
            }
        }
        Ok(
            json!({"groups":groups,"read":water,"demo":self.account.is_none(),"owners":owners,"admins":admins,"guests":guests,"live":self.live(),
            "ai":self.ai_info(),"send":self.send_info(),"server_time":now(),
            "storage_usage":self.account.is_some(),
            "storage_plan":self.account.is_some(),
            "history_page":self.account.is_some(),
            "history":{"enabled":self.account.is_some(),"version":1},
            "file_settings":self.account.as_ref().filter(|_| cfg!(windows)).map(|_| media::file_settings(&h.0)),
            "version":{"version":env!("CARGO_PKG_VERSION")},"update":null,"started_at":self.started,"instance":self.started.to_string(),
            "view_state":self.view_state()}),
        )
    }
    fn live(&self) -> Value {
        self.account
            .as_ref()
            .map(|a| a.status())
            .unwrap_or_default()
    }
    pub fn hello(&self) -> Value {
        json!({"type":"hello","server_time":now(),"status":self.live(),"instance":self.started.to_string()})
    }
    fn send_info(&self) -> Value {
        if let Some(a) = &self.account {
            let stale = a.status()["state"] == "expired";
            return json!({"enabled":!stale,"own_uid":a.uid,"own_name":a.name,"identity_stale":stale,"cred":a.cred});
        }
        json!({"enabled":false,"own_uid":0,"own_name":"","identity_stale":false,"cred":""})
    }
    fn profile(&self, h: &History, uid: &str) -> Result<Value> {
        let mut p = if let Some(a) = &self.account {
            if uid.len() < 5 || !uid.bytes().all(|b| b.is_ascii_digit()) {
                return Err("invalid profile".into());
            }
            let path = a
                .root
                .join("profiles")
                .join(format!("{uid}.md"))
                .canonicalize()?;
            if !path.starts_with(a.root.canonicalize()?) {
                return Err("invalid profile".into());
            }
            text::profile(&fs::read_to_string(path)?, uid)
        } else {
            text::profile(
                DATA["profiles"][uid].as_str().ok_or("profile not found")?,
                uid,
            )
        };
        let mut stmt=h.0.prepare("SELECT m.gid,g.name,COUNT(*) n FROM messages m JOIN groups g ON m.gid=g.gid WHERE sender_id=? AND m.created_at>=? GROUP BY m.gid ORDER BY n DESC")?;
        let mut counts=stmt.query_map(params![uid,now()-2592000000],|r|Ok(json!({"gid":r.get::<_,i64>(0)?,"name":r.get::<_,String>(1)?,"count":r.get::<_,i64>(2)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
        let total = counts
            .iter()
            .filter_map(|c| integer(&c["count"]))
            .sum::<i64>();
        for c in &mut counts {
            c["pct"] = json!((integer(&c["count"]).unwrap() as f64 * 100. / total as f64)
                .round_ties_even() as i64);
        }
        p["avatar"] = json!("");
        p["conc"] = json!({"total":total,"items":counts});
        Ok(p)
    }

    pub fn api(&self, route: &str, p: Params, body: Value) -> Result<Value> {
        if matches!(route, "storage/usage" | "storage/clean" | "storage/clear-cache") {
            // 旧版「按目录清理」已停用：旧客户端只传 confirm 不得直接删除。
            if route == "storage/clear-cache" {
                return Err("旧版清理接口已停用：请重新统计后按新的清理计划确认（storage/clean）。".into());
            }
            if route == "storage/clean" {
                if !self.credentials_valid(&body) || body["confirm"] != true {
                    return Err("请重新打开设置并确认当前账号".into());
                }
                return self.storage_clean(&body);
            }
            return self.storage_usage();
        }
        if route == "storage" || route == "storage/pick" {
            if let Some(a) = &self.account {
                if route == "storage/pick" {
                    return a.storage_pick(&body);
                }
                return a.storage(&self.db, &body);
            }
            if route == "storage/pick" {
                return Ok(json!({
                    "ok": false, "demo": true, "canceled": true, "dir": "", "path": "",
                    "message": "演示模式仅使用示例数据，不能修改归档位置。"
                }));
            }
            return Ok(json!({
                "ok": false, "demo": true, "can_edit": false, "path": "", "active_path": "",
                "pending_restart": false, "migrate_pending": false,
                "default_filename": "messages.db",
                "message": "演示模式仅使用示例数据，不读写聊天记录归档文件。"
            }));
        }
        if route == "ai/settings" {
            if let Some(a) = &self.account {
                return if body.is_null() {
                    profile_ai::public_info(a)
                } else {
                    profile_ai::save_settings(a, &body)
                };
            }
            return Ok(profile_ai::demo_info());
        }
        if route == "videoinfo" {
            if let Some(_) = &self.account {
                let oid = p.get("oid").map(String::as_str).unwrap_or_default();
                return self.video_info(oid);
            }
        }
        if let Some(a) = &self.account {
            if matches!(
                route,
                "profile-card"
                    | "rtvideo"
                    | "linkpreview"
                    | "update/check"
                    | "attitudes"
                    | "emotions"
            ) {
                return remote::remote(a, route, &p).or_else(|e| match route {
                    "attitudes" => Ok(json!({"items":DATA["attitudes"],"fallback":true})),
                    "emotions" => Ok(json!({"items":[]})),
                    _ => Err(e),
                });
            }
        }
        let h = History::open(&self.db)?;
        let arg = |key: &str| p.get(key).map(String::as_str).unwrap_or("");
        let num = |key: &str| arg(key).parse::<i64>().ok();
        let csv = |key: &str| {
            arg(key)
                .split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
        };
        let ids = if !arg("gids").is_empty() {
            csv("gids")
                .into_iter()
                .map(str::parse::<i64>)
                .collect::<std::result::Result<Vec<_>, _>>()?
        } else if let Some(gid) = num("gid") {
            vec![gid]
        } else {
            self.groups.clone()
        };
        if ids.is_empty() || ids.iter().any(|g| !self.groups.contains(g)) {
            return Err("invalid group".into());
        }
        let gid = ids[0];
        let limit = |default, cap| num("limit").unwrap_or(default).clamp(1, cap);
        if route == "raw" {
            let raw_mid = arg("mid").trim().to_owned();
            if raw_mid.is_empty() || raw_mid.len() > 64 {
                return Err("mid required".into());
            }
            let row = h
                .by_mids(Some(gid), vec![raw_mid.clone()])?
                .into_iter()
                .next()
                .ok_or("message not found")?;
            let v = raw_record(row);
            return Ok(json!({
                "gid": gid,
                "mid": if s_field(&v, "mid").is_empty() { raw_mid } else { s_field(&v, "mid") },
                "raw_text": crate::message::raw_text(&v),
                "raw_json": s_field(&v, "raw_json"),
            }));
        }
        let out = match route {
            "bootstrap" => self.bootstrap(&h)?,
            "view_state" => self.save_view_state(&body)?,
            #[cfg(windows)]
            "files/open" if body.get("file_mid").is_some() => {
                self.open_attachment(&h, body["file_mid"].as_str().ok_or("缺少附件消息编号")?)?
            }
            "files/settings" if self.account.is_some() => self.save_file_settings(&body)?,
            "history/page" if self.account.is_some() => {
                // 前端用 POST JSON {gid}；也兼容 GET 查询串 ?gid=
                let g = integer(&body["gid"]).or_else(|| num("gid")).ok_or("invalid gid")?;
                if !self.groups.contains(&g) {
                    return Err("invalid group".into());
                }
                self.account.as_ref().unwrap().history_page(g)?
            }
            "files/open" => self.open_file(body["url"].as_str().ok_or("missing url")?)?,
            "sync" if self.account.is_some() => self.account.as_ref().unwrap().manual(),
            "ws_kick" if self.account.is_some() => {
                let a = self.account.as_ref().unwrap();
                if route == "ws_kick" {
                    a.wake.store(true, std::sync::atomic::Ordering::Release)
                }
                a.synchronize();
                json!({"ok":true,"started":true})
            }
            "send/info" => self.send_info(),
            "status" => {
                json!({"live":self.live(),"server_time":now(),"uptime_s":(now()-self.started)/1000,"watched_gids":self.groups})
            }
            "messages" | "newer" => {
                let newer = route == "newer";
                let (ts, id, max) = if newer {
                    ("after_ts", "after_id", limit(200, 500))
                } else {
                    ("before_ts", "before_id", limit(60, 300))
                };
                let cursor = num(ts).map(|t| (t, num(id).unwrap_or(0)));
                // per=1：多群合并视图按「每群各 limit 条」取（否则热闹的群会把另一群挤没）
                let per = (arg("per") == "1" || arg("per") == "true") && ids.len() > 1;
                // skip_history=1：排除历史补录行（history_only）——前端「首条未读」定位专用；
                // 普通翻页/搜索不带这个参数，照常能读到历史补录的消息。
                let skip_hist = matches!(arg("skip_history"), "1" | "true");
                let page = if per {
                    let mut all = vec![];
                    for g in &ids {
                        all.extend(h.page_visible(std::slice::from_ref(g), cursor, newer, max, skip_hist)?);
                    }
                    all
                } else {
                    h.page_visible(&ids, cursor, newer, max, skip_hist)?
                };
                let mut rows = h.fetch(&ids, &page)?;
                if per {
                    let num = |v: Option<&rusqlite::types::Value>| match v {
                        Some(rusqlite::types::Value::Integer(i)) => *i,
                        _ => 0,
                    };
                    rows.sort_by_key(|r| (num(r.get("created_at")), num(r.get("id"))));
                }
                json!({"items":self.render(&h,rows)?})
            }
            "around" => {
                let mid = arg("mid");
                let page = h.around(
                    &ids,
                    mid,
                    num("before").unwrap_or(30).clamp(0, 500),
                    num("after").unwrap_or(30).clamp(0, 500),
                )?;
                json!({"items":self.render(&h,h.fetch(&ids,&page)?)?,"mid":mid})
            }
            "day" => {
                let date = arg("date");
                let ts =
                    h.0.query_row("SELECT unixepoch(?,'-8 hours')*1000", [date], |r| {
                        r.get::<_, i64>(0)
                    })?;
                let (page, total) = h.day(&ids, ts, limit(500, 2000))?;
                json!({"items":self.render(&h,h.fetch(&ids,&page)?)?,"date":date,"total":total,"day_ts":ts})
            }
            "bymids" => {
                let mut rows = h.by_mids(
                    num("gid"),
                    csv("mids")
                        .into_iter()
                        .take(30)
                        .map(str::to_string)
                        .collect(),
                )?;
                rows.retain(|r| matches!(r.get("gid"),Some(Cell::Integer(g)) if ids.contains(g)));
                json!({"items":self.render(&h,rows)?})
            }
            "unread" => {
                let water = read::get_all(&self.read)?;
                let counts = h.counts(
                    ids.iter()
                        .map(|g| (*g, water.get(g).copied().unwrap_or_default()))
                        .collect(),
                )?;
                json!({"counts":counts,"read":water})
            }
            "read" => {
                let g = integer(&body["gid"])
                    .filter(|g| self.groups.contains(g))
                    .ok_or("invalid gid")?;
                let ts = if body["ts"].is_null() {
                    now()
                } else {
                    integer(&body["ts"])
                        .filter(|v| *v >= 0)
                        .ok_or("invalid ts")?
                };
                json!({"gid":g,"ts":read::mark_read(&self.read,g,ts,now())?})
            }
            "search/facets" => h.facets(&ids)?,
            "search" => {
                if [
                    "q",
                    "sender_id",
                    "from",
                    "to",
                    "kinds",
                    "flags",
                    "hours",
                    "ext",
                    "domain",
                    "platform",
                    "exclude",
                ]
                .iter()
                .all(|k| arg(k).trim().is_empty())
                {
                    return Ok(json!({"items":[],"took_ms":0}));
                }
                let mut request = json!({"q":arg("q"),"sender_id":num("sender_id"),"ts_from":num("from"),"ts_to":num("to"),"limit":limit(50,200),
                    "order":arg("order"),"cursor_ts":num("cursor_ts"),"cursor_id":num("cursor_id"),
                    "filters":{"kinds":csv("kinds"),"flags":csv("flags"),"hours":csv("hours"),"ext":arg("ext"),"domain":arg("domain"),"platform":arg("platform"),"exclude":arg("exclude").split_whitespace().take(5).collect::<Vec<_>>()}});
                if csv("flags").contains(&"at_me") {
                    let a = self
                        .account
                        .as_ref()
                        .filter(|a| !a.name.trim().is_empty())
                        .ok_or("missing account")?;
                    request["filters"]["own_uid"] = json!(a.uid);
                    request["filters"]["at_name"] = json!(a.name.trim());
                }
                let start = now();
                json!({"items":self.render(&h,h.search(&ids,&request)?)?,"took_ms":now()-start})
            }
            "members" | "senders" => {
                json!({"items":h.senders(gid,if route=="senders"{0}else{400},route=="senders")?})
            }
            "group_members" => {
                if let Some(a) = &self.account {
                    if let Ok(data) = crate::upstream::Reader::new().and_then(|r| {
                        r.get(
                            &a.cookie,
                            gid,
                            crate::upstream::Query::Members { all: true },
                        )
                    }) {
                        if data["member_infos"].is_array() {
                            return Ok(crate::directory::members(&data, true));
                        }
                    }
                }
                let mut members = h.senders(gid, 400, false)?;
                let owner =
                    h.0.query_row("SELECT owner_id FROM groups WHERE gid=?", [gid], |r| {
                        r.get::<_, i64>(0)
                    })?;
                for m in &mut members {
                    let is_owner = m["sender_id"] == owner;
                    m["owner"] = json!(is_owner);
                    m["role"] = json!(if is_owner { "owner" } else { "member" });
                    m["admin"] = json!(false);
                    m["guest"] = json!(false);
                    m["avatar"] = json!("");
                }
                members.sort_by_key(|m| {
                    (
                        m["owner"] != true,
                        m["sender_name"].as_str().unwrap_or("").to_lowercase(),
                    )
                });
                json!({"items":members,"owner":owner,"admins":[],"guests":[],"member_count":members.len(),"source":"local"})
            }
            "group_meta" if num("title_day").is_some() => {
                let day = num("title_day").unwrap_or(0);
                if day <= 0 || day > 253_402_214_400_000 {
                    return Err("invalid title day".into());
                }
                json!({"gid": gid, "periods": h.title_periods(gid, day, true)?})
            }
            "group_meta" => {
                let mut nicks = serde_json::Map::new();
                if let Some(a) = &self.account {
                    if let Ok(data) = crate::upstream::Reader::new().and_then(|r| {
                        r.get(&a.cookie, gid, crate::upstream::Query::Nicks)
                    }) {
                        for x in data["nick_infos"].as_array().into_iter().flatten() {
                            let uid = integer(&x["uid"]).unwrap_or(0);
                            let nick = x["nick"].as_str().unwrap_or("").trim();
                            if uid > 0 && !nick.is_empty() {
                                nicks.insert(uid.to_string(), json!(nick));
                            }
                        }
                    }
                }
                json!({"gid": gid, "nicks": nicks, "titles": h.active_titles(gid)?})
            }
            "stats" => h.stats(gid)?,
            "profile" => self.profile(&h, arg("uid"))?,
            "profile-ai/candidates" => match &self.account {
                Some(a) => profile_ai::candidates(a, &h, &self.groups)?,
                None => json!({"ok":true,"items":[],"total":0,"profiles_dir":"内置示例","profiles_dir_exists":true}),
            },
            "profile-ai/update" => match &self.account {
                Some(a) => profile_ai::update(a, &h, &self.groups, &body)?,
                None => json!({"ok":false,"demo":true,"error":"演示模式不调用 AI 服务"}),
            },
            "profiles" => {
                let mut profiles = vec![];
                let uids: Vec<String> = if let Some(a) = &self.account {
                    fs::read_dir(a.root.join("profiles"))
                        .into_iter()
                        .flatten()
                        .flatten()
                        .filter_map(|e| {
                            e.file_name()
                                .to_str()?
                                .strip_suffix(".md")
                                .map(str::to_owned)
                        })
                        .collect()
                } else {
                    DATA["profiles"]
                        .as_object()
                        .unwrap()
                        .keys()
                        .cloned()
                        .collect()
                };
                for uid in uids {
                    let Ok(mut v) = self.profile(&h, &uid) else {
                        continue;
                    };
                    v.as_object_mut().unwrap().remove("sections");
                    profiles.push(v);
                }
                profiles.sort_by(|a, b| {
                    b["last_update"]
                        .as_str()
                        .cmp(&a["last_update"].as_str())
                        .then(b["total"].as_i64().cmp(&a["total"].as_i64()))
                });
                json!({"items":profiles,"total":profiles.len(),"exists":true,"configured":true,"dir":if self.account.is_some(){"profiles"}else{"内置示例"}})
            }
            "quote_resolve" => {
                let mut results = json!({});
                for it in body["items"].as_array().into_iter().flatten().take(100) {
                    let Some(key) = it["qid"].as_str() else {
                        continue;
                    };
                    let g = integer(&it["gid"])
                        .or_else(|| integer(&body["gid"]))
                        .unwrap_or(gid);
                    if !self.groups.contains(&g) {
                        continue;
                    }
                    let full = it["full"]
                        .as_str()
                        .filter(|t| !t.is_empty())
                        .or_else(|| it["text"].as_str())
                        .unwrap_or_default();
                    let target: String = full.chars().take(200).collect();
                    let ts = integer(&it["ts"]).unwrap_or_default();
                    let clipped = it["ell"] == true
                        || full.len() > target.len()
                        || integer(&it["qlen"]).unwrap_or_default() > target.chars().count() as i64;
                    results[key] = if ts == 0 {
                        Value::Null
                    } else {
                        h.resolve(
                            g,
                            &target,
                            ts,
                            it["exclude_mid"].as_str().unwrap_or_default(),
                            clipped,
                        )?
                    };
                }
                json!({"results":results})
            }
            "groups/settings" if self.account.is_some() => {
                self.account.as_ref().unwrap().settings(&body)?
            }
            "history/estimate" => self.history_estimate(&ids)?,
            "history/tasks" => self.history_tasks()?,
            "history/start" => self.history_start(&body)?,
            "history/task" => self.history_action(&body)?,
            "groups/settings" => {
                let groups = DATA["groups"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|v| json!({"gid":v["gid"],"name":v["name"]}))
                    .collect::<Vec<_>>();
                json!({"demo":true,"ok":false,"can_edit":false,"config_exists":false,"config_ok":false,"current":groups,"pending":groups,
                    "pending_restart":false,"joined":groups,"revision":"","restart_required":true,"message":"演示模式仅显示示例群，不连接微博。"})
            }
            "update/check" => {
                json!({"ok":true,"demo":true,"current":env!("CARGO_PKG_VERSION"),"dev":true,"update_available":false,
                "release_url":"https://github.com/jerrywang95/WeiboChatDesk/releases","note":"演示模式不联网，只显示本机版本信息。","cached":true,"checked_at":null})
            }
            "attitudes" => json!({"demo":true,"items":DATA["attitudes"],"fallback":true}),
            "sync" | "emotions" | "official-stickers" | "favorites" | "stickers" => {
                json!({"demo":true,"enabled":false,"configured":false,"items":[],"message":"演示模式仅浏览本地示例消息"})
            }
            _ => return Err("unavailable in demo".into()),
        };
        Ok(out)
    }
}

#[cfg(test)]
mod preview_tests {
    use super::*;

    #[test]
    fn fresh_and_legacy_demo_bootstrap_and_reading() {
        let tmp = tempfile::tempdir().unwrap();
        let service = ChatService::create(tmp.path()).unwrap();
        let boot = service.api("bootstrap", Params::new(), Value::Null).unwrap();
        assert_eq!(boot["demo"], true);
        assert_eq!(boot["groups"].as_array().unwrap().len(), 2);
        let gid = boot["groups"][0]["gid"].as_i64().unwrap();
        let params = Params::from([("gid".into(), gid.to_string()), ("skip_history".into(), "1".into())]);
        let page = service.api("messages", params.clone(), Value::Null).unwrap();
        assert!(!page["items"].as_array().unwrap().is_empty());
        drop(service);
        let db_path = tmp.path().join("messages.db");
        let conn = Connection::open(&db_path).unwrap();
        conn.execute("ALTER TABLE messages DROP COLUMN history_only", []).unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        drop(conn);
        let service = ChatService::create(tmp.path()).unwrap();
        let migrated = service.api("bootstrap", Params::new(), Value::Null).unwrap();
        assert_eq!(migrated["groups"][0]["total"], boot["groups"][0]["total"]);
        let migrated_page = service.api("messages", params, Value::Null).unwrap();
        assert_eq!(migrated_page["items"].as_array().unwrap().len(), page["items"].as_array().unwrap().len());
        let conn = Connection::open(db_path).unwrap();
        let restored: i64 = conn.query_row("SELECT COUNT(*) FROM messages WHERE history_only=0", [], |r| r.get(0)).unwrap();
        assert_eq!(restored, count);
    }
}
