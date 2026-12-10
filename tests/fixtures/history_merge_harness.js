/* 首次回填 / 历史批次归并回归夹具（离线、假数据、单群）
 * ------------------------------------------------------------------
 * 只在 headless Chromium 里跑：真实 frontend/app.js + frontend/style.css，
 * 后端全部用假响应（不连微博、不碰真实数据库、不开 8766）。
 *
 * 页面在 app.js 之前引入本文件；用 ?s=<scenario> 选择用例。
 * 结果写进 <pre id="mg-result">（JSON），由 tests/history_merge.browser.test.js 读取断言。
 *
 * 覆盖用户报的两个界面问题：
 *   ① 首次回填分两批推送（先较新 50 条、再较早 50 条）→ 老消息必须排在前面，不能接在尾巴后面；
 *   ② 第一批消息上屏后「这个群还没有本地消息」必须消失（真没消息/全被黑名单隐藏时才保留）。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  var G1 = 111, G2 = 222;                  // 单群用 G1；合并视图用例两个群
  var BASE = new Date(2026, 10, 20, 10, 0, 0).getTime();
  var _uid = 9000;

  // 一条普通消息；id / mid 按创建顺序递增（真实库 rowid 就是这么涨的），mid 唯一
  function mkMsg(sec, text, extra) {
    _uid += 1;
    return Object.assign({
      id: 20000 + _uid,
      mid: "m-" + _uid,
      gid: G1,
      ts: BASE + Math.round(sec * 1000),
      sender_id: 11,
      sender_name: "甲",
      text: text,
      own_text: text,
      media_type: 0,
      kind: "normal",
    }, extra || {});
  }
  // 从 from 到 to（含）每秒一条：批内按时间从旧到新
  function buildMsgs(from, to) {
    var out = [];
    for (var s = from; s <= to; s++) out.push(mkMsg(s, "第 " + s + " 条测试消息，用来撑出滚动高度。"));
    return out;
  }

  // ── 假后端 ───────────────────────────────────────────────
  var FIX = { items: [], bootstrap: null };
  function jsonResp(obj) {
    var copy = obj == null ? obj : JSON.parse(JSON.stringify(obj));
    return { ok: true, status: 200, json: function () { return Promise.resolve(copy); } };
  }
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") === 0) {
      if (u.indexOf("/api/bootstrap") === 0) {
        return Promise.resolve(jsonResp(FIX.bootstrap || {
          groups: [], read: {}, owners: {}, ai: null,
          send: { enabled: false }, live: { connected: false, state: "idle" },
        }));
      }
      if (u.indexOf("/api/messages") === 0) return Promise.resolve(jsonResp({ items: FIX.items }));
      if (u.indexOf("/api/newer") === 0) return Promise.resolve(jsonResp({ items: [] }));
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

  // 假 WebSocket：connectWS 能跑通，但一条真实推送都不会来（测试用 __wcd.event 灌）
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

  // 桌面通知桩：只记录构造参数（headless 里没有真实通知中心）
  var NOTES = [];
  function FakeNotification(title, opts) {
    this.title = String(title || "");
    this.body = (opts && opts.body) || "";
    this.tag = (opts && opts.tag) || "";
    this.onclick = null;
    NOTES.push(this);
  }
  FakeNotification.permission = "granted";
  FakeNotification.requestPermission = function () { return Promise.resolve("granted"); };
  window.Notification = FakeNotification;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", String(G1));
    localStorage.setItem("wcd.compact", "0");
    localStorage.setItem("wcd.follow", "0");       // 默认不自动跟读
    // 阅读位置=最新：首屏贴底落位，不触发「跳到第一条未读」的 1.4s 锚定循环
    // （那套循环会把目标消息钉在固定视口位置，测试里要的可控视口会被它抢走）
    localStorage.setItem("wcd.posmode", "latest");
    if (SC === "mergeRemind") {
      // 合并视图 + 打开桌面通知；阅读位置回到默认（浮标按「未读条数」显隐）
      localStorage.setItem("wcd.gid", "merge");
      localStorage.setItem("wcd.mergegids", "[" + G1 + "," + G2 + "]");
      localStorage.setItem("wcd.notif", "1");
      localStorage.removeItem("wcd.posmode");
    }
    if (SC === "allHidden") {
      // 黑名单「完全不显示」：这批发消息的人全被隐藏
      localStorage.setItem("wcd.blacklist",
        JSON.stringify({ "111": { mode: "drop", ids: [{ id: 11, name: "甲" }] } }));
    }
  } catch (e) {}

  // ── 页面内工具 ───────────────────────────────────────────
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function listNode() { return document.getElementById("msg-list"); }
  function scNode() { return document.getElementById("msg-scroll"); }
  function st() { return window.__wcd.state(); }
  // 真实消息事件入口（handleEvent），和 WS 推送走同一条路
  function push(gid, items) { window.__wcd.event({ type: "messages", gid: gid, items: items }); }
  function domMids() {
    return Array.prototype.map.call(listNode().querySelectorAll(".msg"),
      function (n) { return String(n.dataset.mid); });
  }
  function itemMids() { return (st().items || []).map(function (m) { return String(m.mid); }); }
  function dupCount(arr) {
    var seen = new Set(), dup = 0;
    arr.forEach(function (x) { if (seen.has(x)) dup++; else seen.add(x); });
    return dup;
  }
  function emptyState() { return listNode().querySelector(".empty-state.chat-empty"); }
  function emptyKind() {
    var n = emptyState();
    return n ? (n.dataset.empty || "?") : "";
  }
  function scGap() {
    var sc = scNode();
    return Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight);
  }
  function colMids(gid) {
    var c = listNode().querySelector('.mg-col[data-gid="' + gid + '"]');
    return c ? Array.prototype.map.call(c.querySelectorAll(".msg"),
      function (n) { return String(n.dataset.mid); }) : [];
  }
  function rectOf(mid) {
    var n = listNode().querySelector('.msg[data-mid="' + mid + '"]');
    if (!n) return null;
    var r = n.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom) };
  }
  function firstVisible() {
    var r0 = scNode().getBoundingClientRect();
    var best = null;
    Array.prototype.forEach.call(listNode().querySelectorAll(".msg"), function (n) {
      var r = n.getBoundingClientRect();
      if (r.bottom <= r0.top + 1) return;
      if (!best || r.top < best.r.top) best = { n: n, r: r };
    });
    return best;
  }
  function anchorOff(n) {
    return Math.round((n.getBoundingClientRect().top - scNode().getBoundingClientRect().top) * 10) / 10;
  }

  async function booted() {
    for (var i = 0; i < 240; i++) {
      if (window.__wcd && st() && !st().loading && listNode().children.length) {
        await wait(400);      // 等首屏定位/首轮渲染落定
        return true;
      }
      await wait(50);
    }
    throw new Error("app.js 没能在夹具里启动（bootstrap 失败？）");
  }
  // 等首屏的两种「自动控制视口」状态结束：
  //   ① bootPin：首屏贴底窗口（3s，期间新消息会强制贴底）；
  //   ② jump-stabilize：「跳到第一条未读」的 1.4s 锚定循环。
  // 测试历史插入必须等它们交还控制权，否则视口会被它们按自己的目标钉走。
  async function uiSettled() {
    for (var i = 0; i < 240; i++) {
      var jp = listNode().classList.contains("jump-stabilize");
      var bp = window.__wcd.bootPin ? window.__wcd.bootPin() : false;
      if (!jp && !bp) { await wait(100); return true; }
      await wait(50);
    }
    return false;
  }

  // ── 用例 ─────────────────────────────────────────────────
  var SCEN = {};
  function def(n, fn) { SCEN[n] = fn; }

  function groupsFix() {
    return { groups: [
      { gid: G1, name: "示例群聊", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
      { gid: G2, name: "示例群二", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
    ], read: {}, owners: {}, ai: null, send: { enabled: false }, live: { connected: false, state: "idle" } };
  }

  // 1. 空群首次回填：先较新 50 条、再较早 50 条，然后补抓完成事件
  def("firstFill", async function () {
    FIX.items = [];
    await booted();
    var out = {
      emptyBefore: !!emptyState(),
      emptyTextBefore: emptyState() ? emptyState().textContent : "",
      countBefore: listNode().querySelectorAll(".msg").length,
      itemsBefore: itemMids().length,
    };
    var all = buildMsgs(0, 99);            // 0..99 秒，批内从旧到新
    var older = all.slice(0, 50), newer = all.slice(50);
    out.expectOrder = all.map(function (m) { return m.mid; });

    push(G1, newer);                       // 后台先推较新的 50 条
    await wait(150);
    out.emptyAfterFirst = !!emptyState();
    out.emptyKindAfterFirst = emptyKind();
    out.countAfterFirst = listNode().querySelectorAll(".msg").length;
    out.orderAfterFirst = domMids();

    push(G1, older);                       // 再推较早的 50 条
    await wait(250);
    out.countAfterSecond = listNode().querySelectorAll(".msg").length;
    out.orderAfterSecond = domMids();
    out.itemsAfterSecond = itemMids();
    out.dupAfterSecond = dupCount(domMids());
    out.emptyAfterSecond = !!emptyState();
    out.gapAfterSecond = scGap();

    // 补抓完成：只写库、不经过实时推送，页面要自己校正
    window.__wcd.event({ type: "sync", gid: G1, "new": 100, status: "ok", auto: false });
    await wait(900);
    out.countAfterSync = listNode().querySelectorAll(".msg").length;
    out.orderAfterSync = domMids();
    out.itemsAfterSync = itemMids();
    out.dupAfterSync = dupCount(domMids());
    out.emptyAfterSync = !!emptyState();
    out.gapAfterSync = scGap();
    return out;
  });

  // 2. 两批历史之间夹一条实时消息：顺序仍按 (ts,id)
  def("liveBetween", async function () {
    FIX.items = [];
    await booted();
    var all = buildMsgs(0, 99);
    var older = all.slice(0, 50), newer = all.slice(50, 100);
    push(G1, newer);
    await wait(120);
    var live = mkMsg(120, "夹在两批历史中间的实时消息");
    push(G1, [live]);                       // 正常实时：走尾部追加
    await wait(120);
    var out = {
      orderAfterLive: domMids(), liveMid: live.mid,
      expectAfterLive: newer.concat([live]).map(function (m) { return m.mid; }),
    };
    push(G1, older);                        // 较早的历史随后到
    await wait(250);
    out.count = listNode().querySelectorAll(".msg").length;
    out.order = domMids();
    out.items = itemMids();
    out.expectOrder = older.concat(newer, [live]).map(function (m) { return m.mid; });
    out.dup = dupCount(domMids());
    out.empty = !!emptyState();
    out.gap = scGap();

    window.__wcd.event({ type: "sync", gid: G1, "new": 100, status: "ok", auto: false });
    await wait(900);
    out.orderAfterSync = domMids();
    out.dupAfterSync = dupCount(domMids());
    return out;
  });

  // 3. 用户停在历史里读消息：前面补进更早的一批，不能把视口顶走
  def("readingHistory", async function () {
    FIX.items = buildMsgs(0, 39);           // 首屏 40 条
    await booted();
    await uiSettled();                      // 等首屏贴底窗口/未读跳转交还视口控制权
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    sc.scrollTop = 900;
    await wait(150);
    var fv = firstVisible();
    var out = {
      scBefore: sc.scrollTop,
      anchorMid: fv ? fv.n.dataset.mid : null,
      anchorOff: fv ? anchorOff(fv.n) : null,
      countBefore: listNode().querySelectorAll(".msg").length,
    };
    var older = buildMsgs(-20, -1);         // 20 条更早的
    push(G1, older);
    await wait(80);
    var an = out.anchorMid
      ? listNode().querySelector('.msg[data-mid="' + out.anchorMid + '"]') : null;
    out.anchorOffAfter = an ? anchorOff(an) : null;
    out.scAfter = sc.scrollTop;
    out.count = listNode().querySelectorAll(".msg").length;
    out.order = domMids();
    out.expectOrder = older.concat(FIX.items).map(function (m) { return m.mid; });
    out.dup = dupCount(domMids());
    await wait(700);
    var an2 = out.anchorMid
      ? listNode().querySelector('.msg[data-mid="' + out.anchorMid + '"]') : null;
    out.anchorOffSettled = an2 ? anchorOff(an2) : null;
    out.scSettled = sc.scrollTop;
    out.empty = !!emptyState();
    return out;
  });

  // 4. 补抓补洞：批里有落在列表中间的消息（不是整批都比当前第一条早）
  //    只能整表重建，同样要按 (ts,id) 插到正确位置并保住视口。
  def("midGap", async function () {
    var head = buildMsgs(0, 19);            // 0..19 秒
    var tailMsgs = buildMsgs(40, 59);       // 40..59 秒（20..39 是空洞）
    FIX.items = head.concat(tailMsgs);
    await booted();
    await uiSettled();
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    sc.scrollTop = 380;
    await wait(150);
    var fv = firstVisible();
    var out = {
      scBefore: sc.scrollTop,
      anchorMid: fv ? fv.n.dataset.mid : null,
      anchorOff: fv ? anchorOff(fv.n) : null,
      countBefore: listNode().querySelectorAll(".msg").length,
    };
    var gap = buildMsgs(20, 39);
    push(G1, gap);                          // 中间补洞
    await wait(80);
    var an = out.anchorMid
      ? listNode().querySelector('.msg[data-mid="' + out.anchorMid + '"]') : null;
    out.anchorOffAfter = an ? anchorOff(an) : null;
    out.scAfter = sc.scrollTop;
    out.count = listNode().querySelectorAll(".msg").length;
    out.order = domMids();
    out.items = itemMids();
    out.expectOrder = head.concat(gap, tailMsgs).map(function (m) { return m.mid; });
    out.dup = dupCount(domMids());
    out.empty = !!emptyState();
    // 同一批再来一次（模拟补抓与实时推送撞车）：不能重复上屏
    push(G1, gap);
    await wait(200);
    out.countAgain = listNode().querySelectorAll(".msg").length;
    out.dupAgain = dupCount(domMids());
    return out;
  });

  // 5. 有消息、但全被黑名单「完全不显示」：保留对应提示（不能是「还没有本地消息」）
  def("allHidden", async function () {
    FIX.items = [];
    await booted();
    var out = { emptyBefore: !!emptyState(), kindBefore: emptyKind() };
    var all = buildMsgs(0, 9);
    push(G1, all.slice(5));                 // 较新的一批，全部被隐藏
    await wait(150);
    out.msgAfterFirst = listNode().querySelectorAll(".msg").length;
    out.emptyAfterFirst = !!emptyState();
    out.kindAfterFirst = emptyKind();
    out.textAfterFirst = emptyState() ? emptyState().textContent : "";
    push(G1, all.slice(0, 5));
    await wait(200);
    out.msgAfterSecond = listNode().querySelectorAll(".msg").length;
    out.emptyAfterSecond = !!emptyState();
    out.kindAfterSecond = emptyKind();
    out.items = itemMids().length;
    window.__wcd.event({ type: "sync", gid: G1, "new": 10, status: "ok", auto: false });
    await wait(900);
    out.msgAfterSync = listNode().querySelectorAll(".msg").length;
    out.emptyAfterSync = !!emptyState();
    out.kindAfterSync = emptyKind();
    return out;
  });

  // 5. 合并视图提醒：A 群刚到的消息要插在 B 群最新消息之前（不是尾部追加），
  //    但它是真·新消息 —— 关自动跟读 + 没进视口要进浮标，浏览器在后台要弹桌面通知。
  //    「插到哪里」与「要不要提醒」必须分开：插入位置不能当来源判据。
  def("mergeRemind", async function () {
    var aItems = [], bItems = [], s;
    for (s = 0; s <= 19; s++) aItems.push(mkMsg(s, "A 群第 " + s + " 条消息，撑一点高度。"));
    for (s = 20; s <= 99; s++) {
      bItems.push(mkMsg(s, "B 群第 " + s + " 条消息，撑一点高度。",
                        { gid: G2, sender_id: 22, sender_name: "乙" }));
    }
    FIX.items = aItems.concat(bItems);
    // 首屏这些都算「已读」：否则 posMode=last 会落到第一条未读并 arm 一个「N 条新消息」导航胶囊，
    // 浮标计数就不是这次新消息的 1 了
    FIX.bootstrap.read = { 111: BASE + 19 * 1000, 222: BASE + 99 * 1000 };
    await booted();
    await uiSettled();
    var stt = st();
    var out = {
      merge: !!stt.merge,
      mergeGids: (stt.mergeGids || []).map(Number),
      follow: !!stt.follow,
      notif: !!stt.notif,
      countBefore: listNode().querySelectorAll(".msg").length,
      bNewestMid: bItems[bItems.length - 1].mid,
      aLastMid: aItems[aItems.length - 1].mid,
    };
    // 关自动跟读（localStorage 已设 0）+ 用户滚到顶部（新消息不在视口里）+ 浏览器切到后台
    var sc = scNode();
    sc.scrollTop = 0;
    try {
      Object.defineProperty(document, "hidden", {
        configurable: true, get: function () { return true; },
      });
    } catch (e) {}
    out.hidden = !!document.hidden;
    out.atBottomBefore = (sc.scrollHeight - sc.scrollTop - sc.clientHeight) < 3;
    NOTES.length = 0;

    var fresh = mkMsg(89.5, "A 群刚收到的消息");   // G1、89.5s：落在 A 最后一条之后、B 群最新 99s 之前
    out.freshMid = fresh.mid;
    push(G1, [fresh]);
    await wait(300);

    out.items = itemMids();
    out.freshIndex = out.items.indexOf(fresh.mid);
    out.bNewestIndex = out.items.indexOf(out.bNewestMid);
    out.aCol = colMids(G1);
    out.bCol = colMids(G2);
    out.aColTail = out.aCol.slice(-2);
    out.pillPending = window.__wcd.pillPending ? window.__wcd.pillPending.has(fresh.mid) : null;
    var pill = document.getElementById("new-pill");
    out.pillHidden = pill ? pill.classList.contains("hidden") : null;
    var pn = document.getElementById("new-pill-n");
    out.pillCount = pn ? pn.textContent : null;
    out.notes = NOTES.map(function (n) { return { title: n.title, tag: n.tag }; });
    out.freshRect = rectOf(fresh.mid);
    out.bNewestRect = rectOf(out.bNewestMid);
    out.countAfter = listNode().querySelectorAll(".msg").length;
    out.empty = !!emptyState();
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
