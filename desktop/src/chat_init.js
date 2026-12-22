// Injected into the chat WebView before any page script runs.
// WebView2 always denies the Web Notification permission prompt, so the desktop
// build bridges `new Notification(...)` to native Windows toast notifications
// shown by the Rust shell (`notify` command) and routes toast clicks back into
// the page (`window.__wcdNotifyClick`).
(function () {
  if (window.__WCD_DESKTOP__) return;
  try { Object.defineProperty(window, "__WCD_DESKTOP__", { value: true }); } catch (e) { window.__WCD_DESKTOP__ = true; }
  var seq = 0, live = new Map();
  function invoke(cmd, args) {
    var t = window.__TAURI__;
    if (t && t.core && typeof t.core.invoke === "function") return t.core.invoke(cmd, args);
    var i = window.__TAURI_INTERNALS__;
    if (i && typeof i.invoke === "function") return i.invoke(cmd, args);
    return Promise.reject(new Error("desktop bridge unavailable"));
  }
  function DesktopNotification(title, options) {
    options = options || {};
    this.title = String(title || "");
    this.body = options.body == null ? "" : String(options.body);
    this.tag = options.tag == null ? "" : String(options.tag);
    this.silent = !!options.silent;
    this.onclick = null; this.onclose = null; this.onerror = null; this.onshow = null;
    this.id = ++seq;
    live.set(this.id, this);
    try { invoke("notify", { title: this.title, body: this.body, id: this.id }).catch(function () {}); } catch (e) {}
  }
  DesktopNotification.prototype.close = function () { live.delete(this.id); };
  Object.defineProperty(DesktopNotification, "permission", {
    get: function () { return "granted"; }, configurable: true,
  });
  DesktopNotification.requestPermission = function (cb) {
    if (typeof cb === "function") { try { cb("granted"); } catch (e) {} }
    return Promise.resolve("granted");
  };
  try {
    Object.defineProperty(window, "Notification", {
      value: DesktopNotification, configurable: true, writable: true,
    });
  } catch (e) {
    try { window.Notification = DesktopNotification; } catch (e2) {}
  }
  window.__wcdNotifyClick = function (id) {
    var n = live.get(id);
    if (!n) return;
    live.delete(id);
    try {
      if (typeof n.onclick === "function") n.onclick.call(n, { target: n, preventDefault: function () {} });
    } catch (e) {}
  };
  // WebView2 never reports the page as hidden when the Tauri window is
  // minimized or hidden to the tray; the Rust shell pushes that state here so
  // `document.hidden` (the notification gate) behaves like a browser tab.
  var nativeHidden = false;
  try {
    Object.defineProperty(document, "hidden", {
      get: function () { return nativeHidden; }, configurable: true,
    });
  } catch (e) {}
  try {
    Object.defineProperty(document, "visibilityState", {
      get: function () { return nativeHidden ? "hidden" : "visible"; }, configurable: true,
    });
  } catch (e) {}
  window.__wcdSetNativeHidden = function (hidden) {
    hidden = !!hidden;
    if (hidden === nativeHidden) return;
    nativeHidden = hidden;
    try { document.dispatchEvent(new Event("visibilitychange")); } catch (e) {}
  };
  // 桌面版专用：关闭当前聊天窗口，回到账号选择页（支持多账号切换）。
  window.__wcdDeskSwitchAccount = function () { return invoke("switch_account"); };
})();
