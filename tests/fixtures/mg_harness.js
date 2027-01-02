/* 双栏消息气泡纵向定位回归夹具（离线、假数据）
 * ------------------------------------------------------------------
 * 只在 headless Chromium 里跑：真实 frontend/app.js + frontend/style.css，
 * 后端全部用假响应（不连微博、不碰真实数据库、不开 8766）。
 *
 * 页面在 app.js 之前引入本文件；用 ?s=<scenario> 选择用例。
 * 结果写进 <pre id="mg-result">（JSON），由 tests/merge_layout.browser.test.js 读取断言。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  // 慢速环境模拟（只在用例显式传 ?slow=<ms> 时生效）：给关键接口加固定延迟，
  // 复现 Windows CI 上「首屏定位 vs 后台续载」的时序竞争。默认 0 = 不改变行为。
  var SLOW = Math.max(0, Number(Q.get("slow") || 0));
  var LATE = Q.get("late") === "1";       // 延迟布局：定位过程中改变行高，模拟字体/卡片晚到
  var TRACE = Q.get("trace") === "1";
  var G1 = 111, G2 = 222;                  // 111 = 左栏，222 = 右栏（mergeGids 顺序）
  var BASE = new Date(2026, 10, 20, 10, 0, 0).getTime();
  var _uid = 5000;

  function msg(gid, sec, text, extra) {
    _uid += 1;
    return Object.assign({
      id: _uid,
      mid: gid + "-" + sec + "-" + _uid,
      gid: gid,
      ts: BASE + Math.round(sec * 1000),
      sender_id: gid === G1 ? 11 : 22,
      sender_name: gid === G1 ? "甲" : "乙",
      text: text == null ? ("m" + sec) : text,
      raw_text: text == null ? ("m" + sec) : text,
      own_text: text == null ? ("m" + sec) : text,   // 折叠（打招呼/红包感谢）只认 own_text
      media_type: 0,
      kind: "normal",
    }, extra || {});
  }

  function dedupeById(arr) {
    var seen = {}, out = [];
    (arr || []).forEach(function (m) { var k = String(m.mid); if (!seen[k]) { seen[k] = 1; out.push(m); } });
    return out;
  }
  // ── 假后端 ───────────────────────────────────────────────
  var FIX = { items: [], bootstrap: null };
  function jsonResp(obj) {
    // 深拷贝：app.js 会把 /api/messages 返回的数组直接挂到 S.items 并原地 sort，
    // 共享引用会让夹具自己的 FIX.items 被重排（用例里按下标取消息就会取错）
    var copy = obj == null ? obj : JSON.parse(JSON.stringify(obj));
    return { ok: true, status: 200, json: function () { return Promise.resolve(copy); } };
  }
  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") === 0) {
      if (u === "/api/storage/usage" || u === "/api/storage/clear-cache") {
        if (u.endsWith("clear-cache")) FIX.clears.push(JSON.parse(opts.body));
        var cleared=FIX.clears.length;
        return Promise.resolve(jsonResp({media:1024,database:1024,other:0,program:1024,cache:cleared?0:1024,
          shared:1024,reclaim:cleared?0:1024,removed:cleared?1:0,freed:cleared?1024:0,skipped:0}));
      }
      if (u === "/api/files/settings") return Promise.resolve(jsonResp(JSON.parse(opts.body)));
      if (u === "/api/files/open") {
        FIX.opens.push(JSON.parse(opts.body).file_mid);
        return Promise.resolve(jsonResp({ok:true}));
      }
      if (u.indexOf("/api/bootstrap") === 0) {
        return Promise.resolve(jsonResp(FIX.bootstrap || {
          groups: [], read: {}, owners: {}, ai: null,
          send: { enabled: false }, live: { connected: false, state: "idle" },
        }));
      }
      if (u === "/api/history/page") {
        if (FIX.pageFailCount > 0) {
          FIX.pageFailCount -= 1;
          FIX.histPageFail = (FIX.histPageFail || 0) + 1;
          return Promise.resolve({ ok: false, status: 500, json: function () { return Promise.resolve({ error: "boom" }); } });
        }
        var hb = {};
        try { hb = JSON.parse((opts && opts.body) || "{}"); } catch (e) {}
        FIX.histPageCalls = FIX.histPageCalls || [];
        FIX.histPageCalls.push(Number(hb.gid) || 0);
        if (FIX.holdSecond && Number(hb.gid) === Number(G2)) {
          FIX.holdSecond = false;
          return new Promise(resolve => { FIX.releasePage = () => {
            FIX.histPageCalls.pop();
            resolve(window.fetch(url, opts));
          }; });
        }
        var add = (FIX.remote && FIX.remote[Number(hb.gid)]) || [];
        if (add.length) {
          FIX.items = dedupeById(FIX.items.concat(add));
          delete FIX.remote[Number(hb.gid)];
          return delay(jsonResp({ ok: true, gid: Number(hb.gid), added: add.length, fetched: add.length, at_end: false }));
        }
        return delay(jsonResp({ ok: true, gid: Number(hb.gid), added: 0, fetched: 0, at_end: true }));
      }
      if (FIX.trackImport && u.indexOf("/api/bymids?") === 0) {
        var ids = new URLSearchParams(u.split("?")[1]).get("mids").split(",");
        FIX.requested.push(...ids);
        return delay(jsonResp({items: FIX.items.filter(m => ids.includes(m.mid))}));
      }
      if (u.indexOf("/api/messages") === 0) {
        if (FIX.recordMsgs) { FIX.msgUrls = FIX.msgUrls || []; FIX.msgUrls.push(u); }
        if (!FIX.limited) return delay(jsonResp({ items: FIX.items }));
        // FIX.limited：按真实后端分页语义应答（最新 limit 条 / before 游标之前的 limit 条，升序）
        var mq = new URLSearchParams(u.split("?")[1] || "");
        var lim = Number(mq.get("limit") || 60);
        var all = (FIX.items || []).slice().sort(function (a, b) { return (a.ts - b.ts) || ((a.id || 0) - (b.id || 0)); });
        var bts = mq.get("before_ts");
        if (bts != null && bts !== "") {
          FIX.beforeCalls = (FIX.beforeCalls || 0) + 1;
          var bt = Number(bts), bi = Number(mq.get("before_id") || 0);
          all = all.filter(function (m) { var t = Number(m.ts) || 0, id = Number(m.id) || 0; return t < bt || (t === bt && id < bi); });
        }
        // 单群查询（合并视图按群独立游标翻页时用 gid=）：只答这个群
        var gsingle = mq.get("gid");
        if (gsingle) all = all.filter(function (m) { return Number(m.gid) === Number(gsingle); });
        // per=1：多群各取最多 lim 条再合并（与两端后端口径一致）
        var gq = (mq.get("gids") || "").split(",").filter(Boolean).map(Number);
        if ((mq.get("per") || "") === "1" && gq.length > 1) {
          var per = [];
          gq.forEach(function (g) { per = per.concat(all.filter(function (m) { return Number(m.gid) === g; }).slice(-lim)); });
          per.sort(function (a, b) { return (a.ts - b.ts) || ((a.id || 0) - (b.id || 0)); });
          return delay(jsonResp({ items: per }));
        }
        return delay(jsonResp({ items: all.slice(-lim) }));
      }
      if (u.indexOf("/api/newer") === 0) {
        var q = new URLSearchParams(u.split("?")[1] || "");
        var after = Number(q.get("after_ts") || 0);
        var lim = Number(q.get("limit") || 60);
        var gid = Number(q.get("gid") || 0);
        var arr = typeof FIX.newer === "function" ? FIX.newer(after, lim, gid) : (FIX.newer || []);
        return delay(jsonResp({ items: arr }));
      }
      if (u.indexOf("/api/around") === 0) {
        FIX.aroundCalls = (FIX.aroundCalls || 0) + 1;
        return delay(jsonResp({ items: FIX.around || [] }));
      }
      if (u.indexOf("/api/read") === 0) {
        var rb = {};
        try { rb = JSON.parse((opts && opts.body) || "{}"); } catch (e) {}
        FIX.readCalls = FIX.readCalls || [];
        FIX.readCalls.push({ gid: Number(rb.gid) || 0, ts: Number(rb.ts) || 0 });
        return Promise.resolve(jsonResp({ gid: Number(rb.gid) || 0, ts: Number(rb.ts) || 0 }));
      }
      if (u.indexOf("/api/rtvideo?") === 0) {
        return Promise.resolve(jsonResp(FIX.rtvideo ? FIX.rtvideo(decodeURIComponent(u)) : {ok:false}));
      }
      if (u.indexOf("/api/linkpreview") === 0) {
        FIX.linkpreviewCalls = (FIX.linkpreviewCalls || 0) + 1;
        var lq = "";
        try { lq = decodeURIComponent((/[?&]u=([^&]*)/.exec(u) || [])[1] || ""); } catch (e) {}
        var lv = typeof FIX.linkpreview === "function" ? FIX.linkpreview(lq) : FIX.linkpreview;
        return Promise.resolve(jsonResp(lv || { ok: false }));
      }
      if (u.indexOf("/api/emotions") === 0) {
        return Promise.resolve(jsonResp({ items: [{ p: "[太阳]", u: "https://img.t.sinajs.cn/t4/appstyle/expression/ext/normal/70/19_org.png", c: "hot" }] }));
      }
      if (u.indexOf("/api/profiles") === 0) {
        return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
      }
      if (u.indexOf("/api/status") === 0) {
        return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
      }
      if (u.indexOf("/api/raw") === 0) {
        var rq = new URLSearchParams(u.split("?")[1] || "");
        var rid = String(rq.get("mid") || "");
        var hit = (FIX.items || []).filter(function (x) { return String(x.mid) === rid; })[0] || {};
        return Promise.resolve(jsonResp({
          gid: Number(rq.get("gid") || 0), mid: rid,
          raw_text: hit.raw_text || hit.text || "",
          raw_json: hit.raw_json || JSON.stringify({ content: hit.raw_text || hit.text || "", mid: rid }),
        }));
      }
      return Promise.resolve(jsonResp({}));
    }
    return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
  };

  function delay(resp) {
    if (!SLOW) return Promise.resolve(resp);
    return new Promise(function (r) { setTimeout(function () { r(resp); }, SLOW); });
  }

  // 滚动轨迹（?trace=1）：记录每一次 scrollTo / scrollTop 写入及调用栈，用来定位
  // 「谁在首条未读定位之后又把视口拽到了底部」。默认关闭，不影响断言。
  var SCROLL_TRACE = [];
  function installTrace() {
    var sc = document.getElementById("msg-scroll");
    if (!sc || sc.__traced) return;
    sc.__traced = true;
    var origScrollTo = sc.scrollTo ? sc.scrollTo.bind(sc) : null;
    var stack = function () {
      var ls = String((new Error()).stack || "").split("\n").slice(2, 5);
      return ls.map(function (x) { return x.trim().replace(/^at\s+/, "").slice(0, 90); }).join(" | ");
    };
    sc.scrollTo = function (o) {
      SCROLL_TRACE.push({ t: Math.round(performance.now()), to: o && o.top, s: stack() });
      if (SCROLL_TRACE.length > 400) SCROLL_TRACE.shift();
      if (origScrollTo) return origScrollTo(o);
      sc.scrollTop = o && o.top;
    };
    var d = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    if (d && d.get && d.set) {
      try {
        Object.defineProperty(sc, "scrollTop", {
          configurable: true,
          get: function () { return d.get.call(sc); },
          set: function (v) {
            SCROLL_TRACE.push({ t: Math.round(performance.now()), st: v, s: stack() });
            if (SCROLL_TRACE.length > 400) SCROLL_TRACE.shift();
            d.set.call(sc, v);
          },
        });
      } catch (e) {}
    }
  }

  // 假 WebSocket：connectWS 能跑通，但一条真实推送都不会来（测试自己用 __wcd.event 灌）
  function FakeWS(url) {
    this.url = String(url || "");
    this.readyState = 1;
    window.__mgWS = this;
    var self = this;
    setTimeout(function () { if (self.onopen) self.onopen({}); }, 0);
  }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  // 默认不自动跟读（否则新消息会触发贴底滚动，干扰锚点用例）
  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", "merge");
    localStorage.setItem("wcd.compact", "0");
    localStorage.setItem("wcd.follow", "0");
    // 新版五档默认把「早安/打招呼」设为折叠；这几个用例专门验证“从关闭到打开折叠”的旧机制，
    // 先把 greet 显式设为原文（v3），再在用例里 toggleCompact 打开。
    if (["cardVideo", "cardVideoEnhance", "searchCardRender"].indexOf(SC) >= 0) {
      // 这些用例专测「优化」档的增强卡片/搜索卡片；默认三档为官方，这里显式切到优化。
    try {
      localStorage.setItem("wcd.present", JSON.stringify({
        v: 4,
        enhance: { ownerBubble: true, antiRecall: true },
        optimize: { linkCards: "enhanced", quoteParse: "enhanced", textEnhance: "enhanced", systemTemplate: "enhanced", mediaCards: "enhanced" },
      }));
    } catch (e) {}
    }
    if (SC === "blacklistTiers") {
      localStorage.setItem("wcd.blacklist", JSON.stringify({ "111": { mode: "compact", ids: [{ id: 77, name: "黑名单人" }] } }));
    }
    if (SC === "blacklistRecall") {
      localStorage.setItem("wcd.blacklist", JSON.stringify({ "111": { mode: "hide", ids: [{ id: 77, name: "黑名单人" }] } }));
    }
    if (SC === "presentationContent") {
      // 「按内容减弱」：预置自定义列表（v6）
      localStorage.setItem("wcd.present", JSON.stringify({
        v: 6,
        custom: { festival: ["🎉 中秋快乐，月圆人团圆！"], keyword: ["关键字", "早安"] },
      }));
    }
    if (["foldLateSummary", "foldAffectsOld", "summaryGluedToFirst", "summarySameTs"].indexOf(SC) >= 0) {
      localStorage.setItem("wcd.present", JSON.stringify({
        v: 3, reduce: { greet: "raw", night: "raw", "rp:thanks": "raw" },
        enhance: { ownerBubble: true, antiRecall: true },
        optimize: { linkCards: true, quoteParse: true, textEnhance: true, systemTemplate: true, mediaCards: true },
      }));
    }
    // 合并时间线「回到最新」回归：未读模式 + 固定两栏
    if (SC === "ctxExitToLatest") {
      localStorage.setItem("wcd.posmode", "unread");
      localStorage.setItem("wcd.mergegids", "[111,222]");
    }
    localStorage.setItem("wcd.mergegids", "[111,222]");   // 所有用例固定两栏
  } catch (e) {}

  // 合并视图跨重启位置恢复：页面加载前先写好本机位置档案（key 带群集合/栏序）。
  // 消息在用例里按固定 mid 造，锚点用第 20 条（20s）。
  var RESUME_POS = null, RESUME_BAD = null;
  try {
    if (SC === "resumeMergePos" || SC === "resumeMergeSetChanged") {
      var rp = [];
      for (var ri = 1; ri <= 40; ri++) rp.push(msg(ri % 2 ? G1 : G2, ri, "位置 " + ri));
      RESUME_POS = rp;
      var anchorMid = rp[19].mid;
      var bad = SC === "resumeMergeSetChanged";
      localStorage.setItem("wcd.posmode", "last");
      localStorage.setItem("wcd.posmap", JSON.stringify({
        "merge:111,222": { mid: anchorMid, top: 0, scrollTop: 0,
                          atBottom: false, gids: bad ? [111, 999] : [111, 222],
                          ts: Date.now() }
      }));
    } else if (SC === "resumeMergeUnread") {
      localStorage.setItem("wcd.posmode", "unread");
    }
  } catch (e) {}

  // 「离开时停在底部」的正下方那条锚点漂移回归（A 方案）：
  //   旧档案 atBottom=true 也存了当时的视口顶锚点；如果这锚点还在最新 80 条里 →
  //   照旧贴底（resumeMergeBottomNear）；被大量新消息挤出首屏 →
  //   载入锚点附近、停回上次那个屏幕（resumeMergeBottomDrift）。
  var BOTTOM_DRIFT = null;
  try {
    if (SC === "resumeMergeBottomDrift" || SC === "resumeMergeBottomNear" || SC === "resumeGroupBottomDrift") {
      var bold = [], bnew = [];
      var single = SC === "resumeGroupBottomDrift";
      for (var bo = 1; bo <= 40; bo++) bold.push(msg(single ? G1 : (bo % 2 ? G1 : G2), bo, "旧 " + bo));
      for (var bn = 100; bn < 180; bn++) bnew.push(msg(single ? G1 : (bn % 2 ? G1 : G2), bn, "新 " + bn));
      BOTTOM_DRIFT = { old: bold, latest: bnew, single: single };
      var near = SC === "resumeMergeBottomNear";
      localStorage.setItem("wcd.posmode", "last");
      if (single) {
        // 单群视图：gid 直接写进 wcd.gid（合并视图写 "merge"），位置档案按群号存
        localStorage.setItem("wcd.gid", String(G1));
        localStorage.setItem("wcd.posmap", JSON.stringify({
          "111": {
            mid: bold[10].mid, top: -20, scrollTop: 99999, atBottom: true, ts: Date.now(),
            seenMid: "", seenAboveMid: "", historyAbove: false
          }
        }));
      } else {
        localStorage.setItem("wcd.posmap", JSON.stringify({
          "merge:111,222": {
            mid: near ? bnew[10].mid : bold[10].mid, top: -20, scrollTop: 99999,
            atBottom: true, gids: [111, 222], ts: Date.now(),
            seenMid: "", seenAboveMid: "", historyAbove: false
          }
        }));
      }
    }
  } catch (e) {}

  // ── 用例准备 ─────────────────────────────────────────────
  var SCEN = {};
  function def(name, fn) { SCEN[name] = fn; }
  def("storageUsage", async function () {
    FIX.bootstrap.storage_usage = true;
    FIX.bootstrap.send.cred = "fake";
    FIX.clears = [];
    await booted();
    var by = function(id){return document.getElementById(id);};
    by("btn-open-settings").click();
    by("st-space-tab").click();
    await wait(80);
    var total=by("space-total").textContent;
    by("space-clear").click();
    var confirmation = !by("space-confirm").hidden;
    by("space-cancel").click();
    var canceled = by("space-confirm").hidden && !FIX.clears.length;
    by("space-clear").click();
    by("space-yes").click();
    await wait(80);
    return {total:total, confirmation:confirmation,canceled:canceled,clears:FIX.clears,
      after:by("space-total").textContent,disabled:by("space-clear").disabled};
  });
  def("attachmentSettings", async function () {
    FIX.bootstrap.file_settings = {auto:true,limit:100,click:"save"};
    FIX.opens = [];
    var saves = 0;
    window.showSaveFilePicker = async function(){ saves++; throw new DOMException("cancel","AbortError"); };
    var files = ["local.txt","remote.pdf"].map(function(name,i) {
      return msg(G1,i+1,name,{kind:"file",file:{name:name,local:!i,url:"/mock/"+name,file_mid:String(51+i)}});
    });
    FIX.items = files;
    await booted();
    var get = function(id){return document.getElementById("st-files-"+id);};
    var clickFile = function(i){ byMid(files[i].mid).querySelector(".m-file").click(); };
    document.getElementById("btn-open-settings").click();
    document.querySelector('[data-st-tab="reading"]').click();
    var visible = get("limit").getBoundingClientRect().width>0;
    get("limit").value="8";
    get("limit").dispatchEvent(new Event("change",{bubbles:true}));
    await wait(40);
    get("auto").click();
    await wait(40);
    var disabled = get("limit").disabled;
    clickFile(0);clickFile(1);
    get("click").value="open";
    get("click").dispatchEvent(new Event("change",{bubbles:true}));
    await wait(40);
    clickFile(1);
    await wait(50);
    return {visible:visible,disabled:disabled,settings:st().fileSettings,opens:FIX.opens,saves:saves};
  });

  function groupsFix() {
    // total 必须给数值：单群视图会读 g.total.toLocaleString()（缺了就是 TypeError）
    return { groups: [
      { gid: G1, name: "左群", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
      { gid: G2, name: "右群", preview: "", last_ts: BASE, unread: 0, total: 0, member_count: 0 },
    ], read: {}, owners: {}, ai: null, send: { enabled: false }, live: { connected: false, state: "idle" } };
  }

  // ── 页面内工具 ───────────────────────────────────────────
  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function listNode() { return document.getElementById("msg-list"); }
  function scNode() { return document.getElementById("msg-scroll"); }
  function st() { return window.__wcd.state(); }
  function byMid(mid) { return document.querySelector('[data-mid="' + mid + '"]'); }
  function live(gid, items) { window.__wcd.event({ type: "messages", gid: gid, items: items }); }
  function css(n) {
    var r = n.getBoundingClientRect();
    var b = listNode().getBoundingClientRect();
    return { top: Math.round((r.top - b.top) * 10) / 10, bottom: Math.round((r.bottom - b.top) * 10) / 10,
             h: Math.round(r.height * 10) / 10 };
  }
  function metrics(mids) {
    var out = {};
    (mids || []).forEach(function (mid) {
      var n = byMid(mid);
      out[mid] = n ? css(n) : { missing: true };
    });
    return out;
  }
  // 重叠判定：
  //   ① 同一栏内任意两块（消息/汇总条）不得纵向重叠；
  //   ② 跨栏的两条**消息**也不得并排（双栏共用一条时间轴，严格拉链：
  //      后一条必须在上一条之下）—— 跨栏的日期条/汇总条不受此限（它们是标记，不推挤对栏）。
  // 日期条是 sticky，不参与。
  function overlaps() {
    var bad = [];
    var ns = Array.prototype.slice.call(listNode().querySelectorAll(".msg, .msg-system, .compact-summary"))
      .filter(function (n) { return n.getClientRects().length; });
    var rs = ns.map(function (n) {
      var r = n.getBoundingClientRect();
      return { mid: n.dataset.mid || n.className, col: n.closest(".mg-col"),
               isMark: n.classList.contains("compact-summary"), t: r.top, b: r.bottom };
    }).sort(function (a, b) { return a.t - b.t; });
    for (var i = 1; i < rs.length; i++) {
      for (var j = i - 1; j >= 0; j--) {
        var a = rs[j], b = rs[i];
        if (b.t >= a.b - 1) continue;                  // 不重叠
        if (a.col === b.col || (!a.isMark && !b.isMark)) {
          bad.push({ prev: a.mid, next: b.mid, px: Math.round((a.b - b.t) * 10) / 10 });
        }
      }
    }
    return bad;
  }
  function colOf(gid) { return document.querySelector('.mg-col[data-gid="' + gid + '"]'); }
  function domDump() {
    return Array.prototype.map.call(listNode().querySelectorAll(".mg-col"), function (col) {
      var mids = Array.prototype.map.call(col.querySelectorAll(".msg, .msg-system, .compact-summary, .mg-empty"),
        function (n) { return n.dataset.mid || n.className.split(" ")[0]; });
      return col.dataset.gid + ":" + mids.join(",");
    });
  }
  function emptyIn(gid) { var c = colOf(gid); return !!(c && c.querySelector(".mg-empty")); }
  function dsepsIn(gid) { var c = colOf(gid); return c ? c.querySelectorAll(".mg-dsep").length : 0; }
  function seqInfo() {
    var seq = st().mgSeq || [];
    var detached = seq.filter(function (s) { return s && s.node && !s.node.isConnected; }).length;
    var nodes = new Set(seq.map(function (s) { return s && s.node; }));
    var dom = Array.prototype.slice.call(listNode().querySelectorAll(".msg, .msg-system, .mg-dsep, .compact-summary"))
      .filter(function (n) { return n.getClientRects().length || n.classList.contains("msg"); });
    var missing = dom.filter(function (n) { return !nodes.has(n); }).length;
    return {
      n: seq.length, detached: detached, missingInSeq: missing,
      // 同一个节点被登记多次 = 定位序列重复（排序/账本都会被破坏）
      dup: seq.length - nodes.size,
      seps: seq.filter(function (s) { return s && s.isSep; }).length,
      has: function (mid) {
        return seq.some(function (s) { return s && s.node === byMid(mid); });
      },
      rec: function (mid) {
        var n = byMid(mid);
        return seq.filter(function (s) { return s && s.node === n; })[0] || null;
      },
    };
  }
  function anchorOff(n) {
    return Math.round((n.getBoundingClientRect().top - scNode().getBoundingClientRect().top) * 10) / 10;
  }
  function firstVisible() {
    var r0 = scNode().getBoundingClientRect();
    var best = null;
    Array.prototype.forEach.call(listNode().querySelectorAll(".msg, .msg-system"), function (n) {
      var r = n.getBoundingClientRect();
      if (r.bottom <= r0.top + 8) return;
      if (!best || r.top < best.r.top) best = { n: n, r: r };
    });
    return best;
  }
  function atBottom() {
    var sc = scNode();
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 3;
  }

  // 等「真正稳定」再取样：catch-up 结束（mode=live、没有更晚的消息）、
  // 不在跳转稳定期、且 scrollTop 连续 3 次（≈300ms）不变。
  // 固定 sleep 只能代表「等了一会儿」，代表不了「已经定了」。
  async function settleStable(maxMs) {
    var last = -1, same = 0;
    var end = performance.now() + (maxMs || 12000);
    while (performance.now() < end) {
      var st0 = st();
      if (listNode().classList.contains("jump-stabilize")) { same = 0; await wait(100); continue; }
      if (st0.mode !== "live" || st0.hasMoreDown) { same = 0; await wait(100); continue; }
      var top = scNode().scrollTop;
      if (Math.abs(top - last) < 0.5) same++; else { same = 0; last = top; }
      if (same >= 3) return true;
      await wait(100);
    }
    return false;
  }

  async function booted() {
    for (var i = 0; i < 200; i++) {
      if (window.__wcd && st() && st().mode === "live" && listNode().children.length) {
        await wait(400);      // 等首屏定位 + 首轮沉降落定
        return true;
      }
      await wait(50);
    }
    throw new Error("app.js 没能在夹具里启动（bootstrap 失败？）");
  }

  // 拿一条消息的可视高度撑到 ~240px（模拟图片/长文异步撑高）
  function grow(mid, times) {
    var n = byMid(mid);
    var t = n.querySelector(".m-text") || n.querySelector(".m-body");
    var s = "";
    for (var i = 0; i < (times || 12); i++) s += "这是一段会撑高气泡的测试文本。";
    t.textContent = s;
    return css(n).h;
  }

  // ── 用例 ─────────────────────────────────────────────────
  // 1. 单空栏 + 新消息（右栏原本空，先来一条“新”消息）
  def("emptyColNew", async function () {
    FIX.items = [msg(G1, 1, "A"), msg(G1, 3, "C")];
    await booted();
    var out = { emptyBefore: emptyIn(G2), dsepBefore: dsepsIn(G2) };
    window.__wcd.event({type:"sync_pending", gids:[G1, G2]});
    out.rightLoading = colOf(G2).getAttribute("aria-busy") === "true"
      && colOf(G2).querySelector(".mg-empty").textContent.includes("加载")
      && getComputedStyle(listNode().querySelector(".mg-wait .mg-wait-label")).display !== "none";
    out.leftLoading = colOf(G1).hasAttribute("aria-busy");
    window.__wcd.event({type:"sync_pending", gids:[]});
    out.emptyLabel = colOf(G2).querySelector(".mg-empty").textContent;
    window.__wcd.event({type:"sync_pending", gids:[G2]});
    var D = msg(G2, 5, "D");
    live(G2, [D]);
    out.stillBusy = colOf(G2).hasAttribute("aria-busy");
    window.__wcd.event({type:"sync_pending", gids:[]});
    out.now = metrics([FIX.items[0].mid, FIX.items[1].mid, D.mid]);
    out.emptyAfter = emptyIn(G2);
    out.dsepAfter = dsepsIn(G2);
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(900);      // 沉降
    out.settled = metrics([FIX.items[0].mid, FIX.items[1].mid, D.mid]);
    out.expectOrder = [FIX.items[0].mid, FIX.items[1].mid, D.mid];
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    return out;
  });

  // 2. 单空栏 + 迟到消息（右栏空，后补一条更早的）
  def("emptyColLate", async function () {
    var A = msg(G1, 1, "A"), C = msg(G1, 3, "C");
    FIX.items = [A, C];
    await booted();
    var out = { emptyBefore: emptyIn(G2) };
    var B = msg(G2, 2, "B");
    live(G2, [B]);
    out.now = metrics([A.mid, C.mid, B.mid]);
    out.dom = domDump();
    out.emptyAfter = emptyIn(G2);
    out.dsepAfter = dsepsIn(G2);
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(900);
    out.settled = metrics([A.mid, C.mid, B.mid]);
    out.expectOrder = [A.mid, B.mid, C.mid];      // 全局时间序：A(1s) → B(2s) → C(3s)
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    return out;
  });

  // 3. 空整表 → 第一条消息（早返把账本清空，再来一条必须能正常上屏）
  def("emptyAll", async function () {
    FIX.items = [];
    await booted();
    var out = { renderedEmpty: !!document.querySelector("#msg-list .empty-state"),
                seqBefore: (st().mgSeq || []).length, bottomBefore: st().mgBottom };
    var A = msg(G1, 1, "A");
    live(G1, [A]);
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    out.emptyStateLeft = !!document.querySelector("#msg-list .empty-state");
    out.cols = document.querySelectorAll(".mg-col").length;
    out.seqNow = seqInfo();
    out.pos = byMid(A.mid) ? css(byMid(A.mid)) : null;
    await wait(900);
    out.msgCountSettled = document.querySelectorAll("#msg-list .msg").length;
    out.overlapSettled = overlaps();
    return out;
  });

  // 4. 高度异步变化 + 尾追加（A 撑高后立刻追加 C）
  def("asyncHeightTail", async function () {
    var A = msg(G1, 1, "A"), B = msg(G2, 2, "B");
    FIX.items = [A, B];
    await booted();
    var out = { before: metrics([A.mid, B.mid]), overlapBefore: overlaps() };
    out.grownH = grow(A.mid, 14);
    var C = msg(G1, 3, "C");
    FIX.items.push(C);
    live(G1, [C]);
    out.now = metrics([A.mid, B.mid, C.mid]);
    out.overlapNow = overlaps();
    await wait(1200);
    out.settled = metrics([A.mid, B.mid, C.mid]);
    out.overlapSettled = overlaps();
    out.hGrownAfter = byMid(A.mid) ? css(byMid(A.mid)).h : null;
    return out;
  });

  // 5. 持续事件下沉降必须“有界”（不能被反复 clearTimeout 无限推迟）
  def("settleBound", async function () {
    var A = msg(G1, 1, "A"), B = msg(G2, 2, "B");
    FIX.items = [A, B];
    await booted();
    var before = window.__wcd.mgStats().settles;
    // 连续 1.5s 每 60ms 重排一次请求（模拟图片陆续加载/resize 抖动）
    for (var i = 0; i < 25; i++) { window.__wcd.mgSchedule(400); await wait(60); }
    var mid = window.__wcd.mgStats().settles;
    await wait(1200);
    var after = window.__wcd.mgStats().settles;
    return { settlesBefore: before, settlesDuring: mid, settlesAfter: after,
             overlapSettled: overlaps() };
  });

  // 6. 迟到插入时的视口锚点（用户正停在上方，不能被抢位置）
  def("anchor", async function () {
    FIX.items = [];
    for (var i = 0; i < 30; i++) FIX.items.push(msg(G1 + (i % 2) * 111, i, "m" + i));
    await booted();
    await wait(3300);          // 等首屏贴底窗口结束（bootPin 期间任何沉降都会贴底）
    var out = {};
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    sc.scrollTop = 500;
    await wait(120);
    var fv = firstVisible();
    out.anchorMid = fv ? fv.n.dataset.mid : null;
    out.anchorClass = fv ? fv.n.className : null;
    out.anchorOff = fv ? anchorOff(fv.n) : null;
    out.scrollTopBefore = sc.scrollTop;
    // 在上方区域补一条迟到消息（比当前尾巴早）
    var late = msg(G2, 4.5, "late");
    live(G2, [late]);
    await wait(50);
    var an = out.anchorMid ? byMid(out.anchorMid) : null;
    out.anchorOffAfter = an ? anchorOff(an) : null;
    out.scrollTopAfter = sc.scrollTop;
    out.overlapAfter = overlaps();
    await wait(900);
    var an2 = out.anchorMid ? byMid(out.anchorMid) : null;
    out.anchorOffSettled = an2 ? anchorOff(an2) : null;
    out.overlapSettled = overlaps();
    return out;
  });

  // 7. 视口顶部锚点是 .msg-system（系统胶囊）时的迟到插入
  def("systemAnchor", async function () {
    FIX.items = [];
    for (var i = 0; i < 40; i++) FIX.items.push(msg(G1, i, "m" + i));
    var sysm = msg(G1, 12.5, "系统提示", { kind: "system", sender_id: 900, sender_name: "" });
    FIX.items.push(sysm);
    FIX.items.sort(function (a, b) { return a.ts - b.ts; });
    await booted();
    await wait(3300);          // 等首屏贴底窗口结束
    var out = {};
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    // 滚到「顶部第一条可见恰好是系统胶囊」的位置
    var target = null;
    for (var k = 0; k < 200 && !target; k++) {
      sc.scrollTop = 120 + k * 6;
      var fv = firstVisible();
      if (fv && fv.n.classList.contains("msg-system")) target = fv;
    }
    await wait(120);
    var fv2 = firstVisible();
    out.found = !!(fv2 && fv2.n.classList.contains("msg-system"));
    out.dims = { sh: sc.scrollHeight, ch: sc.clientHeight, st: sc.scrollTop, max: sc.scrollHeight - sc.clientHeight };
    out.fv = fv2 ? { mid: fv2.n.dataset.mid, cls: fv2.n.className, top: Math.round(fv2.r.top - sc.getBoundingClientRect().top) } : null;
    out.sysPos = sysm ? (byMid(sysm.mid) ? anchorOff(byMid(sysm.mid)) : -999) : null;
    out.anchorMid = fv2 ? fv2.n.dataset.mid : null;
    out.anchorOff = fv2 ? anchorOff(fv2.n) : null;
    out.scrollTopBefore = sc.scrollTop;
    var late = msg(G2, 12.2, "late");
    live(G2, [late]);
    await wait(50);
    var an = out.anchorMid ? byMid(out.anchorMid) : null;
    out.anchorOffAfter = an ? anchorOff(an) : null;
    out.scrollTopAfter = sc.scrollTop;
    out.overlapAfter = overlaps();
    return out;
  });

  // 8. 折叠（打招呼汇总）产生/删除时，已有节点必须就地重新定位
  def("foldAffectsOld", async function () {
    var A = msg(G1, 1, "A");
    var G = [msg(G1, 2, "早上好"), msg(G1, 3, "早上好"), msg(G1, 4, "早上好")];
    var N = msg(G1, 5, "N");
    var B = msg(G2, 1.5, "B"), C = msg(G2, 4.5, "C");
    FIX.items = [A, B].concat(G, [N, C]).sort(function (a, b) { return a.ts - b.ts; });
    await booted();
    var out = { overlapBefore: overlaps(), summariesBefore: document.querySelectorAll(".compact-summary").length };
    // 打开折叠：汇总条出现在中间，把后面的消息整体下推
    window.__wcd.toggleCompact();   // 精简总开关（已并入消息呈现面板）
    await wait(500);
    out.summariesAfter = document.querySelectorAll(".compact-summary").length;
    out.overlapFolded = overlaps();
    out.seqFolded = seqInfo();
    out.foldedPos = metrics([A.mid, B.mid, N.mid, C.mid]);
    var sum = document.querySelector(".compact-summary");
    if (sum) {
      var nx = sum.nextElementSibling;
      var firstMsg = nx ? (nx.classList.contains("msg-run") ? nx.querySelector(".msg") : nx.querySelector(".msg") || nx) : null;
      out.sumPos = css(sum);
      out.sumNextMid = firstMsg ? firstMsg.dataset.mid : null;
      // 汇总条下面那条消息可能正被折叠（display:none）：像素检查要用第一条可见的块
      var nextVis = null;
      for (var sib = sum.nextElementSibling; sib && !nextVis; sib = sib.nextElementSibling) {
        var cands = sib.matches(".msg, .msg-system")
          ? [sib] : Array.prototype.slice.call(sib.querySelectorAll(".msg, .msg-system"));
        for (var ci = 0; ci < cands.length; ci++) {
          if (cands[ci].getClientRects().length) { nextVis = cands[ci]; break; }
        }
      }
      out.sumNextVisibleMid = nextVis ? nextVis.dataset.mid : null;
      out.sumNextTop = nextVis ? css(nextVis).top : null;
      var rec = (st().mgSeq || []).filter(function (s) { return s && s.node === sum; })[0];
      out.sumRec = rec ? { isSep: !!rec.isSep, beforeMid: rec.before ? rec.before.mid : null,
                           ts: rec.ts, ord: rec.ord } : null;
    }
    await wait(900);
    out.overlapFoldedSettled = overlaps();
    // 关掉折叠：汇总条删除 → 也要重新定位，且不留 detached 记录
    window.__wcd.toggleCompact();
    await wait(900);
    out.summariesOff = document.querySelectorAll(".compact-summary").length;
    out.overlapOff = overlaps();
    out.seqOff = seqInfo();
    out.offPos = metrics([A.mid, B.mid, N.mid, C.mid]);
    return out;
  });

  // 8b. 展开态汇总条必须紧贴被它折叠的第一条消息：隔壁群大消息把消息推下去时，
  //     汇总条也要跟着下去（不能停在上面留出半屏空白）。
  def("summaryGluedToFirst", async function () {
    var A = msg(G1, 5, "左栏开头");
    var B = msg(G2, 6, "右栏开头");
    var Tall = msg(G1, 20, "长".repeat(900));
    var G = [msg(G2, 30, "早上好"), msg(G2, 31, "早上好")];
    FIX.items = [A, B, Tall, G[0], G[1]];
    await booted();
    window.__wcd.toggleCompact();
    await wait(500);
    var sum = document.querySelector(".compact-summary");
    var out = { summaries: document.querySelectorAll(".compact-summary").length };
    if (sum) {
      sum.click();          // 展开打招呼
      await wait(900);
      var firstVis = null;
      for (var sib = sum.nextElementSibling; sib && !firstVis; sib = sib.nextElementSibling) {
        var cands = sib.matches(".msg, .msg-system") ? [sib]
          : Array.prototype.slice.call(sib.querySelectorAll(".msg, .msg-system"));
        for (var ci = 0; ci < cands.length; ci++) {
          if (cands[ci].getClientRects().length) { firstVis = cands[ci]; break; }
        }
      }
      out.text = sum.textContent;
      out.sumPos = css(sum);
      out.firstMid = firstVis ? firstVis.dataset.mid : null;
      out.firstPos = firstVis ? css(firstVis) : null;
      out.tallPos = css(byMid(Tall.mid));
      out.gap = firstVis ? (css(firstVis).top - css(sum).bottom) : null;
      out.overlap = overlaps();
    }
    return out;
  });

  // 9. 同秒：汇总条锚定「下一组首」的完整排序键，不抢到同秒正常消息前面
  def("summarySameTs", async function () {
    // 左栏：同秒先来一条正常消息 X，再来两条打招呼（同一人）→ 汇总条应贴在打招呼组前
    var X = msg(G1, 2, "X");
    var G1m = msg(G1, 2, "早上好");
    var G2m = msg(G1, 3, "早上好");
    var B = msg(G2, 2, "B");
    FIX.items = [X, G1m, G2m, B];
    await booted();
    var out = {};
    window.__wcd.toggleCompact();   // 打开精简 / 折叠
    await wait(700);
    var sum = document.querySelector('.compact-summary');
    out.hasSum = !!sum;
    var rec = (st().mgSeq || []).filter(function (s) { return s && s.node === sum; })[0];
    out.sumRec = rec ? { isSep: !!rec.isSep, ts: rec.ts, ord: rec.ord,
                         beforeMid: rec.before ? rec.before.mid : null } : null;
    if (sum) {
      var nx = sum.nextElementSibling;
      var firstMsg = nx ? (nx.classList.contains("msg-run") ? nx.querySelector(".msg") : (nx.querySelector(".msg") || nx)) : null;
      out.nextMid = firstMsg ? firstMsg.dataset.mid : null;
      out.sum = css(sum); out.next = firstMsg ? css(firstMsg) : null;
    }
    out.overlap = overlaps();
    out.pos = metrics([X.mid, G1m.mid, G2m.mid, B.mid]);
    return out;
  });

  // 10. 普通尾追加（没有任何高度变化）不能触发整表重定位（性能）
  def("tailAppendPerf", async function () {
    FIX.items = [];
    for (var i = 0; i < 20; i++) FIX.items.push(msg(G1 + (i % 2) * 111, i, "m" + i));
    await booted();
    var r0 = window.__wcd.mgStats().relocates || 0;
    var out = {};
    var added = [];
    for (var k = 0; k < 12; k++) {
      var m = msg(G1 + (k % 2) * 111, 100 + k, "tail" + k);
      added.push(m);
      live(m.gid, [m]);
      await wait(30);
    }
    out.relocates = (window.__wcd.mgStats().relocates || 0) - r0;
    out.overlapNow = overlaps();
    await wait(900);
    out.overlapSettled = overlaps();
    out.count = document.querySelectorAll("#msg-list .msg").length;
    out.expect = 20 + added.length;
    out.last = css(byMid(added[added.length - 1].mid));
    out.seq = seqInfo();
    return out;
  });

  // 11. 切窗口后的空状态：空合并视图 → 切单群 → 切回合并 → 第一条消息必须能上屏
  def("emptySwitch", async function () {
    FIX.items = [];
    await booted();
    var out = { emptyRendered: !!document.querySelector("#msg-list .empty-state") };
    window.__wcd.select(G1);
    await wait(300);
    out.currentAfterSelect = st().current;          // 切群真的切成功（不是只点了按钮）
    out.mergeAfterSelect = !!st().merge;
    out.colsAfterSelect = document.querySelectorAll(".mg-col").length;
    window.__wcd.merge();
    await wait(600);
    out.mergeAfterMerge = !!st().merge;
    out.mergeGidsAfterMerge = (st().mergeGids || []).map(Number);
    out.colsAfterMerge = document.querySelectorAll(".mg-col").length;
    out.emptyAfterSwitch = !!document.querySelector("#msg-list .empty-state");
    out.cols = document.querySelectorAll(".mg-col").length;
    var A = msg(G1, 1, "A");
    live(G1, [A]);
    out.colsAfterMessage = document.querySelectorAll(".mg-col").length;
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    out.seqNow = seqInfo();
    await wait(900);
    out.msgCountSettled = document.querySelectorAll("#msg-list .msg").length;
    out.overlapSettled = overlaps();
    return out;
  });

  // 12. 折叠后再迟到补入同栏普通消息：汇总条只能有一条，且整组不被顶下去
  //     左(2s 甲) / 右(3s 乙) / 右(5s 招呼 甲)，打开折叠 → 右栏 5s 前出现汇总条；
  //     随后补入 右(3s 乙)：旧实现只按 anchor.previousElementSibling 复用汇总条，
  //     会把旧汇总留在原地、再插一条新的（同一个 key 两条），整组被顶下一个汇总条高。
  def("foldLateSummary", async function () {
    var A = msg(G1, 2, "A");
    var B = msg(G2, 3, "B");
    var H = msg(G2, 5, "早上好", { sender_id: 11, sender_name: "甲" });
    FIX.items = [A, B, H];
    await booted();
    window.__wcd.toggleCompact();     // 打开精简/折叠
    await wait(600);
    var out = { sumsBefore: document.querySelectorAll(".compact-summary").length };
    out.forBefore = Array.prototype.map.call(document.querySelectorAll(".compact-summary"),
      function (n) { return n.dataset.for; });
    out.overlapBefore = overlaps();
    // 迟到补入：同栏、同作者(乙)、时间在 B 之后 H 之前
    var L = msg(G2, 4, "B2", { sender_id: 22, sender_name: "乙" });
    live(G2, [L]);
    await wait(60);
    out.sumsNow = document.querySelectorAll(".compact-summary").length;
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(1000);                                    // 沉降
    out.sumsSettled = document.querySelectorAll(".compact-summary").length;
    out.forSettled = Array.prototype.map.call(document.querySelectorAll(".compact-summary"),
      function (n) { return n.dataset.for; });
    out.sumMids = Array.prototype.map.call(document.querySelectorAll(".compact-summary"),
      function (n) { return n.dataset.for; });
    out.dom = domDump();
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    out.expectCount = 4;
    out.pos = metrics([A.mid, B.mid, L.mid, H.mid]);
    out.expectOrder = [A.mid, B.mid, L.mid];        // 折叠中招呼是 display:none，不参与像素顺序
    out.hiddenH = byMid(H.mid) ? css(byMid(H.mid)).h : null;
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    out.sumRecs = (st().mgSeq || []).filter(function (s) { return s && s.node && s.node.classList.contains("compact-summary"); }).length;
    // 展开：被折叠的招呼放回来后仍只有一条汇总条、顺序正确、无重叠
    var sum0 = document.querySelector(".compact-summary");
    if (sum0) sum0.click();
    await wait(800);
    out.sumsExpanded = document.querySelectorAll(".compact-summary").length;
    out.posExpanded = metrics([A.mid, B.mid, L.mid, H.mid]);
    out.overlapExpanded = overlaps();
    out.seqExpanded = seqInfo();
    return out;
  });

  // 13. 用户持续滚动（input 不断）时沉降仍须有上限：到 600ms 必须定位，且不抢 scrollTop
  def("settleScrolling", async function () {
    var A = msg(G1, 1, "A"), B = msg(G2, 2, "B"), C = msg(G1, 3, "C");
    FIX.items = [A, B, C];
    await booted();
    var s = st();
    s.follow = false; s.userAwayBottom = true;
    var sc = scNode();
    sc.scrollTop = 120;
    await wait(150);
    var before = window.__wcd.mgStats().settles;
    var st0 = sc.scrollTop;
    // 连续 1.5s：每 60ms 一次用户输入（wheel）+ 一次沉降请求（模拟图片陆续加载）
    for (var i = 0; i < 25; i++) {
      sc.dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true }));
      window.__wcd.mgSchedule(400);
      await wait(60);
    }
    var during = window.__wcd.mgStats().settles;
    var st1 = sc.scrollTop;
    await wait(900);
    return { settlesBefore: before, settlesDuring: during, settlesAfter: window.__wcd.mgStats().settles,
             scrollBefore: st0, scrollAfter: st1,
             overlapSettled: overlaps() };
  });

  // 14. 裸节点续条：同批迟到补入「问候 + 正常」，正常消息必须并进问候所在组
  //     初始 左(6s 作者1) / 右(7s 作者1)，compact 打开；同批迟到补
  //     左(1s 作者3 问候)、左(4s 作者3 正常)。问候被折叠成汇总条后，正常消息若是裸节点
  //     （并排挂在日盒下、gfirst=0、无昵称），旧实现只按 isFirst && !cont 判续条，不会降级；
  //     修好后它必须并进问候所在组、拿到可见组首署名，且序列唯一、无重叠。
  def("lateBareGreet", async function () {
    var A = msg(G1, 6, "A6", { sender_id: 1, sender_name: "丙" });
    var B = msg(G2, 7, "B7", { sender_id: 1, sender_name: "丙" });
    FIX.items = [A, B];
    await booted();
    if (!st().compact) { window.__wcd.toggleCompact(); await wait(400); }
    var H = msg(G1, 1, "早上好", { sender_id: 3, sender_name: "丁" });
    var N = msg(G1, 4, "正常消息", { sender_id: 3, sender_name: "丁" });
    live(G1, [H, N]);                                   // 同批补入
    await wait(60);
    function runOf(n) { return n && n.closest ? n.closest(".msg-run") : null; }
    var out = { compact: !!st().compact, sumsNow: document.querySelectorAll(".compact-summary").length };
    out.msgCount = document.querySelectorAll("#msg-list .msg").length;
    var hn = byMid(N.mid), hh = byMid(H.mid);
    out.nExists = !!hn; out.hExists = !!hh;
    out.nGfirst = hn ? (hn.dataset.gfirst || "0") : null;
    out.nRunIsMsgRun = !!(runOf(hn) && runOf(hn).classList.contains("msg-run"));
    out.nRunIsCont = !!(runOf(hn) && runOf(hn).classList.contains("cont"));
    out.nBare = hn ? hn.parentNode.classList.contains("mg-col") : null;
    out.sameRun = !!(hn && hh && runOf(hn) && runOf(hn) === runOf(hh));
    out.nNameRow = hn ? !!hn.querySelector(".m-name") : null;
    out.pos = metrics([H.mid, N.mid]);
    out.overlapNow = overlaps();
    out.seqNow = seqInfo();
    await wait(1000);
    var hn2 = byMid(N.mid);
    out.sameRunSettled = !!(hn2 && byMid(H.mid) && runOf(hn2) === runOf(byMid(H.mid)));
    out.nGfirstSettled = hn2 ? (hn2.dataset.gfirst || "0") : null;
    out.sumsSettled = document.querySelectorAll(".compact-summary").length;
    out.posSettled = metrics([H.mid, N.mid]);
    out.overlapSettled = overlaps();
    out.seqSettled = seqInfo();
    out.dom = domDump();
    return out;
  });

  // 15. 合并时间线「回到最新」：上下文里点按钮必须贴底；普通进入仍停第一条未读
  //     回归：阅读位置=第一条未读时，context-exit 走 selectMerge({force,toLatest})，
  //     载入后仍按偏好设 bootUnreadMid，bootReveal 会跳回第一条未读。
  def("ctxExitToLatest", async function () {
    var body = "合并时间线未读回归 ";
    for (var k = 0; k < 6; k++) body += body;
    var items = [];
    for (var i = 1; i <= 40; i++) items.push(msg(i % 2 ? G1 : G2, i, "第 " + i + " 条 " + body));
    FIX.items = items;
    FIX.around = items.slice(0, 8);            // 引用/搜索上下文：载入 1..8s
    FIX.bootstrap.read = { 111: BASE + 10 * 1000, 222: BASE + 10 * 1000 };
    await booted();
    await wait(1400);                          // 等未读定位 + 首轮沉降
    var firstUnread = items[10];               // 11s，G1
    var out = {
      posMode: st().posMode,
      atBottomAfterBoot: atBottom(),
      bootFirstMid: (firstVisible() && firstVisible().n.dataset.mid) || null,
      firstUnreadMid: firstUnread.mid,
      scH: scNode().clientHeight,
    };
    var n0 = byMid(firstUnread.mid);
    out.firstUnreadTop = n0
      ? Math.round((n0.getBoundingClientRect().top - scNode().getBoundingClientRect().top) * 10) / 10
      : null;
    await window.__wcd.ctx(G1, items[0].mid);
    await wait(600);
    out.ctxMode = st().mode;
    out.ctxBannerHidden = document.getElementById("context-banner").classList.contains("hidden");
    document.getElementById("context-exit").click();
    await wait(1400);
    out.exitMode = st().mode;
    out.exitBannerHidden = document.getElementById("context-banner").classList.contains("hidden");
    out.exitAtBottom = atBottom();
    out.exitGap = Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight);
    var last = byMid(items[items.length - 1].mid);
    if (last) {
      var lr = last.getBoundingClientRect(), sr = scNode().getBoundingClientRect();
      out.exitLastVisible = lr.bottom <= sr.bottom + 2 && lr.bottom >= sr.top;
    } else out.exitLastVisible = false;
    return out;
  });

  // 16. 合并视图跨重启「回到上次离开的位置」：本机有位置档案时必须停回原锚点，
  //     不能像旧实现那样因为没有合并缓存就落到底部。
  def("resumeMergePos", async function () {
    FIX.items = RESUME_POS;
    FIX.bootstrap = groupsFix();
    // 全部已读：这次只考位置恢复，别让未读落点掺和
    FIX.bootstrap.read = { 111: BASE + 10 * 86400 * 1000, 222: BASE + 10 * 86400 * 1000 };
    await booted();
    await wait(500);
    var fv = firstVisible();
    var anchor = RESUME_POS[19];
    var n = byMid(anchor.mid);
    var top = n ? Math.round((n.getBoundingClientRect().top - scNode().getBoundingClientRect().top) * 10) / 10 : null;
    return {
      firstVisibleMid: fv && fv.n.dataset.mid,
      anchorMid: anchor.mid,
      anchorTop: top,
      atBottom: atBottom(),
      gap: Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight),
    };
  });

  // 17. 合并范围/栏序换过：旧位置档案（gids 不一致）不能套用，应正常贴底。
  def("resumeMergeSetChanged", async function () {
    FIX.items = RESUME_POS;
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 10 * 86400 * 1000, 222: BASE + 10 * 86400 * 1000 };
    await booted();
    await wait(500);
    var fv = firstVisible();
    return {
      firstVisibleMid: fv && fv.n.dataset.mid,
      anchorMid: RESUME_POS[19].mid,
      atBottom: atBottom(),
      gap: Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight),
    };
  });

  // 17b. 「回到上次离开的位置」：离开时停在底部（atBottom=true），但锚点已经被
  //      大量新消息挤出首屏 80 条。旧规则直接贴最新（跨过中间全部未读）；
  //      现在必须走 /api/around 载回锚点附近、停回上次那个屏幕、不自动标已读，
  //      新消息只进「N 条新消息」浮标，后台续载到最新后视口不动。
  def("resumeMergeBottomDrift", async function () {
    var B = BOTTOM_DRIFT || { old: [], latest: [] };
    FIX.items = B.latest;
    FIX.around = B.old;
    FIX.newer = function (afterTs, limit) {
      if (limit === 1) return [];
      if (afterTs < B.latest[0].ts) return B.latest;   // 后台续载到最新
      return [];
    };
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 50 * 1000, 222: BASE + 50 * 1000 };   // 旧 40 条都已读
    FIX.bootstrap.groups[0].unread = 40;
    FIX.bootstrap.groups[1].unread = 40;
    for (var i = 0; i < 100; i++) {
      if (window.__wcd && listNode() && listNode().children.length && st().mode === "context") break;
      await wait(50);
    }
    var anchor = B.old[10];
    var an = byMid(anchor.mid);
    var fv0 = firstVisible();
    var early = {
      mode: st().mode,
      ctxRestore: !!st().ctxRestore,
      atBottom: atBottom(),
      aroundCalls: FIX.aroundCalls || 0,
      msgCount: document.querySelectorAll("#msg-list .msg").length,
      anchorTop: an ? anchorOff(an) : null,
      firstVisibleMid: fv0 && fv0.n.dataset.mid,
      readCalls: (FIX.readCalls || []).length,
      atBottomBanner: !document.getElementById("context-banner").classList.contains("hidden"),
    };
    var settled = await settleStable();
    var an2 = byMid(anchor.mid);
    var fv = firstVisible();
    return {
      posMode: st().posMode,
      anchorMid: anchor.mid,
      newFirstTs: B.latest[0].ts,
      early: early,
      settled: settled,
      mode: st().mode,
      atBottom: atBottom(),
      gap: Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight),
      anchorTop: an2 ? anchorOff(an2) : null,
      firstVisibleMid: fv && fv.n.dataset.mid,
      msgCount: document.querySelectorAll("#msg-list .msg").length,
      pill: window.__wcd.pillDbg(),
      readCalls: (FIX.readCalls || []).slice(),
      scH: scNode().clientHeight,
    };
  });

  // 17b2. 单群视图的同一场景（单群 / 合并都要走通）：离开时在底部、锚点被挤出首屏 →
  //       用 /api/around?gid=… 载回锚点附近，停回原屏幕，不自动标已读。
  def("resumeGroupBottomDrift", async function () {
    var B = BOTTOM_DRIFT || { old: [], latest: [] };
    FIX.items = B.latest;
    FIX.around = B.old;
    FIX.newer = function (afterTs, limit) {
      if (limit === 1) return [];
      if (afterTs < B.latest[0].ts) return B.latest;
      return [];
    };
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 50 * 1000 };
    FIX.bootstrap.groups[0].unread = 80;
    FIX.bootstrap.groups[1].unread = 0;
    for (var i = 0; i < 100; i++) {
      if (window.__wcd && listNode() && listNode().children.length && st().mode === "context") break;
      await wait(50);
    }
    var anchor = B.old[10];
    var early = {
      mode: st().mode, ctxRestore: !!st().ctxRestore, merge: !!st().merge,
      aroundCalls: FIX.aroundCalls || 0,
    };
    var settled = await settleStable();
    var an = byMid(anchor.mid);
    var fv = firstVisible();
    return {
      posMode: st().posMode,
      anchorMid: anchor.mid,
      newFirstTs: B.latest[0].ts,
      early: early,
      settled: settled,
      merge: !!st().merge,
      mode: st().mode,
      atBottom: atBottom(),
      gap: Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight),
      anchorTop: an ? anchorOff(an) : null,
      firstVisibleMid: fv && fv.n.dataset.mid,
      msgCount: document.querySelectorAll("#msg-list .msg").length,
      pill: window.__wcd.pillDbg(),
      readCalls: (FIX.readCalls || []).slice(),
    };
  });

  // 17c. 同样的 atBottom=true 档案，但锚点还在最新 80 条里（只多了几条新消息）→
  //      保持原来的行为：直接贴底看最新，不绕 /api/around。
  def("resumeMergeBottomNear", async function () {
    var B = BOTTOM_DRIFT || { old: [], latest: [] };
    FIX.items = B.latest;
    FIX.around = B.old;
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 50 * 1000, 222: BASE + 50 * 1000 };
    FIX.bootstrap.groups[0].unread = 40;
    FIX.bootstrap.groups[1].unread = 40;
    await booted();
    await wait(600);
    return {
      posMode: st().posMode,
      mode: st().mode,
      atBottom: atBottom(),
      gap: Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight),
      aroundCalls: FIX.aroundCalls || 0,
      msgCount: document.querySelectorAll("#msg-list .msg").length,
    };
  });

  // 18. 合并视图「第一条未读」：一下午攒了几百条，首条未读远在首屏 80 条之外。
  //     必须按各群已读水位找到真正的那条并载入附近，而不是从“最新一页的第一条”开始。
  //     只有一个群有未读、另一群同时间段的消息早已读过：不能拿全范围水位误定位到已读消息。
  def("resumeMergeUnread", async function () {
    if (LATE) {
      // 定位窗口内（≈450ms）突然把行高改大：整页高度重排，阅读锚点必须跟着修正。
      // 这是「延迟布局覆盖阅读锚点」的确定性复现，不依赖网络。
      setTimeout(function () {
        var tag = document.createElement("style");
        tag.textContent = "#msg-list .msg{line-height:2.6 !important}";
        document.head.appendChild(tag);
      }, 450);
    }
    var old = [], latest = [];
    for (var i = 1; i <= 60; i++) old.push(msg(i % 2 ? G1 : G2, i, "旧未读 " + i));
    for (var j = 100; j < 120; j++) latest.push(msg(j % 2 ? G1 : G2, j, "最新 " + j));
    FIX.items = latest;
    FIX.around = old;
    FIX.newer = function (afterTs, limit, gid) {
      if (limit === 1) {                             // 按群水位找该群的首条未读
        return old.filter(function (m) { return Number(m.gid) === gid && m.ts > afterTs; }).slice(0, 1);
      }
      if (afterTs < latest[0].ts) return latest;     // 后台续载到最新
      return [];
    };
    FIX.bootstrap = groupsFix();
    // 左群已读水位在最后（它同一时段的消息都已读）；右群只读到 20s，之后还有未读。
    FIX.bootstrap.read = { 111: BASE + 10 * 86400 * 1000, 222: BASE + 20000 };
    FIX.bootstrap.groups[0].unread = 0;
    FIX.bootstrap.groups[1].unread = 30;
    var anchor0 = old[21];                            // 22s，右群第一条未读；前面还有 21 条可滚
    await booted();                                  // 上下文窗口 + 续载完成后 mode=live
    var settled = await settleStable();              // 等位置真正落定，不用固定 sleep
    var fv = firstVisible();
    var an = byMid(anchor0.mid);
    return {
      posMode: st().posMode,
      mode: st().mode,
      firstVisibleMid: fv && fv.n.dataset.mid,
      firstUnreadMid: anchor0.mid,                   // 不是左群 1s 的已读消息
      firstUnreadTop: an ? anchorOff(an) : null,
      scH: scNode().clientHeight,
      atBottom: atBottom(),
      gap: Math.round(scNode().scrollHeight - scNode().scrollTop - scNode().clientHeight),
      msgCount: document.querySelectorAll("#msg-list .msg").length,
      settled: settled,
    };
  });

  // 19. 「上次看到这里」临时分割线：在最后一条已读与第一条未读之间，横跨两栏、不占布局。
  def("seenMark", async function () {
    var items = [];
    for (var i = 1; i <= 40; i++) items.push(msg(i % 2 ? G1 : G2, i, "看 " + i));
    // 边界消息换一个发言人：让它是新一组（组首）而不是上一组的续条，覆盖「线压住上一条」的组首路径
    items[15] = msg(items[15].gid, 16, "看 16", { sender_id: 23, sender_name: "丙" });
    FIX.items = items;
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 15000, 222: BASE + 15000 };
    FIX.bootstrap.groups[0].unread = 5;
    FIX.bootstrap.groups[1].unread = 5;
    await booted();
    await wait(700);
    // 重新整表渲染：线和 34px 留白必须在 renderMerge 返回的同一任务里就位（不能等 rAF/timeout 再补，否则会先画再跳）
    var syncImmediate = false;
    if (window.__wcd && window.__wcd.renderMerge) {
      window.__wcd.renderMerge();
      syncImmediate = !!document.querySelector(".seen-mark");
    }
    await wait(400);
    var mark = document.querySelector(".seen-mark");
    var boundary = items[15];                       // 16s，水位 15s 后的第一条
    var bn = byMid(boundary.mid);
    var lr = listNode().getBoundingClientRect();
    var br = bn ? bn.getBoundingClientRect() : null;
    var bnRun = bn && bn.closest(".msg-run");
    var gr = bnRun ? bnRun.getBoundingClientRect() : null;
    var cs = mark ? getComputedStyle(mark) : null;
    var label = mark ? mark.querySelector("span") : null;
    var labelRect = label ? label.getBoundingClientRect() : null;
    var prevMsg = null;
    if (bn) {
      var col = bn.closest(".mg-col");
      if (col) {
        var msgs = Array.prototype.slice.call(col.querySelectorAll(".msg"));
        var idx = msgs.indexOf(bn);
        for (var j = idx - 1; j >= 0; j--) {
          if (msgs[j].getClientRects().length) { prevMsg = msgs[j]; break; }
        }
      }
    }
    var prevRect = prevMsg ? prevMsg.getBoundingClientRect() : null;
    return {
      exists: !!mark,
      syncImmediate: syncImmediate,
      text: mark ? mark.textContent.trim() : null,
      inList: !!(mark && mark.parentNode === listNode()),
      position: cs ? cs.position : null,
      markTop: mark ? parseFloat(mark.style.top) : null,
      boundaryTop: br ? Math.round((br.top - lr.top) * 10) / 10 : null,
      groupTop: gr ? Math.round((gr.top - lr.top) * 10) / 10 : null,
      labelTop: labelRect ? Math.round((labelRect.top - lr.top) * 10) / 10 : null,
      labelBottom: labelRect ? Math.round((labelRect.bottom - lr.top) * 10) / 10 : null,
      prevBottom: prevRect ? Math.round((prevRect.bottom - lr.top) * 10) / 10 : null,
      overlapsPrev: !!(labelRect && prevRect && labelRect.top < prevRect.bottom - 1),
      boundaryMid: boundary.mid,
    };
  });

  // 20. 全部已读：没有“上次看到这里”分割线。
  // 19b. 「以下是新消息」线 + 折叠的打招呼 + 边界消息（复现：线压在消息头上）
  def("seenMarkFold", async function () {
    var A1 = msg(G1, 1, "左一");
    var A2 = msg(G1, 3, "左二");
    var old = msg(G2, 2, "前情", { sender_id: 22, sender_name: "乙" });
    var B = msg(G2, 20, "饲养员手记20261220.pdf", {
      sender_id: 77, sender_name: "丙", kind: "file",
      file: { name: "饲养员手记20261220.pdf", url: "", local: true, size: 2500000 },
    });
    var H = msg(G2, 28, "早早w", { sender_id: 77, sender_name: "丙" });
    FIX.items = [A1, old, A2, B, H];
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 5000, 222: BASE + 5000 };
    FIX.bootstrap.groups[0].unread = 2;
    FIX.bootstrap.groups[1].unread = 2;
    await booted();
    await wait(1000);
    function rect(n) {
      if (!n) return null;
      var r = n.getBoundingClientRect(), lr = listNode().getBoundingClientRect();
      return { top: Math.round((r.top - lr.top) * 10) / 10, bottom: Math.round((r.bottom - lr.top) * 10) / 10,
               left: Math.round(r.left - lr.left), w: Math.round(r.width), h: Math.round(r.height) };
    }
    var mark = document.querySelector(".seen-mark");
    var lbl = mark ? mark.querySelector("span") : null;
    var bn = byMid(B.mid);
    var run = bn ? bn.closest(".msg-run") : null;
    var ptime = bn ? bn.querySelector(".m-ptime") : null;
    var head = bn ? bn.querySelector(".m-head") : null;
    var sum = document.querySelector(".compact-summary");
    var hn = byMid(H.mid);
    var gap = document.querySelector('.seen-gap[data-gid="222"]');
    // 边界消息在本栏里的上一条可见消息
    var prevMsg = null;
    if (bn) {
      var col = bn.closest(".mg-col");
      var msgs = Array.prototype.slice.call(col.querySelectorAll(".msg"));
      for (var k = msgs.indexOf(bn) - 1; k >= 0; k--) {
        if (msgs[k].getClientRects().length) { prevMsg = msgs[k]; break; }
      }
    }
    return {
      mark: rect(mark), label: rect(lbl),
      bn: rect(bn), run: rect(run), ptime: rect(ptime), head: rect(head),
      gap: rect(gap), gapH: gap ? Math.round(gap.getBoundingClientRect().height) : null,
      gapNext: gap && gap.nextElementSibling ? gap.nextElementSibling.className : null,
      prevBottom: prevMsg ? rect(prevMsg).bottom : null,
      summary: rect(sum), sumText: sum ? sum.textContent : "",
      hiddenH: hn ? (hn.getClientRects().length ? "visible" : "none") : null,
      runCls: run ? run.className : "", bnCls: bn ? bn.className : "",
      bnGfirst: bn ? bn.dataset.gfirst : null,
      sumBeforeBn: !!(sum && bn && (sum.compareDocumentPosition(bn) & Node.DOCUMENT_POSITION_FOLLOWING)),
      markTop: mark ? mark.style.top : null,
      dom: domDump(),
      markCount: document.querySelectorAll(".seen-mark").length,
    };
  });

  // 19b2. 折叠汇总条点击展开（applyCompaction → 重排）后，线/空隙仍然正确、不压消息
  def("seenMarkFoldToggle", async function () {
    var A1 = msg(G1, 1, "左一");
    var old = msg(G2, 2, "前情", { sender_id: 22, sender_name: "乙" });
    var B = msg(G2, 20, "饲养员手记20261220.pdf", {
      sender_id: 77, sender_name: "丙", kind: "file",
      file: { name: "饲养员手记20261220.pdf", url: "", local: true, size: 2500000 },
    });
    var H = msg(G2, 28, "早早w", { sender_id: 77, sender_name: "丙" });
    FIX.items = [A1, old, B, H];
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 999999, 222: BASE + 5000 };
    FIX.bootstrap.groups[1].unread = 2;
    await booted();
    await wait(800);
    var sum = document.querySelector(".compact-summary");
    if (sum) sum.click();
    await wait(900);
    function rect(n) {
      if (!n) return null;
      var r = n.getBoundingClientRect(), lr = listNode().getBoundingClientRect();
      return { top: Math.round((r.top - lr.top) * 10) / 10, bottom: Math.round((r.bottom - lr.top) * 10) / 10 };
    }
    var mark = document.querySelector(".seen-mark");
    var lbl = mark ? mark.querySelector("span") : null;
    var bn = byMid(B.mid);
    var withText = document.querySelector(".compact-summary");
    return {
      mark: rect(mark), label: rect(lbl), bn: rect(bn),
      gap: rect(document.querySelector('.seen-gap[data-gid="222"]')),
      sumText: withText ? withText.textContent : "",
      bnHead: bn ? rect(bn.querySelector(".m-head")) : null,
      bnPtime: bn ? rect(bn.querySelector(".m-ptime")) : null,
      gapCount: document.querySelectorAll(".seen-gap").length,
      overlaps: (window.__wcd && window.__wcd.overlaps) ? "n/a" : "n/a",
    };
  });

  // 19c. 边界消息由「对面栏锚点」决定位置（本栏上一条还是老消息）——以前 34px 被 anchor 吞掉，
  //      组的容器顶跑到消息顶下面，线压消息头。现在留白是真实 .seen-gap，由拉链统一摆位。
  def("seenMarkAnchor", async function () {
    var L1 = msg(G1, 1, "左一");
    var L2 = msg(G1, 10, "左十");
    var old = msg(G2, 2, "右旧", { sender_id: 22, sender_name: "乙" });
    var B = msg(G2, 20, "右边界", { sender_id: 77, sender_name: "丙" });
    FIX.items = [L1, old, L2, B];
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 15000, 222: BASE + 5000 };
    FIX.bootstrap.groups[1].unread = 1;
    await booted();
    await wait(900);
    function rect(n) {
      if (!n) return null;
      var r = n.getBoundingClientRect(), lr = listNode().getBoundingClientRect();
      return { top: Math.round((r.top - lr.top) * 10) / 10, bottom: Math.round((r.bottom - lr.top) * 10) / 10,
               left: Math.round(r.left - lr.left), w: Math.round(r.width), h: Math.round(r.height) };
    }
    var mark = document.querySelector(".seen-mark");
    var lbl = mark ? mark.querySelector("span") : null;
    var bn = byMid(B.mid);
    var run = bn ? bn.closest(".msg-run") : null;
    var gap = document.querySelector('.seen-gap[data-gid="222"]');
    var av = run ? run.querySelector(".run-av") : null;
    return {
      mark: rect(mark), label: rect(lbl), bn: rect(bn), run: rect(run),
      gap: rect(gap), gapNext: gap && gap.nextElementSibling ? gap.nextElementSibling.className : null,
      gapPrev: gap && gap.previousElementSibling ? gap.previousElementSibling.className : null,
      av: rect(av), avStyle: av ? av.style.cssText : null,
      runStyle: run ? run.style.cssText : null,
      ptime: bn ? rect(bn.querySelector(".m-ptime")) : null,
      head: bn ? rect(bn.querySelector(".m-head")) : null,
      gapCount: document.querySelectorAll(".seen-gap").length,
    };
  });

  // 19d. 边界消息是组内「续条」（同一人连发中的第二条）——空隙插在组内消息之间
  def("seenMarkCont", async function () {
    var X = msg(G1, 1, "左一");
    var A = msg(G2, 10, "丙的第一条", { sender_id: 77, sender_name: "丙" });
    var B = msg(G2, 12, "丙的第二条", { sender_id: 77, sender_name: "丙" });
    FIX.items = [X, A, B];
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 999999, 222: BASE + 10500 };
    FIX.bootstrap.groups[1].unread = 1;
    await booted();
    await wait(900);
    function rect(n) {
      if (!n) return null;
      var r = n.getBoundingClientRect(), lr = listNode().getBoundingClientRect();
      return { top: Math.round((r.top - lr.top) * 10) / 10, bottom: Math.round((r.bottom - lr.top) * 10) / 10,
               left: Math.round(r.left - lr.left), w: Math.round(r.width), h: Math.round(r.height) };
    }
    var mark = document.querySelector(".seen-mark");
    var lbl = mark ? mark.querySelector("span") : null;
    var bn = byMid(B.mid);
    var an = byMid(A.mid);
    var run = bn ? bn.closest(".msg-run") : null;
    var gap = document.querySelector('.seen-gap[data-gid="222"]');
    return {
      mark: rect(mark), label: rect(lbl), bn: rect(bn), an: rect(an),
      gap: rect(gap), gapH: gap ? Math.round(gap.getBoundingClientRect().height) : null,
      gapParent: gap && gap.parentNode ? gap.parentNode.className : null,
      gapNext: gap && gap.nextElementSibling ? gap.nextElementSibling.className : null,
      run: rect(run), bnGfirst: bn ? bn.dataset.gfirst : null,
      gapCount: document.querySelectorAll(".seen-gap").length,
    };
  });

  def("seenMarkAllRead", async function () {
    FIX.items = [];
    for (var i = 1; i <= 20; i++) FIX.items.push(msg(i % 2 ? G1 : G2, i, "看 " + i));
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 10 * 86400 * 1000, 222: BASE + 10 * 86400 * 1000 };
    await booted();
    await wait(700);
    return { exists: !!document.querySelector(".seen-mark") };
  });

  // 21. 微博卡片视频（离线 status 自带 page_info）：封面可点，点开在卡片内出 <video>，
  //     外层是 <a target=_blank>，不能顺带打开原文。
  def("cardVideo", async function () {
    var cover = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='9'%3E%3C/svg%3E";
    var v = { play: "/api/video?oid=1034:1", cover: cover, duration: 222, title: "预告片", oid: "1034:1" };
    FIX.items = [msg(G1, 1, "http://weibo.com/1/Abc", {
      kind: "card",
      cards: [{ url: "https://weibo.com/1/Abc", author: "CDPROJEKTRED", desc: "正文",
                kind: "weibo", video: v, has_video: true }],
    })];
    FIX.bootstrap = groupsFix();
    await booted();
    await wait(600);
    var card = document.querySelector(".m-card .c-video .m-video-card");
    var before = !!card;
    if (card) card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    var videoNow = !!document.querySelector(".c-video video");
    await wait(300);
    return {
      exists: before,
      video: videoNow,
      tag: (document.querySelector(".m-card") || {}).tagName || "",
      href: (document.querySelector(".m-card") || {}).dataset ? document.querySelector(".m-card").dataset.href : "",
      still: !!document.querySelector("#msg-list .msg"),
    };
  });

  // 21. 卡在 context 模式且已到最底：必须回到 live 并提交已读，否则角标永远显示未读
  def("ctxBottomUnread", async function () {
    var items = [];
    for (var i = 1; i <= 80; i++) items.push(msg(i % 2 ? G1 : G2, i, "m" + i));
    FIX.items = items;
    FIX.newer = function (afterTs, limit) {
      if (limit === 1) return items.filter(function (m) { return m.ts > afterTs; }).slice(0, 1);
      return [];                                  // 没有更晚的消息：hasMoreDown 收敛为 false
    };
    FIX.around = items.slice(20, 60);
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE, 222: BASE + 20000 };
    FIX.bootstrap.groups[1].unread = 1;
    FIX.readCalls = [];
    await booted();
    // 真实故障形态：用户从「首条未读」进入，续载收敛后视图停在 context（不是 restore）
    var S = st();
    S.mode = "context"; S.ctxRestore = false; S.hasMoreDown = false;
    var sc = scNode();
    sc.scrollTop = sc.scrollHeight;
    sc.dispatchEvent(new Event("scroll"));
    await wait(1400);
    return {
      mode: st().mode,
      calls: (FIX.readCalls || []).slice(-3),
      lastTs: items[items.length - 1].ts,
      atBottom: atBottom(),
    };
  });

  // 22. 已经在底部（差 120px、最后一条被切掉一截）：整屏算读过，水位要推到最新
  def("nearBottomReadTail", async function () {
    var items = [];
    for (var i = 1; i <= 40; i++) items.push(msg(i % 2 ? G1 : G2, i, "尾部 " + i));
    FIX.items = items;
    FIX.newer = function () { return []; };
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE, 222: BASE + 30000 };
    FIX.bootstrap.groups[1].unread = 10;
    FIX.readCalls = [];
    await booted();
    var S = st();
    var sc = scNode();
    sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 120);
    sc.dispatchEvent(new Event("scroll"));
    await wait(1400);
    var last = S.items[S.items.length - 1];
    return {
      calls: (FIX.readCalls || []).slice(-3),
      lastTs: last.ts,
      gap: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
      read222: Number(S.read[222]) || 0,
    };
  });

  // 23. 微博卡片视频（离线 status 没有 page_info，靠 /api/linkpreview 补）：
  //     这条正是群分享的 CDPR 视频卡片的路径 —— 联网预览返回 video 后必须补上播放器。
  def("cardVideoEnhance", async function () {
    var cover = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='9'%3E%3C/svg%3E";
    FIX.items = [msg(G1, 1, "http://weibo.com/1/Abc", {
      kind: "card",
      cards: [{ url: "https://weibo.com/1/Abc", author: "CDPROJEKTRED", desc: "正文",
                kind: "weibo", has_video: true, truncated: false }],
    })];
    FIX.linkpreview = {
      ok: true, kind: "weibo", v: 2, author: "CDPROJEKTRED", text: "正文",
      video: { play: "/api/video?oid=1034:1", cover: cover, duration: 222,
               title: "预告片", oid: "1034:1" },
    };
    FIX.bootstrap = groupsFix();
    await booted();
    await wait(900);
    var card = document.querySelector(".m-card .c-video .m-video-card");
    var before = !!card;
    if (card) card.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    var videoNow = !!document.querySelector(".c-video video");
    await wait(300);
    return {
      exists: before,
      video: videoNow,
      hint: (document.querySelector(".m-card") || {}).className || "",
    };
  });

  // 三级设置层次回归：设置(1) → 消息呈现(2) → 提醒规则/黑名单(3)，关闭 3 回 2、关闭 2 回 1
  def("settingsLevels", async function () {
    FIX.items = [msg(G1, 1, "普通消息")];
    await booted();
    function opens() { return [...document.querySelectorAll("dialog[open]")].map((d) => d.id).sort(); }
    function tab() {
      var b = document.querySelector("#st-nav .is-active");
      return b ? (b.dataset.stTab || "") : "";
    }
    async function openPresentFromSettings() {
      document.getElementById("btn-open-settings").click();
      await wait(60);
      document.querySelector('#st-nav [data-st-tab="reading"]').click();
      await wait(40);
      document.getElementById("st-open-present").click();
      await wait(100);
    }
    var out = {};
    // A. 设置 → 消息呈现 → 编辑提醒规则
    await openPresentFromSettings();
    out.aLevel2 = opens();
    document.getElementById("pr-tab-enhance").click();
    await wait(50);
    document.getElementById("pr-notif-edit").click();
    await wait(140);
    out.aLevel3 = opens();
    document.getElementById("nf-close").click();
    await wait(180);
    out.aAfter3 = opens();
    out.aPresentTab = document.getElementById("pr-pane-enhance").hidden ? "reduce" : "enhance";
    document.getElementById("pr-done").click();
    await wait(180);
    out.aAfter2 = opens();
    out.aTab = tab();
    document.getElementById("st-done").click();
    await wait(140);
    out.aAfter1 = opens();
    // B. 设置 → 消息呈现 → 添加/移除黑名单成员
    await openPresentFromSettings();
    out.bLevel2 = opens();
    document.getElementById("pr-blk-manage").click();
    await wait(160);
    out.bLevel3 = opens();
    document.getElementById("blk-cancel").click();
    await wait(180);
    out.bAfter3 = opens();
    document.getElementById("pr-done").click();
    await wait(180);
    out.bAfter2 = opens();
    out.bTab = tab();
    document.getElementById("st-done").click();
    await wait(140);
    out.bAfter1 = opens();
    return out;
  });

  // 微博搜索卡片：显示搜索词 + 讨论数，不再只剩「1000+条最新讨论 / weibo.com」
  def("searchCardRender", async function () {
    FIX.linkpreviewCalls = 0;
    FIX.items = [msg(G1, 1, "http://t.cn/AXQOiScC", {
      kind: "card",
      cards: [{
        url: "https://s.weibo.com/weibo?q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92",
        title: "领导要求43秒无删减剪成30秒", desc: "1000+条最新讨论",
        pic: "", kind: "search", query: "领导要求43秒无删减剪成30秒", platform: "weibo",
      }],
    })];
    await booted();
    await wait(300);
    var card = document.querySelector(".m-card.searchcard");
    var out = { exists: !!card, linkpreviewCalls: FIX.linkpreviewCalls || 0 };
    if (card) {
      var tagBox = card.querySelector(".c-badge").getBoundingClientRect();
      var term = card.querySelector(".c-search-q");
      var termBox = term.getBoundingClientRect();
      out.sameRow = termBox.left > tagBox.right && termBox.top < tagBox.bottom &&
        termBox.bottom > tagBox.top && termBox.height < 1.5*parseFloat(getComputedStyle(term).lineHeight);
      out.below = card.querySelector(".c-desc").getBoundingClientRect().top >= termBox.bottom;
      out.badge = (card.querySelector(".c-badge") || {}).textContent || "";
      out.title = (card.querySelector(".c-title") || {}).textContent || "";
      out.desc = (card.querySelector(".c-desc") || {}).textContent || "";
      out.href = card.getAttribute("href") || "";
      out.host = (card.querySelector(".c-url") || {}).textContent || "";
      card.style.maxWidth = "230px";
      term.textContent = "LongSearchTerm".repeat(12);
      out.wraps = term.clientHeight > 2*termBox.height && term.scrollHeight <= term.clientHeight+1 &&
        card.scrollWidth <= card.clientWidth+1;
    }
    return out;
  });

  // 消息呈现实时预览：五档 / 原文-当前对比 / 展示优化开关 / 黑名单 / 加强开关
  def("presentPreview", async function () {
    FIX.items = [msg(G1, 1, "普通消息")];
    await booted();
    document.getElementById("btn-present").click();
    await wait(80);
    var pv = document.getElementById("pr-preview");
    function snap() {
      return {
        key: pv.dataset.key || "", tab: pv.dataset.tab || "", mode: pv.dataset.mode || "",
        text: pv.textContent || "",
        summary: (pv.querySelector(".pr-pv-summary") || {}).textContent || "",
        hint: (pv.querySelector(".prc-hint") || {}).textContent || "",
        bubble: (Array.from(pv.querySelectorAll(".pr-pv-bubble")).map(function (x) { return x.textContent || ""; }).join("|")),
        hidden: !!pv.querySelector(".pr-pv-hidden"),
        owner: !!pv.querySelector(".pr-pv-bubble.owner"),
        recalled: !!pv.querySelector(".pr-pv-recalled"),
        pill: (pv.querySelector(".pr-pv-pill") || {}).textContent || "",
        caps: Array.from(pv.querySelectorAll(".pr-pv-cap")).map(function (x) { return x.textContent || ""; }),
      };
    }
    var out = { initial: snap(), checks: {} };
    out.initialMode = pv.dataset.mode || "";
    var greet = document.querySelector('.pr-track[data-pr-track="greet"]');
    out.greetOpts = Array.from(greet.querySelectorAll(".pr-track-btn")).map(function (b) { return b.dataset.prVal; });
    greet.querySelector('[data-pr-val="raw"]').click();
    await wait(50);
    out.raw = snap();
    greet.querySelector('[data-pr-val="capsule"]').click();
    await wait(50);
    out.capsule = snap();
    greet.querySelector('[data-pr-val="compact"]').click();
    await wait(50);
    out.compact = snap();
    greet.querySelector('[data-pr-val="fold"]').click();
    await wait(50);
    out.fold = snap();
    greet.querySelector('[data-pr-val="hide"]').click();
    await wait(50);
    out.hide = snap();
    var fraud = document.querySelector('.pr-track[data-pr-track="sys:fraud"]');
    fraud.querySelector('[data-pr-val="raw"]').click();
    await wait(50);
    out.fraudRaw = snap();
    // 展示优化三档：切到「原文 / 强化」预览对比
    var optTrack = document.querySelector('.pr-track[data-pr-opt-track="linkCards"]');
    if (optTrack) {
      optTrack.querySelector('[data-pr-val="raw"]').click();
      await wait(50);
      out.optRaw = snap();
      optTrack.querySelector('[data-pr-val="enhanced"]').click();
      await wait(50);
      out.optEnhanced = snap();
      optTrack.querySelector('[data-pr-val="official"]').click();
      await wait(50);
      out.optOfficial = snap();
    }
    // 黑名单五档
    var blkTrack = document.querySelector('#pr-blk-body .pr-track[data-blk-mode]');
    out.blkOpts = blkTrack ? Array.from(blkTrack.querySelectorAll(".pr-track-btn")).map(function (b) { return b.dataset.prVal; }) : [];
    if (blkTrack) {
      blkTrack.querySelector('[data-pr-val="capsule"]').click();
      await wait(50);
      out.blk = snap();
    }
    document.getElementById("pr-tab-enhance").click();
    await wait(50);
    out.enhanceOn = snap();
    document.getElementById("pr-owner-bubble").click();
    await wait(30);
    document.getElementById("pr-anti-recall").click();
    await wait(50);
    out.enhanceOff = snap();
    document.getElementById("pr-tab-reduce").click();
    await wait(50);
    out.backReduce = snap();
    return out;
  });

  // 原文查看 / 五档呈现 / 展示优化开关：真实列表渲染回归
  def("presentationTiers", async function () {
    var sys1 = msg(G1, 1, "官方模板：群友 加入了群", { kind: "system", sender_id: 5394206608, sender_name: "粉丝群",
      raw_text: "{{nick.DATA}} 加入了群", system_text: "官方模板：群友 加入了群",
      system_template: "{{nick.DATA}} 加入了群", system_data: { nick: { value: "群友" } } });
    var sys2 = msg(G1, 2, "官方模板：群友2 加入了群", { kind: "system", sender_id: 5394206608, sender_name: "粉丝群",
      raw_text: "{{nick.DATA}}2 加入了群", system_text: "官方模板：群友2 加入了群" });
    var ord = msg(G1, 3, "普通[太阳] @群友 https://example.com", { raw_text: "普通[太阳] @群友 https://example.com" });
    var card = msg(G1, 4, "http://t.cn/A6raw", {
      kind: "card", media_type: 13, raw_text: "分享微博：http://t.cn/A6raw 标题",
      cards: [{ url: "https://weibo.com/123/Rno8vauWh", title: "作者", desc: "卡片正文描述", kind: "weibo",
        author: "作者", author_uid: "123", author_url: "https://weibo.com/u/123",
        pics: [{ thumb: "/x1.jpg", large: "/x1.jpg" }],
        rt: { author: "原博作者", text: "原博正文" }, video: null }],
    });
    var link = msg(G1, 11, "RK3588高级开发与调试 http://t.cn/A6WX", {
      raw_text: "RK3588高级开发与调试 http://t.cn/A6WX",
      links: [{ u: "http://t.cn/A6WX", l: "https://mp.weixin.qq.com/s/abc", p: "wechat" }],
    });
    // 纯文本消息里的链接卡片：标题/摘要只来自 /api/linkpreview 的解析结果，不能拿原消息正文当标题
    FIX.linkpreview = { ok: true, kind: "web", title: "链接解析标题", desc: "链接解析摘要" };
    var quote = msg(G1, 5, "//@甲：被引用正文内容\n我的回复", {
      raw_text: "//@甲：被引用正文内容\n我的回复", quote: { text: "被引用正文内容", author: "甲" }, own_text: "我的回复",
    });
    var img = msg(G1, 6, "分享图片", { kind: "image", media_type: 1, images: ["/img1.jpg"], raw_text: "分享图片 [图片]" });
    var fraud = msg(G1, 12, "涉及资金问题请务必提高警惕，谨防诈骗。查看案例", {
      kind: "system", sender_id: 5394206608, sender_name: "粉丝群",
      raw_text: "涉及资金问题请务必提高警惕，谨防诈骗。{{cases.DATA}}",
      system_text: "涉及资金问题请务必提高警惕，谨防诈骗。查看案例",
      system_template: "涉及资金问题请务必提高警惕，谨防诈骗。{{cases.DATA}}",
      system_data: { cases: { value: "查看案例", scheme: "https://example.com/case", color: "#507daf" } },
    });
    var greet1 = msg(G1, 7, "早安～");
    var greet2 = msg(G1, 8, "早安～");
    var greet3 = msg(G1, 9, "早安～");
    var thanks = msg(G1, 10, "1.23元，@甲 谢谢老板");
    FIX.items = [sys1, sys2, ord, card, link, quote, img, fraud, greet1, greet2, greet3, thanks];
    await booted();
    await wait(160);
    function node(mid) { return document.querySelector('.msg[data-mid="' + mid + '"], .msg-system[data-mid="' + mid + '"]'); }
    function txt(n, sel) { var e = n && n.querySelector(sel); return e ? (e.textContent || "") : ""; }
    function setOpt(k, val) {
      var tr = document.querySelector('.pr-track[data-pr-opt-track="' + k + '"]');
      if (!tr) throw new Error("找不到展示优化档位：" + k);
      var b = tr.querySelector('[data-pr-val="' + val + '"]');
      if (!b) throw new Error("找不到档位值：" + k + "=" + val);
      b.click();
    }
    var out = {};
    out.defaults = {
      sysText: txt(node(sys1.mid), ".sys-inner"),
      sysClass: node(sys1.mid).className,
      emoji: node(ord.mid).querySelectorAll(".m-text .emoji").length,
      mention: node(ord.mid).querySelectorAll(".m-text .mention").length,
      link: node(ord.mid).querySelectorAll(".m-text a").length,
      linkText: txt(node(ord.mid), ".m-text"),
      linkCard: node(link.mid).querySelectorAll(".m-card").length,
      linkCardText: txt(node(link.mid), ".m-card"),
      weblink: node(link.mid).querySelectorAll(".m-text a.weblink").length,
      linkText2: txt(node(link.mid), ".m-text"),
      cardBasic: !!node(card.mid).querySelector(".m-card.basic"),
      cardPics: node(card.mid).querySelectorAll(".m-card .c-pics img, .m-card .c-pic").length,
      cardRt: !!node(card.mid).querySelector(".c-rt"),
      cardRawBtn: !!node(card.mid).querySelector(".m-raw-btn"),
      sysRawBtn: !!node(sys1.mid).querySelector(".sys-raw-btn"),
      quoteBlock: !!node(quote.mid).querySelector(".quote-block"),
      quoteText: txt(node(quote.mid), ".m-text"),
      quoteBody: txt(node(quote.mid), ".quote-block .q-text"),
      quoteJump: node(quote.mid).querySelectorAll(".quote-block .q-jump").length,
      imgBasic: !!node(img.mid).querySelector(".m-images.basic"),
      fraudLinks: node(fraud.mid).querySelectorAll(".sys-inner a").length,
      fraudLinkText: txt(node(fraud.mid), ".sys-inner a"),
      fraudHref: (node(fraud.mid).querySelector(".sys-inner a") || {}).href || "",
      summaries: document.querySelectorAll(".compact-summary").length,
      summaryText: (document.querySelector(".compact-summary") || {}).textContent || "",
      thanksChip: !!node(thanks.mid).querySelector(".rp-summary"),
      greetHidden: greet1.mid !== "" && !node(greet1.mid).getClientRects().length,
    };
    document.getElementById("btn-present").click();
    await wait(80);
    out.optInfo = {
      tracks: document.querySelectorAll(".pr-track[data-pr-opt-track]").length,
      btns: Array.prototype.map.call(document.querySelectorAll('.pr-track[data-pr-opt-track="linkCards"] .pr-track-btn'), function (b) { return b.textContent; }),
      checkboxes: document.querySelectorAll('#pr-opt-sec input[type="checkbox"]').length,
    };
    // 链接卡片化：原文 / 官方 / 优化
    setOpt("linkCards", "raw"); await wait(150);
    out.linkRaw = {
      cardCount: node(card.mid).querySelectorAll(".m-card").length,
      cardText: txt(node(card.mid), ".m-text"),
      linkText: txt(node(link.mid), ".m-text"),
      weblink: node(link.mid).querySelectorAll(".m-text a").length,
    };
    setOpt("linkCards", "official"); await wait(150);
    out.linkOfficial = {
      cardBasic: !!node(card.mid).querySelector(".m-card.basic"),
      cardPics: node(card.mid).querySelectorAll(".m-card .c-pics img, .m-card .c-pic").length,
      cardRt: !!node(card.mid).querySelector(".c-rt"),
      linkCard: node(link.mid).querySelectorAll(".m-card").length,
      weblink: node(link.mid).querySelectorAll(".m-text a.weblink").length,
      weblinkHref: (node(link.mid).querySelector(".m-text a.weblink") || {}).href || "",
      linkText2: txt(node(link.mid), ".m-text"),
    };
    setOpt("linkCards", "enhanced"); await wait(180);
    out.linkEnh = {
      cardBasic: !!node(card.mid).querySelector(".m-card.basic"),
      cardPics: node(card.mid).querySelectorAll(".m-card .c-pics img, .m-card .c-pic").length,
      cardRt: !!node(card.mid).querySelector(".c-rt"),
      linkCard: node(link.mid).querySelectorAll(".m-card").length,
      linkCardText: txt(node(link.mid), ".m-card"),
    };
    // 文本增强：原文 / 官方 / 优化
    setOpt("textEnhance", "raw"); await wait(120);
    out.textRaw = {
      emoji: node(ord.mid).querySelectorAll(".m-text .emoji").length,
      mention: node(ord.mid).querySelectorAll(".m-text .mention").length,
      text: txt(node(ord.mid), ".m-text"),
    };
    setOpt("textEnhance", "official"); await wait(120);
    out.textOfficial = {
      emoji: node(ord.mid).querySelectorAll(".m-text .emoji").length,
      mention: node(ord.mid).querySelectorAll(".m-text .mention").length,
      text: txt(node(ord.mid), ".m-text"),
    };
    setOpt("textEnhance", "enhanced"); await wait(120);
    out.textEnh = {
      emoji: node(ord.mid).querySelectorAll(".m-text .emoji").length,
      mention: node(ord.mid).querySelectorAll(".m-text .mention").length,
    };
    // 引用解析：原文 / 官方（都不拆引用块）vs 优化（引用块 + 跳转）
    out.quoteEnh = {
      block: !!node(quote.mid).querySelector(".quote-block"),
      jump: node(quote.mid).querySelectorAll(".quote-block .q-jump").length,
      qtext: txt(node(quote.mid), ".quote-block .q-text"),
    };
    setOpt("quoteParse", "raw"); await wait(120);
    out.quoteRaw = { block: !!node(quote.mid).querySelector(".quote-block"), text: txt(node(quote.mid), ".m-text") };
    setOpt("quoteParse", "official"); await wait(120);
    out.quoteOfficial = { block: !!node(quote.mid).querySelector(".quote-block"), jump: node(quote.mid).querySelectorAll(".quote-block .q-jump").length, text: txt(node(quote.mid), ".m-text") };
    setOpt("quoteParse", "enhanced"); await wait(120);
    // 系统模板：原文 / 官方 / 优化
    setOpt("systemTemplate", "raw"); await wait(120);
    out.sysRawOpt = { text: txt(node(sys1.mid), ".sys-inner"), cls: node(sys1.mid).className };
    out.fraudRawOpt = { text: txt(node(fraud.mid), ".sys-inner"), links: node(fraud.mid).querySelectorAll(".sys-inner a").length };
    setOpt("systemTemplate", "official"); await wait(120);
    out.sysOfficialOpt = {
      text: txt(node(sys1.mid), ".sys-inner"),
      links: node(fraud.mid).querySelectorAll(".sys-inner a").length,
      linkText: txt(node(fraud.mid), ".sys-inner a"),
      href: (node(fraud.mid).querySelector(".sys-inner a") || {}).href || "",
    };
    setOpt("systemTemplate", "enhanced"); await wait(120);
    out.sysEnhOpt = { text: txt(node(sys1.mid), ".sys-inner"), cls: node(sys1.mid).className };
    out.fraudEnhOpt = { links: node(fraud.mid).querySelectorAll(".sys-inner a").length };
    // 媒体卡片化：原文 / 官方 / 优化
    setOpt("mediaCards", "raw"); await wait(120);
    out.mediaRaw = {
      imgs: node(img.mid).querySelectorAll(".m-images img, .m-image").length,
      text: txt(node(img.mid), ".m-text"),
      rawOnly: node(img.mid).classList.contains("prc-raw-only"),
    };
    setOpt("mediaCards", "official"); await wait(120);
    out.mediaOfficial = {
      basic: !!node(img.mid).querySelector(".m-images.basic"),
      imgs: node(img.mid).querySelectorAll(".m-images img, .m-image").length,
    };
    setOpt("mediaCards", "enhanced"); await wait(120);
    out.mediaEnh = {
      basic: !!node(img.mid).querySelector(".m-images.basic"),
      imgs: node(img.mid).querySelectorAll(".m-images img, .m-image").length,
    };
    // 系统消息五档
    function pick(cat, val) { document.querySelector('.pr-track[data-pr-track="' + cat + '"] [data-pr-val="' + val + '"]').click(); }
    pick("sys:join", "raw"); await wait(140);
    out.sysRaw = { text: txt(node(sys1.mid), ".sys-inner"), pcat: node(sys1.mid).dataset.pcat };
    pick("sys:join", "compact"); await wait(140);
    out.sysCompact = { cls: node(sys1.mid).className, cover: !!node(sys1.mid).querySelector(".prc-cover"), hint: txt(node(sys1.mid), ".prc-hint") };
    pick("sys:join", "fold"); await wait(140);
    out.sysFold = {
      summaries: Array.prototype.map.call(document.querySelectorAll(".compact-summary"), function (n) { return n.textContent || ""; }),
      hidden: node(sys1.mid).classList.contains("prc-collapsed"),
    };
    pick("sys:join", "hide"); await wait(160);
    out.sysHide = { exists: !!node(sys1.mid) };
    // 早安五档
    pick("greet", "raw"); await wait(140);
    out.greetRaw = { sum: document.querySelectorAll(".compact-summary").length, exists: !!node(greet1.mid), text: txt(node(greet1.mid), ".m-text") };
    pick("greet", "capsule"); await wait(140);
    out.greetCapsule = { cls: node(greet1.mid).className, pill: txt(node(greet1.mid), ".prc-pillbtn") };
    pick("greet", "compact"); await wait(140);
    out.greetCompact = { cls: node(greet1.mid).className, hint: txt(node(greet1.mid), ".prc-hint") };
    pick("greet", "fold"); await wait(140);
    out.greetFold = { summaries: document.querySelectorAll(".compact-summary").length };
    pick("greet", "hide"); await wait(160);
    out.greetHide = { exists: !!node(greet1.mid) };
    return out;
  });

  // 「按内容减弱」：固定节日祝福语（整条相等）/ 关键词过滤（包含）+ 面板输入与五档
  def("presentationContent", async function () {
    var FEST = "🎉 中秋快乐，月圆人团圆！";
    var f1 = msg(G1, 1, FEST);
    var f2 = msg(G1, 2, FEST, { sender_id: 12, sender_name: "丙" });
    var kw = msg(G1, 3, "这条消息里有关键字，应该被减弱");
    var plain = msg(G1, 4, "普通消息，不命中");
    var kg = msg(G1, 5, "早安");                                          // 关键词「早安」优先于 greet
    var sys = msg(G1, 6, "群友 加入了群 关键字", { kind: "system", sender_id: 5394206608, sender_name: "粉丝群", system_text: "群友 加入了群 关键字" });
    var quoteKw = msg(G1, 7, "我的回复 //@甲：含关键字", { quote: { text: "含关键字", author: "甲" }, own_text: "我的回复" });
    var kw2 = msg(G1, 8, "这里包含新的密语哦");
    FIX.items = [f1, f2, kw, plain, kg, sys, quoteKw, kw2];
    await booted();
    await wait(260);
    function node(m) { return document.querySelector('.msg[data-mid="' + m.mid + '"], .msg-system[data-mid="' + m.mid + '"]'); }
    function pcat(m) { var n = node(m); return n ? (n.dataset.pcat || "") : "MISSING"; }
    function tx(n, sel) { var e = n && n.querySelector(sel); return e ? (e.textContent || "") : ""; }
    function summaries() {
      return Array.prototype.map.call(document.querySelectorAll(".compact-summary"), function (n) { return n.textContent || ""; });
    }
    var out = {};
    out.initial = {
      f1pcat: pcat(f1), f2pcat: pcat(f2),
      kwPcat: pcat(kw), kwClass: node(kw) ? node(kw).className : "", kwPill: tx(node(kw), ".prc-pillbtn"),
      plainPcat: pcat(plain), plainText: tx(node(plain), ".m-text"),
      greetKwPcat: pcat(kg),
      sysPcat: pcat(sys),
      quotePcat: pcat(quoteKw),
      kw2Pcat: pcat(kw2),
      summaries: summaries(),
      festCollapsed: !!(node(f1) && node(f1).classList.contains("prc-collapsed")),
    };
    document.getElementById("btn-present").click();
    await wait(140);
    var taF = document.getElementById("pr-custom-festival");
    var taK = document.getElementById("pr-custom-keyword");
    out.ui = {
      hasFestivalInput: !!taF, hasKeywordInput: !!taK,
      festivalVal: taF ? taF.value : "",
      keywordVal: taK ? taK.value : "",
      festivalCount: (document.getElementById("pr-custom-festival-count") || {}).textContent || "",
      keywordCount: (document.getElementById("pr-custom-keyword-count") || {}).textContent || "",
      contentTracks: document.querySelectorAll('.pr-track[data-pr-track^="content:"]').length,
      contentLabels: Array.prototype.map.call(document.querySelectorAll('.pr-track[data-pr-track^="content:"]'), function (t) {
        var row = t.closest(".pr-row");
        return row ? ((row.querySelector(".pr-row-label") || {}).textContent || "") : "";
      }),
    };
    function pick(cat, val) {
      document.querySelector('.pr-track[data-pr-track="' + cat + '"] [data-pr-val="' + val + '"]').click();
    }
    pick("content:festival", "hide"); await wait(220);
    out.festHide = { f1: !!node(f1), f2: !!node(f2), kw: !!node(kw) };
    pick("content:festival", "raw"); await wait(220);
    out.festRaw = { exists: !!node(f1), text: tx(node(f1), ".m-text"), collapsed: !!(node(f1) && node(f1).classList.contains("prc-collapsed")) };
    pick("content:festival", "compact"); await wait(220);
    out.festCompact = { cover: !!node(f1) && !!node(f1).querySelector(".prc-cover"), hint: tx(node(f1), ".prc-hint") };
    pick("content:festival", "fold"); await wait(220);
    out.festFold = { summaries: summaries() };
    pick("content:keyword", "hide"); await wait(220);
    out.kwHide = { kw: !!node(kw), kg: !!node(kg), plain: !!node(plain), kw2: !!node(kw2) };
    pick("content:keyword", "capsule"); await wait(220);
    out.kwCapsule = { covered: !!node(kw) && node(kw).classList.contains("prc-capsule"), pill: tx(node(kw), ".prc-pillbtn") };
    // 面板里改文本：新祝福语 + 新关键词；输入后 debounce 落盘、立即生效
    taF.focus();
    taF.value = FEST + "\n春节快乐，万事如意！";
    taF.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(520);
    taK.focus();
    taK.value = "不命中词, 新的密语";
    taK.dispatchEvent(new Event("input", { bubbles: true }));
    await wait(520);
    var saved = {};
    try { saved = JSON.parse(localStorage.getItem("wcd.present") || "{}").custom || {}; } catch (e) {}
    out.afterInput = {
      saved: saved,
      kw2Capsule: !!node(kw2) && node(kw2).classList.contains("prc-capsule"),
      kw2Pcat: pcat(kw2),
      kwPcat: pcat(kw),
      kgPcat: pcat(kg),
      plainPcat: pcat(plain),
      countAfter: (document.getElementById("pr-custom-keyword-count") || {}).textContent || "",
    };
    // 「恢复默认」：档位回默认（节日=折叠），文本列表保留
    document.getElementById("pr-reset").click();
    await wait(240);
    var saved2 = {};
    try { saved2 = JSON.parse(localStorage.getItem("wcd.present") || "{}").custom || {}; } catch (e) {}
    out.afterReset = {
      custom: saved2,
      festTier: (document.querySelector('.pr-track[data-pr-track="content:festival"]') || {}).dataset ? document.querySelector('.pr-track[data-pr-track="content:festival"]').dataset.t : "",
      kwTier: (document.querySelector('.pr-track[data-pr-track="content:keyword"]') || {}).dataset ? document.querySelector('.pr-track[data-pr-track="content:keyword"]').dataset.t : "",
    };
    // 清空按钮
    var clr = document.querySelector('.pr-custom-clear[data-pr-custom-clear="keyword"]');
    if (clr) clr.click();
    await wait(240);
    var saved3 = {};
    try { saved3 = JSON.parse(localStorage.getItem("wcd.present") || "{}").custom || {}; } catch (e) {}
    out.afterClear = { keyword: saved3.keyword || [], keywordCount: (document.getElementById("pr-custom-keyword-count") || {}).textContent || "" };
    return out;
  });

  // 微博头条文章卡片：标题 / 发布时间 / 作者 / 摘要（有则显示）/ 封面；信息全部来自离线字段，不联网补全
  def("cardArticle", async function () {
    var cov = "https://wx2.sinaimg.cn/wap720/cov.jpg";
    var a1 = msg(G1, 1, "http://t.cn/AX8wrB61", {
      kind: "card", media_type: 13,
      cards: [{ url: "https://weibo.com/ttarticle/p/show?id=2309405380449886667130",
        title: "灵气是一种穿透力", desc: "", pic: cov, kind: "article",
        author: "吴苏媚", author_uid: "1645820930", author_url: "https://weibo.com/u/1645820930",
        created: "2026-12-26 18:57:59", platform: "weibo" }],
    });
    var a2 = msg(G1, 2, "http://t.cn/AX8wrB62", {
      kind: "card", media_type: 13,
      cards: [{ url: "https://weibo.com/ttarticle/p/show?id=2309400000000000000001",
        title: "有摘要的文章", desc: "这是文章摘要正文，会显示在标题下面。", pic: "", kind: "article",
        author: "作者甲", author_uid: "12345", author_url: "https://weibo.com/u/12345",
        created: "2025-01-02 03:04:05", platform: "weibo" }],
    });
    FIX.items = [a1, a2];
    FIX.linkpreviewCalls = 0;
    await booted();
    await wait(240);
    function card(m) { var n = document.querySelector('.msg[data-mid="' + m.mid + '"]'); return n ? n.querySelector(".m-card") : null; }
    function tx(root, sel) { var e = root && root.querySelector(sel); return e ? (e.textContent || "") : ""; }
    var c1 = card(a1), c2 = card(a2);
    return {
      badge1: tx(c1, ".c-badge"), title1: tx(c1, ".c-title"), byline1: tx(c1, ".c-byline"),
      time1: tx(c1, ".c-time"), desc1: tx(c1, ".c-desc"), hasDescEl1: !!(c1 && c1.querySelector(".c-desc")),
      pic1: (c1 && c1.querySelector(".c-pic")) ? c1.querySelector(".c-pic").getAttribute("src") : "",
      href1: c1 ? (c1.getAttribute("data-href") || c1.getAttribute("href") || "") : "",
      badge2: tx(c2, ".c-badge"), title2: tx(c2, ".c-title"), byline2: tx(c2, ".c-byline"),
      time2: tx(c2, ".c-time"), desc2: tx(c2, ".c-desc"),
      previewCalls: FIX.linkpreviewCalls || 0,
    };
  });

  // 卡片正文里指向微博图片的 t.cn 链接：解析成功后原地替换成图片（不再补到段落 / 转发链末尾）
  def("photoLinkReplace", async function () {
    var desc = "又搜了下，有点逻辑问题—— http://t.cn/AX8AF4sz //@来去之间:“假设上海只有100辆网约车。” 另见 http://example.com/x";
    var m = msg(G1, 1, "http://weibo.com/1111681197/RxM5hbUXL", {
      kind: "card", media_type: 14,
      cards: [{ url: "https://weibo.com/1111681197/RxM5hbUXL", title: "来去之间", desc: desc,
        kind: "weibo", author: "来去之间", author_uid: "1111681197", author_url: "https://weibo.com/u/1111681197",
        created: "Sat Dec 26 22:03:44 +0800 2026", truncated: false,
        rt: { author: "北漂民工的日常", text: "原博正文", url: "https://weibo.com/5140428384/RxJUJ8Fvx" } }],
    });
    FIX.items = [m];
    FIX.linkpreview = function (u) {
      if (u.indexOf("AX8AF4sz") >= 0) return { ok: true, image: "https://wx2.sinaimg.cn/bmiddle/4242e8adgy1ikemjjyw8yj20l419dnp0.jpg" };
      return { ok: false };
    };
    await booted();
    await wait(650);
    var n = document.querySelector('.msg[data-mid="' + m.mid + '"]');
    var card = n ? n.querySelector(".m-card") : null;
    var descEl = card ? card.querySelector(".c-desc") : null;
    var img = descEl ? descEl.querySelector("img.c-inline-photo") : null;
    return {
      img: !!img,
      imgSrc: img ? img.getAttribute("src") : "",
      bound: img ? img.dataset.bound : "",
      linkCount: descEl ? descEl.querySelectorAll("a.c-inline-link").length : -1,
      linkTexts: descEl ? Array.prototype.map.call(descEl.querySelectorAll("a.c-inline-link"), function (a) { return a.textContent; }) : [],
      cpicRows: card ? card.querySelectorAll(".c-main > .c-pics").length : -1,
      inlinePics: card ? card.querySelectorAll(".c-inline-photo").length : -1,
      descText: descEl ? descEl.textContent : "",
      display: img ? getComputedStyle(img).display : "",
      maxH: img ? getComputedStyle(img).maxHeight : "",
    };
  });

  // 黑名单也要覆盖「某某某 撤回了一条消息」（kind=recall 的撤回通知跟随撤回人的黑名单档位）
  def("blacklistRecall", async function () {
    var B = msg(G1, 1, "黑名单消息", { sender_id: 77, sender_name: "黑名单人" });
    var rB = msg(G1, 2, "黑名单人 撤回了一条消息", { kind: "recall", msg_type: 331, sender_id: 77, sender_name: "黑名单人",
      system_text: "黑名单人 撤回了一条消息", raw_text: "黑名单人 撤回了一条消息", recall_mids: ["a"] });
    var rN = msg(G1, 3, "普通人 撤回了一条消息", { kind: "recall", msg_type: 331, sender_id: 88, sender_name: "普通人",
      system_text: "普通人 撤回了一条消息", raw_text: "普通人 撤回了一条消息", recall_mids: ["b"] });
    var sys = msg(G1, 4, "某人 开启了全员禁言", { kind: "system", sender_id: 5394206608, sender_name: "粉丝群",
      system_text: "某人 开启了全员禁言", raw_text: "某人 开启了全员禁言" });
    FIX.items = [B, rB, rN, sys];
    await booted();
    await wait(220);
    function node(m) { return document.querySelector('.msg[data-mid="' + m.mid + '"], .msg-system[data-mid="' + m.mid + '"]'); }
    function out() {
      return {
        b: !!node(B), recallB: !!node(rB), recallN: !!node(rN), sysNode: !!node(sys),
        pcat: node(rB) ? node(rB).dataset.pcat : "", cls: node(rB) ? node(rB).className : "",
        text: node(rB) ? (node(rB).textContent || "") : "",
        cover: !!(node(rB) && node(rB).querySelector(".prc-cover")),
      };
    }
    var res = {};
    res.initial = out();
    document.getElementById("btn-present").click();
    await wait(100);
    function pickBlk(v) { document.querySelector('#pr-blk-body .pr-track[data-blk-mode] [data-pr-val="' + v + '"]').click(); }
    pickBlk("capsule"); await wait(220); res.capsule = out();
    pickBlk("compact"); await wait(220); res.compact = out();
    pickBlk("raw"); await wait(220); res.raw = out();
    pickBlk("hide"); await wait(220); res.hide = out();
    return res;
  });

  // 卡片正文 4 行截断溢出 → 显示「展开更多」，点开看完整正文（再点收起）；短正文不出按钮；展开态重渲染不丢
  def("cardDescMore", async function () {
    var longText = "长文测试段落，".repeat(40) + "结尾标记END";
    function wbCard(mid, desc, rt) {
      return msg(G1, mid, "http://weibo.com/1111681197/RxM5hbUXL", {
        kind: "card", media_type: 14,
        cards: [{ url: "https://weibo.com/1111681197/RxM5hbUXL", title: "", desc: desc, kind: "weibo",
          author: "来去之间", author_uid: "1111681197", author_url: "https://weibo.com/u/1111681197",
          created: "Sat Dec 26 22:03:44 +0800 2026", truncated: false, rt: rt || null }],
      });
    }
    var m1 = wbCard(1, longText);
    var m2 = wbCard(2, "短正文");
    var m3 = wbCard(3, "转发语", { author: "原作者", text: longText + "RT", url: "https://weibo.com/5140428384/RxJUJ8Fvx" });
    window.__opened = [];
    window.open = function (u) { window.__opened.push(String(u)); return null; };
    FIX.items = [m1, m2, m3];
    await booted();
    await wait(320);
    function cardOf(m) { var n = document.querySelector('.msg[data-mid="' + m.mid + '"]'); return n ? n.querySelector(".m-card") : null; }
    function snap(m, sel) {
      var c = cardOf(m), d = c ? c.querySelector(sel) : null;
      var b = d ? d.nextElementSibling : null;
      if (b && !b.classList.contains("c-more")) b = null;
      return { has: !!d, h: d ? d.clientHeight : 0, sh: d ? d.scrollHeight : 0,
        open: d ? d.classList.contains("c-open") : false,
        hasBtn: !!b, btn: b ? (b.hidden ? "" : b.textContent) : "" };
    }
    var out = { before: { m1: snap(m1, ".c-desc"), m2: snap(m2, ".c-desc"), m3: snap(m3, ".c-rt-desc") } };
    var b1 = cardOf(m1).querySelector(".c-more");
    if (b1) { b1.click(); await wait(220); }
    out.afterOpen = { m1: snap(m1, ".c-desc"), m3: snap(m3, ".c-rt-desc"), opened: window.__opened.length };
    var b1b = cardOf(m1).querySelector(".c-more");
    if (b1b) { b1b.click(); await wait(220); }
    out.afterClose = { m1: snap(m1, ".c-desc"), opened: window.__opened.length };
    var b1c = cardOf(m1).querySelector(".c-more");
    if (b1c) { b1c.click(); await wait(160); }
    await window.__wcd.select(G1);
    for (var ci = 0; ci < 40; ci++) {
      if (document.querySelector('.msg[data-mid="' + m1.mid + '"] .c-desc.c-open')) break;
      await wait(100);
    }
    await wait(300);
    out.afterReload = { m1: snap(m1, ".c-desc"), opened: window.__opened.length, mode: window.__wcd.state().mode };
    return out;
  });

  // 纯文本消息里的链接卡片：卡面只能呈现链接解析出的内容（标题/摘要/域名），
  // 不能把原消息正文当标题——用户报「带评论语的 B 站链接，卡片把整段原文又显示了一遍」。
  def("linkFallbackCard", async function () {
    var text = "@好友 刚好看到相关一期节目\n【某个视频标题】http://t.cn/AXQjhys4";
    var hit = msg(G1, 1, text, {
      raw_text: text, own_text: text,
      links: [{ u: "http://t.cn/AXQjhys4", l: "https://b23.tv/sUQztK1", p: "bilibili" }],
    });
    var miss = msg(G1, 2, "看看这个 http://t.cn/AXQfail", {
      raw_text: "看看这个 http://t.cn/AXQfail", own_text: "看看这个 http://t.cn/AXQfail",
      links: [{ u: "http://t.cn/AXQfail", l: "https://b23.tv/fail", p: "bilibili" }],
    });
    FIX.items = [hit, miss];
    FIX.linkpreview = function (u) {
      if (u.indexOf("fail") >= 0) return { ok: false };
      return { ok: true, kind: "web", title: "解析出的视频标题", desc: "解析出的视频简介" };
    };
    await booted();
    await wait(300);
    function node(m) { return document.querySelector('.msg[data-mid="' + m.mid + '"]'); }
    function card(m) { var n = node(m); return n ? n.querySelector(".m-card") : null; }
    function tx(n, sel) { var e = n && n.querySelector(sel); return e ? (e.textContent || "") : ""; }
    var c1 = card(hit), c2 = card(miss);
    return {
      hit: c1 ? {
        badge: tx(c1, ".c-badge"), title: tx(c1, ".c-title"), desc: tx(c1, ".c-desc"),
        host: tx(c1, ".c-url"), text: c1.textContent || "", href: c1.getAttribute("href") || "",
        msgText: tx(node(hit), ".m-text"),
      } : null,
      miss: c2 ? { title: tx(c2, ".c-title"), desc: tx(c2, ".c-desc"), text: c2.textContent || "", host: tx(c2, ".c-url") } : null,
      calls: FIX.linkpreviewCalls || 0,
    };
  });

  // 抖音链接卡片：徽标「抖音」+ 作者 + 发布时间 + 点赞/评论/转发/收藏 + 正文（来自 /api/linkpreview），
  // 正文里的 t.cn 也换成「抖音」品牌标签
  def("douyinCard", async function () {
    // Use the browser’s calendar year, not the runner’s clock or a fixed year.
    var browserYear = new Date().getFullYear();
    var priorYear = Q.get("priorYear") === "1";
    var created = Date.UTC(browserYear - (priorYear ? 1 : 0), 9, 9, 12, 10, 59) / 1000;
    var text = "复制打开抖音，看看【示例作者的作品】 http://t.cn/AXlnGNps";
    var hit = msg(G1, 1, text, {
      raw_text: text,
      links: [{ u: "http://t.cn/AXlnGNps", l: "https://v.douyin.com/Dbkq0FEvNWE/", p: "douyin" }],
    });
    FIX.items = [hit];
    FIX.linkpreview = {
      ok: true, kind: "douyin", title: "", desc: "标题文案 #话题", text: "标题文案 #话题",
      author: "Flex27", author_uid: "4219198", created: created,
      stats: { like: 202786, comment: 6472, share: 116405, collect: 35579 },
      duration: 323334, site: "抖音", image: "", url: "https://www.iesdouyin.com/share/video/7694639401728576802/",
    };
    await booted();
    await wait(400);
    var node = document.querySelector('.msg[data-mid="' + hit.mid + '"]');
    var c = node ? node.querySelector(".m-card") : null;
    var tx = function (sel) { var e = c && c.querySelector(sel); return e ? (e.textContent || "") : ""; };
    var chip = node ? node.querySelector(".lnk-chip") : null;
    return {
      chip: chip ? chip.textContent : "",
      chipCls: chip ? chip.className : "",
      chipHref: chip ? (chip.getAttribute("href") || "") : "",
      card: !!c,
      badge: tx(".c-badge"),
      badgeCls: (c && c.querySelector(".c-badge")) ? c.querySelector(".c-badge").className : "",
      byline: tx(".c-byline"), time: tx(".c-time"), title: tx(".c-title"),
      browserYear: browserYear, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      desc: tx(".c-desc"), stats: tx(".c-stats"), url: tx(".c-url"),
      msg: (node && node.querySelector(".m-text")) ? node.querySelector(".m-text").textContent : "",
      linkpreviewCalls: FIX.linkpreviewCalls || 0,
    };
  });

  // 微博卡片正文内联链接：官方网页版里博文 HTML 的 <a>（视频页 / 话题搜索）是蓝色可点链接；
  // 后端 desc 是 clean() 后的纯文本，另给 links:[{text,url}]。这里守：链接渲染成 <a>（href/target/rel/链接色），
  // 卡片本身不是 <a>（不能嵌套链接），其余正文仍是普通文本，视频仍能挂上。
  def("cardInlineLink", async function () {
    var cover = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='9'%3E%3C/svg%3E";
    var desc = "#助推器捕获成功# Michael Baylor 发布视频：助推器捕获成功。\n\n编译自 X 推文（含视频）：Michael Baylor（@michaelbaylor） Steed的围脖的微博视频";
    var hit = msg(G1, 1, "http://weibo.com/1649586835/Rx40glTUa", {
      kind: "card",
      cards: [{ url: "https://weibo.com/1649586835/Rx40glTUa", author: "Steed的围脖",
                desc: desc, kind: "weibo", has_video: true, truncated: false }],
    });
    var repost = function (sec, id) {
      return msg(G1,sec,"转发微博",{kind:"card",cards:[{kind:"weibo",desc:"转发微博",
        url:"https://weibo.com/111/repost"+sec,rt:{author:"原作者",text:"内容 http://t.cn/Test"+sec,url:"https://weibo.com/222/"+id}}]});
    };
    var duplicate = repost(4,"movie");
    duplicate.cards[0].video = {play:"/mock.mp4",cover:cover};
    var marked = repost(5,"marked");
    Object.assign(marked.cards[0],{truncated:true,desc:"转发评论"});
    Object.assign(marked.cards[0].rt,{text:"原博正文无短链",has_video:true});
    var offline = repost(6,"offline");
    Object.assign(offline.cards[0].rt,{text:"原博正文",video:{play:"/offline.mp4",cover:cover}});
    FIX.items = [hit,repost(2,"movie"),repost(3,"article"),duplicate,marked,offline];
    FIX.rtvideo = function(u) {
      return u.endsWith("/movie") ? {ok:true,video:true,play:"/mock.mp4",cover:{url:cover},duration:35} : {ok:true,video:false};
    };
    FIX.linkpreview = {
      ok: true, kind: "weibo", v: 2, author: "Steed的围脖", text: desc,
      links: [
        { text: "#助推器捕获成功#", url: "https://s.weibo.com/weibo?q=%23%E5%8A%A9%E6%8E%A8%E5%99%A8%E6%8D%95%E8%8E%B7%E6%88%90%E5%8A%9F%23" },
        { text: "Steed的围脖的微博视频", url: "https://video.weibo.com/show?fid=1034:5378802067636229" },
      ],
      video: { play: "/api/video?oid=1034:5378802067636229", cover: cover, duration: 35,
               title: "", oid: "1034:5378802067636229" },
    };
    FIX.bootstrap = groupsFix();
    await booted();
    await wait(900);
    var node = document.querySelector('.msg[data-mid="' + hit.mid + '"]');
    var card = node ? node.querySelector(".m-card") : null;
    var descEl = card ? card.querySelector(".c-desc") : null;
    var links = card ? Array.prototype.slice.call(card.querySelectorAll(".c-desc a.c-inline-link")) : [];
    var first = links[0] || null;
    var last = links[links.length - 1] || null;
    var preview = document.querySelector('.c-rt .m-video-card[data-rt-url]');
    var positioned = [duplicate,marked,offline].every(function(row){
      var root = document.querySelector('.msg[data-mid="' + row.mid + '"]');
      return root.querySelectorAll(".m-video-card").length===1 &&
        !!root.querySelector(".c-rt > .c-rt-desc + .c-video .m-video-card");
    });
    var autoCover = !!(preview && preview.dataset.rtUrl.endsWith("/movie") &&
      preview.querySelector(".v-cover img") && preview.querySelector(".v-dur") &&
      document.querySelectorAll(".c-rt .m-video-card[data-rt-url]").length === 1 && !document.querySelector(".c-rt video"));
    if (preview) preview.click();
    await wait(80);
    return {
      positioned: positioned, autoCover: autoCover, inlinePlayer: !!document.querySelector(".c-rt video.c-rt-player"),
      card: !!card,
      cardTag: card ? card.tagName : "",
      nestedA: card ? card.querySelectorAll("a a").length : -1,
      n: links.length,
      texts: links.map(function (a) { return a.textContent; }),
      hrefs: links.map(function (a) { return a.getAttribute("href"); }),
      targets: links.map(function (a) { return a.getAttribute("target"); }),
      rels: links.map(function (a) { return a.getAttribute("rel"); }),
      linkColor: first ? getComputedStyle(first).color : "",
      descColor: descEl ? getComputedStyle(descEl).color : "",
      linkDecoration: first ? getComputedStyle(first).textDecorationLine : "",
      hasVideo: !!(card && card.querySelector(".c-video")),
      descText: descEl ? descEl.textContent : "",
      mention: !!(descEl && descEl.querySelector(".mention")),
    };
  });

  // GitHub 链接：正文里 t.cn 换「GitHub」黑色标签，卡片徽标也是 GitHub（gh 样式）
  def("githubCard", async function () {
    var text = "看这个仓库 http://t.cn/A6ghTest";
    var hit = msg(G1, 1, text, {
      raw_text: text,
      links: [{ u: "http://t.cn/A6ghTest", l: "https://github.com/jerrywang95/WeiboChatDesk", p: "github" }],
    });
    var book = msg(G1,2,"推荐 http://t.cn/BookTest",{links:[{u:"http://t.cn/BookTest", l:"https://book.douban.com/subject/34874597/"}]});
    var savedBook = msg(G1,3,"图书分享",{kind:"card",cards:[{kind:"web",url:book.links[0].l,
      title:"摄影师手册",desc:"玛格南成员大卫·赫恩谈艺录 / [英]大卫·赫恩 / 新星出版社"}]});
    var movie = msg(G1,4,"电影分享",{kind:"card",cards:[{kind:"web",url:"https://movie.douban.com/subject/123/",
      title:"电影名 (2025)",desc:"导演 甲 主演 乙"}]});
    FIX.items = [hit,book,savedBook,movie];
    FIX.linkpreview = { ok: true, kind: "web", title: "jerrywang95/WeiboChatDesk", desc: "Weibo group chat desk", image: "" };
    await booted();
    await wait(400);
    var node = document.querySelector('.msg[data-mid="' + hit.mid + '"]');
    var c = node ? node.querySelector(".m-card") : null;
    var tx = function (sel) { var e = c && c.querySelector(sel); return e ? (e.textContent || "") : ""; };
    var chip = node ? node.querySelector(".lnk-chip") : null;
    var badge = c ? c.querySelector(".c-badge") : null;
    var bn = document.querySelector('.msg[data-mid="' + book.mid + '"]');
    var db = bn.querySelector(".c-badge.douban");
    var saved = document.querySelector('.msg[data-mid="' + savedBook.mid + '"]');
    var title = saved.querySelector(".c-top .c-badge.douban + .c-link-title");
    var film = document.querySelector('.msg[data-mid="' + movie.mid + '"]');
    var summary = saved.querySelector(".c-desc");
    return {
      bookLayout: !!(title && summary && title.textContent==="摄影师手册" &&
        summary.textContent.startsWith("玛格南") && title.getBoundingClientRect().bottom <= summary.getBoundingClientRect().top &&
        Number(getComputedStyle(title).fontWeight)>Number(getComputedStyle(summary).fontWeight)),
      fetchedBookTitle: !!bn.querySelector(".c-top .c-badge.douban + .c-link-title"),
      movieTitle: film.querySelector(".c-top .c-badge.douban + .c-link-title")?.textContent,
      movieDesc: film.querySelector(".c-desc")?.textContent,
      githubTitle: c.querySelector(".c-top .c-badge.gh + .c-link-title")?.textContent,
      bookBadge: db && db.textContent, bookChip: bn.querySelector(".lnk-chip.douban")?.textContent,
      bookColor: db && getComputedStyle(db).color,
      chip: chip ? chip.textContent : "", chipCls: chip ? chip.className : "",
      chipHref: chip ? (chip.getAttribute("href") || "") : "",
      card: !!c, badge: badge ? badge.textContent : "", badgeCls: badge ? badge.className : "",
      badgeBg: badge ? getComputedStyle(badge).backgroundColor : "",
      badgeColor: badge ? getComputedStyle(badge).color : "",
      title: tx(".c-title"), desc: tx(".c-desc"), url: tx(".c-url"),
    };
  });

  // 正文 + 链接卡片同在一个气泡里（与引用回复的气泡内卡片样式一致）；
  // 一条消息多个链接 → 多张卡片按正文出现顺序依次叠放
  def("linkBubble", async function () {
    var text = "【某个视频】http://t.cn/AXQbili1";
    var one = msg(G1, 1, text, {
      raw_text: text,
      links: [{ u: "http://t.cn/AXQbili1", l: "https://b23.tv/one", p: "bilibili" }],
    });
    var twoText = "看这两条：http://t.cn/AXQt1 这条好\nhttp://t.cn/AXQt2";
    var two = msg(G1, 400, twoText, {
      raw_text: twoText,
      links: [
        { u: "http://t.cn/AXQt2", l: "https://weibo.com/1401527553/aaa", p: "weibo" },
        { u: "http://t.cn/AXQt1", l: "https://weibo.com/1401527553/bbb", p: "weibo" },
      ],
    });
    var pure = msg(G1, 800, "http://t.cn/AXQpure1", {
      raw_text: "http://t.cn/AXQpure1",
      links: [{ u: "http://t.cn/AXQpure1", l: "https://b23.tv/pure", p: "bilibili" }],
    });
    FIX.items = [one, two, pure];
    FIX.linkpreview = function (u) {
      if (u.indexOf("b23.tv/one") >= 0) return { ok: true, kind: "web", title: "视频标题", desc: "视频简介", site: "哔哩哔哩" };
      if (u.indexOf("b23.tv/pure") >= 0) return { ok: true, kind: "web", title: "纯链接标题", desc: "纯链接简介", site: "哔哩哔哩" };
      if (u.indexOf("/aaa") >= 0) return { ok: true, kind: "weibo", title: "", text: "第一条链接的博文", author: "甲", created: "Tue Dec 22 10:00:00 +0800 2026" };
      return { ok: true, kind: "weibo", title: "", text: "第二条链接的博文", author: "乙", created: "Tue Dec 22 09:00:00 +0800 2026" };
    };
    await booted();
    await wait(500);
    function node(m) { return document.querySelector('.msg[data-mid="' + m.mid + '"]'); }
    function info(m) {
      var n = node(m);
      var bub = n.querySelector(".m-bubble");
      var cards = n.querySelectorAll(".m-card");
      return {
        hasBubble: !!bub,
        bubbleHasCardCls: !!(bub && bub.classList.contains("has-card")),
        textInBubble: !!(bub && bub.querySelector(":scope > .m-text")),
        cardsInBubble: bub ? bub.querySelectorAll(":scope > .m-card").length : 0,
        cardsTotal: cards.length,
        titles: Array.prototype.map.call(cards, function (c) { return (c.querySelector(".c-title") || {}).textContent || ""; }),
        descs: Array.prototype.map.call(cards, function (c) { return (c.querySelector(".c-desc") || {}).textContent || ""; }),
        textTop: n.querySelector(".m-text") ? Math.round(n.querySelector(".m-text").getBoundingClientRect().top) : 0,
        cardTop: cards[0] ? Math.round(cards[0].getBoundingClientRect().top) : 0,
        card2Top: cards[1] ? Math.round(cards[1].getBoundingClientRect().top) : 0,
        cardBottom: cards.length ? Math.round(cards[cards.length - 1].getBoundingClientRect().bottom) : 0,
        bubbleTop: bub ? Math.round(bub.getBoundingClientRect().top) : 0,
        bubbleBottom: bub ? Math.round(bub.getBoundingClientRect().bottom) : 0,
        cardBg: cards[0] ? getComputedStyle(cards[0]).backgroundColor : "",
        cardBorderTop: cards[0] ? getComputedStyle(cards[0]).borderTopWidth : "",
        card2BorderTop: cards[1] ? getComputedStyle(cards[1]).borderTopWidth : "",
        bubbleBg: bub ? getComputedStyle(bub).backgroundColor : "",
        msgText: (n.querySelector(".m-text") || {}).textContent || "",
      };
    }
    return { one: info(one), two: info(two), pure: info(pure) };
  });

  // 多链接展示（msgLinkList）：正文里有几个链接就显示几张卡片（不去重），顺序按正文里出现的先后。
  // 另测正文品牌标签（linkKey + LINK_PLAT）各自跳自己的链接，不能因为同一路径不同 v= 而串台。
  def("linkOrder", async function () {
    function t(u, l, p) { return { u: u, l: l, p: p }; }
    var text = "①http://t.cn/AXQd1 ②http://t.cn/AXQd2 ③http://t.cn/AXQd3 ④http://t.cn/AXQd4 ⑤http://t.cn/AXQd5 " +
               "⑥http://t.cn/AXQd6 ⑦http://t.cn/AXQd7 ⑧http://t.cn/AXQd8 ⑨http://t.cn/AXQd9";
    var urls = {
      d1: "https://www.youtube.com/watch?v=AbCdEfGhIjK&feature=share",
      d2: "https://www.youtube.com/watch?v=abcdefghijk",
      d3: "https://www.youtube.com/watch?v=AbCdEfGhIjK&si=SHARE_TOKEN_9",
      d4: "https://mp.weixin.qq.com/s?__biz=MzA1&mid=1001&idx=1&sn=aaa111&chksm=xx1&scene=21#wechat_redirect",
      d5: "https://mp.weixin.qq.com/s?__biz=MzA1&mid=1002&idx=1&sn=bbb222",
      d6: "https://mp.weixin.qq.com/s?mid=1001&__biz=MzA1&sn=aaa111&idx=1&click_id=26&poc_token=TOK",
      d7: "https://www.bilibili.com/video/BV1xfUfzmENR/?share_source=copy_web&vd_source=aaa&mid=123",
      d8: "https://www.bilibili.com/video/BV1xfUfzmENR?spm_id_from=333.337&vd_source=bbb&mid=456",
      d9: "https://www.bilibili.com/video/BV1XFUFZMENR",
    };
    var all = msg(G1, 1, text, {
      raw_text: text,
      links: [
        t("http://t.cn/AXQd9", urls.d9, "bilibili"),
        t("http://t.cn/AXQd6", urls.d6, "wechat"),
        t("http://t.cn/AXQd3", urls.d3, "youtube"),
        t("http://t.cn/AXQd8", urls.d8, "bilibili"),
        t("http://t.cn/AXQd1", urls.d1, "youtube"),
        t("http://t.cn/AXQd5", urls.d5, "wechat"),
        t("http://t.cn/AXQd2", urls.d2, "youtube"),
        t("http://t.cn/AXQd7", urls.d7, "bilibili"),
        t("http://t.cn/AXQd4", urls.d4, "wechat"),
      ],
    });
    // 正文里直接贴两条仅大小写不同的 YouTube 链接：品牌标签要各自跳自己的视频（不能都跳到后记住的那条）
    var chipText = "A https://www.youtube.com/watch?v=AbCdEfGhIjK B https://www.youtube.com/watch?v=abcdefghijk";
    var chips = msg(G1, 400, chipText, {
      raw_text: chipText,
      links: [
        t("https://www.youtube.com/watch?v=AbCdEfGhIjK", "https://www.youtube.com/watch?v=AbCdEfGhIjK", "youtube"),
        t("https://www.youtube.com/watch?v=abcdefghijk", "https://www.youtube.com/watch?v=abcdefghijk", "youtube"),
      ],
    });
    FIX.items = [all, chips];
    FIX.linkpreview = function (u) {
      var title = "OTHER";
      if (/[?&]v=AbCdEfGhIjK/.test(u)) title = "YT-A";
      else if (/[?&]v=abcdefghijk/.test(u)) title = "YT-B";
      else if (/[?&]mid=1001/.test(u)) title = "WX-A";
      else if (/[?&]mid=1002/.test(u)) title = "WX-B";
      else if (u.indexOf("BV1xfUfzmENR") >= 0) title = "BILI-A";
      else if (u.indexOf("BV1XFUFZMENR") >= 0) title = "BILI-CASE";
      return { ok: true, kind: "web", title: title, desc: "", site: "测试" };
    };
    await booted();
    await wait(500);
    var n = document.querySelector('.msg[data-mid="' + all.mid + '"]');
    var cards = n ? Array.prototype.slice.call(n.querySelectorAll(".m-card")) : [];
    var cn = document.querySelector('.msg[data-mid="' + chips.mid + '"]');
    var chipEls = cn ? Array.prototype.slice.call(cn.querySelectorAll(".m-text .lnk-chip")) : [];
    return {
      cardCount: cards.length,
      titles: cards.map(function (c) { return (c.querySelector(".c-title") || {}).textContent || ""; }),
      hrefs: cards.map(function (c) { return c.getAttribute("href") || ""; }),
      chipCount: chipEls.length,
      chipHrefs: chipEls.map(function (a) { return a.getAttribute("href") || ""; }),
      chipTexts: chipEls.map(function (a) { return a.textContent || ""; }),
    };
  });

  // 非微博来源的卡片正文（公众号「来源：抖音@xxx」）不能把 @账号做成跳微博主页的链接；
  // 微博卡片里的 @用户名 仍然可点（打开微博主页）
  def("wechatDescMention", async function () {
    var wxu = "https://mp.weixin.qq.com/s/demo";
    var wx = msg(G1, 1, "http://t.cn/AXQwx1", {
      kind: "card", media_type: 11, raw_text: "http://t.cn/AXQwx1",
      cards: [{ url: wxu, title: "", desc: "", pic: "", kind: "web", platform: "wechat" }],
    });
    var wbu = "https://weibo.com/1649586835/Rx40glTUa";
    var wb = msg(G1, 400, "http://weibo.com/1649586835/Rx40glTUa", {
      kind: "card", media_type: 14,
      cards: [{ url: wbu, author: "Steed的围脖", desc: "编译自 X 推文：Michael Baylor（@michaelbaylor）", kind: "weibo", author_uid: "1649586835", author_url: "https://weibo.com/u/1649586835" }],
    });
    FIX.items = [wx, wb];
    FIX.linkpreview = function (u) {
      if (u.indexOf("weixin") >= 0) {
        return {
          ok: true, kind: "wechat", title: "最好别拿厕纸擦嘴巴", desc: "也别给对象擦",
          text: "咦，那位常偷公司厕纸回家的同事怎么不说话\n来源：抖音@脆皮阿秀✨ 记录美好生活\n看完标题…",
          site: "微信公众号", account: "深圳卫健委", image: "", created: "", url: wxu,
        };
      }
      return {
        ok: true, kind: "weibo", v: 2, author: "Steed的围脖", author_uid: "1649586835",
        author_url: "https://weibo.com/u/1649586835",
        text: "编译自 X 推文：Michael Baylor（@michaelbaylor）", links: [], video: null, created: "",
      };
    };
    await booted();
    await wait(400);
    function pick(m) {
      var n = document.querySelector('.msg[data-mid="' + m.mid + '"]');
      var c = n ? n.querySelector(".m-card") : null;
      var d = c ? c.querySelector(".c-desc") : null;
      var by = c ? c.querySelector(".c-byline") : null;
      return {
        card: !!c,
        descText: d ? d.textContent : "",
        mentionCount: d ? d.querySelectorAll(".mention").length : -1,
        userAttrCount: c ? c.querySelectorAll("[data-user], [data-profile-url]").length : -1,
        byline: by ? by.textContent : "",
        bylineIsLink: !!(by && (by.classList.contains("c-user-link") || by.dataset.profileUrl)),
      };
    }
    return { wechat: pick(wx), weibo: pick(wb) };
  });

  // B 站视频卡片：结构化数据（UP 主 / 发布时间 / 播放·弹幕·点赞·投币·收藏·转发 / 封面 + 时长）
  def("bilibiliCard", async function () {
    var cover = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='9'%3E%3C/svg%3E";
    var text = "【接入Skydive后，真正的豆包手机出现了-哔哩哔哩】 http://t.cn/AXQbili1";
    var hit = msg(G1, 1, text, {
      raw_text: text,
      links: [{ u: "http://t.cn/AXQbili1", l: "https://b23.tv/6huF8AJ", p: "bilibili" }],
    });
    FIX.items = [hit];
    FIX.linkpreview = {
      ok: true, kind: "bilibili", platform: "bilibili", bvid: "BV1xfUfzmENR",
      title: "接入Skydive后，真正的豆包手机出现了", desc: "", text: "",
      author: "小鹤的播客仓库", author_uid: "1495235077", created: 1797840323,
      duration: 59, stats: { view: 65526, danmaku: 33, like: 2633, coin: 205, favorite: 1903, share: 1986, reply: 373 },
      site: "哔哩哔哩", image: cover,
      url: "https://www.bilibili.com/video/BV1xfUfzmENR",
    };
    await booted();
    await wait(500);
    var n = document.querySelector('.msg[data-mid="' + hit.mid + '"]');
    var c = n ? n.querySelector(".m-card") : null;
    var tx = function (sel) { var e = c && c.querySelector(sel); return e ? (e.textContent || "") : ""; };
    return {
      card: !!c,
      bilicard: !!(c && c.classList.contains("bilicard")),
      badge: tx(".c-badge"),
      badgeCls: c && c.querySelector(".c-badge") ? c.querySelector(".c-badge").className : "",
      byline: tx(".c-byline"),
      bylineLink: !!(c && c.querySelector(".c-byline.c-user-link")),
      time: tx(".c-time"),
      browserYear: new Date().getFullYear(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      title: tx(".c-title"),
      desc: tx(".c-desc"),
      stats: c ? Array.prototype.map.call(c.querySelectorAll(".bili-stats .bs-item"), function (x) { return x.textContent.trim(); }) : [],
      statsIcons: c ? c.querySelectorAll(".bili-stats .bs-item svg").length : 0,
      statsTitles: c ? Array.prototype.map.call(c.querySelectorAll(".bili-stats .bs-item"), function (x) { return x.getAttribute("title") || ""; }) : [],
      cover: !!(c && c.querySelector(".c-bili-cover img.c-pic")),
      dur: tx(".c-bili-dur"),
      urlText: tx(".c-url"),
      href: c ? (c.getAttribute("href") || "") : "",
      inBubble: !!(n && n.querySelector(".m-bubble > .m-card")),
      bubbleText: !!(n && n.querySelector(".m-bubble > .m-text")),
      geom: (function () {
        var bub = n ? n.querySelector(".m-bubble") : null;
        var top = c ? c.querySelector(".c-top") : null;
        var by = c ? c.querySelector(".c-byline") : null;
        var main = c ? c.querySelector(".c-main") : null;
        var st = c ? c.querySelector(".bili-stats") : null;
        return {
          bubCls: bub ? bub.className : "",
          bubW: bub ? getComputedStyle(bub).width : "",
          bubbleW: bub ? Math.round(bub.getBoundingClientRect().width) : 0,
          cardW: c ? Math.round(c.getBoundingClientRect().width) : 0,
          mainW: main ? Math.round(main.getBoundingClientRect().width) : 0,
          topW: top ? Math.round(top.getBoundingClientRect().width) : 0,
          byW: by ? Math.round(by.getBoundingClientRect().width) : 0,
          bySW: by ? by.scrollWidth : 0,
          statsH: st ? Math.round(st.getBoundingClientRect().height) : 0,
        };
      })(),
    };
  });

  // 悬停头像人物档案卡：默认关闭；开关在 设置 → AI 与人物 → 人物档案；打开后悬停才显示
  def("pfHoverToggle", async function () {
    FIX.items = [msg(G1, 1, "你好")];
    await booted();
    await wait(200);
    var av = document.querySelector(".run-av .m-avatar") || document.querySelector(".run-av [data-uid]");
    var card = document.getElementById("pf-card");
    var out = { hasAvatar: !!av, cardDefaultHidden: card.classList.contains("hidden") };
    function hover() {
      av.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, clientX: 100, clientY: 100 }));
      av.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 110, clientY: 110 }));
    }
    function openAiTab() {
      document.getElementById("btn-open-settings").click();
    }
    if (!av) return out;
    hover();
    await wait(260);
    out.hoverDefaultShows = !card.classList.contains("hidden");
    openAiTab();
    await wait(150);
    var tab = document.querySelector('#st-nav [data-st-tab="ai"]');
    if (tab) tab.click();
    await wait(100);
    var chk = document.getElementById("st-pf-hover");
    out.hasSwitch = !!chk;
    out.switchCheckedDefault = !!(chk && chk.checked);
    if (chk) chk.click();
    await wait(150);
    out.stored = localStorage.getItem("wcd.pfhover");
    var close = document.getElementById("st-close");
    if (close) close.click();
    await wait(120);
    hover();
    await wait(260);
    out.hoverAfterOn = !card.classList.contains("hidden");
    openAiTab();
    await wait(150);
    var tab2 = document.querySelector('#st-nav [data-st-tab="ai"]');
    if (tab2) tab2.click();
    await wait(100);
    var chk2 = document.getElementById("st-pf-hover");
    if (chk2) chk2.click();
    await wait(150);
    out.afterOffHidden = card.classList.contains("hidden");
    out.storedOff = localStorage.getItem("wcd.pfhover");
    if (close) close.click();
    return out;
  });

  def("rawView", async function () {
    var sys = msg(G1, 1, "官方模板：群友 加入了群", { kind: "system", sender_id: 5394206608, sender_name: "粉丝群",
      raw_text: "{{nick.DATA}} 加入了群", system_text: "官方模板：群友 加入了群",
      raw_json: JSON.stringify({ info: { content: "{{nick.DATA}} 加入了群" }, mid: "m-sys" }) });
    var card = msg(G1, 2, "http://t.cn/A6raw", {
      kind: "card", media_type: 13, raw_text: "分享微博：http://t.cn/A6raw 标题",
      raw_json: JSON.stringify({ info: { content: "分享微博：http://t.cn/A6raw 标题" }, extra: 42 }),
      cards: [{ url: "https://weibo.com/123/Rno8vauWh", title: "作者", desc: "卡片正文描述", kind: "weibo", author: "作者" }],
    });
    FIX.items = [sys, card];
    await booted();
    await wait(120);
    var cardNode = document.querySelector('.msg[data-mid="' + card.mid + '"]');
    var sysNode = document.querySelector('.msg-system[data-mid="' + sys.mid + '"]');
    var out = { cardBtn: !!cardNode.querySelector(".m-raw-btn"), sysBtn: !!sysNode.querySelector(".sys-raw-btn") };
    cardNode.querySelector(".m-raw-btn").click();
    await wait(160);
    var dlg = document.getElementById("raw-dialog");
    out.cardOpen = dlg.open;
    out.cardTitle = document.getElementById("raw-title").textContent;
    out.cardSub = document.getElementById("raw-sub").textContent;
    out.cardText = document.getElementById("raw-body").textContent;
    document.getElementById("raw-tab-json").click();
    await wait(160);
    out.cardJson = document.getElementById("raw-body").textContent;
    out.jsonNote = document.getElementById("raw-note").textContent;
    document.getElementById("raw-done").click();
    await wait(80);
    out.cardClosed = !dlg.open;
    sysNode.querySelector(".sys-raw-btn").click();
    await wait(160);
    out.sysText = document.getElementById("raw-body").textContent;
    out.sysOpen = dlg.open;
    document.getElementById("raw-close").click();
    await wait(60);
    return out;
  });

  def("blacklistTiers", async function () {
    var B = [];
    for (var i = 1; i <= 3; i++) B.push(msg(G1, i, "黑名单消息" + i, { sender_id: 77, sender_name: "黑名单人" }));
    var N = msg(G1, 4, "普通人消息", { sender_id: 11, sender_name: "甲" });
    var cards = ["card","minicard"].map(function(kind,i){
      return msg(G1,5+i,"https://weibo.com/123456/abc",{sender_id:77,kind:kind,
        cards:[{kind:"weibo",desc:"测试卡片",url:"https://weibo.com/123456/abc"}]});
    });
    function visibleCards(){return cards.filter(function(m){
      return document.querySelector('.msg[data-mid="'+m.mid+'"] .m-card');
    }).length;}
    FIX.items = B.concat([N],cards);
    await booted();
    await wait(150);
    function bn() { return document.querySelector('.msg[data-mid="' + B[0].mid + '"]'); }
    function out(snap) { return snap; }
    var outd = {};
    outd.defaultMode = bn() ? bn().dataset.blk : "";
    outd.defaultCls = bn() ? bn().className : "";
    outd.defaultCover = !!(bn() && bn().querySelector(".prc-cover"));
    outd.defaultHint = (bn() && bn().querySelector(".prc-hint") || {}).textContent || "";
    outd.otherHasBlk = document.querySelector('.msg[data-mid="' + N.mid + '"]').classList.contains("prc-compact");
    document.getElementById("btn-present").click();
    await wait(80);
    function pickBlk(v) {
      document.querySelector('#pr-blk-body .pr-track[data-blk-mode] [data-pr-val="' + v + '"]').click();
    }
    pickBlk("raw"); await wait(140);
    outd.raw = { pcat: bn().dataset.pcat, rawOnly: bn().classList.contains("prc-raw-only"), text: (bn().querySelector(".m-text") || {}).textContent || "" };
    pickBlk("capsule"); await wait(140);
    outd.capsule = { cls: bn().className, pill: (bn().querySelector(".prc-pillbtn") || {}).textContent || "" };
    pickBlk("fold"); await wait(140);
    outd.fold = {
      summaries: Array.prototype.map.call(document.querySelectorAll(".compact-summary"), function (n) { return n.textContent || ""; }),
      hidden: bn().classList.contains("prc-collapsed"),
    };
    pickBlk("hide"); await wait(160);
    outd.hiddenCards = visibleCards();
    outd.hide = { exists: !!bn(), anyMsg: document.querySelectorAll('.msg[data-mid="' + B[0].mid + '"]').length };
    // 切回精简后，点一下可展开原文
    pickBlk("compact"); await wait(150);
    outd.restoredCards = visibleCards();
    var cov = bn() && bn().querySelector(".prc-cover");
    if (cov) cov.click();
    await wait(120);
    outd.compactOpen = !!(bn() && bn().classList.contains("prc-open"));
    return outd;
  });

  // 按需上翻请求失败：不能把「没有更早」记死，保留 hasMore，下次点击还能重试成功
  def("remotePagingFail", async function () {
    buildPagingFix(true);
    FIX.pageFailCount = 2;   // 第一次点击：两群各失败一次
    await booted();
    await wait(3600);
    document.getElementById("btn-load-top").click();
    await wait(1200);
    var s1 = { n: st().items.length, hasMore: st().hasMore, remoteAtEnd: !!st().remoteAtEnd,
               fail: FIX.histPageFail || 0, calls: (FIX.histPageCalls || []).slice() };
    document.getElementById("btn-load-top").click();
    await wait(1600);
    var s2 = { n: st().items.length, hasMore: st().hasMore, remoteAtEnd: !!st().remoteAtEnd,
               calls: (FIX.histPageCalls || []).slice() };
    return { s1: s1, s2: s2 };
  });

  // 合并视图「新开箱」：首屏每群限额（per=1），本地翻到底后按需向服务器上翻一页（/api/history/page）
  function buildPagingFix(cap) {
    var items = [], remote = { 111: [], 222: [] };
    for (var i = 1; i <= 80; i++) {
      items.push(msg(G1, 1000 + i * 2, "A" + i, { id: 5000 + i * 2, sender_id: 11, sender_name: "甲" }));
      items.push(msg(G2, 1000 + i * 2 + 1, "B" + i, { id: 5000 + i * 2 + 1, sender_id: 22, sender_name: "乙" }));
    }
    for (var k = 1; k <= 30; k++) {
      remote[111].push(msg(G1, 500 + k * 2, "oldA" + k, { id: 3000 + k * 2, sender_id: 11, sender_name: "甲" }));
      remote[222].push(msg(G2, 500 + k * 2 + 1, "oldB" + k, { id: 3000 + k * 2 + 1, sender_id: 22, sender_name: "乙" }));
    }
    FIX.items = items; FIX.remote = remote; FIX.limited = true; FIX.recordMsgs = true;
    FIX.bootstrap.history_page = !!cap;
  }
  def("historyAnchor", async function () {
    buildPagingFix(false);
    FIX.trackImport = true; FIX.requested = [];
    await booted();
    await wait(4000);
    scNode().scrollTop = scNode().scrollHeight / 2;
    await wait(1500);
    const a = firstVisible().n, top = anchorOff(a);
    const readN = (FIX.readCalls || []).length;
    const rows = Array.from({length:35}, (_,i) => msg(G1, 1003.1 + i/100, "gap" + i, {history_only:true}));
    FIX.items = FIX.items.concat(rows);
    window.__wcd.event({type:"history_task", task:{gid:G1, inserted:rows.map(m=>({mid:m.mid,ts:m.ts}))}});
    await wait(1900);
    const now = listNode().querySelector('.msg[data-mid="' + a.dataset.mid + '"]');
    return {shift:anchorOff(now)-top, read:(FIX.readCalls || []).length-readN,
      count:st().items.filter(m=>m.history_only).length, fetched:FIX.requested.length};
  });
  def("historyWindow", async function () {
    FIX.items = [msg(G1, 10, "A"), msg(G2, 15, "B"), msg(G1, 30, "C")];
    FIX.limited = true; FIX.trackImport = true; FIX.requested = [];
    await booted();
    await wait(8300); // 首屏保护期结束后，切群才会保留缓存
    function add(gid, rows) {
      rows.forEach(m => { m.history_only = true; });
      FIX.items = FIX.items.concat(rows);
      const task = {gid, inserted: rows.map(m => ({mid:m.mid,ts:m.ts}))};
      window.__wcd.event({type:"history_task",task});
      window.__wcd.event({type:"history_task",task});
    }
    const older = msg(G1, 2, "old");
    const gap = msg(G1, 20, "inserted");
    const before = st().hasMore;
    add(G1, [older, gap]);
    await wait(1700);
    const merge = st().items.map(m => m.text);
    const more = st().hasMore;
    const fetchedOld = FIX.requested.includes(older.mid);
    window.__wcd.select(G1);
    await wait(3200); // 单群落点已稳定
    const next = msg(G1, 25, "second");
    const top = msg(G1, 1, "older");
    add(G1, [next, top]);
    await wait(1800);
    const single = st().items.map(m => m.text);
    const singleMore = st().hasMore;
    window.__wcd.merge();
    await wait(1100);
    const cached = st().items.map(m => m.text);
    document.getElementById("btn-load-top").click();
    await wait(1100);
    return {before, merge, more, fetchedOld, single, singleMore, cached,
      loaded:st().items.map(m => m.text), calls:FIX.requested.length};
  });
  def("remotePaging", async function () {
    buildPagingFix(true);
    await booted();
    await wait(3600);
    FIX.holdSecond = true;
    var s0 = { n: st().items.length, hasMore: st().hasMore, url0: (FIX.msgUrls || [])[0] || "" };
    document.getElementById("btn-load-top").click();
    await wait(400);
    s0.onlySecond = !colOf(G1).hasAttribute("aria-busy") && colOf(G2).hasAttribute("aria-busy");
    FIX.releasePage();
    await wait(1400);
    s0.finished = !listNode().querySelector(".mg-wait");
    var cols = {};
    listNode().querySelectorAll(".mg-col").forEach(function (c) {
      var ms = c.querySelectorAll(".msg");
      cols[c.dataset.gid] = { n: ms.length, oldest: ms.length ? (ms[0].dataset.mid || "") : "" };
    });
    return { s0: s0, merge: !!st().merge, gids: (st().mergeGids || []).slice(), n1: st().items.length, hasMore1: st().hasMore, calls: FIX.histPageCalls || [],
             remoteAtEnd: !!st().remoteAtEnd, cols: cols,
             oldestFirst: (st().items[0] || {}).text || "" };
  });
  // QA-064：合并视图活跃度悬殊（A 100 条较新、B 1 条很旧）也按群各自游标翻页：A 剩的 20 条不能丢
  def("mergeSkewedCursor", async function () {
    var items = [], i;
    for (i = 1; i <= 100; i++) items.push(msg(G1, 1000 + i, "A" + i, { id: 5000 + i, sender_id: 11, sender_name: "甲" }));
    items.push(msg(G2, 500, "B唯一", { id: 4000, sender_id: 22, sender_name: "乙" }));
    FIX.items = items; FIX.limited = true; FIX.bootstrap.history_page = false;
    await booted();
    await wait(3200);
    var s0 = { n: st().items.length, hasMore: st().hasMore };
    document.getElementById("btn-load-top").click();
    await wait(1400);
    var texts = st().items.map(function (m) { return String(m.text); });
    var mids = st().items.map(function (m) { return String(m.mid); });
    var its = st().items;
    var sorted = its.every(function (m, i) { return i === 0 || (Number(its[i - 1].ts) < Number(m.ts) || (Number(its[i - 1].ts) === Number(m.ts) && Number(its[i - 1].id || 0) <= Number(m.id || 0))); });
    return { s0: s0, n: its.length, hasMore: st().hasMore, uniq: new Set(mids).size, sorted: sorted,
             hasA1: texts.indexOf("A1") >= 0, hasA20: texts.indexOf("A20") >= 0, hasA50: texts.indexOf("A50") >= 0,
             hasB: texts.indexOf("B唯一") >= 0, first: texts[0] };
  });
  def("remotePagingOff", async function () {
    buildPagingFix(false);
    await booted();
    await wait(3600);
    var before = { n: st().items.length, hasMore: st().hasMore };
    document.getElementById("btn-load-top").click();
    await wait(700);
    return { before: before, n1: st().items.length, hasMore1: st().hasMore, calls: FIX.histPageCalls || [],
             merge: !!st().merge, gids: (st().mergeGids || []).slice(), cur: st().current };
  });

  // 群主橙色气泡里的链接卡片：不压平在橙底上，而是一块白底板（卡片内部用默认配色）。
  def("ownerCardStyle", async function () {
    FIX.bootstrap.owners = { "111": 11 };
    var longText = "长文测试段落，".repeat(40) + "结尾END";
    var m1 = msg(G1, 1, "昨晚看这个熬夜了...", {
      kind: "card", media_type: 14,
      cards: [{ url: "https://www.bilibili.com/video/BV1xfUfzmENR", title: "我让8个ai比谁能写出bug最多的代码！", desc: longText,
        kind: "bilibili", platform: "bilibili", author: "喵了个猫了个咪了个猫",
        created: "Fri Dec 11 19:32:00 +0800 2026", has_video: false }],
    });
    var m2 = msg(G1, 2, "群主的一条纯文本消息", {});
    FIX.items = [m1, m2];
    await booted();
    await wait(400);
    var node = byMid(m1.mid);
    var bubble = node ? node.querySelector(".m-bubble") : null;
    var cardEl = bubble ? bubble.querySelector(":scope > .m-card") : null;
    var desc = cardEl ? cardEl.querySelector(".c-desc") : null;
    var title = cardEl ? cardEl.querySelector(".c-title") : null;
    var badge = cardEl ? cardEl.querySelector(".c-badge") : null;
    var more = cardEl ? cardEl.querySelector(".c-more") : null;
    function cs(el, prop) { return el ? getComputedStyle(el)[prop] : ""; }
    return {
      owner: !!(node && node.classList.contains("owner")),
      hasBubble: !!bubble, hasCard: !!cardEl,
      bubbleBg: cs(bubble, "backgroundColor"),
      cardBg: cs(cardEl, "backgroundColor"),
      cardRadius: cs(cardEl, "borderRadius"),
      cardPadding: cs(cardEl, "paddingLeft"),
      titleColor: cs(title, "color"),
      descColor: cs(desc, "color"),
      descOpacity: cs(desc, "opacity"),
      badgeBg: cs(badge, "backgroundColor"),
      badgeColor: cs(badge, "color"),
      moreText: more ? more.textContent : "",
      moreColor: cs(more, "color"),
      moreVisible: !!(more && !more.hidden),
    };
  });

  // 灯箱缩放口径：100% = 1 图片像素对 1 屏幕物理像素（s = 1/devicePixelRatio，不是 1）。
  // 用 --force-device-scale-factor=1.5 启动时，100% 的图片物理宽度应正好等于原图像素。
  def("lightboxZoom", async function () {
    function svg(w, h) {
      return "data:image/svg+xml," + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' +
        '<rect width="100%" height="100%" fill="#4a5"/></svg>');
    }
    var longM = msg(G1, 1, "分享长图", { kind: "image", media_type: 1, images: [svg(3000, 9000)] });
    var normM = msg(G1, 2, "分享图片", { kind: "image", media_type: 1, images: [svg(1200, 800)] });
    FIX.items = [longM, normM];
    await booted();
    await wait(300);
    function snap() {
      var st = window.__wcd.lbz();
      var im = document.getElementById("lightbox-img");
      var r = im.getBoundingClientRect();
      return { s: st.s, fit: st.fit, one: st.one, zoomMax: st.zoomMax, long: st.long,
               natW: st.natW, natH: st.natH, label: document.getElementById("lb-zoom-reset").textContent,
               cssW: r.width, cssH: r.height, dpr: window.devicePixelRatio };
    }
    function dbl() {
      document.getElementById("lightbox-img").dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    }
    byMid(longM.mid).querySelector(".m-image").click();
    await wait(800);
    var longOpen = snap();
    dbl(); await wait(450); var long100 = snap();
    dbl(); await wait(450); var longBack = snap();
    document.getElementById("lightbox-close").click();
    await wait(500);
    byMid(normM.mid).querySelector(".m-image").click();
    await wait(800);
    var normOpen = snap();
    dbl(); await wait(450); var norm2 = snap();
    return { longOpen: longOpen, long100: long100, longBack: longBack, normOpen: normOpen, norm2: norm2 };
  });

  // 微博卡片配图的实况（Live Photo）：缩略图带 data-live + 「◉ 实况」角标，点开灯箱直接播视频
  def("cardLivePhoto", async function () {
    var LIVE = "/api/video?u=https%3A%2F%2Fvideo.weibo.com%2Fmedia%2Fplay%3Flivephoto%3Dtest.mov";
    var m = msg(G1, 1, "http://weibo.com/3314422837/RyxLEdJVm", {
      kind: "card", media_type: 14,
      cards: [{ url: "https://weibo.com/3314422837/RyxLEdJVm", title: "首都一橘",
        desc: "公主礼薇薇酱🥰🥰", kind: "weibo", author: "首都一橘", author_uid: "3314422837",
        created: "Thu Dec 31 23:27:00 +0800 2026",
        pics: [{ thumb: "https://wx1.sinaimg.cn/thumbnail/c58e1435ly1ikkh43yiafj20u01hcduv.jpg",
                 large: "https://wx1.sinaimg.cn/large/c58e1435ly1ikkh43yiafj20u01hcduv.jpg",
                 live: { video: LIVE } }] }],
    });
    var m2 = msg(G1, 2, "http://weibo.com/1/Abc", {
      kind: "card", media_type: 14,
      cards: [{ url: "https://weibo.com/1/Abc", kind: "weibo", author: "x", desc: "普通图",
        pics: [{ thumb: "https://wx1.sinaimg.cn/thumbnail/t2.jpg", large: "https://wx1.sinaimg.cn/large/t2.jpg" }] }],
    });
    FIX.items = [m, m2];
    await booted();
    await wait(400);
    var node = byMid(m.mid);
    var wrap = node.querySelector(".c-pics .c-live-pic");
    var img = wrap ? wrap.querySelector("img.c-thumb") : null;
    var tag = wrap ? wrap.querySelector(".c-live-tag") : null;
    var pnode = byMid(m2.mid);
    var pimg = pnode.querySelector(".c-pics .c-thumb");
    var out = {
      hasWrap: !!wrap, liveAttr: img ? (img.dataset.live || "") : "",
      tag: tag ? tag.textContent : "", tagVisible: !!(tag && tag.getClientRects().length),
      plainNoLive: !pimg || !pimg.dataset.live,
      plainWrap: !!pnode.querySelector(".c-live-pic"),
    };
    if (img) {
      img.click();
      await wait(600);
      var lb = document.getElementById("lightbox"), lvid = document.getElementById("lightbox-video");
      var limg = document.getElementById("lightbox-img"), tog = document.getElementById("lb-live-toggle");
      out.lbOpen = !lb.classList.contains("hidden");
      out.videoShown = !lvid.classList.contains("hidden");
      out.videoSrc = lvid.getAttribute("src") || "";
      out.imgHidden = limg.classList.contains("hidden");
      out.toggleHidden = !tog || tog.classList.contains("hidden");
      out.itemLive = (window.__wcd.lbgal().items[window.__wcd.lbgal().idx] || {}).live || "";
      document.getElementById("lightbox-close").click();
      await wait(400);
    }
    return out;
  });

  // ── 运行 ─────────────────────────────────────────────────
  var RES = { scenario: SC, checks: {}, data: {}, error: null, errors: [] };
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
      if (TRACE) installTrace();
      RES.data = await fn();
      if (TRACE) RES.data.trace = SCROLL_TRACE.slice(-80);
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
    RES.done = true;
    put();
  })();
})();
