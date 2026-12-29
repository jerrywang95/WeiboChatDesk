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
  var AIREQS = [];
  var READS = [];                 // /api/read 调用记录（断言「滚动会推进已读水位」）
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
      if (u.indexOf("/api/read") === 0) {
        var body = {};
        try { body = JSON.parse((opts || {}).body || "{}"); } catch (e) {}
        READS.push(body);
        return Promise.resolve(jsonResp({ gid: Number(body.gid) || 0, ts: Number(body.ts) || 0 }));
      }
      if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
      if (u.indexOf("/api/profiles") === 0) {
        return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
      }
      if (u.indexOf("/api/profile?") === 0) {
        return Promise.resolve(jsonResp(FIX.profile || {
          uid: "12345", name: "甲", intro: "旧简介", last_update: "2026-12-01",
          total: 3, created: "2026-01-01", highlights: ["坐标：北京"],
          sections: [{ title: "档案卡", body: "- 坐标：北京" }], conc: { total: 0, items: [] },
        }));
      }
      if (u.indexOf("/api/ai/settings") === 0) {
        var aiopts = opts || {};
        if (String(aiopts.method || "GET").toUpperCase() === "POST") {
          var ab = {};
          try { ab = JSON.parse(aiopts.body || "{}"); } catch (e) {}
          AIREQS.push({ kind: "settings", body: ab });
          var ai = FIX.aiInfo || {};
          if (ab.base_url != null) ai.base_url = ab.base_url;
          if (ab.model != null) ai.model = ab.model;
          if (ab.http_proxy != null) ai.http_proxy = ab.http_proxy;
          if (ab.api_key) { ai.api_key_configured = true; ai.api_key_source = "config"; ai.api_key_hint = "sk-…" + String(ab.api_key).slice(-4); }
          if (ab.clear_api_key) { ai.api_key_configured = false; ai.api_key_source = "none"; ai.api_key_hint = ""; }
          if (ab.tavily_api_key) { ai.tavily_configured = true; ai.tavily_source = "config"; ai.tavily_hint = "tv-…" + String(ab.tavily_api_key).slice(-4); }
          if (ab.clear_tavily_key) { ai.tavily_configured = false; ai.tavily_source = "none"; ai.tavily_hint = ""; }
          if (ab.profile_prompt) { ai.profile_prompt = String(ab.profile_prompt).trim(); ai.profile_prompt_is_default = false; }
          if (ab.reset_profile_prompt) { ai.profile_prompt = ai.default_profile_prompt; ai.profile_prompt_is_default = true; }
          ai.configured = !!(ai.api_key_configured && (ai.enabled !== false) && ai.base_url && ai.model);
          ai.revision = "rev-" + AIREQS.length;
          ai.saved = true;
          FIX.aiInfo = ai;
          return Promise.resolve(jsonResp(ai));
        }
        return Promise.resolve(jsonResp(FIX.aiInfo || {
          ok: true, demo: false, can_edit: true, revision: "rev-0", message: "",
          configured: false, enabled: true, base_url: "https://api.deepseek.com/v1",
          model: "deepseek-flash", api_key_configured: false, api_key_hint: "",
          api_key_source: "none", tavily_configured: false, tavily_hint: "",
          tavily_source: "none", http_proxy: "", max_tokens: 2000,
          profile_prompt: "默认提示词内容：请输出人物档案 Markdown。",
          profile_prompt_is_default: true,
          default_profile_prompt: "默认提示词内容：请输出人物档案 Markdown。",
          profiles_dir: "D:/data/profiles", profiles_dir_exists: true, profiles_count: 1,
        }));
      }
      if (u.indexOf("/api/profile-ai/candidates") === 0) {
        return Promise.resolve(jsonResp(FIX.aiCandidates || { ok: true, items: [], total: 0 }));
      }
      if (u.indexOf("/api/profile-ai/update") === 0) {
        var ub = {};
        try { ub = JSON.parse((opts || {}).body || "{}"); } catch (e) {}
        AIREQS.push({ kind: "update", body: ub });
        var up = FIX.aiUpdateResult || {
          ok: true, uid: String(ub.uid || "12345"), name: "甲",
          message: "已更新 甲 的人物档案（旧版已备份）", backup: "12345-20261220-000000.md",
          ai_revision: "rev-update", profile: { uid: String(ub.uid || "12345"), name: "甲", last_update: "2026-12-20", intro: "更新后" },
        };
        return Promise.resolve(jsonResp(up));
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
    if (SC === "readOnScroll") {
      // 落点=第一条未读（线居中）：进来停在历史里、不会一进来就贴底把未读读光，
      // 这样才测得出「在历史里往下翻」有没有推进水位
      localStorage.setItem("wcd.posmode", "unread");
      localStorage.setItem("wcd.gid", String(G1));
    }
    if (SC === "pillMatchesBadge") {
      // 合并视图 + 阅读位置=最新（会 arm 一枚「本次 N 条新消息」导航胶囊）
      localStorage.setItem("wcd.gid", "merge");
      localStorage.setItem("wcd.mergegids", "[" + G1 + "," + G2 + "]");
      localStorage.setItem("wcd.posmode", "latest");
    }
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
    if (SC === "hiddenTailRead") {
      // 末尾的打招呼默认折叠；这里把防诈提醒显式设为隐藏（v3）
      localStorage.setItem("wcd.present", JSON.stringify({ v: 3, reduce: { "sys:fraud": "hide" } }));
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
  // 7. 胶囊数字 = 侧栏角标（同一个本地未读总数），哪怕未读大都没加载进窗口
  def("pillMatchesBadge", async function () {
    var items = [], s;
    for (s = 0; s <= 19; s++) items.push(mkMsg(s, "第 " + s + " 条消息，撑一点高度。"));
    FIX.items = items;
    // 官方/水位口径都是本地：水位设在这批消息之前 → 它们都算未读；
    // 角标来自 bootstrap 的 unread（整群 COUNT，跟窗口装了多少条无关）
    var b = groupsFix();
    // 水位设在这批消息之后：窗口内没有未读（不会被登录后的自动标记已读改掉），
    // 角标只能来自 bootstrap 的 unread —— 正好验证「胶囊 = 角标」
    b.read = { 111: BASE + 99999, 222: BASE + 99999 };
    b.groups[0].unread = 5;
    b.groups[1].unread = 23;
    FIX.bootstrap = b;
    await booted();
    await uiSettled();
    var pn = document.getElementById("new-pill-n");
    var pill = document.getElementById("new-pill");
    var merged = document.querySelector(".merged-item .g-badge");
    var groupBadges = [].slice.call(document.querySelectorAll(".group-item:not(.merged-item) .g-badge"))
                        .map(function (n) { return n.textContent; });
    var out = {
      pill: pn ? pn.textContent : null,
      pillHidden: pill ? pill.classList.contains("hidden") : null,
      mergedBadge: merged ? merged.textContent : null,
      groupBadges: groupBadges,
    };
    return out;
  });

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

  // 6. 单群「上次看到这里」：已读水位处画临时分割线，文案居中，不参与消息流高度
  // 8. 边界正好是「当天第一条」：线不能被日期分隔条穿过/压住（日期条当天花板）
  def("seenMarkDay", async function () {
    var items = [], s;
    for (s = 0; s < 40; s++) items.push(mkMsg(-86400 + s, "昨天第 " + s + " 条消息，撑一点高度。"));
    for (s = 0; s < 40; s++) items.push(mkMsg(s, "今天第 " + s + " 条消息，撑一点高度。"));
    FIX.items = items;
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE - 1000, 222: 0 };   // 水位落在今天第一条之前
    FIX.bootstrap.groups[0].unread = 40;
    await booted();
    await wait(800);
    var mark = listNode().querySelector(".seen-mark");
    var lr = listNode().getBoundingClientRect();
    var seps = [].slice.call(listNode().querySelectorAll(".day-sep")).map(function (n) {
      var r = n.getBoundingClientRect();
      return { top: Math.round((r.top - lr.top) * 10) / 10, bottom: Math.round((r.bottom - lr.top) * 10) / 10 };
    });
    return { exists: !!mark, markTop: mark ? parseFloat(mark.style.top) : null, seps: seps };
  });

  // 9. 停在历史里往下翻，也要推进已读水位（否则「以下是新消息」的线不跟着走，
  //    关掉重开又回到原处）。这里只模拟一次滚轮 + 300px 下滚，断言发出 /api/read 且 ts 前进。
  def("readOnScroll", async function () {
    FIX.items = buildMsgs(0, 59);
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 10000, 222: 0 };
    FIX.bootstrap.groups[0].unread = 49;
    READS.length = 0;
    await booted();
    await uiSettled();
    var sc = scNode();
    var before = Number((st().read || {})[111]) || 0;
    var readsBefore = READS.length;
    sc.dispatchEvent(new WheelEvent("wheel", { deltaY: 320, bubbles: true }));
    sc.scrollTop = sc.scrollTop + 320;
    await wait(1400);                       // 700ms 防抖 + 一次提交
    return {
      before: before,
      readsBefore: readsBefore,
      reads: READS.slice(readsBefore),
      after: Number((st().read || {})[111]) || 0,
      scrollTop: sc.scrollTop,
      line: window.__wcd.lineDbg ? window.__wcd.lineDbg() : null,
      mode: st().mode,
    };
  });

  // 10. 尾部是隐藏消息（打招呼折叠 / 防诈提醒）：贴底时必须把它们一起算已读，
  //     否则侧栏角标永远挂着 1（用户 2026-12 反馈）。
  def("hiddenTailRead", async function () {
    var items = buildMsgs(0, 29);
    var greet = [];
    ["早", "早早", "早上好"].forEach(function (t, i) {
      greet.push(mkMsg(30 + i, t, { sender_id: 12, sender_name: "乙" }));
    });
    var fraudText = "近期出现冒充群主诈骗的情况，请注意不要泄露隐私信息。";
    var fraud = mkMsg(40, fraudText, {
      sender_id: 5394206608, sender_name: "粉丝群", kind: "system", system_text: fraudText,
    });
    FIX.items = items.concat(greet, [fraud]);
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE - 1000, 222: 0 };
    FIX.bootstrap.groups[0].unread = 34;
    READS.length = 0;
    await booted();
    await uiSettled();
    await wait(1400);                       // 700ms 防抖 + 一次提交
    return {
      lastTs: FIX.items[FIX.items.length - 1].ts,
      lastVisibleTs: items[items.length - 1].ts,
      firstGreetTs: greet[0].ts,
      read: Number((st().read || {})[111]) || 0,
      reads: READS.slice(),
      hiddenNodes: listNode().querySelectorAll(".msg.compact-hidden, .notice-hidden").length,
      sysHidden: listNode().querySelectorAll(".msg-system.notice-hidden").length,
      summary: (function () {
        var s = listNode().querySelector(".compact-summary");
        return s ? s.textContent : null;
      })(),
      mode: st().mode,
      atBottom: (function () {
        var sc = scNode();
        return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
      })(),
    };
  });

  def("seenMarkSingle", async function () {
    FIX.items = buildMsgs(0, 59);
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 30000, 222: 0 };
    FIX.bootstrap.groups[0].unread = 29;
    await booted();
    await wait(700);
    var mark = listNode().querySelector(".seen-mark");
    var boundary = FIX.items[31];                  // 31s，水位 30s 后的第一条
    var bn = listNode().querySelector('.msg[data-mid="' + boundary.mid + '"]');
    var lr = listNode().getBoundingClientRect();
    var br = bn ? bn.getBoundingClientRect() : null;
    var cs = mark ? getComputedStyle(mark) : null;
    return {
      exists: !!mark,
      text: mark ? mark.textContent.trim() : null,
      position: cs ? cs.position : null,
      markTop: mark ? parseFloat(mark.style.top) : null,
      boundaryTop: br ? Math.round((br.top - lr.top) * 10) / 10 : null,
      boundaryMid: boundary.mid,
      msgCount: listNode().querySelectorAll(".msg").length,
    };
  });

  // 阅读位置=最新：胶囊初始固定，向上滚时按阅读进度逐条递减，滑到第一条未读以上后归零
  function latestPillFix(unreadN) {
    var nUnread = unreadN || 10;
    var items = [];
    for (var s = 0; s <= 39; s++) items.push(mkMsg(s, "第 " + s + " 条测试消息，用来撑出滚动高度。"));
    FIX.items = items;
    var b = groupsFix();
    b.read = { 111: BASE + (39 - nUnread) * 1000, 222: 0 };
    b.groups[0].unread = nUnread;
    b.groups[0].total = 40;
    FIX.bootstrap = b;
    return items;
  }
  function pillSnap() {
    var p = document.getElementById("new-pill");
    var n = document.getElementById("new-pill-n");
    var up = document.getElementById("new-pill-first");
    var dn = document.getElementById("new-pill-latest");
    var sc = scNode();
    return {
      count: n ? n.textContent : null,
      hidden: p ? p.classList.contains("hidden") : null,
      upHidden: up ? up.classList.contains("hidden") : null,
      downHidden: dn ? dn.classList.contains("hidden") : null,
      scrollTop: Math.round(sc.scrollTop),
      atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 3,
    };
  }
  def("latestPillScroll", async function () {
    latestPillFix();
    await booted();
    await uiSettled();
    var sc = scNode();
    var out = { initial: pillSnap(), seq: [] };
    for (var k = 0; k < 24; k++) {
      sc.scrollTop = Math.max(0, sc.scrollTop - 70);
      sc.dispatchEvent(new Event("scroll"));
      window.__wcd.pillRefresh();        // 夹具环境 RAF 不跑：直接同步刷新（真实页面由 scroll→RAF 触发）
      await wait(60);
      out.seq.push(pillSnap());
      if (out.seq[out.seq.length - 1].count === "0") break;
    }
    return out;
  });
  // 8b. 左侧群列表排序：按最新消息时间倒序；同时间保持原配置顺序；收到最新消息后立刻重排
  def("groupOrder", async function () {
    var items = [mkMsg(1, "旧消息")];
    FIX.items = items;
    var b = groupsFix();
    b.groups[0].last_ts = BASE + 1000;
    b.groups[0].preview = "旧消息";
    b.groups[1].last_ts = BASE + 5000;
    b.groups[1].preview = "群二最新";
    b.read = { 111: BASE + 999999, 222: BASE + 999999 };
    FIX.bootstrap = b;
    await booted();
    await uiSettled();
    function names() {
      return Array.prototype.map.call(
        document.querySelectorAll(".group-item:not(.merged-item) .g-name"),
        function (n) { return n.textContent.trim(); });
    }
    var before = names();
    push(G1, [mkMsg(20, "群一新消息")]);
    await wait(350);
    var after = names();
    return { before: before, after: after };
  });

  // 8c. 自己发出的消息不算新消息：不弹「以下是新消息」线/未读胶囊
  def("ownMsgNotNew", async function () {
    var items = buildMsgs(0, 5);
    FIX.items = items;
    var b = groupsFix();
    b.groups[0].last_ts = BASE + 5000;
    b.groups[0].preview = "第 5 条测试消息";
    b.groups[0].unread = 0;
    b.read = { 111: BASE + 5000, 222: BASE + 999999 };
    b.send = { enabled: true, own_uid: 77, own_name: "我" };
    FIX.bootstrap = b;
    await booted();
    await uiSettled();
    var before = !!listNode().querySelector(".seen-mark");
    push(G1, [mkMsg(20, "我自己发的消息", { sender_id: 77, sender_name: "我" })]);
    await wait(500);
    var markAfter = !!listNode().querySelector(".seen-mark");
    var pill = document.getElementById("new-pill");
    var pillShown = !!(pill && !pill.classList.contains("hidden") &&
      getComputedStyle(pill).display !== "none");
    var dbg = window.__wcd && window.__wcd.pillDbg ? window.__wcd.pillDbg() : null;
    return { before: before, markAfter: markAfter, pillShown: pillShown, pillDbg: dbg };
  });

  // 8d. 设置 → AI 与人物：AI Key 配置、说明、提示词编辑、选择成员用 AI 更新档案
  def("aiSettingsUi", async function () {
    FIX.items = [mkMsg(1, "旧消息")];
    var b = groupsFix();
    b.groups[0].last_ts = BASE + 1000;
    b.ai = { configured: false, tavily: false, model: "" };
    FIX.bootstrap = b;
    await booted();
    await uiSettled();
    // 1) AI 面板未配置提示 → 打开设置对应分类
    var aiBtn = document.getElementById("btn-ai");
    if (aiBtn) aiBtn.click();
    await wait(300);
    var warn = document.querySelector("#ai-chat .ai-warn");
    var openFromAi = document.getElementById("ai-open-ai-settings");
    var warnText = warn ? warn.textContent : "";
    if (openFromAi) openFromAi.click();
    await wait(300);
    var dlg = document.getElementById("settings-dialog");
    var dlgOpen1 = !!(dlg && dlg.open);
    var aiTabActive = !!document.querySelector('#st-nav [data-st-tab="ai"].is-active');
    // 等 AI 配置与候选加载
    for (var i = 0; i < 40; i++) {
      var sel = document.getElementById("st-pf-target");
      if (sel && sel.options.length > 1) break;
      await wait(50);
    }
    FIX.aiInfo = FIX.aiInfo || {
      ok: true, demo: false, can_edit: true, revision: "rev-0", message: "",
      configured: false, enabled: true, base_url: "https://api.deepseek.com/v1",
      model: "deepseek-flash", api_key_configured: false, api_key_hint: "",
      api_key_source: "none", tavily_configured: false, tavily_hint: "",
      tavily_source: "none", http_proxy: "", max_tokens: 2000,
      profile_prompt: "默认提示词内容：请输出人物档案 Markdown。",
      profile_prompt_is_default: true,
      default_profile_prompt: "默认提示词内容：请输出人物档案 Markdown。",
      profiles_dir: "D:/data/profiles", profiles_dir_exists: true, profiles_count: 1,
    };
    FIX.aiCandidates = FIX.aiCandidates || {
      ok: true, total: 2, profiles_dir: "D:/data/profiles", profiles_dir_exists: true,
      items: [
        { uid: "12345", name: "甲", total: 3, last_ts: 1, groups: [{ gid: 111, name: "示例群聊", count: 3 }], has_profile: true, profile_last_update: "2026-12-01" },
        { uid: "22222", name: "乙", total: 100, last_ts: 2, groups: [{ gid: 111, name: "示例群聊", count: 100 }], has_profile: false },
      ],
    };
    // 重新打开设置以加载上面填的假数据（真实环境打开时接口直接返回）
    var closeBtn = document.getElementById("st-close");
    if (closeBtn) closeBtn.click();
    await wait(100);
    var openBtn = document.getElementById("btn-open-settings");
    if (openBtn) openBtn.click();
    await wait(200);
    var nav = document.querySelector('#st-nav [data-st-tab="ai"]');
    if (nav) nav.click();
    for (var j = 0; j < 60; j++) {
      var pv = document.querySelector('#st-pf-prompt');
      if (pv && pv.value && pv.value.indexOf("默认提示词") >= 0) break;
      await wait(50);
    }
    var promptEl = document.getElementById("st-pf-prompt");
    var selEl = document.getElementById("st-pf-target");
    var initial = {
      dialogOpen: !!(dlg && dlg.open),
      state: (document.getElementById("st-ai-state") || {}).textContent || "",
      base: (document.getElementById("st-ai-base") || {}).value || "",
      model: (document.getElementById("st-ai-model") || {}).value || "",
      prompt: promptEl ? promptEl.value : "",
      targetInfo: (document.getElementById("st-pf-target-info") || {}).textContent || "",
      targetUid: selEl ? selEl.value : "",
      dir: (document.getElementById("st-pf-dir") || {}).textContent || "",
    };
    // 2) 填写 API Key 并保存
    var keyEl = document.getElementById("st-ai-key");
    if (keyEl) keyEl.value = "sk-test-abcdef1234";
    var saveBtn = document.getElementById("st-ai-save");
    if (saveBtn) saveBtn.click();
    for (var k = 0; k < 40; k++) {
      if (AIREQS.some(function (r) { return r.kind === "settings"; })) break;
      await wait(50);
    }
    await wait(150);
    var afterSave = {
      status: (document.getElementById("st-ai-save-status") || {}).textContent || "",
      state: (document.getElementById("st-ai-state") || {}).textContent || "",
      keyValue: (document.getElementById("st-ai-key") || {}).value || "",
      keyPlaceholder: (document.getElementById("st-ai-key") || {}).placeholder || "",
      keyHint: (document.getElementById("st-ai-key-hint") || {}).textContent || "",
      lastReq: AIREQS.filter(function (r) { return r.kind === "settings"; }).pop() || null,
    };
    // 3) 修改提示词并保存，再恢复默认
    if (promptEl) promptEl.value = "自定义提示词ABC";
    var psBtn = document.getElementById("st-pf-prompt-save");
    if (psBtn) psBtn.click();
    await wait(200);
    var afterPromptSave = {
      status: (document.getElementById("st-pf-prompt-status") || {}).textContent || "",
      lastReq: AIREQS.filter(function (r) { return r.kind === "settings"; }).pop() || null,
    };
    var prBtn = document.getElementById("st-pf-prompt-reset");
    if (prBtn) prBtn.click();
    await wait(200);
    var afterReset = {
      prompt: promptEl ? promptEl.value : "",
      status: (document.getElementById("st-pf-prompt-status") || {}).textContent || "",
      lastReq: AIREQS.filter(function (r) { return r.kind === "settings"; }).pop() || null,
    };
    // 4) 选择候选并用 AI 更新档案
    if (selEl) {
      selEl.value = "12345";
      selEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await wait(80);
    var updBtn = document.getElementById("st-pf-update");
    var beforeUpdateDisabled = updBtn ? updBtn.disabled : null;
    if (updBtn) updBtn.click();
    for (var m = 0; m < 60; m++) {
      if (AIREQS.some(function (r) { return r.kind === "update"; })) break;
      await wait(50);
    }
    await wait(250);
    var afterUpdate = {
      status: (document.getElementById("st-pf-update-status") || {}).textContent || "",
      targetInfo: (document.getElementById("st-pf-target-info") || {}).textContent || "",
      req: AIREQS.filter(function (r) { return r.kind === "update"; }).pop() || null,
      disabled: updBtn ? updBtn.disabled : null,
    };
    // 5) 从设置进入人物档案详情，点详情页「AI 更新档案」入口（不传 prompt，用已保存提示词）
    var viewBtn = document.getElementById("st-pf-view");
    var viewHidden = viewBtn ? viewBtn.hidden : null;
    if (viewBtn && !viewBtn.hidden) viewBtn.click();
    await wait(350);
    var detailEl = document.getElementById("pf-detail");
    var detailShown = !!(detailEl && !detailEl.classList.contains("hidden") && detailEl.textContent.includes("甲"));
    var detailAiBtn = document.getElementById("pf-ai-update");
    var prevUpdates = AIREQS.filter(function (r) { return r.kind === "update"; }).length;
    if (detailAiBtn) detailAiBtn.click();
    for (var n = 0; n < 60; n++) {
      if (AIREQS.filter(function (r) { return r.kind === "update"; }).length > prevUpdates) break;
      await wait(50);
    }
    await wait(300);
    var detailUpdateReq = AIREQS.filter(function (r) { return r.kind === "update"; }).pop() || null;
    var detailAfter = {
      viewHidden: viewHidden,
      detailShown: detailShown,
      hasBtn: !!detailAiBtn,
      req: detailUpdateReq,
      btnText: (document.getElementById("pf-ai-update") || {}).textContent || "",
      btnDisabled: (document.getElementById("pf-ai-update") || {}).disabled,
    };
    return {
      warnText: warnText, openFromAi: !!openFromAi,
      dlgOpen1: dlgOpen1, aiTabActive: aiTabActive,
      navCount: document.querySelectorAll("#st-nav [data-st-tab]:not([hidden])").length,
      initial: initial, afterSave: afterSave, afterPromptSave: afterPromptSave,
      afterReset: afterReset, beforeUpdateDisabled: beforeUpdateDisabled, afterUpdate: afterUpdate,
      detail: detailAfter,
    };
  });

  def("latestFarBtn", async function () {
    var items = [], s;
    for (s = 0; s <= 139; s++) items.push(mkMsg(s, "第 " + s + " 条测试消息，用来撑出滚动高度。"));
    FIX.items = items;
    var b = groupsFix();
    b.read = { 111: BASE + 999999, 222: 0 };
    b.groups[0].unread = 0;
    b.groups[0].total = 140;
    FIX.bootstrap = b;
    await booted();
    await uiSettled();
    var sc = scNode();
    var btn = document.getElementById("latest-btn");
    function snap() {
      return {
        hidden: !btn || btn.classList.contains("hidden"),
        text: btn ? btn.textContent.trim() : null,
        gap: scGap(),
      };
    }
    function scrollToIndex(i) {
      var m = st().items[i];
      var n = listNode().querySelector('.msg[data-mid="' + m.mid + '"]');
      if (!n) return;
      var sr = sc.getBoundingClientRect(), nr = n.getBoundingClientRect();
      sc.scrollTop += Math.round(nr.top - sr.top);
      sc.dispatchEvent(new Event("scroll"));
    }
    scrollToIndex(45);            // 距最新 139-45=94 条，未超过 100
    await wait(450);
    var at94 = snap();
    scrollToIndex(20);            // 距最新 139-20=119 条
    await wait(450);
    var at119 = snap();
    if (btn) btn.click();
    await wait(1100);
    var afterClick = snap();
    return { at94: at94, at119: at119, afterClick: afterClick };
  });

  def("latestPillJump", async function () {
    var items = latestPillFix(30);
    await booted();
    await uiSettled();
    var sc = scNode();
    var before = pillSnap();
    sc.scrollTop = Math.max(0, sc.scrollTop - 120);
    sc.dispatchEvent(new Event("scroll"));
    window.__wcd.pillRefresh();
    await wait(120);
    var afterScroll = pillSnap();
    var btn = document.getElementById("new-pill-first");
    if (btn) btn.click();
    await wait(600);
    var first = items[10];
    var fn = listNode().querySelector('.msg[data-mid="' + first.mid + '"]');
    var sr = scNode().getBoundingClientRect();
    var fr = fn ? fn.getBoundingClientRect() : null;
    return {
      before: before, afterScroll: afterScroll, afterClick: pillSnap(),
      firstMid: first.mid, targetFound: !!fn,
      targetTop: fr ? Math.round((fr.top - sr.top) * 10) / 10 : null,
      flash: fn ? fn.classList.contains("flash") : null,
    };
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
