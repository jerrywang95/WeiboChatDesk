// 前端回归测试（问题 5、6）：不需要浏览器 —— 从 app.js 里按名字抽出目标函数，
// 在 vm 沙箱里用桩对象跑真实代码，验证：
//   1. loadOlder 迟到的响应不能追加到别的群
//   2. gapSync 迟到的响应不能追加到别的群；积压超过单页要能继续补载（游标带 id）
//   3. doMarkRead 的已读结果按「发起请求时的群」写回
//   4. 合并视图停在上方时，按各群实际浏览位置推进（不是列表末尾）
//   5. loadNewer 带 after_id 游标（同毫秒多条不会原地打转）
//   6. mgSummarySeq 的排序键取「组内第一条消息」而不是被折叠的那条（否则整组下移 32px）
//   7. applyQuoteOrigin 插入异步作者行后要显式 scheduleMgSettle（不能只靠 RO）
//   8. 附件发送：目标群在入队时固化，切群/切合并目标不改已在排队的批次
//   9. 发送/上传按「发起时的视图代次」回填：切群/搜索/新草稿不被迟到的结果覆盖，
//      结果仍并入正确群缓存且不重复
//  10. 合并视图同批「迟到 + 新消息」：新节点的定位记录并入 S.mgSeq，布局/重排不漏节点
//  11. 发送等待期间就地引用跳转：旧发送完成不再自动返回实时/抢滚动
//  12. 合并视图切换发送目标：旧批次完成不抢导航，job.gid 仍按入队时固化
// 运行：node tests/frontend_scope.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

function skipString(src, i) {
  const q = src[i];
  i++;
  while (i < src.length) {
    if (src[i] === "\\") { i += 2; continue; }
    if (src[i] === q) return i;
    i++;
  }
  throw new Error("unterminated string");
}

function blockEnd(src, openIdx) {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(src, i) + 1; continue; }
    if (ch === "/" && src[i + 1] === "/") { i = src.indexOf("\n", i); if (i < 0) break; continue; }
    if (ch === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i) + 2; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  throw new Error("unbalanced braces");
}

function paramsEnd(src, i) {
  let depth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(src, i) + 1; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") { depth--; if (depth === 0) return i; }
    i++;
  }
  throw new Error("unbalanced params");
}

function extract(name) {
  const re = new RegExp("(?:async\\s+)?function\\s+" + name + "\\s*\\(");
  const m = re.exec(SRC);
  assert(m, "app.js 里找不到函数 " + name + "（结构变了？）");
  const head = m.index;
  const openParen = SRC.indexOf("(", m.index);
  const closeParen = paramsEnd(SRC, openParen);
  const bodyOpen = SRC.indexOf("{", closeParen);
  const bodyClose = blockEnd(SRC, bodyOpen);
  return SRC.slice(head, bodyClose);
}

// 模拟 /api/messages（store.page）：before 游标 + 升序、取最新 limit 条
function pageOf(dbItems, beforeTs, beforeId, limit) {
  const older = dbItems
    .filter((m) => m.ts < beforeTs || (m.ts === beforeTs && m.id < beforeId))
    .sort((a, b) => (a.ts - b.ts) || (a.id - b.id));
  return older.slice(Math.max(0, older.length - limit));
}

let _rid = 1000;
function item(gid, ts) {
  _rid += 1;
  return { id: _rid, mid: gid + "-" + ts + "-" + _rid, gid: gid, ts: ts, text: "m" + ts };
}

function makeCtx(opts) {
  opts = opts || {};
  const base = {
    S: Object.assign({
      loading: false, loadingNewer: false, hasMore: true, hasMoreDown: true,
      current: 111, mode: "live", merge: false, items: [], mids: new Set(),
      read: {}, sendingRead: false, userAwayBottom: false,
    }, opts.S || {}),
    // 未读校准的「本地变更版本」（app.js 里的 const unreadRev）：每个 ctx 独立一份
    unreadRev: new Map(),
    viewGen: 0,                       // 与 app.js 的视图代次同义（迟到响应据此丢弃）
    jumpEpoch: 0,
    WINDOW_LIMIT: 360, SHARE: {on:false}, windowAnchor: () => null, mountMid: () => {},
    pillPending: new Set(),           // 待看新消息（readPositionsByGid 要跳过它们）
    listEl: { querySelector: () => null, querySelectorAll: () => [] },
    sc: { scrollHeight: 1000, clientHeight: 600, scrollTop: 0,
          getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
    $: () => ({ textContent: "", classList: { toggle() {}, add() {}, remove() {} }, disabled: false }),
    preloadImageDims: async () => {},
    Q_OBJ_BY_QID: new Map(),
    prependItems: (items) => base.prepended.push.apply(base.prepended, items),
    renderMergeCols: () => {},
    mgTrackLoading: () => () => {},
    updateLoadTop: () => {},
    updateLoadBottom: () => {},
    appendItems: (items) => base.appended.push.apply(base.appended, items),
    mergeLiveItems: (items) => {
      const list = (items || []).filter(Boolean);
      base.S.items = (base.S.items || []).concat(list);
      base.appended.push.apply(base.appended, list);
    },
    cmpTsId: (a, b) => ((a && a.ts ? a.ts : 0) - (b && b.ts ? b.ts : 0))
      || (String(a && a.mid) < String(b && b.mid) ? -1 : 1),
    renderAll: () => { base.rendered = (base.rendered || 0) + 1; },
    nearBottom: () => false,
    pillNode: (mid) => base.nodes[String(mid)] || null,
    setBadge: (gid, n) => base.badges.push([gid, n]),
    syncPill: () => {},                // 胶囊数字走角标（这些用例不关心显示）
    currentWindow: () => null, queueHistoryRelease: () => {},
    scheduleUnreadSync: () => {},      // 未读校准走接口，这些用例不联网
    isUnreadMsg: () => true,           // 默认按未读处理；需要精确判定的用例自己注入
    autoFollowOn: () => false, bootPin: false, pinUntil: 1,
    msgOfNode: (node) => (base.S.items || []).find((m) => String(m.mid) === String(node && node.dataset.mid)) || null,
    windowResyncing: false,
    appendLive: (items) => base.appended.push.apply(base.appended, items),
    scrollToBottom: () => {}, scheduleMarkRead: () => {},
    pillAdd: (items) => base.pilled.push.apply(base.pilled, items),
    groupById: () => null, previewText: () => "", renderGroups: () => {},
    toast: (msg) => base.toasts.push(msg),
    setTimeout: () => 0, clearTimeout: () => {},
    console: console,
    CSS: { escape: (s) => String(s) },
    prepended: [], appended: [], badges: [], toasts: [], pilled: [],
    nodes: {}, requests: [], answers: [], rendered: 0,
    api: async (url, o) => {
      base.requests.push({ url: url, opts: o || {} });
      if (!base.answers.length) return { items: [] };
      const nxt = base.answers.shift();
      return nxt;
    },
  };
  const ctx = vm.createContext(base);
  // unreadBump / unreadRevOf 是角标版本管理的小工具，几乎所有角标用例都会用到
  ["unreadBump", "unreadRevOf"].forEach((n) => vm.runInContext(extract(n), ctx));
  (opts.fns || []).forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

const tick = () => new Promise((r) => setImmediate(r));

// ── 发送面板（composer）测试夹具 ─────────────────────────
// app.js 里的 CP 是模块级 const，vm 沙箱里自带一份；抽出的函数其余依赖全部用桩
// （不连后端、不碰真实群聊/真实文件，上传由测试自己 resolve/reject）。
function makeComposerCtx(opts) {
  opts = opts || {};
  const els = {};
  const base = {
    S: Object.assign({
      merge: false, mergeGids: [111, 222], current: 111, mode: "live",
      loading: false, items: [], mids: new Set(), groupCache: {}, send: { enabled: true },
    }, opts.S || {}),
    CP: { enabled: true, gid: 0, busy: false, pumping: false, queue: [], quote: null,
          drafts: {}, cred: "cred-A", lastTarget: 0, lastCred: "cred-A",
          skipSaveOnce: false, identityPending: false,
          unconfirmed: null, confirmResend: false, batch: [] },
    viewGen: opts.viewGen == null ? 1 : opts.viewGen,
    readGen: opts.readGen == null ? 0 : opts.readGen,
    sc: { scrollTop: 0, scrollHeight: 1000, clientHeight: 600,
          getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
    els,
    $: (id) => (els[id] || (els[id] = {
      value: "", textContent: "", disabled: false,
      classList: { contains: () => false, add() {}, remove() {}, toggle() {} },
    })),
    api: async (url, o) => {
      base.requests.push({ url, opts: o || {} });
      if (!base.answers.length) return {};
      return base.answers.shift();
    },
    answers: [], requests: [], status: [], toasts: [], returnLive: [],
    appended: [], scrollCalls: 0, marked: 0,
    selectCalls: [], mergeCalls: [], uploads: [], pumpCalls: 0,
    appendLive: (items, stick) => base.appended.push({ items: items.slice(), stick: !!stick }),
    scrollToBottom: () => { base.scrollCalls += 1; },
    scheduleMarkRead: () => { base.marked += 1; },
    groupById: (gid) => ({ gid: Number(gid), name: "g" + gid }),
    previewText: () => "",
    renderGroups: () => {},
    toast: (m) => base.toasts.push(m),
    setTimeout: () => 0, clearTimeout: () => {},
    cpResize: () => {}, cpCloseEmoji: () => {}, cpCloseTargetMenu: () => {},
    cpSetStatus: (msg, cls) => base.status.push([msg, cls]),
    cpSyncSendBtn: () => {},
    refreshComposer: () => {},
    refreshQuoteBar: () => {},
    localStorage: { getItem: () => "", setItem: () => {} },
    cpPump: () => { base.pumpCalls += 1; },
    cpUploadOne: (job) => new Promise((resolve, reject) => base.uploads.push({ job, resolve, reject })),
    cpReturnLive: (gid) => base.returnLive.push([Number(gid) || 0]),
    // 新增的跨函数依赖：草稿隔离、分享模式可见性、批次结果汇总
    cpVisible: () => opts.visible !== false,
    // 发送闸门：默认放行；要测真实逻辑时把它列进 fns（会把桩覆盖掉）
    cpCanSendNow: () => opts.canSend !== false,
    cpDraftSaveTo: (gid) => { if (opts.drafts) opts.drafts[String(gid)] = base.els["cp-text"] && base.els["cp-text"].value; },
    cpDraftSync: () => {},
    cpBatchReport: () => {},
    selectGroup: (gid, o) => { base.selectCalls.push([Number(gid), o || {}]); },
    selectMerge: (o) => { base.mergeCalls.push(o || {}); },
    console,
  };
  const ctx = vm.createContext(base);
  (opts.fns || []).forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

// 发送 + 引用跳转共用的沙箱：真实 cpSendText / jumpToQuoteInner，其余桩掉。
function makeSendJumpCtx(opts) {
  opts = opts || {};
  const c = makeComposerCtx({
    S: Object.assign({
      mode: "context", current: 111, merge: false, items: [], mids: new Set(),
      hasMore: true, hasMoreDown: true, jumpStack: [],
      groupCache: { 111: { items: [], mids: new Set(), pending: 0 } },
    }, opts.S || {}),
    viewGen: opts.viewGen == null ? 7 : opts.viewGen,
    fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive",
          "cpReturnLive", "cpSendText", "qItemFromBtn", "captureView", "captureSource",
          "jumpLog", "pushJumpFrame", "jumpToQuoteInner"],
  });
  c.mountMid = () => {};
  c.jumpEpoch = 0;
  c.sc.getBoundingClientRect = () => ({top:0,bottom:800});
  c.scrollNodeColumns = () => [];
  c.qResEpoch = 0;
  c.jumpBusy = false;
  c.jumpPending = false;
  c.JUMP_LOG = [];
  c.JUMP_MAX = 8;
  c.pillCount = 0;
  c.pillPending = new Set();
  c.nearBottom = () => false;
  c.origin = { mid: "origin-1", gid: 111 };
  c.qCacheGet = () => c.origin;
  c.resolveQuoteOne = async () => c.origin;
  c.pillReveal = () => null;
  c.jumpScrolls = 0;
  c.scrollToMsg = () => { c.jumpScrolls += 1; };
  c.flashNode = () => {};
  c.closeRecallPop = () => {};
  c.scheduleQuoteResolve = () => {};
  c.updateJumpBack = () => {};
  c.contextJump = async () => { c.contextJumped = true; return true; };
  c.CSS = { escape: (s) => String(s) };
  return c;
}

function makeFavoriteCtx() {
  const calls = [];
  const state = { gid: 111, view: 1 };
  const ctx = vm.createContext({
    CP: { busy: false, favBusy: false },
    S: { favorites: [{ id: "a".repeat(64), name: "表情.gif", mime: "image/gif",
                       animated: true, width: 16, height: 12 }] },
    $: () => ({ focus() {}, classList: { toggle() {} }, textContent: "", src: "" }),
    toast: (m) => calls.push(["toast", m]),
    cpCloseEmoji: () => {},
    cpTargetGid: () => state.gid,
    cpViewSnap: (gid) => ({ gid, view: state.view }),
    cpViewSame: (snap) => snap.view === state.view,
    cpQueueFiles: (files, kind) => calls.push(["send", files[0].name, kind]),
    fetch: async () => ({ ok: true, async blob() { return { size: 3, type: "image/gif" }; } }),
    File: class {
      constructor(parts, name, opts) {
        this.parts = parts; this.name = name; this.type = (opts || {}).type; this.size = 3;
      }
    },
    console,
  });
  ["cpFavPick", "cpFavSend"].forEach((n) => vm.runInContext(extract(n), ctx));
  return { ctx, calls, state };
}

test("本地收藏：点一下直接进发送队列（不再二次确认）", async () => {
  const { ctx, calls } = makeFavoriteCtx();
  await ctx.cpFavPick("a".repeat(64));
  const sent = calls.filter((x) => x[0] === "send");
  assert.strictEqual(sent.length, 1, "点选收藏立即入队");
  assert.strictEqual(sent[0][1], "表情.gif");
  assert.strictEqual(sent[0][2], "image");
  assert.ok(!calls.some((x) => x[0] === "toast"), "正常路径不应再提示二次确认");
});

test("本地收藏：读取图片期间切群或切换视图，取消入队", async () => {
  const { ctx, calls, state } = makeFavoriteCtx();
  let finish;
  ctx.fetch = () => new Promise((resolve) => { finish = resolve; });
  const pending = ctx.cpFavPick("a".repeat(64));
  state.gid = 222;
  state.view++;
  finish({ ok: true, async blob() { return { size: 3, type: "image/gif" }; } });
  await pending;
  assert.ok(!calls.some((x) => x[0] === "send"));
  assert.ok(calls.some((x) => x[0] === "toast" && x[1].includes("没有发送")));
  assert.strictEqual(ctx.CP.favBusy, false);
});

test("本地收藏：读图未完成时连点两次，只发一次", async () => {
  const { ctx, calls } = makeFavoriteCtx();
  let finish, fetches = 0;
  ctx.fetch = () => {
    fetches++;
    return new Promise((resolve) => { finish = resolve; });
  };
  const first = ctx.cpFavPick("a".repeat(64));
  await ctx.cpFavPick("a".repeat(64));
  assert.strictEqual(fetches, 1);
  finish({ ok: true, async blob() { return { size: 3, type: "image/gif" }; } });
  await first;
  assert.strictEqual(calls.filter((x) => x[0] === "send").length, 1);
  assert.strictEqual(ctx.CP.favBusy, false);
});

test("本地收藏：上传成功后即使上传仍占用 busy，也要加载最新列表", async () => {
  const calls = [];
  const fresh = { id: "b".repeat(64), name: "example.gif" };
  const ctx = vm.createContext({
    CP: { favoritesBusy: false, favoritesLoaded: false },
    S: { send: { max_image: 100 }, favorites: [] },
    api: async (url) => { calls.push(url); return url.startsWith("/api/favorites/upload") ? { item: fresh } : { items: [fresh] }; },
    cpFavRender: () => calls.push("render"),
    cpFavStatus: () => {},
  });
  ["cpFavRefresh", "cpFavAddFiles"].forEach((n) => vm.runInContext(extract(n), ctx));
  await ctx.cpFavAddFiles([{ name: "example.gif", size: 20 }]);
  assert.strictEqual(ctx.S.favorites[0].id, fresh.id);
  assert.ok(calls.includes("/api/favorites"));
  assert.ok(calls.includes("render"));
  assert.strictEqual(ctx.CP.favoritesBusy, false);
});

test("本地收藏：用户取消删除确认时不发请求", async () => {
  const ctx = vm.createContext({
    S: { favorites: [{ id: "c".repeat(64), name: "example.gif" }] },
    CP: { favorite: null },
    window: { confirm: () => false },
    api: async () => { throw new Error("取消后不应请求删除"); },
  });
  vm.runInContext(extract("cpFavDelete"), ctx);
  await ctx.cpFavDelete("c".repeat(64));
  assert.strictEqual(ctx.S.favorites.length, 1);
});

test("本地收藏：官方表情表迟到不抢走已切换的收藏页", async () => {
  let done;
  const panel = {
    hidden: true,
    classList: {
      contains: (c) => c === "hidden" && panel.hidden,
      remove: (c) => { if (c === "hidden") panel.hidden = false; },
      add: (c) => { if (c === "hidden") panel.hidden = true; },
    },
  };
  const button = { classList: { add() {} }, setAttribute() {} };
  const ctx = vm.createContext({
    CP: { emojiTab: "hot" },
    S: { emojiItems: [] },
    $: (id) => id === "cp-emoji-panel" ? panel : (id === "toast" ? null : button),
    cpEmojiTab: (name) => { ctx.CP.emojiTab = name; },
    cpCloseTargetMenu: () => {},
    loadEmotions: () => new Promise((resolve) => { done = resolve; }),
  });
  vm.runInContext(extract("cpToggleEmoji"), ctx);
  ctx.cpToggleEmoji();
  ctx.CP.emojiTab = "fav";        // 表情表还没到，用户先切到收藏页
  done();
  await Promise.resolve();
  assert.strictEqual(ctx.CP.emojiTab, "fav", "迟到的表情表不能把用户从收藏页拉走");
});

test("cpQueueFiles：入队固化目标群，首个附件挂起时切群也不改目标", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles", "cpPump", "cpViewSame"] });
  c.cpQueueFiles([{ name: "A.txt", size: 10 }, { name: "B.txt", size: 20 }], "file");
  // cpQueueFiles 会同步启动队列：此时 A 已被取出上传，B 还在队列里
  assert.strictEqual(c.uploads[0].job.gid, 111, "入队时就要固化目标群");
  assert.deepStrictEqual(c.CP.queue.map((j) => j.gid), [111]);
  await tick();
  assert.strictEqual(c.uploads.length, 1, "A 开始上传");
  // 上传 A 期间切到群 222（合并视图的下拉目标也改成 222）
  c.S.current = 222; c.CP.gid = 222;
  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  await tick(); await tick();
  assert.strictEqual(c.uploads.length, 2);
  assert.strictEqual(c.uploads[1].job.gid, 111, "B 也必须发到入队时的 111");
  c.uploads[1].resolve({ ok: true, name: "B.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.CP.pumping, false);
  assert.strictEqual(c.CP.queue.length, 0);
});

test("cpQueueFiles：合并视图切换目标只影响新批次", () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles"] });   // cpPump 用桩，不启动队列
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  c.CP.gid = 111;
  c.cpQueueFiles([{ name: "C.txt", size: 3 }], "file");
  c.CP.gid = 222;                                  // 下拉框切到 222
  c.cpQueueFiles([{ name: "D.txt", size: 4 }], "file");
  assert.deepStrictEqual(c.CP.queue.map((j) => j.gid), [111, 222],
                         "已排队的保持原目标，新批次才用新目标");
  assert.strictEqual(c.pumpCalls, 2);
});

test("cpQueueFiles：没有有效目标群时拒绝入队", () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles"] });
  c.S.merge = true;
  c.S.mergeGids = [];                              // 合并视图没有可选的群
  c.CP.gid = 0;
  c.cpQueueFiles([{ name: "E.txt", size: 1 }], "file");
  assert.strictEqual(c.CP.queue.length, 0);
  assert.strictEqual(c.pumpCalls, 0);
  assert.ok(c.toasts.some((t) => t.includes("目标群")), c.toasts.join("|"));
});

test("cpQueueFiles：引用回复中拒绝发附件（平台上是两条不同接口）", () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles"] });
  c.CP.quote = { gid: 111, mid: "900", author: "张三" };
  c.cpQueueFiles([{ name: "F.txt", size: 5 }], "file");
  assert.strictEqual(c.CP.queue.length, 0, "引用回复只能是文字，附件不能入队");
  assert.strictEqual(c.pumpCalls, 0);
  assert.ok(c.toasts.some((t) => t.includes("引用")), c.toasts.join("|"));
});

test("cpSendText：引用回复只传 quote_mid（正文由后端拼），成功后清引用条", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.$("cp-text").value = "我的回复";
  c.CP.quote = { gid: 111, mid: "900", author: "张三", self: false };
  c.answers.push({ ok: true, item: null });
  await c.cpSendText();
  const body = JSON.parse(c.requests[0].opts.body);
  assert.strictEqual(body.text, "我的回复", "前端不拼引用文本，只传自己的发言");
  assert.strictEqual(body.quote_mid, "900");
  assert.strictEqual(body.quote_mention, true, "默认按平台行为 @ 原作者");
  assert.strictEqual(c.CP.quote, null, "发送成功后引用条要清掉");
});

test("cpSendText：取消「发送时 @TA」→ quote_mention=false", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.$("cp-text").value = "不 @ 了";
  c.CP.quote = { gid: 111, mid: "900", author: "张三", self: false, mention: false };
  c.answers.push({ ok: true, item: null });
  await c.cpSendText();
  const body = JSON.parse(c.requests[0].opts.body);
  assert.strictEqual(body.quote_mid, "900");
  assert.strictEqual(body.quote_mention, false);
});

test("cpSendText：发送失败保留引用条，换群的旧引用不带上", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.$("cp-text").value = "我的回复";
  c.CP.quote = { gid: 111, mid: "900", author: "张三" };
  c.answers.push(Promise.reject(new Error("网络错误")));
  await c.cpSendText();
  assert.ok(c.CP.quote && c.CP.quote.mid === "900", "失败后引用条要保留，方便重试");

  // 引用的是 222 群、发送目标是 111：不能把别的群的引用带上
  c.CP.quote = { gid: 222, mid: "901", author: "李四" };
  c.answers.push({ ok: true, item: null });
  c.$("cp-text").value = "再来一条";
  await c.cpSendText();
  const body = JSON.parse(c.requests[1].opts.body);
  assert.strictEqual(body.quote_mid, undefined, "跨群的旧引用不能发给当前目标群");
});

test("cpSendText：等待期间输入的新草稿不被清空，也不被自动跳转覆盖", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context";                 // 上下文视图：正常完成本来会「返回实时」
  const ta = c.$("cp-text");
  ta.value = "first text";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  ta.value = "second draft";            // 等待期间开始写下一句
  release({ item: { mid: "m-1", gid: 111, ts: 1000, text: "first text" } });
  await running;
  assert.strictEqual(ta.value, "second draft", "新草稿不能被旧请求的完成回调清空");
  assert.strictEqual(c.selectCalls.length, 0, "用户正在写新草稿，不能把视图切走");
  assert.strictEqual(c.scrollCalls, 0);
  assert.strictEqual(c.appended.length, 0, "上下文视图不该往当前列表追加");
});

test("cpSendText：实时视图里等待期间写新草稿 → 上屏但不抢滚动", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  const ta = c.$("cp-text");
  ta.value = "one";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  ta.value = "two";
  release({ item: { mid: "m-live", gid: 111, ts: 1100 } });
  await running;
  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["m-live"], "消息仍要上屏");
  assert.strictEqual(c.appended.length, 1);
  assert.strictEqual(c.appended[0].stick, false, "用户正在写新草稿，不自动贴底");
  assert.strictEqual(c.scrollCalls, 0);
});

test("cpSendText：上游明确拒绝 → 不显示已发送、不清草稿", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context";
  const ta = c.$("cp-text");
  ta.value = "keep me";
  const err = new Error("发送消息失败：result=false; error_code=99999");
  err.code = "send_failed";
  c.answers.push(Promise.reject(err));
  await c.cpSendText();
  assert.strictEqual(ta.value, "keep me", "明确拒绝不能清草稿");
  assert.ok(!c.status.some((s) => String(s[0]).includes("已发送")),
            "明确拒绝不能显示已发送：" + JSON.stringify(c.status));
  assert.ok(c.toasts.some((t) => t.includes("发送失败")), c.toasts.join("|"));
  assert.strictEqual(c.CP.busy, false);
});

test("cpSendText：结果未确认 → 保留草稿并提示核对，不自动重发", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  const ta = c.$("cp-text");
  ta.value = "maybe sent";
  const err = new Error("发送消息结果未确认：微博没有返回消息 ID。请到群里核对是否已发出，确认没发出再重发（不要连续重试）");
  err.code = "send_unconfirmed";
  c.answers.push(Promise.reject(err));
  await c.cpSendText();
  assert.strictEqual(ta.value, "maybe sent", "结果未知不能自动清草稿后重发");
  assert.ok(c.status.some((s) => String(s[0]).includes("待核对")), JSON.stringify(c.status));
  assert.ok(c.toasts.some((t) => t.includes("核对")), c.toasts.join("|"));
  assert.strictEqual(c.selectCalls.length, 0, "结果未知不能动视图");
});

test("cpSendText：发送失败保留草稿且不动视图", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context";
  const ta = c.$("cp-text");
  ta.value = "keep me";
  c.answers.push(Promise.reject(new Error("网络错误")));
  await c.cpSendText();
  assert.strictEqual(ta.value, "keep me", "失败不能清草稿");
  assert.strictEqual(c.selectCalls.length, 0);
  assert.strictEqual(c.CP.busy, false, "失败后要恢复可发送状态");
  assert.ok(c.toasts.some((t) => t.includes("发送失败")), c.toasts.join("|"));
});

test("cpSendText：上游成功但本地归档待补 → 仍算已发送，明确提示待补", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "live";
  const ta = c.$("cp-text");
  ta.value = "sent already";
  c.answers.push({ ok: true, mid: "1008", item: null,
                   archived: false, archive_pending: true, archive_error: "DBWriteError" });
  await c.cpSendText();
  assert.strictEqual(ta.value, "", "发送已确认成功，草稿可以清");
  assert.ok(c.status.some((s) => String(s[0]).includes("本地归档待补")), JSON.stringify(c.status));
  assert.ok(c.toasts.some((t) => t.includes("请勿重复发送")), c.toasts.join("|"));
  assert.ok(!c.toasts.some((t) => t.includes("发送失败")), "不能把已成功的发送报成可重发的失败");
});

test("cpSendText：发送期间切群，迟到的完成只并缓存、不拉回发送群", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context"; c.S.current = 111;
  c.S.groupCache = { 111: { items: [], mids: new Set(), pending: 0 } };
  const ta = c.$("cp-text");
  ta.value = "hello";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  c.S.current = 222; c.viewGen += 1;    // 切到群 222 的上下文（selectGroup/openContext 会 viewGen++）
  release({ item: { mid: "m-2", gid: 111, ts: 2000, text: "hello" } });
  await running;
  assert.strictEqual(ta.value, "", "没有新草稿时仍应清空发出去的那一版");
  assert.strictEqual(c.selectCalls.length, 0, "旧请求完成不能把视图拉回 111");
  assert.strictEqual(c.S.items.length, 0, "A 群的消息不能塞进 B 群视图");
  assert.deepStrictEqual(c.S.groupCache[111].items.map((m) => m.mid), ["m-2"], "要并进 111 的缓存");
  assert.strictEqual(c.S.groupCache[111].pending, 1);
  // 实时通道再推同一条：缓存里不能出现两次
  c.cpReceive([{ mid: "m-2", gid: 111, ts: 2000 }], 111, null, true);
  assert.strictEqual(c.S.groupCache[111].items.length, 1);
});

test("cpSendText：上下文里发送完成且没切视图 → 正常返回实时", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  c.S.mode = "context"; c.S.current = 111;
  c.S.groupCache = { 111: { items: [], mids: new Set(), pending: 0 } };
  const ta = c.$("cp-text");
  ta.value = "hi";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  release({ item: { mid: "m-3", gid: 111, ts: 2100 } });
  await running;
  assert.strictEqual(c.selectCalls.length, 1);
  assert.strictEqual(c.selectCalls[0][0], 111);
  assert.strictEqual(c.selectCalls[0][1].reason, "send");
  assert.strictEqual(ta.value, "");
});

test("cpSendText：等待期间就地引用跳转 → 旧发送完成不结束历史阅读", async () => {
  const c = makeSendJumpCtx();
  const ta = c.$("cp-text");
  ta.value = "sending while reading";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();

  // 等待发送响应期间，用户点引用按钮，原消息就在当前上下文窗口里 → 就地跳转
  const node = {
    dataset: { mid: "origin-1" },
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 1000, bottom: 1040, left: 0, right: 100 }),
    classList: { add() {}, remove() {} },
  };
  c.listEl = {
    querySelector: (sel) => (String(sel).includes("origin-1") ? node : null),
    querySelectorAll: () => [],
  };
  const btn = {
    dataset: { qid: "q1", qtext: "被引用的原文", qsrc: "m-src", qts: "1", qgid: "111" },
    classList: { add() {}, remove() {} },
    closest: () => null,
  };
  const gen0 = c.viewGen, ep0 = c.jumpEpoch, qep0 = c.qResEpoch;
  await c.jumpToQuoteInner(btn);

  assert.strictEqual(c.S.jumpStack.length, 1, "就地跳转仍要压返回记录");
  assert.strictEqual(c.S.jumpStack[0].mid, "m-src");
  assert.strictEqual(c.viewGen, gen0, "就地跳转不该改视图代次（别打断在途加载）");
  assert.strictEqual(c.readGen, 1, "要留下能辨别主动阅读导航的代次");
  assert.strictEqual(c.jumpEpoch, ep0, "不能清掉引用返回栈/在途跳转");
  assert.strictEqual(c.qResEpoch, qep0);
  assert.strictEqual(c.jumpScrolls, 1);

  release({ ok: true, mid: "1008", item: { mid: "sent-1", gid: 111, ts: 2000 } });
  await running;

  assert.strictEqual(c.selectCalls.length, 0, "旧发送完成不能把用户拉回实时");
  assert.strictEqual(c.mergeCalls.length, 0);
  assert.strictEqual(c.S.items.length, 0, "上下文视图不能改当前窗口");
  assert.deepStrictEqual(c.S.groupCache[111].items.map((m) => m.mid), ["sent-1"],
                         "发送结果仍要落进正确群的缓存");
  assert.strictEqual(c.S.jumpStack.length, 1, "用户还在历史阅读，返回栈不能被发送完成清掉");
});

test("cpSendText：实时视图就地跳转 → 结果仍上屏但最新位置不被抢", async () => {
  const c = makeSendJumpCtx({ S: { mode: "live" } });
  const ta = c.$("cp-text");
  ta.value = "live send";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  await tick();
  const node = {
    dataset: { mid: "origin-2" },
    getClientRects: () => [{}],
    getBoundingClientRect: () => ({ top: 1000, bottom: 1040, left: 0, right: 100 }),
    classList: { add() {}, remove() {} },
  };
  c.origin = { mid: "origin-2", gid: 111 };
  c.listEl = {
    querySelector: (sel) => (String(sel).includes("origin-2") ? node : null),
    querySelectorAll: () => [],
  };
  const btn = {
    dataset: { qid: "q2", qtext: "原文", qsrc: "m-src-2", qts: "2", qgid: "111" },
    classList: { add() {}, remove() {} },
    closest: () => null,
  };
  await c.jumpToQuoteInner(btn);
  release({ ok: true, mid: "1009", item: { mid: "sent-2", gid: 111, ts: 2000 } });
  await running;

  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["sent-2"], "当前正确窗口仍要更新");
  assert.strictEqual(c.appended.length, 1);
  assert.strictEqual(c.appended[0].stick, false, "用户刚跳到历史消息，不能自动贴底");
  assert.strictEqual(c.scrollCalls, 0);
  assert.strictEqual(c.selectCalls.length, 0);
});

test("cpPump：切换合并发送目标后，旧批次完成不抢导航、job.gid 保持", async () => {
  const c = makeComposerCtx({
    S: { mode: "context", merge: true, mergeGids: [111, 222], current: 111 },
    fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpSetTarget", "cpQueueFiles",
          "cpPump", "cpViewSame", "cpReturnLive"],
  });
  c.CP.gid = 111;
  c.cpQueueFiles([{ name: "A.txt", size: 10 }], "file");
  await tick();
  assert.strictEqual(c.uploads[0].job.gid, 111, "入队时固化目标");

  c.cpSetTarget(222);                    // 用户换了合并视图的发送目标
  assert.strictEqual(c.readGen, 1);
  assert.strictEqual(c.CP.gid, 222);

  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.selectCalls.length, 0, "旧批次完成不能结束当前上下文阅读");
  assert.strictEqual(c.mergeCalls.length, 0);

  // 新批次按新目标发送；它完成时仍允许正常返回实时
  c.cpQueueFiles([{ name: "B.txt", size: 10 }], "file");
  await tick();
  assert.strictEqual(c.uploads[1].job.gid, 222);
  c.uploads[1].resolve({ ok: true, name: "B.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.mergeCalls.length, 1, "新批次完成仍应正常返回实时");
});

test("cpSendText：同一实时视图里发送结果只上屏一次", async () => {
  const c = makeComposerCtx({ fns: ["cpTargetGid", "cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive", "cpReturnLive", "cpSendText"] });
  const ta = c.$("cp-text");
  ta.value = "yo";
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.cpSendText();
  release({ item: { mid: "m-4", gid: 111, ts: 2200 } });
  await running;
  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["m-4"]);
  assert.strictEqual(c.appended.length, 1);
  assert.strictEqual(c.appended[0].stick, true);
  assert.strictEqual(c.scrollCalls, 1);
  c.cpReceive([{ mid: "m-4", gid: 111, ts: 2200 }], 111, null, true);   // 实时通道重复推送
  assert.strictEqual(c.S.items.length, 1, "同一条消息不能进列表两次");
});

test("cpReceive：发起视图已过期时数据仍上屏但不自动贴底", () => {
  const c = makeComposerCtx({ fns: ["cpViewSnap", "cpViewSame", "cpCacheAdd", "cpReceive"] });
  const snap = c.cpViewSnap(111);       // 发起时在 111 实时视图
  c.viewGen += 1;                       // 期间搜索/跳转后又回到同一群
  c.cpReceive([{ mid: "m-5", gid: 111, ts: 2300 }], 111, snap);
  assert.deepStrictEqual(c.S.items.map((m) => m.mid), ["m-5"], "数据不能丢");
  assert.strictEqual(c.appended[0].stick, false, "视图代次变了就不抢滚动");
  assert.strictEqual(c.scrollCalls, 0);
});

test("附件最终发送超时：提示核对，不报确定失败、不重发", async () => {
  const c = makeComposerCtx({ fns: ["cpUploadOne", "cpPump"] });
  let calls = 0;
  c.XMLHttpRequest = class {
    constructor() { this.upload = {}; }
    open() {}
    send() {
      calls++;
      this.status = 502;
      this.responseText = JSON.stringify({ code: "send_unconfirmed", error: "请核对聊天记录" });
      this.onload();
    }
  };
  c.CP.queue.push({ gid: 111, file: { name: "A.txt" }, kind: "file" });
  await c.cpPump();
  assert.strictEqual(calls, 1);
  assert.ok(c.toasts.some(t => t.includes("A.txt") && t.includes("核对聊天记录")));
  assert.ok(!c.toasts.some(t => t.includes("发送失败")));
});

test("cpPump：附件失败不转向别群，后续仍发原目标", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpQueueFiles", "cpPump", "cpViewSame"] });
  c.cpQueueFiles([{ name: "A.txt", size: 10 }, { name: "B.txt", size: 10 }], "file");
  await tick();
  c.S.current = 222; c.CP.gid = 222;               // 失败期间用户切了群
  c.uploads[0].reject(new Error("上传失败（HTTP 500）"));
  await tick(); await tick();
  assert.strictEqual(c.uploads.length, 2, "失败后继续下一项");
  assert.strictEqual(c.uploads[1].job.gid, 111, "不能因为当前视图是 222 就改投 222");
  c.uploads[1].resolve({ ok: true, name: "B.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.CP.queue.length, 0);
  assert.strictEqual(c.CP.pumping, false);
  assert.ok(c.toasts.some((t) => t.includes("发送失败")), c.toasts.join("|"));
});

test("cpPump：上传完成时已切到别的视图 → 不返回实时、不拉走阅读视图", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpViewSame", "cpQueueFiles", "cpPump"] });
  c.S.mode = "context"; c.S.current = 111;
  c.cpQueueFiles([{ name: "A.txt", size: 10 }], "file");
  await tick();
  // 大文件上传期间用户切到群 222 的上下文
  c.S.current = 222; c.viewGen += 1;
  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.CP.pumping, false);
  assert.strictEqual(c.selectCalls.length, 0, "后台队列完成不能把视图拉回发送群");
  assert.strictEqual(c.returnLive.length, 0);
});

test("cpPump：上传完成时仍在发起视图 → 正常返回实时", async () => {
  const c = makeComposerCtx({ fns: ["cpKindOf", "cpTargetGid", "cpViewSnap", "cpViewSame", "cpQueueFiles", "cpPump", "cpReturnLive"] });
  c.S.mode = "context"; c.S.current = 111;
  c.cpQueueFiles([{ name: "A.txt", size: 10 }], "file");
  await tick();
  c.uploads[0].resolve({ ok: true, name: "A.txt" });
  for (let i = 0; i < 4; i++) await tick();
  assert.strictEqual(c.selectCalls.length, 1);
  assert.strictEqual(c.selectCalls[0][0], 111, "仍在原上下文视图：发完回实时");
  assert.strictEqual(c.selectCalls[0][1].reason, "send");
});

test("loadOlder：切群后迟到的响应被丢弃", async () => {
  const c = makeCtx({ fns: ["scopeQS", "loadOlder"] });
  const a = item(111, 100), older = item(111, 90);
  c.S.items = [a];
  c.S.mids = new Set([String(a.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.loadOlder();
  c.S.current = 222;                     // 请求在飞时切到 B 群
  release({ items: [older] });
  await running;
  assert.strictEqual(c.prepended.length, 0, "A 群的旧消息不能追加进 B 群");
  assert.strictEqual(c.S.items.length, 1);
  assert.strictEqual(c.S.loading, false, "丢弃后必须复位 loading");
});

test("loadOlder：同群正常追加", async () => {
  const c = makeCtx({ fns: ["scopeQS", "loadOlder"] });
  const a = item(111, 100), older = item(111, 90);
  c.S.items = [a];
  c.S.mids = new Set([String(a.mid)]);
  c.answers.push({ items: [older] });
  await c.loadOlder();
  assert.strictEqual(c.prepended.length, 1);
  assert.strictEqual(c.S.items.length, 2);
});

test("readPositionsByGid：中途只认完整露出的消息；贴近底部时整屏算已读", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid"] });
  const a = item(111, 100), b = item(111, 200), d = item(111, 300);
  c.S.items = [a, b, d];
  // a 完整露出；b 只在底部露出上半截（bottom 超出视口 600）；d 有 700px 高、比一屏还高
  const rects = new Map([
    [a.mid, { top: 100, bottom: 220 }],
    [b.mid, { top: 240, bottom: 720 }],
    [d.mid, { top: -200, bottom: 640 }],
  ]);
  c.pillNode = (mid) => ({ getBoundingClientRect: () => rects.get(String(mid)) });
  // ① 停在历史中间（离底部还远）：只有完整露出的那些能推进水位，b、d 都被切着
  c.nearBottom = () => false;
  assert.strictEqual(c.readPositionsByGid().get(111), a.ts,
    "中途只有完整露出的那条能推进水位（b、d 都还被切着）");
  // ② 已经在底部附近：这一屏就是看完了，最后一条被输入框切掉一截也算已读
  c.nearBottom = () => true;
  assert.strictEqual(c.readPositionsByGid().get(111), d.ts,
    "贴底时整屏算已读，水位要推到最新一条");
});

test("切回前台：长列表每轮只扫描一次，缺失节点不触发逐条查询", async () => {
  const c = makeCtx({ fns: ["pillNode", "readPositionsByGid"] });
  c.nearBottom = () => true;
  c.S.items = Array.from({length: 6000}, (_, i) => item(111, i + 1));
  let scans = 0;
  c.listEl.querySelector = () => { throw new Error("逐条查询"); };
  c.listEl.querySelectorAll = () => {
    scans++;
    return c.S.items.slice(0, -scans).map(m => ({
      dataset: { mid: String(m.mid) },
      getBoundingClientRect: () => ({ bottom: 100, width: 40, height: 20 }),
    }));
  };
  assert.strictEqual(c.readPositionsByGid().get(111), 5999);
  assert.strictEqual(c.readPositionsByGid().get(111), 5998);
  assert.strictEqual(scans, 2);
});

test("readPositionsByGid：布局未完成的普通消息不能被当成隐藏消息", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid"] });
  c.nearBottom = () => true;
  const a = item(111, 100), b = item(111, 200);
  c.S.items = [a, b];
  for (const rects of [[], [{}]]) {
    c.pillNode = mid => String(mid) === String(a.mid)
      ? { getClientRects: () => rects, getBoundingClientRect: () => ({ width: 0, height: 0 }) }
      : { classList: { contains: k => k === "notice-hidden" } };
    assert.strictEqual(c.readPositionsByGid().has(111), false);
  }
});

test("readPositionsByGid：隐藏消息（打招呼 / 反诈 / 黑名单 drop）默认算已读", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid"] });
  c.nearBottom = () => false;
  const a = item(111, 100), b = item(111, 200), d = item(111, 300);
  const node = (bottom, cls) => ({
    classList: { contains: (k) => (cls || []).includes(k) },
    getClientRects: () => [{ width: 10, height: 10 }],
    getBoundingClientRect: () => ({ top: 0, bottom: bottom, width: 300, height: bottom }),
  });
  // ① 尾部成片的隐藏消息（打招呼折叠 / 防诈提醒）：前面都读到了，水位也要跟进，
  //    否则角标永远挂着 1（用户 2026-12 反馈）
  c.S.items = [a, b, d];
  c.pillNode = (mid) => ({ [a.mid]: node(200), [b.mid]: node(0, ["compact-hidden"]),
                           [d.mid]: node(0, ["notice-hidden"]) })[String(mid)];
  assert.strictEqual(c.readPositionsByGid().get(111), d.ts, "隐藏的尾部消息要算已读");

  // ② 隐藏消息夹在已读与未读之间：可以推进到它，但不能越过后面没看过的可见消息
  const e = item(111, 400);
  c.S.items = [a, b, e];
  c.pillNode = (mid) => ({ [a.mid]: node(200), [b.mid]: node(0, ["compact-hidden"]),
                           [e.mid]: node(700) })[String(mid)];
  assert.strictEqual(c.readPositionsByGid().get(111), b.ts,
    "隐藏消息后面还有没读到的可见消息时，水位只到隐藏的那条");

  // ③ 更靠后的隐藏消息不能替前面没看过的可见消息「补读」
  const h = item(111, 500);
  c.S.items = [a, e, h];
  c.pillNode = (mid) => ({ [a.mid]: node(200), [e.mid]: node(700),
                           [h.mid]: node(0, ["compact-hidden"]) })[String(mid)];
  assert.strictEqual(c.readPositionsByGid().get(111), a.ts,
    "前面还有没看过的可见消息，隐藏消息不能把水位推过去");

  // ④ 黑名单 drop：渲染前就被剔除（查不到节点），同样不该挂住未读
  const f = item(111, 600);
  c.blkDropped = (m) => Number(m.ts) === 600;
  c.S.items = [a, b, f];
  c.pillNode = (mid) => ({ [a.mid]: node(200), [b.mid]: node(0, ["compact-hidden"]) })[String(mid)];
  assert.strictEqual(c.readPositionsByGid().get(111), f.ts, "被 drop 的消息按隐藏处理");

  // ⑤ 合并视图：A 群尾部是隐藏消息、B 群还有没看过的 → 只推进 A
  c.blkDropped = () => false;
  const a1 = item(111, 10), ah = item(111, 20), b1 = item(222, 30);
  c.S.merge = true;
  c.S.items = [a1, ah, b1];
  c.pillNode = (mid) => ({ [a1.mid]: node(200), [ah.mid]: node(0, ["compact-hidden"]),
                           [b1.mid]: node(700) })[String(mid)];
  const pos = c.readPositionsByGid();
  assert.strictEqual(pos.get(111), 20, "A 群的隐藏消息算已读");
  assert.strictEqual(pos.get(222), undefined, "B 群没看到的消息不算已读");
});

test("doMarkRead：已读结果按发起请求时的群写回", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid", "doMarkRead", "applyUnreadRead"] });
  c.S.current = 111;
  const a = item(111, 100), b = item(111, 200);
  c.S.items = [a, b];
  c.S.mids = new Set([a.mid, b.mid].map(String));
  c.nearBottom = () => true;
  const rects = new Map([[a.mid, { top: 100, bottom: 220 }], [b.mid, { top: 240, bottom: 520 }]]);
  c.pillNode = (mid) => ({ getBoundingClientRect: () => rects.get(String(mid)) });
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.doMarkRead();
  c.S.current = 222;                     // 请求在飞时切群
  release({ ts: 250 });
  await running;
  assert.strictEqual(c.S.read[111], 250, "A 群的已读水位要记在 A 群");
  assert.strictEqual(c.S.read[222], undefined, "不能覆盖 B 群的页面状态");
  const body = JSON.parse(c.requests[0].opts.body);
  assert.strictEqual(body.gid, 111);
  assert.strictEqual(body.ts, 200);
});

test("doMarkRead：合并视图停在上方时按各群实际浏览位置推进", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid", "doMarkRead", "applyUnreadRead"] });
  c.S.merge = true;
  c.S.current = 111;
  const a1 = item(111, 10), a2 = item(111, 20), a3 = item(111, 30);
  const b1 = item(222, 100), b2 = item(222, 200);
  c.S.items = [a1, a2, a3, b1, b2];
  c.S.mids = new Set(c.S.items.map((m) => String(m.mid)));
  c.nearBottom = () => false;            // 用户停在上方（视口下沿 600）
  // 下边框完整进视口才算：a3(700)、b2(900) 还在视口下方，只有 a2(200)/b1(150) 算看过
  const bottoms = new Map([[a1.mid, 60], [a2.mid, 200], [a3.mid, 700],
                           [b1.mid, 150], [b2.mid, 900]]);
  c.pillNode = (mid) => ({ getBoundingClientRect: () => ({ top: 0, bottom: bottoms.get(String(mid)) }) });
  c.answers.push({ ts: 20 }, { ts: 100 });
  await c.doMarkRead();
  const byGid = {};
  c.requests.forEach((r) => { const b = JSON.parse(r.opts.body); byGid[b.gid] = b.ts; });
  assert.strictEqual(byGid[111], 20, "应按看过的 20 推进，而不是列表末尾的 30");
  assert.strictEqual(byGid[222], 100, "应按看过的 100 推进，而不是列表末尾的 200");
});

test("gapSync：积压超过单页时继续补载，第二页带 after_id", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  const page1 = [], page2 = [];
  for (let i = 0; i < 300; i++) page1.push(item(111, 1001 + i));
  for (let i = 0; i < 40; i++) page2.push(item(111, 2001 + i));
  c.answers.push({ items: page1 }, { items: page2 });
  await c.gapSync();
  assert.strictEqual(c.requests.length, 2, "300 条拉满后必须再拉一页");
  assert.ok(/after_id=\d+/.test(c.requests[1].url), "第二页必须带 after_id 游标");
  assert.strictEqual(c.appended.length, 340);
  assert.strictEqual(c.S.items.length, 341);
});

test("gapSync：切群后迟到的响应整批丢弃", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.gapSync();
  c.S.current = 222;
  release({ items: [item(111, 1001)] });
  await running;
  assert.strictEqual(c.appended.length, 0, "A 群消息不能塞进 B 群视图");
  assert.strictEqual(c.S.items.length, 1);
});

test("gapSync：合并视图里任一 gid 变化都算换视图", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.gapSync();
  c.S.mergeGids = [111, 333];            // 合并的另一半换了
  release({ items: [item(111, 1001)] });
  await running;
  assert.strictEqual(c.appended.length, 0);
});

test("loadNewer：最后一页为空时无需二次滚动，离开底部则保留上下文", async () => {
  for (const atBottom of [true, false]) {
    const c = makeCtx({ fns: ["scopeQS", "loadNewer", "exitCtxToLive"] });
    c.S.mode = "context";
    c.S.items = [item(111, 100)];
    c.nearBottom = () => atBottom;
    c.hideBanner = () => {};
    let marked = 0;
    c.scheduleMarkRead = () => { marked++; };
    c.answers.push({ items: [] });
    await c.loadNewer();
    assert.strictEqual(c.S.mode, atBottom ? "live" : "context");
    assert.strictEqual(marked, atBottom ? 1 : 0);
  }
});

test("loadNewer：上下文模式带 after_id 续载", async () => {
  const c = makeCtx({ fns: ["scopeQS", "loadNewer"] });
  c.S.mode = "context";
  const a = item(111, 100);
  c.S.items = [a];
  c.S.mids = new Set([String(a.mid)]);
  c.answers.push({ items: [] });
  await c.loadNewer();
  assert.ok(c.requests[0].url.indexOf("after_id=" + a.id) >= 0,
            "只用 after_ts 会在同毫秒消息上原地打转");
});


// resyncWindow 现在复用「按锚点重建」的 helper（captureViewAnchor / restoreViewAnchor /
// renderKeepPosition），vm 里必须一起抽出来：漏了不会报错，ReferenceError 会被它自己的
// try/catch 吞掉，表现成「一条都没补进来」。
const RESYNC_FNS = ["scopeQS", "cmpTsId", "captureViewAnchor", "restoreViewAnchor",
                    "renderKeepPosition", "resyncWindow"];

test("resyncWindow：补进窗口内部的消息（第 1、3 条之间补第 2 条）", async () => {
  const c = makeCtx({ fns: RESYNC_FNS });
  const m1 = item(111, 100), m3 = item(111, 300), m2 = item(111, 200);
  c.S.items = [m1, m3];
  c.S.mids = new Set([String(m1.mid), String(m3.mid)]);
  c.answers.push({ items: [m1, m2, m3] });
  const n = await c.resyncWindow();
  assert.strictEqual(n, 1, "窗口内部缺的 1 条要补进来");
  assert.deepStrictEqual(c.S.items.map((m) => m.ts), [100, 200, 300],
                         "补进来的消息要按时间插到中间，不能推到末尾");
  assert.strictEqual(c.rendered, 1, "补洞后要重渲染");
});

test("resyncWindow：期间切群则整批丢弃", async () => {
  const c = makeCtx({ fns: RESYNC_FNS });
  const m1 = item(111, 100), m3 = item(111, 300);
  c.S.items = [m1];
  c.S.mids = new Set([String(m1.mid)]);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.resyncWindow();
  c.S.current = 222;
  release({ items: [m1, m3] });
  await running;
  assert.strictEqual(c.S.items.length, 1);
  assert.strictEqual(c.rendered, 0);
});

test("syncToastText：partial 不能显示成「已补齐」", async () => {
  const c = makeCtx({ fns: ["syncToastText"] });
  const ok = c.syncToastText({ auto: true, new: 12, status: "ok" });
  const partial = c.syncToastText({ auto: true, new: 12, status: "partial" });
  assert.strictEqual(ok, "已自动补齐 12 条消息");
  assert.ok(partial.indexOf("还没补完") >= 0, partial);
  assert.strictEqual(c.syncToastText({ auto: true, new: 0, status: "ok" }), "");
});


test("resyncWindow：窗口 400 条时也能补到 300 条之外的空洞", async () => {
  const c = makeCtx({ fns: RESYNC_FNS });
  const all = [];
  for (let ts = 1001; ts <= 1400; ts++) all.push(item(111, ts));
  const hole = all.find((m) => m.ts === 1100);
  c.S.items = all.filter((m) => m !== hole);          // 页面有 399 条，缺 ts=1100
  c.S.mids = new Set(c.S.items.map((m) => String(m.mid)));
  const page1 = all.filter((m) => m.ts >= 1101);      // 最新 300 条
  const page2 = all.filter((m) => m.ts >= 1002 && m.ts <= 1100);   // 再往回 99 条（含空洞）
  c.answers.push({ items: page1 }, { items: page2 });
  const n = await c.resyncWindow();
  assert.strictEqual(n, 1, "300 条之外的空洞也要补进来");
  assert.strictEqual(c.requests.length, 2, "400 条的窗口必须翻两页");
  assert.ok(/before_ts=/.test(c.requests[1].url), "第二页要带 before_ts 游标");
  assert.deepStrictEqual(c.S.items.map((m) => m.ts),
                         Array.from({ length: 400 }, (_, i) => 1001 + i));
});


test("resyncWindow：窗口开头补入 2 条（与最早一条同毫秒）也要补齐", async () => {
  const c = makeCtx({ fns: RESYNC_FNS });
  const all = [];
  for (let ts = 1001; ts <= 1400; ts++) all.push(item(111, ts));
  c.S.items = all.slice();
  c.S.mids = new Set(c.S.items.map((m) => String(m.mid)));
  const anchor = all[0];
  const newest = all[all.length - 1];
  // 数据库在窗口开头又补进 2 条（与锚点同毫秒、id 更大）
  const extra = [item(111, 1001), item(111, 1001)];
  const db = all.concat(extra);
  // 复现旧实现的问题：按「条数」拉最新 400 条只看到其中 1 条
  //（2 条都挤在窗口开头，窗口整体上移把较老的那条挤出范围）
  const newest400 = pageOf(db, 1e15, 1e15, 400);
  const seenByCount = newest400.filter((m) => !c.S.mids.has(String(m.mid))).length;
  assert.strictEqual(seenByCount, 1, "夹具自检：按条数只能看到 1 条（这就是旧 bug）");
  const p1 = pageOf(db, newest.ts, newest.id, 300);
  const p2 = pageOf(db, p1[0].ts, p1[0].id, 220);
  c.answers.push({ items: p1 }, { items: p2 });
  const n = await c.resyncWindow();
  assert.strictEqual(n, 2, "两条都要补进来");
  assert.strictEqual(c.S.items.length, 402);
  assert.strictEqual(c.S.items[0], anchor, "锚点仍在最前");
  assert.deepStrictEqual([c.S.items[1], c.S.items[2]], [extra[0], extra[1]]);
  assert.strictEqual(c.S.items[2].ts, 1001);
});


test("gapSync：采集期间实时推送推来同一批消息，不能重复上屏", async () => {
  const c = makeCtx({ fns: ["scopeQS", "gapSync"] });
  const base = item(111, 1000);
  c.S.items = [base];
  c.S.mids = new Set([String(base.mid)]);
  const page1 = [];
  for (let i = 0; i < 300; i++) page1.push(item(111, 1001 + i));
  const page2 = [item(111, 1500)];
  let release;
  c.answers.push({ items: page1 });
  c.answers.push(new Promise((r) => { release = r; }));
  const running = c.gapSync();
  // 让第一页先收完、进入第二页等待
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  // 实时通道把第一页里的一条推上屏（模拟 handleEvent("messages")）
  const dup = page1[99];
  c.S.mids.add(String(dup.mid));
  c.S.items.push(dup);
  release({ items: page2 });
  await running;
  const mids = c.S.items.map((m) => String(m.mid));
  assert.strictEqual(new Set(mids).size, mids.length, "同一条消息不能进列表两次");
  assert.strictEqual(mids.length, 302);
});

test("applyUnreadRead：按真正读过的条数递减，不清零", async () => {
  const c = makeCtx({ fns: ["applyUnreadRead"] });
  const g = { gid: 111, unread: 7 };
  c.groupById = (gid) => (Number(gid) === 111 ? g : null);
  c.applyUnreadRead(111, 1);
  assert.strictEqual(g.unread, 6);
  c.applyUnreadRead(111, 99);
  assert.strictEqual(g.unread, 0, "减到 0 为止");
});

test("read 事件只在读到该群最新一条时清角标", async () => {
  const c = makeCtx({ fns: ["readEventClearsBadge"] });
  const g = { gid: 111, unread: 7, last_ts: 1000 };
  assert.strictEqual(c.readEventClearsBadge(g, 999), false,
    "只读到中间、下面还有未读时不能清零");
  assert.strictEqual(c.readEventClearsBadge(g, 1000), true,
    "读到当前最新一条才清零");
  assert.strictEqual(c.readEventClearsBadge(null, 1000), false);
  assert.strictEqual(c.readEventClearsBadge({ gid: 111, unread: 7 }, 0), true,
    "没有 last_ts 的空群按已清处理");
});

test("doMarkRead：2 条只读了第 1 条 → 徽标剩 1（不能清零）", async () => {
  const c = makeCtx({ fns: ["readPositionsByGid", "doMarkRead", "applyUnreadRead"] });
  const a = item(111, 100), b = item(111, 200);
  c.S.items = [a, b];
  c.S.mids = new Set([a.mid, b.mid].map(String));
  c.S.current = 111;
  c.S.read = { 111: 0 };
  c.nearBottom = () => false;
  c.pillNode = (mid) => ({
    // 第一条完整露出（bottom 200），第二条被视口下沿切着（bottom 700 > 600）
    getBoundingClientRect: () => ({ top: 0, bottom: String(mid) === String(a.mid) ? 200 : 700 }),
  });
  const g = { gid: 111, unread: 2 };
  c.groupById = (gid) => (Number(gid) === 111 ? g : null);
  c.answers.push({ ts: 100 });
  await c.doMarkRead();
  assert.strictEqual(c.S.read[111], 100, "已读水位停在第一条");
  assert.strictEqual(g.unread, 1, "只读了 2 条里的第 1 条 → 还剩 1 条未读");
});

test("mgSummarySeq：汇总条排序键取组内第一条消息（不是被折叠的打招呼）", async () => {
  const c = makeCtx({ fns: ["mgSummarySeq"] });
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  const msg = (ts, cls) => ({
    dataset: { ts: String(ts) },
    classList: { contains: (x) => x === cls },
  });
  const run = (firstTs, secondTs) => {
    const msgs = [msg(firstTs, "msg")];
    if (secondTs) msgs.push(msg(secondTs, "msg"));
    return {
      classList: { contains: (x) => x === "msg-run" },
      querySelector: (sel) => (sel === ".msg" ? msgs[0] : null),
    };
  };
  const summary = (ts, next) => ({
    getClientRects: () => [{}],
    dataset: { ts: String(ts) },
    nextElementSibling: next || null,
    closest: () => ({ dataset: { gid: "111" } }),
  });
  const s1 = summary(1600, run(1000, 1600));   // 组首 1000，被折叠的打招呼 1600
  const s2 = summary(2500, msg(2000, "msg"));  // 裸消息（无 .msg-run）
  const s3 = summary(3000, null);              // 没有后继 → 退回 dataset.ts
  c.listEl = {
    classList: { contains: (x) => x === "merged-cols" },
    querySelectorAll: (sel) => (sel === ".compact-summary" ? [s1, s2, s3] : []),
  };
  const out = c.mgSummarySeq();
  assert.strictEqual(out.length, 3);
  assert.strictEqual(out[0].ts, 1000, "汇总条必须排在组首之前，否则 margin 会把整组顶下去");
  assert.strictEqual(out[1].ts, 2000);
  assert.strictEqual(out[2].ts, 3000);
});

test("mgSummarySeq：相邻汇总条不打断，找真正的组首（同锚点多条排序稳定）", () => {
  const c = makeCtx({ fns: ["mgSummarySeq", "mgSortKey", "mgCmp", "mgOrdOf", "mgIdOf", "mgMidOf"] });
  c.S.merge = true;
  c.S.mergeGids = [111, 222];
  const head = { dataset: { ts: "2000", mid: "g-head" }, classList: { contains: (x) => x === "msg" } };
  const sum = (next) => ({
    getClientRects: () => [{}],
    dataset: { ts: "9999" },     // 汇总条自己的 ts 是被折叠的招呼：排序键不能取它
    classList: { contains: (x) => x === "compact-summary" },
    nextElementSibling: next,
    closest: () => ({ dataset: { gid: "111" } }),
  });
  const s2 = sum(head), s1 = sum(s2);      // 同一个组首前连着两条汇总条
  c.listEl = {
    classList: { contains: (x) => x === "merged-cols" },
    querySelectorAll: (sel) => (sel === ".compact-summary" ? [s1, s2] : []),
  };
  const out = c.mgSummarySeq();
  assert.strictEqual(out.length, 2);
  out.forEach((r) => {
    assert.ok(r.before, "必须绑定到实际组首（要跳过相邻的汇总条）");
    assert.strictEqual(r.before.ts, 2000);
    assert.strictEqual(r.before.mid, "g-head");
  });
  assert.ok(c.mgCmp(out[0], out[1]) < 0, "同锚点的多条汇总条要按 DOM 先后稳定排序");
  assert.ok(c.mgCmp(out[1], out[0]) > 0);
});

test("appendMergeCols：纯尾追加时定位序列只登记一次（不重复）", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const d1 = mmsg(111, T, "d1");
  seedMerge(c, [d1]);
  const d2 = mmsg(111, T + 1000, "d2"), d3 = mmsg(111, T + 2000, "d3");
  c.S.items = [d1, d2, d3];
  const ret = c.appendMergeCols([d2, d3]);
  assert.strictEqual(ret, false, "纯尾追加返回 false（调用方自己回填滚动）");
  const nodes = c.S.mgSeq.map((s) => s && s.node);
  assert.strictEqual(new Set(nodes).size, nodes.length, "同一个节点不能重复登记进 S.mgSeq");
  assert.deepStrictEqual(c.S.mgSeq.filter((s) => !s.isSep).map((s) => String(s.m.mid)).sort(),
                         ["d1", "d2", "d3"], "S.mgSeq 里每条消息恰好一次");
  const placed = c.placed[c.placed.length - 1];
  const pn = placed.map((s) => s.node);
  assert.strictEqual(new Set(pn).size, pn.length, "本轮布局序列里也不能重复");
});

test("applyQuoteOrigin：补作者行后显式重排（后台页 RO 不回调也能修正）", async () => {
  const c = makeCtx({ fns: ["applyQuoteOrigin"] });
  c.S.merge = true;
  const text = { kind: "q-text" };
  const btn = { dataset: { qtext: "被引用的文字" }, title: "", classList: { toggle() {} } };
  const body = {
    author: null,
    inserted: null,
    querySelector(sel) {
      if (sel === ":scope > .q-author") return this.author;
      if (sel === ":scope > .q-text") return text;
      if (sel === ":scope > .q-jump") return btn;
      return null;
    },
    insertBefore(node, ref) {
      this.author = node;
      this.inserted = { node, ref };
    },
  };
  const block = {
    classList: { add() {} },
    querySelector: (sel) => (sel === ":scope > .q-body" ? body : null),
  };
  c.document = { querySelectorAll: () => [block] };
  c.CSS = { escape: (s) => String(s) };
  c.listEl = { contains: () => true, classList: { contains: () => true } };
  c.el = (tag, cls) => ({ tag, cls, textContent: "", title: "", classList: { add() {} } });
  c.settleCalls = [];
  c.scheduleMgSettle = (ms) => c.settleCalls.push(ms);

  c.applyQuoteOrigin("q1", { sender_name: "张三" });
  assert.ok(body.inserted, "作者行应插入 .q-body");
  assert.strictEqual(body.inserted.ref, text, "作者行插在引用正文之前");
  assert.strictEqual(body.inserted.node.textContent, "张三：");
  assert.deepStrictEqual(c.settleCalls, [160], "高度变了必须显式重排");

  // 已补过作者：不再重复插入，也不再排一次
  c.applyQuoteOrigin("q1", { sender_name: "张三" });
  assert.deepStrictEqual(c.settleCalls, [160]);

  // 查不到原消息：不插行，不触发重排
  body.author = null;
  c.applyQuoteOrigin("q2", null);
  assert.deepStrictEqual(c.settleCalls, [160]);
});

// ── 合并视图增量渲染测试夹具（极简 DOM）──────────────────
// appendMergeCols / mgAppendNewNodes 直接操作 DOM，这里用只支持测试所需选择器的
// 假节点跑真实代码；布局/分组/折叠用桩，只验证「序列与节点是否一致」。
class FakeEl {
  constructor(tag, cls) {
    this.tagName = String(tag || "div").toUpperCase();
    this._cls = String(cls || "").split(/\s+/).filter(Boolean);
    this.children = [];
    this.parentNode = null;
    this.dataset = {};
    this.style = {};
    this._text = "";
  }
  get className() { return this._cls.join(" "); }
  set className(v) { this._cls = String(v || "").split(/\s+/).filter(Boolean); }
  get classList() {
    const self = this;
    return {
      contains: (c) => self._cls.includes(c),
      add: (...cs) => { cs.forEach((c) => { if (!self._cls.includes(c)) self._cls.push(c); }); },
      remove: (...cs) => { self._cls = self._cls.filter((c) => !cs.includes(c)); },
      toggle: (c, on) => {
        const want = on === undefined ? !self._cls.includes(c) : !!on;
        if (want) { if (!self._cls.includes(c)) self._cls.push(c); }
        else self._cls = self._cls.filter((x) => x !== c);
        return want;
      },
    };
  }
  appendChild(n) {
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this; this.children.push(n); return n;
  }
  insertBefore(n, ref) {
    if (!ref) return this.appendChild(n);
    const i = this.children.indexOf(ref);
    if (i < 0) return this.appendChild(n);
    if (n.parentNode) n.parentNode.removeChild(n);
    n.parentNode = this; this.children.splice(i, 0, n); return n;
  }
  removeChild(n) { const i = this.children.indexOf(n); if (i >= 0) this.children.splice(i, 1); n.parentNode = null; return n; }
  remove() { if (this.parentNode) this.parentNode.removeChild(this); }
  get firstChild() { return this.children[0] || null; }
  get lastElementChild() { return this.children[this.children.length - 1] || null; }
  get nextElementSibling() {
    const p = this.parentNode; if (!p) return null;
    return p.children[p.children.indexOf(this) + 1] || null;
  }
  get previousElementSibling() {
    const p = this.parentNode; if (!p) return null;
    const i = p.children.indexOf(this); return i > 0 ? p.children[i - 1] : null;
  }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  // 夹具没有真实的 document：定位代码里的 isConnected 一律当作“仍在文档里”。
  // （真实 DOM 下“剪掉 detached 记录”的行为由 tests/merge_layout.browser.test.js 覆盖）
  get isConnected() { return true; }
  getClientRects() { return [{}]; }
  getBoundingClientRect() { return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 }; }
  matches(sel) {
    return sel.split(",").some((chain) => {
      const parts = chain.trim().split(/\s+/);
      if (!matchPart(this, parts[parts.length - 1])) return false;
      let i = parts.length - 2, n = this.parentNode;
      while (i >= 0 && n) { if (matchPart(n, parts[i])) i--; n = n.parentNode; }
      return i < 0;
    });
  }
  closest(sel) {
    let n = this;
    while (n) { if (n.matches(sel)) return n; n = n.parentNode; }
    return null;
  }
  querySelectorAll(sel) { return collect(this, sel); }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}
function matchPart(node, part) {
  const m = /^([a-zA-Z]*)(.*)$/.exec(part || "");
  if (!m) return false;
  if (m[1] && node.tagName !== m[1].toUpperCase()) return false;
  const re = /\.([\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'))?\]/g;
  let r;
  while ((r = re.exec(m[2] || ""))) {
    if (r[1]) { if (!node.classList.contains(r[1])) return false; }
    else {
      const k = String(r[2]).replace(/^data-/, ""), v = r[3] !== undefined ? r[3] : r[4];
      if (v === undefined) { if (!(k in node.dataset)) return false; }
      else if (String(node.dataset[k]) !== v) return false;
    }
  }
  return true;
}
function collect(root, sel) {
  const chains = sel.split(",").map((s) => s.trim().split(/\s+/));
  const out = [];
  const walk = (n) => {
    n.children.forEach((c) => {
      const hit = chains.some((ch) => {
        if (!matchPart(c, ch[ch.length - 1])) return false;
        let i = ch.length - 2, up = c.parentNode;
        while (i >= 0 && up) { if (matchPart(up, ch[i])) i--; up = up.parentNode; }
        return i < 0;
      });
      if (hit && !out.includes(c)) out.push(c);
      walk(c);
    });
  };
  walk(root);
  return out;
}

function mmsg(gid, ts, mid, sender) {
  return { gid, ts, mid, id: ts, sender_id: sender || 7, sender_name: "S" + (sender || 7), text: mid, kind: "text" };
}

function makeMergeCtx() {
  const base = {
    S: {
      merge: true, mergeGids: [111, 222], current: 111, mode: "live", loading: false,
      items: [], mids: new Set(), follow: false,
      mgBottom: {}, mgDay: {}, mgLast: {}, mgLastReal: {}, mgSysSince: {}, mgSinceOther: {},
      mgSeq: [], mgLastTop: 0, mgLastBottom: 0, mgLastGid: null,
    },
    listEl: new FakeEl("div", "merged-cols"),
    sc: { scrollTop: 0, scrollHeight: 1000, getBoundingClientRect: () => ({ top: 0, bottom: 600 }) },
    blkDropped: () => false,
    window: {},
    // 已读空隙 .seen-gap 的同步/序列（这些用例不测它；真实几何由 merge_layout.browser 覆盖）
    seenRead: null,
    mgSyncSeenGaps: () => 0,
    mgSeenGapSeq: () => [],
    placed: [], settleMs: [], renderCalls: 0, lateMids: [], mgRelocN: 0,
    el: (tag, cls, html) => { const e = new FakeEl(tag, cls); if (html != null) e._text = String(html); return e; },
    renderMsg: (m, first) => {
      const n = new FakeEl("div", "msg");
      n.dataset.mid = String(m.mid); n.dataset.ts = String(m.ts);
      n.dataset.gfirst = first ? "1" : "0"; n.dataset.sid = String(m.sender_id || 0);
      return n;
    },
    runEl: (m, cont) => new FakeEl("div", cont ? "msg-run cont" : "msg-run"),
    esc: (s) => String(s == null ? "" : s),
    fmtDay: (ts) => "DAY" + new Date(ts).toDateString(),
    nearBottom: () => true,
    applyCompaction: () => {},
    syncTailHeads: () => {},
    mgApplyGrouping: () => 0,
    mgRefreshTailState: () => {},
    mgInsertLate: (m) => {
      const col = base.col(m.gid);
      const boxes = col.querySelectorAll(".mg-day");
      const box = boxes[boxes.length - 1];
      const node = base.renderMsg(m, false);
      let ref = null;
      const walk = (n) => {
        n.children.forEach((c) => {
          if (!ref && c.classList.contains("msg") && Number(c.dataset.ts) > Number(m.ts)) ref = c;
          walk(c);
        });
      };
      if (box) { walk(box); }
      if (ref) ref.parentNode.insertBefore(node, ref);
      else if (box) box.appendChild(node);
      base.S.mgSeq.push({
        node, m, prev: base.S.mgLast[m.gid] || null, gid: Number(m.gid),
        ord: base.S.mergeGids.findIndex((x) => Number(x) === Number(m.gid)), ts: Number(m.ts),
      });
      base.lateMids.push(String(m.mid));
      return true;
    },
    mgPlaceAndRegroup: (seq) => {
      base.placed.push(seq.slice());
      return { bottoms: {}, lastTop: 0, lastBottom: 0, lastGid: null };
    },
    hookMgImages: () => {},
    scheduleMgSettle: (ms) => base.settleMs.push(ms || 0),
    mgObserveAll: () => {},
    scheduleSticky: () => {},
    scheduleSeenMark: () => {},
    renderMergeCols: () => { base.renderCalls += 1; },
    msgOfNode: (node) => base.S.items.find((m) => String(m.mid) === String(node.dataset.mid)) || null,
    mgLastUserInput: 0,
    CSS: { escape: (s) => String(s) },
    console,
  };
  const head = new FakeEl("div", "mg-head");
  [111, 222].forEach((g) => {
    const h = new FakeEl("div", "mg-h");
    const cnt = new FakeEl("span", "cnt");
    cnt.dataset.g = String(g);
    h.appendChild(cnt); head.appendChild(h);
  });
  base.listEl.appendChild(head);
  const body = new FakeEl("div", "mg-body");
  base.listEl.appendChild(body);
  const cols = {};
  [111, 222].forEach((g) => {
    const c = new FakeEl("div", "mg-col");
    c.dataset.gid = String(g);
    body.appendChild(c); cols[g] = c;
  });
  base.col = (g) => cols[Number(g)];
  const ctx = vm.createContext(base);
  ["pad", "dayKey", "dayStartMs", "sameGroup", "isSysKind", "lastRunEl", "mgBuildOrd",
   "mgOrdOf", "mgIdOf", "mgMidOf", "mgSortKey", "mgCmp", "mgSummaryNodes", "mgSummarySeq",
   "mgSeqPrune", "mgRelocateAll", "mgLedgerStale", "mgAppendNewNodes", "plainTail", "appendMergeCols"]
    .forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

function seedMerge(c, list) {
  const col = c.col(111);
  const dayBox = new FakeEl("div", "mg-day");
  const sep = new FakeEl("div", "mg-dsep");
  dayBox.appendChild(sep);
  const run = new FakeEl("div", "msg-run");
  dayBox.appendChild(run);
  const recs = [];
  let prev = null;
  list.forEach((m) => {
    const node = c.renderMsg(m, prev === null);
    run.appendChild(node);
    recs.push({ node, m, prev, gid: 111, ord: 0, ts: Number(m.ts) });
    prev = m;
  });
  col.appendChild(dayBox);
  c.S.items = list.slice();
  c.S.mids = new Set(list.map((m) => String(m.mid)));
  c.S.mgSeq = [{ node: sep, isSep: true, gid: 111, ord: 0, ts: c.dayStartMs(list[0].ts) }].concat(recs);
  const last = list[list.length - 1];
  c.S.mgLast = { 111: last };
  c.S.mgDay = { 111: c.dayKey(last.ts) };
  c.S.mgLastReal = { 111: last };
  c.S.mgSysSince = { 111: false };
  c.S.mgSinceOther = { 111: false, 222: false };
  // 假节点量出来的底边恒为 0：账本也记 0，否则 mgLedgerStale 会把每次追加都判成“脏几何”
  c.S.mgBottom = { 111: 0 };
  return { dayBox, run, sep };
}

test("appendMergeCols：同批迟到+新消息全部并入 S.mgSeq，各 mid 恰好一次", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const a1 = mmsg(111, T, "a1"), a2 = mmsg(111, T + 1000, "a2");
  seedMerge(c, [a1, a2]);
  const late = mmsg(111, T - 500, "a0"), fresh = mmsg(111, T + 2000, "a3");
  c.S.items = [a1, a2, late, fresh];      // 调用方（appendItems）已经把整批并入 S.items
  const ret = c.appendMergeCols([late, fresh]);
  assert.strictEqual(ret, true, "迟到分支处理完返回 true（调用方不要再回填滚动）");
  const domMsgs = c.listEl.querySelectorAll(".msg");
  assert.deepStrictEqual(domMsgs.map((n) => n.dataset.mid).sort(), ["a0", "a1", "a2", "a3"],
                         "DOM 里每个 mid 恰好一次");
  assert.deepStrictEqual(c.S.items.map((m) => String(m.mid)).sort(), ["a0", "a1", "a2", "a3"],
                         "S.items 里每个 mid 恰好一次");
  const seqMsgs = c.S.mgSeq.filter((s) => !s.isSep);
  // 迟到分支现在整表重建定位序列（数组由 vm 内生成）：摊回本 realm 再比，
  // 否则 deepStrictEqual 会因为跨 realm 的原型差异报“结构相同但不是同一个引用”
  assert.deepStrictEqual([...seqMsgs.map((s) => String(s.m.mid)).sort()], ["a0", "a1", "a2", "a3"],
                         "新消息的定位记录必须并入 S.mgSeq");
  seqMsgs.forEach((s) => assert.ok(domMsgs.includes(s.node), "序列节点必须就是 DOM 节点（复用）"));
  const placed = c.placed[c.placed.length - 1];
  assert.deepStrictEqual([...placed.filter((s) => !s.isSep).map((s) => String(s.m.mid)).sort()],
                         ["a0", "a1", "a2", "a3"], "本轮布局必须拿到全部 4 条");
});

test("appendMergeCols：底部查看时迟到历史批次继续贴底，不会被锚点带到别处", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const a1 = mmsg(111, T, "b1"), a2 = mmsg(111, T + 1000, "b2"), a0 = mmsg(111, T - 500, "b0");
  seedMerge(c, [a1, a2]);
  c.S.follow = false;                  // 默认不自动跟读
  c.S.userAwayBottom = false;
  c.nearBottom = () => true;           // 用户/首屏就在底部
  c.sc.scrollTop = 100; c.sc.scrollHeight = 1400;
  c.S.items = [a0, a1, a2];
  const ret = c.appendMergeCols([a0]);
  assert.strictEqual(ret, true, "迟到历史批次应走迟到分支");
  assert.strictEqual(c.sc.scrollTop, c.sc.scrollHeight,
                     "在底部时补入更早历史必须继续贴底，不能按视口顶部锚点把另一栏顶走");
});

test("appendMergeCols：迟到+新消息跨天补日期分隔，折叠汇总条只进序列一次", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const DAY = 24 * 3600 * 1000;
  const b1 = mmsg(111, T, "b1"), b2 = mmsg(111, T + 1000, "b2");
  const seeded = seedMerge(c, [b1, b2]);
  const summary = new FakeEl("div", "compact-summary");
  summary.dataset.ts = String(b1.ts);
  seeded.dayBox.insertBefore(summary, seeded.run);      // 已存在的折叠汇总条（挂在整组前）
  const late = mmsg(111, T - 500, "b0");
  const nextDay = mmsg(111, T + DAY, "b3");             // 次日 → 追加时要新开日期分隔
  c.S.items = [b1, b2, late, nextDay];
  c.appendMergeCols([late, nextDay]);
  assert.strictEqual(c.listEl.querySelectorAll(".mg-dsep").length, 2, "跨天要补一个日期分隔");
  assert.deepStrictEqual(c.listEl.querySelectorAll(".msg").map((n) => n.dataset.mid).sort(),
                         ["b0", "b1", "b2", "b3"]);
  assert.deepStrictEqual([...c.S.mgSeq.filter((s) => !s.isSep).map((s) => String(s.m.mid)).sort()],
                         ["b0", "b1", "b2", "b3"]);
  assert.strictEqual(c.S.mgSeq.filter((s) => s.isSep && s.node.classList.contains("mg-dsep")).length,
                     2, "两个日期分隔都要在定位序列里");
  assert.strictEqual(c.S.mgSeq.filter((s) => s.node === summary).length, 1, "汇总条不能重复");
  const placed = c.placed[c.placed.length - 1];
  assert.strictEqual(placed.filter((s) => s.node === summary).length, 1, "布局里汇总条也只出现一次");
  assert.strictEqual(placed.filter((s) => s.isSep && s.node.classList.contains("mg-dsep")).length, 2);
});

test("appendMergeCols：跨天整表兜底不重复追加新消息", () => {
  const c = makeMergeCtx();
  const T = new Date(2026, 10, 27, 12, 0, 0).getTime();
  const a1 = mmsg(111, T, "c1");
  seedMerge(c, [a1]);
  const late = mmsg(111, T - 86400000, "c0");
  const fresh = mmsg(111, T + 1000, "c2");
  c.S.items = [a1, late, fresh];
  c.mgInsertLate = () => false;            // 跨天插入失败 → 整表兜底
  const ret = c.appendMergeCols([late, fresh]);
  assert.strictEqual(ret, true);
  assert.strictEqual(c.renderCalls, 1, "兜底只整表渲染一次");
  assert.strictEqual(c.listEl.querySelectorAll(".msg").length, 1,
                     "兜底路径不能再把 newItems 追加一遍（会重复）");
  const mids = c.S.items.map((m) => String(m.mid));
  assert.strictEqual(new Set(mids).size, mids.length);
  assert.deepStrictEqual(mids.sort(), ["c0", "c1", "c2"]);
});

test("fileViewable：PDF/HTML 走新标签打开，zip/epub 直接下载", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("fileViewable"), ctx);
  ["日报261129.pdf", "看板.HTML", "a.htm", "说明.txt", "图.png", "录音.mp3", "视频.mp4"]
    .forEach((n) => assert.strictEqual(ctx.fileViewable(n), true, n + " 应内联打开"));
  ["书.epub", "包.zip", "报告.docx", "表.xlsx", "a.apk", "备份.7z", ""]
    .forEach((n) => assert.strictEqual(ctx.fileViewable(n), false, n + " 应直接下载"));
});

test("fileClickAction：本地文件点击打开，在线文件另存为，可内联类型走新标签", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("fileOpenUnsafe"), ctx);
  vm.runInContext(extract("isPdfName"), ctx);
  vm.runInContext(extract("fileClickAction"), ctx);
  assert.strictEqual(ctx.fileClickAction({ url: "/media/files/a.epub", local: true, name: "a.epub" }, false), "open");
  assert.strictEqual(ctx.fileClickAction({ url: "/api/proxy?u=x", local: false, name: "b.zip" }, false), "save");
  // 已落盘的 PDF 不再进浏览器（IDM 连 fetch 都截），交给系统默认程序打开
  assert.strictEqual(ctx.fileClickAction({ url: "/media/files/a.pdf", local: true, name: "a.pdf" }, true), "open");
  // 未落盘的 PDF 只能走应用内预览
  assert.strictEqual(ctx.fileClickAction({ url: "/api/proxy?u=x", local: false, name: "a.pdf" }, true), "tab");
  assert.strictEqual(ctx.fileClickAction({ url: "", local: true, name: "a.epub" }, false), "");
  assert.strictEqual(ctx.fileClickAction(null, false), "");
  // 群聊里的可执行文件不直接运行，改为另存
  assert.strictEqual(ctx.fileClickAction({ url: "/media/files/a.exe", local: true, name: "a.exe" }, false), "save");
  assert.strictEqual(ctx.fileClickAction({ url: "/media/files/a.BAT", local: true, name: "a.BAT" }, false), "save");
  // 未知文件名也不猜，按另存处理
  assert.strictEqual(ctx.fileClickAction({ url: "/media/files/x", local: true, name: "未命名文件" }, false), "save");
});

test("桌面附件：本地直开、在线两种操作、修饰键、媒体例外和重复点击", async () => {
  const calls = [], saves = [];
  const ctx = vm.createContext({
    window:{}, S:{fileSettings:{click:"save"}}, openingAttachments:new Set(), toast(){},
    api:async (url,opts)=>calls.push([url,JSON.parse(opts.body)]),
    refreshAttachment:async()=>{},saveFileAs:f=>saves.push(f.name),
  });
  for (const fn of ["fileClickAction","fileClickHint","fileViewable","fileOpenUnsafe","isPdfName","openAttachment","bindAttachment"])
    vm.runInContext(extract(fn), ctx);
  const f = {file_mid:"123", url:"/api/proxy?u=test", name:"例子.HTML"};
  for(const name of ["a.pdf","a.TXT","a.docx","a.htm","a.json","a.zip","a.mp3"]) {
    assert.strictEqual(ctx.fileClickAction({...f,name,local:true},ctx.fileViewable(name)), "local");
    assert.strictEqual(ctx.fileClickAction({...f,name},ctx.fileViewable(name)), "save");
  }
  let click, prevented = 0;
  ctx.bindAttachment({addEventListener: (_, listener) => { click = listener; }}, f, f.name);
  click({ctrlKey:true,preventDefault(){prevented++;}});
  assert.strictEqual(prevented,0);
  const ev={button:0,preventDefault(){prevented++;}};
  click(ev);
  assert.deepStrictEqual(saves,[f.name]);
  ctx.S.fileSettings.click="open";
  click(ev);click(ev);
  assert.deepStrictEqual(calls,[["/api/files/open",{file_mid:"123"}]]);
  assert.strictEqual(ctx.fileClickAction({...f,name:"a.mp4"},true),"tab");
  assert.strictEqual(ctx.fileClickAction({...f,name:"a.png"},true),"tab");
  assert.strictEqual(ctx.fileClickAction({...f,name:"a.exe",local:true},false),"save");
  assert.strictEqual(ctx.fileClickAction({...f,file_mid:null},true),"tab");
});

test("fileClickHint：本地文件不再提示下载，在线文件提示另存为", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("fileOpenUnsafe"), ctx);
  vm.runInContext(extract("fileClickAction"), ctx);
  vm.runInContext(extract("isPdfName"), ctx);
  vm.runInContext(extract("fileClickHint"), ctx);
  assert.strictEqual(ctx.fileClickHint({ url: "/media/files/a.epub", local: true, name: "a.epub" }, false, true),
                     "本地文件 · 点击打开");
  assert.strictEqual(ctx.fileClickHint({ url: "/api/proxy?u=x", local: false, name: "b.zip" }, false, true),
                     "在线获取 · 点击另存为");
  assert.strictEqual(ctx.fileClickHint({ url: "/api/proxy?u=x", local: false, name: "b.zip" }, false, false),
                     "在线获取 · 点击下载");
  // PDF 提示语跟真实动作对齐：本地 → 本机程序打开；在线 → 应用内预览
  assert.strictEqual(ctx.fileClickHint({ url: "/media/files/a.pdf", local: true, name: "a.pdf" }, true, true),
                     "本地文件 · 用本机程序打开");
  assert.strictEqual(ctx.fileClickHint({ url: "/api/proxy?u=x", local: false, name: "第3期.PDF" }, true, true),
                     "在线获取 · 点击预览");
  assert.strictEqual(ctx.fileClickHint({ url: "", local: false }, false, true), "文件尚未保存到本地");
  assert.strictEqual(ctx.fileClickHint({ url: "/media/files/a.exe", local: true, name: "a.exe" }, false, true),
                     "本地文件 · 点击另存为");
});

test("saveFileAs：另存为成功流式写入，取消不下载，无选择器才退回默认下载", async () => {
  const make = () => {
    const calls = { fetched: [], piped: 0, fallback: 0, toasts: [] };
    const ctx = vm.createContext({
      window: {},
      location: { href: "http://127.0.0.1:8766/" },
      URL: URL,
      el: () => ({ setAttribute() {}, click() { calls.fallback += 1; }, remove() {} }),
      document: { body: { appendChild() {} } },
      toast: (m) => calls.toasts.push(String(m)),
      fetch: async (u) => {
        calls.fetched.push(String(u));
        return { ok: true, body: { pipeTo: async () => { calls.piped += 1; } } };
      },
      console: console,
    });
    vm.runInContext(extract("saveFileAs"), ctx);
    return { ctx: ctx, calls: calls };
  };

  // 选好位置：fetch → pipeTo → 「已保存」
  let c = make();
  c.ctx.window.showSaveFilePicker = async () => ({ name: "书.epub", createWritable: async () => ({}) });
  await vm.runInContext(`saveFileAs({ name: "书.epub", url: "/api/proxy?u=x" })`, c.ctx);
  assert.strictEqual(c.calls.fetched.length, 1);
  assert.ok(c.calls.fetched[0].startsWith("http://127.0.0.1:8766/api/proxy"));
  assert.strictEqual(c.calls.piped, 1);
  assert.strictEqual(c.calls.fallback, 0);
  assert.ok(c.calls.toasts.some((t) => t.startsWith("已保存")));

  // 用户取消：不下载、不写盘
  c = make();
  c.ctx.window.showSaveFilePicker = async () => {
    const e = new Error("cancel");
    e.name = "AbortError";
    throw e;
  };
  await vm.runInContext(`saveFileAs({ name: "a.zip", url: "/media/files/a.zip" })`, c.ctx);
  assert.strictEqual(c.calls.fetched.length, 0);
  assert.strictEqual(c.calls.fallback, 0);

  // 浏览器没有文件选择器：退回一次默认下载
  c = make();
  await vm.runInContext(`saveFileAs({ name: "b.zip", url: "/api/proxy?u=y" })`, c.ctx);
  assert.strictEqual(c.calls.fallback, 1);
  assert.ok(c.calls.toasts.some((t) => t.startsWith("开始下载")));
});

test("posLanding：三种切群落点（默认回上次位置）", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("posLanding"), ctx);
  // last（默认）
  assert.strictEqual(ctx.posLanding("last", false, true, true), "bottom");    // 离开时在底部 → 最新
  assert.strictEqual(ctx.posLanding("last", true, false, true), "restore");   // 历史中段 → 原位置
  assert.strictEqual(ctx.posLanding("last", true, false, false), "bottom");   // 没有位置记录 → 最新（不看线）
  assert.strictEqual(ctx.posLanding("last", false, false, false), "bottom");
  // unread
  assert.strictEqual(ctx.posLanding("unread", true, false, true), "line");    // 有未读 → 线居中
  assert.strictEqual(ctx.posLanding("unread", false, false, true), "bottom"); // 没未读 → 最新
  assert.strictEqual(ctx.posLanding("unread", false, true, true), "bottom");
  // latest
  assert.strictEqual(ctx.posLanding("latest", true, false, true), "bottom");
  assert.strictEqual(ctx.posLanding("latest", false, true, true), "bottom");
});

test("unreadSnapshot：按已读水位算未读，角标更大时以角标为准", () => {
  const ctx = vm.createContext({
    S: { current: 1, read: { 1: 100 }, send: { own_uid: 7 } },
    groupById: (gid) => ({ unread: gid === 1 ? 5 : 0 }),
  });
  vm.runInContext(extract("isOwnMsg"), ctx);
  vm.runInContext(extract("unreadSnapshot"), ctx);
  const snap = ctx.unreadSnapshot([
    { mid: "a", gid: 1, ts: 90 },
    { mid: "b", gid: 1, ts: 110 },
    { mid: "own", gid: 1, ts: 130, sender_id: 7 },
    { mid: "c", gid: 1, ts: 120 },
  ], [1]);
  assert.strictEqual(snap.items.length, 2, "自己发的消息不算未读");
  assert.strictEqual(snap.first.mid, "b");
  assert.strictEqual(snap.n, 5, "角标 5 > 窗口内 2，取大值");
});

test("unreadSince：胶囊只收晚于本地已读水位的消息（补抓的历史不算）", () => {
  const ctx = vm.createContext({ S: { send: { own_uid: 7 } } });
  vm.runInContext(extract("isOwnMsg"), ctx);
  vm.runInContext(extract("unreadSince"), ctx);
  const read = { 111: 1000, 222: 5000 };
  assert.strictEqual(ctx.unreadSince({ gid: 111, ts: 1001 }, read), true);
  assert.strictEqual(ctx.unreadSince({ gid: 111, ts: 1000 }, read), false, "正好等于水位：已经读过了");
  assert.strictEqual(ctx.unreadSince({ gid: 222, ts: 900 }, read), false, "重连补抓回来的历史消息不该计入");
  assert.strictEqual(ctx.unreadSince({ gid: 333, ts: 1 }, read), true, "没有水位的群：都算未读");
  assert.strictEqual(ctx.unreadSince({ ts: 6000 }, read, 222), true, "缺 gid 时按当前群判");
  assert.strictEqual(ctx.unreadSince({ ts: 10 }, read, 222), false);
  assert.strictEqual(ctx.unreadSince(null, read), false);
  assert.strictEqual(ctx.unreadSince({ gid: 111, ts: 2000, sender_id: 7 }, read), false,
    "自己发出的消息不算未读");
});

test("syncUnread：向服务端重新 COUNT 校准角标，并同步别处推进的已读水位", async () => {
  const c = makeCtx({ fns: ["syncUnread"] });
  const g1 = { gid: 111, unread: 20 }, g2 = { gid: 222, unread: 3 };
  c.S.merge = true; c.S.mergeGids = [111, 222]; c.S.mode = "live"; c.S.current = 111;
  c.S.read = { 111: 500 };
  c.groupById = (gid) => (Number(gid) === 111 ? g1 : (Number(gid) === 222 ? g2 : null));
  c.answers.push({ counts: { "111": 7, "222": 0 }, read: { "111": 900, "222": 0 } });
  await c.syncUnread();
  assert.strictEqual(c.requests[0].url.indexOf("/api/unread?gids=111,222"), 0,
    `校准请求地址不对：${c.requests[0].url}`);
  assert.strictEqual(g1.unread, 7, "角标要按服务端 COUNT 校准");
  assert.strictEqual(g2.unread, 0);
  assert.strictEqual(c.S.read[111], 900, "别的窗口推进过的水位要同步过来");
});

test("syncUnread：迟到的校准响应作废（只认最后一次）", async () => {
  const c = makeCtx({ fns: ["syncUnread"] });
  const g = { gid: 111, unread: 5 };
  c.S.merge = false; c.S.current = 111; c.S.mode = "live"; c.S.read = {};
  c.groupById = (gid) => (Number(gid) === 111 ? g : null);
  let release;
  c.answers.push(new Promise((r) => { release = r; }));
  c.answers.push({ counts: { "111": 9 }, read: {} });
  const first = c.syncUnread();
  await c.syncUnread();
  assert.strictEqual(g.unread, 9);
  release({ counts: { "111": 999 }, read: {} });
  await first;
  assert.strictEqual(g.unread, 9, "先发后到的响应不能把数字改回去");
});

test("readPosMode：默认 last，非法值回落 last", () => {
  const store = {};
  const ctx = vm.createContext({
    localStorage: {
      getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
  });
  vm.runInContext(extract("readPosMode"), ctx);
  assert.strictEqual(ctx.readPosMode(), "last");
  store["wcd.posmode"] = "latest";
  assert.strictEqual(ctx.readPosMode(), "latest");
  store["wcd.posmode"] = "bogus";
  assert.strictEqual(ctx.readPosMode(), "last");
});

test("filePending：实时 APK 下载完成前先显示接收中，下载后不再算 pending", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("filePending"), ctx);
  assert.strictEqual(ctx.filePending({ name: "未命名文件", local: false }), true);
  assert.strictEqual(ctx.filePending({ name: "", local: false }), true);
  assert.strictEqual(ctx.filePending({ name: "分享文件", local: false }), true);
  assert.strictEqual(ctx.filePending({ name: "weibo-1.6.161-release.apk", local: false }), false);
  assert.strictEqual(ctx.filePending({ name: "未命名文件", local: true }), false);
  assert.strictEqual(ctx.filePending({ name: "未命名文件", local: false, _giveUp: true }), false);
});

test("fmtBytes / fileExtLabel：下载前卡片显示体积和类型", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("fmtBytes"), ctx);
  vm.runInContext(extract("fileExtLabel"), ctx);
  assert.strictEqual(ctx.fmtBytes(12977452), "12.4 MB");
  assert.strictEqual(ctx.fmtBytes(1536), "1.5 KB");
  assert.strictEqual(ctx.fmtBytes(0), "");
  assert.strictEqual(ctx.fmtBytes(1024 * 1024 * 1024), "1 GB");
  assert.strictEqual(ctx.fileExtLabel("weibo-1.6.161-release.apk"), "APK");
  assert.strictEqual(ctx.fileExtLabel("README"), "FILE");
  assert.strictEqual(ctx.fileExtLabel(""), "FILE");
});

// ── 分群提醒规则（桌面通知过滤）──────────────────────────
function makeNotifCtx(opts) {
  opts = opts || {};
  const notes = [];
  const JUMPS = [];
  function FakeNotification(title, options) {
    this.title = title;
    this.options = options;
    notes.push(this);
  }
  FakeNotification.permission = "granted";
  FakeNotification.requestPermission = () => Promise.resolve("granted");
  const ctx = vm.createContext({
    S: {
      notif: false,
      notifRules: opts.rules || {},
      send: { own_uid: opts.own_uid || 9001, own_name: opts.own_name || "王嘉伟" },
      owners: opts.owners || {},
      admins: opts.admins || {},
      guests: opts.guests || {},
    },
    groupById: (gid) => ({ name: "测试群", gid: Number(gid) }),
    previewText: (m) => m.text || "",
    blkDropped: opts.blkDropped || (() => false),
    selectGroup: () => {},
    notifyJumpTo: (gid, mid) => { JUMPS.push([gid, mid]); },
    JUMPS,
    window: { focus: () => { JUMPS.push(["focus"]); } },
    Notification: FakeNotification,
    NOTES: notes,
  });
  ["nfNormalize", "notifRuleFor", "nfRuleSummary", "nfRoleIds", "nfGuestIds", "notifTextOf", "notifMentionsMe", "notifMatch", "notifyNew"]
    .forEach((n) => vm.runInContext(extract(n), ctx));
  return ctx;
}

test("提醒规则：默认全部消息；自己发的、系统胶囊不提醒", () => {
  const c = makeNotifCtx();
  const rule = c.notifRuleFor(1);
  assert.strictEqual(rule.mode, "all");
  assert.strictEqual(c.notifMatch({ sender_id: 2, text: "hi" }, 1, rule), true);
  assert.strictEqual(c.notifMatch({ sender_id: 9001, text: "自己" }, 1, rule), false);
  assert.strictEqual(c.notifMatch({ sender_id: 2, kind: "system", system_text: "防诈" }, 1, rule), false);
  assert.strictEqual(c.notifMatch({ sender_id: 2, kind: "recall" }, 1, rule), false);
});

test("提醒规则：关注的人按 uid 命中，不命中其他人", () => {
  const rules = { "1": { mode: "selected", follow: true, followed: [{ id: 7, name: "张三" }] } };
  const c = makeNotifCtx({ rules });
  const rule = c.notifRuleFor(1);
  assert.strictEqual(rule.mode, "selected");
  assert.strictEqual(c.notifMatch({ sender_id: 7, text: "随便说说" }, 1, rule), true);
  assert.strictEqual(c.notifMatch({ sender_id: 8, text: "随便说说" }, 1, rule), false);
  const empty = makeNotifCtx({ rules: { "1": { mode: "selected", follow: true, followed: [] } } });
  assert.strictEqual(empty.notifMatch({ sender_id: 7, text: "x" }, 1, empty.notifRuleFor(1)), false);
});

test("提醒规则：@我 精确到名字边界，不误命中近似名字", () => {
  const c = makeNotifCtx({ rules: { "1": { mode: "selected", mention: true } } });
  const r = c.notifRuleFor(1);
  const m = (text) => ({ sender_id: 2, text });
  assert.strictEqual(c.notifMatch(m("@王嘉伟 在吗"), 1, r), true);
  assert.strictEqual(c.notifMatch(m("@王嘉伟，看下"), 1, r), true);
  assert.strictEqual(c.notifMatch(m("请问 @王嘉伟 这个"), 1, r), true);
  assert.strictEqual(c.notifMatch(m("@王嘉伟"), 1, r), true);
  assert.strictEqual(c.notifMatch(m("@王嘉伟丰 在吗"), 1, r), false);
  assert.strictEqual(c.notifMatch(m("没有 at"), 1, r), false);
  assert.strictEqual(c.notifMatch({ sender_id: 9001, text: "@王嘉伟" }, 1, r), false);
});

test("提醒规则：群主/管理员按群角色命中", () => {
  const rules = { "1": { mode: "selected", admins: true } };
  const c = makeNotifCtx({ rules, owners: { "1": 5 }, admins: { "1": [5, 6] } });
  const r = c.notifRuleFor(1);
  assert.strictEqual(c.notifMatch({ sender_id: 5, text: "x" }, 1, r), true);
  assert.strictEqual(c.notifMatch({ sender_id: 6, text: "x" }, 1, r), true);
  assert.strictEqual(c.notifMatch({ sender_id: 7, text: "x" }, 1, r), false);
  // 只有群主映射时也要命中
  const c2 = makeNotifCtx({ rules, owners: { "1": 5 } });
  assert.strictEqual(c2.notifMatch({ sender_id: 5, text: "x" }, 1, c2.notifRuleFor(1)), true);
});

test("提醒规则：特邀嘉宾按群角色命中", () => {
  const rules = { "1": { mode: "selected", guest: true } };
  const c = makeNotifCtx({ rules, guests: { "1": [6, 7] } });
  const r = c.notifRuleFor(1);
  assert.strictEqual(r.guest, true);
  assert.strictEqual(c.notifMatch({ sender_id: 6, text: "x" }, 1, r), true);
  assert.strictEqual(c.notifMatch({ sender_id: 8, text: "x" }, 1, r), false);
  assert.strictEqual(c.notifRuleFor(1).guest, true);
  // 不勾选嘉宾时，嘉宾发言不命中
  const c2 = makeNotifCtx({ rules: { "1": { mode: "selected", mention: true } }, guests: { "1": [6] } });
  assert.strictEqual(c2.notifMatch({ sender_id: 6, text: "普通" }, 1, c2.notifRuleFor(1)), false);
});

test("提醒规则：关键字大小写不敏感，可多个；红包按 kind 命中", () => {
  const c = makeNotifCtx({ rules: { "1": { mode: "selected", keyword: true, keywords: ["会议", "API"] } } });
  const r = c.notifRuleFor(1);
  assert.strictEqual(c.notifMatch({ sender_id: 2, text: "明天开会，会议纪要" }, 1, r), true);
  assert.strictEqual(c.notifMatch({ sender_id: 2, text: "api 文档更新了" }, 1, r), true);
  assert.strictEqual(c.notifMatch({ sender_id: 2, text: "无关内容" }, 1, r), false);
  const c2 = makeNotifCtx({ rules: { "1": { mode: "selected", redpacket: true } } });
  const r2 = c2.notifRuleFor(1);
  assert.strictEqual(c2.notifMatch({ sender_id: 2, kind: "redpacket", text: "" }, 1, r2), true);
  assert.strictEqual(c2.notifMatch({ sender_id: 2, text: "普通" }, 1, r2), false);
});

test("提醒规则：一个类型都不选 = 不提醒；组合命中任一即可", () => {
  const c = makeNotifCtx({ rules: { "1": { mode: "selected" } } });
  assert.strictEqual(c.notifMatch({ sender_id: 2, text: "hi" }, 1, c.notifRuleFor(1)), false);
  const c2 = makeNotifCtx({ rules: { "1": { mode: "selected", mention: true, redpacket: true } } });
  const r = c2.notifRuleFor(1);
  assert.strictEqual(c2.notifMatch({ sender_id: 2, text: "@王嘉伟" }, 1, r), true);
  assert.strictEqual(c2.notifMatch({ sender_id: 2, kind: "redpacket" }, 1, r), true);
  assert.strictEqual(c2.notifMatch({ sender_id: 2, text: "普通" }, 1, r), false);
});

test("提醒规则：本地存储结构异常时归一化，不抛错", () => {
  const rules = {
    "1": { mode: "weird", follow: "yes", followed: [7, { id: 8, name: "李四" }, null], keywords: [" 会议 ", "", "会议"], redpacket: 1 },
  };
  const c = makeNotifCtx({ rules });
  const r = c.notifRuleFor(1);
  assert.strictEqual(r.mode, "all");
  assert.strictEqual(r.follow, true);
  assert.strictEqual(r.followed.map((x) => x.id).join(","), "7,8");
  assert.strictEqual(r.keywords.join("|"), "会议");
  assert.strictEqual(r.redpacket, true);
});

test("提醒规则：摘要文案按生效类型组合", () => {
  const c = makeNotifCtx();
  assert.strictEqual(c.nfRuleSummary({ mode: "all" }), "全部消息");
  assert.strictEqual(c.nfRuleSummary({ mode: "selected", follow: true, followed: [{ id: 1 }], mention: true, redpacket: true }), "关注的人、@我、红包");
  assert.strictEqual(c.nfRuleSummary({ mode: "selected", mention: true, guest: true }), "@我、特邀嘉宾");
  assert.strictEqual(c.nfRuleSummary({ mode: "selected", follow: true, followed: [], mention: false }), "本群不提醒");
});

test("notifyNew：按本群规则过滤，合批只弹一条", () => {
  const rules = { "1": { mode: "selected", follow: true, followed: [{ id: 7, name: "张三" }] } };
  const c = makeNotifCtx({ rules });
  c.S.notif = true;
  c.notifyNew([
    { mid: 1, sender_id: 7, sender_name: "张三", text: "第一条" },
    { mid: 2, sender_id: 8, sender_name: "李四", text: "不提醒" },
    { mid: 3, sender_id: 7, sender_name: "张三", text: "第二条" },
    { mid: 4, sender_id: 9001, sender_name: "我", text: "自己" },
    { mid: 5, sender_id: 2, kind: "system", system_text: "系统" },
  ], 1);
  assert.strictEqual(c.NOTES.length, 1);
  const n = c.NOTES[0];
  assert.strictEqual(n.title, "测试群 · 张三");
  assert.ok(n.options.body.includes("第二条"));
  assert.ok(n.options.body.includes("另有 1 条"));
  c.notifyNew([{ mid: 6, sender_id: 8, text: "不提醒" }], 1);
  assert.strictEqual(c.NOTES.length, 1);
});

test("notifyNew：总开关关闭 / 全部消息模式下自己与系统不弹", () => {
  const c = makeNotifCtx();
  c.S.notif = false;
  c.notifyNew([{ mid: 1, sender_id: 2, text: "hi" }], 1);
  assert.strictEqual(c.NOTES.length, 0);
  c.S.notif = true;
  c.notifyNew([{ mid: 2, sender_id: 9001, text: "自己" }, { mid: 3, kind: "system", system_text: "系统" }], 1);
  assert.strictEqual(c.NOTES.length, 0);
  c.notifyNew([{ mid: 4, sender_id: 2, sender_name: "群友", text: "普通消息" }], 1);
  assert.strictEqual(c.NOTES.length, 1);
  assert.strictEqual(c.NOTES[0].title, "测试群 · 群友");
});

test("notifyNew：黑名单「完全不显示」的人不弹通知", () => {
  const c = makeNotifCtx({ blkDropped: (m) => Number(m.sender_id) === 7 });
  c.S.notif = true;
  c.notifyNew([{ mid: 1, sender_id: 7, sender_name: "屏蔽", text: "不该提醒" }], 1);
  assert.strictEqual(c.NOTES.length, 0);
  c.notifyNew([{ mid: 2, sender_id: 8, sender_name: "保留", text: "正常提醒" }], 1);
  assert.strictEqual(c.NOTES.length, 1);
  assert.strictEqual(c.NOTES[0].options.tag, "1:2");
});

test("notifyNew：点击通知带上该条 mid，走通知定位（不再只切群）", () => {
  const c = makeNotifCtx();
  c.S.notif = true;
  c.notifyNew([{ mid: 42, sender_id: 2, sender_name: "群友", text: "点我" }], 7);
  assert.strictEqual(c.NOTES.length, 1);
  assert.strictEqual(typeof c.NOTES[0].onclick, "function");
  c.NOTES[0].onclick();
  assert.deepStrictEqual(c.JUMPS, [["focus"], [7, 42]]);
});

// ── 通知点击定位：就地 / 合并视图 / 切群 / 上下文兜底 ──────────
function makeNotifyJumpCtx(opts) {
  opts = opts || {};
  const calls = { select: [], reveal: [], context: [] };
  const present = new Set((opts.present || []).map(String));
  const ctx = vm.createContext({
    S: {
      merge: !!opts.merge,
      mode: opts.mode || "live",
      loading: !!opts.loading,
      current: opts.current == null ? null : Number(opts.current),
      mergeGids: (opts.mergeGids || []).map(Number),
    },
    jumpPending: !!opts.jumpPending,
    pillNode: (mid) => (present.has(String(mid)) ? { dataset: { mid: String(mid) } } : null),
    revealNotifyTarget: (mid) => {
      if (!present.has(String(mid))) return false;
      calls.reveal.push(String(mid));
      return true;
    },
    selectGroup: async (g, o) => { calls.select.push([Number(g), o && o.revealMid != null ? String(o.revealMid) : null]); },
    contextJump: async (g, mid) => { calls.context.push([Number(g), String(mid)]); },
  });
  vm.runInContext(extract("notifyJumpTo"), ctx);
  return { ctx, calls };
}

test("notifyJumpTo：已在该群实时视图 → 就地定位，不重新加载", async () => {
  const c = makeNotifyJumpCtx({ current: 1, present: [42] });
  await c.ctx.notifyJumpTo(1, 42);
  assert.deepStrictEqual(c.calls.reveal, ["42"]);
  assert.deepStrictEqual(c.calls.select, []);
  assert.deepStrictEqual(c.calls.context, []);
});

test("notifyJumpTo：合并时间线里点合并范围内的群 → 留在合并视图定位", async () => {
  const c = makeNotifyJumpCtx({ merge: true, mergeGids: [1, 2], current: 1, present: [42] });
  await c.ctx.notifyJumpTo(2, 42);
  assert.deepStrictEqual(c.calls.reveal, ["42"]);
  assert.deepStrictEqual(c.calls.select, []);
  assert.deepStrictEqual(c.calls.context, []);
});

test("notifyJumpTo：合并视图里点范围外的群 → 切到该群", async () => {
  const c = makeNotifyJumpCtx({ merge: true, mergeGids: [1, 2], current: 1, present: [42] });
  await c.ctx.notifyJumpTo(3, 42);
  assert.deepStrictEqual(c.calls.reveal, []);
  assert.deepStrictEqual(c.calls.select, [[3, "42"]]);
  assert.deepStrictEqual(c.calls.context, []);
});

test("notifyJumpTo：群不是当前群 → 切群时按 revealMid 定位，不走第一条未读", async () => {
  const c = makeNotifyJumpCtx({ current: 1, present: [42] });
  await c.ctx.notifyJumpTo(2, 42);
  assert.deepStrictEqual(c.calls.select, [[2, "42"]]);
  assert.deepStrictEqual(c.calls.context, []);
});

test("notifyJumpTo：目标不在已加载窗口 → 上下文兜底；参数坏值不动视图", async () => {
  const c = makeNotifyJumpCtx({ current: 1, present: [] });
  await c.ctx.notifyJumpTo(1, 42);
  assert.deepStrictEqual(c.calls.reveal, []);
  assert.deepStrictEqual(c.calls.context, [[1, "42"]]);
  await c.ctx.notifyJumpTo(0, 42);
  await c.ctx.notifyJumpTo(1, "");
  assert.deepStrictEqual(c.calls.context, [[1, "42"]]);
  assert.deepStrictEqual(c.calls.select, []);
});

// ── 群聊消息黑名单（按群）────────────────────────────────
function makeBlkCtx(rules) {
  const ctx = vm.createContext({
    S: { blacklist: rules || {} },
    BLK_IDX: new Map(),
    BLK_TIERS: ["raw", "capsule", "compact", "fold", "hide"],
    PRESENT_TREAT_LABEL: { raw: "原文", capsule: "胶囊", compact: "精简", fold: "折叠", hide: "隐藏" },
  });
  ["blkNormMode", "blkNormalize", "blkRuleFor", "blkInvalidate", "blkIndexFor", "blkEffectiveMode"]
    .forEach((n) => vm.runInContext(extract(n), ctx));
  return ctx;
}

test("黑名单：归一化（默认隐藏、五档、兼容旧值、去重、丢掉坏 id）", () => {
  const c = makeBlkCtx();
  assert.strictEqual(JSON.stringify(c.blkNormalize(null)), '{"mode":"hide","ids":[]}');
  assert.strictEqual(c.blkNormalize({ mode: "raw", ids: [] }).mode, "raw");
  assert.strictEqual(c.blkNormalize({ mode: "capsule", ids: [] }).mode, "capsule");
  assert.strictEqual(c.blkNormalize({ mode: "compact", ids: [] }).mode, "compact");
  assert.strictEqual(c.blkNormalize({ mode: "fold", ids: [] }).mode, "fold");
  assert.strictEqual(c.blkNormalize({ mode: "blur", ids: [] }).mode, "compact", "旧打码迁为精简");
  assert.strictEqual(c.blkNormalize({ mode: "drop", ids: [] }).mode, "hide", "旧隐藏迁为隐藏");
  assert.strictEqual(c.blkNormalize({ mode: "xxx" }).mode, "hide");
  const r = c.blkNormalize({ ids: [{ id: 7, name: "张三" }, { id: 7, name: "张三" }, 8, 0, -1, "x", { id: "9", mode: "fold" }] });
  assert.strictEqual(JSON.stringify(r.ids), JSON.stringify([{ id: 7, name: "张三" }, { id: 8, name: "" }, { id: 9, name: "", mode: "fold" }]));
});

test("黑名单：按 gid 取规则（字符串 key），默认隐藏", () => {
  const c = makeBlkCtx({ "111": { mode: "fold", ids: [{ id: 7, name: "张三" }] } });
  const r = c.blkRuleFor(111);
  assert.strictEqual(r.mode, "fold");
  assert.strictEqual(r.ids.length, 1);
  assert.strictEqual(r.ids[0].id, 7);
  assert.strictEqual(JSON.stringify(c.blkRuleFor(222)), '{"mode":"hide","ids":[]}');
});

test("黑名单：渲染索引按群缓存，保存后 invalidate 才刷新", () => {
  const c = makeBlkCtx({ "111": { mode: "compact", ids: [7, 8] } });
  assert.strictEqual(c.blkIndexFor(111).set.has(7), true);
  assert.strictEqual(c.blkIndexFor(111).set.has(8), true);
  assert.strictEqual(c.blkIndexFor(111).set.has(9), false);
  c.S.blacklist = { "111": { mode: "fold", ids: [9] } };
  assert.strictEqual(c.blkIndexFor(111).mode, "compact");        // 未失效：仍是旧快照
  c.blkInvalidate();
  const fresh = c.blkIndexFor(111);
  assert.strictEqual(fresh.mode, "fold");
  assert.deepStrictEqual([...fresh.set], [9]);
});

test("黑名单：隐藏只命中名单成员，系统胶囊豁免、撤回通知跟随发言人、其他群不串", () => {
  const ctx = vm.createContext({
    S: { blacklist: { "111": { mode: "hide", ids: [7] } } },
    BLK_IDX: new Map(), SC_STATIC: false,
    BLK_TIERS: ["raw", "capsule", "compact", "fold", "hide"],
  });
  ["blkNormMode", "blkNormalize", "blkInvalidate", "blkIndexFor", "blkEffectiveMode", "blkDropped"]
    .forEach((n) => vm.runInContext(extract(n), ctx));
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 7, kind: "normal" }), true);
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 8, kind: "normal" }), false);
  assert.strictEqual(ctx.blkDropped({ gid: 222, sender_id: 7, kind: "normal" }), false);
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 7, kind: "system" }), false);
  // 撤回通知（kind=recall）的 sender 就是撤回人：跟随黑名单，不再豁免
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 7, kind: "recall" }), true);
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 8, kind: "recall" }), false);
  assert.strictEqual(ctx.blkDropped({ gid: 222, sender_id: 7, kind: "recall" }), false);
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 7, kind: "redpacket" }), false);
  for (const kind of ["card","minicard"]) {
    assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 7, kind }), true);
    assert.strictEqual(ctx.blkDropped({ gid: 222, sender_id: 7, kind }), false);
    assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 8, kind }), false);
  }
  ctx.SC_STATIC = true;
  assert.strictEqual(ctx.blkDropped({ gid: 111, sender_id: 7, kind: "normal" }), false);
});

// ── @ 联想 / 主页链接 / 表态辅助 ─────────────────────────
test("mnFilter：加载完成员后 active 回到第一项（Enter 才能选人）", () => {
  const MN = { active: -1, items: [], members: [{ name: "阿明" }, { name: "小林" }], q: "" };
  const ctx = vm.createContext({ MN, String });
  vm.runInContext(extract("mnFilter"), ctx);
  ctx.mnFilter();
  assert.strictEqual(MN.items.length, 2);
  assert.strictEqual(MN.active, 0);
});

test("mnTokenAt：只在 @ 后面（行首/空白后）触发，按片段过滤", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("mnTokenAt"), ctx);
  assert.strictEqual(JSON.stringify(ctx.mnTokenAt("你好 @张", 6)), '{"start":3,"q":"张"}');
  assert.strictEqual(JSON.stringify(ctx.mnTokenAt("@张", 2)), '{"start":0,"q":"张"}');
  assert.strictEqual(ctx.mnTokenAt("abc@张", 5), null, "紧贴字母的 @ 不触发");
  assert.strictEqual(ctx.mnTokenAt("你好 @张 三", 8), null, "空格后带别的字不触发");
  assert.strictEqual(JSON.stringify(ctx.mnTokenAt("你好 @", 4)), '{"start":3,"q":""}');
  assert.strictEqual(ctx.mnTokenAt("", 0), null);
});

test("weiboProfileUid：只认单个数字 uid 的主页，博文/昵称主页不认", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("weiboProfileUid"), ctx);
  const f = ctx.weiboProfileUid;
  assert.strictEqual(f("https://weibo.com/u/1401527553"), "1401527553");
  assert.strictEqual(f("https://weibo.com/1401527553?is_all=1"), "1401527553");
  assert.strictEqual(f("https://m.weibo.cn/u/1401527553"), "1401527553");
  assert.strictEqual(f("https://weibo.com/1401527553/AbCdEfGhi"), "");
  assert.strictEqual(f("https://weibo.com/n/someone"), "");
  assert.strictEqual(f("https://example.com/u/1401527553"), "");
  assert.strictEqual(f(""), "");
});

test("pcCount：粉丝/微博数按万/亿缩写", () => {
  const ctx = vm.createContext({});
  vm.runInContext(extract("pcCount"), ctx);
  assert.strictEqual(ctx.pcCount(0), "0");
  assert.strictEqual(ctx.pcCount(9999), "9999");
  assert.strictEqual(ctx.pcCount(10000), "1万");
  assert.strictEqual(ctx.pcCount(1234436), "123.4万");
  assert.strictEqual(ctx.pcCount(100000000), "1亿");
});

test("表态 chip：本会话点过的项带 sel（再点即取消）", () => {
  const ctx = vm.createContext({
    S: { emoji: {}, attMine: new Map() },
    esc: (s) => String(s == null ? "" : s),
  });
  ["attKey", "attMineHas", "attChipHtml"].forEach((n) => vm.runInContext(extract(n), ctx));
  const a = { name: "哈哈", count: 1, selected: 0 };
  assert.ok(!ctx.attChipHtml(a, 1, "9").includes(" sel"));
  ctx.S.attMine.set("1:9", new Set(["哈哈"]));
  assert.ok(ctx.attChipHtml(a, 1, "9").includes("att-chip sel"));
  assert.ok(ctx.attChipHtml(a, 2, "9").indexOf(" sel") < 0, "别的消息不受影响");
});

// ── 粘贴附件：确认期间切群不能误发 ───────────────────────
function makePasteCtx() {
  const state = { gid: 111, view: 1 };
  const calls = [];
  const S = { merge: false, mergeGids: [111, 222] };
  const ctx = vm.createContext({
    S,
    cpTargetGid: () => state.gid,
    groupById: (gid) => ({ name: "群" + gid }),
    cpQueueFiles: (files, kind) => calls.push(["queue", files[0] && files[0].name, kind]),
    toast: (m, ms) => calls.push(["toast", m, ms]),
    cpConfirmPaste: () => Promise.resolve(true),
  });
  ["cpPasteTarget", "cpPasteCheck", "cpPasteRun"].forEach((n) => vm.runInContext(extract(n), ctx));
  return { ctx, calls, state, S };
}

test("粘贴确认：正常确认只入队一次，目标群名带上", async () => {
  const { ctx, calls } = makePasteCtx();
  const seen = [];
  ctx.cpConfirmPaste = (files, target) => {
    seen.push([files[0].name, target.gid, target.name]);
    return Promise.resolve(true);
  };
  const target = ctx.cpPasteTarget();
  assert.strictEqual(target.gid, 111);
  assert.strictEqual(target.name, "群111");
  assert.strictEqual(target.snap.gid, 111);
  assert.strictEqual(target.snap.merge, false);
  assert.strictEqual(target.snap.gids, "111,222");
  const ok = await ctx.cpPasteRun([{ name: "a.png" }], target);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(seen, [["a.png", 111, "群111"]]);
  assert.deepStrictEqual(calls, [["queue", "a.png", ""]]);
});

test("粘贴确认：取消后不入队", async () => {
  const { ctx, calls } = makePasteCtx();
  ctx.cpConfirmPaste = () => Promise.resolve(false);
  const ok = await ctx.cpPasteRun([{ name: "a.png" }], ctx.cpPasteTarget());
  assert.strictEqual(ok, false);
  assert.deepStrictEqual(calls, []);
});

test("粘贴确认：A 群粘贴后点 B 群通知再确认，两个群都不入队", async () => {
  const { ctx, calls, state } = makePasteCtx();
  const target = ctx.cpPasteTarget();      // A 群 111
  state.gid = 222;                         // 通知跳到 B 群
  ctx.cpConfirmPaste = () => Promise.resolve(true);
  const ok = await ctx.cpPasteRun([{ name: "a.png" }], target);
  assert.strictEqual(ok, false);
  assert.deepStrictEqual(calls, [["toast", "发送目标已变化，请重新粘贴", 6000]]);
  assert.ok(!calls.some((x) => x[0] === "queue"), "A/B 群都不能收到附件");
});

test("粘贴确认：同群跳到旧消息（只变阅读位置）仍可发送", async () => {
  const { ctx, calls, state } = makePasteCtx();
  const target = ctx.cpPasteTarget();
  state.view += 1;                         // readGen/viewGen 变化，但发送目标没变
  ctx.cpConfirmPaste = () => Promise.resolve(true);
  const ok = await ctx.cpPasteRun([{ name: "a.png" }], target);
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(calls, [["queue", "a.png", ""]]);
});

test("粘贴确认：切到合并视图/合并范围变化，取消", async () => {
  const { ctx, calls, S } = makePasteCtx();
  const target = ctx.cpPasteTarget();
  S.merge = true;                          // 视图变成合并时间线
  ctx.cpConfirmPaste = () => Promise.resolve(true);
  await ctx.cpPasteRun([{ name: "a.png" }], target);
  assert.ok(!calls.some((x) => x[0] === "queue"));
  assert.ok(calls.some((x) => x[0] === "toast"));
});

// ── 发送框按键优先级 ───────────────────────────────────
function makeKeyCtx() {
  const ctx = vm.createContext({});
  vm.runInContext(extract("cpKeyAction"), ctx);
  return ctx;
}

test("@ 联想按键：Enter/Tab 选人，Ctrl/Cmd+Enter 换行，加载中不发送", () => {
  const c = makeKeyCtx();
  const items = [{ id: 1 }, { id: 2 }];
  const key = (k, opt) => c.cpKeyAction(Object.assign({ key: k }, opt || {}),
                                        { open: true, items, quote: false });
  assert.strictEqual(key("Enter"), "mn-pick");
  assert.strictEqual(key("Tab"), "mn-pick");
  assert.strictEqual(key("Enter", { ctrlKey: true }), "newline");
  assert.strictEqual(key("Enter", { metaKey: true }), "newline");
  assert.strictEqual(key("Enter", { shiftKey: true }), "pass");
  assert.strictEqual(c.cpKeyAction({ key: "Enter" },
    { open: true, items: [], quote: false }), "mn-wait");
  assert.strictEqual(c.cpKeyAction({ key: "Tab" },
    { open: true, items: [], quote: false }), "pass");
});

test("@ 联想按键：输入法组字期间方向键/Enter 全部交给输入法", () => {
  const c = makeKeyCtx();
  for (const k of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) {
    assert.strictEqual(c.cpKeyAction({ key: k, isComposing: true },
      { open: true, items: [{ id: 1 }], quote: true }), "ime");
    assert.strictEqual(c.cpKeyAction({ key: k, keyCode: 229 },
      { open: true, items: [{ id: 1 }], quote: true }), "ime");
  }
});

test("@ 联想按键：没开联想时 Enter 发送、Ctrl+Enter 换行、Shift+Enter 放行", () => {
  const c = makeKeyCtx();
  assert.strictEqual(c.cpKeyAction({ key: "Enter" }, { open: false, items: [] }), "send");
  assert.strictEqual(c.cpKeyAction({ key: "Enter", ctrlKey: true }, { open: false, items: [] }), "newline");
  assert.strictEqual(c.cpKeyAction({ key: "Enter", metaKey: true }, { open: false, items: [] }), "newline");
  assert.strictEqual(c.cpKeyAction({ key: "Enter", shiftKey: true }, { open: false, items: [] }), "pass");
  assert.strictEqual(c.cpKeyAction({ key: "Escape" }, { open: false, items: [], quote: true }), "quote-close");
});

test("@ 联想连续按键：Ctrl+Enter 换行后旧候选关闭，紧接着 Enter 走发送", () => {
  const calls = [];
  const MN = { open: true, active: 0, items: [{ name: "阿明" }] };
  const ta = {
    value: "你好 @", selectionStart: 4, selectionEnd: 4,
    setRangeText(text, s, e) {
      this.value = this.value.slice(0, s) + text + this.value.slice(e);
      this.selectionStart = this.selectionEnd = s + text.length;
    },
  };
  const ctx = vm.createContext({
    MN,
    ta,
    mnClose: () => { MN.open = false; calls.push("mn-close"); },
    cpResize: () => {}, cpSyncSendBtn: () => {},
  });
  ["cpKeyAction", "cpInsertNewline"].forEach((n) => vm.runInContext(extract(n), ctx));

  assert.strictEqual(ctx.cpKeyAction({ key: "Enter", ctrlKey: true },
    { open: MN.open, items: MN.items }), "newline");
  ctx.cpInsertNewline(ta);
  assert.strictEqual(ta.value, "你好 @\n", "换行必须保留");
  assert.strictEqual(MN.open, false, "换行后旧联想应关闭");
  assert.deepStrictEqual(calls, ["mn-close"]);
  assert.strictEqual(ctx.cpKeyAction({ key: "Enter" },
    { open: MN.open, items: MN.items }), "send", "下一次 Enter 应走发送，而不是选旧候选");
});

test("表情分类：热门 / 其他 / 系列 / 官方收藏 / 我的收藏（表情包已合并进我的收藏），且旧数据无 c 时归到其他", () => {
  const c = makeCtx({ fns: ["cpEmojiGroups", "cpEmojiItems"] });
  c.S.emojiItems = [
    { p: "[热门1]", u: "u1", c: "", hot: true },
    { p: "[旧数据]", u: "u2", c: "", hot: false },
    { p: "[其他1]", u: "u3", c: "其他", hot: false },
    { p: "[复仇1]", u: "u4", c: "复仇者联盟", hot: false },
    { p: "[复仇2]", u: "u5", c: "复仇者联盟", hot: false },
    { p: "[小黄人1]", u: "u6", c: "小黄人", hot: false },
  ];
  // vm 里生成的数组跨 realm，deepStrictEqual 会因原型不同失败；统一拼字符串比较。
  const groups = Array.from(c.cpEmojiGroups(), (g) => g.key).join("|");
  assert.strictEqual(groups, "hot|cat:复仇者联盟|cat:其他|cat:小黄人|official|fav");
  const empty = makeCtx({ fns: ["cpEmojiGroups"] });
  empty.S.emojiItems = [];
  assert.strictEqual(Array.from(empty.cpEmojiGroups(), (g) => g.key).join("|"),
    "hot|official|fav", "表情表还没加载时也要有官方收藏 / 我的收藏页");
  assert.strictEqual(Array.from(c.cpEmojiItems("hot"), (x) => x.p).join("|"), "[热门1]");
  assert.strictEqual(Array.from(c.cpEmojiItems("cat:其他"), (x) => x.p).join("|"), "[旧数据]|[其他1]");
  assert.strictEqual(Array.from(c.cpEmojiItems("cat:复仇者联盟"), (x) => x.p).join("|"), "[复仇1]|[复仇2]");
  assert.strictEqual(Array.from(c.cpEmojiItems("cat:小黄人"), (x) => x.p).join("|"), "[小黄人1]");
  assert.strictEqual(c.cpEmojiItems("all").length, 6);
});

test("@提及识别：顿号 / 紧贴汉字 / 句末标点都能识别（分享打码不漏）", () => {
  const ctx = vm.createContext({
    S: { emoji: {} }, LINK_PLAT: new Map(),
    linkKey: () => "", linkBadgeOf: () => null, shareHttpsUrl: (s) => s,
    esc: (s) => String(s == null ? "" : s), console,
  });
  vm.runInContext(extract("richText"), ctx);
  const out = ctx.richText("谢谢，@小红 新年好、@小蓝 谢谢。紧贴@小明", { mention: (n) => "群友" + n });
  assert.ok(out.includes("@群友小红"), "普通提及");
  assert.ok(out.includes("@群友小蓝"), "顿号后的 @ 必须识别");
  assert.ok(out.includes("@群友小明"), "紧贴汉字的 @ 必须识别");
  assert.ok(!/@小蓝/.test(out), "不能残留原昵称");
});

test("打码：单字昵称在系统行里也要替换（红包「柠 发了一个红包」）", () => {
  const text = { nodeValue: "柠 发了一个红包" };
  let done = 0;
  const ctx = vm.createContext({
    document: { createTreeWalker: () => ({ currentNode: text, nextNode: () => (done++ ? null : text) }) },
    NodeFilter: { SHOW_TEXT: 4 }, console,
  });
  vm.runInContext(extract("scMaskLooseText"), ctx);
  ctx.scMaskLooseText({}, { nameMap: new Map([["柠", "42"]]), mention: () => "群友7" }, []);
  assert.strictEqual(text.nodeValue, "群友7 发了一个红包");
});

test("cpVisible：分享挑选模式（pick-mode）下发送栏不可用", () => {
  const box = { classList: { contains: () => false } };
  let pick = false;
  const ctx = vm.createContext({
    $: () => box,
    document: { body: { classList: { contains: (c) => c === "pick-mode" && pick } } },
    getComputedStyle: () => ({ display: "block", visibility: "visible" }),
  });
  vm.runInContext(extract("cpVisible"), ctx);
  assert.strictEqual(ctx.cpVisible(), true);
  pick = true;
  assert.strictEqual(ctx.cpVisible(), false, "分享挑选时必须判定为不可发送");
});

test("分享挑选：折叠 / 防诈 / 黑名单隐藏的消息默认不进「全选本屏」", () => {
  const mk = (mid, cls) => ({ dataset: { mid }, classList: { contains: (c) => cls.includes(c) } });
  const nodes = [mk("1", []), mk("2", ["compact-hidden"]), mk("3", ["notice-hidden"]),
                 mk("4", ["blk-hide"]), mk("5", ["blk-hide", "blk-open"])];
  const ctx = vm.createContext({ listEl: { querySelectorAll: () => nodes } });
  vm.runInContext(extract("shareSelectableNodes"), ctx);
  assert.strictEqual(ctx.shareSelectableNodes().map((n) => n.dataset.mid).join(","), "1,5");
});

test("草稿：按群保存 / 恢复正文与引用，切回来能接着写", () => {
  const c = makeComposerCtx({ fns: ["cpDraftKey", "cpDraftSaveTo", "cpDraftLoad"] });
  const ta = c.$("cp-text");
  ta.value = "仅给A";
  c.CP.quote = { gid: 111, mid: "9" };
  c.cpDraftSaveTo(111);
  ta.value = ""; c.CP.quote = null;
  c.cpDraftLoad(111);
  assert.strictEqual(ta.value, "仅给A", "切回原群要恢复草稿");
  assert.strictEqual(c.CP.quote.mid, "9", "引用条也要恢复");
  c.cpDraftLoad(222);
  assert.strictEqual(ta.value, "", "另一个群不能带别人的草稿");
  assert.strictEqual(c.CP.quote, null);
});

test("草稿：同一群换账号互不可见（A 的草稿不会被 B 继承）", () => {
  const c = makeComposerCtx({ fns: ["cpDraftKey", "cpDraftSaveTo", "cpDraftLoad"] });
  const ta = c.$("cp-text");
  ta.value = "A的私人草稿";
  c.CP.cred = "cred-A";
  c.cpDraftSaveTo(111);
  c.CP.cred = "cred-B";                 // 服务换号重启：页面凭证变了
  c.cpDraftLoad(111);
  assert.strictEqual(ta.value, "", "换号后 B 不能看到 A 的草稿");
  assert.strictEqual(c.CP.quote, null);
  c.CP.cred = "cred-A";                 // 切回 A
  c.cpDraftLoad(111);
  assert.strictEqual(ta.value, "A的私人草稿", "切回原账号要恢复草稿");
});

test("发送闸门：身份未知 / 凭证不一致 / 切换中一律拒绝发送", () => {
  const c = makeComposerCtx({ fns: ["cpCanSendNow"] });
  c.S.send = { cred: "A" };
  c.CP.cred = "A";
  assert.strictEqual(c.cpCanSendNow(), true);
  c.CP.cred = "B";
  assert.strictEqual(c.cpCanSendNow(), false, "凭证不一致必须拒绝");
  c.CP.cred = "A";
  c.CP.identityPending = true;
  assert.strictEqual(c.cpCanSendNow(), false, "正在切换账号必须拒绝");
  c.CP.identityPending = false;
  c.S.send = { cred: "" };
  assert.strictEqual(c.cpCanSendNow(), false, "没有凭证必须拒绝");
});

test("实况视频旋转兜底：近方形照片不能被误转 90°", () => {
  const ctx = vm.createContext({ Math, isFinite });
  vm.runInContext(extract("liveNeedsRotate"), ctx);
  const f = ctx.liveNeedsRotate;
  // 真机踩到的那条：照片 1222×1280、视频 1440×1508（本身是正的）
  assert.strictEqual(f(1440, 1508, 1222, 1280), false, "近方形不能被当成 90° 错位");
  assert.strictEqual(f(1308, 1744, 960, 1280), false, "已转正的竖屏视频不能再转");
  assert.strictEqual(f(960, 1280, 960, 1280), false, "方向一致不动");
  assert.strictEqual(f(1280, 960, 1280, 960), false, "横屏一致不动");
  assert.strictEqual(f(1080, 1080, 960, 1280), false, "方形视频无从判断，不动");
  assert.strictEqual(f(0, 0, 960, 1280), false, "拿不到尺寸时不动");
  // 真正的 90° 错位（照片 3:4 竖、视频 4:3 横）才补旋转
  assert.strictEqual(f(1920, 1440, 960, 1280), true);
  assert.strictEqual(f(1440, 1920, 1280, 960), true);
});

test("发送键：长按 Enter 的自动重复不产生第二次发送", () => {
  const c = makeComposerCtx({ fns: ["cpKeyAction"] });
  assert.strictEqual(c.cpKeyAction({ key: "Enter", repeat: true }, {}), "repeat");
  assert.strictEqual(c.cpKeyAction({ key: "Enter" }, {}), "send");
  assert.strictEqual(c.cpKeyAction({ key: "Enter", isComposing: true }, {}), "ime");
});

test("消息呈现：v6 五档默认值、直读、自定义内容列表与展示优化三档默认优化", () => {
  const sections = [{ rows: [
    ["greet", "", ""], ["night", "", ""], ["rp:thanks", "", ""],
    ["sys:fraud", "", ""], ["redpacket", "", ""], ["rp:got", "", ""],
    ["content:festival", "", ""], ["content:keyword", "", ""],
  ] }];
  const optDefs = [
    ["linkCards", "", ""], ["quoteParse", "", ""], ["textEnhance", "", ""],
    ["systemTemplate", "", ""], ["mediaCards", "", ""],
  ];
  function mk(store) {
    const ls = Object.assign({}, store);
    const ctx = vm.createContext({
      Math, Number, Object, JSON,
      PRESENT_LS: "wcd.present", PRESENT_SECTIONS: sections,
      PRESENT_TREATS: ["raw", "capsule", "compact", "fold", "hide"],
      PRESENT_OPT_MODES: ["raw", "official", "enhanced"],
      PRESENT_OPT_LABEL: { raw: "原文", official: "官方", enhanced: "优化" },
      PRESENT_OPT_DEFS: optDefs,
      localStorage: { getItem: (k) => (k in ls ? ls[k] : null), setItem: (k, v) => { ls[k] = String(v); } },
      S: { hideFraud: true },
    });
    for (const n of ["presentLabelOf", "presentDefaultTier", "presentDefaults", "presentAllowedMap",
                     "readPresent", "writePresent", "presentTreat", "presentLowActive", "presentOpt"]) {
      vm.runInContext(extract(n), ctx);
    }
    return ctx;
  }
  // 全新用户默认：系统消息/红包/撤回=胶囊，红包感谢语=精简，早安/晚安=折叠，节日祝福语=折叠，关键词=胶囊，展示优化三档默认优化
  let c = mk({});
  c.S.present = c.readPresent();
  assert.strictEqual(c.S.present.v, 6);
  assert.strictEqual(c.S.present.reduce["sys:fraud"], "capsule");
  assert.strictEqual(c.S.present.reduce.redpacket, "capsule");
  assert.strictEqual(c.S.present.reduce["rp:got"], "capsule");
  assert.strictEqual(c.S.present.reduce["rp:thanks"], "compact");
  assert.strictEqual(c.S.present.reduce.greet, "fold");
  assert.strictEqual(c.S.present.reduce.night, "fold");
  assert.strictEqual(c.S.present.reduce["content:festival"], "fold");
  assert.strictEqual(c.S.present.reduce["content:keyword"], "capsule");
  assert.strictEqual(JSON.stringify(c.S.present.custom), JSON.stringify({ festival: [], keyword: [] }));
  assert.strictEqual(c.presentTreat("greet"), "fold");
  assert.strictEqual(c.presentTreat("rp:thanks"), "compact");
  assert.strictEqual(c.presentTreat("sys:fraud"), "capsule");
  optDefs.forEach(([k]) => assert.strictEqual(c.presentOpt(k), "enhanced", "展示优化默认应为优化：" + k));
  // v5 直读升级：保存过的五档/三档值保留，缺省字段补默认；新增的自定义列表为空
  c = mk({ "wcd.present": JSON.stringify({ v: 5, reduce: { greet: "raw", "rp:thanks": "fold" },
    optimize: { linkCards: "official", quoteParse: "raw" } }) });
  c.S.present = c.readPresent();
  assert.strictEqual(c.S.present.v, 6);
  assert.strictEqual(c.S.present.reduce.greet, "raw");
  assert.strictEqual(c.S.present.reduce["rp:thanks"], "fold");
  assert.strictEqual(c.S.present.reduce.night, "fold");
  assert.strictEqual(c.S.present.reduce["content:festival"], "fold");
  assert.strictEqual(c.S.present.custom.festival.length, 0);
  assert.strictEqual(c.presentOpt("linkCards"), "official");
  assert.strictEqual(c.presentOpt("quoteParse"), "raw");
  assert.strictEqual(c.presentOpt("textEnhance"), "enhanced");
  // v6 自定义列表直读：去首尾空白、去重（大小写不敏感）
  c = mk({ "wcd.present": JSON.stringify({ v: 6, reduce: {},
    custom: { festival: [" 中秋快乐！ ", "", "中秋快乐！"], keyword: ["红包", " 红包 ", "aa", "AA"] } }) });
  c.S.present = c.readPresent();
  assert.strictEqual(JSON.stringify(c.S.present.custom),
    JSON.stringify({ festival: ["中秋快乐！"], keyword: ["红包", "aa"] }));
  // v4（上一版默认官方）升级：五档/加强保留，展示优化统一回到默认优化
  c = mk({ "wcd.present": JSON.stringify({ v: 4, reduce: { greet: "raw", "rp:thanks": "fold" },
    enhance: { ownerBubble: false, antiRecall: true },
    optimize: { linkCards: "official", quoteParse: "raw" } }) });
  c.S.present = c.readPresent();
  assert.strictEqual(c.S.present.v, 6);
  assert.strictEqual(c.S.present.reduce.greet, "raw");
  assert.strictEqual(c.S.present.enhance.ownerBubble, false);
  assert.strictEqual(c.presentOpt("linkCards"), "enhanced");
  assert.strictEqual(c.presentOpt("quoteParse"), "enhanced");
  // v3 旧布尔开关升级：五档保留；显式关掉的走官方，其余走优化
  c = mk({ "wcd.present": JSON.stringify({ v: 3, reduce: { greet: "raw", "rp:thanks": "fold" },
    optimize: { linkCards: true, mediaCards: false } }) });
  c.S.present = c.readPresent();
  assert.strictEqual(c.S.present.v, 6);
  assert.strictEqual(c.S.present.reduce.greet, "raw");
  assert.strictEqual(c.presentOpt("linkCards"), "enhanced");
  assert.strictEqual(c.presentOpt("mediaCards"), "official");
  // 旧版 v2/v1 设置（重做版未发布，无旧用户迁移）：直接回到默认
  c = mk({ "wcd.compact": "0", "wcd.present": JSON.stringify({ v: 2, reduce: { greet: "normal", "rp:thanks": "fold" } }) });
  c.S.present = c.readPresent();
  assert.strictEqual(c.S.present.v, 6);
  assert.strictEqual(c.S.present.reduce.greet, "fold");
  assert.strictEqual(c.S.present.reduce["rp:thanks"], "compact");
  assert.strictEqual(c.presentTreat("sys:fraud"), "capsule");
  // 渲染层不再依赖 S.compact
  c.S.compact = false;
  assert.strictEqual(c.presentTreat("greet"), "fold");
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("ok   " + name);
    } catch (e) {
      failed += 1;
      console.error("FAIL " + name + "\n     " + (e && e.message));
    }
  }
  console.log("\nfrontend: " + (tests.length - failed) + "/" + tests.length + " passed");
  process.exit(failed ? 1 : 0);
})();
