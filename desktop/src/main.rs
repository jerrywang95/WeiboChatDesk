#![windows_subsystem = "windows"]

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
struct Desk {
    home: PathBuf,
    service: Mutex<Option<Service>>,
    rejected: Mutex<Option<String>>,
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
        let mut py = root.join("runtime/python.exe");
        if !py.is_file() && cfg!(debug_assertions) {
            root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .parent()
                .unwrap()
                .to_owned();
            py = root.join(".venv/Scripts/python.exe");
        }
        let mut cmd = Command::new(py);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut child = cmd
            .args(["-I", "-B", "-u", "-X", "utf8"])
            .arg(root.join("desktop/service.py"))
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
fn signin(app: &AppHandle, home: &PathBuf) -> ResultT<WebviewWindow> {
    if let Some(w) = app.get_webview_window("signin") {
        show(&w);
        return Ok(w);
    }
    WebviewWindowBuilder::new(app, "signin", WebviewUrl::External(SIGNIN.parse().unwrap()))
        .title("微博官方登录 · 请使用微博 App 扫码")
        .inner_size(940., 710.)
        .min_inner_size(540., 540.)
        .center()
        .data_directory(home.join("login-webview"))
        .on_navigation(official)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()
        .map_err(|_| "无法打开微博登录窗口，请检查 WebView2。".into())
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
    let window = WebviewWindowBuilder::new(app, "chat", WebviewUrl::External(url))
        .data_directory(home.join(profile).join("webview"))
        .title(if profile == "preview" {
            "WeiboChatDesk · 离线体验"
        } else {
            "WeiboChatDesk"
        })
        .inner_size(1280., 820.)
        .min_inner_size(780., 540.)
        .center()
        .on_navigation(move |u| u.origin() == origin)
        .on_new_window(|url, _| {
            #[cfg(windows)]
            if matches!(url.scheme(), "http" | "https")
                && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            {
                let _ = Command::new("explorer.exe").arg(url.as_str()).spawn();
            }
            NewWindowResponse::Deny
        })
        .build()
        .map_err(|_| "无法打开聊天窗口。")?;
    show(&window);
    if let Some(w) = app.get_webview_window("home") {
        let _ = w.hide();
    }
    Ok(())
}

#[tauri::command]
async fn desk(window: WebviewWindow, action: String, ids: Option<Vec<String>>) -> ResultT<Value> {
    if window.label() != "home" {
        return Err("无权访问".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desk>();
        let home = &state.home;
        if home.ends_with("offline") && !matches!(action.as_str(), "demo" | "cancel") {
            return Err("离线体验不支持登录".into());
        }
        if app.get_webview_window("chat").is_some() {
            focus(&app);
            return Ok(json!({}));
        }
        match action.as_str() {
            "login" => {
                state.rejected.lock().unwrap().take();
                signin(&app, home)?;
                Ok(json!({}))
            }
            "cancel" => {
                if let Some(w) = app.get_webview_window("signin") {
                    let _ = w.destroy();
                }
                state.service.lock().unwrap().take();
                Ok(json!({}))
            }
            "forget" => {
                let w = signin(&app, home)?;
                w.clear_all_browsing_data()
                    .map_err(|_| "清除登录状态失败")?;
                w.destroy().map_err(|_| START)?;
                state.service.lock().unwrap().take();
                Ok(json!({}))
            }
            "poll" => {
                let Some(w) = app.get_webview_window("signin") else {
                    return Ok(json!({"closed":true}));
                };
                let cookies = w
                    .cookies_for_url("https://api.weibo.com/".parse().unwrap())
                    .map_err(|_| "无法读取本应用的微博登录状态")?;
                if !cookies
                    .iter()
                    .any(|c| c.name() == "SUB" && !c.value().is_empty())
                {
                    return Ok(json!({"waiting":true}));
                }
                let cookie = cookies
                    .iter()
                    .filter(|c| !c.value().contains(['\r', '\n', ';']))
                    .map(|c| format!("{}={}", c.name(), c.value()))
                    .collect::<Vec<_>>()
                    .join("; ");
                if state.rejected.lock().unwrap().as_ref() == Some(&cookie) {
                    return Ok(json!({"waiting":true}));
                }
                let mut proc = Service::start(home)?;
                let reply = proc.ask(json!({"action":"identify","cookie":cookie}))?;
                if reply["waiting"] == true {
                    *state.rejected.lock().unwrap() = Some(cookie);
                    return Ok(reply);
                }
                if app.get_webview_window("signin").is_none() {
                    return Ok(json!({"closed":true}));
                }
                *state.service.lock().unwrap() = Some(proc);
                let _ = w.destroy();
                Ok(reply)
            }
            "demo" | "enter" => {
                let mut slot = state.service.lock().unwrap();
                let mut proc = if action == "demo" {
                    Service::start(home)?
                } else {
                    slot.take().ok_or("请重新扫码登录")?
                };
                let reply = proc.ask(json!({"action":action,"ids":ids}))?;
                open_chat(&app, home, &reply)?;
                *slot = Some(proc);
                Ok(json!({"opened":true}))
            }
            _ => Err("未知操作".into()),
        }
    })
    .await
    .map_err(|_| START)?
}

fn main() {
    let preview = std::env::args_os().any(|arg| arg == "--demo")
        || std::env::current_exe()
            .ok()
            .and_then(|p| p.file_stem()?.to_str().map(str::to_owned))
            .is_some_and(|s| s.eq_ignore_ascii_case("WeiboChatDesk-Demo"));
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![desk])
        .setup(move |app| {
            let mut home = app.path().app_local_data_dir()?;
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
            app.manage(Desk {
                home,
                service: Mutex::new(None),
                rejected: Mutex::new(None),
            });
            if preview {
                WebviewWindowBuilder::new(app, "home", WebviewUrl::App("index.html".into()))
                    .initialization_script("window.DESK_OFFLINE = true")
                    .title("WeiboChatDesk · 离线体验")
                    .inner_size(980., 640.)
                    .center()
                    .data_directory(app.state::<Desk>().home.join("shell"))
                    .on_navigation(|u| {
                        matches!(u.host_str(), Some("tauri.localhost" | "localhost"))
                    })
                    .build()?;
                return Ok(());
            }
            let items = ["打开聊天窗口", "返回登录页", "退出 WeiboChatDesk"]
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
                        if let Some(w) = app.get_webview_window("chat") {
                            let _ = w.destroy();
                            let app = app.clone();
                            thread::spawn(move || {
                                app.state::<Desk>().service.lock().unwrap().take();
                                if let Some(w) = app.get_webview_window("home") {
                                    let _ = w.reload();
                                    show(&w)
                                }
                            });
                        } else {
                            focus(app)
                        }
                    } else if e.id() == items[2].id() {
                        app.exit(0)
                    }
                })
                .build(app)?;
            WebviewWindowBuilder::new(app, "home", WebviewUrl::App("index.html".into()))
                .title("WeiboChatDesk · 微博群聊")
                .inner_size(980., 640.)
                .min_inner_size(760., 550.)
                .center()
                .on_navigation(|url| {
                    matches!(url.host_str(), Some("tauri.localhost" | "localhost"))
                        && matches!(url.scheme(), "tauri" | "http" | "https")
                })
                .build()?;
            Ok(())
        })
        .on_window_event(move |w, e| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                if w.label() == "chat" {
                    if preview {
                        w.app_handle().exit(0);
                        return;
                    }
                    api.prevent_close();
                    let _ = w.hide();
                }
                if w.label() == "home" {
                    w.app_handle().exit(0)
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
