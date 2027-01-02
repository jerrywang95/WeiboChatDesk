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

const PULL_INITIAL_PAGES: usize = 2;
const PULL_INITIAL_MAX: usize = 100;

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
    fn count(&self, gid: i64) -> i64 {
        Connection::open(&self.db)
            .ok()
            .and_then(|c| {
                c.query_row("SELECT COUNT(*) FROM messages WHERE gid=?", [gid], |r| {
                    r.get::<_, i64>(0)
                })
                .ok()
            })
            .unwrap_or(0)
    }
    /// 已连续覆盖到的最新边界（native_progress.boundary）是否可用；不可用但库里有
    /// 实时同步来的（非历史补录）消息时，用最新一条修复它。只有历史补录（history_only=1）
    /// 的库不算连续，仍按首启处理。
    fn ensure_boundary(&self, gid: i64) -> Result<bool> {
        use rusqlite::OptionalExtension;
        let c = Connection::open(&self.db)?;
        c.busy_timeout(Duration::from_secs(15))?;
        c.execute("INSERT OR IGNORE INTO native_progress(gid) VALUES(?)", [gid])?;
        let row: Option<String> =
            c.query_row("SELECT boundary FROM native_progress WHERE gid=?", [gid], |r| r.get(0)).optional()?;
        if row.as_deref().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0) > 0 {
            return Ok(true);
        }
        let latest: Option<String> = c
            .query_row(
                "SELECT mid FROM messages WHERE gid=? AND msg_type=321 AND COALESCE(history_only,0)=0 ORDER BY created_at DESC, id DESC LIMIT 1",
                [gid],
                |r| r.get(0),
            )
            .optional()?;
        let Some(latest) = latest.as_deref().and_then(|s| s.parse::<u64>().ok()).filter(|n| *n > 0) else {
            return Ok(false);
        };
        c.execute(
            "UPDATE native_progress SET boundary=?,cursor=NULL,top=NULL,up=NULL WHERE gid=?",
            params![latest.to_string(), gid],
        )?;
        c.execute("DELETE FROM native_pending WHERE gid=?", [gid])?;
        Ok(true)
    }
    fn progress_joined(&self, gid: i64, boundary: u64) -> Result<()> {
        let c = Connection::open(&self.db)?;
        c.execute(
            "UPDATE native_progress SET boundary=?,cursor=NULL,top=NULL,up=NULL WHERE gid=?",
            params![boundary.to_string(), gid],
        )?;
        c.execute("DELETE FROM native_pending WHERE gid=?", [gid])?;
        Ok(())
    }
    /// 空库首启（或库里只有历史补录时）：只取最近 100 条（最多 2 页），把取到的最新 mid
    /// 记为连续边界，之后只做增量。返回（新增条数，取到的最新 mid；没取到=0 不写边界）。
    fn initial_load(&self, reader: &Reader, gid: i64) -> Result<(usize, u64)> {
        let conn = Connection::open(&self.db)?;
        conn.busy_timeout(Duration::from_secs(15))?;
        let mut before: Option<u64> = None;
        let mut added = 0usize;
        let mut newest = 0u64;
        for page in 0..PULL_INITIAL_PAGES {
            let data = reader
                .get(
                    &self.cookie,
                    gid,
                    Query::History { count: 50, before: before.map(|n| n.to_string()) },
                )
                .map_err(|e| {
                    if e == Failure::Expired {
                        self.state("expired")
                    }
                    "history unavailable"
                })?;
            let rows = data["messages"].as_array().ok_or("missing messages")?;
            if rows.is_empty() {
                break;
            }
            let ids: Vec<u64> = rows
                .iter()
                .filter_map(|v| integer(&v["id"]).or_else(|| integer(&v["info"]["id"])))
                .filter(|id| *id > 0)
                .map(|n| n as u64)
                .collect();
            newest = newest.max(ids.iter().max().copied().unwrap_or(0));
            added += self.ingest(gid, rows)?.len();
            if rows.len() < 50 || added >= PULL_INITIAL_MAX {
                break;
            }
            let Some(min_id) = ids.iter().min().copied() else {
                break;
            };
            if before == Some(min_id) {
                break;
            }
            before = Some(min_id);
            if page + 1 < PULL_INITIAL_PAGES {
                thread::sleep(Duration::from_millis(200));
            }
        }
        Ok((added, newest))
    }
    /// 增量补齐：用独立于「本地已知消息」的边界 + 游标 + 缺口记录（native_progress /
    /// native_pending）来判定连续性 —— 不能拿「撞见任何一条已知记录」当已补齐：断线期间
    /// 新消息超过一页时，那样会漏掉中间段还报成功。一轮最多 20 页，翻不完返回 Ok(false)
    /// （partial），游标与边界保留，下次同步接着补。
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
        let mut newest = 0u64;
        for _ in 0..20 {
            let data = reader
                .get(
                    &self.cookie,
                    gid,
                    Query::History { count: 50, before: before.map(|n| n.to_string()) },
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
                .filter_map(|v| integer(&v["id"]).or_else(|| integer(&v["info"]["id"])))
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
                c.execute(
                    "UPDATE native_progress SET boundary=?,cursor=NULL,top=NULL,up=NULL WHERE gid=?",
                    params![newest.max(boundary.unwrap_or_default()).to_string(), gid],
                )?;
                c.execute("DELETE FROM native_pending WHERE gid=?", [gid])?;
                return Ok(true);
            }
            // 单次空页不算到头：连续两次空页确认，期间用同一游标重放，不推进断点。
            if step.again {
                thread::sleep(Duration::from_millis(450));
                continue;
            }
            if before == step.next {
                return Err("stalled history".into());
            }
            before = step.next;
            c.execute(
                "UPDATE native_progress SET cursor=coalesce(?,cursor),top=coalesce(?,top),up=CASE WHEN ? THEN NULL ELSE coalesce(?,up) END WHERE gid=?",
                params![
                    step.cursor.map(|n| n.to_string()),
                    step.top.map(|n| n.to_string()),
                    step.clear_up,
                    step.up.map(|n| n.to_string()),
                    gid
                ],
            )?;
            thread::sleep(Duration::from_millis(450));
        }
        Ok(false)
    }
    /// 多群：先把每个群的最新一页写库（让页面尽快看到各群最新消息），再逐群增量/首启。
    fn prefetch_newest(&self, reader: &Reader) -> std::collections::HashMap<i64, usize> {
        let mut counts = std::collections::HashMap::new();
        for gid in self.ids() {
            let data = match reader.get(
                &self.cookie,
                gid,
                Query::History { count: 50, before: None },
            ) {
                Ok(data) => data,
                Err(Failure::Expired) => {
                    self.state("expired");
                    break;
                }
                Err(_) => continue,
            };
            let Some(rows) = data["messages"].as_array() else {
                continue;
            };
            if let Ok(items) = self.ingest(gid, rows) {
                if !items.is_empty() {
                    counts.insert(gid, items.len());
                }
            }
        }
        counts
    }
    /// 默认同步（启动 / 断线重连 / 手动 ⟳）：
    /// - 空库的群：只取最近 100 条（2 页）建立边界，之后只做增量；
    /// - 已有数据的群：按独立边界/游标补齐断线缺口（20 页一轮，翻不完返回 partial 续补）。
    /// 更早的历史由用户上翻按需取（`history/page`）或「获取全部历史消息」显式同步。
    // 快照供启动中途接入的页面使用；空群即使没有新消息也要结束加载提示。
    fn publish_pending(&self, gids: &[i64]) {
        let mut status = self.status.lock().unwrap_or_else(|p| p.into_inner());
        status["sync_pending"] = json!(gids);
        self.notify(json!({"type":"sync_pending","gids":gids}));
    }
    fn sync_results(&self) -> Value {
        let reader = Reader::new();
        let before_counts: std::collections::HashMap<i64, i64> =
            self.ids().map(|g| (g, self.count(g))).collect();
        let mut pending: Vec<_> = self.ids().filter(|g| before_counts.get(g) == Some(&0)).collect();
        if !pending.is_empty() {
            self.publish_pending(&pending);
        }
        let prefetched = match &reader {
            Ok(r) if self.status()["state"] != "expired" && self.ids().count() > 1 => {
                self.prefetch_newest(r)
            }
            _ => std::collections::HashMap::new(),
        };
        let mut results = vec![];
        for gid in self.ids() {
            let mut count = prefetched.get(&gid).copied().unwrap_or(0);
            let fresh = before_counts.get(&gid).copied().unwrap_or(0) == 0;
            let mut partial = false;
            let res: Result<bool> = (|| -> Result<bool> {
                let Ok(r) = &reader else {
                    return Err("unavailable".into());
                };
                if self.status()["state"] == "expired" {
                    return Err("unavailable".into());
                }
                if fresh || !self.ensure_boundary(gid)? {
                    let (added, newest) = self.initial_load(r, gid)?;
                    count += added;
                    if newest > 0 {
                        self.progress_joined(gid, newest)?;
                    }
                    return Ok(true);
                }
                let done = self.catchup(r, gid, &mut count)?;
                partial = !done;
                Ok(done)
            })();
            let (status, err): (&str, Option<&str>) = match res {
                Ok(true) => ("ok", None),
                Ok(false) => ("partial", Some("达到页数上限（20 页），更早的缺口还没补完，可再次同步继续")),
                Err(_) => ("error", Some("无法完成同步，请检查网络与登录状态")),
            };
            if count > 0 {
                // 与 Python 版同口径：补抓写库后广播 sync 事件，页面据此校准窗口
                self.notify(json!({"type":"sync","gid":gid,"new":count,"status":status,"auto":true}));
            }
            if fresh {
                pending.retain(|g| *g != gid);
                self.publish_pending(&pending);
            }
            results.push(json!({"gid":gid,"new":count,"status":status,"partial":partial,"error":err}));
        }
        let summary = json!({
            "results": results,
            "ok": results.iter().all(|r| r["status"] == "ok"),
            "partial": results.iter().any(|r| r["status"] == "partial"),
            "failed": results.iter().any(|r| r["status"] == "error")
        });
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
    /// 按需上翻一页：以本地最旧一条为游标，向服务器要一页更早的消息入库。
    pub(super) fn history_page(&self, gid: i64) -> Result<Value> {
        if !self.ids().any(|g| g == gid) {
            return Err("out of scope".into());
        }
        let oldest: Option<String> = {
            let h = History::open(&self.db)?;
            h.0.query_row(
                "SELECT mid FROM messages WHERE gid=? AND msg_type=321 ORDER BY created_at ASC, id ASC LIMIT 1",
                [gid],
                |r| r.get::<_, Option<String>>(0),
            )
            .ok()
            .flatten()
        };
        let before = oldest.and_then(|m| m.parse::<u64>().ok());
        let reader = Reader::new().map_err(|_| "history unavailable")?;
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
        let at_end = rows.is_empty();
        let added = if at_end { 0 } else { self.ingest(gid, rows)?.len() };
        Ok(json!({"ok": true, "gid": gid, "added": added, "fetched": rows.len(), "at_end": at_end}))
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
        // 启动即做一次「最新消息」同步：空库只取最近 100 条/群，已有数据只补增量。
        a.synchronize();
        a.images.start(&a.root);
        a.history_worker();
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


#[cfg(test)]
mod tests {
    use super::*;
    use crate::upstream::{clear_test_hook, set_test_hook};
    use std::cell::RefCell;
    use std::rc::Rc;

    fn session(home: &Path, uid: i64, groups: &[(&str, &str)]) -> (ChatService, tokio::sync::broadcast::Receiver<String>) {
        let picked: Vec<Value> = groups.iter().map(|(id, name)| json!({"id": id, "name": name})).collect();
        let (tx, rx) = tokio::sync::broadcast::channel(256);
        let d = ChatService::enter(
            home,
            json!({"action":"enter","uid":uid.to_string(),"name":"甲","cookie":"ticket-x","picked":picked,"joined":picked}),
            tx,
        )
        .unwrap();
        (d, rx)
    }
    type Calls = Rc<RefCell<Vec<(i64, Option<u64>)>>>;
    /// 假上游：每群一组递增 mid，按 max_mid 取更旧一页（50 条），与真实平台分页口径一致。
    fn mock(msgs: Vec<(i64, Vec<u64>)>) -> Calls {
        let calls: Calls = Rc::new(RefCell::new(vec![]));
        let c = calls.clone();
        let map: std::collections::HashMap<i64, Vec<u64>> = msgs.into_iter().collect();
        set_test_hook(Box::new(move |gid, q| {
            let Query::History { count, before } = q else {
                return Err(Failure::Rejected);
            };
            let b = before.as_deref().and_then(|s| s.parse::<u64>().ok());
            c.borrow_mut().push((gid, b));
            let all = map.get(&gid).cloned().unwrap_or_default();
            let pool: Vec<u64> = all.into_iter().filter(|id| b.is_none_or(|b| *id < b)).collect();
            let take = (*count as usize).min(pool.len());
            let page = &pool[pool.len() - take..];
            let rows: Vec<Value> = page
                .iter()
                .map(|i| json!({"sub_type":321,"info":{"gid":gid,"id":i.to_string(),"from_user":{"id":9,"screen_name":"乙"},"time":1_700_000_000i64 + *i as i64,"content":format!("m{i}")}}))
                .collect();
            Ok(json!({"result": true, "messages": rows}))
        }));
        calls
    }
    fn count(d: &ChatService, gid: i64) -> i64 {
        Connection::open(&d.db)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM messages WHERE gid=?", [gid], |r| r.get(0))
            .unwrap()
    }
    fn span(d: &ChatService, gid: i64) -> (String, String) {
        Connection::open(&d.db)
            .unwrap()
            .query_row(
                "SELECT MIN(CAST(mid AS INTEGER)), MAX(CAST(mid AS INTEGER)) FROM messages WHERE gid=?",
                [gid],
                |r| Ok((r.get::<_, Option<i64>>(0)?.unwrap_or(0).to_string(), r.get::<_, Option<i64>>(1)?.unwrap_or(0).to_string())),
            )
            .unwrap()
    }

    #[test]
    fn initial_sync_only_takes_latest_100_and_emits_sync_event() {
        let tmp = tempfile::tempdir().unwrap();
        let (d, mut rx) = session(tmp.path(), 70, &[("101", "一群")]);
        let calls = mock(vec![(101, (1000..=1205).collect())]);
        let v = d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(v["results"][0]["new"], 100);
        assert_eq!(v["results"][0]["status"], "ok");
        assert_eq!(count(&d, 101), 100, "空库默认只取最近 100 条/群，不再自动回填 20 页");
        assert_eq!(span(&d, 101), ("1106".into(), "1205".into()));
        assert_eq!(calls.borrow().len(), 2, "只翻 2 页（50+50）");
        let mut syncs = vec![];
        while let Ok(raw) = rx.try_recv() {
            let ev: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            if ev["type"] == "sync" {
                syncs.push(ev);
            }
        }
        assert_eq!(syncs.len(), 1, "写库后广播 sync 事件（与 Python 同口径）");
        assert_eq!(syncs[0]["gid"], 101);
        assert_eq!(syncs[0]["new"], 100);
        assert_eq!(syncs[0]["auto"], true);
        clear_test_hook();
    }



    #[test]
    fn qa064_merge_cursor_per_group_cursors_collect_all() {
        // QA-064 合并时间线：首屏按群配额、上翻按群各自游标（前端逐群请求 gid=），合计不重不漏。
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 75, &[("101", "A"), ("102", "B")]);
        mock(vec![(101, (1001..=1100).collect()), (102, vec![500])]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        let q = |kv: &[(&str, String)]| -> std::collections::HashMap<String, String> {
            kv.iter().map(|(k, v)| (k.to_string(), v.clone())).collect::<std::collections::HashMap<_, _>>()
        };
        let a1 = d.api("messages", q(&[("gid", "101".into()), ("limit", "80".into())]), Value::Null).unwrap();
        let b1 = d.api("messages", q(&[("gid", "102".into()), ("limit", "80".into())]), Value::Null).unwrap();
        let a_items = a1["items"].as_array().unwrap();
        assert_eq!(a_items.len(), 80, "A 首屏 80");
        assert_eq!(b1["items"].as_array().unwrap().len(), 1, "B 首屏 1（不挤占 A 的配额）");
        let fa = &a_items[0];
        // A 的第二页：用 A **自己的**最早一条做游标（不是全局最早那条 B 的 500）
        let a2 = d.api(
            "messages",
            q(&[
                ("gid", "101".into()),
                ("limit", "60".into()),
                ("before_ts", fa["ts"].to_string()),
                ("before_id", fa["id"].to_string()),
            ]),
            Value::Null,
        )
        .unwrap();
        let n = a_items.len() + a2["items"].as_array().unwrap().len() + 1;
        assert_eq!(n, 101, "80 + 20 + 1 = 101 条全部取回，A 的 1001..1020 不被跳过");
        assert_eq!(a2["items"].as_array().unwrap()[0]["text"], "m1001");
        clear_test_hook();
    }

    #[test]
    fn qa064_disconnect_gap_over_pages_is_filled_not_reported_done_early() {
        // QA-064：离线新增超过一页（甚至超过单轮 20 页预算）时，不能「撞见已知就停」还报 ok。
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 77, &[("101", "A")]);
        mock(vec![(101, (1001..=1100).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(count(&d, 101), 100);
        mock(vec![(101, (1001..=1400).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(count(&d, 101), 400, "300 条缺口一次补齐（7 页）");
        let v = d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(v["results"][0]["new"], 0);
        assert_eq!(count(&d, 101), 400);
        clear_test_hook();
    }

    #[test]
    fn large_gap_over_budget_is_partial_and_resumes_on_next_sync() {
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 78, &[("101", "A")]);
        mock(vec![(101, (1001..=1100).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        // 离线新增 1150 条（23 页）：一轮 20 页翻不完 → partial，下次同步接着补
        mock(vec![(101, (1001..=2250).collect())]);
        let v1 = d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(v1["results"][0]["status"], "partial", "{}", v1);
        assert_eq!(v1["partial"], true);
        assert_eq!(v1["results"][0]["partial"], true);
        assert_eq!(v1["results"][0]["new"], 1000, "一轮最多 20 页 × 50");
        assert_eq!(count(&d, 101), 1100);
        let v2 = d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(v2["results"][0]["status"], "ok", "{}", v2);
        assert_eq!(count(&d, 101), 1250, "续补剩余 150 条，逐 ID 对齐无缺口");
        let conn = Connection::open(&d.db).unwrap();
        let has_gap: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM (SELECT CAST(mid AS INTEGER) AS n FROM messages WHERE gid=101) WHERE n BETWEEN 1001 AND 2250",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(has_gap, 1250, "1001..2250 全部在库（无中间洞）");
        let v3 = d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(v3["results"][0]["new"], 0);
        assert_eq!(v3["ok"], true);
        clear_test_hook();
    }

    #[test]
    fn orphan_known_message_does_not_fake_continuity() {
        // 缺口中间有一条「孤立已知消息」：旧实现会遇到它即停；现在按边界补齐整段。
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 79, &[("101", "A")]);
        mock(vec![(101, (1001..=1100).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        {
            let conn = Connection::open(&d.db).unwrap();
            conn.execute(
                "INSERT OR IGNORE INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at) VALUES('1250',101,321,9,'乙','孤立',1700000000000,1)",
                [],
            )
            .unwrap();
        }
        mock(vec![(101, (1001..=1300).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(count(&d, 101), 300, "1001..1300 全部补齐（含空档 1101..1249/1251..1300）");
        clear_test_hook();
    }

    #[test]
    fn recent_sync_stops_when_page_hits_known() {
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 71, &[("101", "一群")]);
        mock(vec![(101, (1000..=1205).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(count(&d, 101), 100);
        // 离线期间来了 43 条新的（1206..=1248）
        let calls = mock(vec![(101, (1000..=1248).collect())]);
        let v = d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(v["results"][0]["new"], 43, "只补新增，不回头翻旧账");
        assert_eq!(count(&d, 101), 143);
        assert_eq!(calls.borrow().len(), 1, "第一页撞见已知消息就停");
        assert_eq!(calls.borrow()[0].1, None, "从最新页开始");
        clear_test_hook();
    }

    #[test]
    fn history_page_walks_older_pages_until_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 72, &[("101", "一群")]);
        mock(vec![(101, (1000..=1205).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        mock(vec![(101, (1000..=1248).collect())]);
        d.api("sync", Params::new(), Value::Null).unwrap();
        assert_eq!(count(&d, 101), 143);
        let page = |d: &ChatService, gid: i64| d.api("history/page", Params::from([("gid".to_string(), gid.to_string())]), Value::Null);
        // 真实前端走 POST + JSON body {gid}（查询串为空）：必须同样能取到 gid
        let via_body = |d: &ChatService, gid: i64| d.api("history/page", Params::new(), json!({"gid": gid}));
        assert!(via_body(&d, 999).is_err(), "body 里的群号不在范围要拒绝");
        let r1 = via_body(&d, 101).unwrap();
        assert_eq!((r1["added"].as_u64().unwrap(), r1["at_end"].as_bool().unwrap()), (50, false), "POST body {{gid}} 生效");
        assert_eq!(span(&d, 101).0, "1056");
        let r2 = page(&d, 101).unwrap();
        assert_eq!((r2["added"].as_u64().unwrap(), r2["at_end"].as_bool().unwrap()), (50, false));
        let r3 = page(&d, 101).unwrap();
        assert_eq!((r3["added"].as_u64().unwrap(), r3["at_end"].as_bool().unwrap()), (6, false), "短页不算到头");
        let r4 = page(&d, 101).unwrap();
        assert_eq!((r4["added"].as_u64().unwrap(), r4["at_end"].as_bool().unwrap()), (0, true), "空页才到头");
        assert_eq!(count(&d, 101), 249);
        assert!(page(&d, 999).is_err(), "不在监控范围的群拒绝");
        clear_test_hook();
    }

    #[test]
    fn messages_per_group_quota() {
        let tmp = tempfile::tempdir().unwrap();
        let (d, _rx) = session(tmp.path(), 73, &[("101", "一群"), ("102", "二群")]);
        {
            let conn = Connection::open(&d.db).unwrap();
            for i in 1..=30i64 {
                conn.execute(
                    "INSERT INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at) VALUES(?,101,321,9,'乙',?,?,?)",
                    rusqlite::params![(1000 + i).to_string(), format!("a{i}"), 1_700_000_000_000i64 + i * 1000, 1i64],
                )
                .unwrap();
            }
            for i in 1..=5i64 {
                conn.execute(
                    "INSERT INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at) VALUES(?,102,321,9,'乙',?,?,?)",
                    rusqlite::params![(2000 + i).to_string(), format!("b{i}"), 1_700_100_000_000i64 + i * 1000, 1i64],
                )
                .unwrap();
            }
        }
        let all = d
            .api("messages", Params::from([("gids".into(), "101,102".into()), ("limit".into(), "10".into())]), Value::Null)
            .unwrap();
        let arr = all["items"].as_array().unwrap();
        assert_eq!(arr.len(), 10, "不带 per：两群合计 10 条");
        let n101 = arr.iter().filter(|m| m["gid"] == 101).count();
        assert_eq!((n101, 10 - n101), (5, 5), "新消息多的群把另一群挤掉一半");
        let per = d
            .api("messages", Params::from([("gids".into(), "101,102".into()), ("limit".into(), "10".into()), ("per".into(), "1".into())]), Value::Null)
            .unwrap();
        let arr = per["items"].as_array().unwrap();
        let n101 = arr.iter().filter(|m| m["gid"] == 101).count();
        let n102 = arr.iter().filter(|m| m["gid"] == 102).count();
        assert_eq!((n101, n102, arr.len()), (10, 5, 15), "per=1：每群各取最多 10 条（另一群不再被挤没）");
        for w in arr.windows(2) {
            assert!((w[0]["ts"].as_i64().unwrap(), w[0]["id"].as_i64().unwrap()) <= (w[1]["ts"].as_i64().unwrap(), w[1]["id"].as_i64().unwrap()), "合并后按 (ts,id) 升序");
        }
    }
}
