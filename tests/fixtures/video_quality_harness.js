/* 视频清晰度菜单（离线）浏览器夹具（QA-064 round4）
 * 在 frontend/app.js 之前加载，拦截 /api/*；不联网、不碰真实数据库。
 * 用假后端返回「本地可播画质」的 videoinfo，验证：
 *   1) 两档本地可播时清晰度角标可见且初始标签 = 服务端 default（与实际播放档一致）
 *   2) 点击切换清晰度：src 换成 &q=目标档，且保留当前进度、继续播放
 * 媒体元素不做真实解码：改写 HTMLMediaElement 的 load/play/currentTime/paused，
 * 让 switchTo 的 loadeddata → 恢复进度路径在无头浏览器里可确定地跑完。
 * 结果写入 <pre id="vq-result">（JSON）。
 */
(function () {
  "use strict";
  var calls = [];
  var infoCalls = 0;
  var OID = "1034:123456789";

  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return { ok: st >= 200 && st < 300, status: st, json: function () { return Promise.resolve(clone(obj)); } };
  }

  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) return Promise.resolve(jsonResp({}));
    calls.push(u);
    if (u.indexOf("/api/bootstrap") === 0) {
      return Promise.resolve(jsonResp({
        groups: [{ gid: 101, name: "群A", preview: "", last_ts: 0, unread: 0, total: 1 }],
        read: {}, owners: {}, admins: {}, guests: {}, ai: null,
        send: { enabled: false, own_uid: 9, own_name: "测试者", cred: "", identity_stale: false },
        live: { connected: false, state: "idle" }, version: { version: "0.6.4" }, update: null,
        settings: { mediaCards: "enhanced" },
        storage_usage: false, storage_plan: false, history: { enabled: true, version: 1 },
        file_settings: null, demo: false, server_time: Date.now(),
      }));
    }
    if (u.indexOf("/api/messages") === 0) {
      return Promise.resolve(jsonResp({
        items: [{
          id: 1, mid: "v1", gid: 101, ts: Date.now() - 60000,
          sender_id: 22, sender_name: "乙", text: "", raw_text: "", own_text: "",
          media_type: 0, kind: "video",
          video: { oid: OID, play: "/api/video?oid=" + OID, cover: "", duration: 12, title: "测试视频" },
        }],
      }));
    }
    if (u.indexOf("/api/videoinfo") === 0) {
      infoCalls++;
      return Promise.resolve(jsonResp({
        ok: true, oid: OID, qualities: ["720p", "1080p"], default: "720p",
        duration: 12, cache: true, local: true,
      }));
    }
    if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/profiles") === 0) {
      return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
    }
    if (u.indexOf("/api/status") === 0) return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
    if (u.indexOf("/api/update/check") === 0) {
      return Promise.resolve(jsonResp({ ok: true, demo: true, current: "0.6.4", update_available: false }));
    }
    if (u.indexOf("/api/video") === 0) return Promise.resolve(jsonResp({ ok: true }));
    return Promise.resolve(jsonResp({}));
  };

  function FakeWS() { this.readyState = 1; this.url = ""; }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  // 媒体元素桩：记录进度跳转 / 播放调用，不真实解码
  window.__vq = { seeks: [], plays: [], loads: [] };
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
    configurable: true,
    get: function () { return Number(this.__ct) || 0; },
    set: function (v) { this.__ct = Number(v) || 0; window.__vq.seeks.push(this.__ct); },
  });
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get: function () { return false; },
  });
  // src 只记录不真正发起媒体请求（否则无头 Chrome 拿到 404 会触发 error，把播放器整块换掉）
  Object.defineProperty(HTMLMediaElement.prototype, "src", {
    configurable: true,
    get: function () { return this.__src || ""; },
    set: function (v) { this.__src = String(v); },
  });
  HTMLMediaElement.prototype.load = function () {
    var self = this;
    window.__vq.loads.push(self.__src || "");
    setTimeout(function () { self.dispatchEvent(new Event("loadeddata")); }, 0);
  };
  HTMLMediaElement.prototype.play = function () {
    window.__vq.plays.push(this.__src || "");
    return Promise.resolve();
  };

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", "101");
    localStorage.setItem("wcd.compact", "0");
  } catch (e) {}

  function until(fn, ms) {
    var end = Date.now() + (ms || 5000);
    return new Promise(function (resolve, reject) {
      (function tick() {
        var v = null;
        try { v = fn(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (Date.now() > end) return reject(new Error("等待超时"));
        setTimeout(tick, 30);
      })();
    });
  }

  var result = { ok: false, stage: "boot", error: "" };
  function finish() {
    var pre = document.createElement("pre");
    pre.id = "vq-result";
    pre.hidden = true;
    pre.textContent = JSON.stringify(result);
    document.body.appendChild(pre);
  }
  window.addEventListener("error", function (e) {
    if (!result.ok) { result.error = String((e && e.message) || e); finish(); }
  });

  window.addEventListener("load", function () {
    (async function () {
      try {
        result.stage = "wait-card";
        var card = await until(function () { return document.querySelector(".m-video-card"); });
        result.stage = "click-card";
        card.click();
        var chip = await until(function () {
          var c = document.querySelector(".m-video-box .v-q");
          return c && !c.hidden ? c : null;
        });
        var vid = await until(function () { return document.querySelector(".m-video-box video"); });
        var before = {
          chip: String(chip.textContent || "").trim(),
          chipHidden: chip.hidden,
          src: vid.src,
          infoCalls: infoCalls,
        };
        // 进度 5.5 秒后点清晰度角标：应切到下一档（720p → 1080p），保留进度并继续播放
        vid.__ct = 5.5;
        window.__vq.seeks.length = 0;
        window.__vq.plays.length = 0;
        result.stage = "click-chip";
        chip.click();
        await until(function () {
          return /[?&]q=1080p\b/.test(vid.src) && window.__vq.seeks.indexOf(5.5) >= 0;
        });
        await new Promise(function (r) { setTimeout(r, 60); });
        var after = {
          chip: String(chip.textContent || "").trim(),
          chipHidden: chip.hidden,
          src: vid.src,
          currentTime: vid.currentTime,
          seeks: window.__vq.seeks.slice(),
          plays: window.__vq.plays.slice(),
          infoCalls: infoCalls,
        };
        result.ok = true;
        result.stage = "done";
        result.data = { before: before, after: after };
      } catch (e) {
        result.error = String((e && e.stack) || e);
      }
      finish();
    })();
  });
})();
