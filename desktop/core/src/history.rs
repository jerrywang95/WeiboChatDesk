use rusqlite::{params_from_iter, types::Value, Connection, OpenFlags, OptionalExtension, Result};
use serde_json::{json, Value as Json};
use std::{collections::{HashMap, HashSet}, path::Path, time::{Duration, SystemTime, UNIX_EPOCH}};

pub struct History(pub(crate) Connection);
#[cfg(test)]
#[test]
fn title_periods_include_past_renewals_and_clip_query_by_group_and_day() {
    let h = History(Connection::open_in_memory().unwrap());
    h.0.execute_batch("CREATE TABLE messages(gid INTEGER, created_at INTEGER, raw_json TEXT)").unwrap();
    let day = 86_400_000i64;
    let start = 100 * day;
    for (gid, offset, name) in [(1,-day,"早鸟"),(1,-3,"早鸟"),(1,7,"早鸟"),(1,day,"夜猫"),(1,-6*day,"龙王"),(2,1,"百灵")] {
        let notice = json!({"info":{"data":{"title":{"value":name,"scheme":"identifierList"},"nick":{"scheme":"userinfo?uid=77"}}}});
        h.0.execute("INSERT INTO messages VALUES (?, ?, ?)",rusqlite::params![gid,start+offset,notice.to_string()]).unwrap();
    }
    let periods = h.title_periods(1,start,true).unwrap();
    let titles = periods["77"].as_array().unwrap();
    assert_eq!(titles.len(),3);
    assert_eq!(titles[0]["since"],start+7);
    assert_eq!(titles[1]["since"],start-3);
    assert_eq!(titles[2]["until"],start+day);
}
pub type Record = HashMap<String, Value>;
pub type Cursor = (i64, i64);
const COLUMNS:&str="id,mid,gid,msg_type,msg_type_name,media_type,sender_id,sender_name,text,fid,media_orig_url,media_local_path,url_objects,pic_infos,template,template_data,recall_mids,recall_by,attitude_data,created_at,raw_json,COALESCE(history_only,0) AS history_only";

pub(crate) fn marks(n: usize) -> String {
    std::iter::repeat_n("?", n).collect::<Vec<_>>().join(",")
}

impl History {
    pub fn open(path: &Path) -> Result<Self> {
        let db = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        db.busy_timeout(Duration::from_secs(20))?;
        // Pin one snapshot across anchor, page, and full message fetch.
        db.execute_batch("BEGIN DEFERRED")?;
        Ok(Self(db))
    }
    fn index(&self, gids: &[i64]) -> Result<&'static str> {
        if gids.len()==1 && self.0.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_msg_gid_ctime')",[],|r|r.get::<_,bool>(0))?{
            Ok(" INDEXED BY idx_msg_gid_ctime")
        }else{Ok("")}
    }
    pub fn counts(&self, watermarks: HashMap<i64, i64>) -> Result<HashMap<i64, i64>> {
        let mut stmt = self.0.prepare(&format!(
            "SELECT COUNT(*) FROM messages{} WHERE gid=? AND created_at>? AND COALESCE(history_only,0)=0",
            self.index(&[1])?
        ))?;
        watermarks
            .into_iter()
            .map(|(gid, ts)| Ok((gid, stmt.query_row([gid, ts], |r| r.get(0))?)))
            .collect()
    }
    pub fn latest(&self, gid: i64) -> Result<i64> {
        Ok(self
            .0
            .query_row(
                "SELECT MAX(created_at) FROM messages WHERE gid=?",
                [gid],
                |r| r.get::<_, Option<i64>>(0),
            )?
            .unwrap_or_default())
    }
    fn ids(
        &self,
        gids: &[i64],
        condition: &str,
        args: &[i64],
        ascending: bool,
        limit: i64,
    ) -> Result<Vec<i64>> {
        if gids.is_empty() {
            return Ok(vec![]);
        }
        let dir = if ascending { "ASC" } else { "DESC" };
        let mut stmt = self.0.prepare(&format!(
            "SELECT id FROM messages{} WHERE gid IN ({}) {condition}
            ORDER BY created_at {dir},id {dir} LIMIT ?",
            self.index(gids)?,
            marks(gids.len())
        ))?;
        let mut ids = stmt
            .query_map(
                params_from_iter(gids.iter().chain(args).chain([&limit])),
                |r| r.get(0),
            )?
            .collect::<Result<Vec<_>>>()?;
        if !ascending {
            ids.reverse()
        }
        Ok(ids)
    }
    pub fn page(
        &self,
        gids: &[i64],
        cursor: Option<Cursor>,
        newer: bool,
        limit: i64,
    ) -> Result<Vec<i64>> {
        match (cursor, newer) {
            (None, _) => self.ids(gids, "", &[], newer, limit),
            (Some((ts, 0)), true) => self.ids(gids, "AND created_at>=?", &[ts], true, limit),
            (Some((ts, id)), true) => {
                self.ids(gids, "AND (created_at,id)>(?,?)", &[ts, id], true, limit)
            }
            (Some((ts, id)), false) => self.ids(
                gids,
                "AND (created_at,id)<(?,?)",
                &[ts, if id == 0 { 1 << 62 } else { id }],
                false,
                limit,
            ),
        }
    }
    /// 同 `page`，但 `visible_only=true` 时排除历史补录行（`history_only=1`）——首条未读等
    /// 「未读资格」查询专用；普通翻页 / 搜索仍用 `page`（包含历史补录行）。
    pub fn page_visible(
        &self,
        gids: &[i64],
        cursor: Option<Cursor>,
        newer: bool,
        limit: i64,
        visible_only: bool,
    ) -> Result<Vec<i64>> {
        if !visible_only {
            return self.page(gids, cursor, newer, limit);
        }
        let vis = " AND COALESCE(history_only,0)=0";
        match (cursor, newer) {
            (None, _) => self.ids(gids, vis, &[], newer, limit),
            (Some((ts, 0)), true) => self.ids(gids, &format!("AND created_at>=?{vis}"), &[ts], true, limit),
            (Some((ts, id)), true) => {
                self.ids(gids, &format!("AND (created_at,id)>(?,?){vis}"), &[ts, id], true, limit)
            }
            (Some((ts, id)), false) => self.ids(
                gids,
                &format!("AND (created_at,id)<(?,?){vis}"),
                &[ts, if id == 0 { 1 << 62 } else { id }],
                false,
                limit,
            ),
        }
    }
    /// 当前佩戴中的群头衔：uid -> [{name, icon, since, until}]。
    /// 普通头衔按获得通知起算 1 天，龙王 1 周；与 Python `store.active_titles` 同口径。
    pub fn active_titles(&self, gid: i64) -> Result<Json> {
        let now_ms = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64;
        self.title_periods(gid, now_ms, false)
    }
    // Include every award overlapping the requested UTC day, including renewals.
    pub fn title_periods(&self, gid: i64, now_ms: i64, history: bool) -> Result<Json> {
        let cutoff = now_ms.saturating_sub(8 * 86_400_000i64);
        let end = now_ms.saturating_add(if history { 86_400_000 } else { 60_001 });
        let mut stmt = self.0.prepare(
            "SELECT created_at, raw_json FROM messages \
             WHERE gid=? AND created_at>=? AND created_at<? AND raw_json LIKE '%identifierList%' \
             ORDER BY created_at DESC",
        )?;
        let mut rows = stmt.query(rusqlite::params![gid, cutoff, end])?;
        let mut out = serde_json::Map::new();
        let mut seen: HashSet<(String, String)> = HashSet::new();
        while let Some(r) = rows.next()? {
            let created: i64 = r.get(0)?;
            let raw: String = r.get::<_, Option<String>>(1)?.unwrap_or_default();
            let Ok(v) = serde_json::from_str::<Json>(&raw) else { continue };
            // 两种入库形状：历史接口把模板字段放在 info.{data,icon}；
            // 实时推送/部分补抓是扁平的 data/icon。两种都要认。
            let info = &v["info"];
            let data = if v["data"].is_object() { &v["data"] } else { &info["data"] };
            let name = data["title"]["value"].as_str().unwrap_or("").trim().to_string();
            let scheme = data["nick"]["scheme"].as_str().unwrap_or("");
            let uid = scheme
                .split("uid=")
                .nth(1)
                .map(|s| s.chars().take_while(|c| c.is_ascii_digit()).collect::<String>())
                .unwrap_or_default();
            if name.is_empty() || uid.is_empty() {
                continue;
            }
            if !history && !seen.insert((uid.clone(), name.clone())) {
                continue;
            }
            let dur: i64 = if name == "龙王" { 7 * 86_400_000 } else { 86_400_000 };
            if created <= 0 || now_ms.saturating_sub(created) >= dur {
                continue;
            }
            let mut icon = v["icon"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| info["icon"].as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if !icon.starts_with("https://") {
                icon = match name.as_str() {
                    "早鸟" => "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpQAjIpj1608878595.png",
                    "夜猫" => "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpGR7ezR1618913781.png",
                    "锦鲤" => "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpdjS3lm1640852290.png",
                    "百灵" => "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpGgkggI1641885451.png",
                    "龙王" => "https://d.sinaimg.cn/prd/100/2062/2026/12/04/45_45.png",
                    _ => "",
                }
                .to_string();
            }
            let arr = out.entry(uid).or_insert_with(|| json!([]));
            if let Some(a) = arr.as_array_mut() {
                a.push(json!({"name": name, "icon": icon, "since": created, "until": created.saturating_add(dur)}));
            }
        }
        Ok(Json::Object(out))
    }
    pub fn around(&self, gids: &[i64], mid: &str, before: i64, after: i64) -> Result<Vec<i64>> {
        let anchor = self
            .0
            .query_row(
                &format!(
                    "SELECT created_at,id FROM messages WHERE gid IN ({}) AND mid=?",
                    marks(gids.len())
                ),
                params_from_iter(
                    gids.iter()
                        .copied()
                        .map(Value::Integer)
                        .chain([Value::Text(mid.to_owned())]),
                ),
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some(cursor) = anchor else {
            return Ok(vec![]);
        };
        let mut ids = self.page(gids, Some(cursor), false, before)?;
        ids.push(cursor.1);
        ids.extend(self.page(gids, Some(cursor), true, after)?);
        Ok(ids)
    }
    pub fn day(&self, gids: &[i64], start: i64, limit: i64) -> Result<(Vec<i64>, i64)> {
        let range = [
            start,
            start
                .checked_add(86400000)
                .ok_or(rusqlite::Error::InvalidQuery)?,
        ];
        let cond = "AND created_at>=? AND created_at<?";
        let total = self.0.query_row(
            &format!(
                "SELECT COUNT(*) FROM messages{} WHERE gid IN ({}) {cond}",
                self.index(gids)?,
                marks(gids.len())
            ),
            params_from_iter(gids.iter().chain(&range)),
            |r| r.get(0),
        )?;
        Ok((self.ids(gids, cond, &range, true, limit)?, total))
    }
    pub(crate) fn records(&self, condition: &str, params: Vec<Value>) -> Result<Vec<Record>> {
        let has_attitude = self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='attitude_data')",
            [],
            |r| r.get::<_, bool>(0),
        )?;
        let mut cols = if has_attitude {
            COLUMNS.to_owned()
        } else {
            COLUMNS.replace("attitude_data", "'{}' AS attitude_data")
        };
        let has_history_only = self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name='history_only')",
            [],
            |r| r.get::<_, bool>(0),
        )?;
        if !has_history_only {
            cols = cols.replace("COALESCE(history_only,0) AS history_only", "0 AS history_only");
        }
        let mut stmt = self
            .0
            .prepare(&format!("SELECT {cols} FROM messages WHERE {condition}"))?;
        let names: Vec<_> = stmt.column_names().into_iter().map(str::to_owned).collect();
        let rows = stmt.query_map(params_from_iter(params), |row| {
            names
                .iter()
                .enumerate()
                .map(|(i, k)| Ok((k.clone(), row.get(i)?)))
                .collect()
        })?;
        rows.collect()
    }
    pub fn fetch(&self, gids: &[i64], ids: &[i64]) -> Result<Vec<Record>> {
        if ids.is_empty() || gids.is_empty() {
            return Ok(vec![]);
        }
        let rows = self.records(
            &format!(
                "id IN ({}) AND gid IN ({})",
                marks(ids.len()),
                marks(gids.len())
            ),
            ids.iter()
                .chain(gids)
                .copied()
                .map(Value::Integer)
                .collect(),
        )?;
        let mut by_id: HashMap<_, _> = rows
            .into_iter()
            .filter_map(|r| match r["id"] {
                Value::Integer(id) => Some((id, r)),
                _ => None,
            })
            .collect();
        Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
    }
    pub fn by_mids(&self, gid: Option<i64>, mids: Vec<String>) -> Result<Vec<Record>> {
        if mids.is_empty() {
            return Ok(vec![]);
        }
        let scope = if gid.is_some() { "gid=? AND " } else { "" };
        self.records(
            &format!("{scope}mid IN ({})", marks(mids.len())),
            gid.into_iter()
                .map(Value::Integer)
                .chain(mids.into_iter().map(Value::Text))
                .collect(),
        )
    }
}
