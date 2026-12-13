/* 换号重启回归夹具（离线 headless Chromium）
 * ------------------------------------------------------------------
 * 在 frontend/app.js 之前加载，拦截 /api/*、WebSocket 和 XHR；不连微博、不碰真实库。
 * 复现 P1-01：账号 A 在群 111 输入草稿，保持页面打开，服务以 B 重启并推新实例 hello
 * → 页面重新拉 bootstrap。检验草稿不会被 B 继承、发送被拦住、切回 A 能恢复。
 */
(function () {
  "use strict";
  var G = [111, 222];
  var NAMES = ["群A", "群B"];
  var STATE = { cred: "A", instance: "i1", own_name: "甲", sendEnabled: true };
  var calls = { send: [], upload: [], bootstrap: 0 };
  var lastWS = null;

  function clone(o) { return o == null ? o : JSON.parse(JSON.stringify(o)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return { ok: st >= 200 && st < 300, status: st,
             json: function () { return Promise.resolve(clone(obj)); } };
  }
  function group(i) {
    return { gid: G[i], name: NAMES[i], avatar: "", preview: "p" + i,
             last_ts: Date.now() - i * 1000, unread: 0, total: 3, member_count: 2 };
  }
  function bootstrap() {
    calls.bootstrap += 1;
    return {
      instance: STATE.instance,
      groups: G.map(function (_, i) { return group(i); }),
      read: {}, owners: {}, admins: {}, guests: {}, ai: null,
      send: { enabled: STATE.sendEnabled, own_name: STATE.own_name, own_uid: 42,
              cred: STATE.cred, identity_stale: false,
              max_image: 25 * 1048576, max_file: 100 * 1048576,
              max_video: 100 * 1048576, max_sticker: 10 * 1048576 },
      live: { connected: true, state: "ok", own_uid: 42, own_name: STATE.own_name,
              cred: STATE.cred },
    };
  }
  function msg(i) {
    return { mid: 1000 + i, gid: 111, sender_id: 7, sender_name: "群友甲",
             text: "m" + i, ts: Date.now() - (5 - i) * 60000, media_type: 0, raw: {} };
  }

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) {
      return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
    }
    if (u.indexOf("/api/bootstrap") === 0) return Promise.resolve(jsonResp(bootstrap()));
    if (u.indexOf("/api/send") === 0) {
      var body = {};
      try { body = JSON.parse((opts && opts.body) || "{}"); } catch (e) {}
      calls.send.push({ url: u, body: body, cred: STATE.cred });
      return Promise.resolve(jsonResp({
        ok: true, item: { mid: 2000 + calls.send.length, gid: body.gid,
                          sender_id: 42, sender_name: STATE.own_name,
                          text: body.text || "", ts: Date.now(), media_type: 0 },
      }));
    }
    if (u.indexOf("/api/messages") === 0) {
      var items = []; for (var i = 0; i < 4; i += 1) items.push(msg(i));
      return Promise.resolve(jsonResp({ items: items, has_more: false }));
    }
    if (u.indexOf("/api/unread") === 0) return Promise.resolve(jsonResp({}));
    if (u.indexOf("/api/status") === 0) return Promise.resolve(jsonResp({}));
    if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/stickers") === 0) return Promise.resolve(jsonResp({ items: [] }));
    return Promise.resolve(jsonResp({}));
  };

  // 上传走 XHR（带进度），这里记录 URL 并延时回包，好在队列中途换号
  function FakeXHR() { this.upload = {}; this.status = 0; this.responseText = ""; }
  FakeXHR.prototype.open = function (method, url) { this._url = url; };
  FakeXHR.prototype.send = function () {
    var self = this;
    calls.upload.push(self._url);
    setTimeout(function () {
      self.status = 200;
      self.responseText = JSON.stringify({ ok: true, name: "f", archive_pending: false });
      if (self.upload && self.upload.onload) self.upload.onload();
      if (self.onload) self.onload();
    }, 180);
  };
  window.XMLHttpRequest = FakeXHR;

  function FakeWS() { this.readyState = 1; lastWS = this; }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  window.__state = STATE;
  // 模拟服务重启后新实例的 hello：先改状态（新凭证/新实例），再推事件
  window.__hello = function (instance, cred, patch) {
    STATE.instance = instance;
    if (cred !== undefined) STATE.cred = cred;
    if (patch) { for (var k in patch) STATE[k] = patch[k]; }
    var st = bootstrap().live;
    if (!lastWS || !lastWS.onmessage) throw new Error("没有 WebSocket 实例");
    lastWS.onmessage({ data: JSON.stringify({ type: "hello", instance: instance, status: st }) });
  };
  window.__calls = calls;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", "111");
  } catch (e) {}

  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function until(fn, ms) {
    var end = Date.now() + (ms || 5000);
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
  function inputVal() { return document.getElementById("cp-text").value; }
  function statusText() { return txt(document.getElementById("cp-status")); }
  function type(text) {
    var ta = document.getElementById("cp-text");
    ta.value = text;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function clickSend() { document.getElementById("cp-send").click(); }
  function addFiles(n) {
    var dt = new DataTransfer();
    for (var i = 0; i < n; i += 1) {
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], "f" + i + ".png",
                            { type: "image/png" }));
    }
    var inp = document.getElementById("cp-image-input");
    inp.files = dt.files;
    inp.dispatchEvent(new Event("change", { bubbles: true }));
  }

  var RES = { scenario: "swap", data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("ri-result");
    if (!pre) { pre = document.createElement("pre"); pre.id = "ri-result";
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
        return document.querySelectorAll("#group-list .group-item").length >= 2
          && !document.getElementById("composer").classList.contains("hidden");
      }, 8000);
      await wait(120);

      // 1) A 写草稿
      type("A的私人草稿");
      await wait(60);
      var before = { input: inputVal(), status: statusText() };

      // 2) 服务以 B 重启（同群 111），推新实例 hello
      var sendBefore = calls.send.length;
      window.__hello("i2", "B");
      await until(function () { return calls.bootstrap >= 2; }, 4000);
      await wait(250);
      var afterSwap = { input: inputVal(), status: statusText(),
                        sendCount: calls.send.length };

      // 3) B 身份下点发送：不应该有任何 /api/send
      clickSend();
      await wait(300);
      var afterClick = { input: inputVal(), status: statusText(),
                         sends: calls.send.slice(sendBefore).map(function (c) {
                           return { gid: c.body.gid, text: c.body.text, sess: c.body.sess };
                         }) };

      // 4) 切回 A：旧草稿应该回到输入框
      window.__hello("i3", "A");
      await until(function () { return calls.bootstrap >= 3; }, 4000);
      await wait(250);
      var backToA = { input: inputVal(), status: statusText() };

      // 5) 同账号重启：草稿要保留
      type("同账号草稿");
      await wait(60);
      window.__hello("i4", "A");
      await until(function () { return calls.bootstrap >= 4; }, 4000);
      await wait(250);
      var sameAccount = { input: inputVal(), status: statusText() };

      // 6) 队列中途换号：A 排队 3 个附件，第一个开始上传后换成 B
      calls.upload.length = 0;
      addFiles(3);
      await wait(60);                    // 让第一项开始上传（XHR 180ms 后才回）
      window.__hello("i5", "B");
      await until(function () { return calls.bootstrap >= 5; }, 4000);
      await wait(700);
      var queue = {
        uploads: calls.upload.slice(),
        leaked: calls.upload.filter(function (u) {
          return /[?&]sess=B(&|$)|[?&]sess=B%/.test(u) || u.indexOf("sess=B") >= 0;
        }).length,
        input: inputVal(),
        status: statusText(),
      };

      RES.data = { before: before, afterSwap: afterSwap, afterClick: afterClick,
                   backToA: backToA, sameAccount: sameAccount, queue: queue,
                   bootstrapCalls: calls.bootstrap };
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
  })();
})();
