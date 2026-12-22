//! 账号数据 / 登录 profile 的唯一归属规则。
//! `accounts.rs`（运行期账号清单）、`bin/storage.rs`（安装迁移 / 卸载清理）与 `main.rs`
//! （清除登录 / 启动维护 / 重复扫码清理）必须共用这里。
//!
//! 重要原则：目录名合法 != 目录属于本程序。无法确认归属的路径一律按 Unknown 保留；
//! 不安全的链接/重解析点、损坏的归属标记与明显冲突按错误处理，绝不能递归删除。
#![allow(dead_code)]

use std::{
    collections::HashSet,
    fs,
    io::{self, ErrorKind, Read, Write},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

pub const ACCOUNTS_FILE: &str = "accounts.json";
pub const ACCOUNTS_BACKUP: &str = "accounts.json.bak";
pub const ACCOUNTS_META: &str = "accounts.meta.json";
pub const PENDING_CLEANUP: &str = "pending_profile_cleanup.json";
pub const OWNER_MARKER: &str = ".webochatdesk-owner.json";
pub const BACKUP_MARKER: &str = ".webochatdesk-backup.json";
pub const LEGACY_PROFILE: &str = "login-webview";

pub const KIND_PROFILE: &str = "login-profile";
pub const KIND_SHELL: &str = "shell";
pub const KIND_PREVIEW: &str = "preview";
pub const KIND_ACCOUNT: &str = "account";
pub const KIND_BACKUP: &str = "migration-backup";

/// 历史账号清单里已登记的 profile 名允许的宽松安全规则（兼容历史非数字后缀）。
fn ci_eq(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

fn ci_strip<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

pub fn valid_profile(s: &str) -> bool {
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    if ci_eq(s, LEGACY_PROFILE) {
        return true;
    }
    let Some(rest) = ci_strip(s, "login-webview-") else {
        return false;
    };
    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// 新版本自动创建登录目录时使用的严格编号规则。
pub fn strict_numbered_profile(s: &str) -> bool {
    ci_strip(s, "login-webview-")
        .is_some_and(|n| !n.is_empty() && n.len() <= 10 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// 未登记、无标记的历史目录只允许 `login-webview` 或严格数字编号才可能靠结构识别。
pub fn legacy_discoverable_profile(s: &str) -> bool {
    ci_eq(s, LEGACY_PROFILE) || strict_numbered_profile(s)
}

/// `account-<数字>` 目录名。
pub fn valid_account_dir(s: &str) -> bool {
    ci_strip(s, "account-").is_some_and(|id| {
        !id.is_empty() && id.len() <= 20 && id.bytes().all(|b| b.is_ascii_digit())
    })
}

pub fn is_app_root_entry(s: &str) -> bool {
    valid_account_dir(s)
        || valid_profile(s)
        || is_app_control_file(s)
        || ci_eq(s, "preview")
        || ci_eq(s, "shell")
}

pub fn is_app_control_file(s: &str) -> bool {
    [
        ACCOUNTS_FILE,
        ACCOUNTS_BACKUP,
        ACCOUNTS_META,
        PENDING_CLEANUP,
    ]
    .iter()
    .any(|n| ci_eq(s, n))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedEntry {
    pub uid: String,
    pub name: String,
    pub profile: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedRegistry {
    pub entries: Vec<ParsedEntry>,
    pub last: String,
    /// 结构大体有效，但存在被忽略的损坏记录/重复/冲突/无效 last。
    pub partial: bool,
    pub issues: Vec<String>,
}

fn normalize_uid(s: &str) -> Option<String> {
    let t = s.trim();
    if t.is_empty() || t.len() > 20 || !t.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n = t.parse::<i64>().ok()?;
    (n > 0).then(|| n.to_string())
}

/// 严格解析账号清单：顶层结构/版本错误直接 Err；记录级损坏/重复/冲突记为 partial，绝不静默当空清单。
pub fn parse_registry_value(data: &serde_json::Value) -> Result<ParsedRegistry, String> {
    let Some(obj) = data.as_object() else {
        return Err("账号清单顶层不是 JSON 对象".into());
    };
    if let Some(v) = obj.get("v") {
        if v.as_i64() != Some(1) {
            return Err("账号清单版本不受支持".into());
        }
    }
    let Some(rows) = obj.get("accounts").and_then(|v| v.as_array()) else {
        return Err("账号清单缺少 accounts 数组".into());
    };
    let mut out = ParsedRegistry::default();
    for (idx, row) in rows.iter().enumerate() {
        let Some(robj) = row.as_object() else {
            out.partial = true;
            out.issues.push(format!("accounts[{idx}] 不是对象"));
            continue;
        };
        let Some(uid) = robj
            .get("uid")
            .and_then(|v| v.as_str())
            .and_then(normalize_uid)
        else {
            out.partial = true;
            out.issues.push(format!("accounts[{idx}] uid 无效"));
            continue;
        };
        let profile = robj
            .get("profile")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if !valid_profile(&profile) {
            out.partial = true;
            out.issues.push(format!("accounts[{idx}] profile 无效"));
            continue;
        }
        if out
            .entries
            .iter()
            .any(|e| e.uid == uid || e.profile == profile)
        {
            out.partial = true;
            out.issues
                .push(format!("accounts[{idx}] UID 或 profile 重复/冲突"));
            continue;
        }
        let name: String = robj
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .chars()
            .take(80)
            .collect();
        out.entries.push(ParsedEntry { uid, name, profile });
    }
    let raw_last = obj
        .get("last")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let last_valid = normalize_uid(&raw_last).filter(|u| out.entries.iter().any(|e| e.uid == *u));
    if let Some(last) = last_valid {
        out.last = last;
    } else {
        if !raw_last.is_empty() {
            out.partial = true;
            out.issues.push("last 指向不存在的账号或无效".into());
        }
        if let Some(e) = out.entries.last() {
            out.last = e.uid.clone();
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Ownership {
    /// 有可靠证据属于本程序，且内容干净：可整体迁移 / 清理。
    ConfirmedOwned,
    /// 已确认包含本程序数据，但混有无法确认归属的顶层条目（列出这些条目名）。
    /// 只允许按「已确认属于本程序的条目」选择性处理，绝不能整体迁移或删除。
    ConfirmedMixed(Vec<String>),
    /// 明确不是本程序数据 / 证据不足（普通用户目录）：必须原地保留，不迁移、不删除、不补写标记。
    Unknown,
    /// 有归属证据但无法可靠检查（数据库被占用、损坏或读取失败等）：不得静默跳过，必须报明确原因。
    Unverified(String),
}

/// 只读检查 messages.db 的结果（不创建文件、不修改原库）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DbState {
    Missing,
    /// 本程序的聊天数据库（表/列结构匹配）
    App,
    /// 空 SQLite 数据库（没有任何表；可能是刚创建尚未初始化）
    EmptySqlite,
    /// 合法 SQLite，但不是本程序的数据库结构（含其他应用的表）
    OtherSqlite,
    /// 存在但不是 SQLite（文本/空文件/目录等），单独不构成归属证据
    NotSqlite,
    /// 有 SQLite 头但被占用/损坏/无法读取
    Unreadable(String),
}

#[derive(Debug, Clone)]
struct AccountScan {
    /// 已确认属于本程序的顶层条目（文件名）
    known: Vec<String>,
    /// 无法确认归属的顶层条目（文件名）
    unknown: Vec<String>,
    db: DbState,
    config_app: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerMarker {
    pub kind: String,
    pub instance: String,
    pub backup_id: String,
    pub source_root: String,
    pub profile: String,
    pub uid: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarkerState {
    Missing,
    Valid(OwnerMarker),
    Invalid(String),
}

/// 账号清单里的可信集合（用于确认历史无标记目录）。
#[derive(Debug, Default)]
pub struct RegistrySets {
    pub profiles: HashSet<String>,
    pub account_dirs: HashSet<String>,
}

impl RegistrySets {
    pub fn has_profile(&self, name: &str) -> bool {
        self.profiles.iter().any(|p| ci_eq(p, name))
    }
    pub fn has_account_dir(&self, name: &str) -> bool {
        self.account_dirs.iter().any(|d| ci_eq(d, name))
    }
    pub fn from_entries<'a>(
        profiles: impl IntoIterator<Item = &'a str>,
        uids: impl IntoIterator<Item = &'a str>,
    ) -> Self {
        Self {
            profiles: profiles.into_iter().map(str::to_owned).collect(),
            account_dirs: uids.into_iter().map(|u| format!("account-{u}")).collect(),
        }
    }
}

/// 路径及所有祖先都不能是符号链接 / Windows reparse point；不存在时返回 NotFound。
pub fn ensure_plain(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if m.file_attributes() & 0x400 != 0 {
                    return Err(io::Error::new(
                        ErrorKind::InvalidInput,
                        "路径是 Windows 重解析点，已拒绝访问",
                    ));
                }
            }
            if m.is_symlink() {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "路径是符号链接，已拒绝访问",
                ));
            }
            Ok(())
        }
        Err(e) => Err(e),
    }
}

/// 检查路径本身及存在的祖先（不跟随链接）。
pub fn ensure_plain_ancestors(path: &Path) -> io::Result<()> {
    for p in path.ancestors() {
        match ensure_plain(p) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn random_hex() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("randomness unavailable"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

fn small_json_text(text: &str, max: usize) -> Option<serde_json::Value> {
    let mut f = fs::File::open(text).ok()?;
    let mut buf = Vec::new();
    Read::by_ref(&mut f)
        .take((max + 1) as u64)
        .read_to_end(&mut buf)
        .ok()?;
    if buf.len() > max {
        return None;
    }
    let text = String::from_utf8(buf).ok()?;
    serde_json::from_str(text.trim().trim_start_matches('\u{feff}')).ok()
}

fn valid_instance(s: &str) -> bool {
    s.len() >= 16 && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn remove_dir_once_preserve_markers(dir: &Path) -> io::Result<()> {
    let meta = match fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(io::Error::new(ErrorKind::InvalidInput, "拒绝删除重解析点"));
        }
    }
    if meta.is_symlink() {
        return Err(io::Error::new(ErrorKind::InvalidInput, "拒绝删除符号链接"));
    }
    if !meta.is_dir() {
        fs::remove_file(dir)?;
        return Ok(());
    }
    let mut markers = vec![];
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let p = entry.path();
        let name = entry.file_name();
        let is_marker = name == OWNER_MARKER || name == BACKUP_MARKER;
        let m = match fs::symlink_metadata(&p) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        };
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes() & 0x400 != 0 {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "拒绝删除重解析点内容",
                ));
            }
        }
        if m.is_symlink() {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                "拒绝删除符号链接内容",
            ));
        }
        if is_marker && m.is_file() {
            markers.push(p);
            continue;
        }
        if m.is_dir() {
            remove_dir_once_preserve_markers(&p)?;
        } else {
            fs::remove_file(&p)?;
        }
    }
    // 归属标记最后删除：删除中途失败时，重试仍能凭标记确认归属，不会把残留目录误当新账号。
    for m in markers {
        match fs::remove_file(&m) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    match fs::remove_dir(dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// 有限重试删除目录；保留归属标记到最后，失败后再次调用可安全继续。
pub fn remove_tree_retry(dir: &Path, attempts: u64, delay: std::time::Duration) -> io::Result<()> {
    let mut last = None;
    for attempt in 0..attempts.max(1) {
        match remove_dir_once_preserve_markers(dir) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
            Err(e) => {
                last = Some(e);
                if attempt + 1 < attempts {
                    std::thread::sleep(delay);
                }
            }
        }
    }
    Err(last.unwrap_or_else(|| io::Error::other("删除目录失败")))
}

/// 读取归属标记；不跟随符号链接，标记损坏/结构不符明确返回 Invalid。
pub fn read_owner_marker_marker(dir: &Path, marker_name: &str) -> MarkerState {
    let path = dir.join(marker_name);
    match ensure_plain(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => return MarkerState::Missing,
        Err(e) => return MarkerState::Invalid(format!("归属标记路径不安全：{e}")),
    }
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return MarkerState::Missing,
        Err(e) => return MarkerState::Invalid(format!("无法读取归属标记：{e}")),
    };
    if !meta.is_file() {
        return MarkerState::Invalid("归属标记不是普通文件".into());
    }
    let Some(v) = small_json_text(path.to_string_lossy().as_ref(), 4096) else {
        return MarkerState::Invalid("归属标记不是有效 JSON".into());
    };
    if v["app"] != "WeiboChatDesk" {
        return MarkerState::Invalid("归属标记应用标识不符".into());
    }
    if v["v"].as_i64() != Some(1) {
        return MarkerState::Invalid("归属标记版本不支持".into());
    }
    let Some(kind) = v["kind"].as_str().filter(|s| !s.is_empty()) else {
        return MarkerState::Invalid("归属标记缺少 kind".into());
    };
    let Some(instance) = v["instance"].as_str().filter(|s| valid_instance(s)) else {
        return MarkerState::Invalid("归属标记缺少有效实例标识".into());
    };
    let backup_id = v["backup_id"].as_str().unwrap_or("").to_string();
    if kind == KIND_BACKUP && !valid_instance(&backup_id) {
        return MarkerState::Invalid("备份标记缺少有效备份标识".into());
    }
    MarkerState::Valid(OwnerMarker {
        kind: kind.to_string(),
        instance: instance.to_string(),
        backup_id,
        source_root: v["source_root"].as_str().unwrap_or("").to_string(),
        profile: v["profile"].as_str().unwrap_or("").to_string(),
        uid: v["uid"].as_str().unwrap_or("").to_string(),
    })
}

pub fn read_owner_marker(dir: &Path) -> MarkerState {
    read_owner_marker_marker(dir, OWNER_MARKER)
}

/// 由程序在确认创建 / 接管合法应用目录时写入版本化归属标记。
/// 已存在有效标记时返回已有 instance；损坏标记拒绝覆盖；不写任何敏感信息。
pub fn ensure_owner_marker(
    dir: &Path,
    kind: &str,
    extra: Option<serde_json::Value>,
) -> io::Result<String> {
    ensure_plain_ancestors(dir)?;
    if !dir.exists() {
        fs::create_dir_all(dir)?;
    }
    ensure_plain(dir)?;
    if !fs::symlink_metadata(dir)?.is_dir() {
        return Err(io::Error::new(ErrorKind::InvalidInput, "归属目录不是目录"));
    }
    match read_owner_marker(dir) {
        MarkerState::Valid(m) => {
            if m.kind != kind {
                return Err(io::Error::new(
                    ErrorKind::InvalidInput,
                    "已有归属标记类型不符",
                ));
            }
            return Ok(m.instance);
        }
        MarkerState::Invalid(reason) => {
            return Err(io::Error::new(
                ErrorKind::InvalidInput,
                format!("已有归属标记损坏：{reason}"),
            ));
        }
        MarkerState::Missing => {}
    }
    let instance = random_hex()?;
    let mut obj = serde_json::Map::new();
    obj.insert("app".into(), serde_json::json!("WeiboChatDesk"));
    obj.insert("v".into(), serde_json::json!(1));
    obj.insert("kind".into(), serde_json::json!(kind));
    obj.insert("instance".into(), serde_json::json!(instance));
    obj.insert("created_at".into(), serde_json::json!(now_ms()));
    if let Some(serde_json::Value::Object(extra)) = extra {
        for (k, v) in extra {
            if !matches!(k.as_str(), "app" | "v" | "kind" | "instance" | "created_at") {
                obj.insert(k, v);
            }
        }
    }
    let data = serde_json::to_vec_pretty(&serde_json::Value::Object(obj))
        .map_err(|_| io::Error::other("marker encode failed"))?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    tmp.write_all(&data)?;
    tmp.as_file().sync_all()?;
    let target = dir.join(OWNER_MARKER);
    tmp.persist(&target)
        .map_err(|_| io::Error::other("marker write failed"))?;
    Ok(instance)
}

pub fn write_backup_marker(
    backup_dir: &Path,
    backup_id: &str,
    source_root: &Path,
    target_root: &Path,
) -> io::Result<()> {
    ensure_plain_ancestors(backup_dir)?;
    if read_owner_marker_marker(backup_dir, BACKUP_MARKER) != MarkerState::Missing {
        return Err(io::Error::new(
            ErrorKind::AlreadyExists,
            "备份目录已有归属标记",
        ));
    }
    let instance = random_hex()?;
    let data = serde_json::to_vec_pretty(&serde_json::json!({
        "app": "WeiboChatDesk",
        "v": 1,
        "kind": KIND_BACKUP,
        "instance": instance,
        "backup_id": backup_id,
        "created_at": now_ms(),
        "source_root": source_root.to_string_lossy(),
        "target_root": target_root.to_string_lossy(),
        "migration_version": 1,
    }))
    .map_err(|_| io::Error::other("backup marker encode failed"))?;
    let tmp = tempfile::NamedTempFile::new_in(backup_dir)?;
    (&tmp).write_all(&data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(backup_dir.join(BACKUP_MARKER))
        .map_err(|_| io::Error::other("backup marker write failed"))?;
    Ok(())
}

/// WebView2/Chromium 用户数据特征。只能作为“结构证据”之一，不能只看名称。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebviewEvidence {
    pub strong: bool,
    /// 顶层是否存在无法识别的普通文件/目录（视为混合内容，必须保留）。
    pub clean: bool,
    /// 无法确认归属的顶层条目名（未知文件/目录）。
    pub unknown: Vec<String>,
    /// 旧版单文件布局：顶层直接有 Cookies / Local State 文件（历史 login-webview 目录）。
    pub legacy_single: bool,
}

const KNOWN_WEBVIEW_TOP: &[&str] = &[
    OWNER_MARKER,
    "EBWebView",
    "Local State",
    "Default",
    "Cookies",
    "Network",
    "Preferences",
    "Crashpad",
    "ShaderCache",
    "GrShaderCache",
    "GraphiteDawnCache",
    "GPUCache",
    "Local Storage",
    "Session Storage",
    "IndexedDB",
    "Shared Dictionary",
    "component_crx_cache",
    "extensions_crx_cache",
    "BrowserMetrics",
    "CertificateRevocation",
    "First Run",
    "Sentinel",
    "lockfile",
    "DevToolsActivePort",
    "webview",
    "media",
];

/// EBWebView 目录内部是否是真实的 WebView2 数据结构（不能只看 EBWebView 这个名字：
/// 任意普通目录里建一个 EBWebView 文件夹不能成为"属于本程序"的证据）。
fn ebwebview_is_real(eb: &Path) -> bool {
    let has_file = |p: &Path| {
        fs::symlink_metadata(p)
            .map(|m| m.is_file())
            .unwrap_or(false)
    };
    let is_dir = |p: &Path| {
        fs::symlink_metadata(p)
            .map(|m| m.is_dir() && !m.is_symlink())
            .unwrap_or(false)
    };
    if has_file(&eb.join("Local State")) {
        return true;
    }
    let def = eb.join("Default");
    if is_dir(&def) {
        let net = def.join("Network");
        return has_file(&def.join("Cookies"))
            || has_file(&net.join("Cookies"))
            || has_file(&def.join("Preferences"));
    }
    false
}

pub fn webview_evidence(dir: &Path) -> io::Result<WebviewEvidence> {
    let meta = fs::symlink_metadata(dir)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes() & 0x400 != 0 {
            return Err(io::Error::new(ErrorKind::InvalidInput, "目录是重解析点"));
        }
    }
    if meta.is_symlink() || !meta.is_dir() {
        return Err(io::Error::new(ErrorKind::InvalidInput, "目录不安全"));
    }
    let mut has_eb = false;
    let mut eb_real = false;
    let mut has_local_state = false;
    let mut has_default = false;
    let mut has_cookies = false;
    let mut has_network = false;
    let mut has_prefs = false;
    let mut clean = true;
    let mut unknown: Vec<String> = Vec::new();
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            clean = false;
            unknown.push("<非 UTF-8 名称>".into());
            continue;
        };
        let p = entry.path();
        match ensure_plain(&p) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(e),
        }
        let m = fs::symlink_metadata(&p)?;
        let known = KNOWN_WEBVIEW_TOP.iter().any(|k| ci_eq(k, name));
        if !known {
            clean = false;
            unknown.push(name.to_string());
        }
        if ci_eq(name, "EBWebView") && m.is_dir() {
            has_eb = true;
            eb_real = ebwebview_is_real(&p);
        }
        if ci_eq(name, "Local State") && m.is_file() {
            has_local_state = true;
        }
        if ci_eq(name, "Default") && m.is_dir() {
            has_default = true;
        }
        if ci_eq(name, "Cookies") && m.is_file() {
            has_cookies = true;
        }
        if ci_eq(name, "Network") && m.is_dir() {
            has_network = true;
        }
        if ci_eq(name, "Preferences") && m.is_file() {
            has_prefs = true;
        }
    }
    let strong = (has_eb && eb_real)
        || (has_local_state && (has_default || has_cookies || has_network || has_prefs))
        || (has_default && has_cookies);
    unknown.sort();
    Ok(WebviewEvidence {
        strong,
        clean,
        unknown,
        legacy_single: has_cookies || has_local_state,
    })
}

fn only_marker_file(dir: &Path) -> io::Result<bool> {
    let mut saw_marker = false;
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Ok(false);
        };
        if name == OWNER_MARKER {
            let m = fs::symlink_metadata(entry.path())?;
            if !m.is_file() {
                return Ok(false);
            }
            saw_marker = true;
        } else {
            return Ok(false);
        }
    }
    Ok(saw_marker)
}

const KNOWN_ACCOUNT_TOP: &[&str] = &[
    OWNER_MARKER,
    "config.json",
    "messages.db",
    "messages.db-wal",
    "messages.db-shm",
    "messages.db-journal",
    "read.db",
    "read.db-wal",
    "read.db-shm",
    "read.db-journal",
    "view_state.json",
    "live_coverage.json",
    "update-check.json",
    "desktop_port",
    "desktop_port.tmp",
    "official_session.json",
    "webview",
    "profiles",
    "cache",
    "media",
    "favorites",
    "stickers",
    "official_stickers",
    "drafts",
    "outbox",
    "attachments",
    "readstate",
    "read_state",
    "temp",
    "tmp",
];

/// 账号目录下允许是「目录」的已知条目；其余已知条目必须是普通文件（类型不符算未知内容）。
const KNOWN_ACCOUNT_DIRS: &[&str] = &[
    "webview",
    "profiles",
    "cache",
    "media",
    "favorites",
    "stickers",
    "official_stickers",
    "drafts",
    "outbox",
    "attachments",
    "readstate",
    "read_state",
    "temp",
    "tmp",
];

fn sqlite_err_reason(e: &rusqlite::Error) -> String {
    use rusqlite::ErrorCode;
    match e.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => {
            format!("数据库正被占用（{e}）")
        }
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => {
            format!("数据库损坏或无法识别（{e}）")
        }
        _ => format!("读取数据库失败（{e}）"),
    }
}

fn sqlite_check_conn_raw(conn: &rusqlite::Connection) -> Result<(bool, bool), String> {
    let mut tables = HashSet::new();
    {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .map_err(|e| sqlite_err_reason(&e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| sqlite_err_reason(&e))?;
        for name in rows {
            tables.insert(name.map_err(|e| sqlite_err_reason(&e))?);
        }
    }
    let any_table = !tables.is_empty();
    if !tables.contains("messages") || !tables.contains("groups") || !tables.contains("config") {
        return Ok((false, any_table));
    }
    let cols = |table: &str| -> Result<HashSet<String>, String> {
        let mut stmt = conn
            .prepare(&format!("PRAGMA table_info({table})"))
            .map_err(|e| sqlite_err_reason(&e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(1))
            .map_err(|e| sqlite_err_reason(&e))?;
        let mut out = HashSet::new();
        for c in rows {
            out.insert(c.map_err(|e| sqlite_err_reason(&e))?);
        }
        Ok(out)
    };
    let msg_cols = cols("messages")?;
    if ![
        "mid",
        "gid",
        "sender_id",
        "sender_name",
        "text",
        "created_at",
    ]
    .iter()
    .all(|c| msg_cols.contains(*c))
    {
        return Ok((false, any_table));
    }
    let grp_cols = cols("groups")?;
    if !["gid", "name"].iter().all(|c| grp_cols.contains(*c)) {
        return Ok((false, any_table));
    }
    let cfg_cols = cols("config")?;
    Ok((
        cfg_cols.contains("key") && cfg_cols.contains("value"),
        any_table,
    ))
}

fn sqlite_check_conn(conn: &rusqlite::Connection) -> Result<(bool, bool), String> {
    sqlite_check_conn_raw(conn)
}

fn sqlite_uri_path(p: &Path) -> String {
    p.to_string_lossy()
        .replace('\\', "/")
        .chars()
        .map(|c| match c {
            '%' => "%25".to_string(),
            '?' => "%3F".to_string(),
            '#' => "%23".to_string(),
            ' ' => "%20".to_string(),
            _ => c.to_string(),
        })
        .collect()
}

fn sibling_path(path: &Path, suffix: &str) -> std::path::PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(suffix);
    std::path::PathBuf::from(s)
}

fn sqlite_open_ro_plain(path: &Path) -> Result<(bool, bool), String> {
    use rusqlite::OpenFlags;
    let ro = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn =
        rusqlite::Connection::open_with_flags(path, ro).map_err(|e| sqlite_err_reason(&e))?;
    let _ = conn.busy_timeout(std::time::Duration::from_millis(1200));
    sqlite_check_conn(&conn)
}

/// WAL 头：用 immutable 只读打开（不生成 -shm/-wal，不改动账号目录里的任何文件）。
fn sqlite_open_ro_immutable(path: &Path) -> Result<(bool, bool), String> {
    use rusqlite::OpenFlags;
    let ro = OpenFlags::SQLITE_OPEN_READ_ONLY
        | OpenFlags::SQLITE_OPEN_NO_MUTEX
        | OpenFlags::SQLITE_OPEN_URI;
    let uri = format!("file:{}?mode=ro&immutable=1", sqlite_uri_path(path));
    let conn = rusqlite::Connection::open_with_flags(uri, ro).map_err(|e| sqlite_err_reason(&e))?;
    sqlite_check_conn(&conn)
}

/// 复制 db（+ -wal）到临时目录再检查：既能看到 WAL 里的表结构，又不会在账号目录里留下副作用。
fn sqlite_check_via_copy(path: &Path) -> Result<(bool, bool), String> {
    let dir = tempfile::tempdir().map_err(|e| format!("无法创建临时目录：{e}"))?;
    let dst = dir.path().join("messages.db");
    fs::copy(path, &dst).map_err(|e| format!("无法读取数据库：{e}"))?;
    let wal = sibling_path(path, "-wal");
    if wal.is_file() {
        fs::copy(&wal, dir.path().join("messages.db-wal"))
            .map_err(|e| format!("无法读取数据库 WAL 文件：{e}"))?;
    }
    sqlite_open_ro_plain(&dst)
}

/// 只读检查 SQLite 是否为微博群聊的 messages 库：messages/groups/config 表及关键列。
/// 绝不创建文件、不修改原库、不改写账号目录里的 -shm/-wal：
/// - 回滚日志模式且没有 -wal：直接只读打开（无副作用；写锁占用会报 SQLITE_BUSY → 明确状态）；
/// - WAL 模式头：immutable 只读打开（无副作用）；若表结构只在 WAL 里 / 检查不到，则复制到临时目录再查；
/// - 伴随 -wal 文件（SQLite 会自动进 WAL 模式并改写 -shm）：复制到临时目录再查，绝不直接打开源库。
fn sqlite_is_app_db(path: &Path, wal_header: bool) -> Result<(bool, bool), String> {
    let wal_file = sibling_path(path, "-wal").is_file();
    if wal_header {
        match sqlite_open_ro_immutable(path) {
            Ok((true, any)) => return Ok((true, any)),
            Ok((false, any)) if !wal_file => return Ok((false, any)),
            Ok(_) => return sqlite_check_via_copy(path),
            Err(e) => {
                if !wal_file {
                    return Err(e);
                }
                return sqlite_check_via_copy(path);
            }
        }
    }
    if wal_file {
        return sqlite_check_via_copy(path);
    }
    sqlite_open_ro_plain(path)
}

/// 只检查 `messages.db`（不跟随链接；类型不符按 NotSqlite 处理）。
fn inspect_account_db(path: &Path) -> DbState {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return DbState::Missing,
        Err(_) => return DbState::Unreadable("无法读取 messages.db 元数据".into()),
    };
    if !meta.is_file() {
        return DbState::NotSqlite;
    }
    let mut hdr = [0u8; 100];
    match fs::File::open(path).map(|mut f| f.read_exact(&mut hdr)) {
        Ok(Ok(())) => {}
        Ok(Err(e)) if e.kind() == ErrorKind::UnexpectedEof => return DbState::NotSqlite,
        Ok(Err(e)) => return DbState::Unreadable(format!("无法读取 messages.db：{e}")),
        Err(e) => return DbState::Unreadable(format!("无法打开 messages.db：{e}")),
    }
    if &hdr[..16] != b"SQLite format 3\0" {
        return DbState::NotSqlite;
    }
    let wal_header = hdr[18] == 2 || hdr[19] == 2;
    match sqlite_is_app_db(path, wal_header) {
        Ok((true, _)) => DbState::App,
        Ok((false, false)) => DbState::EmptySqlite,
        Ok((false, true)) => DbState::OtherSqlite,
        Err(reason) => DbState::Unreadable(reason),
    }
}

/// config.json 是否具备本程序专属字段及一致性（普通用户配置不算）。
fn account_config_app_ci(dir: &Path) -> bool {
    let Ok(rd) = fs::read_dir(dir) else {
        return false;
    };
    let Some(cfg) = rd.flatten().map(|e| e.path()).find(|p| {
        p.file_name()
            .and_then(|n| n.to_str())
            .map(|n| ci_eq(n, "config.json"))
            .unwrap_or(false)
    }) else {
        return false;
    };
    let Ok(meta) = fs::symlink_metadata(&cfg) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let Some(v) = small_json_text(cfg.to_string_lossy().as_ref(), 512 * 1024) else {
        return false;
    };
    let Some(obj) = v.as_object() else {
        return false;
    };
    let mut hits = 0u32;
    // 至少要有本程序的「路径型」配置字段，避免只靠布尔/数组字段就把普通配置认成应用配置。
    let mut path_hits = 0u32;
    if let Some(a) = obj.get("watched_gids").and_then(|v| v.as_array()) {
        if a.iter().all(|x| x.as_i64().is_some()) {
            hits += 2;
        }
    }
    for (k, suf) in [("db_path", ".db"), ("read_state_db", ".db")] {
        if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
            if s.to_ascii_lowercase().ends_with(suf) {
                hits += 1;
                path_hits += 1;
            }
        }
    }
    for (k, suf) in [
        ("media_root", "media"),
        ("cache_root", "cache"),
        ("profiles_dir", "profiles"),
    ] {
        if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
            let norm = s
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_ascii_lowercase();
            if norm.ends_with(suf) {
                hits += 1;
                path_hits += 1;
            }
        }
    }
    if obj.get("send_enabled").is_some_and(|v| v.is_boolean()) {
        hits += 1;
    }
    for k in [
        "cookie_env_path",
        "catchup_mode",
        "live_enabled",
        "download_media",
        "tls_verify",
        "sanity_poll_seconds",
        "open_browser",
        "db_path_migrate_from",
    ] {
        if obj.contains_key(k) {
            hits += 1;
        }
    }
    hits >= 3 && path_hits >= 1
}

fn scan_account(dir: &Path) -> Result<AccountScan, String> {
    let mut known = Vec::new();
    let mut unknown = Vec::new();
    let rd = fs::read_dir(dir).map_err(|e| format!("无法读取目录：{e}"))?;
    for entry in rd {
        let entry = entry.map_err(|e| format!("枚举目录失败：{e}"))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            unknown.push("<非 UTF-8 名称>".into());
            continue;
        };
        let p = entry.path();
        match ensure_plain(&p) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{name} 路径不安全：{e}")),
        }
        let m = fs::symlink_metadata(&p).map_err(|e| format!("无法读取 {name}：{e}"))?;
        let known_name = KNOWN_ACCOUNT_TOP.iter().any(|k| ci_eq(k, name));
        let known_is_dir = KNOWN_ACCOUNT_DIRS.iter().any(|k| ci_eq(k, name));
        let kind_ok = if known_is_dir {
            m.is_dir()
        } else {
            m.is_file()
        };
        if known_name && kind_ok {
            known.push(name.to_string());
        } else {
            unknown.push(name.to_string());
        }
    }
    known.sort();
    unknown.sort();
    let db_name = known.iter().find(|n| ci_eq(n, "messages.db")).cloned();
    let db = match &db_name {
        Some(n) => inspect_account_db(&dir.join(n)),
        None => DbState::Missing,
    };
    let config_app = known.iter().any(|n| ci_eq(n, "config.json")) && account_config_app_ci(dir);
    Ok(AccountScan {
        known,
        unknown,
        db,
        config_app,
    })
}

/// `account-<数字>` 目录的归属判断。
/// 通用文件名（messages.db / config.json / media / profiles / cache / favorites / stickers…）单独不算证据：
/// 可靠证据 = 有效的账号归属标记 / 账号清单登记 / 本程序 SQLite 结构 / 本程序专属配置字段 + 其他已知应用条目。
fn classify_account_dir(path: &Path, name: &str, reg: &RegistrySets) -> Result<Ownership, String> {
    let marker = read_owner_marker(path);
    match &marker {
        MarkerState::Invalid(reason) => return Err(format!("{name} 归属标记损坏：{reason}")),
        MarkerState::Valid(m) if m.kind != KIND_ACCOUNT => {
            return Err(format!("{name} 归属标记类型不符：{}", m.kind));
        }
        _ => {}
    }
    let registered = reg.has_account_dir(name);
    if let MarkerState::Valid(m) = &marker {
        if !m.uid.is_empty() && !ci_eq(&format!("account-{}", m.uid), name) {
            return Err(format!("{name} 归属标记与目录不一致（标记 uid={}）", m.uid));
        }
    }
    let trusted = matches!(marker, MarkerState::Valid(_)) || registered;
    let scan = scan_account(path).map_err(|e| format!("检查 {name} 失败：{e}"))?;
    // 通用配置字段（db_path/media_root/cache_root…）只能作为诊断提示，绝不能单独授予迁移/删除权限：
    // 可靠的归属证据只有 有效账号标记 / 账号清单登记 / 本程序 SQLite 结构。
    let intrinsic = scan.db == DbState::App;
    if !trusted && !intrinsic {
        return Ok(Ownership::Unknown);
    }
    if let DbState::Unreadable(reason) = &scan.db {
        return Ok(Ownership::Unverified(format!(
            "{name} 的 messages.db 无法可靠检查：{reason}"
        )));
    }
    // 数据库身份冲突优先于目录归属/账号登记：messages.db 是其他应用的 SQLite 数据库 -> 明确冲突中止。
    if trusted && scan.db == DbState::OtherSqlite {
        let dbn = scan
            .known
            .iter()
            .find(|n| ci_eq(n, "messages.db"))
            .cloned()
            .unwrap_or_else(|| "messages.db".into());
        return Err(format!(
            "{name} 的 {dbn} 是其他应用（或无法识别）的 SQLite 数据库，缺少本程序表结构，存在数据归属冲突"
        ));
    }
    // 文本/非 SQLite 伪装的 messages.db（非空）在已确认账号里 -> 冲突（不得当应用数据迁移/删除）
    if trusted && scan.db == DbState::NotSqlite {
        if let Some(dbn) = scan.known.iter().find(|n| ci_eq(n, "messages.db")) {
            let len = fs::symlink_metadata(path.join(dbn))
                .map(|m| m.len())
                .unwrap_or(0);
            if len > 0 {
                return Err(format!(
                    "{name} 的 {dbn} 不是本程序的 SQLite 数据库（普通文件伪装），存在数据归属冲突"
                ));
            }
        }
    }
    // 已知子目录内出现无法确认归属的内容（任意深度）-> 冲突中止（不递归迁移/删除）
    if trusted || intrinsic {
        if let Some(extra) = account_nested_conflict(path, &scan.known)
            .map_err(|e| format!("检查 {name} 子目录失败：{e}"))?
        {
            return Err(format!(
                "{name} 内包含无法确认归属的内容（{extra}），存在数据归属冲突"
            ));
        }
    }
    if scan.unknown.is_empty() {
        Ok(Ownership::ConfirmedOwned)
    } else {
        Ok(Ownership::ConfirmedMixed(scan.unknown))
    }
}

#[path = "content.rs"]
pub mod content;

/// 账号目录内的已知子目录整体校验（返回第一个冲突路径）。
fn account_nested_conflict(path: &Path, known: &[String]) -> Result<Option<String>, String> {
    for name in known {
        let is_dir = KNOWN_ACCOUNT_DIRS.iter().any(|k| ci_eq(k, name))
            && fs::symlink_metadata(path.join(name))
                .map(|m| m.is_dir() && !m.is_symlink())
                .unwrap_or(false);
        if !is_dir {
            continue;
        }
        if let Some(bad) = content::unowned(path, name)? {
            return Ok(Some(bad));
        }
    }
    Ok(None)
}

const KNOWN_EBWEBVIEW_TOP: &[&str] = &[
    "Default",
    "Local State",
    "Cache",
    "Code Cache",
    "Service Worker",
    "GrShaderCache",
    "ShaderCache",
    "GraphiteDawnCache",
    "GPUCache",
    "Crashpad",
    "BrowserMetrics",
    "CertificateRevocation",
    "component_crx_cache",
    "extensions_crx_cache",
    "Snapshots",
    "SpeechModelDownload",
    "WidevineCdm",
    "EBWebView",
    "Last Browser",
    "Last Version",
    "lockfile",
    "DevToolsActivePort",
    "First Run",
    "hyphen-data",
    "MEIPreload",
    "OptimizationHints",
    "PKIMetadata",
    "SafetyTips",
    "WasmTtsEngine",
    "ZxcvbnData",
    "AmountExtractionHeuristicRegexes",
    "BrowserMetrics-spare.pma",
    "origin_trials",
    "Subresource Filter",
    "TrustTokenKeyCommitments",
    "OnDeviceHeadSuggestModel",
    "ProbabilisticRevealTokenRegistry",
    "ScreenAI",
    "SegmentationPlatform",
    "TpcdMetadata",
    "Registration Tokens",
    "MaskedDomainList",
];

const KNOWN_EBWEBVIEW_DEFAULT: &[&str] = &[
    "Cookies",
    "Cookies-journal",
    "Network",
    "Preferences",
    "Secure Preferences",
    "Cache",
    "Code Cache",
    "GPUCache",
    "Service Worker",
    "Local Storage",
    "Session Storage",
    "IndexedDB",
    "History",
    "History-journal",
    "Login Data",
    "Login Data-journal",
    "Web Data",
    "Web Data-journal",
    "Favicons",
    "Favicons-journal",
    "Extensions",
    "Local Extension Settings",
    "Managed Extension Settings",
    "Sync Data",
    "Sync Extension Settings",
    "blob_storage",
    "databases",
    "File System",
    "Sessions",
    "Shared Dictionary",
    "DIPS",
    "Safe Browsing",
    "Safe Browsing Network",
    "TransportSecurity",
    "Trust Tokens",
    "Trust Tokens-journal",
    "Visited Links",
    "WebStorage",
    "shared_proto_db",
    "TOP Sites",
    "QuotaManager",
    "QuotaManager-journal",
    "optimization_guide_model_store",
    "segmentation_platform",
    "heavy_ad_intervention_opt_out.db",
    "Reporting and NEL",
    "Affiliation Database",
    "AutofillStrikeDatabase",
    "BrowsingTopicsSiteData",
    "BrowsingTopicsState",
    "ClientCertificates",
    "Feature Engagement Tracker",
    "GCM Store",
    "Module Info Cache",
    "OriginTrials",
    "Persistent Origin Tables",
    "SCT Auditing Pending Reports",
    "Site Characteristics Database",
    "Web Applications",
    "SharedStorage",
    "interest_groups",
    "commerce_subscription_db",
    "discount_infos_db",
    "parcel_tracking_db",
    "WebRTC Logs",
    "Private Network Access",
    "Bookmarks",
    "Current Session",
    "Current Tabs",
    "Last Session",
    "Last Tabs",
    "Extension State",
    "Extension Rules",
    "Extension Scripts",
    "Extension Activity DB",
    "Extension Sync Data",
    "Platform Notifications",
    "Site Engagement",
    "Sessions",
    "Snippet",
    "Suggested Shortcuts",
    "Network Action Predictor",
    "shared_proto_db",
    "Shared Storage",
    "Affiliation Database-journal",
    "Shared Dictionary-journal",
    "BrowsingTopicsSiteData-journal",
];

const KNOWN_EBWEBVIEW_NETWORK: &[&str] = &[
    "Cookies",
    "Cookies-journal",
    "Network Persistent State",
    "Network Action Predictor",
    "TransportSecurity",
    "Trust Tokens",
    "Trust Tokens-journal",
    "Reporting and NEL",
    "SCT Auditing Pending Reports",
    "Device Bound Sessions",
    "Device Bound Sessions-journal",
    "Shared Dictionary",
    "Shortcuts",
    "Shortcuts-journal",
    "Network Data",
    "Reporting and NEL-journal",
    "Private State Tokens",
    "Private State Tokens-journal",
];

/// WebView2 登录目录的深层校验：EBWebView / Default / Network 内只允许真实 Chromium 结构条目；
/// 其余运行时缓存目录（Cache/Code Cache/GPUCache/Service Worker 等）允许任意内容。
fn webview_deep_conflict(dir: &Path) -> Result<Option<String>, String> {
    check_webview_tree(dir, true)
}

fn check_webview_tree(dir: &Path, strict_names: bool) -> Result<Option<String>, String> {
    let check_dir = |sub: &Path,
                     prefix: &str,
                     list: &[&str],
                     recurse: &dyn Fn(&Path) -> Result<Option<String>, String>|
     -> Result<Option<String>, String> {
        let rd = match fs::read_dir(sub) {
            Ok(rd) => rd,
            Err(e) => return Err(format!("无法枚举 {prefix}：{e}")),
        };
        for entry in rd {
            let entry = entry.map_err(|e| format!("无法枚举 {prefix}：{e}"))?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                return Ok(Some(format!("{prefix}/<非 UTF-8 名称>")));
            };
            let p = entry.path();
            let m =
                fs::symlink_metadata(&p).map_err(|e| format!("无法检查 {prefix}/{name}：{e}"))?;
            if ensure_plain(&p).is_err() {
                return Ok(Some(format!("{prefix}/{name}")));
            }
            if strict_names && !list.iter().any(|k| ci_eq(k, name)) {
                return Ok(Some(format!("{prefix}/{name}")));
            }
            if m.is_dir() {
                if let Some(bad) = recurse(&p)? {
                    return Ok(Some(bad));
                }
            }
        }
        Ok(None)
    };
    let eb = dir.join("EBWebView");
    if fs::symlink_metadata(&eb)
        .map(|m| m.is_dir() && !m.is_symlink())
        .unwrap_or(false)
    {
        // EBWebView 顶层条目
        if let Some(bad) = check_dir(&eb, "EBWebView", KNOWN_EBWEBVIEW_TOP, &|_p| Ok(None))? {
            return Ok(Some(bad));
        }
        let def = eb.join("Default");
        if def.is_dir() {
            if let Some(bad) =
                check_dir(&def, "EBWebView/Default", KNOWN_EBWEBVIEW_DEFAULT, &|p| {
                    let n = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
                    if ci_eq(n, "Network") {
                        check_dir(
                            p,
                            &format!("EBWebView/Default/{n}"),
                            KNOWN_EBWEBVIEW_NETWORK,
                            &|_| Ok(None),
                        )
                    } else {
                        Ok(None)
                    }
                })?
            {
                return Ok(Some(bad));
            }
        }
    }
    Ok(None)
}

/// 未确认归属时的诊断提示（只用于给用户提示，绝不能作为迁移/删除依据）：
/// 目录里有疑似本程序专属配置字段（watched_gids/db_path/...）或其它线索，但缺少可靠归属证据。
pub fn account_ownership_hint(dir: &Path) -> bool {
    scan_account(dir).map(|s| s.config_app).unwrap_or(false)
}

/// 已确认属于本程序、可选择性迁移/清理的账号目录顶层条目（只含已知应用条目，未知条目永不包含）。
pub fn account_owned_entries(dir: &Path) -> Result<Vec<String>, String> {
    Ok(scan_account(dir)?.known)
}

fn generic_webview_dir(dir: &Path, expected_kind: &str) -> Result<Ownership, String> {
    let marker = read_owner_marker(dir);
    match &marker {
        MarkerState::Invalid(reason) => {
            return Err(format!("{expected_kind} 归属标记损坏：{reason}"))
        }
        MarkerState::Valid(m) => {
            if m.kind != expected_kind {
                return Err(format!(
                    "归属标记类型不符：期望 {expected_kind}，实际 {}",
                    m.kind
                ));
            }
        }
        MarkerState::Missing => {}
    }
    let evidence = webview_evidence(dir).map_err(|e| format!("无法检查目录结构：{e}"))?;
    match marker {
        MarkerState::Valid(_) => {
            if only_marker_file(dir).map_err(|e| format!("无法检查目录：{e}"))? {
                return Ok(Ownership::ConfirmedOwned);
            }
            if !evidence.clean {
                return Ok(Ownership::ConfirmedMixed(evidence.unknown.clone()));
            }
            if evidence.strong {
                if let Some(bad) =
                    webview_deep_conflict(dir).map_err(|e| format!("检查 WebView 结构失败：{e}"))?
                {
                    return Err(format!(
                        "目录的 WebView 数据中包含无法确认归属的内容（{bad}），存在数据归属冲突"
                    ));
                }
                Ok(Ownership::ConfirmedOwned)
            } else {
                Ok(Ownership::Unknown)
            }
        }
        MarkerState::Missing => {
            if evidence.strong && evidence.clean {
                if let Some(bad) =
                    webview_deep_conflict(dir).map_err(|e| format!("检查 WebView 结构失败：{e}"))?
                {
                    return Err(format!(
                        "目录的 WebView 数据中包含无法确认归属的内容（{bad}），存在数据归属冲突"
                    ));
                }
                Ok(Ownership::ConfirmedOwned)
            } else if evidence.strong {
                Ok(Ownership::ConfirmedMixed(evidence.unknown.clone()))
            } else {
                Ok(Ownership::Unknown)
            }
        }
        MarkerState::Invalid(_) => unreachable!(),
    }
}

/// 统一归属判断：返回 ConfirmedOwned 才允许迁移/删除；Unknown 必须保留；Err 表示不安全/冲突。
pub fn classify_entry(root: &Path, name: &str, reg: &RegistrySets) -> Result<Ownership, String> {
    classify_for(root, name, reg, false)
}

/// 仅用于打开已登记账号。迁移、接管和删除必须用 classify_entry。
pub fn check_saved_login(root: &Path, name: &str, reg: &RegistrySets) -> Result<Ownership, String> {
    if !valid_profile(name) || !reg.has_profile(name) {
        return Ok(Ownership::Unknown);
    }
    ensure_plain_ancestors(root).map_err(|e| e.to_string())?;
    classify_for(root, name, reg, true)
}

fn classify_for(
    root: &Path,
    name: &str,
    reg: &RegistrySets,
    opening: bool,
) -> Result<Ownership, String> {
    let path = root.join(name);
    match ensure_plain(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Ownership::Unknown),
        Err(e) => return Err(format!("{name} 路径不安全：{e}")),
    }
    let meta = fs::symlink_metadata(&path).map_err(|e| format!("读取 {name} 失败：{e}"))?;
    if valid_profile(name) {
        if !meta.is_dir() {
            if reg.profiles.iter().any(|p| ci_eq(p, name)) {
                return Err(format!(
                    "已登记登录目录 {name} 的路径被同名文件占用，无法安全处理"
                ));
            }
            return Ok(Ownership::Unknown);
        }
        let marker = read_owner_marker(&path);
        if let MarkerState::Invalid(reason) = &marker {
            return Err(format!("{name} 归属标记损坏：{reason}"));
        }
        if let MarkerState::Valid(m) = &marker {
            if m.kind != KIND_PROFILE {
                return Err(format!("{name} 归属标记类型不符：{}", m.kind));
            }
            // 标记里记录了登录目录名：与目录名不一致说明标记被复制/挪用过，拒绝操作。
            if !m.profile.is_empty() && !ci_eq(&m.profile, name) {
                return Err(format!(
                    "{name} 归属标记与目录名不一致（标记 profile={}）",
                    m.profile
                ));
            }
        }
        let registered = reg.has_profile(name);
        let evidence = webview_evidence(&path).map_err(|e| format!("检查 {name} 结构失败：{e}"))?;
        // 已登记/有标记的登录目录只要混有无法确认归属的条目 -> Mixed（由调用方安全中止，绝不静默跳过也绝不整体删除）。
        if !evidence.clean {
            let trusted = registered || matches!(marker, MarkerState::Valid(_));
            if trusted {
                return Ok(Ownership::ConfirmedMixed(evidence.unknown.clone()));
            }
            return Ok(Ownership::Unknown);
        }
        // 深层内容校验：WebView2 运行时结构里出现不属于 Chromium 的条目 -> 冲突中止。
        let owned_or_not = match marker {
            MarkerState::Valid(_) => {
                if registered
                    || evidence.strong
                    || only_marker_file(&path).map_err(|e| e.to_string())?
                {
                    true
                } else {
                    return Ok(Ownership::Unknown);
                }
            }
            MarkerState::Missing => {
                if registered {
                    if !evidence.strong && !evidence.legacy_single {
                        return Err(format!(
                            "已登记登录目录 {name} 的内容不是可识别的 WebView2 数据结构，无法确认归属，存在数据归属冲突"
                        ));
                    }
                    true
                } else if evidence.strong && evidence.clean {
                    true
                } else {
                    return Ok(Ownership::Unknown);
                }
            }
            MarkerState::Invalid(_) => unreachable!(),
        };
        if owned_or_not {
            // WebView2 可自行新增组件。仅打开已登记账号时允许未知名称，仍检查链接。
            if let Some(bad) = check_webview_tree(&path, !opening)
                .map_err(|e| format!("检查 {name} 的 WebView 结构失败：{e}"))?
            {
                return Err(format!(
                    "{name} 的 WebView 数据中包含无法确认归属的内容（{bad}），存在数据归属冲突"
                ));
            }
            return Ok(Ownership::ConfirmedOwned);
        }
        Ok(Ownership::Unknown)
    } else if ci_eq(name, "shell") {
        if !meta.is_dir() {
            return Ok(Ownership::Unknown);
        }
        generic_webview_dir(&path, KIND_SHELL)
    } else if ci_eq(name, "preview") {
        if !meta.is_dir() {
            return Ok(Ownership::Unknown);
        }
        generic_webview_dir(&path, KIND_PREVIEW)
    } else if valid_account_dir(name) {
        if !meta.is_dir() {
            if reg.account_dirs.iter().any(|d| ci_eq(d, name)) {
                return Err(format!(
                    "已登记账号 {name} 的数据目录路径被同名文件占用，无法安全处理"
                ));
            }
            return Ok(Ownership::Unknown);
        }
        classify_account_dir(&path, name, reg)
    } else if name == "offline" {
        // offline 只通过嵌套 offline/shell、offline/preview 归属判断；目录本身不整体迁移/删除。
        let offline = path;
        if !meta.is_dir() {
            return Ok(Ownership::Unknown);
        }
        let _ = offline;
        Ok(Ownership::Unknown)
    } else {
        Ok(Ownership::Unknown)
    }
}

/// 识别 `offline/shell`、`offline/preview` 这样的嵌套应用目录（只在 offline 为安全目录时）。
pub fn classify_offline_child(root: &Path, child: &str) -> Result<Ownership, String> {
    if !matches!(child, "shell" | "preview") {
        return Ok(Ownership::Unknown);
    }
    let offline = root.join("offline");
    match ensure_plain(&offline) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Ownership::Unknown),
        Err(e) => return Err(format!("offline 路径不安全：{e}")),
    }
    let m = fs::symlink_metadata(&offline).map_err(|e| format!("读取 offline 失败：{e}"))?;
    if !m.is_dir() {
        return Ok(Ownership::Unknown);
    }
    let path = offline.join(child);
    match ensure_plain(&path) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Ownership::Unknown),
        Err(e) => return Err(format!("offline/{child} 路径不安全：{e}")),
    }
    let cm = fs::symlink_metadata(&path).map_err(|e| format!("读取 offline/{child} 失败：{e}"))?;
    if !cm.is_dir() {
        return Ok(Ownership::Unknown);
    }
    let kind = if child == "shell" {
        KIND_SHELL
    } else {
        KIND_PREVIEW
    };
    // 嵌套目录标记仍放在它自己的目录里；旧标记类型可能是 shell 或 preview，按 target 校验
    generic_webview_dir(&path, kind)
}

/// 读取嵌套目录的归属标记（用于清理时校验）。仅检查目录，不跟随链接。
pub fn nested_marker_state(root: &Path, child: &str) -> Result<MarkerState, String> {
    if !matches!(child, "shell" | "preview") {
        return Ok(MarkerState::Invalid("非法 nested 名称".into()));
    }
    let path = root.join("offline").join(child);
    match ensure_plain(&path) {
        Ok(()) => Ok(read_owner_marker(&path)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(MarkerState::Missing),
        Err(e) => Err(format!("offline/{child} 路径不安全：{e}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(p: &Path, text: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, text).unwrap();
    }

    #[test]
    fn profiles_and_accounts_are_strict_single_components() {
        for ok in [
            "login-webview",
            "login-webview-2",
            "login-webview-3",
            "login-webview-old",
        ] {
            assert!(valid_profile(ok), "{ok}");
        }
        for bad in [
            "",
            "login-webview-",
            "login-webview-2/../x",
            "../login-webview-9",
            "login-webview-2\\x",
            "login-webview-a.b",
            "login-webview:a",
        ] {
            assert!(!valid_profile(bad), "{bad}");
        }
        assert!(strict_numbered_profile("login-webview-2"));
        assert!(!strict_numbered_profile("login-webview-personal"));
        assert!(valid_account_dir("account-123"));
    }

    #[test]
    fn saved_login_accepts_runtime_updates_but_cleanup_stays_strict() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let name = "login-webview";
        let dir = root.join(name);
        let mut reg = RegistrySets::default();
        reg.profiles.insert(name.into());
        touch(&dir.join("EBWebView/Default/Cookies"), "c");
        for component in ["AutoLaunchProtocolsComponent", "FutureRuntimeComponent"] {
            fs::create_dir_all(dir.join("EBWebView").join(component)).unwrap();
            assert_eq!(
                check_saved_login(root, name, &reg).unwrap(),
                Ownership::ConfirmedOwned
            );
            assert!(classify_entry(root, name, &reg).is_err());
        }
        assert_eq!(
            check_saved_login(root, name, &RegistrySets::default()).unwrap(),
            Ownership::Unknown
        );
        touch(&dir.join("notes.txt"), "user");
        assert!(matches!(
            check_saved_login(root, name, &reg),
            Ok(Ownership::ConfirmedMixed(_))
        ));
    }

    #[test]
    fn unregistered_user_dirs_are_unknown_but_registered_and_webview_dirs_confirmed() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        touch(&root.join("login-webview-personal/photos.txt"), "photos");
        touch(&root.join("login-webview-backup/private.txt"), "private");
        touch(&root.join("login-webview-2/notes.txt"), "notes");
        touch(&root.join("login-webview/Cookies"), "fake-only");
        touch(
            &root.join("login-webview-mixed/EBWebView/Default/Cookies"),
            "c",
        );
        touch(&root.join("login-webview-mixed/photos.txt"), "user");
        touch(&root.join("login-webview-3/EBWebView/Local State"), "ls");
        touch(&root.join("login-webview-4/EBWebView/Default/Cookies"), "c");
        let reg = RegistrySets {
            profiles: ["login-webview-2".into(), "login-webview-personal".into()]
                .into_iter()
                .collect(),
            account_dirs: HashSet::new(),
        };
        // 未登记个人目录即使名字前缀相同也是 Unknown
        assert_eq!(
            classify_entry(root, "login-webview-backup", &RegistrySets::default()).unwrap(),
            Ownership::Unknown
        );
        // 未登记普通 numeric 目录仅用户文件也是 Unknown
        assert_eq!(
            classify_entry(root, "login-webview-2", &RegistrySets::default()).unwrap(),
            Ownership::Unknown
        );
        // 未登记真实 WebView2 目录可确认
        assert_eq!(
            classify_entry(root, "login-webview-3", &RegistrySets::default()).unwrap(),
            Ownership::ConfirmedOwned
        );
        // 已登记的历史非数字目录含用户 photos.txt -> 混合（不静默跳过）
        assert_eq!(
            classify_entry(root, "login-webview-personal", &reg).unwrap(),
            Ownership::ConfirmedMixed(vec!["photos.txt".into()])
        );
        // 已登记的 login-webview-2 含用户 notes.txt -> 混合（不能静默跳过，也不能整目录迁移/删除）
        assert_eq!(
            classify_entry(root, "login-webview-2", &reg).unwrap(),
            Ownership::ConfirmedMixed(vec!["notes.txt".into()])
        );
        // login-webview 只有 fake Cookies 无 Local State/EBWebView，未登记则保留
        assert_eq!(
            classify_entry(root, "login-webview", &RegistrySets::default()).unwrap(),
            Ownership::Unknown
        );
        // 已登记但混有明显用户文件，仍须保留（宁可保留）
        let mixed_reg = RegistrySets {
            profiles: ["login-webview-mixed".into()].into_iter().collect(),
            account_dirs: HashSet::new(),
        };
        assert_eq!(
            classify_entry(root, "login-webview-mixed", &mixed_reg).unwrap(),
            Ownership::ConfirmedMixed(vec!["photos.txt".into()])
        );
    }

    #[test]
    fn markers_are_validated_and_never_trusted_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let p = root.join("login-webview-5");
        fs::create_dir_all(&p).unwrap();
        let inst = ensure_owner_marker(&p, KIND_PROFILE, None).unwrap();
        assert_eq!(
            read_owner_marker(&p),
            MarkerState::Valid(OwnerMarker {
                kind: KIND_PROFILE.into(),
                instance: inst.clone(),
                backup_id: String::new(),
                source_root: String::new(),
                profile: String::new(),
                uid: String::new()
            })
        );
        // 只有 marker 的新建目录确认（等待登录）；加用户文件则无法确定
        assert_eq!(
            classify_entry(root, "login-webview-5", &RegistrySets::default()).unwrap(),
            Ownership::ConfirmedOwned
        );
        fs::write(p.join("photos.txt"), "user").unwrap();
        assert_eq!(
            classify_entry(root, "login-webview-5", &RegistrySets::default()).unwrap(),
            Ownership::ConfirmedMixed(vec!["photos.txt".into()])
        );
        // 标记损坏 -> 明确错误，不能删除
        fs::write(p.join(OWNER_MARKER), "{bad").unwrap();
        assert!(classify_entry(root, "login-webview-5", &RegistrySets::default()).is_err());
        // 标记类型不符
        let q = root.join("login-webview-6");
        ensure_owner_marker(&q, KIND_SHELL, None).unwrap();
        assert!(classify_entry(root, "login-webview-6", &RegistrySets::default()).is_err());
    }

    fn app_db(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let c = rusqlite::Connection::open(path).unwrap();
        c.execute_batch(
            "CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE groups(gid INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
             CREATE TABLE media_files(id INTEGER PRIMARY KEY, fid TEXT);
             CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT NOT NULL UNIQUE, gid INTEGER NOT NULL,
                 msg_type INTEGER NOT NULL DEFAULT 321, sender_id INTEGER NOT NULL DEFAULT 0, sender_name TEXT DEFAULT '',
                 text TEXT DEFAULT '', created_at INTEGER NOT NULL, saved_at INTEGER NOT NULL DEFAULT 0);
             INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at) VALUES('m1',100,7,'甲','hi',1700000000000);",
        )
        .unwrap();
    }

    fn other_db(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let c = rusqlite::Connection::open(path).unwrap();
        c.execute_batch(
            "CREATE TABLE notes(id INTEGER PRIMARY KEY, body TEXT);
             INSERT INTO notes(body) VALUES('user note');",
        )
        .unwrap();
    }

    fn own(root: &Path, name: &str) -> Ownership {
        classify_entry(root, name, &RegistrySets::default()).unwrap()
    }

    fn reg_accounts(ids: &[&str]) -> RegistrySets {
        RegistrySets {
            profiles: HashSet::new(),
            account_dirs: ids.iter().map(|u| format!("account-{u}")).collect(),
        }
    }

    #[test]
    fn generic_account_files_are_not_ownership_evidence() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        touch(&root.join("account-789/media/photos.jpg"), "user-photo");
        touch(
            &root.join("account-987/config.json"),
            r#"{"theme":"dark","name":"mine"}"#,
        );
        touch(&root.join("account-888/messages.db"), "not a sqlite file");
        other_db(&root.join("account-777/messages.db"));
        touch(&root.join("account-666/cache/a.bin"), "cache");
        touch(&root.join("account-555/profiles/p.json"), "{}");
        // 多个通用文件名堆在一起也仍然不算归属证据
        touch(&root.join("account-444/messages.db"), "plain");
        touch(
            &root.join("account-444/config.json"),
            r#"{"watched_gids":[1,2],"send_enabled":true}"#,
        );
        touch(&root.join("account-444/media/a.jpg"), "x");
        touch(&root.join("account-444/cache/b"), "x");
        touch(&root.join("account-444/favorites/f.json"), "{}");
        for name in [
            "account-789",
            "account-987",
            "account-888",
            "account-777",
            "account-666",
            "account-555",
            "account-444",
        ] {
            assert_eq!(own(root, name), Ownership::Unknown, "{name}");
        }
        // 未登记、合法账号归属标记的新建空目录才可确认
        let p = root.join("account-321");
        fs::create_dir_all(&p).unwrap();
        ensure_owner_marker(&p, KIND_ACCOUNT, None).unwrap();
        assert_eq!(own(root, "account-321"), Ownership::ConfirmedOwned);
        // 合法标记 + 用户文件 -> 混合（不得整体迁移/删除）
        touch(&p.join("notes.txt"), "mine");
        assert_eq!(
            own(root, "account-321"),
            Ownership::ConfirmedMixed(vec!["notes.txt".into()])
        );
        // 合法标记 + 应用的 messages.db：干净 = 整体可操作
        let q = root.join("account-322");
        ensure_owner_marker(&q, KIND_ACCOUNT, None).unwrap();
        app_db(&q.join("messages.db"));
        assert_eq!(own(root, "account-322"), Ownership::ConfirmedOwned);
        // 标记类型不符 / 损坏：明确错误
        let bad = root.join("account-654");
        fs::create_dir_all(&bad).unwrap();
        ensure_owner_marker(&bad, KIND_SHELL, None).unwrap();
        assert!(classify_entry(root, "account-654", &RegistrySets::default()).is_err());
        fs::write(bad.join(OWNER_MARKER), "{broken").unwrap();
        assert!(classify_entry(root, "account-654", &RegistrySets::default()).is_err());
    }

    #[test]
    fn real_legacy_app_database_confirms_unregistered_account() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        app_db(&root.join("account-456/messages.db"));
        touch(
            &root.join("account-456/config.json"),
            r#"{"watched_gids":[100],"send_enabled":true,"db_path":"C:\\x\\messages.db"}"#,
        );
        assert_eq!(own(root, "account-456"), Ownership::ConfirmedOwned);
        assert_eq!(
            account_owned_entries(&root.join("account-456")).unwrap(),
            vec!["config.json".to_string(), "messages.db".to_string()]
        );
        // 真实库 + 用户文件：确认含应用数据，但只能选择性处理
        touch(&root.join("account-456/notes.txt"), "user");
        assert_eq!(
            own(root, "account-456"),
            Ownership::ConfirmedMixed(vec!["notes.txt".into()])
        );
        // 真实库 + WAL/SHM 文件是干净应用数据
        app_db(&root.join("account-457/messages.db"));
        touch(&root.join("account-457/messages.db-wal"), "wal");
        touch(&root.join("account-457/messages.db-shm"), "shm");
        assert_eq!(own(root, "account-457"), Ownership::ConfirmedOwned);
        assert_eq!(
            account_owned_entries(&root.join("account-457")).unwrap(),
            vec![
                "messages.db".to_string(),
                "messages.db-shm".to_string(),
                "messages.db-wal".to_string()
            ]
        );
        // 通用配置字段（哪怕像本程序专属字段）只作提示，绝不能单独确认归属：
        // 旧版“配置+通用目录”组合的未登记目录现在是 Unknown（原样保留，只打提示）。
        touch(&root.join("account-458/media/a.jpg"), "x");
        touch(
            &root.join("account-458/config.json"),
            r#"{"watched_gids":[1],"db_path":"C:\\x\\messages.db","media_root":"C:\\x\\media"}"#,
        );
        assert_eq!(own(root, "account-458"), Ownership::Unknown);
        assert!(account_ownership_hint(&root.join("account-458")));
        // 照片管理类通用配置 + media：必须保持 Unknown（实测误迁场景）
        touch(&root.join("account-457media/media/photos.jpg"), "photo");
        touch(
            &root.join("account-457media/config.json"),
            r#"{"db_path":"photos.db","media_root":"media","cache_root":"cache"}"#,
        );
        assert_eq!(own(root, "account-457media"), Ownership::Unknown);
        // 仅本程序 config（无其他条目）不足以确认
        let c = root.join("account-459");
        fs::create_dir_all(&c).unwrap();
        touch(
            &c.join("config.json"),
            r#"{"watched_gids":[1],"db_path":"C:\\x\\messages.db","media_root":"C:\\x\\media"}"#,
        );
        assert_eq!(own(root, "account-459"), Ownership::Unknown);
        // 标记里 profile 与目录名不一致（复制/挪用标记）-> 明确错误
        let p7 = root.join("login-webview-7");
        fs::create_dir_all(&p7).unwrap();
        touch(&p7.join("EBWebView/Default/Cookies"), "c");
        ensure_owner_marker(
            &p7,
            KIND_PROFILE,
            Some(serde_json::json!({"profile": "login-webview-2"})),
        )
        .unwrap();
        assert!(classify_entry(root, "login-webview-7", &RegistrySets::default()).is_err());
    }

    #[test]
    fn registered_accounts_and_unreadable_database_states() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        // 已登记 + 真实本程序数据库：整体可操作
        app_db(&root.join("account-123/messages.db"));
        let reg = reg_accounts(&["123"]);
        assert_eq!(
            classify_entry(root, "account-123", &reg).unwrap(),
            Ownership::ConfirmedOwned
        );
        // 已登记但 messages.db 是普通文本伪装（非空、非 SQLite）：归属冲突，明确报错（绝不迁移/删除）
        touch(&root.join("account-777/messages.db"), "not a database");
        let reg777 = reg_accounts(&["777"]);
        let e = classify_entry(root, "account-777", &reg777).unwrap_err();
        assert!(e.contains("messages.db"), "{e}");
        // 已登记 + 用户额外文件 -> 混合（绝不能静默跳过，也不能整体迁移）
        touch(&root.join("account-123/notes.txt"), "user");
        assert_eq!(
            classify_entry(root, "account-123", &reg).unwrap(),
            Ownership::ConfirmedMixed(vec!["notes.txt".into()])
        );
        assert_eq!(
            account_owned_entries(&root.join("account-123")).unwrap(),
            vec!["messages.db".to_string()]
        );
        // 已登记但目录被同名文件占用 -> 冲突错误
        touch(&root.join("account-124"), "ordinary file");
        assert!(classify_entry(root, "account-124", &reg_accounts(&["124"])).is_err());
        // 已登记 + 真实库 + 独占锁 -> Unverified（不能当作可迁移）
        let db = root.join("account-200/messages.db");
        app_db(&db);
        let hold = rusqlite::Connection::open(&db).unwrap();
        hold.busy_timeout(std::time::Duration::from_millis(50))
            .unwrap();
        hold.execute_batch("BEGIN EXCLUSIVE; UPDATE messages SET text = text;")
            .unwrap();
        let r200 = reg_accounts(&["200"]);
        match classify_entry(root, "account-200", &r200).unwrap() {
            Ownership::Unverified(reason) => assert!(reason.contains("messages.db"), "{reason}"),
            other => panic!("expected Unverified, got {other:?}"),
        }
        drop(hold);
        assert_eq!(
            classify_entry(root, "account-200", &r200).unwrap(),
            Ownership::ConfirmedOwned
        );
        // 已登记 + 损坏的 SQLite 文件 -> Unverified
        let corrupt = root.join("account-201/messages.db");
        fs::create_dir_all(corrupt.parent().unwrap()).unwrap();
        let mut bytes = b"SQLite format 3\0".to_vec();
        bytes.extend_from_slice(&vec![0xFFu8; 4096]);
        fs::write(&corrupt, bytes).unwrap();
        match classify_entry(root, "account-201", &reg_accounts(&["201"])).unwrap() {
            Ownership::Unverified(reason) => assert!(reason.contains("messages.db"), "{reason}"),
            other => panic!("expected Unverified, got {other:?}"),
        }
        // 未登记 + 损坏 sqlite / 其他库 / 文本：都不是本程序数据
        assert_eq!(own(root, "account-201"), Ownership::Unknown);
    }

    #[test]
    fn generic_and_account_dirs_need_evidence() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        touch(&root.join("shell/notes.txt"), "user");
        touch(&root.join("preview/photos.jpg"), "user");
        touch(&root.join("offline/preview/user.txt"), "user");
        touch(&root.join("account-123/notes.txt"), "user");
        touch(&root.join("account-789/messages.db"), "db");
        touch(&root.join("account-789/photos.txt"), "mixed");
        assert_eq!(own(root, "shell"), Ownership::Unknown);
        assert_eq!(own(root, "preview"), Ownership::Unknown);
        assert_eq!(
            classify_offline_child(root, "preview").unwrap(),
            Ownership::Unknown
        );
        assert_eq!(own(root, "account-123"), Ownership::Unknown);
        assert_eq!(own(root, "account-789"), Ownership::Unknown);
        // 只有明确 app 结构的账号目录确认（真实 SQLite 结构，不是 fake 文本）
        app_db(&root.join("account-456/messages.db"));
        assert_eq!(own(root, "account-456"), Ownership::ConfirmedOwned);
        // 标记确认的新建 shell
        let shell = root.join("shell2");
        fs::create_dir_all(&shell).unwrap();
        ensure_owner_marker(&shell, KIND_SHELL, None).unwrap();
        assert_eq!(own(root, "shell2"), Ownership::Unknown);
        // 有 WebView2 数据的旧 shell 可确认；混入用户文件后必须保留
        fs::remove_file(root.join("shell/notes.txt")).unwrap();
        touch(&root.join("shell/EBWebView/Default/Cookies"), "c");
        assert_eq!(own(root, "shell"), Ownership::ConfirmedOwned);
        touch(&root.join("shell/EBWebView/Default/Cookies2"), "c");
        fs::write(root.join("shell/notes.txt"), "user").unwrap();
        assert_eq!(
            own(root, "shell"),
            Ownership::ConfirmedMixed(vec!["notes.txt".into()])
        );
        // 非已知名称目录带 marker 也不自动认领（只能走 shell/preview 等受管名称）
        let s3 = root.join("preview2");
        fs::create_dir_all(&s3).unwrap();
        ensure_owner_marker(&s3, KIND_PREVIEW, None).unwrap();
        fs::write(s3.join("keep.txt"), "user").unwrap();
        assert_eq!(own(root, "preview2"), Ownership::Unknown);
    }

    #[test]
    fn wal_mode_database_is_recognized_without_side_effects() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let sql = "PRAGMA journal_mode=WAL;
            CREATE TABLE config(key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE groups(gid INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT '');
            CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, mid TEXT NOT NULL UNIQUE, gid INTEGER NOT NULL,
                sender_id INTEGER NOT NULL DEFAULT 0, sender_name TEXT DEFAULT '', text TEXT DEFAULT '', created_at INTEGER NOT NULL);
            INSERT INTO messages(mid,gid,sender_id,sender_name,text,created_at) VALUES('m1',1,1,'a','hi',1);";
        let list = |d: &Path| -> Vec<String> {
            let mut v: Vec<String> = fs::read_dir(d)
                .map(|rd| {
                    rd.flatten()
                        .map(|e| e.file_name().to_string_lossy().to_string())
                        .collect()
                })
                .unwrap_or_default();
            v.sort();
            v
        };
        // 1) 连接仍打开（有 -wal/-shm）：拷贝进未登记账号目录，检查后目录不得变化
        let src = root.join("src.db");
        let c = rusqlite::Connection::open(&src).unwrap();
        c.execute_batch(sql).unwrap();
        let d1 = root.join("account-777");
        fs::create_dir_all(&d1).unwrap();
        for suf in ["", "-wal", "-shm"] {
            let mut from = src.as_os_str().to_os_string();
            from.push(suf);
            let from = std::path::PathBuf::from(from);
            if from.is_file() {
                fs::copy(&from, d1.join(format!("messages.db{suf}"))).unwrap();
            }
        }
        drop(c);
        let before1 = list(&d1);
        assert_eq!(own(root, "account-777"), Ownership::ConfirmedOwned);
        assert_eq!(list(&d1), before1, "只读检查不得在账号目录创建/改动文件");
        // 2) 干净关闭后的 WAL 库（只剩 messages.db）：immutable 只读能识别，同样无副作用
        let d2 = root.join("account-778");
        fs::create_dir_all(&d2).unwrap();
        fs::copy(&src, d2.join("messages.db")).unwrap();
        let before2 = list(&d2);
        assert_eq!(own(root, "account-778"), Ownership::ConfirmedOwned);
        assert_eq!(
            list(&d2),
            before2,
            "WAL 库检查不得生成 -shm/-wal 副作用文件"
        );
    }
}
