//! 追加回归（二）：先到引用、旧库升级、写入失败回滚、限流/空间不足状态、图片白名单、
//! 断网冷启动、存储计划失败路径、实时与历史交错、验收规模压力（ignored）。
use super::tests::*;
use super::*;

#[test]
fn quote_first_then_original_resolves() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 65);
    let groups = [101i64, 102];
    let cx = ctx_of(&d, &groups);
    let ts_ms = 1_700_003_000_000i64;
    let ask = |d: &ChatService| {
        d.api(
            "quote_resolve",
            Params::new(),
            json!({"gid":101, "items":[{"qid":"q1","gid":101,"full":"引用目标正文","ts":ts_ms,"ell":false,"exclude_mid":"q-1"}]}),
        )
        .unwrap()
    };
    let before = ask(&d);
    assert!(before["results"]["q1"].is_null(), "原文还没到 → 引用解析为空: {before}");
    let id = start(&d, json!({"gids":[101]}));
    let mock = Mock::new(vec![ok(vec![row(3000, 101, 1_700_003_000, "引用目标正文")])]);
    step(&cx, &mock, &id).unwrap();
    let after = ask(&d);
    assert_eq!(after["results"]["q1"]["mid"], "3000", "原文被历史补录后引用能解析: {after}");
    assert_eq!(after["results"]["q1"]["exact"], true);
}

#[test]
fn old_database_gets_history_only_column() {
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let root = home.join("account-66");
    fs::create_dir_all(&root).unwrap();
    let db = root.join("messages.db");
    let c = Connection::open(&db).unwrap();
    c.execute_batch(
        r#"CREATE TABLE messages(
      id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT NOT NULL UNIQUE, gid INTEGER NOT NULL,
      msg_type INTEGER NOT NULL DEFAULT 321, msg_type_name TEXT NOT NULL DEFAULT '', media_type INTEGER DEFAULT 0,
      sender_id INTEGER NOT NULL DEFAULT 0, sender_name TEXT DEFAULT '', text TEXT DEFAULT '',
      fid TEXT DEFAULT '', media_orig_url TEXT DEFAULT '', media_local_path TEXT DEFAULT '',
      url_objects TEXT DEFAULT '', pic_infos TEXT DEFAULT '', template TEXT DEFAULT '',
      template_data TEXT DEFAULT '{}', recall_mids TEXT DEFAULT '[]', recall_by TEXT DEFAULT '',
      faith_status INTEGER DEFAULT 0, faith_icon TEXT DEFAULT '', group_name TEXT DEFAULT '',
      annotations TEXT DEFAULT '{}', created_at INTEGER NOT NULL, saved_at INTEGER NOT NULL, raw_json TEXT DEFAULT ''
    );
    INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at,saved_at) VALUES('77',101,88,'乙','旧库消息',1700000000000,1700000000000);"#,
    )
    .unwrap();
    drop(c);
    let d = ChatService::enter(
        home,
        json!({"action":"enter","uid":"66","name":"甲","cookie":"ticket-x",
            "picked":[{"id":"101","name":"一群"}],"joined":[{"id":"101","name":"一群"}]}),
        tokio::sync::broadcast::channel(16).0,
    )
    .unwrap();
    let conn = Connection::open(&db).unwrap();
    let has: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('messages') WHERE name='history_only'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has, 1, "旧库自动补 history_only 列（升级兼容）");
    // 旧客户端写法（不带 history_only）默认 0：照常参与未读
    conn.execute(
        "INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at,saved_at) VALUES('78',101,88,'乙','旧客户端写入',1700000001000,1700000001000)",
        [],
    )
    .unwrap();
    let only: i64 = conn
        .query_row("SELECT history_only FROM messages WHERE mid='78'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(only, 0);
    let items = d
        .api("messages", Params::from([("gid".into(), "101".into())]), Value::Null)
        .unwrap();
    assert_eq!(items["items"].as_array().unwrap().len(), 2, "旧数据照常读出");
}

#[test]
fn page_write_failure_rolls_back_then_retry_keeps_counts() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 67);
    let groups = [101i64];
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let conn = Connection::open(&d.db).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER t_abort BEFORE INSERT ON messages WHEN NEW.mid='999' BEGIN SELECT RAISE(ABORT,'injected'); END;",
    )
    .unwrap();
    drop(conn);
    let page = vec![
        row(998, 101, 1_700_000_998, "先写一半"),
        row(999, 101, 1_700_000_999, "注入失败"),
    ];
    let mock = Mock::new(vec![ok(page.clone()), ok(page)]);
    assert!(step(&cx, &mock, &id).is_err(), "页内写入失败 → 整页回滚并报错");
    let conn = Connection::open(&d.db).unwrap();
    let n: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE mid IN ('998','999')",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(n, 0, "已写入的行随整页回滚");
    let (cursor, pages, seen): (String, i64, i64) = conn
        .query_row(
            "SELECT cursor,pages,seen FROM history_tasks WHERE id=?",
            [&id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!((cursor.as_str(), pages, seen), ("", 0, 0), "游标 / 计数不动");
    let ledger: i64 = conn
        .query_row("SELECT COUNT(*) FROM history_seen WHERE task=?", [&id], |r| r.get(0))
        .unwrap();
    assert_eq!(ledger, 0, "去重账本随事务回滚");
    conn.execute("DROP TRIGGER t_abort", []).unwrap();
    drop(conn);
    // 同一页重试：结果与无故障一致
    let t = step(&cx, &mock, &id).unwrap();
    assert_eq!(t["pages"], 1);
    assert_eq!(t["seen"], 2);
    assert_eq!(t["added"], 2);
    assert_eq!(t["cursor"], "998");
}

#[test]
fn rate_limited_and_no_space_are_separate_states() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 68);
    let groups = [101i64, 102];
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let mock = Mock::new(vec![Err(Failure::RateLimited), ok(page_of(100, 149, 101))]);
    let t = step(&cx, &mock, &id).unwrap();
    assert_eq!(t["state"], "waiting_rate");
    assert_eq!(t["error"], "rate_limited");
    assert!(t["retry_at"].as_i64().unwrap() >= now() + 29_000, "429 至少退避 30 秒");
    assert_eq!(t["pages"], 0);
    reset_retry(&d.db, &id);
    let t = step(&cx, &mock, &id).unwrap();
    assert_eq!(t["pages"], 1, "限流退避后从同一游标继续");

    // 空间不足：默认模式 → no_space（不发请求）；「仅同步消息」仍可继续
    let id2 = start(&d, json!({"gids":[102]}));
    FREE_OVERRIDE.with(|c| c.set(1024));
    let m2 = Mock::new(vec![ok(page_of(10, 12, 102))]);
    let t2 = step(&cx, &m2, &id2).unwrap();
    assert_eq!(t2["state"], "no_space");
    assert_eq!(t2["error"], "no_space");
    assert_eq!(t2["pages"], 0);
    assert!(m2.calls.lock().unwrap().is_empty(), "空间不足时不发请求");
    action(&d, &id2, "stop").unwrap();
    let id3 = start(&d, json!({"gids":[102], "mode":"messages"}));
    let m3 = Mock::new(vec![ok(page_of(10, 12, 102))]);
    let t3 = step(&cx, &m3, &id3).unwrap();
    assert_eq!(t3["pages"], 1, "仅同步消息在空间不足时仍可继续（不写媒体待办）");
    FREE_OVERRIDE.with(|c| c.set(u64::MAX));
}

#[test]
fn image_whitelist_and_file_messages_are_gated() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 69);
    let a = d.account.as_ref().unwrap();
    let conn = Connection::open(&d.db).unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO config(key,value,updated_at) VALUES('image_whitelist','88',0)",
        [],
    )
    .unwrap();
    drop(conn);
    let img = |id: u64, sender: i64, fid: &str| {
        json!({"sub_type":321,"info":{"gid":101,"id":id.to_string(),"from_user":{"id":sender,"screen_name":"乙"},"time":1_700_000_000u64 + id,"media_type":1,"fids":[fid],"content":"pic"}})
    };
    a.ingest(101, &[img(1, 99, "W1"), img(2, 88, "W2")]).unwrap();
    let file = json!({"sub_type":321,"info":{"gid":101,"id":"3","from_user":{"id":99,"screen_name":"乙"},"time":1_700_000_003u64,"media_type":5,"fids":["W3"],"content":"报告.pdf"}});
    a.ingest(101, &[file]).unwrap();
    let conn = Connection::open(&d.db).unwrap();
    let fids: Vec<String> = conn
        .prepare("SELECT fid FROM media_files ORDER BY fid")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .flatten()
        .collect();
    assert_eq!(
        fids,
        vec!["W2".to_string(), "W3".to_string()],
        "白名单外的图片不登记待办；文件消息不受图片白名单限制"
    );
}

#[tokio::test]
async fn offline_cold_start_keeps_local_media_readable() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let mut pic = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgb8(2, 2)
        .write_to(&mut pic, image::ImageFormat::Png)
        .unwrap();
    let png = pic.into_inner();
    {
        let d = session(home, 70);
        let a = d.account.as_ref().unwrap();
        let img = json!({"sub_type":321,"info":{"gid":101,"id":"69","from_user":{"id":88,"screen_name":"乙"},"time":1_701_000_000,"media_type":1,"fids":["1234567"],"content":"pic"}});
        a.ingest(101, &[img]).unwrap();
        let payload = png.clone();
        a.flights
            .mock
            .set(Box::new(move |_u| Ok((payload.clone(), "image/png".into()))))
            .ok()
            .unwrap();
        assert!(a.download_one().unwrap(), "先把原图落到归档");
        // 本地已有一份文件附件（模拟下载完成）
        let dir = a.root.join("media/101");
        fs::write(dir.join("manual.pdf"), b"%PDF-1.4 offline").unwrap();
        let conn = Connection::open(&d.db).unwrap();
        conn.execute(
            "INSERT INTO messages(mid,gid,msg_type,msg_type_name,media_type,sender_id,sender_name,text,fid,media_local_path,created_at,saved_at) VALUES('70',101,321,'聊天消息',5,88,'乙','报告.pdf','7654321','101/manual.pdf',1701000001000,1701000001000)",
            [],
        )
        .unwrap();
    }
    // 重新打开（冷启动）：任何网络访问都算失败
    let d = session(home, 70);
    let a = d.account.as_ref().unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let c = calls.clone();
    a.flights
        .mock
        .set(Box::new(move |_| {
            c.fetch_add(1, Ordering::SeqCst);
            Err("offline".into())
        }))
        .ok()
        .unwrap();
    let params = Params::from([("fid".to_string(), "1234567".to_string())]);
    let resp = d.media("media", &params, "").unwrap();
    assert_eq!(resp.status(), 200);
    let body = axum::body::to_bytes(resp.into_body(), 10_000_000).await.unwrap();
    assert_eq!(&body[..], &png[..], "断网冷启动后原图仍读出同样的字节");
    assert_eq!(calls.load(Ordering::SeqCst), 0, "本地已有内容不得走网络");
    let items = d
        .api("messages", Params::from([("gid".into(), "101".into())]), Value::Null)
        .unwrap();
    let arr = items["items"].as_array().unwrap();
    let image = arr.iter().find(|m| m["kind"] == "image").unwrap();
    assert!(
        image["images"][0].as_str().unwrap_or("").starts_with("/api/media?fid=1234567"),
        "图片指向本地归档: {}",
        image["images"]
    );
    let file = arr.iter().find(|m| m["kind"] == "file").unwrap();
    assert_eq!(file["file"]["local"], true);
    assert_eq!(file["file"]["name"], "报告.pdf");
    // 存储清理跑两轮：归档原件与附件都保留，没有可释放项
    for _ in 0..2 {
        let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
        assert_eq!(info["reclaim"].as_u64().unwrap(), 0, "只有归档原件时没有可清理项");
        assert!(info["categories"]["images"].as_u64().unwrap() >= png.len() as u64);
        assert!(info["categories"]["files"].as_u64().unwrap() >= 16);
    }
    assert!(a.root.join("media/101/manual.pdf").exists());
}

#[test]
fn storage_plan_failures_are_safe() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 71);
    let a = d.account.as_ref().unwrap();
    let root = a.root.clone();
    let cred = a.cred.clone();
    fs::create_dir_all(root.join("media/101")).unwrap();
    fs::write(root.join("media/101/a.png"), "archive-a").unwrap();
    fs::create_dir_all(root.join("cache/native")).unwrap();
    let copy = root.join("cache/native").join(format!("{:064x}", 1u64));
    fs::write(&copy, "archive-a").unwrap();
    let clean = |id: &str| {
        d.api(
            "storage/clean",
            Params::new(),
            json!({"confirm":true,"sess":cred,"plan_id":id}),
        )
    };
    // 1) 篡改指纹 → 拒绝清理
    let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let id = info["plan_id"].as_str().unwrap().to_string();
    Connection::open(&d.db)
        .unwrap()
        .execute("UPDATE storage_plans SET fingerprint='x:y:z' WHERE id=?", [&id])
        .unwrap();
    assert!(clean(&id).is_err());
    assert!(copy.exists());
    // 2) 损坏 items JSON → 不崩、不删
    let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let id = info["plan_id"].as_str().unwrap().to_string();
    Connection::open(&d.db)
        .unwrap()
        .execute("UPDATE storage_plans SET items='not-json' WHERE id=?", [&id])
        .unwrap();
    let res = clean(&id).unwrap();
    assert_eq!(res["removed"], 0);
    assert!(copy.exists());
    // 3) 统计后条目被移走 / 换成同名目录 → 跳过（不报错、不删别的）
    let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let id = info["plan_id"].as_str().unwrap().to_string();
    fs::remove_file(&copy).unwrap();
    let res = clean(&id).unwrap();
    assert_eq!(res["removed"], 0);
    assert_eq!(res["failed"], 0);
    assert_eq!(res["skipped"].as_u64().unwrap(), 1);
    // 4) 只读文件在 Windows 上能被 std::fs::remove_file 直接删掉（Rust 会清只读位），
    //    因此「无权限 / 写失败」的 failed 计数没有确定性注入手段，仅保留代码路径。
    let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    assert_eq!(info["reclaim"].as_u64().unwrap(), 0, "副本删掉后没有可清理项");
}

#[test]
fn live_messages_arriving_during_import_are_not_lost_or_double_counted() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 72);
    let a = d.account.as_ref().unwrap();
    let groups = [101i64];
    // 先有一条实时消息（与随后历史页重叠）
    a.ingest(101, &[row(120, 101, 1_700_000_120, "先到的实时")]).unwrap();
    let _boot = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    let id = start(&d, json!({"gids":[101]}));
    let cx = ctx_of(&d, &groups);
    let mock = Mock::new(vec![ok(page_of(100, 149, 101)), ok(page_of(50, 99, 101))]);
    let t1 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t1["seen"], 50);
    assert_eq!(t1["existing"], 1, "与本地实时消息重叠的那条算已有");
    assert_eq!(t1["added"], 49);
    // 翻页途中又来一条实时新消息（比固定上边界更新）
    a.ingest(101, &[row(5000, 101, 1_700_005_000, "途中实时")]).unwrap();
    let boot = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    assert_eq!(boot["groups"][0]["unread"].as_i64().unwrap(), 1, "只有途中那条实时消息算未读");
    let t2 = step(&cx, &mock, &id).unwrap();
    assert_eq!(t2["pages"], 2);
    assert_eq!(t2["seen"], 100);
    assert_eq!(t2["added"], 99);
    assert_eq!(t2["existing"], 1);
    let conn = Connection::open(&d.db).unwrap();
    let (total, hist): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(history_only),0) FROM messages WHERE gid=101",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!((total, hist), (101, 99), "100 条历史里 1 条本来就有；实时 5000 不受影响");
    let only = |mid: &str| -> i64 {
        conn.query_row("SELECT history_only FROM messages WHERE mid=?", [mid], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(only("120"), 0, "实时先到的照常是正常资格");
    assert_eq!(only("5000"), 0);
    assert_eq!(only("130"), 1, "纯历史补录标记为 history_only");
    let boot2 = d.api("bootstrap", Params::new(), Value::Null).unwrap();
    assert_eq!(boot2["groups"][0]["unread"].as_i64().unwrap(), 1, "补录不改变未读");
}

/// 验收规模压力（手动运行，默认 ignored）：
/// `cargo test --release --locked --offline --lib acceptance_scale -- --ignored --nocapture`
#[test]
#[ignore = "验收规模压力：10 万条消息 + 1 万个缓存条目，手动跑并记录耗时"]
fn acceptance_scale_100k_messages_10k_cache() {
    struct Gen {
        total: u64,
    }
    impl Fetcher for Gen {
        fn page(
            &self,
            _cookie: &str,
            _gid: i64,
            _count: u32,
            before: Option<&str>,
        ) -> std::result::Result<Value, Failure> {
            let before_n: u64 = before.and_then(|s| s.parse().ok()).unwrap_or(self.total + 1);
            if before_n <= 1 {
                return Ok(json!({"result":true,"messages":[]}));
            }
            let hi = (before_n - 1).min(self.total);
            let lo = hi.saturating_sub(49).max(1);
            let rows: Vec<Value> = (lo..=hi)
                .rev()
                .map(|i| row(i, 101, 1_500_000_000 + i as i64, "压力"))
                .collect();
            Ok(json!({"result":true,"messages":rows}))
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 73);
    let root = d.account.as_ref().unwrap().root.clone();
    // 存储样本：300 个归档 + 10000 个缓存条目
    let media = root.join("media/101");
    fs::create_dir_all(&media).unwrap();
    for i in 0..300u32 {
        fs::write(media.join(format!("{i:064x}.png")), format!("arch-{i}")).unwrap();
    }
    let cache = root.join("cache/native");
    fs::create_dir_all(&cache).unwrap();
    for i in 0..10_000u32 {
        fs::write(cache.join(format!("{:064x}", i + 1000000)), format!("c{i}")).unwrap();
    }
    let t0 = std::time::Instant::now();
    let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let scan_ms = t0.elapsed().as_millis();
    let t1 = std::time::Instant::now();
    let _ = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let rescan_ms = t1.elapsed().as_millis();
    assert_eq!(info["reclaim"].as_u64().unwrap(), 0);
    assert!(info["categories"]["unknown"].as_u64().unwrap() >= 10_000);

    let groups = [101i64];
    let cx = ctx_of(&d, &groups);
    let id = start(&d, json!({"gids":[101]}));
    let mock = Gen { total: 100_000 };
    let t2 = std::time::Instant::now();
    let mut t = Value::Null;
    for _ in 0..2100 {
        t = step(&cx, &mock, &id).unwrap();
        if t["state"] == "done" {
            break;
        }
    }
    let hist_ms = t2.elapsed().as_millis();
    assert_eq!(t["state"], "done");
    assert_eq!(t["pages"], 2000);
    assert_eq!(t["seen"], 100_000);
    assert_eq!(t["added"], 100_000);
    eprintln!(
        "ACCEPTANCE storage_10k={scan_ms}ms rescan={rescan_ms}ms history_100k_2000pages={hist_ms}ms"
    );
}

#[test]
fn old_video_sources_table_is_migrated_to_per_quality_keys() {
    // QA-064 round3：旧库 video_sources 以 oid 单列为主键 → 升级为 (oid,quality) 联合主键，旧行保留
    let tmp = tempfile::tempdir().unwrap();
    let home = tmp.path();
    let body = json!({"action":"enter","uid":"67","name":"甲","cookie":"ticket-x",
        "picked":[{"id":"101","name":"一群"}],"joined":[{"id":"101","name":"一群"}]});
    let d = ChatService::enter(home, body.clone(), tokio::sync::broadcast::channel(8).0).unwrap();
    let db = d.db.clone();
    drop(d);
    {
        let c = Connection::open(&db).unwrap();
        c.execute_batch(
            "DROP TABLE video_sources;
             CREATE TABLE video_sources(oid TEXT PRIMARY KEY,quality TEXT NOT NULL DEFAULT '',cache_id TEXT NOT NULL DEFAULT '',url TEXT NOT NULL DEFAULT '',created_at INTEGER NOT NULL DEFAULT 0);
             INSERT INTO video_sources VALUES('1034:123456789','720p','1034:123456789-720p','https://x/a.mp4',5);",
        )
        .unwrap();
    }
    let d2 = ChatService::enter(home, body, tokio::sync::broadcast::channel(8).0).unwrap();
    let c = Connection::open(&d2.db).unwrap();
    let pk: i64 = c
        .query_row("SELECT COUNT(*) FROM pragma_table_info('video_sources') WHERE pk>0", [], |r| r.get(0))
        .unwrap();
    assert_eq!(pk, 2, "迁移为 (oid,quality) 联合主键");
    let (q, cid, dur): (String, String, f64) = c
        .query_row(
            "SELECT quality,cache_id,COALESCE(duration,0) FROM video_sources WHERE oid='1034:123456789'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!((q.as_str(), cid.as_str(), dur), ("720p", "1034:123456789-720p", 0.0), "旧映射保留");
    c.execute(
        "INSERT OR REPLACE INTO video_sources(oid,quality,cache_id,url,duration,created_at) VALUES('1034:123456789','1080p','1034:123456789-1080p','https://x/b.mp4',0,6)",
        [],
    )
    .unwrap();
    let n: i64 = c
        .query_row("SELECT COUNT(*) FROM video_sources WHERE oid='1034:123456789'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(n, 2, "同一 oid 两档画质各留一行");
}
