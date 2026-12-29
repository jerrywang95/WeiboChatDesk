//! 历史任务的「范围」选项：截止日期（until_ts）与每群条数上限（max_msgs）。
use super::tests::*;
use super::*;

fn sec(ms: i64) -> i64 {
    ms / 1000
}
fn row_ms(id: u64, gid: i64, ms: i64, text: &str) -> Value {
    row(id, gid, sec(ms), text)
}

#[test]
fn until_ts_stops_at_date_and_skips_older_rows() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 80);
    let groups = [101i64];
    let cx = ctx_of(&d, &groups);
    let until = cst("2026-12-20 00:00:00");
    let id = start(&d, json!({"gids":[101], "until_ts": until}));
    // 第 1 页：50 条全部晚于截止时间
    let page1: Vec<Value> = (0..50u64)
        .map(|i| row_ms(500 + i, 101, until + 1000 * (i as i64 + 1), "新"))
        .collect();
    // 第 2 页：前 25 条早于截止时间（应丢弃），后 25 条晚于/等于（应保存）
    let page2: Vec<Value> = (0..50u64)
        .map(|i| {
            let ms = until + 1000 * (i as i64 - 25);
            row_ms(450 + i, 101, ms, "跨线")
        })
        .collect();
    let mock = Mock::new(vec![ok(page1), ok(page2)]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["state"], "running");
    assert_eq!(t1["seen"], 50);
    assert_eq!(t1["until_ts"], until, "任务视图带范围字段");
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["state"], "done", "跨过截止日期 → 完成");
    assert_eq!(t2["error"], "reached_until");
    assert_eq!(t2["added"], 75, "第 2 页只入库 25 条（>=截止时间的）");
    assert_eq!(t2["seen"], 75);
    assert_eq!(t2["pages"], 2);
    let conn = Connection::open(&d.db).unwrap();
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages WHERE gid=101", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 75, "早于截止日期的行不入库");
    let old: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages WHERE mid IN ('450','474')", [], |r| r.get(0))
        .unwrap();
    assert_eq!(old, 0);
    let kept: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages WHERE mid IN ('475','499')", [], |r| r.get(0))
        .unwrap();
    assert_eq!(kept, 2);
    // 已完成后不再请求
    let t3 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t3["state"], "done");
    assert_eq!(mock.calls.lock().unwrap().len(), 2, "完成后不再发请求");
}

#[test]
fn until_passed_before_any_row_kept_finishes_without_saving() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 81);
    let groups = [101i64];
    let cx = ctx_of(&d, &groups);
    let until = cst("2026-12-20 00:00:00");
    let id = start(&d, json!({"gids":[101], "until_ts": until}));
    let page: Vec<Value> = (0..50u64)
        .map(|i| row_ms(10 + i, 101, until - 1000 * (50 - i as i64), "旧"))
        .collect();
    let mock = Mock::new(vec![ok(page)]);
    let t = step(&cx, &mock, &id).unwrap();
    assert_eq!(t["state"], "done");
    assert_eq!(t["error"], "reached_until");
    assert_eq!(t["seen"], 0);
    assert_eq!(t["added"], 0);
    let n: i64 = Connection::open(&d.db)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM messages WHERE gid=101", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "整页都早于截止日期 → 一条也不保存");
    assert_eq!(mock.calls.lock().unwrap().len(), 1);
}

#[test]
fn max_msgs_trims_last_page_to_newest_rows_and_finishes() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 82);
    let groups = [101i64];
    let cx = ctx_of(&d, &groups);
    let id = start(&d, json!({"gids":[101], "max_msgs": 70}));
    let base = cst("2026-12-27 00:00:00");
    let page1: Vec<Value> = (0..50u64)
        .map(|i| row_ms(100 + i, 101, base + 1000 * (100 + i as i64), "p1"))
        .collect();
    let page2: Vec<Value> = (0..50u64)
        .map(|i| row_ms(50 + i, 101, base + 1000 * (50 + i as i64), "p2"))
        .collect();
    let mock = Mock::new(vec![ok(page1), ok(page2)]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["state"], "running");
    assert_eq!(t1["seen"], 50);
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["state"], "done", "达到条数上限 → 完成");
    assert_eq!(t2["error"], "reached_max");
    assert_eq!(t2["seen"], 70, "正好 70 条");
    assert_eq!(t2["added"], 70);
    let conn = Connection::open(&d.db).unwrap();
    let has = |mid: &str| -> i64 {
        conn.query_row("SELECT COUNT(*) FROM messages WHERE mid=?", [mid], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(has("50"), 0, "第 2 页更旧的 30 条被裁掉");
    assert_eq!(has("79"), 0);
    assert_eq!(has("80"), 1, "保留本页最新的 20 条（与已保存的较新消息连续，不留洞）");
    assert_eq!(has("99"), 1);
    assert_eq!(has("149"), 1);
    let n: i64 = conn
        .query_row("SELECT COUNT(*) FROM messages WHERE gid=101", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 70);
    // 完成后 step 不再请求
    let t3 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t3["state"], "done");
    assert_eq!(mock.calls.lock().unwrap().len(), 2);
}

#[test]
fn max_msgs_exact_page_boundary_stops_without_extra_request() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 83);
    let groups = [101i64];
    let cx = ctx_of(&d, &groups);
    let id = start(&d, json!({"gids":[101], "max_msgs": 50}));
    let base = cst("2026-12-27 00:00:00");
    let page1: Vec<Value> = (0..50u64)
        .map(|i| row_ms(100 + i, 101, base + 1000 * i as i64, "p1"))
        .collect();
    let page2: Vec<Value> = (0..50u64)
        .map(|i| row_ms(40 + i, 101, base - 1000 * (50 - i as i64), "p2"))
        .collect();
    let mock = Mock::new(vec![ok(page1), ok(page2)]);
    let t = step(&cx, &mock, &id).unwrap();
    assert_eq!(t["state"], "done");
    assert_eq!(t["error"], "reached_max");
    assert_eq!(t["seen"], 50);
    assert_eq!(mock.calls.lock().unwrap().len(), 1, "刚好一页到上限 → 不再请求下一页");
}

#[test]
fn history_start_rejects_invalid_scope_values() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 84);
    let cred = d.account.as_ref().unwrap().cred.clone();
    let call = |body: Value| {
        let mut b = body;
        b["sess"] = json!(cred);
        d.api("history/start", Params::new(), b)
    };
    assert!(call(json!({"gids":[101], "max_msgs": 0})).is_err(), "max_msgs=0 非法（不传才是全部）");
    assert!(call(json!({"gids":[101], "max_msgs": 2_000_001})).is_err());
    let far = now() + 3 * 86_400_000;
    assert!(call(json!({"gids":[101], "until_ts": far})).is_err(), "截止日期太靠后（未来）拒绝");
    assert!(call(json!({"gids":[101], "until_ts": -5})).is_err());
    // 合法：只设 max
    let v = call(json!({"gids":[101], "max_msgs": 500})).unwrap();
    assert_eq!(v["items"][0]["max_msgs"], 500);
    assert_eq!(v["items"][0]["until_ts"], 0);
    // 已有未完成任务 → 返回原任务（不覆盖范围）
    let again = call(json!({"gids":[101], "max_msgs": 100})).unwrap();
    assert_eq!(again["items"][0]["id"], v["items"][0]["id"]);
    assert_eq!(again["items"][0]["max_msgs"], 500);
}


// ── QA-064 回归：暂停之后迟到的空页不能把任务改回运行中；历史补录遵守图片白名单 ──

struct PauseMidFlight(std::path::PathBuf, String);
impl Fetcher for PauseMidFlight {
    fn page(&self, _: &str, _: i64, _: u32, _: Option<&str>) -> std::result::Result<Value, Failure> {
        let db = Connection::open(&self.0).unwrap();
        assert_eq!(
            db.execute("UPDATE history_tasks SET state='paused' WHERE id=? AND state='running'", [&self.1]).unwrap(),
            1
        );
        ok(vec![])
    }
}

#[test]
fn pause_inflight_empty_page_does_not_flip_state_back_to_running() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 77);
    let id = start(&d, json!({"gids":[101]}));
    step(&ctx_of(&d, &[101]), &PauseMidFlight(d.db.clone(), id.clone()), &id).unwrap();
    let conn = Connection::open(&d.db).unwrap();
    let t = super::load_task(&conn, &id).unwrap().unwrap();
    assert_eq!(t["state"], "paused", "迟到的空页 / 失败不能覆盖暂停指令");
    assert_eq!(t["confirm"], 0, "空页确认计数也不该被迟到响应推进");
    assert_eq!(t["attempts"], 0);
}

#[test]
fn pause_then_resume_rejects_old_generation_response() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 78);
    let id = start(&d, json!({"gids":[101]}));
    // 请求在途时：暂停 → 立刻继续（gen 两次 +1）；旧代次响应（空页）到达 → 必须被丢弃
    struct PauseResume(std::path::PathBuf, String);
    impl Fetcher for PauseResume {
        fn page(&self, _: &str, _: i64, _: u32, _: Option<&str>) -> std::result::Result<Value, Failure> {
            let db = Connection::open(&self.0).unwrap();
            assert_eq!(db.execute("UPDATE history_tasks SET state='paused', gen=gen+1 WHERE id=? AND state='running'", [&self.1]).unwrap(), 1);
            assert_eq!(db.execute("UPDATE history_tasks SET state='running', gen=gen+1 WHERE id=?", [&self.1]).unwrap(), 1);
            ok(vec![])
        }
    }
    step(&ctx_of(&d, &[101]), &PauseResume(d.db.clone(), id.clone()), &id).unwrap();
    let conn = Connection::open(&d.db).unwrap();
    let t = super::load_task(&conn, &id).unwrap().unwrap();
    assert_eq!(t["confirm"], 0, "旧代次的空页不能推进 confirm");
    assert_eq!(t["pages"], 0);
    assert_eq!(t["seen"], 0);
}

#[test]
fn history_backfill_respects_image_whitelist() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 79);
    {
        let db = Connection::open(&d.db).unwrap();
        db.execute("INSERT OR REPLACE INTO config(key,value) VALUES('image_whitelist','999')", []).unwrap();
    }
    let id = start(&d, json!({"gids":[101], "mode":"default"}));
    let mut msg = row(1023, 101, 1700011113, "pic");
    msg["info"]["media_type"] = json!(1);
    msg["info"]["fids"] = json!(["testimg"]);
    let t = step(&ctx_of(&d, &[101]), &Mock::new(vec![ok(vec![msg])]), &id).unwrap();
    assert_eq!(t["added"], 1, "正文照常入库");
    let db = Connection::open(&d.db).unwrap();
    let n: i64 = db
        .query_row("SELECT COUNT(*) FROM media_files WHERE fid='testimg' AND status='pending'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 0, "白名单外的图片不登记待办、不会自动联网");
    // 白名单内的发送者（88）仍能正常入队
    let id2 = start(&d, json!({"gids":[102], "mode":"default"}));
    let mut okmsg = row(1024, 102, 1700011114, "pic2");
    okmsg["info"]["media_type"] = json!(1);
    okmsg["info"]["fids"] = json!(["testimg2"]);
    {
        let db = Connection::open(&d.db).unwrap();
        db.execute("INSERT OR REPLACE INTO config(key,value) VALUES('image_whitelist','88')", []).unwrap();
    }
    let t2 = step(&ctx_of(&d, &[101, 102]), &Mock::new(vec![ok(vec![okmsg])]), &id2).unwrap();
    assert_eq!(t2["added"], 1);
    let n2: i64 = Connection::open(&d.db)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM media_files WHERE fid='testimg2' AND status='pending'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n2, 1, "符合白名单的媒体仍可入队下载");
}

#[test]
fn qa064_first_unread_after_history() {
    // QA-064 round2 P1：历史补录消息时间上晚于已读水位，但不算未读；
    // 首条未读定位（skip_history=1）必须跳过它们；普通 newer 仍能读到历史补录行（上下文续载不能缺行）。
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 72);
    let a = d.account.as_ref().unwrap();
    a.ingest(101, &[row(120, 101, 1700000120, "old")]).unwrap();
    let _ = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    let id = start(&d, json!({"gids":[101]}));
    step(&ctx_of(&d, &[101]), &Mock::new(vec![ok(page_of(100, 149, 101))]), &id).unwrap();
    a.ingest(101, &[row(5000, 101, 1700005000, "new")]).unwrap();
    let boot = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    assert_eq!(boot["groups"][0]["unread"], 1, "角标只算实时消息");
    let ts = boot["read"]["101"].as_i64().unwrap();
    // 前端「首条未读」定位请求：带 skip_history=1 → 得到 5000
    let d1 = d
        .api(
            "newer",
            Params::from([
                ("gid".to_string(), "101".to_string()),
                ("after_ts".to_string(), (ts + 1).to_string()),
                ("limit".to_string(), "1".to_string()),
                ("skip_history".to_string(), "1".to_string()),
            ]),
            Value::Null,
        )
        .unwrap();
    assert_eq!(d1["items"][0]["mid"], "5000", "首条未读是 5000，不是补录的 121/122：{}", d1);
    // 普通 newer（不带 skip_history）：历史补录行仍在（上下文续载 / 普通翻页照常读到）
    let d0 = d
        .api(
            "newer",
            Params::from([
                ("gid".to_string(), "101".to_string()),
                ("after_ts".to_string(), (ts + 1).to_string()),
                ("limit".to_string(), "1".to_string()),
            ]),
            Value::Null,
        )
        .unwrap();
    assert_ne!(d0["items"][0]["mid"], "5000", "普通 newer 不排除历史补录行：{}", d0);
    assert_eq!(d0["items"][0]["history_only"], true, "渲染透传 history_only 标志给前端：{}", d0["items"][0]);
}
