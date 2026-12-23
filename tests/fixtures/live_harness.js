/* 实况照片（live photo）悬停对齐回归夹具（离线、假数据、无真实媒体）
 * ------------------------------------------------------------------
 * 只在 headless Chromium 里跑：真实 frontend/app.js + frontend/style.css，
 * 后端全部用假响应（不连微博、不碰真实数据库、不开 8766）。
 * 图片用内联 SVG（只提供固有宽高比），视频用元数据桩（videoWidth/Height + play/pause），
 * 不加载任何真实图片/视频字节。
 *
 * 页面在 app.js 之前引入本文件；用 ?s=<scenario> 选择用例。
 * 结果写进 <pre id="mg-result">（JSON），由 tests/live_photo.browser.test.js 读取断言。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  var G1 = 111, G2 = 222;                  // 111 = 左栏，222 = 右栏（mergeGids 顺序）
  var BASE = new Date(2026, 10, 20, 10, 0, 0).getTime();
  var _uid = 7000;

  // ── 假后端 ───────────────────────────────────────────────
  var FIX = { items: [], bootstrap: null, favorites: [], favoriteCalls: [] };
  var SLOW_URL = "";                       // 预加载进度用例的“大图”地址
  var SLOW_GIF = (function () {
    var bin = atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7");
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  })();
  function slowFetch() {
    var step = 0;
    return Promise.resolve({
      ok: true, status: 200,
      headers: { get: function (k) {
        if (k.toLowerCase() === "content-length") return String(SLOW_GIF.length);
        if (k.toLowerCase() === "content-type") return "image/gif";
        return null;
      } },
      body: { getReader: function () { return { read: function () {
        return new Promise(function (res) {
          setTimeout(function () {
            if (step === 0) {
              step = 1;
              res({ done: false, value: SLOW_GIF.slice(0, 20) });
            } else if (step === 1) {
              step = 2;
              res({ done: false, value: SLOW_GIF.slice(20) });
            } else {
              res({ done: true });
            }
          }, 140);
        });
      } }; } },
    });
  }
  function jsonResp(obj) {
    var copy = obj == null ? obj : JSON.parse(JSON.stringify(obj));
    return { ok: true, status: 200, json: function () { return Promise.resolve(copy); } };
  }
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (SLOW_URL && u === SLOW_URL) return slowFetch();
    if (u.indexOf("/api/") === 0) {
      if (u.indexOf("/api/bootstrap") === 0) {
        return Promise.resolve(jsonResp(FIX.bootstrap || {
          groups: [], read: {}, owners: {}, ai: null,
          send: { enabled: false, cred: "testcred" }, live: { connected: false, state: "idle" },
        }));
      }
      if (u.indexOf("/api/messages") === 0) return Promise.resolve(jsonResp({ items: FIX.items }));
      if (u === "/api/favorites/from-message") {
        FIX.favoriteCalls.push(JSON.parse((opts || {}).body || "{}"));
        var item = { id: "a".repeat(64), name: "示例.gif", format: "GIF",
          mime: "image/gif", animated: true, width: 16, height: 12 };
        FIX.favorites = [item];
        return Promise.resolve(jsonResp({ ok: true, item: item, duplicate: false }));
      }
      if (u === "/api/favorites") return Promise.resolve(jsonResp({ items: FIX.favorites }));
      if (/^\/api\/favorites\/[0-9a-f]{64}\/raw$/.test(u)) {
        return Promise.resolve({ ok: true, status: 200, blob: function () {
          return Promise.resolve(new Blob([new Uint8Array([71, 73, 70, 56, 57, 97])],
                                          { type: "image/gif" }));
        }});
      }
      if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
      if (u.indexOf("/api/profiles") === 0) {
        return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
      }
      if (u.indexOf("/api/status") === 0) {
        return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
      }
      return Promise.resolve(jsonResp({}));
    }
    return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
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
    localStorage.setItem("wcd.gid", "merge");
    localStorage.setItem("wcd.compact", "0");
    localStorage.setItem("wcd.follow", "0");
    try {
      localStorage.setItem("wcd.present", JSON.stringify({
        v: 4,
        enhance: { ownerBubble: true, antiRecall: true },
        optimize: { linkCards: "enhanced", quoteParse: "enhanced", textEnhance: "enhanced", systemTemplate: "enhanced", mediaCards: "enhanced" },
      }));
    } catch (e) {}

  } catch (e) {}

  // ── 视频元数据桩（不使用真实媒体）─────────────────────────
  var VIDMETA = { w: 0, h: 0, fail: false, rejectPlay: false, deferred: false };
  var PENDING_PLAYS = [];
  window.__livePendingPlays = function () { return PENDING_PLAYS.length; };
  window.__liveRejectPending = function () {
    var ps = PENDING_PLAYS.splice(0);
    ps.forEach(function (p) { p.rej(new Error("late play rejection")); });
  };
  var realCreate = document.createElement.bind(document);
  function stubVideo(n) {
    var src = "", ready = false, playing = false;
    Object.defineProperty(n, "src", {
      get: function () { return src; },
      set: function (v) {
        src = String(v);
        n.__srcSets = (n.__srcSets || 0) + 1;   // 记赋值次数：点开时不该重新设 src
        setTimeout(function () {
          if (VIDMETA.fail) { n.dispatchEvent(new Event("error")); return; }
          ready = true;
          n.dispatchEvent(new Event("loadedmetadata"));
        }, 15);
      },
      configurable: true,
    });
    Object.defineProperty(n, "videoWidth", { get: function () { return ready ? VIDMETA.w : 0; } });
    Object.defineProperty(n, "videoHeight", { get: function () { return ready ? VIDMETA.h : 0; } });
    Object.defineProperty(n, "paused", { get: function () { return !playing; }, configurable: true });
    n.play = function () {
      playing = true;
      if (VIDMETA.rejectPlay) return Promise.reject(new Error("play() rejected (no media error)"));
      if (VIDMETA.deferred) {
        return new Promise(function (res, rej) { PENDING_PLAYS.push({ res: res, rej: rej }); });
      }
      return Promise.resolve();
    };
    n.pause = function () { playing = false; };
  }
  document.createElement = function (tag) {
    var n = realCreate(tag);
    if (String(tag).toLowerCase() === "video") stubVideo(n);
    return n;
  };

  // ResizeObserver 记账：验证「只在有效悬停期间观察，退出即断开」
  // （页面里还有布局用的观察器，所以按「观察了哪个元素」过滤，不能只数总数）
  var ROS = { observers: [], fires: 0 };
  var RealRO = window.ResizeObserver;
  window.ResizeObserver = function (cb) {
    var inst = new RealRO(function (entries, obs) { ROS.fires++; cb(entries, obs); });
    var rec = { els: new Set(), inst: inst };
    ROS.observers.push(rec);
    return {
      observe: function (t) { rec.els.add(t); inst.observe(t); },
      unobserve: function (t) { rec.els.delete(t); inst.unobserve(t); },
      disconnect: function () { rec.els.clear(); inst.disconnect(); },
    };
  };
  function roCount(el) {
    return ROS.observers.filter(function (r) { return r.els.has(el); }).length;
  }

  // ── 工具 ─────────────────────────────────────────────────
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function listNode() { return document.getElementById("msg-list"); }
  function st() { return window.__wcd.state(); }
  function r1(v) { return Math.round(v * 10) / 10; }
  function rect(n) {
    if (!n) return null;
    var r = n.getBoundingClientRect();
    return { x: r1(r.left), y: r1(r.top), w: r1(r.width), h: r1(r.height),
             right: r1(r.right), bottom: r1(r.bottom) };
  }
  function imgURI(w, h) {
    return "data:image/svg+xml," + encodeURIComponent(
      "<svg xmlns='http://www.w3.org/2000/svg' width='" + w + "' height='" + h + "'>" +
      "<rect width='" + w + "' height='" + h + "' fill='#9aa'/></svg>");
  }
  var _mid = 0;
  function liveMsg(gid, sec, w, h, video) {
    _mid += 1;
    return {
      id: 8000 + _mid, mid: gid + "-live-" + _mid, gid: gid, ts: BASE + sec * 1000,
      sender_id: gid === G1 ? 11 : 22, sender_name: gid === G1 ? "甲" : "乙",
      text: "实况", own_text: "实况", media_type: 0, kind: "image",
      images: [imgURI(w, h)], live: { video: video || "fake-live://clip" },
    };
  }
  function plainMsg(gid, sec, text) {
    _mid += 1;
    return {
      id: 8000 + _mid, mid: gid + "-txt-" + _mid, gid: gid, ts: BASE + sec * 1000,
      sender_id: gid === G1 ? 11 : 22, sender_name: gid === G1 ? "甲" : "乙",
      text: text, own_text: text, media_type: 0, kind: "normal",
    };
  }
  function imageMsg(gid, sec, w, h) {
    _mid += 1;
    return {
      id: 8000 + _mid, mid: gid + "-img-" + _mid, gid: gid, ts: BASE + sec * 1000,
      sender_id: gid === G1 ? 11 : 22, sender_name: gid === G1 ? "甲" : "乙",
      text: "", own_text: "", media_type: 1, kind: "image",
      images: [imgURI(w, h)],
    };
  }
  function groupsFix() {
    return { groups: [
      { gid: G1, name: "左群", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
      { gid: G2, name: "右群", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
    ], read: {}, owners: {}, ai: null, send: { enabled: false, cred: "testcred" }, live: { connected: false, state: "idle" } };
  }
  async function booted() {
    for (var i = 0; i < 200; i++) {
      if (window.__wcd && st() && st().mode === "live" && listNode().children.length) {
        await wait(400);
        return true;
      }
      await wait(50);
    }
    throw new Error("app.js 没能在夹具里启动（bootstrap 失败？）");
  }
  function colOf(gid) { return document.querySelector('.mg-col[data-gid="' + gid + '"]'); }
  function liveGrid(gid) {
    var c = colOf(gid);
    return c ? c.querySelector(".m-images.has-live") : null;
  }
  function setCols(l, r) {
    colOf(G1).style.flex = "0 0 " + l + "px";
    colOf(G2).style.flex = "0 0 " + r + "px";
  }
  async function imgReady(img) {
    for (var i = 0; i < 100; i++) {
      if (img && img.complete && img.naturalWidth) return true;
      await wait(30);
    }
    return false;
  }
  function hover(img) { img.dispatchEvent(new MouseEvent("mouseenter")); }
  function leave(img) { img.dispatchEvent(new MouseEvent("mouseleave")); }

  // ── 用例 ─────────────────────────────────────────────────
  var SCEN = {};
  function def(n, fn) { SCEN[n] = fn; }

  // 1. 横图 + 宽栏（旧实现在这里多铺 60px 以上）：对齐、悬停空白不播放、退出恢复、点击进灯箱
  def("landscapeWide", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600), plainMsg(G2, 2, "文字")];
    VIDMETA.w = 1200; VIDMETA.h = 600;
    await booted();
    setCols(520, 340);
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    var ready = await imgReady(img);
    var out = { ready: ready, imgBefore: rect(img), gridBefore: rect(grid) };
    out.oldOverlayW = out.gridBefore.w;            // 旧实现：视频按 grid 宽铺开
    out.oldExtraPx = r1(out.gridBefore.w - out.imgBefore.w);

    hover(img);
    await wait(300);
    var vid = grid.querySelector("video");
    out.vid = rect(vid);
    out.badge = rect(grid.querySelector(".live-badge"));
    out.vidTransform = vid ? (vid.style.transform || "") : null;
    out.playing = vid ? !vid.paused : null;
    out.vidDisplayWhileHover = vid ? getComputedStyle(vid).display : null;

    // 悬停退出：视频收起、图片仍是可见的
    leave(img);
    await wait(150);
    out.afterLeaveDisplay = vid ? getComputedStyle(vid).display : null;
    out.imgVisibleAfterLeave = img ? getComputedStyle(img).display !== "none" : false;

    // 悬停在 grid 多出来的空白带（不在图片矩形内）不得开始播放
    grid.dispatchEvent(new MouseEvent("mouseenter"));
    await wait(150);
    out.blankEnterDisplay = vid ? getComputedStyle(vid).display : null;
    out.blankPlaying = vid ? !vid.paused : null;

    // 点击图片进灯箱（灯箱播放同一实况地址，不加载真实媒体）
    img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wait(300);
    out.lightboxOpen = !document.getElementById("lightbox").classList.contains("hidden");
    out.lightboxVideoShown = !document.getElementById("lightbox-video").classList.contains("hidden");
    var cl = document.getElementById("lightbox-close");
    if (cl) cl.click();
    return out;
  });

  // 2. 竖图 / 正方形：旋转纠正按照片自身比例判断，转后外接矩形须与图片一致
  def("rotations", async function () {
    FIX.items = [liveMsg(G1, 1, 800, 800), liveMsg(G2, 2, 600, 1200)];
    await booted();
    setCols(420, 420);
    await wait(300);
    var out = {};
    // 竖图 600×1200（视频存成 1200×600，rotation 未被浏览器应用）→ 需要旋转
    var gp = liveGrid(G2), ip = gp.querySelector("img.m-image");
    await imgReady(ip);
    VIDMETA.w = 1200; VIDMETA.h = 600;
    hover(ip);
    await wait(300);
    var vp = gp.querySelector("video");
    out.portrait = { img: rect(ip), vid: rect(vp), transform: vp ? vp.style.transform : null };
    leave(ip);
    await wait(100);
    // 正方形 800×800（视频 1440×1440）→ 不得旋转
    var gs = liveGrid(G1), is = gs.querySelector("img.m-image");
    await imgReady(is);
    VIDMETA.w = 1440; VIDMETA.h = 1440;
    hover(is);
    await wait(300);
    var vs = gs.querySelector("video");
    out.square = { img: rect(is), vid: rect(vs), transform: vs ? vs.style.transform : null };
    leave(is);
    return out;
  });

  // 3. 悬停期间尺寸变化（栏宽/窗口 + 图片加载完成）必须重新校准；退出后观察器断开
  def("resizeDuringHover", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600), plainMsg(G2, 2, "文字")];
    VIDMETA.w = 1200; VIDMETA.h = 600;
    await booted();
    setCols(240, 500);                       // 窄栏：图片被可用宽度压到 min(300px,100%)
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    await imgReady(img);
    hover(img);
    await wait(250);
    var vid = grid.querySelector("video");
    var out = { roDuringHover: roCount(img), first: { img: rect(img), vid: rect(vid) } };
    // 双栏宽度变化（真实浏览器会同时发 window resize）
    setCols(560, 300);
    window.dispatchEvent(new Event("resize"));
    await wait(250);
    out.grown = { img: rect(img), vid: rect(vid), grid: rect(grid) };
    setCols(360, 500);
    window.dispatchEvent(new Event("resize"));
    await wait(250);
    out.shrunk = { img: rect(img), vid: rect(vid) };
    // 图片延迟加载完成：改盒子尺寸后触发 load，同样要重新校准
    img.style.maxWidth = "220px";
    img.dispatchEvent(new Event("load"));
    await wait(150);
    out.afterImgLoad = { img: rect(img), vid: rect(vid) };
    leave(img);
    await wait(200);
    out.roAfterLeave = roCount(img);
    out.displayAfterLeave = vid ? getComputedStyle(vid).display : null;
    out.imgVisible = getComputedStyle(img).display !== "none";
    return out;
  });

  // 4. 视频出错：移除覆盖层、恢复图片、观察器断开
  def("errorRestore", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600)];
    VIDMETA.w = 1200; VIDMETA.h = 600; VIDMETA.fail = true;
    await booted();
    setCols(520, 340);
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    await imgReady(img);
    hover(img);
    await wait(300);
    var out = {
      videos: grid.querySelectorAll("video").length,
      imgDisplay: getComputedStyle(img).display,
      imgVisibleFn: img.getClientRects().length > 0,
      roLive: roCount(img),
      badge: rect(grid.querySelector(".live-badge")),
      img: rect(img),
    };
    leave(img);
    await wait(100);
    return out;
  });

  // 5. play() Promise 拒绝且没有 media error：覆盖层必须收起释放，下一轮还能正常播放
  def("playReject", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600)];
    VIDMETA.w = 1200; VIDMETA.h = 600; VIDMETA.rejectPlay = true;
    await booted();
    setCols(520, 340);
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    await imgReady(img);
    hover(img);
    await wait(350);
    var out = {
      videosAfterReject: grid.querySelectorAll("video").length,
      roAfterReject: roCount(img),
      imgVisible: getComputedStyle(img).display !== "none",
      badge: rect(grid.querySelector(".live-badge")),
      img: rect(img),
    };
    // 下一轮播放不能被上一轮的拒绝误伤
    VIDMETA.rejectPlay = false;
    hover(img);
    await wait(300);
    var v2 = grid.querySelector("video");
    out.videosNextRound = grid.querySelectorAll("video").length;
    out.nextRoundDisplay = v2 ? getComputedStyle(v2).display : null;
    out.nextRoundPlaying = v2 ? !v2.paused : null;
    leave(img);
    await wait(100);
    return out;
  });

  // 6. 悬停中节点被切群移除（不触发 mouseleave）：resize/RO 回调必须 hide + disarm
  def("detachedDuringHover", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600)];
    VIDMETA.w = 1200; VIDMETA.h = 600;
    await booted();
    setCols(520, 340);
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    await imgReady(img);
    hover(img);
    await wait(250);
    var v = grid.querySelector("video");
    var out = { roDuringHover: roCount(img) };
    // 模拟切群：消息节点被整块移除，且不会派发 mouseleave
    grid.remove();
    out.imgConnected = img.isConnected;
    out.gridConnected = grid.isConnected;
    window.dispatchEvent(new Event("resize"));
    await wait(200);
    out.roAfterDetach = roCount(img);
    out.displayAfterDetach = v ? (v.style.display || "") : null;
    out.pausedAfterDetach = v ? v.paused : null;
    out.videosAfterDetach = grid.querySelectorAll("video").length;
    return out;
  });

  // 7. 迟到的 play() 拒绝（用户已移出并开始新一轮）：不得释放新视频
  def("lateReject", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600)];
    VIDMETA.w = 1200; VIDMETA.h = 600; VIDMETA.deferred = true;
    await booted();
    setCols(520, 340);
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    await imgReady(img);
    hover(img);
    await wait(250);
    var out = { pending: window.__livePendingPlays() };
    leave(img);
    await wait(100);
    VIDMETA.deferred = false;                 // 第二轮正常 resolve
    hover(img);
    await wait(250);
    window.__liveRejectPending();             // 第一轮的 Promise 现在才拒绝
    await wait(200);
    var v = grid.querySelector("video");
    out.videos = grid.querySelectorAll("video").length;
    out.displayAfterLateReject = v ? getComputedStyle(v).display : null;
    out.playingAfterLateReject = v ? !v.paused : null;
    out.roAfterLateReject = roCount(img);
    leave(img);
    await wait(100);
    out.displayAfterLeave = v ? getComputedStyle(v).display : null;
    return out;
  });

  // 8. 带发送栏时的图片收藏入口：点一下直接发送（不再有预览/确认条）。
  def("favoritePicker", async function () {
    FIX.bootstrap.send = { enabled: true, own_uid: 11, cred: "testcred", max_image: 25 * 1048576 };
    var msg = liveMsg(G1, 1, 1200, 600);
    msg.media_type = 1;
    FIX.items = [msg, plainMsg(G2, 2, "文字")];
    await booted();
    setCols(520, 340);
    await wait(200);
    var grid = liveGrid(G1), img = grid.querySelector("img.m-image");
    await imgReady(img);
    var out = { imageBefore: rect(img) };
    var star = grid.querySelector(".m-fav-btn");
    if (!star) throw new Error("图片没有收藏入口");
    star.click();
    await wait(150);
    out.star = star.textContent;
    out.calls = FIX.favoriteCalls;
    document.getElementById("cp-emoji").click();
    document.querySelector('[data-emoji-tab="fav"]').click();
    await wait(200);
    var pick = document.querySelector(".cp-fav-pick");
    if (!pick) throw new Error("收藏列表没有出现新条目");
    out.pickTitle = pick.title;
    out.previewGone = !document.getElementById("cp-fav-preview");
    // 发送走假 XHR（只记录调用，不连后端），避免 file:// 下的网络错误影响断言。
    var sent = [];
    window.XMLHttpRequest = function () {
      var self = this;
      this.upload = {}; this.status = 200; this.responseText = "";
      this.open = function (m, u) { self.url = u; };
      this.setRequestHeader = function () {};
      this.send = function () {
        sent.push(self.url);
        setTimeout(function () {
          self.responseText = JSON.stringify({ ok: true, name: "示例.gif", url: "https://example.com/x.gif" });
          if (self.upload.onload) self.upload.onload();
          if (self.onload) self.onload();
        }, 0);
      };
    };
    pick.click();
    await wait(400);
    out.sent = sent;
    out.previewStillGone = !document.getElementById("cp-fav-preview");
    out.status = (document.getElementById("cp-status") || {}).textContent || "";
    out.imageAfter = rect(img);
    return out;
  });

  // 9. 悬停中直接点开：必须是同一个 <video> 搬进灯箱（不重新设 src、不重新加载），
  //    关闭后收回消息列表并暂停/静音。
  def("promoteContinuity", async function () {
    FIX.items = [liveMsg(G1, 1, 1200, 600), plainMsg(G2, 2, "文字")];
    VIDMETA.w = 1200; VIDMETA.h = 600;
    await booted();
    setCols(520, 340);
    await wait(300);
    var grid = liveGrid(G1), img = grid && grid.querySelector("img.m-image");
    await imgReady(img);
    hover(img);
    await wait(300);
    var vid = grid.querySelector("video");
    var out = { srcSetsBefore: vid ? (vid.__srcSets || 0) : -1,
                playingBefore: vid ? !vid.paused : null };

    img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wait(600);                 // 进入动画 220ms + 兜底收尾
    var lb = document.getElementById("lightbox");
    var lvid = document.getElementById("lightbox-video");
    out.open = !lb.classList.contains("hidden");
    out.inLightbox = !!vid && vid.parentNode === lb;
    out.sameNode = lb.querySelector("video.lb-live") === vid;
    out.hasLbLive = !!lb.querySelector("video.lb-live");
    out.fallbackHidden = lvid.classList.contains("hidden");
    out.fallbackSrc = lvid.getAttribute("src") || "";
    out.srcSetsAfterOpen = vid ? (vid.__srcSets || 0) : -1;
    out.playingInLightbox = vid ? !vid.paused : null;
    out.muted = vid ? vid.muted : null;
    out.controls = vid ? vid.controls : null;
    out.liveClass = vid ? vid.className : "";
    out.inlineStyle = vid ? (vid.getAttribute("style") || "") : "missing";
    out.imgHidden = document.getElementById("lightbox-img").classList.contains("hidden");

    document.getElementById("lightbox-close").click();
    await wait(500);                 // 退出动画 220ms + 兜底收尾
    out.closed = lb.classList.contains("hidden");
    out.backInGrid = !!vid && vid.parentNode === grid;
    out.pausedAfterClose = vid ? vid.paused : null;
    out.displayAfterClose = vid ? getComputedStyle(vid).display : null;
    out.mutedAfterClose = vid ? vid.muted : null;
    out.controlsAfterClose = vid ? vid.controls : null;
    out.videosInGrid = grid.querySelectorAll("video").length;

    // 再悬停：同一个元素、同一个 src，继续能播
    hover(img);
    await wait(250);
    out.playingAgain = vid ? !vid.paused : null;
    out.srcSetsFinal = vid ? (vid.__srcSets || 0) : -1;
    leave(img);
    await wait(100);
    return out;
  });

  // 10. 灯箱序列：普通图片 + 实况照片 + 普通图片，左右翻页要按时间串联；
  //     翻到实况时默认播视频，翻走要收掉视频、恢复图片。
  def("galleryLive", async function () {
    FIX.items = [imageMsg(G1, 1, 900, 600), liveMsg(G2, 2, 1200, 600),
                 imageMsg(G1, 3, 800, 800)];
    VIDMETA.w = 1200; VIDMETA.h = 600;
    await booted();
    setCols(520, 340);
    await wait(300);
    var first = document.querySelector('.mg-col[data-gid="' + G1 + '"] img.m-image');
    await imgReady(first);
    var out = {};
    first.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wait(700);
    var lb = document.getElementById("lightbox");
    var lvid = document.getElementById("lightbox-video");
    out.open = !lb.classList.contains("hidden");
    out.firstCount = (document.getElementById("lb-count") || {}).textContent || "";
    out.firstVideoHidden = lvid.classList.contains("hidden");
    document.getElementById("lb-next").click();
    await wait(700);
    out.secondCount = (document.getElementById("lb-count") || {}).textContent || "";
    out.secondVideoShown = !lvid.classList.contains("hidden");
    out.secondImageHidden = document.getElementById("lightbox-img").classList.contains("hidden");
    out.secondVideoSrc = lvid.getAttribute("src") || "";
    var toggle = document.getElementById("lb-live-toggle");
    out.liveToggleVisible = !!toggle && !toggle.classList.contains("hidden");
    if (toggle) {
      toggle.click();
      await wait(350);
      out.afterStillVideoHidden = lvid.classList.contains("hidden");
      out.afterStillImageHidden = document.getElementById("lightbox-img").classList.contains("hidden");
      toggle.click();
      await wait(350);
      out.afterVideoVideoShown = !lvid.classList.contains("hidden");
      out.afterVideoImageHidden = document.getElementById("lightbox-img").classList.contains("hidden");
    }
    document.getElementById("lb-next").click();
    await wait(700);
    out.thirdCount = (document.getElementById("lb-count") || {}).textContent || "";
    out.thirdVideoHidden = lvid.classList.contains("hidden");
    out.thirdImageHidden = document.getElementById("lightbox-img").classList.contains("hidden");
    document.getElementById("lightbox-close").click();
    await wait(500);
    out.closed = lb.classList.contains("hidden");
    return out;
  });

  // 11. 点开大图先在小图上跑进度；加载完成才打开灯箱，并从小图当前位置弹出。
  def("preloadOverlay", async function () {
    SLOW_URL = imgURI(1200, 800);
    var msg = imageMsg(G1, 1, 1200, 800);
    msg.images = [SLOW_URL];
    FIX.items = [msg];
    await booted();
    setCols(520, 340);
    await wait(300);
    var img = document.querySelector('.mg-col[data-gid="' + G1 + '"] img.m-image');
    await imgReady(img);
    var out = { before: rect(img) };
    img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await wait(180);
    var pre = document.querySelector(".img-load-badge");
    out.preOpen = !!pre;
    out.prePct = pre ? (pre.querySelector(".img-load-pct") || {}).textContent || "" : "";
    out.lightboxClosed = document.getElementById("lightbox").classList.contains("hidden");
    // 加载期间消息位置变化：遮罩跟随小图；完成后起点也要用新位置
    img.closest(".msg").style.marginTop = "40px";
    await wait(220);
    out.moved = rect(img);
    out.preRect = pre ? rect(pre) : null;
    await wait(700);
    var lb = document.getElementById("lightbox");
    out.open = !lb.classList.contains("hidden");
    out.preGone = !document.querySelector(".img-load-badge");
    out.progressHidden = document.getElementById("lightbox-progress").classList.contains("hidden");
    var limg = document.getElementById("lightbox-img");
    out.imgShown = !limg.classList.contains("hidden") && limg.naturalWidth > 0;
    out.imgSrcIsBlob = String(limg.src || "").indexOf("blob:") === 0;
    document.getElementById("lightbox-close").click();
    await wait(500);
    out.closed = lb.classList.contains("hidden");
    return out;
  });

  // 长图灯箱也要和普通图片一样走 FLIP 打开/关闭动画（从缩略图飞入 / 缩回）
  def("longMotion", async function () {
    // Exercise animations with an explicit motion preference; CI hosts may
    // disable animations at OS level. Also test the reduced-motion path.
    var query = "(prefers-reduced-motion: reduce)";
    var nativeMatchMedia = window.matchMedia.bind(window);
    var nativeReduced = nativeMatchMedia(query).matches;
    var reduced = Q.get("reduced") === "1";
    window.matchMedia = function (q) {
      if (q !== query) return nativeMatchMedia(q);
      return { matches: reduced, media: q };
    };
    FIX.items = [imageMsg(G1, 1, 600, 3000)];
    await booted();
    setCols(520, 340);
    await wait(300);
    var img = document.querySelector('.mg-col[data-gid="' + G1 + '"] img.m-image');
    await imgReady(img);
    var out = { thumb: rect(img), nativeReduced: nativeReduced, reduced: reduced };
    var lb = document.getElementById("lightbox");
    var limg = document.getElementById("lightbox-img");
    // 用 MutationObserver 同步记录 style 变化：产品在 rAF 里设 transition/transform，并在
    // transitionend / 兜底定时器里清理。轮询 setTimeout 在虚拟时间下可能错过这段短暂状态，
    // 观察者回调在每次属性写入后必定执行，能可靠捕获真实动画状态（并非放宽断言）。
    // CSSOM may serialize 300ms as 0.3s. Compare the actual longhand
    // property and duration rather than the shorthand's text representation.
    function hasTransformTransition(ms) {
      var dur = limg.style.transitionDuration || "";
      var durationMs = dur.endsWith("ms") ? parseFloat(dur) : (dur.endsWith("s") ? parseFloat(dur) * 1000 : NaN);
      return limg.style.transitionProperty === "transform" && Math.abs(durationMs - ms) < 0.001;
    }
    function observeFlight(ms) {
      var seen = { trans: "", tf: "", long: false, history: [] };
      var mo = new MutationObserver(function () {
        if (seen.history.length < 30) seen.history.push({ property: limg.style.transitionProperty, duration: limg.style.transitionDuration, transform: limg.style.transform, hidden: lb.classList.contains("hidden"), long: lb.classList.contains("lb-long") });
        if (seen.trans || lb.classList.contains("hidden")) return;
        if (hasTransformTransition(ms)) {
          seen.trans = limg.style.transition;
          seen.tf = limg.style.transform || "";
          seen.long = lb.classList.contains("lb-long");
        }
      });
      mo.observe(limg, { attributes: true, attributeFilter: ["style"] });
      return { seen: seen, stop: function () { mo.disconnect(); } };
    }
    var enter = observeFlight(300);
    out.dbgClick = { connected: img.isConnected, rect: rect(img), n: img.getClientRects().length };
    img.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    for (var i = 0; i < 320 && !enter.seen.trans; i++) await wait(16);
    enter.stop();
    var seen = enter.seen;
    out.dbgAfter = { anims: limg.getAnimations ? limg.getAnimations().length : -1, op: limg.style.opacity || "", hidden: limg.classList.contains("hidden"), lbHidden: lb.classList.contains("hidden"), src: !!limg.getAttribute("src") };
    out.enterHistory = seen.history;
    out.enterAnimated = !!seen.trans;
    out.enterTransform = seen.tf;
    out.enterLong = seen.long;
    await wait(480);
    out.afterEnter = {
      hidden: lb.classList.contains("hidden"),
      long: lb.classList.contains("lb-long"),
      transform: limg.style.transform || "",
      transition: limg.style.transition || "",
      width: limg.style.width || "",
      opacity: limg.style.opacity || "",
      natW: limg.naturalWidth,
      natH: limg.naturalHeight,
    };
    var close = observeFlight(240);
    document.getElementById("lightbox-close").click();
    for (var j = 0; j < 320 && !close.seen.trans; j++) await wait(16);
    close.stop();
    out.closeHistory = close.seen.history;
    out.closeAnimated = !!close.seen.trans;
    out.closeTransform = close.seen.tf;
    await wait(420);
    out.afterClose = {
      hidden: lb.classList.contains("hidden"),
      long: lb.classList.contains("lb-long"),
      transform: limg.style.transform || "",
      width: limg.style.width || "",
    };
    return out;
  });

  // ── 运行 ─────────────────────────────────────────────────
  var RES = { scenario: SC, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("mg-result");
    if (!pre) { pre = document.createElement("pre"); pre.id = "mg-result"; document.body.appendChild(pre); }
    pre.textContent = JSON.stringify(RES);
  }
  window.addEventListener("error", function (e) { RES.errors.push(String(e.message || e)); put(); });
  window.addEventListener("unhandledrejection", function (e) {
    RES.errors.push("rejection: " + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason));
    put();
  });

  (async function () {
    try {
      var fn = SCEN[SC];
      if (!fn) throw new Error("未知用例: " + SC);
      FIX.bootstrap = groupsFix();
      RES.data = await fn();
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
    RES.done = true;
    put();
  })();
})();
