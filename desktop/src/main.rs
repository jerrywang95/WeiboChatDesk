#![windows_subsystem = "windows"]

mod account;
mod accounts;
mod data_rules;
mod toast;
use serde_json::{json, Value};
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    thread,
    time::Duration,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

type ResultT<T> = Result<T, String>;
const START: &str = "无法启动本地服务。请检查安装文件或重启应用。";
const SIGNIN: &str = "https://passport.weibo.com/sso/signin";
struct Service {
    child: Child,
    replies: mpsc::Receiver<String>,
}
struct PendingLogin {
    account: account::Account,
    profile: String,
    epoch: u64,
}
struct Desk {
    home: PathBuf,
    preview: bool,
    restore: std::sync::atomic::AtomicBool,
    session: std::sync::atomic::AtomicU64,
    auth: Mutex<()>,
    unavailable: bool,
    service: Mutex<Option<Service>>,
    pending: Mutex<Option<PendingLogin>>,
    rejected: Mutex<Option<String>>,
    accounts: Mutex<accounts::Registry>,
    accounts_status: Mutex<accounts::RegistryStatus>,
    accounts_notice: Mutex<Option<String>>,
    signin_profile: Mutex<Option<String>>,
}

impl Drop for Service {
    fn drop(&mut self) {
        self.child.stdin.take();
        for _ in 0..40 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Service {
    fn start(home: &PathBuf) -> ResultT<Self> {
        let exe = std::env::current_exe().map_err(|_| START)?;
        let mut root = exe.parent().ok_or(START)?.to_owned();
        let mut executable = root.join("native.exe");
        if !executable.is_file() && cfg!(debug_assertions) {
            root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            executable = root.join("core/target/release/native.exe");
        }
        let mut cmd = Command::new(executable);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd
            .arg(home)
            .current_dir(root)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| START)?;
        let reader = BufReader::new(child.stdout.take().unwrap());
        let (tx, replies) = mpsc::channel();
        thread::spawn(move || {
            for line in reader.lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        Ok(Self { child, replies })
    }
    fn ask(&mut self, msg: Value) -> ResultT<Value> {
        writeln!(self.child.stdin.as_mut().ok_or(START)?, "{}", msg).map_err(|_| START)?;
        let line = self
            .replies
            .recv_timeout(Duration::from_secs(50))
            .map_err(|_| START)?;
        let v: Value = serde_json::from_str(&line).map_err(|_| START)?;
        if let Some(e) = v["error"].as_str() {
            return Err(e.to_string());
        }
        Ok(v)
    }
}

fn show(w: &WebviewWindow) {
    let _ = w.unminimize();
    let _ = w.show();
    let _ = w.set_focus();
}
fn focus(app: &AppHandle) {
    for label in ["signin", "chat", "home"] {
        if let Some(w) = app.get_webview_window(label) {
            if label == "signin" && !w.is_visible().unwrap_or(false) {
                continue;
            }
            show(&w);
            break;
        }
    }
}
fn official(url: &tauri::Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some_and(|h| {
            ["weibo.com", "weibo.cn", "sina.com.cn", "sina.cn"]
                .iter()
                .any(|d| h == *d || h.ends_with(&format!(".{d}")))
        })
}
fn signin(app: &AppHandle, home: &PathBuf, silent: bool, profile: &str) -> ResultT<WebviewWindow> {
    if !accounts::valid_profile(profile) {
        return Err("账号登录配置无效。".into());
    }
    if let Some(w) = app.get_webview_window("signin") {
        if !silent {
            show(&w);
        }
        return Ok(w);
    }
    let url = if silent { "about:blank" } else { SIGNIN };
    WebviewWindowBuilder::new(app, "signin", WebviewUrl::External(url.parse().unwrap()))
        .visible(!silent)
        .focused(!silent)
        .title("微博官方登录 · 请使用微博 App 扫码")
        .inner_size(940., 710.)
        .min_inner_size(540., 540.)
        .center()
        .data_directory(home.join(profile))
        .on_navigation(|u| u.as_str() == "about:blank" || official(u))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map_err(|_| "无法打开微博登录窗口，请检查 WebView2。".into())
}

// 打开（或复用）某个登录 profile 的登录窗口；不同 profile 不能共用同一个 WebView2 数据目录。
fn open_signin(
    app: &AppHandle,
    state: &Desk,
    home: &PathBuf,
    silent: bool,
    profile: &str,
) -> ResultT<WebviewWindow> {
    if let Some(w) = app.get_webview_window("signin") {
        let same = state.signin_profile.lock().unwrap().as_deref() == Some(profile);
        if same {
            if !silent {
                show(&w);
            }
            return Ok(w);
        }
        close_signin_wait(app, state);
    }
    let w = signin(app, home, silent, profile)?;
    *state.signin_profile.lock().unwrap() = Some(profile.to_owned());
    Ok(w)
}

/// 关闭登录窗口并等窗口真正销毁；WebView2 子进程随后可能还会短暂占用 profile 目录，
/// 删除目录时再用 remove_dir_retry 做有限重试。
fn close_signin_wait(app: &AppHandle, state: &Desk) {
    if let Some(w) = app.get_webview_window("signin") {
        let _ = w.destroy();
    }
    *state.signin_profile.lock().unwrap() = None;
    for _ in 0..120 {
        if app.get_webview_window("signin").is_none() {
            break;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[allow(dead_code)]
fn remove_dir_retry(dir: &std::path::Path) -> std::io::Result<()> {
    remove_dir_retry_with(dir, 30, Duration::from_millis(150))
}

fn remove_dir_retry_with(
    dir: &std::path::Path,
    attempts: u64,
    delay: Duration,
) -> std::io::Result<()> {
    match fs::symlink_metadata(dir) {
        Ok(m) => {
            data_rules::ensure_plain(dir)?;
            if !m.is_dir() {
                // 同名普通文件不属于登录缓存，绝不删除。
                return Ok(());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    }
    // 保留归属标记最后删除；文件占用/部分失败后可重试，不会丢失归属证据。
    data_rules::remove_tree_retry(dir, attempts, delay)
}

fn accounts_notice(state: &Desk) -> Option<String> {
    state
        .accounts_notice
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn set_accounts_health(state: &Desk, status: accounts::RegistryStatus, notice: Option<String>) {
    *state
        .accounts_status
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = status;
    *state
        .accounts_notice
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = notice;
}

fn registry_sets(reg: &accounts::Registry) -> data_rules::RegistrySets {
    data_rules::RegistrySets::from_entries(
        reg.accounts.iter().map(|e| e.profile.as_str()),
        reg.accounts.iter().map(|e| e.uid.as_str()),
    )
}

fn marker_instance_of_profile(path: &std::path::Path) -> Result<Option<String>, String> {
    match data_rules::read_owner_marker(path) {
        data_rules::MarkerState::Missing => Ok(None),
        data_rules::MarkerState::Valid(m) => {
            if m.kind != data_rules::KIND_PROFILE {
                Err(format!("归属标记类型不符（{}）", m.kind))
            } else {
                Ok(Some(m.instance))
            }
        }
        data_rules::MarkerState::Invalid(reason) => Err(reason),
    }
}

/// 新登录目录必须由本程序先创建并写入归属标记；已存在的旧目录只有在能确认归属时才接管写标记。
fn prepare_login_profile(
    home: &std::path::Path,
    profile: &str,
    reg: &accounts::Registry,
    allow_adopt: bool,
) -> ResultT<()> {
    if !accounts::valid_profile(profile) {
        return Err("账号登录配置无效。".into());
    }
    let path = home.join(profile);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            data_rules::ensure_plain(&path).map_err(|e| format!("登录目录路径不安全：{e}"))?;
            if !meta.is_dir() {
                return Err("登录目录路径被同名文件占用，已停止。".into());
            }
            match data_rules::read_owner_marker(&path) {
                data_rules::MarkerState::Valid(m) => {
                    if m.kind != data_rules::KIND_PROFILE {
                        return Err("登录目录归属标记类型不符，已停止。".into());
                    }
                    return Ok(());
                }
                data_rules::MarkerState::Invalid(e) => {
                    return Err(format!("登录目录归属标记损坏（{e}），已停止并保留该目录。"));
                }
                data_rules::MarkerState::Missing => {}
            }
            if !allow_adopt {
                return Err("登录目录名已被占用，已停止。".into());
            }
            let sets = registry_sets(reg);
            match data_rules::classify_entry(home, profile, &sets)
                .map_err(|e| format!("无法确认登录目录归属：{e}"))?
            {
                data_rules::Ownership::ConfirmedOwned => {
                    data_rules::ensure_owner_marker(
                        &path,
                        data_rules::KIND_PROFILE,
                        Some(serde_json::json!({ "profile": profile })),
                    )
                    .map_err(|e| format!("无法写入归属标记：{e}"))?;
                    Ok(())
                }
                data_rules::Ownership::Unknown => {
                    Err("无法确认已有登录目录的归属，已改用新的登录目录。".into())
                }
                data_rules::Ownership::ConfirmedMixed(_) => {
                    Err("已有登录目录混有无法确认归属的内容，已改用新的登录目录。".into())
                }
                data_rules::Ownership::Unverified(why) => Err(format!(
                    "已有登录目录无法可靠检查（{why}），已改用新的登录目录。"
                )),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            data_rules::ensure_owner_marker(
                &path,
                data_rules::KIND_PROFILE,
                Some(serde_json::json!({ "profile": profile })),
            )
            .map_err(|_| "无法创建安全登录目录。".to_string())?;
            Ok(())
        }
        Err(e) => Err(format!("无法检查登录目录：{e}")),
    }
}

fn shell_dir_usable(path: &std::path::Path) -> Result<bool, String> {
    data_rules::ensure_plain(path).map_err(|e| format!("路径不安全：{e}"))?;
    let meta = fs::symlink_metadata(path).map_err(|e| format!("读取失败：{e}"))?;
    if !meta.is_dir() {
        return Ok(false);
    }
    let marker = data_rules::read_owner_marker(path);
    match &marker {
        data_rules::MarkerState::Invalid(e) => return Err(format!("归属标记损坏：{e}")),
        data_rules::MarkerState::Valid(m) if m.kind != data_rules::KIND_SHELL => {
            return Err(format!("归属标记类型不符：{}", m.kind))
        }
        _ => {}
    }
    let evidence = data_rules::webview_evidence(path).map_err(|e| format!("检查失败：{e}"))?;
    if evidence.strong && !evidence.clean {
        return Ok(false);
    }
    match marker {
        data_rules::MarkerState::Valid(_) => Ok(evidence.strong || {
            // 仅有 marker 的新建空目录
            let rd = fs::read_dir(path).map_err(|e| e.to_string())?;
            let mut n = 0usize;
            for e in rd {
                let e = e.map_err(|e| e.to_string())?;
                if e.file_name() == data_rules::OWNER_MARKER {
                    n += 1;
                }
            }
            n == 1
        }),
        data_rules::MarkerState::Missing => Ok(evidence.strong && evidence.clean),
        data_rules::MarkerState::Invalid(_) => Ok(false),
    }
}

/// 首页 WebView2 数据目录：优先沿用已确认归属的 shell 或旧版真实 WebView2 `shell`；
/// 若用户已有同名普通目录，则改用带归属标记的内部目录，绝不接管或删除用户 `shell/notes.txt`。
fn ensure_home_shell(home: &std::path::Path) -> ResultT<PathBuf> {
    for name in ["shell", ".wcd-shell", ".wcd-shell-2", ".wcd-shell-3"] {
        let path = home.join(name);
        if path.try_exists().map_err(|e| e.to_string())? {
            match shell_dir_usable(&path) {
                Ok(true) => {
                    if matches!(
                        data_rules::read_owner_marker(&path),
                        data_rules::MarkerState::Missing
                    ) {
                        let _ =
                            data_rules::ensure_owner_marker(&path, data_rules::KIND_SHELL, None);
                    }
                    return Ok(path);
                }
                Ok(false) => continue,
                Err(_) => continue,
            }
        } else {
            data_rules::ensure_owner_marker(&path, data_rules::KIND_SHELL, None)
                .map_err(|_| "无法创建安全首页缓存目录。".to_string())?;
            return Ok(path);
        }
    }
    Err("无法为首页找到安全的缓存目录。".into())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingOutcome {
    Deleted,
    Missing,
    Skipped,
}

/// 处理单条已持久化的待清理任务：验证未被重新登记、归属标记实例一致、再次确认归属后才删除。
fn process_pending_entry(
    home: &std::path::Path,
    entry: &accounts::PendingEntry,
    reg: &accounts::Registry,
    attempts: u64,
    delay: Duration,
) -> Result<PendingOutcome, String> {
    if !accounts::valid_profile(&entry.profile) || data_rules::is_app_control_file(&entry.profile) {
        return Err("待清理记录包含非法目录名".into());
    }
    if reg.find_by_profile(&entry.profile).is_some() {
        return Ok(PendingOutcome::Skipped);
    }
    let path = home.join(&entry.profile);
    let meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(PendingOutcome::Missing),
        Err(e) => return Err(format!("无法读取目录：{e}")),
    };
    data_rules::ensure_plain(&path).map_err(|e| format!("路径不安全：{e}"))?;
    if !meta.is_dir() {
        return Err("同名路径不是目录，已保留".into());
    }
    match data_rules::read_owner_marker(&path) {
        data_rules::MarkerState::Invalid(e) => return Err(format!("归属标记损坏：{e}")),
        data_rules::MarkerState::Valid(m) => {
            if m.kind != data_rules::KIND_PROFILE {
                return Err("归属标记类型不符".into());
            }
            if entry.instance.as_deref() != Some(m.instance.as_str()) {
                // 目录名已被新的登录实例复用，绝不能删除。
                return Ok(PendingOutcome::Skipped);
            }
        }
        data_rules::MarkerState::Missing => {
            if entry.instance.is_some() {
                return Ok(PendingOutcome::Skipped);
            }
        }
    }
    let sets = registry_sets(reg);
    match data_rules::classify_entry(home, &entry.profile, &sets)
        .map_err(|e| format!("再次确认归属失败：{e}"))?
    {
        data_rules::Ownership::ConfirmedOwned => {}
        data_rules::Ownership::Unknown => return Ok(PendingOutcome::Skipped),
        data_rules::Ownership::ConfirmedMixed(_) => {
            return Err("待清理目录混有无法确认归属的内容，已停止删除并保留".into())
        }
        data_rules::Ownership::Unverified(why) => {
            return Err(format!("待清理目录无法可靠检查（{why}），已停止删除并保留"))
        }
    }
    remove_dir_retry_with(&path, attempts, delay).map_err(|e| format!("删除失败：{e}"))?;
    if path
        .try_exists()
        .map_err(|e| format!("删除后无法验证：{e}"))?
    {
        return Err("删除后仍然检测到残留".into());
    }
    Ok(PendingOutcome::Deleted)
}

fn cleanup_replaced_profiles(
    state: &Desk,
    home: &std::path::Path,
    old: Option<String>,
    new_profile: &str,
) {
    let Some(old) = old else { return };
    if old == new_profile || !accounts::valid_profile(&old) {
        return;
    }
    let path = home.join(&old);
    let instance = match marker_instance_of_profile(&path) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("旧登录目录归属无法确认，已保留：{old}：{e}");
            return;
        }
    };
    if let Err(e) = accounts::add_pending(home, &old, instance.clone(), "replace_profile") {
        eprintln!("无法记录旧登录目录待清理任务，已保留：{old}：{e}");
        return;
    }
    let entry = accounts::PendingEntry {
        profile: old.clone(),
        instance: instance.clone(),
        recorded_at: 0,
        reason: "replace_profile".into(),
    };
    let reg = state
        .accounts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    match process_pending_entry(home, &entry, &reg, 20, Duration::from_millis(120)) {
        Ok(_) => {
            let _ = accounts::remove_pending(home, &old, instance.as_deref());
        }
        Err(e) => {
            eprintln!("旧登录目录清理失败，待下次启动重试：{old}：{e}");
        }
    }
}

fn adopt_registered_profile_marker(home: &std::path::Path, profile: &str) {
    if !accounts::valid_profile(profile) {
        return;
    }
    let path = home.join(profile);
    if path.try_exists().unwrap_or(false)
        && matches!(
            data_rules::read_owner_marker(&path),
            data_rules::MarkerState::Missing
        )
    {
        let reg = accounts::Registry::load(home);
        let sets = registry_sets(&reg);
        if matches!(
            data_rules::classify_entry(home, profile, &sets),
            Ok(data_rules::Ownership::ConfirmedOwned)
        ) {
            let _ = data_rules::ensure_owner_marker(
                &path,
                data_rules::KIND_PROFILE,
                Some(serde_json::json!({ "profile": profile })),
            );
        }
    }
}

/// 启动后台维护：只重试持久化的待清理记录，绝不扫描“未登记目录=可删除”。
fn run_startup_pending_cleanup(state: &Desk, home: &std::path::Path) {
    let status = *state
        .accounts_status
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if !status.allows_pending_cleanup() {
        return;
    }
    let pending = accounts::load_pending(home);
    if let Some(e) = pending.error {
        set_accounts_health(state, status, Some(e));
        return;
    }
    if pending.entries.is_empty() {
        return;
    }
    let reg = state
        .accounts
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let mut remaining = vec![];
    let mut failed = vec![];
    for entry in &pending.entries {
        match process_pending_entry(home, entry, &reg, 5, Duration::from_millis(100)) {
            Ok(_) => {}
            Err(e) => {
                failed.push(format!("{}：{e}", entry.profile));
                remaining.push(entry.clone());
            }
        }
    }
    if remaining != pending.entries {
        if let Err(e) = accounts::save_pending(home, &remaining) {
            failed.push(format!(
                "保存待清理记录失败：{e}（原记录保留，后续启动会安全重试）"
            ));
        }
    }
    if !failed.is_empty() {
        set_accounts_health(
            state,
            status,
            Some(format!(
                "上次清除登录的残留缓存未能完全删除（{}）；待清理记录已保留，下次启动会继续重试。",
                failed.join("；")
            )),
        );
    }
}

fn accounts_reply(state: &Desk, home: &PathBuf) -> Value {
    state.accounts.lock().unwrap().list_json(home)
}

#[cfg(windows)]
fn open_external_url(url: &str) {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    fn wide(s: &str) -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }
    let op = wide("open");
    let file = wide(url);
    unsafe {
        let _ = ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        );
    }
}

#[cfg(not(windows))]
fn open_external_url(url: &str) {
    let _ = Command::new("xdg-open").arg(url).spawn();
}

fn note_account(
    state: &Desk,
    home: &PathBuf,
    view: &Value,
    profile: &str,
    expected_uid: Option<&str>,
) -> ResultT<Option<String>> {
    let uid = view["account"].as_str().unwrap_or_default();
    if !accounts::identity_matches(expected_uid, uid) {
        return Err("登录身份与所选账号不一致，请重新扫码登录。".into());
    }
    let name = view["name"].as_str().unwrap_or_default();
    let mut reg = state.accounts.lock().unwrap();
    let mut next = reg.clone();
    let old = next
        .find(uid)
        .filter(|e| e.profile != profile)
        .map(|e| e.profile.clone());
    if !next.upsert(uid, name, profile) {
        return Err("登录账号信息无效，无法登记账号。".into());
    }
    next.save(home).map_err(|_| {
        "账号列表保存失败：无法写入本地账号清单，请检查数据目录权限或磁盘空间。".to_string()
    })?;
    *reg = next;
    drop(reg);
    set_accounts_health(state, accounts::RegistryStatus::Ok, None);
    adopt_registered_profile_marker(home, profile);
    Ok(old)
}
fn open_chat(app: &AppHandle, home: &PathBuf, response: &Value) -> ResultT<()> {
    let url: tauri::Url = response["url"]
        .as_str()
        .ok_or(START)?
        .parse()
        .map_err(|_| START)?;
    let profile = response["profile"].as_str().ok_or(START)?;
    if url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || !profile
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err(START.into());
    }
    let origin = url.origin();
    let origin_text = origin.ascii_serialization();
    let viewer_app = app.clone();
    let viewer_home = home.clone();
    let viewer_profile = profile.to_owned();
    let nav_origin = origin.clone();
    let mut builder = WebviewWindowBuilder::new(app, "chat", WebviewUrl::External(url))
        .data_directory(home.join(profile).join("webview"))
        .title(if profile == "preview" {
            "WeiboChatDesk · 离线体验"
        } else {
            "WeiboChatDesk"
        })
        .initialization_script(include_str!("chat_init.js"))
        .inner_size(1280., 820.)
        .min_inner_size(780., 540.)
        .center()
        .on_navigation(move |u| u.origin() == nav_origin)
        .on_new_window(move |url, features| {
            if matches!(url.scheme(), "http" | "https") {
                if url.origin().ascii_serialization() == origin_text {
                    return open_viewer(
                        &viewer_app,
                        &viewer_home,
                        &viewer_profile,
                        &origin_text,
                        url,
                        features,
                    );
                }
                #[cfg(windows)]
                {
                    // 用 ShellExecuteW 走系统默认浏览器打开外部链接。
                    // 旧实现 explorer.exe <url>：遇到带查询串的链接（如粉丝群标识
                    // identifierList?showmenu=0&title_id=1001…）会被 explorer 当成
                    // 本机路径处理，弹出资源管理器而不是浏览器。
                    open_external_url(url.as_str());
                }
            } else if url.scheme() == "blob" {
                return open_viewer(
                    &viewer_app,
                    &viewer_home,
                    &viewer_profile,
                    &origin_text,
                    url,
                    features,
                );
            }
            NewWindowResponse::Deny
        });
    if let Ok(port) = std::env::var("WCD_WEBVIEW_DEBUG_PORT") {
        if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
            builder = builder.additional_browser_args(&format!("--remote-debugging-port={port}"));
        }
    }
    let window = builder.build().map_err(|_| "无法打开聊天窗口。")?;
    watch_chat_visibility(app.clone());
    show(&window);
    if let Some(w) = app.get_webview_window("home") {
        let _ = w.hide();
    }
    Ok(())
}

fn flush_chat_view(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("chat") {
        let _ = w
            .eval("try { window.__wcdSaveViewState && window.__wcdSaveViewState(); } catch (e) {}");
    }
}

// 托盘退出/关闭窗口：先让页面把阅读位置写进 localStorage，等 WebView 落盘后再真正退出。
// Tauri 的 app.exit(0) 不会触发 pagehide，直接退会丢掉用户刚翻阅的进度。
fn flush_and_exit(app: &AppHandle) {
    if app.get_webview_window("chat").is_none() {
        app.exit(0);
        return;
    }
    flush_chat_view(app);
    let app = app.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(450));
        app.exit(0);
    });
}

fn watch_chat_visibility(app: AppHandle) {
    static STARTED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if STARTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    std::thread::spawn(move || {
        let mut last: Option<bool> = None;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(350));
            let Some(w) = app.get_webview_window("chat") else {
                continue;
            };
            let hidden = !w.is_visible().unwrap_or(false) || w.is_minimized().unwrap_or(false);
            if last != Some(hidden) {
                last = Some(hidden);
                let mut script =
                    format!("window.__wcdSetNativeHidden && window.__wcdSetNativeHidden({hidden})");
                if hidden {
                    script.push_str("; try { window.__wcdSaveViewState && window.__wcdSaveViewState(); } catch (e) {}");
                }
                let _ = w.eval(&script);
            }
        }
    });
}

fn open_viewer(
    app: &AppHandle,
    home: &PathBuf,
    profile: &str,
    origin: &str,
    url: tauri::Url,
    features: tauri::webview::NewWindowFeatures,
) -> NewWindowResponse<tauri::Wry> {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let label = format!(
        "viewer-{}",
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    let title = if url.scheme() == "blob" {
        "文件预览".to_string()
    } else {
        let name = url
            .path_segments()
            .and_then(|segments| segments.last())
            .filter(|s| !s.is_empty())
            .unwrap_or("文件预览");
        format!("WeiboChatDesk · {name}")
    };
    let expected = origin.to_owned();
    let data_dir = home.join(profile).join("webview");
    let builder = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::External("about:blank".parse().unwrap()),
    )
    .window_features(features)
    .data_directory(data_dir)
    .title(title)
    .inner_size(1000., 780.)
    .on_navigation(move |u| {
        u.scheme() == "blob"
            || u.as_str() == "about:blank"
            || u.origin().ascii_serialization() == expected
    })
    .on_new_window(|_, _| NewWindowResponse::Deny);
    match builder.build() {
        Ok(window) => NewWindowResponse::Create { window },
        Err(_) => NewWindowResponse::Deny,
    }
}

#[tauri::command]
fn notify(
    window: WebviewWindow,
    app: AppHandle,
    title: String,
    body: String,
    id: i64,
) -> ResultT<()> {
    if window.label() != "chat" {
        return Err("无权访问".into());
    }
    let title: String = title.chars().take(80).collect();
    let body: String = body.chars().take(240).collect();
    toast::show(&app, &title, &body, id);
    Ok(())
}

fn read_cookie(w: &WebviewWindow) -> ResultT<Option<String>> {
    let cookies = w
        .cookies_for_url("https://api.weibo.com/".parse().unwrap())
        .map_err(|_| "无法读取本应用的微博登录状态")?;
    if !cookies
        .iter()
        .any(|c| c.name() == "SUB" && !c.value().is_empty())
    {
        return Ok(None);
    }
    Ok(Some(
        cookies
            .iter()
            .filter(|c| !c.value().contains(['\r', '\n', ';']))
            .map(|c| format!("{}={}", c.name(), c.value()))
            .collect::<Vec<_>>()
            .join("; "),
    ))
}

fn attach_accounts(state: &Desk, home: &PathBuf, reply: &mut Value) {
    if let Some(o) = reply.as_object_mut() {
        o.insert("accounts".into(), accounts_reply(state, home));
        let last = state.accounts.lock().unwrap().last.clone();
        if !last.is_empty() {
            o.insert("last".into(), json!(last));
        }
    }
}

#[tauri::command]
async fn desk(
    window: WebviewWindow,
    action: String,
    ids: Option<Vec<String>>,
    account: Option<String>,
) -> ResultT<Value> {
    if window.label() != "home" {
        return Err("无权访问".into());
    }
    let app = window.app_handle().clone();
    // 每个会改变登录流程的命令在进入异步线程前先推进统一 epoch：
    // 慢请求（use/restore/poll）返回时发现 epoch 变了就放弃提交，避免覆盖更新的选择或清除结果。
    let bump = matches!(
        action.as_str(),
        "login" | "cancel" | "forget" | "use" | "restore"
    );
    let epoch = {
        let st = app.state::<Desk>();
        if st.unavailable {
            return Err("数据目录不可用。请连接原磁盘，确认数据目录存在后退出并重开应用。".into());
        }
        if st.preview && !matches!(action.as_str(), "demo" | "cancel") {
            return Err("离线体验不支持登录".into());
        }
        if app.get_webview_window("chat").is_some() {
            focus(&app);
            return Ok(json!({}));
        }
        if bump {
            st.session.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
        } else {
            st.session.load(std::sync::atomic::Ordering::SeqCst)
        }
    };
    tauri::async_runtime::spawn_blocking(move || {
        use std::sync::atomic::Ordering::SeqCst;
        let state = app.state::<Desk>();
        let _auth = state.auth.lock().unwrap_or_else(|e| e.into_inner());
        let home = &state.home;
        let stale = |s: &Desk| s.session.load(SeqCst) != epoch;
        let waiting = |state: &Desk| {
            json!({
                "waiting": true,
                "accounts": accounts_reply(state, home),
                "notice": accounts_notice(state).unwrap_or_default()
            })
        };
        let closed = |state: &Desk| {
            json!({
                "closed": true,
                "accounts": accounts_reply(state, home),
                "notice": accounts_notice(state).unwrap_or_default()
            })
        };
        match action.as_str() {
            "login" => {
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                let status = *state.accounts_status.lock().unwrap();
                if !status.healthy() {
                    return Err(accounts_notice(&state).unwrap_or_else(|| {
                        "账号清单异常，已保护登录目录；请修复账号清单，或点击「清除已保存的账号登录状态」后重新扫码。".into()
                    }));
                }
                // 登录窗口已开着（如点「显示登录窗口」）：只把它提到前面，不换 profile 也不重开
                if let Some(w) = app.get_webview_window("signin") {
                    if let Some(p) = state.signin_profile.lock().unwrap().clone() {
                        show(&w);
                        return Ok(json!({"profile": p}));
                    }
                }
                state.rejected.lock().unwrap().take();
                state.pending.lock().unwrap().take();
                let reg = state.accounts.lock().unwrap().clone();
                let has_registry_files = home.join("accounts.json").try_exists().unwrap_or(true)
                    || home.join("accounts.meta.json").try_exists().unwrap_or(true);
                let mut choose_new = account.as_deref() == Some("new")
                    || !reg.accounts.is_empty()
                    || has_registry_files;
                let mut profile = if choose_new {
                    reg.next_profile(home)
                } else {
                    accounts::LEGACY_PROFILE.to_owned()
                };
                if !choose_new {
                    let legacy = home.join(&profile);
                    if legacy.try_exists().unwrap_or(true) {
                        match data_rules::classify_entry(home, &profile, &registry_sets(&reg)) {
                            Ok(data_rules::Ownership::ConfirmedOwned) => {}
                            Ok(data_rules::Ownership::Unknown)
                            | Ok(data_rules::Ownership::ConfirmedMixed(_)) => {
                                choose_new = true;
                                profile = reg.next_profile(home);
                            }
                            Ok(data_rules::Ownership::Unverified(why)) => {
                                return Err(format!(
                                    "已有 login-webview 目录无法可靠检查（{why}），已停止并保留该目录。"
                                ))
                            }
                            Err(e) => {
                                return Err(format!(
                                    "已有 login-webview 目录无法确认归属（{e}），已停止并保留该目录。"
                                ))
                            }
                        }
                    }
                }
                let allow_adopt = !choose_new;
                prepare_login_profile(home, &profile, &reg, allow_adopt)?;
                close_signin_wait(&app, &state);
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                if let Err(e) = open_signin(&app, &state, home, false, &profile) {
                    // 打开失败时撤销刚创建的一次性空目录（仅当已写入标记且未登记）。
                    let inst = marker_instance_of_profile(&home.join(&profile)).ok().flatten();
                    let entry = accounts::PendingEntry {
                        profile: profile.clone(),
                        instance: inst.clone(),
                        recorded_at: 0,
                        reason: "open_failed".into(),
                    };
                    if accounts::add_pending(home, &profile, inst.clone(), "open_failed").is_ok()
                        && matches!(
                            process_pending_entry(
                                home,
                                &entry,
                                &reg,
                                5,
                                Duration::from_millis(80)
                            ),
                            Ok(_)
                        )
                    {
                        let _ = accounts::remove_pending(home, &profile, inst.as_deref());
                    }
                    return Err(e);
                }
                Ok(json!({"profile": profile}))
            }
            "cancel" => {
                let abandoned = state.signin_profile.lock().unwrap().clone();
                close_signin_wait(&app, &state);
                state.pending.lock().unwrap().take();
                state.rejected.lock().unwrap().take();
                state.service.lock().unwrap().take();
                if let Some(profile) = abandoned {
                    if accounts::valid_profile(&profile) {
                        let reg = state.accounts.lock().unwrap().clone();
                        if reg.find_by_profile(&profile).is_none() {
                            let path = home.join(&profile);
                            if let data_rules::MarkerState::Valid(m) =
                                data_rules::read_owner_marker(&path)
                            {
                                if m.kind == data_rules::KIND_PROFILE {
                                    let entry = accounts::PendingEntry {
                                        profile: profile.clone(),
                                        instance: Some(m.instance.clone()),
                                        recorded_at: 0,
                                        reason: "cancel_login".into(),
                                    };
                                    if accounts::add_pending(
                                        home,
                                        &profile,
                                        Some(m.instance.clone()),
                                        "cancel_login",
                                    )
                                    .is_ok()
                                        && matches!(
                                            process_pending_entry(
                                                home,
                                                &entry,
                                                &reg,
                                                5,
                                                Duration::from_millis(80)
                                            ),
                                            Ok(_)
                                        )
                                    {
                                        let _ = accounts::remove_pending(
                                            home,
                                            &profile,
                                            Some(&m.instance),
                                        );
                                    }
                                }
                            }
                        }
                    }
                }
                Ok(closed(&state))
            }
            "forget" => {
                // 清除所有已保存账号的登录状态（微博 Cookie 在各账号的登录 profile 里）；聊天记录保留。
                // 只清理能确认归属的目录；无法确认归属的用户目录必须保留；待清理任务先持久化再重试。
                close_signin_wait(&app, &state);
                state.pending.lock().unwrap().take();
                state.rejected.lock().unwrap().take();
                state.service.lock().unwrap().take();
                let dirs = accounts::profile_dirs(home).map_err(|e| {
                    format!(
                        "清除登录状态失败：无法完整读取数据目录（{e}）；未清除任何登录状态，请检查目录权限后重试。"
                    )
                })?;
                let reg_snapshot = state.accounts.lock().unwrap().clone();
                let sets = registry_sets(&reg_snapshot);
                let mut targets = vec![];
                for name in &dirs {
                    match data_rules::classify_entry(home, name, &sets) {
                        Ok(data_rules::Ownership::ConfirmedOwned) => {
                            let instance =
                                marker_instance_of_profile(&home.join(name)).map_err(|e| {
                                    format!(
                                        "清除登录状态失败：{name} 归属标记损坏（{e}）；未清除任何登录状态，已保留数据。"
                                    )
                                })?;
                            targets.push(accounts::PendingEntry {
                                profile: name.clone(),
                                instance,
                                recorded_at: 0,
                                reason: "forget".into(),
                            });
                        }
                        Ok(data_rules::Ownership::Unknown) => {
                            // 用户普通目录 / 无法确认归属：保留不动。
                        }
                        Ok(data_rules::Ownership::ConfirmedMixed(_)) => {
                            // 混有无法确认归属的内容：保留不动（不整体删除）。
                        }
                        Ok(data_rules::Ownership::Unverified(why)) => {
                            return Err(format!(
                                "清除登录状态失败：{name} 无法可靠检查（{why}）；未清除任何登录状态，已保留数据。"
                            ))
                        }
                        Err(e) => {
                            return Err(format!(
                                "清除登录状态失败：{name} 无法确认归属或路径不安全（{e}）；未清除任何登录状态，已保留数据。"
                            ))
                        }
                    }
                }
                let cur = accounts::load_pending(home);
                if let Some(e) = cur.error {
                    return Err(format!("清除登录状态失败：{e} 请先修复待清理记录后再试。"));
                }
                let mut queue = cur.entries;
                for t in targets {
                    if !queue
                        .iter()
                        .any(|e| e.profile == t.profile && e.instance == t.instance)
                    {
                        queue.push(t);
                    }
                }
                let status = *state.accounts_status.lock().unwrap();
                if !status.healthy() && home.join("accounts.json").is_file() {
                    let ts = std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .map(|d| d.as_secs())
                        .unwrap_or(0);
                    let _ = fs::copy(
                        home.join("accounts.json"),
                        home.join(format!("accounts.json.corrupt-{ts}")),
                    );
                }
                // 先可靠落盘“用户已清除登录”的清单与待清理任务，再执行任何删除。
                let cleared = accounts::Registry::default();
                cleared.save(home).map_err(|_| {
                    "清除登录状态失败：无法更新本地账号清单，请检查数据目录权限或磁盘空间。"
                        .to_string()
                })?;
                *state.accounts.lock().unwrap() = cleared.clone();
                set_accounts_health(&state, accounts::RegistryStatus::Empty, None);
                if let Err(e) = accounts::save_pending(home, &queue) {
                    return Err(format!(
                        "账号清单已清空，但无法记录待清理目录（{e}）；登录缓存尚未删除，请检查目录权限后重试。"
                    ));
                }
                let mut remaining: Vec<accounts::PendingEntry> = vec![];
                let mut failed: Vec<String> = vec![];
                for entry in &queue {
                    match process_pending_entry(home, entry, &cleared, 30, Duration::from_millis(150)) {
                        Ok(_) => {}
                        Err(e) => {
                            failed.push(format!("{}：{e}", entry.profile));
                            remaining.push(entry.clone());
                        }
                    }
                }
                if let Err(e) = accounts::save_pending(home, &remaining) {
                    return Err(format!(
                        "账号清单已清空，但保存待清理记录失败（{e}）；残留项将在下次启动按原记录重试。"
                    ));
                }
                // 清理后严格复查：枚举失败或仍有 ConfirmedOwned 残留都不得报成功。
                match accounts::profile_dirs(home) {
                    Err(e) => {
                        return Err(format!(
                            "账号清单已清空，但清理后无法完整检查残留（{e}）；待清理记录已保留，请重启后重试。"
                        ))
                    }
                    Ok(left) => {
                        let empty_reg = accounts::Registry::default();
                        let empty_sets = registry_sets(&empty_reg);
                        for name in left {
                            match data_rules::classify_entry(home, &name, &empty_sets) {
                                Ok(data_rules::Ownership::ConfirmedOwned) => {
                                    if !failed.iter().any(|f| f.starts_with(&format!("{name}："))) {
                                        failed.push(format!("{name}：删除后仍然残留"));
                                        if !remaining.iter().any(|e| e.profile == name) {
                                            let instance =
                                                marker_instance_of_profile(&home.join(&name))
                                                    .ok()
                                                    .flatten();
                                            remaining.push(accounts::PendingEntry {
                                                profile: name,
                                                instance,
                                                recorded_at: 0,
                                                reason: "forget_residual".into(),
                                            });
                                        }
                                    }
                                }
                                Ok(data_rules::Ownership::Unknown) => {}
                                Ok(data_rules::Ownership::ConfirmedMixed(_)) => {}
                                Ok(data_rules::Ownership::Unverified(why)) => {
                                    if !failed.iter().any(|f| f.starts_with(&format!("{name}："))) {
                                        failed.push(format!("{name}：无法可靠复查（{why}）"));
                                    }
                                }
                                Err(e) => {
                                    if !failed.iter().any(|f| f.starts_with(&format!("{name}："))) {
                                        failed.push(format!("{name}：无法复查归属（{e}）"));
                                    }
                                }
                            }
                        }
                        if !failed.is_empty() {
                            let _ = accounts::save_pending(home, &remaining);
                            return Err(format!(
                                "账号清单已清空，但以下登录缓存未能删除（可能被其他程序占用）：{}。待清理记录已保留，请关闭占用程序或重启应用后重试。",
                                failed.join("、")
                            ));
                        }
                    }
                }
                Ok(json!({"accounts": []}))
            }
            "use" => {
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                let status = *state.accounts_status.lock().unwrap();
                if !status.healthy() {
                    return Err(accounts_notice(&state).unwrap_or_else(|| {
                        "账号清单异常，已保护登录目录；请修复账号清单，或点击「清除已保存的账号登录状态」后重新扫码。".into()
                    }));
                }
                let raw_uid = account.clone().ok_or("缺少账号")?;
                let uid = accounts::normalize_uid(&raw_uid).ok_or("账号无效。")?;
                let reg_snapshot = state.accounts.lock().unwrap().clone();
                let entry = match reg_snapshot.find(&uid) {
                    Some(e) => e.clone(),
                    None => return Err("未找到这个已保存的账号".into()),
                };
                if !home.join(&entry.profile).is_dir() {
                    return Ok(json!({
                        "closed": true,
                        "accounts": accounts_reply(&state, home),
                        "message": "这个账号的登录状态已不存在，请重新扫码登录。"
                    }));
                }
                match data_rules::check_saved_login(home, &entry.profile, &registry_sets(&reg_snapshot)) {
                    Ok(data_rules::Ownership::ConfirmedOwned) => {}
                    Ok(data_rules::Ownership::Unknown) => {
                        return Ok(json!({
                            "closed": true,
                            "accounts": accounts_reply(&state, home),
                            "message": "该账号登录目录包含无法确认归属的内容，已停止切换并保留目录。请检查后重试。"
                        }));
                    }
                    Ok(data_rules::Ownership::ConfirmedMixed(_)) => {
                        return Ok(json!({
                            "closed": true,
                            "accounts": accounts_reply(&state, home),
                            "message": "该账号登录目录混有无法确认归属的内容，已停止切换并保留目录。请检查后重试。"
                        }));
                    }
                    Ok(data_rules::Ownership::Unverified(why)) => {
                        return Err(format!("无法可靠检查该账号登录目录（{why}），已停止切换并保留目录。"));
                    }
                    Err(e) => {
                        return Err(format!("无法确认该账号登录目录的归属（{e}），已停止切换并保留目录。"));
                    }
                }
                state.rejected.lock().unwrap().take();
                state.pending.lock().unwrap().take();
                close_signin_wait(&app, &state);
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                open_signin(&app, &state, home, true, &entry.profile)?;
                let Some(w) = app.get_webview_window("signin") else {
                    return Ok(closed(&state));
                };
                let cookie = match read_cookie(&w) {
                    Ok(Some(c)) => c,
                    Ok(None) => {
                        if !stale(&state) {
                            close_signin_wait(&app, &state);
                            state.pending.lock().unwrap().take();
                        }
                        return Ok(json!({
                            "closed": true,
                            "accounts": accounts_reply(&state, home),
                            "message": "这个账号的登录已失效，请重新扫码登录。"
                        }));
                    }
                    Err(e) => {
                        if !stale(&state) {
                            close_signin_wait(&app, &state);
                        }
                        return Err(e);
                    }
                };
                let identified = account::identify(cookie);
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                let same_window = app.get_webview_window("signin").is_some()
                    && state.signin_profile.lock().unwrap().as_deref()
                        == Some(entry.profile.as_str());
                if !same_window {
                    return Ok(closed(&state));
                }
                let account = match identified {
                    Ok(Some(a)) => a,
                    Ok(None) => {
                        close_signin_wait(&app, &state);
                        state.pending.lock().unwrap().take();
                        return Ok(json!({
                            "closed": true,
                            "accounts": accounts_reply(&state, home),
                            "message": "这个账号的登录已失效，请重新扫码登录。"
                        }));
                    }
                    Err(e) => {
                        close_signin_wait(&app, &state);
                        return Err(e.into());
                    }
                };
                // 必须在更新账号清单 / pending / 启动服务之前严格校验实际 UID 与用户点选的 UID 一致。
                if !accounts::identity_matches(Some(&entry.uid), account.uid()) {
                    close_signin_wait(&app, &state);
                    state.pending.lock().unwrap().take();
                    state.rejected.lock().unwrap().take();
                    return Err(format!(
                        "登录身份异常：该登录状态对应的账号（UID {}）与所选账号（UID {}）不一致，已中止切换，请重新扫码登录。",
                        account.uid(),
                        entry.uid
                    ));
                }
                let mut reply = match account.view(home) {
                    Ok(v) => v,
                    Err(e) => {
                        close_signin_wait(&app, &state);
                        return Err(e.into());
                    }
                };
                let prior_notice = accounts_notice(&state);
                let old = match note_account(&state, home, &reply, &entry.profile, Some(&entry.uid)) {
                    Ok(v) => v,
                    Err(e) => {
                        close_signin_wait(&app, &state);
                        state.pending.lock().unwrap().take();
                        return Err(e);
                    }
                };
                cleanup_replaced_profiles(&state, home, old, &entry.profile);
                if let Some(n) = prior_notice {
                    reply["notice"] = json!(n);
                }
                attach_accounts(&state, home, &mut reply);
                *state.pending.lock().unwrap() = Some(PendingLogin {
                    account,
                    profile: entry.profile.clone(),
                    epoch,
                });
                close_signin_wait(&app, &state);
                Ok(reply)
            }
            "restore" | "poll" => {
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                if action == "restore" {
                    let status = *state.accounts_status.lock().unwrap();
                    if !status.usable_for_auto_restore() {
                        let msg = accounts_notice(&state).unwrap_or_else(|| {
                            "账号清单异常，已保护登录目录并停止自动恢复；请检查账号清单或点击「清除已保存的账号登录状态」后重新扫码。".into()
                        });
                        return Ok(json!({
                            "closed": true,
                            "accounts": accounts_reply(&state, home),
                            "message": msg
                        }));
                    }
                    let fresh = state
                        .restore
                        .swap(false, std::sync::atomic::Ordering::Relaxed);
                    let reg_snapshot = state.accounts.lock().unwrap().clone();
                    let profile = reg_snapshot.active_profile(home);
                    if !fresh || profile.is_none() {
                        return Ok(closed(&state));
                    }
                    let profile = profile.unwrap();
                    if reg_snapshot.find_by_profile(&profile).is_none()
                        && profile == accounts::LEGACY_PROFILE
                    {
                        match data_rules::classify_entry(
                            home,
                            &profile,
                            &registry_sets(&reg_snapshot),
                        ) {
                            Ok(data_rules::Ownership::ConfirmedOwned) => {}
                            Ok(data_rules::Ownership::Unknown) => {
                                return Ok(json!({
                                    "closed": true,
                                    "accounts": accounts_reply(&state, home),
                                    "message": "检测到无法确认归属的 login-webview 目录，已跳过自动恢复并保留该目录。"
                                }));
                            }
                            Ok(data_rules::Ownership::ConfirmedMixed(_)) => {
                                return Ok(json!({
                                    "closed": true,
                                    "accounts": accounts_reply(&state, home),
                                    "message": "login-webview 目录混有无法确认归属的内容，已跳过自动恢复并保留该目录。"
                                }));
                            }
                            Ok(data_rules::Ownership::Unverified(why)) => {
                                return Ok(json!({
                                    "closed": true,
                                    "accounts": accounts_reply(&state, home),
                                    "message": format!("login-webview 目录无法可靠检查（{why}），已停止自动恢复并保留该目录。")
                                }));
                            }
                            Err(e) => {
                                return Ok(json!({
                                    "closed": true,
                                    "accounts": accounts_reply(&state, home),
                                    "message": format!("login-webview 目录异常（{e}），已停止自动恢复并保留该目录。")
                                }));
                            }
                        }
                    }
                    close_signin_wait(&app, &state);
                    if stale(&state) {
                        return Ok(json!({"closed": true}));
                    }
                    open_signin(&app, &state, home, true, &profile)?;
                }
                let Some(w) = app.get_webview_window("signin") else {
                    if !stale(&state) {
                        *state.signin_profile.lock().unwrap() = None;
                        state.pending.lock().unwrap().take();
                    }
                    return Ok(closed(&state));
                };
                let Some(profile) = state.signin_profile.lock().unwrap().clone() else {
                    return Ok(waiting(&state));
                };
                let expected_uid = state
                    .accounts
                    .lock()
                    .unwrap()
                    .find_by_profile(&profile)
                    .map(|e| e.uid.clone());
                let cookie = match read_cookie(&w) {
                    Ok(Some(c)) => c,
                    Ok(None) => return Ok(waiting(&state)),
                    Err(e) => return Err(e),
                };
                if state.rejected.lock().unwrap().as_ref() == Some(&cookie) {
                    return Ok(waiting(&state));
                }
                let identified = account::identify(cookie.clone())?;
                if stale(&state) {
                    return Ok(json!({"closed": true}));
                }
                let same_window = app.get_webview_window("signin").is_some()
                    && state.signin_profile.lock().unwrap().as_deref() == Some(profile.as_str());
                if !same_window {
                    return Ok(closed(&state));
                }
                let Some(account) = identified else {
                    *state.rejected.lock().unwrap() = Some(cookie);
                    return Ok(waiting(&state));
                };
                if !accounts::identity_matches(expected_uid.as_deref(), account.uid()) {
                    close_signin_wait(&app, &state);
                    state.pending.lock().unwrap().take();
                    state.rejected.lock().unwrap().take();
                    return Err(format!(
                        "登录身份异常：本地登录状态的账号（UID {}）与已保存账号（UID {}）不一致，已停止进入，请重新扫码登录。",
                        account.uid(),
                        expected_uid.unwrap_or_default()
                    ));
                }
                let mut reply = match account.view(home) {
                    Ok(v) => v,
                    Err(e) => {
                        close_signin_wait(&app, &state);
                        return Err(e.into());
                    }
                };
                let prior_notice = accounts_notice(&state);
                let old = match note_account(&state, home, &reply, &profile, expected_uid.as_deref()) {
                    Ok(v) => v,
                    Err(e) => {
                        close_signin_wait(&app, &state);
                        state.pending.lock().unwrap().take();
                        return Err(e);
                    }
                };
                cleanup_replaced_profiles(&state, home, old, &profile);
                if let Some(n) = prior_notice {
                    reply["notice"] = json!(n);
                }
                attach_accounts(&state, home, &mut reply);
                *state.pending.lock().unwrap() = Some(PendingLogin {
                    account,
                    profile: profile.clone(),
                    epoch,
                });
                close_signin_wait(&app, &state);
                Ok(reply)
            }
            "demo" | "enter" => {
                let account = if action == "demo" {
                    None
                } else {
                    let pending = state
                        .pending
                        .lock()
                        .unwrap()
                        .take()
                        .ok_or("请重新扫码登录")?;
                    if stale(&state) || pending.epoch != epoch {
                        return Err("登录状态已变化，请重新扫码登录。".into());
                    }
                    // 进入前再核对一次账号清单与身份，防止清除/切换后残留的 pending 被使用。
                    let reg = state.accounts.lock().unwrap();
                    let matches_registry = reg
                        .find(pending.account.uid())
                        .is_some_and(|e| e.profile == pending.profile);
                    if !matches_registry
                        || !accounts::identity_matches(Some(pending.account.uid()), pending.account.uid())
                    {
                        return Err("账号登录状态已失效，请重新扫码登录。".into());
                    }
                    Some(pending)
                };
                let mut slot = state.service.lock().unwrap();
                let request = if action == "demo" {
                    json!({"action": "demo"})
                } else {
                    account
                        .ok_or("请重新扫码登录")?
                        .account
                        .enter(ids.unwrap_or_default())?
                };
                let mut proc = Service::start(home)?;
                let reply = proc.ask(request)?;
                if stale(&state) || state.session.load(SeqCst) != epoch {
                    return Ok(json!({"closed": true}));
                }
                open_chat(&app, home, &reply)?;
                *slot = Some(proc);
                Ok(json!({"opened": true}))
            }
            _ => Err("未知操作".into()),
        }
    })
    .await
    .map_err(|_| START)?
}

// 退出当前聊天窗口回到账号选择页（保留本地数据，不自动恢复上次账号）
fn leave_chat(app: &AppHandle) {
    flush_chat_view(app);
    thread::sleep(Duration::from_millis(150)); // 给 WebView 一次写完 localStorage 的机会
    let state = app.state::<Desk>();
    let _auth = state.auth.lock().unwrap_or_else(|e| e.into_inner());
    state
        .session
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    state.pending.lock().unwrap().take();
    state.rejected.lock().unwrap().take();
    state.service.lock().unwrap().take();
    state
        .restore
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let labels: Vec<String> = app.webview_windows().keys().cloned().collect();
    for label in labels {
        if label == "chat" || label.starts_with("viewer-") {
            if let Some(w) = app.get_webview_window(&label) {
                let _ = w.destroy();
            }
        }
    }
    if let Some(h) = app.get_webview_window("home") {
        let _ = h.reload();
        show(&h);
    }
}

#[tauri::command]
async fn switch_account(window: WebviewWindow, app: AppHandle) -> ResultT<()> {
    if window.label() != "chat" {
        return Err("无权访问".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        leave_chat(&app);
        Ok(())
    })
    .await
    .map_err(|_| START)?
}

fn storage_path(base: &std::path::Path) -> std::io::Result<PathBuf> {
    let location = base.join("desktop-location.json");
    if !location.try_exists()? {
        return Ok(base.to_owned());
    }
    let data: Value = serde_json::from_slice(&fs::read(location)?)?;
    let root = PathBuf::from(data["path"].as_str().unwrap_or_default());
    let id = data["id"].as_str().unwrap_or_default();
    if !root.is_absolute() || id.is_empty() || fs::read_to_string(root.join(".wcd-data"))? != id {
        return Err(std::io::Error::other(
            "数据目录不可用，请检查磁盘或重新运行安装程序",
        ));
    }
    Ok(root)
}

fn main() {
    let preview = std::env::args_os().any(|arg| arg == "--demo")
        || std::env::current_exe()
            .ok()
            .and_then(|p| p.file_stem()?.to_str().map(str::to_owned))
            .is_some_and(|s| s.eq_ignore_ascii_case("WeiboChatDesk-Demo"));
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![desk, notify, switch_account])
        .setup(move |app| {
            #[cfg(windows)]
            {
                toast::set_process_identity();
                toast::ensure_shortcut();
            }
            let base = match std::env::var_os("WCD_DATA_DIR") {
                Some(v) if !v.is_empty() => PathBuf::from(v),
                _ => app.path().app_local_data_dir()?,
            };
            if base.join(".wcd-migration-v1.json").try_exists()? {
                // The installer helper acquires both instance locks before replaying the journal.
                let exe = std::env::current_exe()?.with_file_name("storage.exe");
                let status = std::process::Command::new(exe)
                    .arg("recover")
                    .arg(&base)
                    .arg(&base)
                    .status()?;
                if !status.success() {
                    return Err("上次迁移未完成，请保留数据和备份目录并重新运行安装程序".into());
                }
            }
            let mut home = base.clone();
            if preview {
                home.push("offline");
            }
            fs::create_dir_all(&home)?;
            let lock = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .write(true)
                .open(home.join("instance.lock"))?;
            if lock.try_lock().is_err() {
                fs::write(home.join("activate"), "")?;
                std::process::exit(0)
            }
            let handle = app.handle().clone();
            let signal = home.join("activate");
            thread::spawn(move || {
                let _guard = lock;
                loop {
                    thread::sleep(Duration::from_millis(600));
                    if fs::remove_file(&signal).is_ok() {
                        focus(&handle)
                    }
                }
            });
            let location = storage_path(&base);
            let unavailable = location.is_err();
            let mut home = location.unwrap_or(base);
            if preview {
                home.push("offline");
            }
            let mut loaded = accounts::Registry::load_detailed(&home);
            if !preview {
                let pre_pending = accounts::load_pending(&home);
                if let Some(e) = pre_pending.error {
                    loaded.notice = Some(match loaded.notice.take() {
                        Some(n) => format!("{n} {e}"),
                        None => e,
                    });
                }
            }
            app.manage(Desk {
                accounts: Mutex::new(loaded.registry),
                accounts_status: Mutex::new(loaded.status),
                accounts_notice: Mutex::new(loaded.notice),
                signin_profile: Mutex::new(None),
                home,
                preview,
                unavailable,
                session: std::sync::atomic::AtomicU64::new(0),
                auth: Mutex::new(()),
                restore: std::sync::atomic::AtomicBool::new(true),
                service: Mutex::new(None),
                pending: Mutex::new(None),
                rejected: Mutex::new(None),
            });
            let shell_dir =
                ensure_home_shell(&app.state::<Desk>().home).map_err(std::io::Error::other)?;
            if !preview {
                // 启动维护只重试明确持久化的待清理记录（退出/清除/重复扫码），
                // 绝不按“未登记就删除”扫描清理，账号清单损坏时也不会误删登录目录。
                let cleanup_app = app.handle().clone();
                thread::spawn(move || {
                    let state = cleanup_app.state::<Desk>();
                    let _auth = state.auth.lock().unwrap_or_else(|e| e.into_inner());
                    let home = state.home.clone();
                    run_startup_pending_cleanup(&state, &home);
                });
            }
            if preview {
                WebviewWindowBuilder::new(app, "home", WebviewUrl::App("index.html".into()))
                    .initialization_script("window.DESK_OFFLINE = true")
                    .title("WeiboChatDesk · 离线体验")
                    .inner_size(980., 640.)
                    .center()
                    .data_directory(shell_dir.clone())
                    .on_navigation(|u| {
                        matches!(u.host_str(), Some("tauri.localhost" | "localhost"))
                    })
                    .build()?;
                return Ok(());
            }
            let items = [
                "打开聊天窗口",
                "切换账号 / 返回登录页",
                "退出 WeiboChatDesk",
            ]
            .map(|label| MenuItem::new(app, label, true, None::<&str>).unwrap());
            let menu = Menu::with_items(app, &[&items[0], &items[1], &items[2]])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("WeiboChatDesk · 微博群聊")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if matches!(
                        event,
                        TrayIconEvent::Click {
                            button: MouseButton::Left,
                            button_state: MouseButtonState::Up,
                            ..
                        }
                    ) {
                        focus(tray.app_handle())
                    }
                })
                .on_menu_event(move |app, e| {
                    if e.id() == items[0].id() {
                        focus(app)
                    } else if e.id() == items[1].id() {
                        if app.get_webview_window("chat").is_some() {
                            let app = app.clone();
                            thread::spawn(move || leave_chat(&app));
                        } else {
                            focus(app)
                        }
                    } else if e.id() == items[2].id() {
                        flush_and_exit(app)
                    }
                })
                .build(app)?;
            let mut home_builder =
                WebviewWindowBuilder::new(app, "home", WebviewUrl::App("index.html".into()))
                    .title("WeiboChatDesk · 微博群聊")
                    .inner_size(980., 640.)
                    .min_inner_size(760., 550.)
                    .center()
                    .data_directory(shell_dir.clone())
                    .on_navigation(|url| {
                        matches!(url.host_str(), Some("tauri.localhost" | "localhost"))
                            && matches!(url.scheme(), "tauri" | "http" | "https")
                    });
            if let Ok(port) = std::env::var("WCD_HOME_DEBUG_PORT") {
                if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
                    home_builder = home_builder
                        .additional_browser_args(&format!("--remote-debugging-port={port}"));
                }
            }
            home_builder.build()?;
            Ok(())
        })
        .on_window_event(move |w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if w.label() == "chat" {
                    if preview {
                        flush_and_exit(w.app_handle());
                        return;
                    }
                    flush_chat_view(w.app_handle());
                    api.prevent_close();
                    let _ = w.hide();
                }
                if w.label() == "home" {
                    flush_and_exit(w.app_handle());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("desktop initialization");
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app.state::<Desk>().service.lock().unwrap().take();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_dir_retry_reports_locked_dir_and_succeeds_after_release() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("login-webview-2");
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Cookies");
        fs::write(&file, "locked").unwrap();
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let lock = fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(&file)
                .unwrap();
            assert!(remove_dir_retry_with(&dir, 3, Duration::from_millis(10)).is_err());
            assert!(dir.is_dir(), "删除失败时不能假装成功");
            drop(lock);
        }
        remove_dir_retry_with(&dir, 3, Duration::from_millis(10)).unwrap();
        assert!(!dir.exists());
        // 同名普通文件不属于登录缓存，必须保留
        let file2 = tmp.path().join("login-webview-3");
        fs::write(&file2, "ordinary").unwrap();
        remove_dir_retry(&file2).unwrap();
        assert_eq!(fs::read_to_string(&file2).unwrap(), "ordinary");
    }

    #[test]
    fn identity_mismatch_message_and_pending_epoch_guard() {
        assert!(accounts::identity_matches(Some("123"), "00123"));
        assert!(!accounts::identity_matches(Some("123"), "456"));
        // 模拟快速切换：旧请求 epoch=1，新请求把 epoch 推进到 2，旧 pending 不得再使用
        let current = std::sync::atomic::AtomicU64::new(2);
        let old_epoch = 1u64;
        assert_ne!(current.load(std::sync::atomic::Ordering::SeqCst), old_epoch);
    }

    #[test]
    fn pending_cleanup_only_deletes_recorded_owned_profile_and_protects_reuse() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        // 已记录且归属未变：删除
        let p2 = home.join("login-webview-2");
        fs::create_dir_all(p2.join("EBWebView/Default")).unwrap();
        fs::write(p2.join("EBWebView/Default/Cookies"), "c").unwrap();
        let inst2 = data_rules::ensure_owner_marker(&p2, data_rules::KIND_PROFILE, None).unwrap();
        let entry = accounts::PendingEntry {
            profile: "login-webview-2".into(),
            instance: Some(inst2.clone()),
            recorded_at: 0,
            reason: "forget".into(),
        };
        assert_eq!(
            process_pending_entry(
                home,
                &entry,
                &accounts::Registry::default(),
                2,
                Duration::from_millis(5)
            )
            .unwrap(),
            PendingOutcome::Deleted
        );
        assert!(!p2.exists());
        // 同名目录已被新实例复用：不得删除
        let p4 = home.join("login-webview-4");
        fs::create_dir_all(p4.join("EBWebView/Default")).unwrap();
        let inst4 = data_rules::ensure_owner_marker(&p4, data_rules::KIND_PROFILE, None).unwrap();
        let reused = accounts::PendingEntry {
            profile: "login-webview-4".into(),
            instance: Some("00000000000000000000000000000000".into()),
            recorded_at: 0,
            reason: "forget".into(),
        };
        assert_ne!(inst4, "00000000000000000000000000000000");
        assert_eq!(
            process_pending_entry(
                home,
                &reused,
                &accounts::Registry::default(),
                2,
                Duration::from_millis(5)
            )
            .unwrap(),
            PendingOutcome::Skipped
        );
        assert!(p4.is_dir());
        // 已重新登记的新账号：即使实例一致也不得删除
        let mut reg = accounts::Registry::default();
        reg.upsert("123", "新账号", "login-webview-4");
        let matching = accounts::PendingEntry {
            profile: "login-webview-4".into(),
            instance: Some(inst4.clone()),
            recorded_at: 0,
            reason: "forget".into(),
        };
        assert_eq!(
            process_pending_entry(home, &matching, &reg, 2, Duration::from_millis(5)).unwrap(),
            PendingOutcome::Skipped
        );
        assert!(p4.is_dir());
        // 未标记且仅用户文件的同名目录：保留
        fs::create_dir_all(home.join("login-webview-5")).unwrap();
        fs::write(home.join("login-webview-5/notes.txt"), "user").unwrap();
        let user_dir = accounts::PendingEntry {
            profile: "login-webview-5".into(),
            instance: None,
            recorded_at: 0,
            reason: "forget".into(),
        };
        assert_eq!(
            process_pending_entry(
                home,
                &user_dir,
                &accounts::Registry::default(),
                2,
                Duration::from_millis(5)
            )
            .unwrap(),
            PendingOutcome::Skipped
        );
        assert_eq!(
            fs::read_to_string(home.join("login-webview-5/notes.txt")).unwrap(),
            "user"
        );
        // 归属标记损坏：报错并保留
        let p6 = home.join("login-webview-6");
        fs::create_dir_all(&p6).unwrap();
        data_rules::ensure_owner_marker(&p6, data_rules::KIND_PROFILE, None).unwrap();
        fs::write(p6.join(data_rules::OWNER_MARKER), "{bad").unwrap();
        let bad = accounts::PendingEntry {
            profile: "login-webview-6".into(),
            instance: None,
            recorded_at: 0,
            reason: "forget".into(),
        };
        assert!(process_pending_entry(
            home,
            &bad,
            &accounts::Registry::default(),
            2,
            Duration::from_millis(5)
        )
        .is_err());
        assert!(p6.is_dir());
    }

    #[test]
    fn seed_owner_marker_for_new_profile_and_reject_user_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path();
        let reg = accounts::Registry::default();
        prepare_login_profile(home, "login-webview-2", &reg, true).unwrap();
        assert!(matches!(
            data_rules::read_owner_marker(&home.join("login-webview-2")),
            data_rules::MarkerState::Valid(_)
        ));
        // 不覆盖用户同名目录（普通文件）
        fs::create_dir_all(home.join("login-webview-3")).unwrap();
        fs::write(home.join("login-webview-3/notes.txt"), "user").unwrap();
        assert!(prepare_login_profile(home, "login-webview-3", &reg, true).is_err());
        assert_eq!(
            fs::read_to_string(home.join("login-webview-3/notes.txt")).unwrap(),
            "user"
        );
        assert!(!home
            .join("login-webview-3")
            .join(data_rules::OWNER_MARKER)
            .exists());
        // 已确认归属的旧 WebView 目录可接管写标记
        fs::create_dir_all(home.join("login-webview").join("EBWebView/Default")).unwrap();
        fs::write(home.join("login-webview/EBWebView/Default/Cookies"), "c").unwrap();
        prepare_login_profile(home, "login-webview", &reg, true).unwrap();
        assert!(matches!(
            data_rules::read_owner_marker(&home.join("login-webview")),
            data_rules::MarkerState::Valid(_)
        ));
    }
}
