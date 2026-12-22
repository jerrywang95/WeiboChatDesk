/* 视图级设置（左侧显示 / 合并时间线）浏览器夹具（离线 headless Chromium）
 * ------------------------------------------------------------------
 * 在 frontend/app.js 之前加载，拦截 /api/*；不连微博、不碰真实数据库。
 * 用例通过 ?s=<scenario> 选择，结果写入 <pre id="vs-result">。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  var G = [111, 222, 333, 444, 555];
  var NAMES = ["群A", "群B", "群C", "群D", "群E"];
  var calls = [];

  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return {
      ok: st >= 200 && st < 300, status: st,
      json: function () { return Promise.resolve(clone(obj)); },
    };
  }
  function group(i, extra) {
    // 侧栏按最新消息时间倒序；这里让各群时间相同，保持视图设置用例关注的「原配置顺序」
    var g = { gid: G[i], name: NAMES[i], avatar: "", preview: "第 " + (i + 1) + " 个群的最后一条",
              last_ts: new Date(2026, 10, 20, 10, 0, 0).getTime(),
              unread: i === 1 ? 2 : 0, total: 10 + i, member_count: 3 + i };
    for (var k in (extra || {})) g[k] = extra[k];
    return g;
  }

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) {
      return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
    }
    calls.push(u);
    if (u.indexOf("/api/bootstrap") === 0) {
      return Promise.resolve(jsonResp({
        groups: G.map(function (_, i) { return group(i); }),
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
    if (u.indexOf("/api/send/info") === 0) {
      return Promise.resolve(jsonResp({ enabled: false, own_name: "", own_uid: 0 }));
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
    localStorage.setItem("wcd.follow", "0");
    localStorage.setItem("wcd.compact", "0");
    localStorage.removeItem("wcd.hidegids");
    localStorage.removeItem("wcd.mergegids");
    if (SC === "restore") {
      // 模拟上一次使用留下的本机偏好：隐藏 B，合并顺序 D → C，上次停在 B（已被隐藏）
      localStorage.setItem("wcd.hidegids", JSON.stringify([222]));
      localStorage.setItem("wcd.mergegids", JSON.stringify([444, 333]));
      localStorage.setItem("wcd.gid", "222");
    } else {
      localStorage.setItem("wcd.gid", "111");
    }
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
  function dlg(id) { return document.getElementById(id); }
  function sidebar() {
    return {
      names: Array.prototype.map.call(document.querySelectorAll("#group-list .group-item .g-name"), txt),
      active: txt(document.querySelector("#group-list .group-item.active .g-name")),
      chat: txt(document.getElementById("chat-name")),
      badge: txt(document.querySelector("#btn-list-filter .gl-n")),
      badgeHidden: document.querySelector("#btn-list-filter .gl-n").classList.contains("hidden"),
      filterTitle: document.getElementById("btn-list-filter").title,
      mergePreview: txt(document.querySelector(".merged-item .g-preview")),
    };
  }
  function lgSnap() {
    var d = dlg("list-groups-dialog");
    return {
      open: !!(d && d.open),
      rows: Array.prototype.map.call(document.querySelectorAll("#lg-list .vs-row"), function (row) {
        return {
          gid: Number(row.dataset.gid),
          name: txt(row.querySelector(".vs-name")),
          checked: !!row.querySelector("input").checked,
        };
      }),
      selection: txt(document.getElementById("lg-selection")),
      hint: txt(document.getElementById("lg-hint")),
      saveDisabled: !!document.getElementById("lg-save").disabled,
    };
  }
  function mgsSnap() {
    var d = dlg("merge-groups-dialog");
    return {
      open: !!(d && d.open),
      rows: Array.prototype.map.call(document.querySelectorAll("#mgset-list .vs-row"), function (row) {
        var o = row.querySelector(".vs-ord");
        return {
          gid: Number(row.dataset.gid),
          name: txt(row.querySelector(".vs-name")),
          checked: !!row.querySelector("input").checked,
          order: o ? txt(o) : "",
          upDisabled: !!row.querySelector(".vs-up").disabled,
          downDisabled: !!row.querySelector(".vs-down").disabled,
        };
      }),
      selection: txt(document.getElementById("mgset-selection")),
      hint: txt(document.getElementById("mgset-hint")),
      saveDisabled: !!document.getElementById("mgset-save").disabled,
    };
  }
  function viewState() {
    return window.__wcd && window.__wcd.view ? window.__wcd.view.state() : null;
  }
  function lastMessagesUrl() {
    var hits = calls.filter(function (u) { return u.indexOf("/api/messages") === 0; });
    return hits.length ? hits[hits.length - 1] : "";
  }
  async function bootReady(minItems) {
    await until(function () {
      return document.querySelectorAll("#group-list .group-item").length >= (minItems || 1)
        && viewState() && document.getElementById("btn-list-filter");
    }, 8000);
    await wait(120);
  }

  var SCEN = {};

  SCEN.filter = async function () {
    await bootReady(6);
    var before = sidebar();
    // 打开筛选：默认全部勾选
    document.getElementById("btn-list-filter").click();
    await until(function () { return lgSnap().open; }, 3000);
    var opened = lgSnap();
    // 取消 C，保存
    document.querySelector('#lg-list .vs-row[data-gid="333"] input').click();
    await wait(40);
    var unchecked = lgSnap();
    document.getElementById("lg-save").click();
    await wait(150);
    var saved = sidebar();
    var stored = localStorage.getItem("wcd.hidegids");
    // 重开：C 仍未勾选；再隐藏当前群 A -> 应自动切到 B
    document.getElementById("btn-list-filter").click();
    await until(function () { return lgSnap().open; }, 3000);
    var reopened = lgSnap();
    document.querySelector('#lg-list .vs-row[data-gid="111"] input').click();
    await wait(30);
    // 全部取消：保存必须禁用
    document.querySelector('#lg-list .vs-row[data-gid="222"] input').click();
    document.querySelector('#lg-list .vs-row[data-gid="444"] input').click();
    document.querySelector('#lg-list .vs-row[data-gid="555"] input').click();
    await wait(40);
    var none = lgSnap();
    // 勾回 B / C / D / E，只隐藏 A
    ["222", "333", "444", "555"].forEach(function (gid) {
      document.querySelector('#lg-list .vs-row[data-gid="' + gid + '"] input').click();
    });
    await wait(40);
    document.getElementById("lg-save").click();
    await wait(200);
    var afterHideCurrent = sidebar();
    var toast = txt(document.getElementById("toast"));
    return {
      before: before, opened: opened, unchecked: unchecked,
      saved: saved, stored: stored, reopened: reopened, none: none,
      afterHideCurrent: afterHideCurrent, toast: toast,
    };
  };

  SCEN.merge = async function () {
    await bootReady(6);
    var before = sidebar();
    // 打开合并设置：默认前 4 个群
    document.querySelector("#group-list .merged-item .g-gear").click();
    await until(function () { return mgsSnap().open; }, 3000);
    var opened = mgsSnap();
    // 取消 D、C -> 2 个；再取消 B -> 1 个，保存禁用
    document.querySelector('#mgset-list .vs-row[data-gid="444"] input').click();
    await wait(30);
    document.querySelector('#mgset-list .vs-row[data-gid="333"] input').click();
    await wait(30);
    var two = mgsSnap();
    document.querySelector('#mgset-list .vs-row[data-gid="222"] input').click();
    await wait(30);
    var one = mgsSnap();
    // 勾回 B、C，再把 C 上移到第一位 -> C → A → B
    document.querySelector('#mgset-list .vs-row[data-gid="222"] input').click();
    await wait(30);
    document.querySelector('#mgset-list .vs-row[data-gid="333"] input').click();
    await wait(30);
    document.querySelector('#mgset-list .vs-row[data-gid="333"] .vs-up').click();
    await wait(60);
    document.querySelector('#mgset-list .vs-row[data-gid="333"] .vs-up').click();
    await wait(60);
    var reordered = mgsSnap();
    document.getElementById("mgset-save").click();
    await wait(200);
    var saved = sidebar();
    var stored = localStorage.getItem("wcd.mergegids");
    // 进入合并视图：请求的 gids 必须按栏序
    document.querySelector("#group-list .merged-item").click();
    await until(function () { return window.__wcd.state().merge; }, 3000);
    await wait(80);
    var mergeUrl = lastMessagesUrl();
    // 重开：顺序号保持；已选 4 个时再勾第 5 个应被拒绝
    document.querySelector("#group-list .merged-item .g-gear").click();
    await until(function () { return mgsSnap().open; }, 3000);
    var reopened = mgsSnap();
    document.querySelector('#mgset-list .vs-row[data-gid="444"] input').click();
    await wait(40);
    document.querySelector('#mgset-list .vs-row[data-gid="555"] input').click();
    await wait(60);
    var capped = mgsSnap();
    var toast = txt(document.getElementById("toast"));
    document.getElementById("mgset-cancel").click();
    await wait(80);
    var cancelled = mgsSnap();
    return {
      before: before, opened: opened, two: two, one: one, reordered: reordered,
      saved: saved, stored: stored, mergeUrl: mergeUrl, reopened: reopened,
      capped: capped, toast: toast, cancelled: cancelled, view: viewState(),
    };
  };

  SCEN.restore = async function () {
    await bootReady(5);
    var s = sidebar();
    document.querySelector("#group-list .merged-item .g-gear").click();
    await until(function () { return mgsSnap().open; }, 3000);
    var mgs = mgsSnap();
    document.getElementById("mgset-cancel").click();
    await wait(60);
    return { sidebar: s, mergeDialog: mgs, view: viewState() };
  };

  var RES = { scenario: SC, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("vs-result");
    if (!pre) {
      pre = document.createElement("pre");
      pre.id = "vs-result";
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
