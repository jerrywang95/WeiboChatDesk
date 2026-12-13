/* 最终业务结果回归夹具（离线 headless Chromium）
 * ------------------------------------------------------------------
 * 在 frontend/app.js 之前加载，拦截 /api/*；不连微博、不碰真实库。
 * 两个复检里「只看到请求、没看到结果」的场景，这里断言最终 DOM：
 *   ?s=unread  首屏之外的第一条未读：点胶囊后必须落在真正那条并高亮
 *   ?s=merge   合并时间线恢复历史后：后台续载必须真正加载到最新一条
 * 结果写进 <pre id="fs-result">。
 */
(function () {
  "use strict";
  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "unread";
  var G1 = 111, G2 = 222;
  var BASE = new Date(2026, 11, 13, 9, 0, 0).getTime();
  var TOTAL = 200;
  var calls = { newer: 0, around: 0, messages: [] };

  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
  function jsonResp(obj) {
    return { ok: true, status: 200, json: function () { return Promise.resolve(clone(obj)); } };
  }
  function msg(n) {
    return { id: n, mid: String(n), gid: (n % 2 ? G1 : G2),
             ts: BASE + n * 1000, sender_id: 11, sender_name: "甲",
             text: "第 " + n + " 条测试消息，用来撑出滚动高度。",
             own_text: "", media_type: 0, kind: "normal" };
  }
  function range(a, b) {
    var out = [];
    for (var n = Math.max(1, a); n <= Math.min(TOTAL, b); n++) out.push(msg(n));
    return out;
  }
  function group(gid, extra) {
    return Object.assign({ gid: gid, name: gid === G1 ? "群A" : "群B", avatar: "",
                           preview: "", last_ts: BASE + TOTAL * 1000, unread: 0,
                           total: TOTAL, member_count: 2 }, extra || {});
  }
  function bootstrap() {
    if (SC === "unread") {
      // 已读水位停在第 100 条：101..200 未读（100 条），首屏只装 121..200
      return { instance: "i1", groups: [group(G1, { unread: 100 })],
               read: { "111": BASE + 100 * 1000 },
               owners: {}, admins: {}, guests: {}, ai: null,
               send: { enabled: false, cred: "c1" },
               live: { connected: false, state: "idle" } };
    }
    return { instance: "i1", groups: [group(G1), group(G2)],
             read: {}, owners: {}, admins: {}, guests: {}, ai: null,
             send: { enabled: false, cred: "c1" },
             live: { connected: false, state: "idle" } };
  }

  function param(u, k) {
    var m = new RegExp("[?&]" + k + "=([^&]*)").exec(u);
    return m ? decodeURIComponent(m[1]) : "";
  }

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) {
      return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
    }
    if (u.indexOf("/api/bootstrap") === 0) return Promise.resolve(jsonResp(bootstrap()));
    if (u.indexOf("/api/messages") === 0) {
      calls.messages.push(u);
      var beforeTs = Number(param(u, "before_ts")) || 0;
      var limit = Number(param(u, "limit")) || 80;
      if (SC === "merge") limit = 40;      // 合并首屏窗口刻意不含上次位置，触发 around 恢复
      if (beforeTs) {
        // 向更早翻：返回 before_ts 之前的 limit 条
        var endN = Math.max(1, Math.round((beforeTs - BASE) / 1000) - 1);
        var startN = Math.max(1, endN - limit + 1);
        return Promise.resolve(jsonResp({ items: range(startN, endN),
                                          has_more: startN > 1 }));
      }
      return Promise.resolve(jsonResp({ items: range(TOTAL - limit + 1, TOTAL),
                                        has_more: true }));
    }
    if (u.indexOf("/api/newer") === 0) {
      calls.newer += 1;
      var afterTs = Number(param(u, "after_ts")) || 0;
      var afterId = Number(param(u, "after_id")) || 0;
      var lim = Number(param(u, "limit")) || 60;
      var fromN = Math.max(Math.round((afterTs - BASE) / 1000), afterId) + 1;
      return Promise.resolve(jsonResp({ items: range(fromN, fromN + lim - 1) }));
    }
    if (u.indexOf("/api/around") === 0) {
      calls.around += 1;
      var mid = Number(param(u, "mid")) || 0;
      var bf = Number(param(u, "before")) || 40;
      var af = Number(param(u, "after")) || 40;
      return Promise.resolve(jsonResp({ items: range(mid - bf, mid + af) }));
    }
    if (u.indexOf("/api/unread") === 0) {
      return Promise.resolve(jsonResp(SC === "unread" ? { "111": 100 } : {}));
    }
    if (u.indexOf("/api/read") === 0) return Promise.resolve(jsonResp({ ok: true }));
    if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/status") === 0) {
      return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
    }
    if (u.indexOf("/api/profiles") === 0) {
      return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
    }
    return Promise.resolve(jsonResp({}));
  };

  function FakeWS(url) {
    this.url = String(url || "");
    this.readyState = 1;
    var self = this;
    setTimeout(function () { if (self.onopen) self.onopen({}); }, 0);
  }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.compact", "0");
    localStorage.setItem("wcd.follow", "0");
    localStorage.setItem("wcd.posmode", "latest");
    if (SC === "merge") {
      localStorage.setItem("wcd.gid", "merge");
      localStorage.setItem("wcd.mergegids", "[" + G1 + "," + G2 + "]");
      // 上次停在历史窗口（第 121 条）：重开/切回合并视图要恢复 context 并后台续载到最新
      localStorage.setItem("wcd.posmode", "last");
      localStorage.setItem("wcd.posmap", JSON.stringify({
        "merge:111,222": { mid: "121", top: 0, atBottom: false, gids: [G1, G2] },
      }));
    } else {
      localStorage.setItem("wcd.gid", String(G1));
    }
  } catch (e) {}

  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function until(fn, ms) {
    var end = Date.now() + (ms || 6000);
    return new Promise(function (resolve, reject) {
      (function tick() {
        var v = null;
        try { v = fn(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (Date.now() > end) return reject(new Error("等待超时"));
        setTimeout(tick, 50);
      })();
    });
  }
  function st() { return window.__wcd && window.__wcd.state ? window.__wcd.state() : null; }
  function domMids() {
    return Array.prototype.map.call(document.querySelectorAll("#msg-list .msg"),
                                    function (n) { return n.dataset.mid; });
  }
  function node(mid) {
    return document.querySelector('#msg-list .msg[data-mid="' + String(mid) + '"]');
  }
  function rect(n) { return n ? n.getBoundingClientRect() : null; }

  var RES = { scenario: SC, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("fs-result");
    if (!pre) { pre = document.createElement("pre"); pre.id = "fs-result";
                document.body.appendChild(pre); }
    pre.textContent = JSON.stringify(RES);
  }
  window.addEventListener("error", function (e) {
    RES.errors.push(String((e && e.message) || e)); put();
  });
  window.addEventListener("unhandledrejection", function (e) {
    RES.errors.push("rejection: " + String((e.reason && (e.reason.message || e.reason)) || e.reason));
    put();
  });

  (async function () {
    try {
      await until(function () {
        return document.querySelectorAll("#msg-list .msg").length > 0 && st();
      }, 8000);
      await wait(300);

      if (SC === "unread") {
        var first = { domTop: domMids()[0], total: domMids().length,
                      unread: (st().groups[0] || {}).unread };
        var pill = document.getElementById("new-pill-first");
        if (!pill || pill.classList.contains("hidden")) {
          throw new Error("没有出现「第一条未读」导航胶囊");
        }
        var label = String(pill.textContent || "").replace(/\s+/g, " ").trim();
        pill.click();
        // 跳到服务端定位的那条（loadContextWindow → 滚动 → flash）
        await until(function () {
          var f = document.querySelector("#msg-list .msg.flash");
          return f && f.dataset.mid;
        }, 9000);
        await wait(250);
        var flash = document.querySelector("#msg-list .msg.flash");
        var fr = rect(flash);
        var box = document.getElementById("msg-list").getBoundingClientRect();
        RES.data = {
          label: label, first: first,
          flashMid: flash ? flash.dataset.mid : "",
          visible: !!(fr && fr.bottom > box.top + 40 && fr.top < box.bottom - 40),
          inItems: (st().items || []).some(function (m) { return String(m.mid) ===
                    (flash ? flash.dataset.mid : ""); }),
          around: calls.around, newer: calls.newer,
          mode: st().mode,
        };
      } else {
        // 按上次位置恢复：进入 context 模式，后台续载更晚的消息
        await until(function () { return st().mode === "context"; }, 8000);
        var initial = { mode: st().mode, ctxRestore: !!st().ctxRestore,
                        first: (domMids()[0] || ""), count: domMids().length,
                        requests: calls.messages.length + calls.around };
        // 后台续载：等到 hasMoreDown=false（真正到最新）
        await until(function () { return st().hasMoreDown === false; }, 15000);
        await wait(400);
        var mids = domMids();
        RES.data = {
          initial: initial,
          mode: st().mode, hasMoreDown: !!st().hasMoreDown,
          ctxRestore: !!st().ctxRestore,
          newestInDom: mids.indexOf(String(TOTAL)) >= 0,
          lastMid: mids[mids.length - 1] || "",
          count: mids.length, newerCalls: calls.newer,
          doneShown: (function () {
            var d = document.getElementById("load-bottom");
            return !!(d && !d.classList.contains("hidden"));
          })(),
        };
      }
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
      RES.debug = { dom: domMids().length, hasState: !!st(),
                    items: st() ? (st().items || []).length : -1,
                    mode: st() ? st().mode : "",
                    posMode: st() ? st().posMode : "",
                    mergeGids: st() ? (st().mergeGids || []).join(",") : "",
                    posmap: localStorage.getItem("wcd.posmap"),
                    posmode: localStorage.getItem("wcd.posmode"),
                    around: calls.around,
                    msgs: calls.messages.slice(-2) };
    }
    put();
  })();
})();
