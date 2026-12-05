/* 「监控群设置」浏览器夹具（离线 headless Chromium）
 * ------------------------------------------------------------------
 * 在 frontend/app.js 之前加载，拦截 /api/*；不连微博、不碰真实数据库。
 * 用例通过 ?s=<scenario> 选择，结果写入 <pre id="gs-result">。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  var G1 = 111, G2 = 222, STALE = 999;
  var calls = [];

  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return {
      ok: st >= 200 && st < 300, status: st,
      json: function () { return Promise.resolve(clone(obj)); },
    };
  }

  function payload(over) {
    var d = {
      demo: false, ok: true, can_edit: true, config_exists: true, config_ok: true,
      current: [{ gid: G1, name: "左群" }],
      pending: [{ gid: G1, name: "左群" }],
      pending_restart: false,
      joined: [
        { gid: G1, name: "左群", member_count: 3 },
        { gid: G2, name: "右群", member_count: 5 },
      ],
      revision: "r1", restart_required: true,
    };
    for (var k in (over || {})) d[k] = over[k];
    return d;
  }

  var GET_N = 0, POST_N = 0;
  function handleGet() {
    GET_N += 1;
    calls.push("GET");
    if (SC === "loadFail" && GET_N === 1) {
      return Promise.resolve(jsonResp({ error: "读取失败（测试网络错误）", code: "network" }, 502));
    }
    if (SC === "loadFail") {
      return Promise.resolve(jsonResp(payload({ revision: "r2" })));
    }
    if (SC === "empty") {
      return Promise.resolve(jsonResp(payload({
        joined: [], can_edit: false,
        message: "没有查到已加入的群。请确认这个账号确实加入过群聊。",
      })));
    }
    if (SC === "missing") {
      return Promise.resolve(jsonResp(payload({
        pending: [{ gid: G1, name: "左群" }, { gid: STALE, name: "已退出的群" }],
        pending_restart: true,
      })));
    }
    if (SC === "race" && GET_N === 1) {
      return new Promise(function (resolve) {
        setTimeout(function () {
          resolve(jsonResp(payload({
            joined: [{ gid: G1, name: "左群" }],
            revision: "old-rev",
          })));
        }, 900);
      });
    }
    if (SC === "race") {
      return Promise.resolve(jsonResp(payload({
        current: [{ gid: G2, name: "右群" }],
        pending: [{ gid: G2, name: "右群" }],
        joined: [{ gid: G2, name: "右群", member_count: 5 }],
        revision: "r2",
      })));
    }
    if (SC === "save" && GET_N >= 2) {
      return Promise.resolve(jsonResp(payload({
        pending: [{ gid: G1, name: "左群" }, { gid: G2, name: "右群" }],
        pending_restart: true, revision: "r2",
      })));
    }
    return Promise.resolve(jsonResp(payload()));
  }

  function handlePost(opts) {
    POST_N += 1;
    var body = null;
    try { body = JSON.parse((opts && opts.body) || "{}"); } catch (e) {}
    calls.push({ post: body });
    if (SC === "loadFail") {
      return Promise.resolve(jsonResp({ error: "保存失败（测试）", code: "network" }, 502));
    }
    var done = payload({
      current: [{ gid: G1, name: "左群" }],
      pending: [{ gid: G1, name: "左群" }, { gid: G2, name: "右群" }],
      pending_restart: true, revision: "r2",
      saved: true, written: true,
      message: "已保存。重启服务后生效：当前页面仍在用原来的群。",
    });
    if (SC === "save") {
      return new Promise(function (resolve) {
        setTimeout(function () { resolve(jsonResp(done)); }, 600);
      });
    }
    return Promise.resolve(jsonResp(done));
  }

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) {
      return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
    }
    var method = ((opts && opts.method) || "GET").toUpperCase();
    if (u.indexOf("/api/groups/settings") === 0) {
      return method === "POST" ? handlePost(opts) : handleGet();
    }
    if (u.indexOf("/api/bootstrap") === 0) {
      var base = new Date(2026, 10, 20, 10, 0, 0).getTime();
      return Promise.resolve(jsonResp({
        groups: [
          { gid: G1, name: "左群", preview: "", last_ts: base, unread: 0, total: 0, member_count: 3 },
          { gid: G2, name: "右群", preview: "", last_ts: base, unread: 0, total: 0, member_count: 5 },
        ],
        read: {}, owners: {}, ai: null, send: { enabled: false },
        live: { connected: false, state: "idle" },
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

  function FakeWS() {
    this.readyState = 1;
    this.url = "";
  }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", String(G1));
    localStorage.setItem("wcd.follow", "0");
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
  function dlg() { return document.getElementById("group-settings-dialog"); }
  function gsState() {
    var st = window.__wcd && window.__wcd.settings ? window.__wcd.settings.state() : null;
    if (!st) return null;
    return { loading: !!st.loading, saving: !!st.saving, error: st.error || "",
             data: st.data ? { revision: st.data.revision, can_edit: !!st.data.can_edit,
                               joined: (st.data.joined || []).map(function (g) { return g.gid; }) } : null,
             selection: (st.selection || []).slice() };
  }
  function sidebar() {
    return {
      names: Array.prototype.map.call(document.querySelectorAll("#group-list .group-item .g-name"),
                                      function (n) { return txt(n); }),
      active: txt(document.querySelector("#group-list .group-item.active .g-name")),
    };
  }
  function snap() {
    var d = dlg();
    var list = Array.prototype.map.call(document.querySelectorAll("#gs-list .gs-item"), function (row) {
      return {
        gid: Number(row.dataset.gid || 0),
        name: txt(row.querySelector(".gs-item-name")),
        checked: !!(row.querySelector("input[type=checkbox]") || {}).checked,
        disabled: !!(row.querySelector("input[type=checkbox]") || {}).disabled,
      };
    });
    var save = document.getElementById("gs-save");
    var close = document.getElementById("gs-close");
    var cancel = document.getElementById("gs-cancel");
    var retry = document.getElementById("gs-retry");
    return {
      dialogOpen: !!(d && d.open),
      sidebar: sidebar(),
      currentChips: Array.prototype.map.call(document.querySelectorAll("#gs-current .gs-chip"), txt),
      pendingVisible: !document.getElementById("gs-pending-wrap").classList.contains("hidden"),
      pendingChips: Array.prototype.map.call(document.querySelectorAll("#gs-pending .gs-chip"), txt),
      list: list,
      saveDisabled: !!(save && save.disabled),
      saveText: txt(save),
      closeDisabled: !!(close && close.disabled),
      cancelDisabled: !!(cancel && cancel.disabled),
      retryDisabled: !!(retry && retry.disabled),
      errorVisible: !document.getElementById("gs-error").classList.contains("hidden"),
      errorText: txt(document.getElementById("gs-error-text")),
      emptyVisible: !document.getElementById("gs-empty").classList.contains("hidden"),
      status: txt(document.getElementById("gs-status")),
      count: txt(document.getElementById("gs-count")),
      state: gsState(),
    };
  }

  async function bootReady() {
    await until(function () {
      return document.querySelectorAll("#group-list .group-item").length >= 2
        && document.getElementById("btn-group-settings");
    }, 8000);
    await wait(150);
  }
  async function openDialog() {
    document.getElementById("btn-group-settings").click();
    await until(function () { return dlg() && dlg().open; }, 3000);
  }
  async function waitLoadDone() {
    await until(function () {
      var st = gsState();
      return dlg() && dlg().open && st && !st.loading;
    }, 5000);
    await wait(80);
  }

  var SCEN = {};

  SCEN.save = async function () {
    await bootReady();
    var before = sidebar();
    await openDialog();
    await waitLoadDone();
    var opened = snap();
    var cb = document.querySelector('#gs-list .gs-item[data-gid="' + G2 + '"] input');
    if (!cb) throw new Error("找不到右群复选框");
    cb.click();
    await wait(60);
    var checked = snap();
    document.getElementById("gs-save").click();
    await wait(80);
    var during = snap();
    // 保存中：关闭按钮 disabled；即便直接点对话框/关闭按钮也不能关
    document.getElementById("gs-close").click();
    dlg().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wait(60);
    var duringCloseTry = snap();
    await until(function () {
      var st = gsState();
      return st && !st.saving && st.data && st.data.revision === "r2";
    }, 5000);
    await wait(100);
    var saved = snap();
    document.getElementById("gs-close").click();
    await wait(100);
    var closed = snap();
    await openDialog();
    await waitLoadDone();
    var reopened = snap();
    return {
      before: before, opened: opened, checked: checked, during: during,
      duringCloseTry: duringCloseTry, saved: saved, closed: closed,
      reopened: reopened, sidebarAfter: sidebar(),
      calls: { get: GET_N, post: POST_N, lastPost: calls.filter(function (c) {
        return c && c.post;
      }).slice(-1)[0] || null },
    };
  };

  SCEN.loadFail = async function () {
    await bootReady();
    await openDialog();
    await until(function () {
      return snap().errorVisible;
    }, 5000);
    var failed = snap();
    document.getElementById("gs-retry").click();
    await tillLoaded();
    var retried = snap();
    return { failed: failed, retried: retried, calls: { get: GET_N } };
  };

  async function tillLoaded() {
    await waitLoadDone();
    await until(function () {
      return document.querySelectorAll("#gs-list .gs-item").length > 0;
    }, 5000);
  }

  SCEN.race = async function () {
    await bootReady();
    var before = sidebar();
    document.getElementById("btn-group-settings").click();
    await until(function () { return dlg() && dlg().open; }, 3000);
    await wait(100);                         // 第一个 GET 还在路上
    document.getElementById("gs-close").click();
    await wait(50);
    document.getElementById("btn-group-settings").click();
    await until(function () { return dlg() && dlg().open; }, 3000);
    await waitLoadDone();
    await wait(1200);                        // 旧 GET 此时才返回
    var after = snap();
    return { before: before, after: after, calls: { get: GET_N } };
  };

  SCEN.empty = async function () {
    await bootReady();
    await openDialog();
    await waitLoadDone();
    return { opened: snap() };
  };

  SCEN.missing = async function () {
    await bootReady();
    await openDialog();
    await waitLoadDone();
    return { opened: snap() };
  };

  var RES = { scenario: SC, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("gs-result");
    if (!pre) {
      pre = document.createElement("pre");
      pre.id = "gs-result";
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
