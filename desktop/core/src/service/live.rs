//! Live and history use the same transactional ingestion and group scope.
use super::*;
use crate::{
    archive::{self, Archive},
    attitude,
    comet::Comet,
    socket::Socket,
    upstream::{Failure, Query, Reader},
};
use account::Account;
use std::{sync::atomic::Ordering, thread, time::Duration};

impl Account {
    fn ids(&self) -> impl Iterator<Item = i64> + '_ {
        self.picked
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|g| integer(&g["id"]))
    }
    pub(super) fn ingest(&self, gid: i64, rows: &[Value]) -> Result<Vec<Value>> {
        if !self.ids().any(|g| g == gid) {
            return Err("out of scope".into());
        }
        let db = self.db.clone();
        let archive = Archive::open(&db)?;
        let mut mids = vec![];
        for raw in rows {
            if raw["sub_type"] == 9999 || raw["sub_type"] == "9999" {
                if let Some(mut upd) = attitude::push(raw).filter(|v| v["gid"] == gid) {
                    upd["_wcd_live_attitude"] = json!(true);
                    let mid = upd["mid"].as_str().ok_or("bad mid")?;
                    if attitude::update(&db, gid, mid, &upd.to_string())?["ok"] == true {
                        self.notify(json!({"type":"attitude","gid":gid,"mid":mid,"attitudes":attitude::extract(&Value::Null,&upd)}));
                    }
                }
                continue;
            }
            let Some(msg) = archive::parse(raw, gid)? else {
                continue;
            };
            if integer(&msg["gid"]) != Some(gid) {
                return Err("foreign message".into());
            }
            if archive.save(&msg, now())? {
                let _ = self.enqueue(&msg);
                mids.push(msg["mid"].as_str().ok_or("bad mid")?.to_owned())
            }
        }
        if mids.is_empty() {
            return Ok(vec![]);
        }
        let h = History::open(&db)?;
        let mut items: Vec<_> = h
            .by_mids(Some(gid), mids)?
            .into_iter()
            .map(display)
            .collect();
        items.sort_by_key(|v| (integer(&v["ts"]), integer(&v["id"])));
        self.notify(json!({"type":"messages","gid":gid,"items":items,"server_time":now()}));
        Ok(items)
    }
    fn catchup(&self, reader: &Reader, gid: i64, count: &mut usize) -> Result<bool> {
        let path = &self.db;
        let c = Connection::open(path)?;
        c.busy_timeout(Duration::from_secs(15))?;
        c.execute("INSERT OR IGNORE INTO native_pending(gid) VALUES(?)", [gid])?;
        let (boundary, resume, top, up) = c.query_row(
            "SELECT boundary,cursor,top,up FROM native_progress WHERE gid=?",
            [gid],
            |r| {
                let n = |i: usize| {
                    r.get::<_, Option<String>>(i)
                        .map(|s| s.and_then(|v| v.parse::<u64>().ok()))
                };
                Ok((n(0)?, n(1)?, n(2)?, n(3)?))
            },
        )?;
        let mut state = crate::sync::Catchup::new(boundary, resume, top, up);
        let mut before: Option<u64> = None;
        let mut newest = 0;
        for _ in 0..20 {
            let data = reader
                .get(
                    &self.cookie,
                    gid,
                    Query::History {
                        count: 50,
                        before: before.map(|n| n.to_string()),
                    },
                )
                .map_err(|e| {
                    if e == Failure::Expired {
                        self.state("expired")
                    }
                    "history unavailable"
                })?;
            let rows = data["messages"].as_array().ok_or("missing messages")?;
            let ids = rows
                .iter()
                .filter_map(|v| integer(&v["id"]))
                .filter(|id| *id > 0)
                .map(|n| n as u64)
                .collect::<Vec<_>>();
            let oldest = ids.iter().min().copied().unwrap_or_default();
            if !rows.is_empty() && oldest == 0 {
                return Err("missing history cursor".into());
            }
            newest = newest.max(ids.iter().max().copied().unwrap_or_default());
            *count += self.ingest(gid, rows)?.len();
            let step = state.page(oldest, ids.iter().max().copied(), rows.len(), false);
            if step.joined {
                c.execute("UPDATE native_progress SET boundary=?,cursor=NULL,top=NULL,up=NULL WHERE gid=?",params![newest.max(boundary.unwrap_or_default()).to_string(),gid])?;
                c.execute("DELETE FROM native_pending WHERE gid=?", [gid])?;
                return Ok(true);
            }
            if before == step.next {
                return Err("stalled history".into());
            }
            before = step.next;
            c.execute("UPDATE native_progress SET cursor=coalesce(?,cursor),top=coalesce(?,top),up=CASE WHEN ? THEN NULL ELSE coalesce(?,up) END WHERE gid=?",params![step.cursor.map(|n|n.to_string()),step.top.map(|n|n.to_string()),step.clear_up,step.up.map(|n|n.to_string()),gid])?;
            thread::sleep(Duration::from_millis(450));
        }
        Ok(false)
    }
    fn prefetch_newest(&self, reader: &Reader) -> std::collections::HashMap<i64, usize> {
        let mut counts = std::collections::HashMap::new();
        for gid in self.ids() {
            let data = match reader.get(
                &self.cookie,
                gid,
                Query::History { count: 50, before: None },
            ) {
                Ok(data) => data,
                Err(Failure::Expired) => { self.state("expired"); break; }
                Err(_) => continue,
            };
            let Some(rows) = data["messages"].as_array() else { continue };
            if let Ok(items) = self.ingest(gid, rows) {
                if !items.is_empty() {
                    counts.insert(gid, items.len());
                }
            }
        }
        counts
    }
    fn sync_results(&self) -> Value {
        let reader = Reader::new();
        // 首次打开/断线补齐：先把每个群的「最新一页」都写库并推给页面，再去翻各群的旧历史。
        // sync_results 原先按群顺序整段补（最多 20 页/群），合并视图里第 2 个群的最新消息
        // 要等第 1 个群翻完才出现 → 右栏晚到、双栏时间线整体重排，页面上下乱跳。
        let prefetched = match &reader {
            Ok(r) if self.status()["state"] != "expired" && self.ids().count() > 1 => self.prefetch_newest(r),
            _ => std::collections::HashMap::new(),
        };
        let mut results = vec![];
        for gid in self.ids() {
            let mut count = prefetched.get(&gid).copied().unwrap_or(0);
            let res = match &reader {
                Ok(r) if self.status()["state"] != "expired" => self.catchup(r, gid, &mut count),
                _ => Err("unavailable".into()),
            };
            let status = match res {
                Ok(true) => "ok",
                Ok(false) => "partial",
                Err(_) => "error",
            };
            results.push(json!({"gid":gid,"new":count,"status":status,"partial":status=="partial","error":if status=="error"{Some("无法完成同步，请检查网络与登录状态")}else{None}}));
        }
        let summary = json!({"results":results,"ok":results.iter().all(|r|r["status"]=="ok"),"partial":results.iter().any(|r|r["status"]=="partial"),"failed":results.iter().any(|r|r["status"]=="error")});
        self.notify(json!({"type":"sync_done","ok":summary["ok"],"server_time":now()}));
        self.syncing.store(false, Ordering::Release);
        summary
    }
    pub(super) fn manual(&self) -> Value {
        if self.syncing.swap(true, Ordering::AcqRel) {
            return json!({"ok":false,"partial":true,"failed":false,"results":self.ids().map(|gid|json!({"gid":gid,"new":0,"status":"partial","partial":true,"error":"同步进行中"})).collect::<Vec<_>>()});
        }
        self.sync_results()
    }
    pub(super) fn synchronize(self: &Arc<Self>) {
        if self.syncing.swap(true, Ordering::AcqRel) {
            return;
        }
        let a = self.clone();
        thread::spawn(move || {
            a.sync_results();
        });
    }
    fn startup_needed(&self) -> bool {
        if self.catchup == "off" {
            return false;
        }
        if self.catchup == "always" {
            return true;
        }
        let covered = fs::read(self.root.join("live_coverage.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
            .and_then(|v| integer(&v["ts"]));
        let Ok(h) = History::open(&self.db) else {
            return true;
        };
        let sql = "SELECT EXISTS(SELECT 1 FROM native_pending WHERE gid=?
            UNION ALL SELECT 1 FROM native_progress WHERE gid=?
            AND (boundary='0' OR cursor IS NOT NULL OR up IS NOT NULL))";
        self.ids().any(|gid| {
            let pending =
                h.0.query_row(sql, [gid, gid], |r| r.get::<_, bool>(0))
                    .unwrap_or(true);
            let stamp = covered.unwrap_or_else(|| h.latest(gid).unwrap_or_default());
            pending || stamp > now() || now() - stamp >= self.stale
        })
    }
    fn listen(self: &Arc<Self>, retry: bool) -> Option<()> {
        let mut ws = Socket::connect(&self.cookie).ok()?;
        ws.timeout(85).ok()?;
        let mut comet = Comet::new(self.uid.to_string());
        ws.send(comet.handshake().to_string()).ok()?;
        let reply: Value = serde_json::from_slice(&ws.receive().ok()?).ok()?;
        let mut nonce = [0u8; 15];
        getrandom::fill(&mut nonce).ok()?;
        let sid: String = nonce.iter().map(|n| (b'a' + n % 26) as char).collect();
        let plan = comet.bind(reply.get(0).unwrap_or(&reply), &sid)?;
        let client = reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()
            .ok()?;
        for report in plan["reports"].as_array()? {
            let response = client
                .post("https://api.weibo.com/webim/report.json")
                .header("Cookie", &self.cookie)
                .header("X-Requested-With", "XMLHttpRequest")
                .header("Referer", "https://api.weibo.com/")
                .form(&[("source", "209678993"), ("data", &report.to_string())])
                .send()
                .ok()?
                .error_for_status()
                .ok()?;
            if serde_json::from_slice::<Value>(&response.bytes().ok()?)
                .ok()
                .is_some_and(|v| integer(&v["error_code"]) == Some(21301))
            {
                self.state("expired");
                return None;
            }
        }
        for k in ["subscribe", "connect"] {
            ws.send(plan[k].to_string()).ok()?
        }
        while !self.wake.swap(false, Ordering::AcqRel) && self.status()["state"] != "expired" {
            for ev in comet.receive(&ws.receive().ok()?) {
                match ev["type"].as_str()? {
                    "connected" => {
                        self.state("connected");
                        if retry && self.catchup != "off" {
                            self.synchronize()
                        }
                    }
                    "write" | "retry" => {
                        if ev["type"] == "retry" {
                            thread::sleep(Duration::from_secs(2))
                        }
                        ws.send(ev["body"].to_string()).ok()?
                    }
                    "reconnect" => return None,
                    "push" => {
                        let data = &ev["data"];
                        if let Some(gid) =
                            integer(&data["info"]["gid"]).filter(|g| self.ids().any(|id| id == *g))
                        {
                            {
                                let mut state =
                                    self.status.lock().unwrap_or_else(|e| e.into_inner());
                                state["pushed"] =
                                    json!(integer(&state["pushed"]).unwrap_or_default() + 1);
                                state["last_push_at"] = json!(now());
                            }
                            if self.ingest(gid, std::slice::from_ref(data)).is_err()
                                && self.catchup != "off"
                            {
                                self.synchronize()
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        ws.close();
        Some(())
    }
}
impl ChatService {
    pub fn start_online(&self) {
        let Some(a) = self.account.clone() else {
            return;
        };
        if a.startup_needed() {
            a.synchronize()
        }
        let downloader = a.clone();
        thread::spawn(move || {
            while downloader.download && downloader.status()["state"] != "expired" {
                match downloader.download_one() {
                    Ok(true) => {}
                    Ok(false) => thread::sleep(Duration::from_secs(3)),
                    Err(_) => thread::sleep(Duration::from_secs(12)),
                }
            }
        });
        if !a.live_enabled {
            a.state("disabled");
            return;
        }
        let monitor = a.clone();
        thread::spawn(move || {
            let mut ticks = 0u64;
            loop {
                thread::sleep(Duration::from_secs(5));
                ticks += 5;
                let status = monitor.status();
                if status["state"] == "expired" {
                    break;
                }
                if ticks % 25 == 0 {
                    monitor.notify(json!({"type":"status","status":status}))
                }
                if ticks % 60 == 0 && status["connected"] == true {
                    let _ = media::save(
                        &monitor.root.join("live_coverage.json"),
                        json!({"ts":now()}).to_string().as_bytes(),
                    );
                }
                if monitor.catchup == "always"
                    && ticks % monitor.interval.div_ceil(5).saturating_mul(5) == 0
                {
                    monitor.synchronize()
                }
            }
        });
        thread::spawn(move || {
            let mut wait = 1;
            let mut retry = false;
            while a.status()["state"] != "expired" {
                a.state("connecting");
                let started = now();
                a.listen(retry);
                retry = true;
                if a.status()["state"] == "expired" {
                    break;
                }
                a.state("reconnecting");
                if now() - started > 60000 {
                    wait = 1
                }
                for _ in 0..wait {
                    if a.wake.swap(false, Ordering::AcqRel) {
                        break;
                    }
                    thread::sleep(Duration::from_secs(1))
                }
                wait = (wait * 2).min(60);
            }
        });
    }
}
