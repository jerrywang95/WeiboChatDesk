// 搜索请求竞态回归：最新条件生效，迟到响应不能覆盖；清空条件清结果；切群丢弃。
// 另覆盖成员名解析回填、筛选下拉（facets）在 A→B→A / 切群时的迟到响应。
// 不依赖浏览器，从 app.js 抽出真实函数跑 vm。
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

function extract(name) {
  const re = new RegExp("(?:async\\s+)?function\\s+" + name + "\\s*\\(");
  const m = re.exec(SRC);
  assert(m, "app.js 找不到函数 " + name);
  let i = SRC.indexOf("{", SRC.indexOf(")", SRC.indexOf("(", m.index)) + 1);
  let depth = 0;
  for (; i < SRC.length; i++) {
    const ch = SRC[i];
    if (ch === "'" || ch === '"' || ch === "`") {   // 简单跳过字符串，源码里没有含大括号的复杂模板
      const q = ch; i++;
      while (i < SRC.length && SRC[i] !== q) { if (SRC[i] === "\\") i++; i++; }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return SRC.slice(m.index, i + 1);
  }
  throw new Error("unbalanced " + name);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function makeCtx() {
  const state = { kinds: [], flags: [], hours: [], ext: "", domain: "", platform: "", exclude: "" };
  const els = {
    "s-q": { value: "词" }, "s-sender": { value: "" }, "s-from": { value: "" },
    "s-to": { value: "" }, "s-order": { value: "desc" },
    "s-results": {
      children: [], _html: "",
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = v; if (!v) this.children = []; },
      appendChild(n) { this.children.push(n); },
    },
    "s-meta": { textContent: "" }, "s-run": { disabled: false },
  };
  const calls = [], toasts = [], results = [];
  const ctx = vm.createContext({
    S: {
      current: 111, merge: false, mergeGids: [], searchCursor: null,
      _searchSeq: 0, _searchBusy: false, _searchHasMore: false, _searchCount: 0,
    },
    state,
    els,
    calls,
    toasts,
    results,
    $: (id) => els[id] || null,
    URLSearchParams,
    resolveSenderInput: async () => true,
    searchFilterState: () => state,
    searchResultEl: (m) => ({ mid: m.mid }),
    toast: (m) => toasts.push(m),
    api: (url) => {
      const d = deferred();
      calls.push({ url, d });
      return d.promise;
    },
  });
  ["searchScopeKey", "searchCancel", "runSearch"].forEach((n) =>
    vm.runInContext(extract(n), ctx));
  return { ctx, state, els, calls, toasts, results };
}

function resetResults(c) {
  c.els["s-results"].children = [];
}
function mids(c) { return c.els["s-results"].children.map((x) => x.mid); }

function makeSenderCtx() {
  const loads = [], picks = [], menus = [], toasts = [];
  const els = {
    "s-sender-input": { value: "测试员" },
    "s-sender": { value: "" },
    "s-sender-menu": { hidden: false },
  };
  const ctx = vm.createContext({
    S: { current: 111, merge: false, mergeGids: [], _searchSeq: 1 },
    $: (id) => els[id] || null,
    loadSenders: () => {
      const d = deferred();
      loads.push(d);
      return d.promise;
    },
    senderList: () => [{ sender_id: 42, name: "测试员" }],
    pickSender: (v, label, opts) => picks.push({ v, label, opts }),
    renderSenderMenu: (raw) => menus.push(raw),
    toast: (m) => toasts.push(m),
  });
  ["searchScopeKey", "resolveSenderInput"].forEach((n) =>
    vm.runInContext(extract(n), ctx));
  return { ctx, els, loads, picks, menus, toasts };
}

function makeFacetCtx() {
  const calls = [], fills = [], toasts = [];
  const ctx = vm.createContext({
    S: { current: 111, merge: false, mergeGids: [] },
    api: (url) => {
      const d = deferred();
      calls.push({ url, d });
      return d.promise;
    },
    fillFacetSelect: (id, items) => fills.push({ id, items }),
    toast: (m) => toasts.push(m),
  });
  vm.runInContext("var _facetsFor = ''; var _facetsLoading = ''; var _facetsSeq = 0;", ctx);
  ["searchScopeKey", "loadFacets"].forEach((n) =>
    vm.runInContext(extract(n), ctx));
  return { ctx, calls, fills, toasts };
}

function makeSelect(value) {
  return {
    value: value || "",
    options: [{ value: "" }],
    _html: "",
    get innerHTML() { return this._html; },
    set innerHTML(v) {
      this._html = v;
      this.options = [...v.matchAll(/value="([^"]*)"/g)].map((m) => ({ value: m[1] }));
      if (!this.options.some((o) => o.value === this.value)) this.value = "";
    },
  };
}

function makeSwitchCtx() {
  const calls = [], toasts = [];
  const els = {
    "s-ext": makeSelect("old.ext"),
    "s-platform": makeSelect("oldplat"),
    "s-domain": makeSelect("old.example"),
  };
  const ctx = vm.createContext({
    S: {
      current: 111, merge: false, mergeGids: [111, 222], mode: "live",
      items: [], groupCache: {}, read: {}, panel: "search",
      userAwayBottom: false, restoring: false,
    },
    els,
    calls,
    toasts,
    $: (id) => els[id] || null,
    localStorage: { setItem() {} },
    api: (url) => {
      const d = deferred();
      calls.push({ url, d });
      return d.promise;
    },
    navLog() {}, takeOverJumpNav: () => true, clearJumpStack() {},
    captureSeenRead() {},
    searchCancel() {}, saveViewState() {}, restoreCancel() {}, hidePill() {},
    bootPinEnd() {}, hideBanner() {}, updateChatHeader() {}, renderGroups() {},
    updateLoadBottom() {}, renderAll() {}, updateLoadTop() {}, scrollToBottom() {},
    restoreScroll() {}, pillAdd() {}, requestAnimationFrame() {},
    revealNotifyTarget() {}, jumpToFirstUnread() {}, scheduleMarkRead() {},
    bootPinStart() {}, showCtxLoading() {}, hideCtxLoading() {},
    preloadImageDims: async () => {}, bootPinArm() {}, pinBottomWindow() {},
    bootReveal() {}, prefetchSenders() {}, updateFilterBadge() {},
    unreadSnapshot: () => ({ n: 0, first: null, items: [] }),
    posLanding: () => "bottom",
    armPillHold() {}, savedPosFor: () => null,
    startCtxCatchUp() {}, stopCtxCatchUp() {}, pillAddAfterAnchor() {},
    groupById: () => null,
    toast: (m) => toasts.push(m), esc: (s) => String(s == null ? "" : s),
    // 切群现在会刷新右侧面板 / 暂存加载期推送 / 记录被忽略的后续点击
    panelScopeChanged() {},
    loadGroupMetaFor() {}, scheduleApplyChatBg() {},
    takeLoadBuf: (items) => (Array.isArray(items) ? items.slice() : []),
    flushPendingNav() {},
    pendingNav: null,
  });
  vm.runInContext("var viewGen = 0; var pillPending = new Set(); var bootUnreadMid = null;"
    + " var bootRestorePos = null; var bootPillAfterMid = null;"
    + " var _facetsFor = ''; var _facetsLoading = ''; var _facetsSeq = 0;", ctx);
  ["searchScopeKey", "fillFacetSelect", "resetFacetSelects", "refreshFacetsForScope",
   "loadFacets", "selectGroup", "selectMerge", "mgUpReset", "mgAnyMore"].forEach((n) =>
    vm.runInContext(extract(n), ctx));
  return { ctx, els, calls, toasts };
}

(async () => {
  // 1. 图片请求还没回来时切到文件：文件生效，图片迟到也不能覆盖
  {
    const c = makeCtx();
    c.state.kinds = ["image"];
    const p1 = c.ctx.runSearch(false);
    await tick();
    c.state.kinds = ["file"];
    const p2 = c.ctx.runSearch(false);
    await tick();
    assert.strictEqual(c.calls.length, 2, "第二个条件必须真的发起请求");
    c.calls[1].d.resolve({ items: [{ mid: "file-1", ts: 2, id: 2 }], took_ms: 1 });
    await p2; await tick();
    c.calls[0].d.resolve({ items: [{ mid: "image-1", ts: 1, id: 1 }], took_ms: 2 });
    await p1; await tick();
    assert.deepStrictEqual(mids(c), ["file-1"], "迟到的图片结果不能覆盖当前文件结果");
    assert.ok(c.els["s-meta"].textContent.includes("1 条"));
  }

  // 2. 清空条件：清掉旧结果，旧请求回来也不能重新填
  {
    const c = makeCtx();
    c.state.kinds = ["image"];
    const p = c.ctx.runSearch(false);
    await tick();
    c.state.kinds = [];
    c.els["s-q"].value = "";
    await c.ctx.runSearch(false);
    assert.deepStrictEqual(mids(c), [], "清空条件应立即清结果");
    assert.ok(c.els["s-meta"].textContent.includes("输入关键词"));
    c.calls[0].d.resolve({ items: [{ mid: "stale", ts: 1, id: 1 }] });
    await p; await tick();
    assert.deepStrictEqual(mids(c), [], "清空后迟到的结果不能回填");
  }

  // 3. 切群：旧群的响应不能显示在新群
  {
    const c = makeCtx();
    c.state.kinds = ["image"];
    const p = c.ctx.runSearch(false);
    await tick();
    c.ctx.S.current = 222;
    c.calls[0].d.resolve({ items: [{ mid: "old-group", ts: 1, id: 1 }] });
    await p; await tick();
    assert.deepStrictEqual(mids(c), [], "切群后旧群结果必须丢弃");
  }

  // 4. resolveSenderInput：清空/切群/输入变化后，迟到的成员解析不能再回填或提示
  {
    const c = makeSenderCtx();
    const p = c.ctx.resolveSenderInput(1, "g:111");
    await tick();
    assert.strictEqual(c.loads.length, 1);
    c.els["s-sender-input"].value = "";
    c.ctx.S._searchSeq = 2;                 // 模拟点「清空」：代次变了
    c.loads[0].resolve();
    await p;
    assert.deepStrictEqual(c.picks, [], "清空后不能把旧成员填回");
    assert.deepStrictEqual(c.menus, [], "清空后不能再显示候选");
    assert.deepStrictEqual(c.toasts, [], "清空后不能再弹提示");
  }
  {
    const c = makeSenderCtx();
    const p = c.ctx.resolveSenderInput(1, "g:111");
    await tick();
    c.ctx.S.current = 222;                  // 模拟切群
    c.loads[0].resolve();
    await p;
    assert.deepStrictEqual(c.picks, []);
    assert.deepStrictEqual(c.menus, []);
    assert.deepStrictEqual(c.toasts, []);
  }
  {
    const c = makeSenderCtx();
    const p = c.ctx.resolveSenderInput(1, "g:111");
    await tick();
    c.els["s-sender-input"].value = "测试";   // 模拟改了输入
    c.loads[0].resolve();
    await p;
    assert.deepStrictEqual(c.picks, []);
    assert.deepStrictEqual(c.menus, []);
    assert.deepStrictEqual(c.toasts, []);
  }
  {
    const c = makeSenderCtx();
    const p = c.ctx.resolveSenderInput(1, "g:111");
    await tick();
    c.loads[0].resolve();
    await p;
    assert.deepStrictEqual(c.picks.map((x) => x.v), ["42"], "有效请求仍应正常回填");
  }

  // 5. loadFacets：快速 A→B→A，只有最后一次 A 能更新选项；A/B 迟到都丢弃
  {
    const c = makeFacetCtx();
    c.ctx.loadFacets();
    await tick();
    c.ctx.S.current = 222;
    c.ctx.loadFacets();
    await tick();
    c.ctx.S.current = 111;
    c.ctx.loadFacets();
    await tick();
    assert.strictEqual(c.calls.length, 3, "A→B→A 三次都要发请求，不能被旧 key 短路");
    c.calls[0].d.resolve({ exts: [], platforms: [], domains: [{ host: "A-old", count: 1 }] });
    await tick();
    assert.strictEqual(c.fills.length, 0, "第一次 A 的迟到响应不能上屏");
    c.calls[1].d.resolve({ exts: [], platforms: [], domains: [{ host: "B", count: 2 }] });
    await tick();
    assert.strictEqual(c.fills.length, 0, "B 的迟到响应不能覆盖当前 A");
    c.calls[2].d.resolve({ exts: [], platforms: [], domains: [{ host: "A-new", count: 3 }] });
    await tick();
    assert.strictEqual(JSON.stringify(c.fills.filter((x) => x.id === "s-domain").at(-1).items),
                       JSON.stringify([["A-new", "A-new", 3]]));
  }
  {
    const c = makeFacetCtx();
    c.ctx.S.current = 111;
    c.ctx.loadFacets();
    await tick();
    c.ctx.S.current = 222;
    c.ctx.loadFacets();
    await tick();
    c.calls[0].d.resolve({ exts: [], platforms: [], domains: [{ host: "A", count: 1 }] });
    await tick();
    assert.strictEqual(c.fills.length, 0, "A 晚于 B 返回时不能覆盖 B");
    c.calls[1].d.resolve({ exts: [], platforms: [], domains: [{ host: "B", count: 2 }] });
    await tick();
    assert.strictEqual(JSON.stringify(c.fills.filter((x) => x.id === "s-domain").at(-1).items),
                       JSON.stringify([["B", "B", 2]]));
  }
  {
    const c = makeFacetCtx();
    c.ctx.loadFacets();
    await tick();
    c.calls[0].d.reject(new Error("boom"));
    await tick();
    assert.strictEqual(vm.runInContext("_facetsFor", c.ctx), "");
    assert.strictEqual(vm.runInContext("_facetsLoading", c.ctx), "");
    c.ctx.loadFacets();
    await tick();
    assert.strictEqual(c.calls.length, 2, "失败后应允许重新加载");
  }

  {
    const c = makeFacetCtx();
    c.ctx.loadFacets();
    await tick();
    c.ctx.S.current = 222;                  // 只切群，不再发新请求
    c.calls[0].d.resolve({ exts: [], platforms: [], domains: [{ host: "A-only", count: 1 }] });
    await tick();
    assert.strictEqual(c.fills.length, 0, "响应所属群已不是当前群，不能更新选项");
  }

  // 6. 实际 selectGroup 入口：搜索面板打开时切群要清旧选项、请求新群并替换
  {
    const c = makeSwitchCtx();
    c.ctx.S.groupCache[222] = { items: [{}], mids: new Set(), hasMore: false, atBottom: true };
    await c.ctx.selectGroup(222);
    assert.strictEqual(c.ctx.S.current, 222);
    assert.strictEqual(c.calls.length, 1, "切到 B 群必须请求 B 的 facets");
    assert.ok(c.calls[0].url.includes("gid=222"), c.calls[0].url);
    assert.strictEqual(c.els["s-domain"].value, "", "等待期间旧域名选中值必须清掉");
    assert.strictEqual(c.els["s-ext"].value, "", "等待期间旧扩展名选中值必须清掉");
    assert.strictEqual(c.els["s-platform"].value, "", "等待期间旧平台选中值必须清掉");
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value), [""],
                           "等待期间只应保留「全部」");
    c.calls[0].d.resolve({
      exts: [{ ext: "txt", count: 2 }],
      platforms: [{ key: "weibo", label: "微博", count: 2 }],
      domains: [{ host: "b.example", count: 2 }],
    });
    await tick();
    assert.deepStrictEqual(c.els["s-ext"].options.map((o) => o.value), ["", "txt"]);
    assert.deepStrictEqual(c.els["s-platform"].options.map((o) => o.value), ["", "weibo"]);
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value), ["", "b.example"]);
    assert.strictEqual(c.els["s-domain"].value, "", "刷新选项后不要自动恢复旧选中值");
  }

  // 7. 进入合并视图：请求合并范围 facets；退出回单群也要重新请求
  {
    const c = makeSwitchCtx();
    c.ctx.S.groupCache["merge"] = { items: [{}], mids: new Set(), hasMore: false, atBottom: true };
    await c.ctx.selectMerge();
    assert.strictEqual(c.ctx.S.merge, true);
    assert.strictEqual(c.calls.length, 1, "进入合并视图必须请求合并范围的 facets");
    assert.ok(c.calls[0].url.includes("gids=111,222"), c.calls[0].url);
    assert.strictEqual(c.els["s-domain"].value, "");
    c.calls[0].d.resolve({
      exts: [], platforms: [], domains: [{ host: "merge.example", count: 2 }],
    });
    await tick();
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value),
                           ["", "merge.example"]);
    // 退出合并回单群 111
    c.ctx.S.groupCache[111] = { items: [{}], mids: new Set(), hasMore: false, atBottom: true };
    await c.ctx.selectGroup(111);
    assert.strictEqual(c.ctx.S.merge, false);
    assert.strictEqual(c.calls.length, 2, "退出合并也必须重新请求单群 facets");
    assert.ok(c.calls[1].url.includes("gid=111"), c.calls[1].url);
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value), [""],
                           "退出合并等待期间不能保留合并范围的选项");
    c.calls[1].d.resolve({ exts: [], platforms: [], domains: [{ host: "a.example", count: 3 }] });
    await tick();
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value),
                           ["", "a.example"]);
  }

  // 8. 实际 selectGroup 入口快速 A→B→A：B 的迟到响应不能覆盖 A
  {
    const c = makeSwitchCtx();
    c.ctx.S.groupCache[222] = { items: [{}], mids: new Set(), hasMore: false, atBottom: true };
    c.ctx.S.groupCache[111] = { items: [{}], mids: new Set(), hasMore: false, atBottom: true };
    await c.ctx.selectGroup(222);
    await c.ctx.selectGroup(111);
    assert.strictEqual(c.calls.length, 2);
    assert.ok(c.calls[0].url.includes("gid=222"));
    assert.ok(c.calls[1].url.includes("gid=111"));
    c.calls[0].d.resolve({ exts: [], platforms: [], domains: [{ host: "b-late.example", count: 1 }] });
    await tick();
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value), [""],
                           "B 的迟到响应不能上屏");
    c.calls[1].d.resolve({ exts: [], platforms: [], domains: [{ host: "a-current.example", count: 3 }] });
    await tick();
    assert.deepStrictEqual(c.els["s-domain"].options.map((o) => o.value),
                           ["", "a-current.example"]);
  }

  console.log("search race: 14/14 passed");
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
