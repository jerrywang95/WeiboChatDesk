//! 「获取全部历史消息」引擎的确定性测试（假上游，不联网，不碰真实账号）。
use super::*;
use std::collections::VecDeque;
use std::sync::Mutex;

pub(super) fn session(home: &Path, uid: i64) -> ChatService {
    ChatService::enter(
        home,
        json!({"action":"enter","uid":uid.to_string(),"name":"甲","cookie":"ticket-x",
            "picked":[{"id":"101","name":"一群","joined_at":"2026-04-10"},{"id":"102","name":"二群","owner":9}],
            "joined":[{"id":"101","name":"一群"},{"id":"102","name":"二群"}]}),
        tokio::sync::broadcast::channel(64).0,
    )
    .unwrap()
}
pub(super) fn row(id: u64, gid: i64, ts_sec: i64, text: &str) -> Value {
    json!({"sub_type":321,"info":{"gid":gid,"id":id.to_string(),"from_user":{"id":88,"screen_name":"乙"},"time":ts_sec,"content":text}})
}
pub(super) fn page_of(from: u64, to: u64, gid: i64) -> Vec<Value> {
    (from..=to)
        .map(|i| row(i, gid, 1_700_000_000 + i as i64, &format!("历史 {i}")))
        .collect()
}
pub(super) struct Mock {
    pub(super) pages: Mutex<VecDeque<std::result::Result<Value, Failure>>>,
    pub(super) calls: Mutex<Vec<Option<String>>>,
}
impl Mock {
    pub(super) fn new(pages: Vec<std::result::Result<Value, Failure>>) -> Self {
        Self {
            pages: Mutex::new(pages.into()),
            calls: Mutex::new(vec![]),
        }
    }
}
impl Fetcher for Mock {
    fn page(
        &self,
        _cookie: &str,
        _gid: i64,
        _count: u32,
        before: Option<&str>,
    ) -> std::result::Result<Value, Failure> {
        self.calls.lock().unwrap().push(before.map(str::to_owned));
        self.pages
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(json!({"result":true,"messages":[]})))
    }
}
pub(super) fn ok(rows: Vec<Value>) -> std::result::Result<Value, Failure> {
    Ok(json!({"result":true,"messages":rows}))
}
pub(super) fn cst(s: &str) -> i64 {
    chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S")
        .unwrap()
        .and_utc()
        .timestamp_millis()
        - 8 * 3600 * 1000
}
pub(super) fn ctx_of<'a>(d: &'a ChatService, groups: &'a [i64]) -> Ctx<'a> {
    let a = d.account.as_ref().unwrap();
    Ctx {
        db: &d.db,
        uid: a.uid,
        groups,
        cookie: &a.cookie,
    }
}
pub(super) fn start(d: &ChatService, body: Value) -> String {
    let cred = d.account.as_ref().unwrap().cred.clone();
    let mut b = body;
    b["sess"] = json!(cred);
    let v = d.api("history/start", Params::new(), b).unwrap();
    v["items"][0]["id"].as_str().unwrap().to_string()
}
pub(super) fn action(d: &ChatService, id: &str, action: &str) -> Result<Value> {
    let cred = d.account.as_ref().unwrap().cred.clone();
    d.api(
        "history/task",
        Params::new(),
        json!({"sess": cred, "id": id, "action": action}),
    )
}
pub(super) fn reset_retry(db: &Path, id: &str) {
    let c = Connection::open(db).unwrap();
    c.execute("UPDATE history_tasks SET retry_at=0 WHERE id=?", [id])
        .unwrap();
}

#[test]
fn estimate_uses_local_join_time_or_two_year_floor() {
    assert_eq!(
        two_years_before(cst("2026-12-27 12:00:00")),
        cst("2024-12-27 12:00:00")
    );
    // 闰日回到目标年 2 月最后一天
    assert_eq!(
        two_years_before(cst("2028-02-29 08:30:00")),
        cst("2026-02-28 08:30:00")
    );
    let now_ms = cst("2026-12-27 12:00:00");
    assert_eq!(
        expected_from(now_ms, Some(cst("2023-05-01 00:00:00"))),
        (cst("2024-12-27 12:00:00"), "two_years")
    );
    assert_eq!(
        expected_from(now_ms, Some(cst("2026-04-10 00:00:00"))),
        (cst("2026-04-10 00:00:00"), "joined")
    );
    assert_eq!(
        expected_from(now_ms, None),
        (cst("2024-12-27 12:00:00"), "two_years")
    );
    // 未来时间 / 异常时间不可用
    assert_eq!(
        expected_from(now_ms, Some(now_ms + 86_400_000)),
        (cst("2024-12-27 12:00:00"), "two_years")
    );
    assert_eq!(
        expected_from(now_ms, Some(1)),
        (cst("2024-12-27 12:00:00"), "two_years")
    );
    // API：入群时间只有日期时按北京时间当天 00:00
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 55);
    let est = d
        .api(
            "history/estimate",
            Params::from([("gids".into(), "101,102".into())]),
            Value::Null,
        )
        .unwrap();
    assert_eq!(est["timezone"], "+08:00");
    assert_eq!(est["items"][0]["basis"], "joined");
    assert_eq!(est["items"][0]["joined_ms"], json!(cst("2026-04-10 00:00:00")));
    assert_eq!(est["items"][0]["name"], "一群");
    assert_eq!(est["items"][1]["basis"], "two_years");
}

#[test]
fn multi_page_history_counts_once_and_keeps_unread_isolated() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 56);
    let a = d.account.as_ref().unwrap();
    // 20 条本地已有（实时收到，计数资格为正常）
    let live: Vec<Value> = (1100..1120)
        .map(|i| row(i, 101, 1_700_000_000 + i as i64, "已有"))
        .collect();
    a.ingest(101, &live).unwrap();
    let boot1 = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    let unread1 = boot1["groups"][0]["unread"].as_i64().unwrap();
    let id = start(&d, json!({"gids":[101]}));
    // 重复点击开始：返回已有任务，不新建
    let again = d
        .api(
            "history/start",
            Params::new(),
            json!({"sess": d.account.as_ref().unwrap().cred, "gids":[101]}),
        )
        .unwrap();
    assert_eq!(again["items"][0]["id"], json!(id));
    assert_eq!(again["items"].as_array().unwrap().len(), 1);
    let groups = [101i64, 102];
    let cx = ctx_of(&d, &groups);
    // 三页（50/50/20），第 2 页带一个重叠边界 1070
    let mut p2 = page_of(1020, 1069, 101);
    p2.push(row(1070, 101, 1_700_001_070, "历史 1070"));
    let mock = Mock::new(vec![
        ok(page_of(1070, 1119, 101)),
        ok(p2),
        ok(page_of(1000, 1019, 101)),
    ]);
    let mut t = Value::Null;
    let mut inserted = std::collections::HashSet::new();
    for _ in 0..8 {
        t = step(&cx, &mock, &id).unwrap();
        if let Some(page) = t["inserted"].as_array() {
            for row in page {
                assert!(row["ts"].as_i64().unwrap() > 0);
                assert!(inserted.insert(row["mid"].as_str().unwrap().to_owned()));
            }
        }
    }
    assert_eq!(inserted.len(), 100, "只推送本次新增项，重叠页不重复通知");
    assert_eq!(t["state"], "done");
    assert_eq!(t["pages"], 3);
    assert_eq!(t["seen"], 120);
    assert_eq!(t["added"], 100);
    assert_eq!(t["existing"], 20);
    assert_eq!(
        t["added"].as_i64().unwrap() + t["existing"].as_i64().unwrap(),
        120
    );
    assert_eq!(t["cursor"], "1000");
    // 固定上边界 = 首屏最新一条的时间（保存时的时间边界），不随后续新消息变化
    assert_eq!(t["boundary"], "1700001119000");
    // 数据库：120 条，其中 100 条 history_only
    let conn = Connection::open(&d.db).unwrap();
    let (total, hist): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(history_only),0) FROM messages WHERE gid=101",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((total, hist), (120, 100));
    // 本机未读不变：不把往事算成未读
    let boot2 = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    assert_eq!(boot2["groups"][0]["unread"].as_i64().unwrap(), unread1);
    assert_eq!(boot2["groups"][0]["total"].as_i64().unwrap(), 120);
    // 实时再收到同一条历史消息 → 转为正常资格（只计一次）
    let same = row(1000, 101, 1_700_001_000, "历史 1000");
    a.ingest(101, &[same]).unwrap();
    let hist_after: i64 = conn
        .query_row(
            "SELECT history_only FROM messages WHERE mid='1000'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(hist_after, 0);
}

#[test]
fn single_empty_page_does_not_finish_and_recovers() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 57);
    let groups = [101i64];
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let mock = Mock::new(vec![ok(vec![]), ok(page_of(100, 149, 101)), ok(vec![])]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["state"], "running", "单次空页不能判完成");
    assert_eq!(t1["confirm"], 1);
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["state"], "running");
    assert_eq!(t2["pages"], 1);
    assert_eq!(t2["seen"], 50);
    let t3 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t3["state"], "running", "第一次空页只是待确认");
    let t4 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t4["state"], "done");
    assert_eq!(t4["cursor"], "100");
    assert_eq!(mock.calls.lock().unwrap()[2].as_deref(), Some("100"));
}

#[test]
fn stalled_cursor_becomes_error_and_retry_continues() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 58);
    let groups = [101i64];
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let same = ok(page_of(100, 149, 101));
    let mock = Mock::new(vec![
        same.clone(),
        same.clone(),
        same.clone(),
        same.clone(),
        ok(page_of(50, 99, 101)),
    ]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["cursor"], "100");
    assert_eq!(t1["pages"], 1);
    // 再来两次「同样的一页」：游标没有向更早推进 → 有限重试后标错，断点不动
    reset_retry(&d.db, &id);
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["error"], "no_progress");
    assert_eq!(t2["pages"], 1);
    reset_retry(&d.db, &id);
    let _t3 = step(&cx, &mock, &id).unwrap();
    reset_retry(&d.db, &id);
    let t4 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t4["state"], "error");
    assert_eq!(t4["error"], "no_progress");
    assert_eq!(t4["cursor"], "100");
    // 手动重试 → 队列 → 继续从原游标翻
    let r = action(&d, &id, "retry").unwrap();
    assert_eq!(r["task"]["state"], "queued");
    let t5 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t5["cursor"], "50");
    assert_eq!(t5["pages"], 2);
}

#[test]
fn restart_pauses_interrupted_tasks_and_resume_continues() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 59);
    let groups = [101i64];
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let mock = Mock::new(vec![ok(page_of(1070, 1119, 101))]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["state"], "running");
    assert_eq!(t1["pages"], 1);
    drop(d);
    // 重新进入：上次运行时中断的任务 → 暂停并标注 interrupted，不自动续跑
    let d = session(tmp.path(), 59);
    let tasks = d.api("history/tasks", Params::new(), Value::Null).unwrap();
    let t = &tasks["items"][0];
    assert_eq!(t["state"], "paused");
    assert_eq!(t["error"], "interrupted");
    assert_eq!(t["cursor"], "1070");
    assert_eq!(t["pages"], 1);
    let cx = ctx_of(&d, &groups);
    let mock = Mock::new(vec![ok(page_of(1000, 1069, 101))]);
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["state"], "paused");
    assert!(mock.calls.lock().unwrap().is_empty(), "暂停中不得发请求");
    // 用户点「继续」：从断点游标续翻，不重抓第一页
    action(&d, &id, "resume").unwrap();
    let t3 = step(&cx, &mock, &id).unwrap();
    assert_eq!(mock.calls.lock().unwrap()[0].as_deref(), Some("1070"));
    assert_eq!(t3["pages"], 2);
    assert_eq!(t3["cursor"], "1000");
    // 停止：保留断点与计数，不再请求
    let s = action(&d, &id, "stop").unwrap();
    assert_eq!(s["task"]["state"], "stopped");
    let t4 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t4["state"], "stopped");
    assert_eq!(mock.calls.lock().unwrap().len(), 1);
}

#[test]
fn foreign_bad_and_conflicting_pages_stop_without_advancing() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 60);
    let groups = [101i64];
    let a = d.account.as_ref().unwrap();
    // 102 群里已有一条 mid=77 的消息
    a.ingest(102, &[row(77, 102, 1_700_000_077, "别的群")]).unwrap();
    let cx = ctx_of(&d, &groups);
    // 1) 跨群异常行
    let id1 = start(&d, json!({"gids":[101]}));
    let m1 = Mock::new(vec![ok(vec![row(200, 999, 1_700_000_200, "串群")])]);
    let t = step(&cx, &m1, &id1).unwrap();
    assert_eq!(t["state"], "error");
    assert_eq!(t["error"], "foreign_message");
    assert_eq!(t["pages"], 0);
    // 2) 缺字段 / 无法解析的行
    let m2 = Mock::new(vec![ok(vec![json!(
        {"info":{"id":"300","gid":101,"media_type":"abc","time":1_700_000_300}}
    )])]);
    action(&d, &id1, "retry").unwrap();
    let t = step(&cx, &m2, &id1).unwrap();
    assert_eq!(t["state"], "error");
    assert_eq!(t["error"], "bad_message");
    assert_eq!(t["pages"], 0);
    // 3) mid 冲突（同 mid 已在别的群）
    let m3 = Mock::new(vec![ok(vec![row(77, 101, 1_700_000_077, "撞号")])]);
    action(&d, &id1, "retry").unwrap();
    let t = step(&cx, &m3, &id1).unwrap();
    assert_eq!(t["state"], "error");
    assert_eq!(t["error"], "conflict");
    // 别的群那条消息没有被改写
    let gid: i64 = Connection::open(&d.db)
        .unwrap()
        .query_row("SELECT gid FROM messages WHERE mid='77'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(gid, 102);
}

#[test]
fn messages_only_mode_skips_media_and_default_enqueues_them() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 61);
    let groups = [101i64, 102];
    let cx = ctx_of(&d, &groups);
    let id1 = start(&d, json!({"gids":[101], "mode":"messages"}));
    let id2 = start(&d, json!({"gids":[102]}));
    let media_row = |id: u64, gid: i64| {
        json!({"sub_type":321,"info":{"gid":gid,"id":id.to_string(),"from_user":{"id":88,"screen_name":"乙"},"time":1_700_000_000u64 + id,"media_type":1,"fids":[id.to_string()],"content":"pic"}})
    };
    let m1 = Mock::new(vec![ok(vec![media_row(501, 101)])]);
    let m2 = Mock::new(vec![ok(vec![media_row(502, 102)])]);
    step(&cx, &m1, &id1).unwrap();
    step(&cx, &m2, &id2).unwrap();
    let conn = Connection::open(&d.db).unwrap();
    let n1: i64 = conn
        .query_row("SELECT COUNT(*) FROM media_files WHERE gid=101", [], |r| r.get(0))
        .unwrap();
    let n2: i64 = conn
        .query_row("SELECT COUNT(*) FROM media_files WHERE gid=102", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n1, 0, "仅同步消息模式不登记媒体待办");
    assert_eq!(n2, 1, "默认模式登记媒体待办（后续按下载设置处理）");
    let total: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(total, 2);
}

#[test]
fn network_failures_back_off_and_keep_checkpoint() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 62);
    let groups = [101i64];
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let mock = Mock::new(vec![
        ok(page_of(100, 149, 101)),
        Err(Failure::Network),
        Err(Failure::Rejected),
        Err(Failure::Expired),
        ok(page_of(50, 99, 101)),
    ]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["cursor"], "100");
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["state"], "waiting_net");
    assert_eq!(t2["error"], "network");
    assert_eq!(t2["cursor"], "100", "失败页断点不前移");
    assert!(t2["retry_at"].as_i64().unwrap() > now());
    reset_retry(&d.db, &id);
    let t3 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t3["error"], "rejected");
    assert_eq!(t3["cursor"], "100");
    reset_retry(&d.db, &id);
    let t4 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t4["state"], "waiting_login");
    action(&d, &id, "retry").unwrap();
    let t5 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t5["cursor"], "50");
    assert_eq!(t5["pages"], 2);
    assert_eq!(t5["seen"], 100);
}
