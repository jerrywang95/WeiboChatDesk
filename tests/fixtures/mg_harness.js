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
      own_text: text == null ? ("m" + sec) : text,   // 折叠（打招呼/红包感谢）只认 own_text
      media_type: 0,
      kind: "normal",
    }, extra || {});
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
      if (u.indexOf("/api/bootstrap") === 0) {
        return Promise.resolve(jsonResp(FIX.bootstrap || {
          groups: [], read: {}, owners: {}, ai: null,
          send: { enabled: false }, live: { connected: false, state: "idle" },
        }));
      }
      if (u.indexOf("/api/messages") === 0) return delay(jsonResp({ items: FIX.items }));
      if (u.indexOf("/api/newer") === 0) {
        var q = new URLSearchParams(u.split("?")[1] || "");
        var after = Number(q.get("after_ts") || 0);
        var lim = Number(q.get("limit") || 60);
        var gid = Number(q.get("gid") || 0);
        var arr = typeof FIX.newer === "function" ? FIX.newer(after, lim, gid) : (FIX.newer || []);
        return delay(jsonResp({ items: arr }));
      }
      if (u.indexOf("/api/around") === 0) return delay(jsonResp({ items: FIX.around || [] }));
      if (u.indexOf("/api/read") === 0) {
        var rb = {};
        try { rb = JSON.parse((opts && opts.body) || "{}"); } catch (e) {}
        FIX.readCalls = FIX.readCalls || [];
        FIX.readCalls.push({ gid: Number(rb.gid) || 0, ts: Number(rb.ts) || 0 });
        return Promise.resolve(jsonResp({ gid: Number(rb.gid) || 0, ts: Number(rb.ts) || 0 }));
      }
      if (u.indexOf("/api/linkpreview") === 0) return Promise.resolve(jsonResp(FIX.linkpreview || { ok: false }));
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

  // ── 用例准备 ─────────────────────────────────────────────
  var SCEN = {};
  function def(name, fn) { SCEN[name] = fn; }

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
    var D = msg(G2, 5, "D");
    live(G2, [D]);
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
    document.getElementById("btn-compact").click();   // 按钮自己 toggle S.compact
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
    document.getElementById("btn-compact").click();
    await wait(900);
    out.summariesOff = document.querySelectorAll(".compact-summary").length;
    out.overlapOff = overlaps();
    out.seqOff = seqInfo();
    out.offPos = metrics([A.mid, B.mid, N.mid, C.mid]);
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
    document.getElementById("btn-compact").click();   // 打开精简 / 折叠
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
    document.getElementById("btn-compact").click();     // 打开精简/折叠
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
    var btn = document.getElementById("btn-compact");
    if (!st().compact) { btn.click(); await wait(400); }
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
    FIX.items = items;
    FIX.bootstrap = groupsFix();
    FIX.bootstrap.read = { 111: BASE + 15000, 222: BASE + 15000 };
    FIX.bootstrap.groups[0].unread = 5;
    FIX.bootstrap.groups[1].unread = 5;
    await booted();
    await wait(700);
    var mark = document.querySelector(".seen-mark");
    var boundary = items[15];                       // 16s，水位 15s 后的第一条
    var bn = byMid(boundary.mid);
    var lr = listNode().getBoundingClientRect();
    var br = bn ? bn.getBoundingClientRect() : null;
    var bnRun = bn && bn.closest(".msg-run");
    var gr = bnRun ? bnRun.getBoundingClientRect() : null;
    var cs = mark ? getComputedStyle(mark) : null;
    return {
      exists: !!mark,
      text: mark ? mark.textContent.trim() : null,
      inList: !!(mark && mark.parentNode === listNode()),
      position: cs ? cs.position : null,
      markTop: mark ? parseFloat(mark.style.top) : null,
      boundaryTop: br ? Math.round((br.top - lr.top) * 10) / 10 : null,
      groupTop: gr ? Math.round((gr.top - lr.top) * 10) / 10 : null,
      boundaryMid: boundary.mid,
    };
  });

  // 20. 全部已读：没有“上次看到这里”分割线。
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
