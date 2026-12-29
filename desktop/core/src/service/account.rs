//! Desktop account sessions. Credentials never enter the config, logs or SQLite.
use super::*;
use crate::directory::{self, Config};
use std::{
    io::Write,
    sync::{atomic::AtomicBool, Arc, Mutex},
};
use tokio::sync::broadcast;

pub(super) struct Account {
    pub root: PathBuf,
    pub db: PathBuf,
    pub uid: i64,
    pub name: String,
    pub cookie: String,
    pub cred: String,
    pub picked: Value,
    pub joined: Value,
    pub status: Mutex<Value>,
    pub live_enabled: bool,
    pub download: bool,
    pub catchup: String,
    pub interval: u64,
    #[allow(dead_code)]
    pub stale: i64,
    pub flights: super::media::Flights,
    pub images: super::dedup::Images,
    pub video_memo: Mutex<super::file_media::VideoMemo>,
    pub syncing: AtomicBool,
    pub wake: AtomicBool,
    pub events: broadcast::Sender<String>,
}
impl Account {
    pub fn status(&self) -> Value {
        self.status
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
    pub fn notify(&self, v: Value) {
        let _ = self.events.send(v.to_string());
    }
    pub fn state(&self, state: &str) {
        let mut v = self.status.lock().unwrap_or_else(|p| p.into_inner());
        if v["state"] == "expired" && state != "expired" {
            return;
        }
        if state == "expired" {
            v["cookie_warn"] = json!("登录已过期，请重新扫码")
        }
        if state == "connected" {
            v["connected_at"] = json!(now())
        }
        v["state"] = json!(state);
        v["connected"] = json!(state == "connected");
        v["subscribed"] = v["connected"].clone();
        self.notify(json!({"type":"status","status":*v,"server_time":now()}));
    }
    pub fn settings(&self, body: &Value) -> Result<Value> {
        let file = self.root.join("config.json");
        let mut written = false;
        if !body.is_null() {
            let selected = body["gids"]
                .as_array()
                .ok_or("invalid selection")?
                .iter()
                .map(|g| {
                    integer(g).filter(|id| {
                        self.joined
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|v| v["gid"] == *id)
                    })
                })
                .collect::<Option<Vec<_>>>()
                .ok_or("unknown group")?;
            let value = Config::save(
                &file,
                selected,
                body["base_revision"].as_str().ok_or("missing revision")?,
            )?;
            written = value["written"] == true;
        }
        let cfg = Config::read(&file)?;
        let current = directory::joined(&self.picked);
        let pending: Vec<_> = cfg
            .watched
            .iter()
            .filter_map(|id| self.joined.as_array()?.iter().find(|g| g["gid"] == *id))
            .collect();
        let changed = current
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|g| integer(&g["gid"]))
            .ne(cfg.watched);
        Ok(
            json!({"ok":true,"can_edit":true,"config_exists":true,"config_ok":true,"current":current,"pending":pending,"pending_restart":changed,"joined":self.joined,"revision":cfg.revision,"restart_required":true,"written":written,"demo":false}),
        )
    }
}
fn db_file(base: &Path, suffix: &str) -> PathBuf {
    if suffix.is_empty() {
        return base.to_path_buf();
    }
    let mut name = base.as_os_str().to_os_string();
    name.push(suffix);
    PathBuf::from(name)
}

fn norm_db_path(p: &Path) -> String {
    p.to_string_lossy().replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

fn same_db_path(a: &Path, b: &Path) -> bool {
    norm_db_path(a) == norm_db_path(b)
}

fn configured_db(root: &Path, cfg: &Value) -> Option<PathBuf> {
    let raw = cfg["db_path"].as_str()?.trim();
    if raw.is_empty() {
        return None;
    }
    let p = PathBuf::from(raw);
    Some(if p.is_absolute() { p } else { root.join(p) })
}

fn move_db_files(from: &Path, to: &Path) -> Result<()> {
    if to.exists() {
        return Err("target exists".into());
    }
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    // 先移 WAL/SHM，最后移主库：中途失败时下次启动仍能重试（主库还在旧位置）
    for suffix in ["-wal", "-shm", "-journal", ""] {
        let src = db_file(from, suffix);
        let dst = db_file(to, suffix);
        if !src.exists() {
            continue;
        }
        if dst.exists() {
            return Err("target companion exists".into());
        }
        if fs::rename(&src, &dst).is_err() {
            fs::copy(&src, &dst)?;
            if fs::metadata(&dst)?.len() != fs::metadata(&src)?.len() {
                let _ = fs::remove_file(&dst);
                return Err("copy verify".into());
            }
            let _ = fs::remove_file(&src);
        }
    }
    Ok(())
}

fn migrate_pending_db(target: &Path, cfg: &Value, _root: &Path) -> Result<PathBuf> {
    let Some(from_s) = cfg["db_path_migrate_from"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(target.to_path_buf());
    };
    let from = PathBuf::from(from_s);
    if same_db_path(&from, target) || target.exists() || !from.exists() {
        return Ok(target.to_path_buf());
    }
    match move_db_files(&from, target) {
        Ok(()) => Ok(target.to_path_buf()),
        Err(_) => Ok(from),
    }
}

fn read_cfg_json(path: &Path) -> Result<Value> {
    let bytes = fs::read(path)?;
    let raw = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let data: Value = serde_json::from_slice(raw)?;
    if !data.is_object() {
        return Err("config_corrupt".into());
    }
    Ok(data)
}

fn write_cfg_json(path: &Path, data: &Value) -> Result<()> {
    let parent = path.parent().ok_or("write_failed")?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent)?;
    serde_json::to_writer_pretty(&mut tmp, data)?;
    tmp.flush()?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

impl Account {
    pub(super) fn storage(&self, active: &Path, body: &Value) -> Result<Value> {
        let file = self.root.join("config.json");
        let cfg = read_cfg_json(&file)?;
        let default_db = self.root.join("messages.db");
        let desired = configured_db(&self.root, &cfg).unwrap_or_else(|| default_db.clone());
        if body.is_null() || body.get("path").is_none() {
            let pending = !same_db_path(&desired, active);
            let migrate = cfg["db_path_migrate_from"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty());
            return Ok(json!({
                "ok": true, "demo": false, "can_edit": true,
                "path": desired.to_string_lossy(),
                "active_path": active.to_string_lossy(),
                "pending_restart": pending, "migrate_pending": migrate,
                "default_filename": "messages.db",
                "message": if pending { "已保存新的归档位置；重启应用后会自动迁移现有归档并生效。" } else { "" }
            }));
        }
        let mut raw = body["path"].as_str().unwrap_or_default().trim().to_string();
        if raw.len() >= 2 {
            let b = raw.as_bytes();
            if (b[0] == b'"' && b[b.len() - 1] == b'"') || (b[0] == b'\'' && b[b.len() - 1] == b'\'') {
                raw = raw[1..raw.len() - 1].trim().to_string();
            }
        }
        if raw.is_empty() {
            return Err("请输入归档文件保存路径。".into());
        }
        if raw.contains(['\0', '\r', '\n']) {
            return Err("路径里包含非法字符。".into());
        }
        let mut target = PathBuf::from(&raw);
        if !target.is_absolute() {
            return Err("请输入完整的绝对路径，例如 D:\\WeiboChatData\\messages.db。".into());
        }
        let looks_dir = raw.ends_with('/') || raw.ends_with('\\') || target.is_dir();
        if looks_dir {
            target = target.join("messages.db");
        }
        let parent = target.parent().ok_or("无效的归档路径。")?;
        fs::create_dir_all(parent).map_err(|_| "无法创建目标目录，请检查路径或权限。")?;
        tempfile::NamedTempFile::new_in(parent)
            .map_err(|_| "目标目录不可写，请换一个位置或检查权限。")?;
        let marker = cfg["db_path_migrate_from"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty());
        if same_db_path(&target, active) && !marker && same_db_path(&desired, active) {
            return Ok(json!({
                "ok": true, "written": false,
                "path": desired.to_string_lossy(), "active_path": active.to_string_lossy(),
                "pending_restart": false, "migrate_pending": false,
                "default_filename": "messages.db", "message": ""
            }));
        }
        if target.exists()
            && !same_db_path(&target, active)
            && !same_db_path(&target, &desired)
        {
            return Err("目标位置已存在同名文件，请换一个文件名或目录，避免覆盖已有文件。".into());
        }
        let mut data = cfg.clone();
        data["db_path"] = json!(target.to_string_lossy());
        if active.is_file() && !same_db_path(&target, active) {
            data["db_path_migrate_from"] = json!(active.to_string_lossy());
        } else if let Some(obj) = data.as_object_mut() {
            obj.remove("db_path_migrate_from");
        }
        write_cfg_json(&file, &data).map_err(|_| "配置文件写入失败，请检查目录写权限。")?;
        let check = read_cfg_json(&file).map_err(|_| "配置写入后校验失败，请检查目录写权限。")?;
        let checked = configured_db(&self.root, &check).unwrap_or(default_db);
        if !same_db_path(&checked, &target) {
            return Err("配置写入后校验失败，请检查目录写权限。".into());
        }
        let pending = !same_db_path(&target, active);
        Ok(json!({
            "ok": true, "written": true,
            "path": target.to_string_lossy(), "active_path": active.to_string_lossy(),
            "pending_restart": pending,
            "migrate_pending": data["db_path_migrate_from"].as_str().is_some(),
            "default_filename": "messages.db",
            "message": if pending { "已保存新的归档位置；重启应用后会自动迁移现有归档并生效。" } else { "" }
        }))
    }
    pub(super) fn storage_pick(&self, body: &Value) -> Result<Value> {
        #[cfg(not(windows))]
        {
            let _ = body;
            return Err("当前系统暂不支持文件夹选择窗口，请手动输入保存路径。".into());
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let cfg = read_cfg_json(&self.root.join("config.json")).unwrap_or_else(|_| json!({}));
            let current = body["current"].as_str().unwrap_or_default().trim();
            let mut candidates: Vec<PathBuf> = Vec::new();
            if !current.is_empty() {
                candidates.push(PathBuf::from(current.trim_matches(|c| c == '"' || c == '\'')));
            }
            if let Some(d) = cfg["db_path"].as_str().filter(|s| !s.trim().is_empty()) {
                candidates.push(PathBuf::from(d.trim()));
            }
            candidates.push(self.root.clone());
            let mut initial = self.root.clone();
            for p in candidates {
                if p.is_dir() { initial = p; break; }
                if let Some(parent) = p.parent() {
                    if parent.is_dir() { initial = parent.to_path_buf(); break; }
                }
            }
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let out_path = std::env::temp_dir().join(format!(
                "wcd-pick-{}-{}.txt", std::process::id(), nanos));
            let script = r#"
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Show()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择聊天记录归档文件的保存目录（自动在该目录下使用默认文件名）'
$dlg.ShowNewFolderButton = $true
$init = $env:WCD_PICK_INITIAL
if ($init -and (Test-Path -LiteralPath $init -PathType Container)) {
  $dlg.SelectedPath = $init
} elseif ($init -and (Test-Path -LiteralPath $init)) {
  $p = Split-Path -LiteralPath $init -Parent
  if ($p -and (Test-Path -LiteralPath $p -PathType Container)) { $dlg.SelectedPath = $p }
}
$r = $dlg.ShowDialog($owner)
if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
  [System.IO.File]::WriteAllText($env:WCD_PICK_OUT, $dlg.SelectedPath, (New-Object System.Text.UTF8Encoding($false)))
  [Console]::Out.WriteLine('OK')
} else {
  [Console]::Out.WriteLine('CANCEL')
}
$owner.Close()
"#;
            let mut cmd = std::process::Command::new("powershell.exe");
            cmd.args(["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", script])
                .env("WCD_PICK_INITIAL", &initial)
                .env("WCD_PICK_OUT", &out_path)
                .creation_flags(0x08000000);
            let output = cmd.output().map_err(|_| "无法打开文件夹选择窗口，请稍后重试。")?;
            let status = String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter(|s| !s.trim().is_empty())
                .last()
                .unwrap_or("")
                .trim()
                .to_string();
            if status == "OK" {
                let raw = fs::read_to_string(&out_path).unwrap_or_default();
                let _ = fs::remove_file(&out_path);
                let chosen = raw.trim_start_matches('\u{feff}').trim().to_string();
                if chosen.is_empty() {
                    return Err("未能获取所选目录，请重试。".into());
                }
                let dir = PathBuf::from(&chosen);
                if !dir.is_absolute() {
                    return Err("所选目录无效，请重新选择。".into());
                }
                let target = dir.join("messages.db");
                return Ok(json!({
                    "ok": true, "canceled": false,
                    "dir": chosen, "path": target.to_string_lossy()
                }));
            }
            let _ = fs::remove_file(&out_path);
            if status == "CANCEL" {
                return Ok(json!({"ok": true, "canceled": true, "dir": "", "path": ""}));
            }
            Err("无法打开文件夹选择窗口，请稍后重试。".into())
        }
    }
}
impl ChatService {
    pub fn enter(
        home: &Path,
        mut request: Value,
        events: broadcast::Sender<String>,
    ) -> Result<Self> {
        let uid = integer(&request["uid"])
            .filter(|i| *i > 0)
            .ok_or("invalid account")?;
        let cookie = request["cookie"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && !s.contains(['\r', '\n']))
            .ok_or("invalid login")?
            .to_string();
        if request["action"] != "enter" {
            return Err("invalid action".into());
        }
        let picked = request["picked"].take();
        let rows = picked
            .as_array()
            .filter(|r| !r.is_empty())
            .ok_or("no selection")?;
        let groups = rows
            .iter()
            .map(|r| integer(&r["id"]).filter(|g| *g > 0))
            .collect::<Option<Vec<_>>>()
            .ok_or("invalid group")?;
        let joined = directory::joined(if request["joined"].is_array() {
            &request["joined"]
        } else {
            &picked
        });
        if groups
            .iter()
            .any(|g| !joined.as_array().unwrap().iter().any(|v| v["gid"] == *g))
            || directory::joined(&picked).as_array().unwrap().len() != groups.len()
        {
            return Err("invalid selection".into());
        }
        let root = home.join(format!("account-{uid}"));
        fs::create_dir_all(&root)?;
        if root.canonicalize()?.parent() != Some(home.canonicalize()?.as_path()) {
            return Err("invalid account path".into());
        }
        let config = root.join("config.json");
        let mut cfg = if config.try_exists()? {
            Config::read(&config)?.data
        } else {
            json!({})
        };
        let default_db = root.join("messages.db");
        let target_db = configured_db(&root, &cfg).unwrap_or_else(|| default_db.clone());
        let db = migrate_pending_db(&target_db, &cfg, &root)?;
        if let Some(parent) = db.parent() {
            fs::create_dir_all(parent)?;
        }
        let read = root.join("read.db");
        for path in [&read, &config] {
            if path.try_exists()?
                && path.canonicalize()?.parent() != Some(root.canonicalize()?.as_path())
            {
                return Err("invalid account file".into());
            }
        }
        let mut c = Connection::open(&db)?;
        c.busy_timeout(std::time::Duration::from_secs(20))?;
        c.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")?;
        let tx = c.transaction()?;
        if tx.table_exists(None, "messages")? {
            for (name, default) in [
                ("attitude_data", "{}"),
                ("link_host", ""),
                ("recall_mids", "[]"),
                ("recall_by", ""),
                ("history_only", "0"),
            ] {
                if !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM pragma_table_info('messages') WHERE name=?)",
                    [name],
                    |r| r.get::<_, bool>(0),
                )? {
                    if name == "history_only" {
                        // 必须是 INTEGER：TEXT '0' 会让 `COALESCE(history_only,0)=0` 的比较失效
                        tx.execute_batch(
                            "ALTER TABLE messages ADD COLUMN history_only INTEGER NOT NULL DEFAULT 0",
                        )?;
                    } else {
                        tx.execute_batch(&format!(
                            "ALTER TABLE messages ADD COLUMN {name} TEXT DEFAULT '{default}'"
                        ))?;
                    }
                }
            }
        }
        tx.execute_batch(include_str!("../schema.sql"))?;
        let started = now();
        for (gid, row) in groups.iter().zip(rows) {
            let roles = directory::members(row, false);
            tx.execute("INSERT INTO groups(gid,name,avatar,member_count,owner_id,admins,updated_at,raw_json) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(gid) DO UPDATE SET name=excluded.name,avatar=excluded.avatar,member_count=excluded.member_count,owner_id=excluded.owner_id,admins=excluded.admins,updated_at=excluded.updated_at,raw_json=excluded.raw_json",params![gid,row["name"].as_str().unwrap_or_default(),row["avatar"].as_str().unwrap_or_default(),integer(&row["member_count"]).unwrap_or_default(),integer(&roles["owner"]).unwrap_or_default(),roles["admins"].to_string(),started,row.to_string()])?;
        }
        // Capture the previous high-water mark before any socket can insert live rows.
        tx.execute_batch("CREATE TABLE IF NOT EXISTS native_progress(gid INTEGER PRIMARY KEY,boundary TEXT,cursor TEXT,top TEXT,up TEXT);CREATE TABLE IF NOT EXISTS native_pending(gid INTEGER PRIMARY KEY);CREATE TABLE IF NOT EXISTS asset_aliases(key TEXT PRIMARY KEY,path TEXT NOT NULL,mime TEXT NOT NULL DEFAULT '',sha256 TEXT NOT NULL DEFAULT '',size INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL DEFAULT 0);CREATE TABLE IF NOT EXISTS video_sources(oid TEXT NOT NULL,quality TEXT NOT NULL DEFAULT '',cache_id TEXT NOT NULL DEFAULT '',url TEXT NOT NULL DEFAULT '',duration REAL NOT NULL DEFAULT 0,created_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(oid,quality))")?;
        // 旧库（video_sources 以 oid 单列为主键）迁移到 (oid,quality) 联合主键：逐画质各留一行
        let vs_pk: i64 = tx.query_row(
            "SELECT COUNT(*) FROM pragma_table_info('video_sources') WHERE pk>0",
            [],
            |r| r.get(0),
        )?;
        if vs_pk == 1 {
            tx.execute_batch(
                "ALTER TABLE video_sources RENAME TO video_sources_r79;
                 CREATE TABLE video_sources(oid TEXT NOT NULL,quality TEXT NOT NULL DEFAULT '',cache_id TEXT NOT NULL DEFAULT '',url TEXT NOT NULL DEFAULT '',duration REAL NOT NULL DEFAULT 0,created_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(oid,quality));
                 INSERT OR IGNORE INTO video_sources(oid,quality,cache_id,url,duration,created_at) SELECT oid,quality,cache_id,url,0,created_at FROM video_sources_r79;
                 DROP TABLE video_sources_r79;",
            )?;
        }
        // 上次退出时还在排队/运行的历史任务不自动续跑：暂停，由用户确认「继续」。
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS history_tasks (id TEXT PRIMARY KEY, gid INTEGER NOT NULL, uid INTEGER NOT NULL DEFAULT 0, mode TEXT NOT NULL DEFAULT 'default', state TEXT NOT NULL DEFAULT 'queued', boundary TEXT NOT NULL DEFAULT '', cursor TEXT NOT NULL DEFAULT '', oldest_ts INTEGER NOT NULL DEFAULT 0, newest_ts INTEGER NOT NULL DEFAULT 0, expected_from INTEGER NOT NULL DEFAULT 0, until_ts INTEGER NOT NULL DEFAULT 0, max_msgs INTEGER NOT NULL DEFAULT 0, gen INTEGER NOT NULL DEFAULT 0, pages INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, added INTEGER NOT NULL DEFAULT 0, existing INTEGER NOT NULL DEFAULT 0, confirm INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', retry_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
        )?;
        for col in ["until_ts", "max_msgs", "gen"] {
            let has: bool = tx.query_row(
                &format!("SELECT EXISTS(SELECT 1 FROM pragma_table_info('history_tasks') WHERE name='{col}')"),
                [],
                |r| r.get(0),
            )?;
            if !has {
                tx.execute_batch(&format!(
                    "ALTER TABLE history_tasks ADD COLUMN {col} INTEGER NOT NULL DEFAULT 0"
                ))?;
            }
        }
        tx.execute(
            "UPDATE history_tasks SET state='paused', error='interrupted', updated_at=? WHERE state IN ('queued','running','waiting_net','waiting_rate')",
            [started],
        )?;
        for gid in &groups {
            tx.execute("INSERT OR IGNORE INTO native_progress(gid,boundary) VALUES(?,COALESCE((SELECT mid FROM messages WHERE gid=? AND msg_type=321 AND COALESCE(history_only,0)=0 ORDER BY created_at DESC,id DESC LIMIT 1),'0'))",[gid,gid])?;
        }
        tx.commit()?;
        read::init(&read)?;
        cfg["watched_gids"] = json!(groups);
        cfg["send_enabled"] = json!(true);
        cfg["db_path"] = json!(target_db);
        cfg["read_state_db"] = json!(read);
        if db != target_db {
            // 迁移失败：保留旧库继续运行，配置里的目标路径和迁移标记留给下次启动重试
        } else {
            if let Some(obj) = cfg.as_object_mut() {
                obj.remove("db_path_migrate_from");
            }
        }
        for (k, dir) in [
            ("media_root", "media"),
            ("cache_root", "cache"),
            ("profiles_dir", "profiles"),
        ] {
            cfg[k] = json!(root.join(dir))
        }
        let mut tmp = tempfile::NamedTempFile::new_in(&root)?;
        serde_json::to_writer_pretty(&mut tmp, &cfg)?;
        tmp.flush()?;
        tmp.as_file().sync_all()?;
        tmp.persist(config)?;
        let mut token = [0u8; 24];
        getrandom::fill(&mut token).map_err(|_| "random failed")?;
        let account = Account {
            root,
            db: db.clone(),
            uid,
            name: request["name"].as_str().unwrap_or_default().into(),
            cookie,
            cred: token.iter().map(|b| format!("{b:02x}")).collect(),
            picked,
            joined,
            status: Mutex::new(
                json!({"state":"connecting","connected":false,"subscribed":false,"own_uid":uid,"own_name":request["name"]}),
            ),
            live_enabled: cfg["live_enabled"] != false,
            download: cfg["download_media"] != false,
            catchup: cfg["catchup_mode"]
                .as_str()
                .unwrap_or("on_anomaly")
                .to_lowercase(),
            interval: cfg["sanity_poll_seconds"]
                .as_u64()
                .unwrap_or(300)
                .clamp(60, 86400),
            stale: integer(&cfg["catchup_stale_seconds"])
                .unwrap_or(30)
                .clamp(0, 86400)
                * 1000,
            flights: Default::default(),
            images: Default::default(),
            video_memo: Default::default(),
            syncing: AtomicBool::new(false),
            wake: AtomicBool::new(false),
            events,
        };
        Ok(Self {
            account: Some(Arc::new(account)),
            groups,
            db,
            read,
            started,
        })
    }
    pub fn profile_name(&self) -> String {
        self.account
            .as_ref()
            .map(|a| format!("account-{}", a.uid))
            .unwrap_or_else(|| "preview".into())
    }
    pub fn credentials_valid(&self, body: &Value) -> bool {
        self.account
            .as_ref()
            .is_some_and(|a| body["sess"] == a.cred && a.status()["state"] != "expired")
    }
}
