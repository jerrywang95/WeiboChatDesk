use rusqlite::{params, Connection, Result};
use std::{collections::HashMap, path::Path, time::Duration};

fn connect(path: &Path) -> Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(30))?;
    Ok(db)
}

pub fn init(path: &Path) -> Result<()> {
    connect(path)?.execute_batch(
        "CREATE TABLE IF NOT EXISTS group_state (
        gid INTEGER PRIMARY KEY, last_read_ts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0)",
    )
}

pub fn get_all(path: &Path) -> Result<HashMap<i64, i64>> {
    let db = connect(path)?;
    let mut stmt = db.prepare("SELECT gid,last_read_ts FROM group_state")?;
    let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
    rows.collect()
}

pub fn mark_read(path: &Path, gid: i64, ts: i64, now: i64) -> Result<i64> {
    connect(path)?.query_row(
        "INSERT INTO group_state(gid,last_read_ts,updated_at) VALUES (?1,?2,?3)
        ON CONFLICT(gid) DO UPDATE SET last_read_ts=MAX(group_state.last_read_ts,excluded.last_read_ts),
        updated_at=excluded.updated_at RETURNING last_read_ts",
        params![gid,ts,now],|row|row.get(0))
}
