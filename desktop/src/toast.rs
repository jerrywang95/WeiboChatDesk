//! Windows toast notifications and AppUserModelID registration.
//!
//! Unpackaged Win32 apps can only raise toast notifications when a Start Menu
//! shortcut carrying `System.AppUserModel.ID` points at the executable, so the
//! shell keeps that shortcut in sync on startup (the installer shortcut does
//! not carry the property).
#![cfg(windows)]

use std::path::PathBuf;
use std::sync::Mutex;
use tauri::Manager;
use windows::core::{IInspectable, Interface, HSTRING, PCWSTR};
use windows::Data::Xml::Dom::XmlDocument;
use windows::Foundation::TypedEventHandler;
use windows::Win32::Foundation::PROPERTYKEY;
use windows::Win32::System::Com::StructuredStorage::{
    PropVariantClear, PROPVARIANT, PROPVARIANT_0_0,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemAlloc, IPersistFile, CLSCTX_INPROC_SERVER,
    COINIT_APARTMENTTHREADED, STGM_READWRITE,
};
use windows::Win32::System::Variant::VT_LPWSTR;
use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;
use windows::Win32::UI::Shell::{IShellLinkW, SetCurrentProcessExplicitAppUserModelID, ShellLink};
use windows::UI::Notifications::{ToastNotification, ToastNotificationManager};

pub const APP_ID: &str = "app.weibochatdesk.desktop";

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn toast_xml(title: &str, body: &str) -> String {
    format!(
        "<toast duration=\"short\"><visual><binding template=\"ToastText02\"><text id=\"1\">{}</text><text id=\"2\">{}</text></binding></visual></toast>",
        escape_xml(title),
        escape_xml(body)
    )
}

static ALIVE: Mutex<Vec<ToastNotification>> = Mutex::new(Vec::new());

/// Give the process a stable AppUserModelID before any window is created.
pub fn set_process_identity() {
    let id = wide(APP_ID);
    unsafe {
        let _ = SetCurrentProcessExplicitAppUserModelID(PCWSTR(id.as_ptr()));
    }
}

/// Make sure the Start Menu shortcut carries our AppUserModelID.
pub fn ensure_shortcut() {
    let Some(appdata) = std::env::var_os("APPDATA") else {
        return;
    };
    let lnk =
        PathBuf::from(appdata).join("Microsoft\\Windows\\Start Menu\\Programs\\WeiboChatDesk.lnk");
    let _ = std::thread::Builder::new()
        .name("aumid".into())
        .spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let _ = write_shortcut(&lnk);
        });
}

unsafe fn write_shortcut(lnk: &PathBuf) -> windows::core::Result<()> {
    let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER)?;
    let file: IPersistFile = link.cast()?;
    let lnk_w = wide(&lnk.to_string_lossy());
    let loaded = file.Load(PCWSTR(lnk_w.as_ptr()), STGM_READWRITE).is_ok();
    if !loaded {
        if let Ok(exe) = std::env::current_exe() {
            let exe_w = wide(&exe.to_string_lossy());
            let _ = link.SetPath(PCWSTR(exe_w.as_ptr()));
            if let Some(dir) = exe.parent() {
                let dir_w = wide(&dir.to_string_lossy());
                let _ = link.SetWorkingDirectory(PCWSTR(dir_w.as_ptr()));
            }
            let _ = link.SetIconLocation(PCWSTR(exe_w.as_ptr()), 0);
            let desc = wide("WeiboChatDesk 微博群聊");
            let _ = link.SetDescription(PCWSTR(desc.as_ptr()));
        }
    }
    let store: IPropertyStore = link.cast()?;
    let key = PROPERTYKEY {
        fmtid: windows::core::GUID::from_u128(0x9F4C2855_9F79_4B39_A8D0_E1D42DE1D5F3),
        pid: 5,
    };
    // The property store takes ownership of LPWSTR values, so the string has to
    // come from the COM task allocator (a Rust buffer would corrupt the heap).
    let appid = wide(APP_ID);
    let raw = CoTaskMemAlloc(appid.len() * 2) as *mut u16;
    if raw.is_null() {
        return Err(windows::core::Error::from(
            windows::Win32::Foundation::E_OUTOFMEMORY,
        ));
    }
    std::ptr::copy_nonoverlapping(appid.as_ptr(), raw, appid.len());
    let mut variant = PROPVARIANT::default();
    let mut inner = PROPVARIANT_0_0::default();
    inner.vt = VT_LPWSTR;
    inner.Anonymous.pwszVal = windows::core::PWSTR(raw);
    variant.Anonymous.Anonymous = std::mem::ManuallyDrop::new(inner);
    let result = (|| -> windows::core::Result<()> {
        store.SetValue(&key, &variant)?;
        store.Commit()?;
        file.Save(PCWSTR(lnk_w.as_ptr()), true)?;
        Ok(())
    })();
    let _ = PropVariantClear(&mut variant);
    result
}

/// Show a native toast; clicking it focuses the chat window and calls back into
/// the page (`window.__wcdNotifyClick(id)`).
pub fn show(app: &tauri::AppHandle, title: &str, body: &str, id: i64) {
    let doc = match XmlDocument::new() {
        Ok(d) => d,
        Err(_) => return,
    };
    if doc.LoadXml(&HSTRING::from(toast_xml(title, body))).is_err() {
        return;
    }
    let toast = match ToastNotification::CreateToastNotification(&doc) {
        Ok(t) => t,
        Err(_) => return,
    };
    let handle = app.clone();
    let handler = TypedEventHandler::<ToastNotification, IInspectable>::new(move |_, _| {
        let app = handle.clone();
        let inner = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(w) = inner.get_webview_window("chat") {
                let _ = w.show();
                let _ = w.unminimize();
                let _ = w.set_focus();
                let _ = w.eval(&format!(
                    "window.__wcdNotifyClick && window.__wcdNotifyClick({id})"
                ));
            }
        });
        Ok(())
    });
    if toast.Activated(&handler).is_err() {
        return;
    }
    if let Ok(notifier) =
        ToastNotificationManager::CreateToastNotifierWithId(&HSTRING::from(APP_ID))
    {
        let _ = notifier.Show(&toast);
    }
    if let Ok(mut alive) = ALIVE.lock() {
        if alive.len() >= 16 {
            alive.remove(0);
        }
        alive.push(toast);
    }
}
