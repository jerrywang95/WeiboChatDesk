//! 本机已保存的微博账号列表（只存 uid / 昵称 / 登录 profile 目录名，不存 Cookie）。
//! 每个账号的微博登录态仍由该账号独立的 WebView2 profile 目录保存；
//! 目录名规则与归属判断统一来自 `data_rules`，与安装程序和启动清理共用。
use crate::data_rules;
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex, OnceLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub const LEGACY_PROFILE: &str = data_rules::LEGACY_PROFILE;
const FILE: &str = data_rules::ACCOUNTS_FILE;
const BACKUP: &str = data_rules::ACCOUNTS_BACKUP;
const META: &str = data_rules::ACCOUNTS_META;
const PENDING: &str = data_rules::PENDING_CLEANUP;
static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
#[cfg(test)]
use std::sync::atomic::AtomicBool;
static OLD_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub uid: String,
    pub name: String,
    pub profile: String,
}

#[derive(Clone, Debug, Default)]
pub struct Registry {
    pub last: String,
    pub accounts: Vec<Entry>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RegistryStatus {
    /// 首次安装或旧版单账号：accounts.json 与 accounts.meta.json 均不存在。
    Missing,
    /// 正常读取且存在账号。
    Ok,
    /// 正常读取且用户确实已清空账号。
    Empty,
    /// 主文件损坏/缺失，但备份有效（保留损坏主文件不自动重写）。
    RecoveredBackup,
    /// 主文件/备份损坏或结构不正确。
    Corrupt,
    /// 读取失败（权限/占用/不是普通文件等）。
    Unreadable,
    /// 存在部分损坏、重复 UID/profile 冲突或 last 无效。
    Partial,
    /// 清单版本高于当前程序支持。
    FutureVersion,
}

impl RegistryStatus {
    pub fn usable_for_auto_restore(self) -> bool {
        matches!(
            self,
            RegistryStatus::Ok
                | RegistryStatus::Empty
                | RegistryStatus::Missing
                | RegistryStatus::RecoveredBackup
        )
    }
    pub fn allows_pending_cleanup(self) -> bool {
        matches!(
            self,
            RegistryStatus::Ok | RegistryStatus::Empty | RegistryStatus::RecoveredBackup
        )
    }
    pub fn healthy(self) -> bool {
        matches!(
            self,
            RegistryStatus::Ok
                | RegistryStatus::Empty
                | RegistryStatus::Missing
                | RegistryStatus::RecoveredBackup
        )
    }
}

#[derive(Clone, Debug)]
pub struct RegistryLoad {
    pub registry: Registry,
    pub status: RegistryStatus,
    pub notice: Option<String>,
}

impl Default for RegistryLoad {
    fn default() -> Self {
        Self {
            registry: Registry::default(),
            status: RegistryStatus::Missing,
            notice: None,
        }
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_uid(s: &str) -> Option<String> {
    if s.is_empty() || s.len() > 20 || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = s.parse::<i64>().ok()?;
    (n > 0).then(|| n.to_string())
}

/// 规范化 UID（去掉前导 0 等）；无效返回 None。
pub fn normalize_uid(s: &str) -> Option<String> {
    valid_uid(s.trim())
}

/// 身份一致性校验：expected=None 表示旧版单账号升级（尚无登记 UID），只要求实际 UID 合法；
/// expected=Some(uid) 时必须与上游识别出的实际 UID 规范化后严格相等。
pub fn identity_matches(expected: Option<&str>, actual: &str) -> bool {
    let Some(actual) = valid_uid(actual.trim()) else {
        return false;
    };
    match expected {
        None => true,
        Some(e) => valid_uid(e.trim()).as_deref() == Some(actual.as_str()),
    }
}

pub fn valid_profile(s: &str) -> bool {
    data_rules::valid_profile(s)
}

fn parse_bytes(bytes: &[u8]) -> ParsedResult {
    let text = match std::str::from_utf8(bytes) {
        Ok(t) => t.trim_start_matches('\u{feff}'),
        Err(_) => return ParsedResult::Corrupt("账号清单不是有效 UTF-8".into()),
    };
    if text.trim().is_empty() {
        return ParsedResult::Corrupt("账号清单为空".into());
    }
    let value: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return ParsedResult::Corrupt("账号清单不是有效 JSON".into()),
    };
    if value.as_object().and_then(|o| o.get("v")).is_some() && value["v"].as_i64() != Some(1) {
        return ParsedResult::FutureVersion;
    }
    match data_rules::parse_registry_value(&value) {
        Ok(p) if p.partial => ParsedResult::Partial(p),
        Ok(p) => ParsedResult::Ok(p),
        Err(e) => ParsedResult::Corrupt(e),
    }
}

enum ParsedResult {
    Ok(data_rules::ParsedRegistry),
    Partial(data_rules::ParsedRegistry),
    Corrupt(String),
    FutureVersion,
}

enum FileRead {
    Missing,
    Content(Vec<u8>),
    Unreadable(String),
}

fn read_regular(path: &Path) -> FileRead {
    match data_rules::ensure_plain(path) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return FileRead::Missing,
        Err(e) => return FileRead::Unreadable(format!("路径不安全：{e}")),
    }
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return FileRead::Missing,
        Err(e) => return FileRead::Unreadable(format!("无法读取文件信息：{e}")),
    };
    if !meta.is_file() {
        return FileRead::Unreadable("不是普通文件".into());
    }
    let mut f = match fs::File::open(path) {
        Ok(f) => f,
        Err(e) => return FileRead::Unreadable(format!("无法读取：{e}")),
    };
    let mut buf = Vec::new();
    match f.read_to_end(&mut buf) {
        Ok(_) => FileRead::Content(buf),
        Err(e) => FileRead::Unreadable(format!("读取失败：{e}")),
    }
}

fn parsed_to_registry(p: &data_rules::ParsedRegistry) -> Registry {
    Registry {
        last: p.last.clone(),
        accounts: p
            .entries
            .iter()
            .map(|e| Entry {
                uid: e.uid.clone(),
                name: e.name.clone(),
                profile: e.profile.clone(),
            })
            .collect(),
    }
}

fn read_meta(home: &Path) -> std::result::Result<Option<bool>, String> {
    let path = home.join(META);
    match read_regular(&path) {
        FileRead::Missing => Ok(None),
        FileRead::Unreadable(e) => Err(e),
        FileRead::Content(bytes) => {
            let v: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "accounts.meta.json 不是有效 JSON".to_string())?;
            if v["app"] != "WeiboChatDesk" || v["v"].as_i64() != Some(1) {
                return Err("accounts.meta.json 应用标识或版本无效".into());
            }
            v["cleared"]
                .as_bool()
                .map(Some)
                .ok_or_else(|| "accounts.meta.json 缺少 cleared 布尔值".into())
        }
    }
}

fn try_backup(home: &Path) -> std::result::Result<Registry, String> {
    let path = home.join(BACKUP);
    match read_regular(&path) {
        FileRead::Missing => Err("备份不存在".into()),
        FileRead::Unreadable(e) => Err(e),
        FileRead::Content(bytes) => match parse_bytes(&bytes) {
            ParsedResult::Ok(p) => Ok(parsed_to_registry(&p)),
            ParsedResult::Partial(_) => Err("备份存在损坏记录".into()),
            ParsedResult::Corrupt(e) => Err(e),
            ParsedResult::FutureVersion => Err("备份版本不受支持".into()),
        },
    }
}

impl Registry {
    /// 兼容旧调用的简化加载；需要判断状态时必须使用 `load_detailed`。
    pub fn load(home: &Path) -> Self {
        Self::load_detailed(home).registry
    }

    /// 严格区分缺省 / 正常 / 已清空 / 备份恢复 / 损坏 / 权限不足 / 部分损坏 / 版本不兼容。
    /// 损坏时绝不返回“假装已清空可清理”的状态，并保留原始文件不重写。
    pub fn load_detailed(home: &Path) -> RegistryLoad {
        let meta = read_meta(home);
        let primary = read_regular(&home.join(FILE));
        let meta_err = meta.as_ref().err().cloned();
        let meta_cleared = meta.as_ref().ok().copied().flatten();

        match primary {
            FileRead::Missing => {
                if let Some(e) = meta_err {
                    return RegistryLoad {
                        registry: Registry::default(),
                        status: RegistryStatus::Corrupt,
                        notice: Some(format!("账号状态文件异常（{e}），已保护登录目录，未自动清理或恢复。")),
                    };
                }
                if meta_cleared == Some(true) {
                    // 明确清空过账号：即使残留旧备份，也绝不恢复旧账号。
                    return RegistryLoad {
                        registry: Registry::default(),
                        status: RegistryStatus::Empty,
                        notice: None,
                    };
                }
                match try_backup(home) {
                    Ok(reg) => {
                        let notice = if reg.accounts.is_empty() {
                            None
                        } else {
                            Some("accounts.json 缺失，已从有效备份读取账号列表（原文件未改动）。".into())
                        };
                        RegistryLoad {
                            registry: reg,
                            status: RegistryStatus::RecoveredBackup,
                            notice,
                        }
                    }
                    Err(reason) => {
                        if meta_cleared == Some(false) {
                            RegistryLoad {
                                registry: Registry::default(),
                                status: RegistryStatus::Corrupt,
                                notice: Some(format!(
                                    "accounts.json 缺失且无法从备份恢复（{reason}）；已保护登录目录并停止自动恢复。"
                                )),
                            }
                        } else {
                            RegistryLoad {
                                registry: Registry::default(),
                                status: RegistryStatus::Missing,
                                notice: None,
                            }
                        }
                    }
                }
            }
            FileRead::Unreadable(e) => {
                // 权限/占用/不是普通文件：不尝试用旧备份顶替，保护原始数据。
                RegistryLoad {
                    registry: Registry::default(),
                    status: RegistryStatus::Unreadable,
                    notice: Some(format!(
                        "无法读取账号清单（{e}）；已保护登录目录，未自动恢复或清理。请检查文件权限或修复 accounts.json 后重启。"
                    )),
                }
            }
            FileRead::Content(bytes) => match parse_bytes(&bytes) {
                ParsedResult::Ok(p) => {
                    let reg = parsed_to_registry(&p);
                    let status = if reg.accounts.is_empty() {
                        RegistryStatus::Empty
                    } else {
                        RegistryStatus::Ok
                    };
                    let notice = meta_err
                        .as_ref()
                        .map(|e| format!("账号状态文件异常（{e}），已保护登录目录，未自动清理。"));
                    if meta_err.is_some() {
                        return RegistryLoad {
                            registry: reg,
                            status: RegistryStatus::Corrupt,
                            notice,
                        };
                    }
                    RegistryLoad {
                        registry: reg,
                        status,
                        notice: None,
                    }
                }
                ParsedResult::Partial(p) => RegistryLoad {
                    registry: parsed_to_registry(&p),
                    status: RegistryStatus::Partial,
                    notice: Some(
                        "账号清单存在部分损坏/重复/冲突记录；已保留全部登录目录，停止自动恢复与自动清理，请检查 accounts.json。"
                            .into(),
                    ),
                },
                ParsedResult::FutureVersion => RegistryLoad {
                    registry: Registry::default(),
                    status: RegistryStatus::FutureVersion,
                    notice: Some("accounts.json 版本高于当前程序支持；已停止自动恢复与清理，请升级程序或恢复备份。".into()),
                },
                ParsedResult::Corrupt(reason) => {
                    if meta_cleared == Some(true) {
                        // 用户明确清空后主文件损坏，不能回退旧备份重新激活账号。
                        return RegistryLoad {
                            registry: Registry::default(),
                            status: RegistryStatus::Empty,
                            notice: Some(format!(
                                "accounts.json 损坏（{reason}），但此前已明确清空账号；未恢复旧备份，原文件已保留。"
                            )),
                        };
                    }
                    match try_backup(home) {
                        Ok(reg) => {
                            let notice = if reg.accounts.is_empty() {
                                "accounts.json 损坏，已从有效备份读取（损坏原文件已保留，未自动重写）。".into()
                            } else {
                                "accounts.json 损坏，已从有效备份读取账号列表（损坏原文件已保留，未自动重写）。".into()
                            };
                            RegistryLoad {
                                registry: reg,
                                status: RegistryStatus::RecoveredBackup,
                                notice: Some(notice),
                            }
                        }
                        Err(backup_reason) => RegistryLoad {
                            registry: Registry::default(),
                            status: RegistryStatus::Corrupt,
                            notice: Some(format!(
                                "accounts.json 已损坏（{reason}），备份也无法使用（{backup_reason}）；已保护全部登录目录并停止自动恢复/清理，请手动修复或恢复备份。"
                            )),
                        },
                    }
                }
            },
        }
    }

    #[allow(dead_code)]
    pub fn from_json(data: &Value) -> Self {
        match data_rules::parse_registry_value(data) {
            Ok(p) => parsed_to_registry(&p),
            Err(_) => Registry::default(),
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "v": 1,
            "last": self.last,
            "accounts": self.accounts.iter().map(|e| json!({
                "uid": e.uid, "name": e.name, "profile": e.profile
            })).collect::<Vec<_>>(),
        })
    }

    /// 原子保存账号清单：先写元数据（明确清除意图），再交换主文件，最后写入同内容有效备份。
    /// 任何一步失败都保留原账号清单，避免主文件和有效备份同时丢失。
    pub fn save(&self, home: &Path) -> std::io::Result<()> {
        let _guard = WRITE_LOCK
            .get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        fs::create_dir_all(home)?;
        let data = serde_json::to_vec_pretty(&self.to_json())?;
        let meta = serde_json::to_vec_pretty(&json!({
            "app": "WeiboChatDesk",
            "v": 1,
            "cleared": self.accounts.is_empty(),
            "updated_at": now_ms(),
        }))?;
        swap_in(&home.join(META), &meta)?;
        swap_in(&home.join(FILE), &data)?;
        // 备份与主文件保持同一份最新有效状态，避免恢复旧备份时重新激活已退出账号。
        swap_in(&home.join(BACKUP), &data)?;
        Ok(())
    }

    pub fn upsert(&mut self, uid: &str, name: &str, profile: &str) -> bool {
        let Some(uid) = valid_uid(uid) else {
            return false;
        };
        if !valid_profile(profile) {
            return false;
        }
        let name: String = name.trim().chars().take(80).collect();
        self.accounts
            .retain(|e| e.uid != uid && e.profile != profile);
        self.accounts.push(Entry {
            uid: uid.clone(),
            name,
            profile: profile.to_owned(),
        });
        self.last = uid;
        true
    }

    pub fn find(&self, uid: &str) -> Option<&Entry> {
        let uid = valid_uid(uid)?;
        self.accounts.iter().find(|e| e.uid == uid)
    }

    pub fn find_by_profile(&self, profile: &str) -> Option<&Entry> {
        self.accounts.iter().find(|e| e.profile == profile)
    }

    #[allow(dead_code)]
    pub fn touch_last(&mut self, uid: &str) {
        if let Some(uid) = valid_uid(uid) {
            if self.accounts.iter().any(|e| e.uid == uid) {
                self.last = uid;
            }
        }
    }

    #[allow(dead_code)]
    pub fn remove(&mut self, uid: &str) {
        if let Some(uid) = valid_uid(uid) {
            self.accounts.retain(|e| e.uid != uid);
            if self.last == uid {
                self.last = self
                    .accounts
                    .last()
                    .map(|e| e.uid.clone())
                    .unwrap_or_default();
            }
        }
    }

    /// 上次使用的账号 profile（必须是已登记且目录仍存在的账号）。
    /// 只有从未生成过 accounts.json 的旧版单账号安装，才允许使用遗留的 `login-webview`。
    pub fn active_profile(&self, home: &Path) -> Option<String> {
        if !self.accounts.is_empty() {
            if !self.last.is_empty() {
                if let Some(e) = self.find(&self.last) {
                    if home.join(&e.profile).is_dir() {
                        return Some(e.profile.clone());
                    }
                }
            }
            for e in &self.accounts {
                if home.join(&e.profile).is_dir() {
                    return Some(e.profile.clone());
                }
            }
            return None;
        }
        if !home.join(FILE).try_exists().unwrap_or(true)
            && !home.join(META).try_exists().unwrap_or(true)
            && home.join(LEGACY_PROFILE).is_dir()
        {
            return Some(LEGACY_PROFILE.to_owned());
        }
        None
    }

    /// 新账号使用的独立登录 profile 目录名（严格数字编号，不与已登记/已有目录冲突）。
    pub fn next_profile(&self, home: &Path) -> String {
        let mut n = 2u32;
        loop {
            let name = format!("login-webview-{n}");
            let used = self.accounts.iter().any(|e| e.profile == name);
            if !used && !home.join(&name).exists() {
                return name;
            }
            n = n.saturating_add(1);
            if n == u32::MAX {
                return format!("login-webview-{}", std::process::id());
            }
        }
    }

    pub fn list_json(&self, home: &Path) -> Value {
        Value::Array(
            self.accounts
                .iter()
                .map(|e| {
                    json!({
                        "uid": e.uid,
                        "name": e.name,
                        "last": e.uid == self.last,
                        "exists": home.join(&e.profile).is_dir(),
                    })
                })
                .collect(),
        )
    }
}

fn swap_in(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("invalid path"))?;
    fs::create_dir_all(parent)?;
    let tmp = tempfile::NamedTempFile::new_in(parent)?;
    (&tmp).write_all(bytes)?;
    tmp.as_file().sync_all()?;
    let tmp_path = tmp.into_temp_path();
    let old = parent.join(format!(
        ".{}.old-{}-{}",
        path.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        std::process::id(),
        OLD_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let had = path.is_file();
    if had {
        fs::rename(path, &old)?;
    }
    match fs::rename(&tmp_path, path) {
        Ok(()) => {
            let _ = tmp_path.keep();
            if had {
                let _ = fs::remove_file(&old);
            }
            Ok(())
        }
        Err(e) => {
            if had {
                let _ = fs::rename(&old, path);
            }
            Err(e)
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingEntry {
    pub profile: String,
    /// 记录时的归属标记实例标识；用于防止同名目录被新账号复用后误删。
    pub instance: Option<String>,
    pub recorded_at: u64,
    pub reason: String,
}

#[derive(Clone, Debug, Default)]
pub struct PendingLoad {
    pub entries: Vec<PendingEntry>,
    pub error: Option<String>,
}

fn valid_instance(s: &str) -> bool {
    s.len() >= 16 && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// 读取持久化待清理队列。损坏时 entries 为空且 error 非空；调用方绝不能执行删除。
pub fn load_pending(home: &Path) -> PendingLoad {
    let path = home.join(PENDING);
    match read_regular(&path) {
        FileRead::Missing => PendingLoad::default(),
        FileRead::Unreadable(e) => PendingLoad {
            entries: vec![],
            error: Some(format!(
                "待清理记录无法读取（{e}），已停止清理，原记录保留。"
            )),
        },
        FileRead::Content(bytes) => {
            let v: Value = match serde_json::from_slice(&bytes) {
                Ok(v) => v,
                Err(_) => {
                    return PendingLoad {
                        entries: vec![],
                        error: Some("待清理记录损坏，已停止清理，原记录保留。".into()),
                    }
                }
            };
            if v["app"] != "WeiboChatDesk" || v["v"].as_i64() != Some(1) {
                return PendingLoad {
                    entries: vec![],
                    error: Some("待清理记录格式或版本无效，已停止清理，原记录保留。".into()),
                };
            }
            let Some(rows) = v["entries"].as_array() else {
                return PendingLoad {
                    entries: vec![],
                    error: Some("待清理记录缺少 entries 数组，已停止清理，原记录保留。".into()),
                };
            };
            let mut out = vec![];
            for row in rows {
                let Some(profile) = row["profile"].as_str().filter(|s| valid_profile(s)) else {
                    return PendingLoad {
                        entries: vec![],
                        error: Some("待清理记录包含非法 profile，已停止清理，原记录保留。".into()),
                    };
                };
                let instance = match row.get("instance") {
                    Some(Value::Null) | None => None,
                    Some(Value::String(s)) if valid_instance(s) => Some(s.clone()),
                    _ => {
                        return PendingLoad {
                            entries: vec![],
                            error: Some(
                                "待清理记录包含非法实例标识，已停止清理，原记录保留。".into(),
                            ),
                        }
                    }
                };
                if out
                    .iter()
                    .any(|e: &PendingEntry| e.profile == profile && e.instance == instance)
                {
                    continue;
                }
                out.push(PendingEntry {
                    profile: profile.to_string(),
                    instance,
                    recorded_at: row["recorded_at"].as_u64().unwrap_or(0),
                    reason: row["reason"].as_str().unwrap_or("").to_string(),
                });
            }
            PendingLoad {
                entries: out,
                error: None,
            }
        }
    }
}

pub fn save_pending(home: &Path, entries: &[PendingEntry]) -> io::Result<()> {
    let _guard = WRITE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let path = home.join(PENDING);
    if entries.is_empty() {
        match fs::remove_file(&path) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        }
    }
    let data = serde_json::to_vec_pretty(&json!({
        "app": "WeiboChatDesk",
        "v": 1,
        "entries": entries.iter().map(|e| json!({
            "profile": e.profile,
            "instance": e.instance,
            "recorded_at": e.recorded_at,
            "reason": e.reason,
        })).collect::<Vec<_>>(),
    }))?;
    swap_in(&path, &data)
}

/// 追加待清理项；已有损坏记录时拒绝覆盖（保护原记录）。
pub fn add_pending(
    home: &Path,
    profile: &str,
    instance: Option<String>,
    reason: &str,
) -> io::Result<()> {
    if !valid_profile(profile) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "非法 profile"));
    }
    let cur = load_pending(home);
    if let Some(e) = cur.error {
        return Err(io::Error::other(e));
    }
    let mut entries = cur.entries;
    if !entries
        .iter()
        .any(|e| e.profile == profile && e.instance == instance)
    {
        entries.push(PendingEntry {
            profile: profile.to_string(),
            instance,
            recorded_at: now_ms(),
            reason: reason.to_string(),
        });
    }
    save_pending(home, &entries)
}

pub fn remove_pending(home: &Path, profile: &str, instance: Option<&str>) -> io::Result<()> {
    let cur = load_pending(home);
    if let Some(e) = cur.error {
        return Err(io::Error::other(e));
    }
    let entries: Vec<PendingEntry> = cur
        .entries
        .into_iter()
        .filter(|e| !(e.profile == profile && e.instance.as_deref() == instance))
        .collect();
    save_pending(home, &entries)
}

#[cfg(test)]
static FAULT_READ_DIR: AtomicBool = AtomicBool::new(false);
#[cfg(test)]
static FAULT_METADATA_NAME: Mutex<Option<String>> = Mutex::new(None);

/// 严格枚举合法登录 profile 目录：读取/权限/元数据/重解析点错误必须向上传递，不吞成空列表。
pub fn profile_dirs(home: &Path) -> io::Result<Vec<String>> {
    #[cfg(test)]
    if FAULT_READ_DIR.load(Ordering::SeqCst) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "fault injection: read_dir denied",
        ));
    }
    let rd = match fs::read_dir(home) {
        Ok(r) => r,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e),
    };
    let mut out = vec![];
    for entry in rd {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if !valid_profile(name) {
            continue;
        }
        #[cfg(test)]
        if FAULT_METADATA_NAME
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_deref()
            == Some(name)
        {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "fault injection: metadata denied",
            ));
        }
        let p = entry.path();
        match data_rules::ensure_plain(&p) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        }
        let meta = fs::symlink_metadata(&p)?;
        if meta.is_dir() {
            out.push(name.to_owned());
        }
    }
    out.sort();
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_validation() {
        let tmp = tempfile::tempdir().unwrap();
        let mut r = Registry::default();
        assert!(r.upsert("123", "  张三  ", LEGACY_PROFILE));
        assert!(r.upsert("456", "李四", "login-webview-2"));
        assert!(!r.upsert("../x", "bad", "login-webview-3"));
        assert!(!r.upsert("789", "bad", "../login-webview-9"));
        r.save(tmp.path()).unwrap();
        let got = Registry::load(tmp.path());
        assert_eq!(got.accounts.len(), 2);
        assert_eq!(got.last, "456");
        assert_eq!(got.find("123").unwrap().name, "张三");
        assert_eq!(got.find("456").unwrap().profile, "login-webview-2");
        assert!(tmp.path().join(BACKUP).is_file());
        assert!(tmp.path().join(META).is_file());
    }

    #[test]
    fn upsert_reuses_profile_and_last() {
        let mut r = Registry::default();
        r.upsert("123", "A", LEGACY_PROFILE);
        r.upsert("456", "B", "login-webview-2");
        r.upsert("789", "C", "login-webview-2");
        assert_eq!(r.accounts.len(), 2);
        assert!(r.find("456").is_none());
        assert_eq!(r.find("789").unwrap().profile, "login-webview-2");
        r.upsert("123", "A2", "login-webview-3");
        assert_eq!(r.accounts.len(), 2);
        assert_eq!(r.find("123").unwrap().profile, "login-webview-3");
        assert_eq!(r.find("123").unwrap().name, "A2");
        assert_eq!(r.last, "123");
        r.remove("123");
        assert_eq!(r.last, "789");
        r.touch_last("789");
        assert_eq!(r.last, "789");
    }

    #[test]
    fn corrupt_file_is_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(tmp.path().join(FILE), b"{not json").unwrap();
        let loaded = Registry::load_detailed(tmp.path());
        assert_eq!(loaded.status, RegistryStatus::Corrupt);
        assert!(loaded.registry.accounts.is_empty());
        let r = Registry::from_json(&json!({
            "last": "999",
            "accounts": [
                {"uid":"123","name":"ok","profile":"login-webview"},
                {"uid":"123","name":"dup","profile":"login-webview-2"},
                {"uid":"456","name":"evil","profile":"../account-1/webview"},
                {"uid":"789","name":"x","profile":"login-webview-3"}
            ]
        }));
        assert_eq!(r.accounts.len(), 2);
        assert_eq!(r.last, "789");
        assert!(r.find("456").is_none());
    }

    #[test]
    fn active_profile_never_falls_back_to_stale_legacy_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let mut r = Registry::default();
        assert_eq!(r.active_profile(home), None);
        fs::create_dir(home.join(LEGACY_PROFILE)).unwrap();
        assert_eq!(r.active_profile(home).as_deref(), Some(LEGACY_PROFILE));
        r.save(home).unwrap();
        assert_eq!(r.active_profile(home), None);
        r.upsert("123", "A", LEGACY_PROFILE);
        r.upsert("456", "B", "login-webview-2");
        assert_eq!(r.active_profile(home).as_deref(), Some(LEGACY_PROFILE));
        fs::create_dir(home.join("login-webview-2")).unwrap();
        r.touch_last("456");
        assert_eq!(r.active_profile(home).as_deref(), Some("login-webview-2"));
        r.remove("456");
        fs::remove_file(home.join(FILE)).unwrap();
        fs::remove_file(home.join(META)).unwrap();
        fs::remove_file(home.join(BACKUP)).unwrap();
        fs::create_dir(home.join("login-webview-3")).unwrap();
        assert_eq!(r.active_profile(home).as_deref(), Some(LEGACY_PROFILE));
        assert_eq!(r.next_profile(home), "login-webview-4");
    }

    #[test]
    fn save_recovers_from_backup_and_preserves_old_on_bad_target() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let mut r = Registry::default();
        r.upsert("123", "A", LEGACY_PROFILE);
        r.save(home).unwrap();
        // 备份与主文件同样是最新有效状态
        let got = try_backup(home).unwrap();
        assert_eq!(got.find("123").unwrap().name, "A");
        // 主文件损坏时从有效备份恢复，原损坏文件不被自动改写
        let corrupted = b"{broken".to_vec();
        fs::write(home.join(FILE), &corrupted).unwrap();
        let loaded = Registry::load_detailed(home);
        assert_eq!(loaded.status, RegistryStatus::RecoveredBackup);
        assert_eq!(loaded.registry.find("123").unwrap().name, "A");
        assert_eq!(fs::read(home.join(FILE)).unwrap(), corrupted);
        // 目标同名目录（写失败）：原清单/备份不会被破坏，返回错误
        fs::remove_file(home.join(FILE)).unwrap();
        fs::create_dir(home.join(FILE)).unwrap();
        assert!(r.save(home).is_err());
        assert!(home.join(FILE).is_dir());
        assert!(try_backup(home).is_ok());
    }

    #[test]
    fn identity_is_normalized_and_strict() {
        assert_eq!(normalize_uid("00123"), Some("123".into()));
        assert!(identity_matches(Some("123"), "00123"));
        assert!(identity_matches(None, "123"));
        assert!(!identity_matches(Some("123"), "456"));
        assert!(!identity_matches(Some("123"), "abc"));
        assert!(!identity_matches(Some("abc"), "123"));
    }

    #[test]
    fn profile_dirs_include_legacy_and_numbered_only() {
        let tmp = tempfile::tempdir().unwrap();
        for d in [
            "login-webview",
            "login-webview-2",
            "login-webview-3",
            "account-1",
        ] {
            fs::create_dir(tmp.path().join(d)).unwrap();
        }
        fs::write(tmp.path().join("login-webview-9"), "file").unwrap();
        assert_eq!(
            profile_dirs(tmp.path()).unwrap(),
            vec![
                "login-webview".to_string(),
                "login-webview-2".to_string(),
                "login-webview-3".to_string()
            ]
        );
        // 根目录不存在：幂等空
        assert!(profile_dirs(&tmp.path().join("nope")).unwrap().is_empty());
        // 故障注入：枚举失败/元数据失败必须返回错误，不得当空列表
        FAULT_READ_DIR.store(true, Ordering::SeqCst);
        assert!(profile_dirs(tmp.path()).is_err());
        FAULT_READ_DIR.store(false, Ordering::SeqCst);
        *FAULT_METADATA_NAME.lock().unwrap() = Some("login-webview-2".into());
        assert!(profile_dirs(tmp.path()).is_err());
        *FAULT_METADATA_NAME.lock().unwrap() = None;
    }

    #[test]
    fn loader_distinguishes_all_states_and_never_rewrites_corrupt_primary() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::Missing
        );
        // 空文件
        fs::write(home.join(FILE), b"").unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::Corrupt);
        assert!(l.notice.is_some());
        // 非法 JSON
        fs::write(home.join(FILE), b"{bad").unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::Corrupt);
        assert_eq!(fs::read(home.join(FILE)).unwrap(), b"{bad");
        // 合法 JSON 但结构不对
        fs::write(home.join(FILE), b"[]").unwrap();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::Corrupt
        );
        fs::write(home.join(FILE), b"{\"v\":1}").unwrap();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::Corrupt
        );
        // 版本不兼容
        fs::write(home.join(FILE), b"{\"v\":2,\"accounts\":[]}").unwrap();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::FutureVersion
        );
        // 部分账号损坏 / 重复冲突
        fs::write(
            home.join(FILE),
            r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"bad","name":"x","profile":"login-webview-2"}]}"#,
        )
        .unwrap();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::Partial
        );
        fs::write(
            home.join(FILE),
            r#"{"v":1,"last":"123","accounts":[{"uid":"123","name":"甲","profile":"login-webview"},{"uid":"456","name":"乙","profile":"login-webview"}]}"#,
        )
        .unwrap();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::Partial
        );
        // 主坏备好
        let mut good = Registry::default();
        good.upsert("123", "甲", LEGACY_PROFILE);
        good.save(home).unwrap();
        fs::write(home.join(FILE), b"{bad").unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::RecoveredBackup);
        assert_eq!(l.registry.find("123").unwrap().name, "甲");
        // 主备均坏
        fs::write(home.join(BACKUP), b"{also bad").unwrap();
        assert_eq!(
            Registry::load_detailed(home).status,
            RegistryStatus::Corrupt
        );
        // 正常清空
        good.accounts.clear();
        good.last.clear();
        good.save(home).unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::Empty);
        assert!(l.registry.accounts.is_empty());
        // 主动退出后遗留旧备份 + 主文件损坏：绝不恢复旧账号
        fs::write(
            home.join(BACKUP),
            serde_json::to_vec(&json!({
                "v": 1, "last": "123",
                "accounts": [{"uid":"123","name":"甲","profile":"login-webview"}]
            }))
            .unwrap(),
        )
        .unwrap();
        fs::write(home.join(FILE), b"{bad").unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::Empty);
        assert!(l.registry.accounts.is_empty());
        // 主文件不存在但 meta 明确已清空 + 旧备份：仍不恢复旧账号
        fs::remove_file(home.join(FILE)).unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::Empty);
        assert!(l.registry.accounts.is_empty());
        // 主文件不存在、meta 缺失、旧备份有效：恢复备份
        fs::remove_file(home.join(META)).unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::RecoveredBackup);
        assert_eq!(l.registry.find("123").unwrap().name, "甲");
        // 主文件读取失败（同名目录）：不可用
        fs::remove_file(home.join(FILE)).ok();
        fs::create_dir(home.join(FILE)).unwrap();
        let l = Registry::load_detailed(home);
        assert_eq!(l.status, RegistryStatus::Unreadable);
    }

    #[test]
    fn pending_queue_roundtrip_corrupt_and_idempotent() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        assert!(load_pending(home).entries.is_empty());
        add_pending(
            home,
            "login-webview-2",
            Some("abcdef0123456789".into()),
            "forget",
        )
        .unwrap();
        add_pending(
            home,
            "login-webview-2",
            Some("abcdef0123456789".into()),
            "forget",
        )
        .unwrap();
        let l = load_pending(home);
        assert!(l.error.is_none());
        assert_eq!(l.entries.len(), 1);
        assert_eq!(l.entries[0].profile, "login-webview-2");
        remove_pending(home, "login-webview-2", Some("abcdef0123456789")).unwrap();
        assert!(!home.join(PENDING).exists());
        let _ = tmp;
    }

    #[test]
    fn corrupt_pending_queue_is_preserved_and_never_treated_as_empty() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        fs::write(home.join(PENDING), b"{broken").unwrap();
        let l = load_pending(home);
        assert!(l.error.is_some());
        assert!(l.entries.is_empty());
        assert_eq!(fs::read(home.join(PENDING)).unwrap(), b"{broken");
        assert!(add_pending(home, "login-webview-2", None, "x").is_err());
        assert_eq!(fs::read(home.join(PENDING)).unwrap(), b"{broken");
        // 非法 profile 也视为损坏
        fs::write(
            home.join(PENDING),
            r#"{"app":"WeiboChatDesk","v":1,"entries":[{"profile":"../x","instance":null,"recorded_at":0,"reason":"x"}]}"#,
        )
        .unwrap();
        assert!(load_pending(home).error.is_some());
        // 篡改实例标识
        fs::write(
            home.join(PENDING),
            r#"{"app":"WeiboChatDesk","v":1,"entries":[{"profile":"login-webview-2","instance":"zz","recorded_at":0,"reason":"x"}]}"#,
        )
        .unwrap();
        assert!(load_pending(home).error.is_some());
    }
}
