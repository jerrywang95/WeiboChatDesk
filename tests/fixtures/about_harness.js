/* 关于与更新浏览器夹具（离线 headless Chromium）
 * ------------------------------------------------------------
 * 在 frontend/app.js 之前加载，拦截 /api/*；不联网、不碰真实配置。
 * 用例通过 ?s=<scenario> 选择，结果写入 <pre id="about-result">。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "update";
  var calls = [];

  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return {
      ok: st >= 200 && st < 300, status: st,
      json: function () { return Promise.resolve(clone(obj)); },
    };
  }
  var VERSION = { version: "0.2.0", tag: "v0.2.0", commit: "daea693eae3ab74caed5fe1ea3d5cd5df522122f",
                  built_at: "2026-12-05T08:40:00", source: "release" };
  var RELEASE = {
    ok: true, current: "0.2.0", dev: false, update_available: true,
    checked_at: Math.floor(Date.now() / 1000),
    release_url: "https://example.com/releases/tag/v0.3.0",
    latest: {
      version: "0.3.0", tag: "v0.3.0", name: "WeiboChatDesk v0.3.0",
      notes: "- 新增升级助手\n- 修复示例问题", published_at: "2026-12-06T10:00:00Z",
      page_url: "https://example.com/releases/tag/v0.3.0",
      download_url: "https://example.com/WeiboChatDesk-share-0.3.0.zip",
      download_name: "WeiboChatDesk-share-0.3.0.zip",
    },
  };

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) {
      return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
    }
    calls.push(u);
    if (u.indexOf("/api/update/check") === 0) {
      if (SC === "error") {
        return Promise.resolve(jsonResp({ ok: false, error: "检查更新失败：OSError: no network",
                                          current: "0.2.0", release_url: RELEASE.release_url }));
      }
      if (SC === "demo") {
        return Promise.resolve(jsonResp({
          ok: true, demo: true, current: "0.2.0", dev: false, update_available: false,
          release_url: RELEASE.release_url, note: "演示模式不联网，只显示本机版本信息。",
          cached: true, checked_at: null,
        }));
      }
      if (SC === "legacyRust") {
        return Promise.resolve(jsonResp({ ok:true, current:"0.2.0", latest:"0.6.4",
          update_available:true, note:"桌面更新", checked_at:1800000000000,
          release_url: "https://github.com/jerrywang95/WeiboChatDesk/releases/tag/v0.6.4" }));
      }
      if (SC === "noupdate") {
        return Promise.resolve(jsonResp(Object.assign({}, RELEASE, {
          update_available: false,
          latest: Object.assign({}, RELEASE.latest, { version: "0.2.0", tag: "v0.2.0" }),
        })));
      }
      return Promise.resolve(jsonResp(RELEASE));
    }
    if (u.indexOf("/api/bootstrap") === 0) {
      return Promise.resolve(jsonResp({
        groups: [{ gid: 111, name: "群A", preview: "", last_ts: 0, unread: 0, total: 0 }],
        read: {}, owners: {}, admins: {}, guests: {}, ai: null,
        send: { enabled: false }, live: { connected: false, state: "idle" },
        version: VERSION, update: null,
      }));
    }
    if (u.indexOf("/api/messages") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/profiles") === 0) {
      return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
    }
    if (u.indexOf("/api/status") === 0) {
      return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
    }
    return Promise.resolve(jsonResp({}));
  };

  function FakeWS() { this.readyState = 1; this.url = ""; }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", "111");
    localStorage.setItem("wcd.compact", "0");
  } catch (e) {}

  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function until(fn, ms) {
    var end = Date.now() + (ms || 4000);
    return new Promise(function (resolve, reject) {
      (function tick() {
        var v = null;
        try { v = fn(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (Date.now() > end) return reject(new Error("等待超时"));
        setTimeout(tick, 40);
      })();
    });
  }
  function txt(n) { return n ? String(n.textContent || "").replace(/\s+/g, " ").trim() : ""; }
  var $ = function (id) { return document.getElementById(id); };

  function snap() {
    return {
      open: !!($("about-dialog") && $("about-dialog").open),
      sideVersion: txt($("about-version")),
      current: txt($("about-current")),
      commit: txt($("about-commit")),
      source: txt($("about-source")),
      status: txt($("about-status")),
      latestVisible: !!($("about-latest") && !$("about-latest").classList.contains("hidden")),
      latestVersion: txt($("about-latest-version")),
      latestDate: txt($("about-latest-date")),
      download: $("about-download") ? $("about-download").getAttribute("href") : "",
      downloadText: txt($("about-download")),
      dotVisible: !!($("about-dot") && !$("about-dot").classList.contains("hidden")),
      notesVisible: !!($("about-notes") && !$("about-notes").classList.contains("hidden")),
      notes: txt($("about-notes")),
      notesBtn: txt($("about-notes-btn")),
      checked: txt($("about-checked")),
      page: $("about-page") ? $("about-page").getAttribute("href") : "",
    };
  }
  function updateCalls() {
    return calls.filter(function (u) { return u.indexOf("/api/update/check") === 0; });
  }

  async function bootReady() {
    await until(function () {
      return document.querySelectorAll("#group-list .group-item").length >= 1
        && $("btn-about") && txt($("about-version")) !== "—";
    }, 9000);
    await wait(120);
  }

  var SCEN = {};

  SCEN.update = async function () {
    await bootReady();
    var before = snap();
    $("btn-about").click();
    await until(function () { return snap().open; }, 3000);
    await until(function () { return snap().latestVisible && /发现新版本/.test(snap().status); }, 4000);
    var opened = snap();
    $("about-notes-btn").click();
    await wait(80);
    var notes = snap();
    $("about-notes-btn").click();
    await wait(80);
    var closedNotes = snap();
    $("about-ok").click();
    await wait(80);
    var afterClose = snap();
    return { before: before, opened: opened, notes: notes,
             closedNotes: closedNotes, afterClose: afterClose,
             calls: updateCalls() };
  };

  SCEN.legacyRust = SCEN.update;
  SCEN.noupdate = async function () {
    await bootReady();
    $("btn-about").click();
    await until(function () { return snap().open; }, 3000);
    await until(function () { return /已是最新|最新版本/.test(snap().status); }, 4000);
    await wait(80);
    return { snap: snap(), calls: updateCalls() };
  };

  SCEN.error = async function () {
    await bootReady();
    $("btn-about").click();
    await until(function () { return snap().open; }, 3000);
    await until(function () { return /OSError|失败/.test(snap().status); }, 4000);
    await wait(80);
    return { snap: snap(), calls: updateCalls() };
  };

  SCEN.manual = async function () {
    await bootReady();
    $("btn-about").click();
    await until(function () { return snap().open; }, 3000);
    await until(function () { return snap().latestVisible && !$("about-check").disabled; }, 4000);
    $("about-check").click();
    await until(function () { return /force=1/.test(updateCalls().join(",")); }, 3000);
    await wait(150);
    return { snap: snap(), calls: updateCalls() };
  };

  SCEN.demo = async function () {
    await bootReady();
    $("btn-about").click();
    await until(function () { return snap().open && /演示模式/.test(snap().status); }, 4000);
    await wait(80);
    return { snap: snap(), calls: updateCalls() };
  };

  var RES = { scenario: SC, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("about-result");
    if (!pre) {
      pre = document.createElement("pre");
      pre.id = "about-result";
      document.body.appendChild(pre);
    }
    pre.textContent = JSON.stringify(RES);
  }
  window.addEventListener("error", function (e) {
    RES.errors.push(String((e && e.message) || e));
    put();
  });
  window.addEventListener("unhandledrejection", function (e) {
    RES.errors.push("rejection: " + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason));
    put();
  });

  (async function () {
    try {
      var fn = SCEN[SC];
      if (!fn) throw new Error("未知用例: " + SC);
      RES.data = await fn();
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
  })();
})();
