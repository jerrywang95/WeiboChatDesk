use crate::history::History;
use rusqlite::{OptionalExtension, Result};
use serde_json::{json, Value};

impl History {
    fn exists(&self, table: &str) -> Result<bool> {
        self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name=?)",
            [table],
            |r| r.get(0),
        )
    }

    pub fn senders(&self, gid: i64, limit: i64, recent: bool) -> Result<Vec<Value>> {
        let mut data = Vec::new();
        let summary = self.exists("group_senders")?;
        for fast in [true, false] {
            if fast && !summary {
                continue;
            }
            let sql=match (fast,recent){
                (true,true)=>"SELECT sender_id,name,cnt,last_ts FROM group_senders WHERE gid=? AND sender_id!=5394206608 ORDER BY last_ts DESC LIMIT ?",
                (true,false)=>"SELECT sender_id,name,cnt,last_ts FROM group_senders WHERE gid=? AND sender_id NOT IN (0,5394206608) ORDER BY cnt DESC,last_ts DESC LIMIT ?",
                (false,true)=>"SELECT sender_id,MAX(sender_name),COUNT(*),MAX(created_at) FROM messages WHERE gid=? AND sender_id NOT IN (0,5394206608) GROUP BY sender_id ORDER BY 4 DESC LIMIT ?",
                (false,false)=>"SELECT sender_id,MAX(sender_name),COUNT(*),MAX(created_at) FROM messages WHERE gid=? AND sender_id NOT IN (0,5394206608) GROUP BY sender_id ORDER BY 3 DESC LIMIT ?",
            };
            let cap = if recent && !fast {
                1000
            } else if recent && limit == 0 {
                -1
            } else {
                limit
            };
            let mut stmt = self.0.prepare(sql)?;
            let mut rows = stmt.query([gid, cap])?;
            let field = if recent { "name" } else { "sender_name" };
            while let Some(row) = rows.next()? {
                data.push(json!({"sender_id":row.get::<_,i64>(0)?,(field):row.get::<_,Option<String>>(1)?.unwrap_or_default(),
                    "count":row.get::<_,i64>(2)?,"last_ts":row.get::<_,i64>(3)?}));
            }
            if !data.is_empty() || recent {
                break;
            }
        }
        Ok(data)
    }

    pub fn stats(&self, gid: i64) -> Result<Value> {
        let summary = self.exists("group_activity")?
            && self.exists("group_senders")?
            && self.0.query_row(
                "SELECT coalesce(sum(cnt),0)>0 FROM group_activity WHERE gid=?",
                [gid],
                |r| r.get::<_, bool>(0),
            )?;
        let (by_hour, by_day, by_sender) = if summary {
            ("SELECT hour,SUM(cnt) FROM group_activity WHERE gid=? GROUP BY hour",
             "SELECT day,SUM(cnt) FROM group_activity WHERE gid=? GROUP BY day ORDER BY day DESC LIMIT 30",
             "SELECT name,cnt FROM group_senders WHERE gid=? AND sender_id NOT IN (0,5394206608) ORDER BY cnt DESC,sender_id LIMIT 12")
        } else {
            ("SELECT ((created_at/1000+28800)%86400)/3600,COUNT(*) FROM messages WHERE gid=? GROUP BY 1",
             "SELECT (created_at/1000+28800)/86400,COUNT(*) FROM messages WHERE gid=? GROUP BY 1 ORDER BY 1 DESC LIMIT 30",
             "SELECT MAX(sender_name),COUNT(*) FROM messages WHERE gid=? AND sender_id NOT IN (0,5394206608) GROUP BY sender_id ORDER BY 2 DESC,sender_id LIMIT 12")
        };
        let mut hours = [0i64; 24];
        let mut total = 0i64;
        let mut stmt = self.0.prepare(by_hour)?;
        let mut rows = stmt.query([gid])?;
        while let Some(row) = rows.next()? {
            let hour = row.get::<_, i64>(0)?;
            let count = row.get::<_, i64>(1)?;
            if let Some(h) = hours.get_mut(hour as usize) {
                *h = count
            }
            total += count;
        }
        let mut days = vec![];
        let mut stmt=self.0.prepare(&format!("SELECT strftime('%m-%d',d*86400,'unixepoch'),c FROM (WITH daily(d,c) AS ({by_day}) SELECT * FROM daily) ORDER BY d"))?;
        let mut rows = stmt.query([gid])?;
        while let Some(row) = rows.next()? {
            days.push(json!({"date":row.get::<_,String>(0)?,"count":row.get::<_,i64>(1)?}));
        }
        let mut top = vec![];
        let mut stmt = self.0.prepare(by_sender)?;
        let mut rows = stmt.query([gid])?;
        while let Some(row) = rows.next()? {
            top.push(json!({"name":row.get::<_,Option<String>>(0)?,"count":row.get::<_,i64>(1)?}));
        }
        Ok(json!({"total":total,"days":days,"hours":hours,"top":top}))
    }

    pub fn media_path(&self, fid: &str) -> Result<Option<String>> {
        for sql in [
            "SELECT local_path FROM media_files WHERE fid=? AND status='done' AND local_path!=''",
            "SELECT media_local_path FROM messages WHERE fid=? AND media_local_path!=''",
        ] {
            let path = self.0.query_row(sql, [fid], |r| r.get(0)).optional()?;
            if path.is_some() {
                return Ok(path);
            }
        }
        Ok(None)
    }
}
