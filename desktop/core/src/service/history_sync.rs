//! 「获取全部历史消息」：独立任务、逐页短事务、断点续传、静默入库。
//!
//! 与 `live.rs` 的增量补抓完全分开：
//!   * 任务状态存 `history_tasks`（每账号、每群一条）；翻页游标是 `max_mid`（字符串，不经过 JS Number）；
//!   * 每页一个 `BEGIN IMMEDIATE` 短事务：消息（`history_only=1`）、去重账本 `history_seen`、
//!     媒体待办 `media_files`、任务计数与下一游标一起提交；任何一步失败整页回滚，游标不动；
//!   * 只有「连续两次空页」才判完成（单次空页可能只是短暂异常）；
//!   * 历史补录的行 `history_only=1`，不计入本机未读；实时/增量再次收到同一条时由 `archive::save` 清 0；
//!   * 预计最早时间 E 只用于提示，不截断：返回比 E 更早的消息照样保存。
use super::*;
use crate::{
    archive,
    upstream::{Failure, Query, Reader},
};
use chrono::{Datelike, FixedOffset, NaiveDate, TimeZone, Timelike};
use std::{thread, time::Duration};

const PAGE: u32 = 50;
const CONFIRM_EMPTY: i64 = 2;
/// 历史任务开始下一页前要求的最低剩余空间（数据库卷）；不足时默认模式转 `no_space`，
/// 「仅同步消息」模式仍可继续（不写媒体待办）。8 MiB 只是防止写爆的底线，不做精细配额。
const MIN_FREE: u64 = 8 * 1024 * 1024;

#[cfg(windows)]
fn disk_free(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut avail = 0u64;
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut avail,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(avail)
}
#[cfg(not(windows))]
fn disk_free(_dir: &Path) -> Option<u64> {
    None
}
/// 测试可注入「剩余空间」（按线程隔离，测试各自独立线程）；`u64::MAX` 表示不覆盖。
#[cfg(test)]
thread_local! {
    pub(crate) static FREE_OVERRIDE: std::cell::Cell<u64> = const { std::cell::Cell::new(u64::MAX) };
}

fn free_bytes(dir: &Path) -> Option<u64> {
    #[cfg(test)]
    {
        let v = FREE_OVERRIDE.with(|c| c.get());
        if v != u64::MAX {
            return Some(v);
        }
    }
    disk_free(dir)
}
/// 空间不足时只允许「仅同步消息」继续（数据库卷仍然可写的前提下）。
fn space_ok(free: Option<u64>, mode: &str) -> bool {
    match free {
        Some(f) => f >= MIN_FREE || mode == "messages",
        None => true,
    }
}

/// 可注入的历史接口（生产用 `Reader`，测试用假上游）。
pub trait Fetcher: Send + Sync {
    fn page(
        &self,
        cookie: &str,
        gid: i64,
        count: u32,
        before: Option<&str>,
    ) -> std::result::Result<Value, Failure>;
}
impl Fetcher for Reader {
    fn page(
        &self,
        cookie: &str,
        gid: i64,
        count: u32,
        before: Option<&str>,
    ) -> std::result::Result<Value, Failure> {
        self.get(
            cookie,
            gid,
            Query::History {
                count,
                before: before.map(str::to_owned),
            },
        )
    }
}

pub(crate) struct Ctx<'a> {
    pub db: &'a Path,
    pub uid: i64,
    pub groups: &'a [i64],
    pub cookie: &'a str,
}

fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Number(n) => n.to_string(),
        _ => String::new(),
    }
}

/// 行里的消息 ID（字符串，无损）。用于翻页游标，不依赖 `archive::parse` 是否认得该消息类型。
fn row_mid(raw: &Value) -> String {
    let info = &raw["info"];
    for v in [&info["id"], &raw["id"], &info["current_version"]] {
        let s = text_of(v).trim().to_string();
        if !s.is_empty() && s != "0" {
            return s;
        }
    }
    String::new()
}

fn num_mid(s: &str) -> Option<u128> {
    if s.is_empty() || s.len() > 32 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u128>().ok()
}

/// 北京时间下「T 回退两个自然年」：闰日回到目标年 2 月最后一天，时分秒毫秒保留。
pub(crate) fn two_years_before(now_ms: i64) -> i64 {
    let tz = FixedOffset::east_opt(8 * 3600).unwrap();
    let Some(dt) = tz.timestamp_millis_opt(now_ms).single() else {
        return now_ms;
    };
    let year = dt.year() - 2;
    let last = days_in_month(year, dt.month());
    let day = dt.day().min(last);
    let Some(naive) = NaiveDate::from_ymd_opt(year, dt.month(), day).and_then(|d| {
        d.and_hms_milli_opt(
            dt.hour(),
            dt.minute(),
            dt.second(),
            dt.nanosecond() / 1_000_000,
        )
    }) else {
        return now_ms;
    };
    tz.from_local_datetime(&naive)
        .single()
        .map(|d| d.timestamp_millis())
        .unwrap_or(now_ms)
}

fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 30,
    }
}

/// `picked` 里的入群时间（若上游给了）；只有能解析成毫秒或日期才用，否则 None。
fn joined_at(row: &Value) -> Option<i64> {
    for key in ["joined_at", "join_time", "joined_ms"] {
        match &row[key] {
            Value::Number(n) => {
                let v = n.as_i64()?;
                return Some(if v < 1_000_000_000_000 { v * 1000 } else { v });
            }
            Value::String(s) => {
                let s = s.trim();
                if s.is_empty() {
                    return None;
                }
                if let Ok(v) = s.parse::<i64>() {
                    // 秒级时间戳（10 位）与毫秒级（13 位）
                    return Some(if v < 1_000_000_000_000 { v * 1000 } else { v });
                }
                // "2023-04-10" / "2023-04-10 12:00:00"：按北京时间当天 00:00（日级精度）
                let date = s.get(..10).and_then(|d| NaiveDate::parse_from_str(d, "%Y-%m-%d").ok())?;
                let mut hm = (0u32, 0u32);
                if let Some(t) = s.get(11..).map(str::trim).filter(|t| t.len() >= 5) {
                    let mut p = t.split(':');
                    hm.0 = p.next()?.parse().ok()?;
                    hm.1 = p.next()?.parse().ok()?;
                }
                let naive = date.and_hms_opt(hm.0, hm.1, 0)?;
                let tz = FixedOffset::east_opt(8 * 3600).unwrap();
                return tz
                    .from_local_datetime(&naive)
                    .single()
                    .map(|d| d.timestamp_millis());
            }
            _ => {}
        }
    }
    None
}

/// 预计最早时间 E = max(有效入群时间, 两年前)。返回 (E, 依据)。
pub(crate) fn expected_from(now_ms: i64, joined: Option<i64>) -> (i64, &'static str) {
    let floor = two_years_before(now_ms);
    match joined {
        // 入群时间明显异常（未来时间、早于 2005 微博上线）视为不可用
        Some(j) if j > 1_104_537_600_000 && j <= now_ms => {
            if j > floor {
                (j, "joined")
            } else {
                (floor, "two_years")
            }
        }
        _ => (floor, "two_years"),
    }
}

fn task_json(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    Ok(json!({
        "id": r.get::<_, String>(0)?,
        "gid": r.get::<_, i64>(1)?,
        "uid": r.get::<_, i64>(2)?,
        "mode": r.get::<_, String>(3)?,
        "state": r.get::<_, String>(4)?,
        "boundary": r.get::<_, String>(5)?,
        "cursor": r.get::<_, String>(6)?,
        "oldest_ts": r.get::<_, i64>(7)?,
        "newest_ts": r.get::<_, i64>(8)?,
        "expected_from": r.get::<_, i64>(9)?,
        "pages": r.get::<_, i64>(10)?,
        "seen": r.get::<_, i64>(11)?,
        "added": r.get::<_, i64>(12)?,
        "existing": r.get::<_, i64>(13)?,
        "confirm": r.get::<_, i64>(14)?,
        "attempts": r.get::<_, i64>(15)?,
        "error": r.get::<_, String>(16)?,
        "retry_at": r.get::<_, i64>(17)?,
        "created_at": r.get::<_, i64>(18)?,
        "updated_at": r.get::<_, i64>(19)?,
        "until_ts": r.get::<_, i64>(20)?,
        "max_msgs": r.get::<_, i64>(21)?,
        "gen": r.get::<_, i64>(22)?,
    }))
}

const TASK_COLS: &str = "id,gid,uid,mode,state,boundary,cursor,oldest_ts,newest_ts,expected_from,pages,seen,added,existing,confirm,attempts,error,retry_at,created_at,updated_at,until_ts,max_msgs,gen";

fn load_task(conn: &Connection, id: &str) -> Result<Option<Value>> {
    use rusqlite::OptionalExtension;
    Ok(conn
        .query_row(
            &format!("SELECT {TASK_COLS} FROM history_tasks WHERE id=?"),
            [id],
            task_json,
        )
        .optional()?)
}

/// 有条件写入：只有任务仍是同一个代次（gen）且仍处于 running 时才落库。
/// 暂停 / 停止 / 重扫 / 继续都会让 gen+1，旧请求（成功页、空页、失败、限流）的迟到响应据此作废。
fn save_running(conn: &Connection, t: &Value, gen: i64) -> Result<bool> {
    let n = conn.execute(
        "UPDATE history_tasks SET state=?,boundary=?,cursor=?,oldest_ts=?,newest_ts=?,pages=?,seen=?,added=?,existing=?,confirm=?,attempts=?,error=?,retry_at=?,updated_at=?,until_ts=?,max_msgs=? WHERE id=? AND gen=? AND state='running'",
        params![
            t["state"].as_str().unwrap_or("queued"),
            t["boundary"].as_str().unwrap_or(""),
            t["cursor"].as_str().unwrap_or(""),
            t["oldest_ts"].as_i64().unwrap_or(0),
            t["newest_ts"].as_i64().unwrap_or(0),
            t["pages"].as_i64().unwrap_or(0),
            t["seen"].as_i64().unwrap_or(0),
            t["added"].as_i64().unwrap_or(0),
            t["existing"].as_i64().unwrap_or(0),
            t["confirm"].as_i64().unwrap_or(0),
            t["attempts"].as_i64().unwrap_or(0),
            t["error"].as_str().unwrap_or(""),
            t["retry_at"].as_i64().unwrap_or(0),
            t["updated_at"].as_i64().unwrap_or(0),
            t["until_ts"].as_i64().unwrap_or(0),
            t["max_msgs"].as_i64().unwrap_or(0),
            t["id"].as_str().unwrap_or(""),
            gen,
        ],
    )?;
    Ok(n == 1)
}

fn backoff(attempts: i64) -> i64 {
    let step = 2000i64.saturating_mul(1i64 << attempts.clamp(0, 5) as u32);
    step.min(120_000)
}

/// 失败：递增退避、保留游标与已提交计数。
fn fail(conn: &Connection, mut t: Value, state: &str, error: &str, now: i64, gen: i64) -> Result<Value> {
    let attempts = t["attempts"].as_i64().unwrap_or(0) + 1;
    t["attempts"] = json!(attempts);
    t["state"] = json!(state);
    t["error"] = json!(error);
    t["retry_at"] = json!(if state == "error" || state == "waiting_login" {
        0
    } else {
        now + backoff(attempts)
    });
    t["updated_at"] = json!(now);
    if !save_running(conn, &t, gen)? {
        // 请求在途时被暂停 / 停止 / 重扫：这次失败不能覆盖新指令。
        let id = t["id"].as_str().unwrap_or("").to_string();
        return load_task(conn, &id)?.ok_or("history task not found".into());
    }
    Ok(t)
}

/// 处理一页：所有网络/解析都在事务外；一页一个短事务；提交前复核任务状态（代次）。
pub(crate) fn step(ctx: &Ctx, fetcher: &dyn Fetcher, task_id: &str) -> Result<Value> {
    let mut conn = Connection::open(ctx.db)?;
    conn.busy_timeout(std::time::Duration::from_secs(15))?;
    conn.execute_batch("PRAGMA foreign_keys=ON")?;
    let Some(mut t) = load_task(&conn, task_id)? else {
        return Err("history task not found".into());
    };
    let gid = t["gid"].as_i64().unwrap_or(0);
    if !ctx.groups.contains(&gid) || t["uid"].as_i64().unwrap_or(0) != ctx.uid {
        return Err("history task out of scope".into());
    }
    let state = t["state"].as_str().unwrap_or("").to_string();
    let gen0 = t["gen"].as_i64().unwrap_or(0);
    let now = now();
    // 先把状态改为 running，但必须仍是读取时的状态与代次（暂停 / 停止在读取后落地时不能抢跑）
    let n = conn.execute(
        "UPDATE history_tasks SET state='running',updated_at=? WHERE id=? AND gen=? AND state=? AND state IN ('queued','running','waiting_net','waiting_rate','no_space')",
        params![now, task_id, gen0, state],
    )?;
    if n == 0 {
        return load_task(&conn, task_id)?.ok_or("history task not found".into());
    }
    t["state"] = json!("running");
    t["updated_at"] = json!(now);
    if t["retry_at"].as_i64().unwrap_or(0) > now {
        return Ok(t);
    }
    // 数据库卷剩余空间：默认模式不足 → no_space（等待清理空间后自动重试）；仅同步消息仍可继续。
    let vol = ctx.db.parent().unwrap_or(Path::new("."));
    if !space_ok(free_bytes(vol), t["mode"].as_str().unwrap_or("default")) {
        let attempts = t["attempts"].as_i64().unwrap_or(0) + 1;
        t["attempts"] = json!(attempts);
        t["state"] = json!("no_space");
        t["error"] = json!("no_space");
        t["retry_at"] = json!(now + backoff(attempts).max(30_000));
        t["updated_at"] = json!(now);
        if !save_running(&conn, &t, gen0)? {
            return load_task(&conn, task_id)?.ok_or("history task not found".into());
        }
        return Ok(t);
    }
    // 范围设置：until_ts（只取该时间及之后的历史）/ max_msgs（每群最多核对条数）
    let until = t["until_ts"].as_i64().unwrap_or(0);
    let max = t["max_msgs"].as_i64().unwrap_or(0);
    if max > 0 && t["seen"].as_i64().unwrap_or(0) >= max {
        t["state"] = json!("done");
        t["error"] = json!("reached_max");
        t["updated_at"] = json!(now);
        if !save_running(&conn, &t, gen0)? {
            return load_task(&conn, task_id)?.ok_or("history task not found".into());
        }
        return Ok(t);
    }
    let cursor = t["cursor"].as_str().unwrap_or("").to_string();
    let before = (!cursor.is_empty()).then_some(cursor.as_str());
    let data = match fetcher.page(ctx.cookie, gid, PAGE, before) {
        Ok(v) => v,
        Err(Failure::Expired) => {
            return fail(&conn, t, "waiting_login", "login", now, gen0);
        }
        Err(Failure::Rejected) => {
            let next_attempt = t["attempts"].as_i64().unwrap_or(0) + 1;
            let state = if next_attempt >= 5 { "error" } else { "waiting_net" };
            return fail(&conn, t, state, "rejected", now, gen0);
        }
        Err(Failure::RateLimited) => {
            // 429 限流：单列 waiting_rate，退避至少 30 秒（与网络错误分开显示）
            let attempts = t["attempts"].as_i64().unwrap_or(0) + 1;
            t["attempts"] = json!(attempts);
            t["state"] = json!("waiting_rate");
            t["error"] = json!("rate_limited");
            t["retry_at"] = json!(now + backoff(attempts).max(30_000));
            t["updated_at"] = json!(now);
            if !save_running(&conn, &t, gen0)? {
                return load_task(&conn, task_id)?.ok_or("history task not found".into());
            }
            return Ok(t);
        }
        Err(Failure::Network) => {
            return fail(&conn, t, "waiting_net", "network", now, gen0);
        }
    };
    let Some(rows) = data["messages"].as_array() else {
        return fail(&conn, t, "waiting_net", "rejected", now, gen0);
    };
    if rows.is_empty() {
        // 单次空页不判完成：连续两次空页（同一游标重放）才算到达可确认的边界。
        let confirm = t["confirm"].as_i64().unwrap_or(0) + 1;
        t["confirm"] = json!(confirm);
        t["attempts"] = json!(0);
        t["error"] = json!("");
        t["retry_at"] = json!(0);
        t["updated_at"] = json!(now);
        if confirm >= CONFIRM_EMPTY {
            t["state"] = json!("done");
        }
        if !save_running(&conn, &t, gen0)? {
            // 请求在途时被暂停 / 停止：迟到的空页不能把任务改回运行中 / done。
            return load_task(&conn, task_id)?.ok_or("history task not found".into());
        }
        return Ok(t);
    }
    // ── 解析（事务外）───────────────────────────────────────────────
    let mut msgs: Vec<Value> = Vec::new();
    let mut lowest: Option<(u128, String)> = None;
    for raw in rows {
        let m = row_mid(raw);
        if !m.is_empty() {
            if let Some(n) = num_mid(&m) {
                if lowest.as_ref().is_none_or(|(cur, _)| n < *cur) {
                    lowest = Some((n, m));
                }
            }
        }
        match archive::parse(raw, gid) {
            Ok(Some(msg)) => {
                if integer(&msg["gid"]) != Some(gid) {
                    return fail(&conn, t, "error", "foreign_message", now, gen0);
                }
                msgs.push(msg);
            }
            Ok(None) => {}, // 已知的非消息事件（表态 / 系统提示等）或缺少 mid 的行
            Err(_) => return fail(&conn, t, "error", "bad_message", now, gen0),
        }
    }
    let Some((_, next_cursor)) = lowest else {
        return fail(&conn, t, "error", "missing_cursor", now, gen0);
    };
    // 游标必须严格向更早推进：重复 / 回退都说明协议没前进，保留断点并有限重试。
    let prev = num_mid(t["cursor"].as_str().unwrap_or(""));
    if let Some(prev) = prev {
        if num_mid(&next_cursor).is_none_or(|n| n >= prev) {
            let attempts = t["attempts"].as_i64().unwrap_or(0) + 1;
            t["attempts"] = json!(attempts);
            t["error"] = json!("no_progress");
            t["updated_at"] = json!(now);
            if attempts >= 3 {
                t["state"] = json!("error");
                t["retry_at"] = json!(0);
            } else {
                t["retry_at"] = json!(now + backoff(attempts));
            }
            if !save_running(&conn, &t, gen0)? {
                return load_task(&conn, task_id)?.ok_or("history task not found".into());
            }
            return Ok(t);
        }
    }
    // ── 范围裁剪（until_ts / max_msgs）────────────────────────────
    // 页内行按时间升序（旧→新）。截止日期：只保留 created_at >= until 的；条数上限：
    // 只保留本页最新的 remaining 条（丢掉更旧的半边，不会在保留段中间留洞）。
    let mut stop_until = false;
    let mut stop_max = false;
    if until > 0 {
        let before_n = msgs.len();
        msgs.retain(|m| m["created_at"].as_i64().unwrap_or(0) >= until);
        stop_until = msgs.len() < before_n;
    }
    if max > 0 {
        let remaining = max - t["seen"].as_i64().unwrap_or(0);
        if remaining <= 0 {
            stop_max = true;
            msgs.clear();
        } else if msgs.len() as i64 > remaining {
            let keep_from = msgs.len() - remaining as usize;
            msgs.drain(..keep_from);
            stop_max = true;
        }
    }
    if msgs.is_empty() && (stop_until || stop_max) {
        t["state"] = json!("done");
        t["error"] = json!(if stop_until { "reached_until" } else { "reached_max" });
        t["updated_at"] = json!(now);
        if !save_running(&conn, &t, gen0)? {
            return load_task(&conn, task_id)?.ok_or("history task not found".into());
        }
        return Ok(t);
    }
    // ── 提交（一页一个短事务）───────────────────────────────────────
    let mode = t["mode"].as_str().unwrap_or("default").to_string();
    let created: Vec<i64> = msgs
        .iter()
        .map(|m| m["created_at"].as_i64().unwrap_or(0))
        .collect();
    let page_min = created.iter().copied().min().unwrap_or(0);
    let page_max = created.iter().copied().max().unwrap_or(0);
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let (live_state, live_gen): (String, i64) = tx.query_row(
        "SELECT state, gen FROM history_tasks WHERE id=?",
        [task_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    if live_state != "running" || live_gen != gen0 {
        // 请求在途时被暂停 / 停止 / 重扫：迟到的整页直接丢弃，游标与计数都不动。
        tx.rollback()?;
        return load_task(&conn, task_id)?.ok_or("history task not found".into());
    }
    // 图片白名单（config.image_whitelist）与文件自动下载开关：历史入队与实时 / 增量同一口径
    let whitelist: String = {
        use rusqlite::OptionalExtension;
        tx.query_row("SELECT value FROM config WHERE key='image_whitelist'", [], |r| r.get(0))
            .optional()?
            .unwrap_or_default()
    };
    let files_auto = super::file_media::file_auto_enabled(&tx);
    let mut added = 0i64;
    let mut inserted_refs = Vec::new();
    let mut existing = 0i64;
    let mut seen_new = 0i64;
    for msg in &msgs {
        let mid = msg["mid"].as_str().unwrap_or("").to_string();
        if tx.execute(
            "INSERT OR IGNORE INTO history_seen(task,mid) VALUES(?,?)",
            params![task_id, mid],
        )? == 0
        {
            continue; // 重叠页 / 重放：已核对过，不重复计数
        }
        seen_new += 1;
        let exists: Option<(i64, i64)> = {
            use rusqlite::OptionalExtension;
            tx.query_row(
                "SELECT COALESCE(history_only,0), gid FROM messages WHERE mid=?",
                [&mid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
        };
        if let Some((_, other)) = exists {
            if other != gid {
                // 同一个 mid 在别的群已经存在：不做任何覆盖，整页停下报告冲突。
                tx.rollback()?;
                return fail(&conn, t, "error", "conflict", now, gen0);
            }
        }
        match exists {
            Some(_) => existing += 1,
            None => {
                let values = archive::field_values(msg, now)?;
                let sql = format!(
                    "INSERT OR IGNORE INTO messages ({},history_only) VALUES ({},1)",
                    archive::FIELDS,
                    crate::history::marks(values.len())
                );
                let inserted = tx.execute(&sql, rusqlite::params_from_iter(values))?;
                if inserted > 0 {
                    added += 1;
                    inserted_refs.push(json!({"mid":mid,"ts":msg["created_at"]}));
                } else {
                    existing += 1
                }
            }
        }
        if mode != "messages" {
            if let (Some(kind @ (1 | 5)), Some(fid)) = (
                integer(&msg["media_type"]),
                msg["fid"].as_str().filter(|s| !s.is_empty()),
            ) {
                // 与实时入队（Account::enqueue）共用资格判定：白名单外的图片不入队；
                // 附件开关关着时登记为 deferred（不自动联网），打开后由文件设置回收为 pending。
                let sender = integer(&msg["sender_id"]).unwrap_or_default();
                let allowed = match kind {
                    1 => super::file_media::image_allowed_list(&whitelist, sender),
                    _ => true,
                };
                if allowed {
                    let status = if kind == 5 && !files_auto { "deferred" } else { "pending" };
                    tx.execute(
                        "INSERT OR IGNORE INTO media_files(fid,gid,mid,media_type,orig_url,created_at,status) VALUES(?,?,?,?,?,?,?)",
                        params![fid, gid, mid, kind, msg["media_orig_url"].as_str().unwrap_or(""), now, status],
                    )?;
                }
            }
        }
    }
    t["boundary"] = json!(if t["boundary"].as_str().unwrap_or("").is_empty() {
        page_max.to_string()
    } else {
        t["boundary"].as_str().unwrap_or("").to_string()
    });
    t["cursor"] = json!(next_cursor);
    let old_min = t["oldest_ts"].as_i64().unwrap_or(0);
    t["oldest_ts"] = json!(if old_min == 0 { page_min } else { old_min.min(page_min) });
    t["newest_ts"] = json!(t["newest_ts"].as_i64().unwrap_or(0).max(page_max));
    t["pages"] = json!(t["pages"].as_i64().unwrap_or(0) + 1);
    t["seen"] = json!(t["seen"].as_i64().unwrap_or(0) + seen_new);
    t["added"] = json!(t["added"].as_i64().unwrap_or(0) + added);
    t["existing"] = json!(t["existing"].as_i64().unwrap_or(0) + existing);
    t["confirm"] = json!(0);
    t["attempts"] = json!(0);
    t["error"] = json!("");
    t["retry_at"] = json!(0);
    t["updated_at"] = json!(now);
    let updated = tx.execute(
        "UPDATE history_tasks SET boundary=?,cursor=?,oldest_ts=?,newest_ts=?,pages=?,seen=?,added=?,existing=?,confirm=0,attempts=0,error='',retry_at=0,updated_at=? WHERE id=? AND gen=? AND state='running'",
        params![
            t["boundary"].as_str().unwrap_or(""),
            t["cursor"].as_str().unwrap_or(""),
            t["oldest_ts"].as_i64().unwrap_or(0),
            t["newest_ts"].as_i64().unwrap_or(0),
            t["pages"].as_i64().unwrap_or(0),
            t["seen"].as_i64().unwrap_or(0),
            t["added"].as_i64().unwrap_or(0),
            t["existing"].as_i64().unwrap_or(0),
            now,
            task_id,
            gen0
        ],
    )?;
    if updated != 1 {
        tx.rollback()?;
        return load_task(&conn, task_id)?.ok_or("history task not found".into());
    }
    tx.commit()?;
    if stop_until || stop_max || (max > 0 && t["seen"].as_i64().unwrap_or(0) >= max) {
        t["state"] = json!("done");
        t["error"] = json!(if stop_until { "reached_until" } else { "reached_max" });
        t["updated_at"] = json!(now);
        if !save_running(&conn, &t, gen0)? {
            return load_task(&conn, task_id)?.ok_or("history task not found".into());
        }
    }
    // 仅通知本页已提交的新行。正文仍按需通过 bymids 从当前账号读取。
    if !inserted_refs.is_empty() {
        t["inserted"] = Value::Array(inserted_refs);
    }
    Ok(t)
}

/// 下一个到点的任务（按最近更新轮转，单账号同时只有一个历史请求在途）。
fn next_task(db: &Path) -> Option<String> {
    let conn = Connection::open(db).ok()?;
    conn.query_row(
        "SELECT id FROM history_tasks WHERE state IN ('queued','running','waiting_net','waiting_rate','no_space') AND retry_at<=? ORDER BY updated_at ASC LIMIT 1",
        [now()],
        |r| r.get::<_, String>(0),
    )
    .ok()
}

fn new_id(gid: i64, uid: i64, now: i64) -> String {
    let mut rnd = [0u8; 8];
    let _ = getrandom::fill(&mut rnd);
    format!("{gid:x}{uid:x}{now:x}{:x}", u64::from_le_bytes(rnd))
}

impl ChatService {
    /// 预计最早时间 E：`history/estimate?gids=…`。
    pub(super) fn history_estimate(&self, ids: &[i64]) -> Result<Value> {
        let h = History::open(&self.db)?;
        let now_ms = now();
        let mut items = vec![];
        for gid in ids {
            let row = self
                .account
                .as_ref()
                .and_then(|a| a.picked.as_array()?.iter().find(|v| integer(&v["id"]) == Some(*gid)).cloned())
                .unwrap_or(json!({}));
            let joined = joined_at(&row);
            let (e, basis) = expected_from(now_ms, joined);
            let (count, earliest, latest): (i64, Option<i64>, Option<i64>) = h.0.query_row(
                "SELECT COUNT(*),MIN(created_at),MAX(created_at) FROM messages WHERE gid=?",
                [*gid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )?;
            let name = self
                .groups_named(*gid)
                .or_else(|| row["name"].as_str().map(str::to_owned))
                .unwrap_or_default();
            items.push(json!({
                "gid": gid, "name": name,
                "expected_from": e, "basis": basis, "joined_ms": joined,
                "local_count": count, "local_earliest": earliest.unwrap_or(0), "local_latest": latest.unwrap_or(0),
            }));
        }
        Ok(json!({"ok": true, "now_ms": now_ms, "timezone": "+08:00", "items": items}))
    }

    fn groups_named(&self, gid: i64) -> Option<String> {
        let a = self.account.as_ref()?;
        a.picked
            .as_array()?
            .iter()
            .find(|v| integer(&v["id"]) == Some(gid))
            .and_then(|v| v["name"].as_str().map(str::to_owned))
    }

    fn history_task_view(&self, h: &History, t: &Value) -> Value {
        let gid = t["gid"].as_i64().unwrap_or(0);
        let (saved, pending): (i64, i64) = h
            .0
            .query_row(
                "SELECT COALESCE(SUM(status='done'),0), COALESCE(SUM(status IN ('pending','failed','deferred')),0) FROM media_files WHERE gid=? AND media_type IN (1,5)",
                [gid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        let mut v = t.clone();
        v["name"] = json!(self.groups_named(gid).unwrap_or_default());
        v["media_saved"] = json!(saved);
        v["media_pending"] = json!(pending);
        v
    }

    /// `history/tasks`：当前账号的历史任务（含媒体计数）。
    pub(super) fn history_tasks(&self) -> Result<Value> {
        let h = History::open(&self.db)?;
        let mut stmt = h.0.prepare(&format!(
            "SELECT {TASK_COLS} FROM history_tasks ORDER BY created_at DESC LIMIT 60"
        ))?;
        let rows: Vec<Value> = stmt
            .query_map([], task_json)?
            .flatten()
            .collect();
        let items: Vec<Value> = rows.iter().map(|t| self.history_task_view(&h, t)).collect();
        let active = items
            .iter()
            .filter(|t| {
                matches!(
                    t["state"].as_str().unwrap_or(""),
                    "queued" | "running" | "waiting_net" | "waiting_rate" | "waiting_login" | "paused"
                )
            })
            .count();
        Ok(json!({"ok": true, "items": items, "active": active}))
    }

    /// `history/start`：为选中的群创建（或返回已有的）历史任务。重复点击返回同一任务。
    pub(super) fn history_start(&self, body: &Value) -> Result<Value> {
        if !self.credentials_valid(body) {
            return Err("请重新打开设置并确认当前账号".into());
        }
        let a = self.account.as_ref().ok_or("offline")?;
        let raw = body["gids"].as_array().ok_or("请选择要获取历史消息的群")?;
        if raw.is_empty() || raw.len() > 100 {
            return Err("请选择要获取历史消息的群".into());
        }
        let mut gids: Vec<i64> = Vec::new();
        for v in raw {
            let g = integer(v).filter(|g| self.groups.contains(g)).ok_or("群不在当前账号的监控范围内")?;
            if !gids.contains(&g) {
                gids.push(g);
            }
        }
        let mode = match body["mode"].as_str().unwrap_or("default") {
            "messages" => "messages",
            _ => "default",
        };
        let now_ms = now();
        // 可选范围：截止日期（只取该时间及之后，毫秒）与每群最多条数；0 = 不限
        let until_ts = match &body["until_ts"] {
            Value::Null => 0,
            v => integer(v)
                .filter(|t| *t > 0 && *t <= now_ms + 86_400_000)
                .ok_or("截止日期无效")?,
        };
        let max_msgs = match &body["max_msgs"] {
            Value::Null => 0,
            v => integer(v)
                .filter(|n| (1..=2_000_000).contains(n))
                .ok_or("条数上限无效（1–2000000）")?,
        };
        let mut conn = Connection::open(&self.db)?;
        conn.busy_timeout(std::time::Duration::from_secs(15))?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut ids_out = vec![];
        for gid in &gids {
            let existing: Option<String> = {
                use rusqlite::OptionalExtension;
                tx.query_row(
                    "SELECT id FROM history_tasks WHERE gid=? AND state NOT IN ('done','stopped') ORDER BY created_at DESC LIMIT 1",
                    [gid],
                    |r| r.get(0),
                )
                .optional()?
            };
            if let Some(id) = existing {
                ids_out.push(id);
                continue;
            }
            let row = a
                .picked
                .as_array()
                .and_then(|arr| arr.iter().find(|v| integer(&v["id"]) == Some(*gid)))
                .cloned()
                .unwrap_or(json!({}));
            let (e, _) = expected_from(now_ms, joined_at(&row));
            let id = new_id(*gid, a.uid, now_ms);
            tx.execute(
                "INSERT INTO history_tasks(id,gid,uid,mode,state,expected_from,created_at,updated_at,until_ts,max_msgs) VALUES(?,?,?,?,?,?,?,?,?,?)",
                params![id, gid, a.uid, mode, "queued", e, now_ms, now_ms, until_ts, max_msgs],
            )?;
            ids_out.push(id);
        }
        tx.commit()?;
        drop(conn);
        let h = History::open(&self.db)?;
        let mut items = vec![];
        for id in ids_out {
            if let Some(t) = load_task(&h.0, &id)? {
                items.push(self.history_task_view(&h, &t));
            }
        }
        Ok(json!({"ok": true, "items": items}))
    }

    /// `history/task`：pause / resume / stop / retry / rescan。
    pub(super) fn history_action(&self, body: &Value) -> Result<Value> {
        if !self.credentials_valid(body) {
            return Err("请重新打开设置并确认当前账号".into());
        }
        let id = body["id"].as_str().filter(|s| !s.is_empty() && s.len() <= 64).ok_or("缺少任务编号")?;
        let action = body["action"].as_str().unwrap_or("");
        let conn = Connection::open(&self.db)?;
        conn.busy_timeout(std::time::Duration::from_secs(15))?;
        let Some(t) = load_task(&conn, id)? else {
            return Err("任务不存在".into());
        };
        let gid = t["gid"].as_i64().unwrap_or(0);
        if !self.groups.contains(&gid) {
            return Err("任务不在当前账号的群范围内".into());
        }
        let state = t["state"].as_str().unwrap_or("").to_string();
        let now_ms = now();
        // (目标状态, 允许的当前状态谓词, 清错误, 清 attempts/retry_at, 清 confirm)
        // 所有指令都让 gen+1：在途请求（成功页 / 空页 / 失败 / 限流）的迟到响应据此作废。
        let (next_state, allow, clear_err, clear_tries, clear_confirm) = match action {
            "pause" => {
                if !matches!(state.as_str(), "queued" | "running" | "waiting_net" | "waiting_rate" | "waiting_login" | "no_space") {
                    return Err("当前状态不能暂停".into());
                }
                ("paused", "state IN ('queued','running','waiting_net','waiting_rate','waiting_login','no_space')", false, false, false)
            }
            "stop" => {
                if state == "done" {
                    return Err("任务已完成".into());
                }
                if state == "stopped" {
                    return Err("任务已经停止".into());
                }
                ("stopped", "state <> 'done' AND state <> 'stopped'", false, false, false)
            }
            "resume" | "retry" => {
                if !matches!(
                    state.as_str(),
                    "paused" | "stopped" | "error" | "waiting_login" | "no_space"
                ) {
                    return Err("当前状态不能继续".into());
                }
                ("queued", "state IN ('paused','stopped','error','waiting_login','no_space')", true, true, false)
            }
            "rescan" => {
                if matches!(state.as_str(), "running" | "queued") {
                    return Err("任务正在进行中".into());
                }
                // 只补缺：保留已提交计数与游标，从上次边界继续核对/补翻。
                ("queued", "state NOT IN ('running','queued')", true, true, true)
            }
            "media" => {
                // 补齐可访问的历史媒体：把该群失败 / 因设置跳过的媒体待办重新排回 pending
                // （下载器仍按现有图片白名单 / 文件设置处理，不会越权下载）。
                let n = conn.execute(
                    "UPDATE media_files SET status='pending', attempts=0 WHERE gid=? AND media_type IN (1,5) AND status IN ('failed','deferred')",
                    [gid],
                )?;
                let h = History::open(&self.db)?;
                return Ok(json!({"ok": true, "requeued": n, "task": self.history_task_view(&h, &t)}));
            }
            _ => return Err("不支持的操作".into()),
        };
        let gen_now = t["gen"].as_i64().unwrap_or(0);
        let n = conn.execute(
            &format!(
                "UPDATE history_tasks SET state=?, error=CASE WHEN {clear_err} THEN '' ELSE error END, attempts=CASE WHEN {clear_tries} THEN 0 ELSE attempts END, retry_at=CASE WHEN {clear_tries} THEN 0 ELSE retry_at END, confirm=CASE WHEN {clear_confirm} THEN 0 ELSE confirm END, updated_at=?, gen=gen+1 WHERE id=? AND gid=? AND uid=? AND gen=? AND {allow}"
            ),
            params![next_state, now_ms, id, gid, self.account.as_ref().map(|a| a.uid).unwrap_or(0), gen_now],
        )?;
        if n == 0 {
            return Err("任务状态刚刚变化，请再试一次".into());
        }
        drop(conn);
        let h = History::open(&self.db)?;
        let fresh = load_task(&h.0, id)?.ok_or("任务不存在")?;
        Ok(json!({"ok": true, "task": self.history_task_view(&h, &fresh)}))
    }
}

impl account::Account {
    /// 后台历史任务工作线程：每账号同时只有一个历史请求在途，逐页提交并推事件。
    pub(super) fn history_worker(self: &Arc<Self>) {
        let a = self.clone();
        thread::spawn(move || {
            let mut reader: Option<Reader> = None;
            loop {
                thread::sleep(Duration::from_millis(600));
                if a.status()["state"] == "expired" {
                    continue;
                }
                let Some(id) = next_task(&a.db) else {
                    continue;
                };
                if reader.is_none() {
                    reader = Reader::new().ok();
                }
                let Some(r) = reader.as_ref() else {
                    thread::sleep(Duration::from_secs(5));
                    continue;
                };
                let groups: Vec<i64> = a
                    .picked
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| integer(&v["id"]))
                    .collect();
                let ctx = Ctx {
                    db: &a.db,
                    uid: a.uid,
                    groups: &groups,
                    cookie: &a.cookie,
                };
                if let Ok(t) = step(&ctx, r, &id) {
                    if t["state"] == "waiting_login" {
                        a.state("expired");
                    }
                    a.notify(json!({"type": "history_task", "task": t, "server_time": now()}));
                }
                thread::sleep(Duration::from_millis(450));
            }
        });
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod more_tests;

#[cfg(test)]
mod extra_tests;

#[cfg(test)]
mod scope_tests;
