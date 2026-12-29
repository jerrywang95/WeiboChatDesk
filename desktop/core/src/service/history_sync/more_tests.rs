//! 追加回归：先到撤回 / 较新本地状态不被历史覆盖、补齐历史媒体、小型压力测量。
use super::tests::*;
use super::*;

#[test]
fn recall_and_newer_local_state_survive_history_import() {
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 63);
    let a = d.account.as_ref().unwrap();
    let groups = [101i64, 102];
    let cx = ctx_of(&d, &groups);
    // 1) 先到的撤回通知（撤回 mid 2000，后到的原文还没入库）
    let recall = json!({"sub_type":331,"info":{"gid":101,"id":"r-1","ids":["2000"],"recall_sender_name":"乙","time":1_700_000_300}});
    a.ingest(101, &[recall]).unwrap();
    // 2) 本地已有的较新状态：正文与表态都比历史版本新
    a.ingest(101, &[row(1500, 101, 1_700_001_500, "本地新正文")]).unwrap();
    let conn = Connection::open(&d.db).unwrap();
    conn.execute(
        "UPDATE messages SET attitude_data=? WHERE mid='1500'",
        [r#"{"mid":"1500","attitudes":[{"mid":"1500","attitudes":["赞"]}],"_wcd_live_attitude":true}"#],
    )
    .unwrap();
    // 3) 本地已有、但缺媒体待办的消息（直接入库，没走 enqueue）
    conn.execute(
        "INSERT INTO messages(mid,gid,media_type,fid,text,created_at,saved_at) VALUES('1600',101,1,'F9','旧图',1_700_001_600_000,1_700_001_600_000)",
        [],
    )
    .unwrap();
    drop(conn);

    let id = start(&d, json!({"gids":[101]}));
    // 历史页：2000 新（撤回对象）、1500 旧版本（较旧正文、空表态）、1600 带 fid
    let hist = vec![
        row(2000, 101, 1_700_002_000, "被撤回的原文"),
        row(1500, 101, 1_700_001_500, "历史旧正文"),
        json!({"sub_type":321,"info":{"gid":101,"id":"1600","from_user":{"id":88,"screen_name":"乙"},"time":1_700_001_600,"media_type":1,"fids":["F9"],"content":"旧图"}}),
    ];
    let mock = Mock::new(vec![ok(hist)]);
    let t = step(&cx, &mock, &id).unwrap();
    assert_eq!(t["pages"], 1);
    assert_eq!(t["added"], 1, "只有 2000 是新增");
    assert_eq!(t["existing"], 2);

    let conn = Connection::open(&d.db).unwrap();
    // 撤回对象已入库，且撤回通知能关联（recall_mids 里有 2000）
    let text: String = conn
        .query_row("SELECT text FROM messages WHERE mid='2000'", [], |r| r.get(0))
        .unwrap();
    assert_eq!(text, "被撤回的原文");
    let recall_hits: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM messages WHERE gid=101 AND msg_type=331 AND recall_mids LIKE '%\"2000\"%'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(recall_hits, 1, "先到的撤回通知保持不变");
    // 较新的本地正文 / 表态 / 计数资格都没有被旧历史覆盖
    let (text, att, only): (String, String, i64) = conn
        .query_row(
            "SELECT text, attitude_data, history_only FROM messages WHERE mid='1500'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .unwrap();
    assert_eq!(text, "本地新正文");
    assert!(att.contains("_wcd_live_attitude"), "较新表态不得被空历史覆盖: {att}");
    assert_eq!(only, 0, "本地已有消息仍是正常资格");
    // 已有消息缺失的媒体待办被补齐
    let media: i64 = conn
        .query_row("SELECT COUNT(*) FROM media_files WHERE fid='F9' AND gid=101", [], |r| r.get(0))
        .unwrap();
    assert_eq!(media, 1, "已存在消息也要核对缺失的媒体任务");
    drop(conn);

    // 补齐历史媒体：失败 / 被设置跳过的待办重新排队，其它群不动
    let conn = Connection::open(&d.db).unwrap();
    conn.execute("UPDATE media_files SET status='failed' WHERE fid='F9'", []).unwrap();
    conn.execute(
        "INSERT INTO media_files(fid,gid,media_type,orig_url,status,created_at) VALUES('G102',102,5,'https://x/2','failed',0)",
        [],
    )
    .unwrap();
    drop(conn);
    let res = action(&d, &id, "media").unwrap();
    assert_eq!(res["requeued"], 1);
    let conn = Connection::open(&d.db).unwrap();
    let st = |fid: &str| -> String {
        conn.query_row("SELECT status FROM media_files WHERE fid=?", [fid], |r| r.get(0))
            .unwrap()
    };
    assert_eq!(st("F9"), "pending");
    assert_eq!(st("G102"), "failed", "其它群的待办不受影响");
}

#[test]
fn stress_history_pages_and_storage_scan() {
    // 生成式假上游：5000 条、100 页（50 条/页），游标不前进就永远取同一段。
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
                .map(|i| row(i, 101, 1_600_000_000 + i as i64, "压力"))
                .collect();
            Ok(json!({"result":true,"messages":rows}))
        }
    }
    let tmp = tempfile::tempdir().unwrap();
    let d = session(tmp.path(), 64);
    let a = d.account.as_ref().unwrap();
    let root = a.root.clone();
    // 存储样本：500 个归档原件 + 400 个缓存（其中 1 个与归档同内容 = 可清理副本）
    for i in 0..500u32 {
        let dir = root.join("media").join("101");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(format!("{i:064x}.png")), format!("arch-{i}")).unwrap();
    }
    let cache = root.join("cache/native");
    fs::create_dir_all(&cache).unwrap();
    for i in 0..400u32 {
        fs::write(cache.join(format!("{:064x}", i + 100000)), format!("cache-{i}")).unwrap();
    }
    fs::write(cache.join(format!("{:064x}", 999999)), "arch-7").unwrap();
    let t0 = std::time::Instant::now();
    let info = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let scan_ms = t0.elapsed().as_millis();
    assert_eq!(info["reclaim"].as_u64().unwrap(), 6, "只有与归档同内容的那个副本可清理（\"arch-7\" 6 字节）");
    assert_eq!(info["plan_items"].as_u64().unwrap(), 1);
    assert!(info["categories"]["images"].as_u64().unwrap() >= 500);
    assert!(info["categories"]["unknown"].as_u64().unwrap() >= 400 * 8);
    // 第二次统计（摘要缓存命中）
    let t1 = std::time::Instant::now();
    let _ = d.api("storage/usage", Params::new(), Value::Null).unwrap();
    let rescan_ms = t1.elapsed().as_millis();

    let groups = [101i64, 102];
    let cx = ctx_of(&d, &groups);
    let id = start(&d, json!({"gids":[101]}));
    let mock = Gen { total: 5000 };
    let t2 = std::time::Instant::now();
    let mut t = Value::Null;
    for _ in 0..130 {
        t = step(&cx, &mock, &id).unwrap();
        if t["state"] == "done" {
            break;
        }
    }
    let hist_ms = t2.elapsed().as_millis();
    assert_eq!(t["state"], "done");
    assert_eq!(t["pages"], 100);
    assert_eq!(t["seen"], 5000);
    assert_eq!(t["added"], 5000);
    assert_eq!(t["existing"], 0);
    eprintln!(
        "STRESS storage_scan={scan_ms}ms rescan={rescan_ms}ms history_5000={hist_ms}ms"
    );
}
