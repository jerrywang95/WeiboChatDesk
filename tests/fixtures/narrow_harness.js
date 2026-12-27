/* 窄屏右栏布局夹具（离线 headless Chromium，--window-size=760,900）
 * ------------------------------------------------------------------
 * 在 frontend/app.js 之前加载，拦截 /api/*；不连微博、不碰真实数据库。
 * 验证：≤860px 打开右栏时左栏自动折叠、右栏不再覆盖对话区与输入框；
 * 关闭右栏后左栏恢复；用户主动展开左栏后不再被强行折叠。
 * 结果写入 <pre id="np-result">。
 */
(function () {
  "use strict";
  var G = [111, 222, 333];
  var NAMES = ["群A", "群B", "群C"];

  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return {
      ok: st >= 200 && st < 300, status: st,
      json: function () { return Promise.resolve(clone(obj)); },
    };
  }
  function group(i) {
    return { gid: G[i], name: NAMES[i], avatar: "", preview: "第 " + (i + 1) + " 个群",
             last_ts: new Date(2026, 10, 20, 10 + i, 0, 0).getTime(),
             unread: 0, total: 10 + i, member_count: 3 };
  }
  function msg(i) {
    return { mid: 1000 + i, gid: 111, sender_id: 7, sender_name: "群友甲",
             text: "第 " + i + " 条消息，用来把对话区撑起来。", ts: Date.now() - (10 - i) * 60000,
             media_type: 0, raw: {} };
  }

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) {
      return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
    }
    if (u.indexOf("/api/bootstrap") === 0) {
      return Promise.resolve(jsonResp({
        groups: G.map(function (_, i) { return group(i); }),
        read: {}, owners: {}, ai: null,
        send: { enabled: true, own_name: "我", own_uid: 42 },
        live: { connected: false, state: "idle", own_uid: 42 },
      }));
    }
    if (u.indexOf("/api/messages") === 0) {
      var items = [];
      for (var i = 1; i <= 8; i += 1) items.push(msg(i));
      return Promise.resolve(jsonResp({ items: items, has_more: false, has_more_down: false }));
    }
    if (u.indexOf("/api/members") === 0) {
      return Promise.resolve(jsonResp({ items: [
        { sender_id: 7, sender_name: "群友甲", count: 3 },
        { sender_id: 8, sender_name: "群友乙", count: 2 },
      ] }));
    }
    if (u.indexOf("/api/send/info") === 0) {
      return Promise.resolve(jsonResp({ enabled: true, own_name: "我", own_uid: 42 }));
    }
    if (u.indexOf("/api/status") === 0) {
      return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
    }
    if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/profiles") === 0) {
      return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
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
    localStorage.removeItem("wcd.sidebar");     // 左栏默认展开，测完恢复要看它
  } catch (e) {}

  // 无头浏览器的虚拟时间不会推进 CSS transition：把左栏的过渡关掉，
  // 这样 margin-left / visibility 在加 class 的同一帧就生效，量到的是最终布局。
  try {
    var st = document.createElement("style");
    st.textContent = "#sidebar{transition:none !important;}";
    document.head.appendChild(st);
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
  function rect(sel) {
    var el = document.querySelector(sel);
    if (!el) return null;
    var r = el.getBoundingClientRect();
    return { left: Math.round(r.left), right: Math.round(r.right),
             top: Math.round(r.top), bottom: Math.round(r.bottom),
             width: Math.round(r.width), height: Math.round(r.height) };
  }
  function vis(sel) {
    var el = document.querySelector(sel);
    return el ? getComputedStyle(el).visibility : "";
  }
  function layout() {
    var app = document.getElementById("app");
    var panel = document.getElementById("panel");
    return {
      innerWidth: window.innerWidth,
      collapsed: app.classList.contains("side-collapsed"),
      panelOpen: !panel.classList.contains("hidden"),
      sidebar: rect("#sidebar"), sidebarVis: vis("#sidebar"),
      main: rect("#main"), panel: rect("#panel"),
      composer: rect("#composer"), input: rect("#cp-text"),
      expandVisible: !document.getElementById("side-expand").classList.contains("hidden"),
      scrollWidth: document.documentElement.scrollWidth,
    };
  }

  var RES = { data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("np-result");
    if (!pre) {
      pre = document.createElement("pre");
      pre.id = "np-result";
      // 布局测量期间也可能写入告警，避免结果文本撑宽页面。
      pre.hidden = true;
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
      await until(function () {
        return document.querySelectorAll("#group-list .group-item").length >= 3
          && document.getElementById("cp-text")
          && !document.getElementById("composer").classList.contains("hidden");
      }, 8000);
      await wait(150);
      var closed = layout();

      document.getElementById("btn-members").click();
      await until(function () {
        return !document.getElementById("panel").classList.contains("hidden");
      }, 3000);
      await wait(250);
      var opened = layout();

      document.getElementById("panel-close").click();
      await wait(300);
      var reclosed = layout();

      // 再开一次：这次用户主动点「»」展开左栏，之后不应被再次自动折叠
      document.getElementById("btn-members").click();
      await until(function () {
        return !document.getElementById("panel").classList.contains("hidden");
      }, 3000);
      await wait(200);
      var reopened = layout();
      var expand = document.getElementById("side-expand");
      if (expand && !expand.classList.contains("hidden")) expand.click();
      await wait(300);
      var manual = layout();
      // 触发一次媒体查询回调（改 DOM 后 resize 事件不会自己来，这里直接调窗口宽度变化）
      window.dispatchEvent(new Event("resize"));
      await wait(200);
      var afterResize = layout();

      RES.data = { closed: closed, opened: opened, reclosed: reclosed,
                   reopened: reopened, manual: manual, afterResize: afterResize };
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
  })();
})();
