//! Content checks shared by migration and purge. Never open the user's DB for writing.
use super::*;
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use std::path::{Component, PathBuf};

type Check<T> = Result<T, Box<dyn std::error::Error>>;
const COLUMNS: [(&str, &str); 2] = [
    ("media_files", "local_path"),
    ("messages", "media_local_path"),
];

fn local_relative(root: &Path, raw: &str) -> Option<PathBuf> {
    let path = Path::new(raw);
    let media = root.join("media");
    let rel = if path.is_absolute() {
        let mut parts = path.components();
        for part in media.components() {
            if !parts
                .next()?
                .as_os_str()
                .eq_ignore_ascii_case(part.as_os_str())
            {
                return None;
            }
        }
        parts.as_path()
    } else {
        path
    };
    if rel.as_os_str().is_empty() || rel.components().any(|p| !matches!(p, Component::Normal(_))) {
        return None;
    }
    Some(rel.to_owned())
}

fn visit(conn: &Connection, mut f: impl FnMut(&str, &str, String) -> Check<()>) -> Check<()> {
    for (table, col) in COLUMNS {
        if !conn.table_exists(None, table)? || !conn.column_exists(None, table, col)? {
            continue;
        }
        let mut stmt = conn.prepare(&format!(
            "SELECT DISTINCT {col} FROM {table} WHERE {col} <> ''"
        ))?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            f(table, col, row.get(0)?)?;
        }
    }
    Ok(())
}

fn indexed(root: &Path) -> Check<HashSet<PathBuf>> {
    let db = root.join("messages.db");
    let mut paths = HashSet::new();
    if !db.is_file() {
        return Ok(paths);
    }
    ensure_plain(&db)?;
    let wal = sibling_path(&db, "-wal");
    let tmp;
    let conn = if wal.try_exists()? {
        ensure_plain(&wal)?;
        tmp = tempfile::tempdir()?;
        let copy = tmp.path().join("messages.db");
        fs::copy(&db, &copy)?;
        fs::copy(wal, tmp.path().join("messages.db-wal"))?;
        Connection::open_with_flags(copy, OpenFlags::SQLITE_OPEN_READ_ONLY)?
    } else {
        let uri = format!("file:{}?mode=ro&immutable=1", sqlite_uri_path(&db));
        Connection::open_with_flags(
            uri,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )?
    };
    visit(&conn, |_, _, raw| {
        if let Some(rel) = local_relative(root, &raw) {
            paths.insert(rel);
        }
        Ok(())
    })?;
    Ok(paths)
}

fn numeric(name: &str) -> bool {
    !name.is_empty() && name.len() <= 20 && name.bytes().all(|c| c.is_ascii_digit())
}
fn digest(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|c| c.is_ascii_hexdigit())
}

fn check_tree(account: &Path, top: &str) -> Check<Option<String>> {
    let root = account.join(top);
    ensure_plain(&root)?;
    let kind = top.to_ascii_lowercase();
    let mut paths = HashSet::new();
    match kind.as_str() {
        "media" => paths = indexed(account)?,
        "favorites" | "stickers" | "official_stickers" => {
            let index = root.join("index.json");
            if index.try_exists()? {
                ensure_plain(&index)?;
                let doc: Value = serde_json::from_slice(&fs::read(&index)?)?;
                for item in doc["items"].as_array().ok_or("invalid collection index")? {
                    if let Some(id) = item["id"].as_str().filter(|id| digest(id)) {
                        paths.insert(PathBuf::from(id));
                    }
                }
                paths.insert(PathBuf::from("index.json"));
            }
        }
        "webview" => return Ok(webview_deep_conflict(&root)?),
        _ => {}
    }
    let dirs: HashSet<_> = paths.iter().flat_map(|p| p.ancestors().skip(1)).collect();
    let mut pending = vec![PathBuf::new()];
    while let Some(rel) = pending.pop() {
        for child in fs::read_dir(root.join(&rel))? {
            let child = child?;
            let p = child.path();
            ensure_plain(&p)?;
            let name = child.file_name();
            let name = name.to_str().ok_or("invalid filename")?;
            let nested = rel.join(name);
            let parent = rel.to_str().ok_or("invalid directory")?;
            let m = fs::symlink_metadata(&p)?;
            let allowed = match kind.as_str() {
                "media" => {
                    if m.is_dir() {
                        dirs.contains(nested.as_path())
                            || (parent.is_empty()
                                && numeric(name)
                                && fs::read_dir(&p)?.next().is_none())
                    } else {
                        paths.contains(&nested)
                    }
                }
                "profiles" => match (parent, m.is_dir()) {
                    ("", true) => name == "_backups",
                    ("", false) => {
                        name == "index.json" || name.strip_suffix(".md").is_some_and(numeric)
                    }
                    ("_backups", false) => name.strip_suffix(".md").is_some_and(|s| {
                        let v: Vec<_> = s.split('-').collect();
                        v.len() == 3
                            && numeric(v[0])
                            && numeric(v[1])
                            && v[1].len() == 8
                            && numeric(v[2])
                            && v[2].len() == 6
                    }),
                    _ => false,
                },
                "cache" => match (parent, m.is_dir()) {
                    ("", true) => matches!(name, "links" | "native"),
                    ("", false) => matches!(name, "emotions.json" | "attitudes.json"),
                    ("native", false) => [".mime", ".local.jpg", ".full.jpg", ""]
                        .iter()
                        .any(|s| name.strip_suffix(s).is_some_and(digest)),
                    ("links", false) => digest(name.strip_suffix(".json").unwrap_or(name)),
                    _ => false,
                },
                "favorites" | "stickers" | "official_stickers" => match (parent, m.is_dir()) {
                    ("", true) => name == "blobs",
                    ("", false) => paths.contains(&nested),
                    ("blobs", false) => name
                        .split_once('.')
                        .is_some_and(|(id, _)| paths.contains(Path::new(id)) && digest(id)),
                    _ => false,
                },
                _ => false,
            };
            if !allowed {
                return Ok(Some(format!("{top}/{}", nested.display())));
            }
            if m.is_dir() {
                pending.push(nested)
            }
        }
    }
    Ok(None)
}
pub(super) fn unowned(account: &Path, top: &str) -> Result<Option<String>, String> {
    check_tree(account, top).map_err(|e| format!("{top}: {e}"))
}

// Only transform the verified, private staging copy. The source and rollback backup stay byte-identical.
pub fn prepare_account_copy(source: &Path, stage: &Path) -> io::Result<()> {
    let migrate = || -> Check<()> {
        let cfg = stage.join("config.json");
        if cfg.is_file() {
            let bytes = fs::read(&cfg)?;
            if let Ok(mut doc) = serde_json::from_slice::<Value>(&bytes) {
                let mut changed = false;
                for (key, sub) in [
                    ("db_path", "messages.db"),
                    ("db_path_migrate_from", "messages.db"),
                    ("read_state_db", "read.db"),
                    ("media_root", "media"),
                    ("cache_root", "cache"),
                    ("profiles_dir", "profiles"),
                ] {
                    if doc[key].as_str().is_some_and(|v| {
                        v.replace('/', "\\").eq_ignore_ascii_case(
                            &source.join(sub).to_string_lossy().replace('/', "\\"),
                        )
                    }) {
                        doc[key] = Value::String(sub.into());
                        changed = true;
                    }
                }
                if changed {
                    fs::write(cfg, serde_json::to_vec_pretty(&doc)?)?;
                }
            }
        }
        let db = stage.join("messages.db");
        if !db.is_file() || !stage.join("media").is_dir() {
            return Ok(());
        }
        let mut conn = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        // The live schema includes FTS and statistics triggers. Suppress trigger
        // execution on this private copy only. No trigger definition is dropped.
        conn.set_db_config(
            rusqlite::config::DbConfig::SQLITE_DBCONFIG_ENABLE_TRIGGER,
            false,
        )?;
        conn.execute_batch("PRAGMA trusted_schema=OFF;")?;
        let tx = conn.transaction()?;
        let mut changes = Vec::new();
        visit(&tx, |table, _, raw| {
            if Path::new(&raw).is_absolute() {
                if let Some(rel) = local_relative(source, &raw) {
                    // Missing downloads may have been evicted; the same relative key is valid for a retry.
                    changes.push((
                        table.to_owned(),
                        raw,
                        rel.to_string_lossy().replace('\\', "/"),
                    ));
                }
            }
            Ok(())
        })?;
        if !changes.is_empty() {
            for (table, col) in COLUMNS {
                tx.execute_batch("CREATE TEMP TABLE IF NOT EXISTS remap(old TEXT PRIMARY KEY,new TEXT); DELETE FROM remap;")?;
                let mut any = false;
                for (t, raw, rel) in &changes {
                    if t == table {
                        tx.execute("INSERT INTO remap VALUES(?,?)", [raw, rel])?;
                        any = true;
                    }
                }
                if any {
                    tx.execute_batch(&format!("UPDATE {table} SET {col}=(SELECT new FROM temp.remap WHERE old={col}) WHERE {col} IN (SELECT old FROM temp.remap)"))?;
                }
            }
        }
        tx.commit()?;
        if conn.query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))? != "ok" {
            return Err("媒体数据库校验失败".into());
        }
        conn.close().map_err(|(_, e)| e)?;
        Ok(())
    };
    migrate().map_err(|e| io::Error::other(e.to_string()))
}
