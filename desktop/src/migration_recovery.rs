//! A migration has one commit point: replacing desktop-location.json.
//! The journal exists before the first source rename. No user file is removed during replay.
use super::*;
pub const JOURNAL: &str = ".wcd-migration-v1.json";

pub fn begin(
    base: &Path,
    old: &Path,
    dest: &Path,
    key: &str,
    id: &str,
    items: &[PathBuf],
    marked: bool,
) -> Result<()> {
    let mut names: Vec<_> = items.iter().map(|r| rel_key(r)).collect();
    if marked {
        names.push(MARK.to_owned())
    }
    let file = tempfile::NamedTempFile::new_in(base)?;
    serde_json::to_writer(
        &file,
        &json!({"version":1,"old":old,"dest":dest,"key":key,"backup_id":id,"items":names}),
    )?;
    file.as_file().sync_all()?;
    file.persist_noclobber(base.join(JOURNAL))
        .map_err(|e| e.error)?;
    Ok(())
}

pub fn finish(base: &Path) -> Result<()> {
    fs::remove_file(base.join(JOURNAL))
}

pub fn recover(base: &Path) -> Result<()> {
    let journal = base.join(JOURNAL);
    plain(&journal)?;
    if !journal.try_exists()? {
        return Ok(());
    }
    let j: Value = serde_json::from_slice(&fs::read(&journal)?)?;
    require(j["version"] == 1)?;
    let field = |name: &str| j[name].as_str().ok_or_else(|| Error::other("迁移日志损坏"));
    let old = Path::new(field("old")?);
    let dest = Path::new(field("dest")?);
    let key = field("key")?;
    let id = field("backup_id")?;
    check(old)?;
    check(dest)?;
    require(old != dest && key.len() == 32 && key.bytes().all(|b| b.is_ascii_hexdigit()))?;
    let backup = old.join(format!("{BACKUP_PREFIX}{}", &key[..10]));
    check(&backup)?;
    let pointer = base.join(POINTER);
    plain(&pointer)?;
    let ptr: Value = if pointer.try_exists()? {
        serde_json::from_slice(&fs::read(pointer)?)?
    } else {
        Value::Null
    };
    if ptr["id"] == key {
        require(current(base)?.0 == dest)?;
        record_backup(base, &backup, id)?;
        return finish(base);
    }
    require(if ptr.is_null() {
        old == base
    } else {
        ptr["path"].as_str().map(Path::new) == Some(old)
    })?;
    let marker = backup.join(rules::BACKUP_MARKER);
    plain(&marker)?;
    let info: Value = serde_json::from_slice(&fs::read(marker)?)?;
    require(
        info["source_root"] == j["old"]
            && info["target_root"] == j["dest"]
            && info["backup_id"] == id,
    )?;
    let instance = match rules::read_owner_marker_marker(&backup, rules::BACKUP_MARKER) {
        rules::MarkerState::Valid(m) => m.instance,
        _ => return Err(Error::other("备份归属异常，保留恢复现场")),
    };
    let manifest = read_backup_manifest(&backup, id, &instance).map_err(Error::other)?;
    let mut moves = Vec::new();
    let mut roots = std::collections::HashSet::new();
    for item in j["items"]
        .as_array()
        .ok_or_else(|| Error::other("迁移日志不完整"))?
    {
        let rel = rel_from_key(item.as_str().unwrap_or("")).map_err(Error::other)?;
        require(manifest.iter().any(|m| m.rel == rel) && roots.insert(rel.clone()))?;
        let src = backup.join(&rel);
        let dst = old.join(&rel);
        check(&src)?;
        check(&dst)?;
        let present = src.try_exists()?;
        require(present != dst.try_exists()?)?;
        if present {
            moves.push((src, dst));
        }
    }
    // Mixed accounts have implicit parents in both trees. Verify every leaf before moving anything.
    for m in &manifest {
        let parent = m.rel.ancestors().find(|p| roots.contains(*p));
        if parent.is_none() {
            require(m.is_dir)?;
            continue;
        }
        let root = if backup.join(parent.unwrap()).try_exists()? {
            &backup
        } else {
            old
        };
        check(&root.join(&m.rel))?;
        verify_manifest(root, std::slice::from_ref(m)).map_err(Error::other)?;
    }
    for (src, dst) in moves {
        require(!dst.try_exists()?)?;
        fs::rename(src, dst)?;
    }
    verify_manifest(old, &manifest).map_err(Error::other)?;
    require(current(base)?.0 == old)?;
    finish(base)?;
    eprintln!(
        "已恢复原数据目录。未提交的目标副本已保留，请核对：{}",
        dest.display()
    );
    Ok(())
}
