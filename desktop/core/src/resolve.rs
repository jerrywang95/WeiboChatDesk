use crate::{history::History, text};
use rusqlite::{params, Result};
use serde_json::{json, Value};
fn escape(v: &str) -> String {
    v.replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}
fn compact(v: &str) -> String {
    v.replace([' ', '　', '\u{a0}'], "")
}
fn prefix(v: &str, n: usize) -> String {
    v.chars().take(n).collect()
}
enum Mode {
    Same,
    Contains,
    Exact,
    Loose,
}
impl History {
    pub fn resolve(
        &self,
        gid: i64,
        frag: &str,
        ts: i64,
        exclude: &str,
        clipped: bool,
    ) -> Result<Value> {
        let frag = frag.trim();
        if frag.chars().take(4).count() < 4 {
            return Ok(Value::Null);
        }
        let query = |piece: &str, days: i64, mode: Mode| -> Result<Option<(u8, Value)>> {
            let condition=match mode{
 Mode::Same=>"created_at=?2 AND mid<>?3 AND text LIKE ?4 ESCAPE CHAR(92) ORDER BY id DESC LIMIT 50",
 Mode::Exact=>"created_at<?2 AND created_at>=?3 AND text LIKE ?4 ESCAPE CHAR(92) ORDER BY created_at DESC,id DESC LIMIT 40",
 Mode::Contains=>"created_at<?2 AND created_at>=?3 AND text LIKE ?4 ESCAPE CHAR(92) ORDER BY created_at DESC,id DESC LIMIT 40",
 Mode::Loose=>"created_at<?2 AND created_at>=?3 AND REPLACE(REPLACE(REPLACE(text,' ',''),'　',''),CHAR(160),'') LIKE ?4 ESCAPE CHAR(92) ORDER BY created_at DESC,id DESC LIMIT 40"};
            let sql=format!("SELECT CAST(mid AS TEXT),sender_id,sender_name,created_at,text FROM messages WHERE gid=?1 AND {condition}");
            let mut q = self.0.prepare_cached(&sql)?;
            let pat = format!(
                "%{}{}",
                escape(piece),
                if matches!(mode, Mode::Exact) { "" } else { "%" }
            );
            let min = ts.saturating_sub(days * 86_400_000);
            let mut rows = if matches!(mode, Mode::Same) {
                q.query(params![gid, ts, exclude, pat])?
            } else {
                q.query(params![gid, ts, min, pat])?
            };
            let mut best = None;
            while let Some(r) = rows.next()? {
                let mid: String = r.get(0)?;
                if mid == exclude {
                    continue;
                }
                let t: String = r.get(4)?;
                let parsed = text::parse(&t);
                let own = parsed["own"].as_str().unwrap_or(&t);
                let copy = t.trim_start().starts_with('「')
                    || ["\n-", "\n—", "\n–"].iter().any(|k| t.contains(k));
                let rank = if t == frag || own.trim() == frag {
                    0
                } else if t.trim_start().starts_with(piece) || own.trim_start().starts_with(piece) {
                    1
                } else if copy {
                    3
                } else {
                    2
                };
                match mode {
                    Mode::Same if rank != 0 && !(clipped && rank == 1) => continue,
                    Mode::Exact if rank != 0 => continue,
                    Mode::Loose
                        if copy
                            && ![compact(&t), compact(own)]
                                .iter()
                                .any(|v| v.trim_start().starts_with(piece)) =>
                    {
                        continue
                    }
                    _ => {}
                }
                if best.as_ref().is_some_and(|(prev, _)| *prev <= rank) {
                    continue;
                }
                let mut v = json!({"gid":gid,"mid":mid,"sender_id":match r.get_ref(1)? {rusqlite::types::ValueRef::Integer(n)=>json!(n),rusqlite::types::ValueRef::Text(t)=>json!(String::from_utf8_lossy(t)),_=>Value::Null},"sender_name":r.get::<_,Option<String>>(2)?.unwrap_or_default(),"ts":r.get::<_,i64>(3)?,"exact":rank==0});
                if matches!(mode, Mode::Same) {
                    v["same_second"] = json!(true);
                    v["exact"] = json!(true)
                }
                if matches!(mode, Mode::Loose) {
                    v["loose"] = json!(true);
                    v["exact"] = json!(false)
                }
                best = Some((rank, v));
                if rank == 0 || matches!(mode, Mode::Same | Mode::Loose) {
                    break;
                }
            }
            Ok(best)
        };
        if !exclude.is_empty() {
            if let Some((_, v)) = query(frag, 0, Mode::Same)? {
                return Ok(v);
            }
        }
        let first = prefix(frag, 64);
        let mut fast = None;
        for days in [1, 7, 30, 90] {
            if let Some((rank, v)) = query(&first, days, Mode::Contains)? {
                if rank == 0 || clipped {
                    return Ok(v);
                }
                fast.get_or_insert(v);
            }
        }
        if !clipped {
            if let Some((_, v)) = query(frag, 90, Mode::Exact)? {
                return Ok(v);
            }
        }
        if let Some(v) = fast {
            return Ok(v);
        }
        let short = prefix(frag, 24);
        let mut previous = first;
        let mut days = 90;
        for piece in [short.clone(), prefix(frag, 12)] {
            if piece == previous {
                continue;
            }
            if let Some((0..=2, v)) = query(&piece, days, Mode::Contains)? {
                return Ok(v);
            }
            previous = piece;
            days = 30;
        }
        let clean = compact(&short);
        if clean != short && clean.chars().count() >= 6 {
            if let Some((_, v)) = query(&clean, 90, Mode::Loose)? {
                return Ok(v);
            }
        }
        Ok(Value::Null)
    }
}
