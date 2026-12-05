// 表态实时同步 · 前端数据层回归（Node vm，无需浏览器/网络）
// 覆盖：gid+mid 定位、空列表明确清除、切群缓存/合并双栏数据同步、覆盖缓存上限、
//       DOM 更新前核对消息所属群。真实 app.js 代码按函数抽取执行。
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
  let depth = 0, i = openIdx;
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
  assert(m, "app.js 里找不到函数 " + name);
  const openParen = SRC.indexOf("(", m.index);
  const closeParen = paramsEnd(SRC, openParen);
  const bodyOpen = SRC.indexOf("{", closeParen);
  const bodyClose = blockEnd(SRC, bodyOpen);
  return SRC.slice(m.index, bodyClose);
}

function makeSandbox(extra) {
  const S = {
    items: [],
    groupCache: {},
    jumpStack: [],
    attOv: new Map(),
    merge: false,
    mergeGids: [],
    current: 111,
    emoji: {},
  };
  const calls = [];
  const sandbox = Object.assign({
    S,
    ATT_OV_LIMIT: 400,
    Number,
    String,
    Array,
    Map,
    Set,
    Math,
    CSS: { escape: (s) => String(s) },
    listEl: { querySelector: () => null },
    el: (tag, cls) => ({ tag, className: cls || "", innerHTML: "", children: [],
                         appendChild(n) { this.children.push(n); } }),
    attChipHtml: (a) => a.name,
    updateAttitudeDom: (gid, mid) => calls.push(["dom", gid, mid]),
    scheduleMgSettle: (ms) => calls.push(["layout", ms]),
  }, extra || {});
  vm.createContext(sandbox);
  for (const fn of ["attKey", "attitudeFor", "rememberAttitude", "applyAttitudeUpdate"]) {
    vm.runInContext(extract(fn), sandbox);
  }
  sandbox.calls = calls;
  return sandbox;
}

function msg(gid, mid, attitudes) {
  return { gid, mid, attitudes: attitudes || [] };
}

function test(name, fn) {
  try { fn(); console.log("  PASS  " + name); }
  catch (e) { console.log("  FAIL  " + name + "\n        " + e.stack); process.exitCode = 1; }
}

console.log("attitude_live.test.js");

test("按 gid+mid 更新当前列表与所有群缓存（切群后不丢）", () => {
  const sb = makeSandbox();
  const m1 = msg(111, "9000000000000002", [{ name: "旧", count: 1 }]);
  const m2 = msg(222, "9000000000000003", [{ name: "另一个群", count: 1 }]);
  const cache111 = { items: [m1] };
  const cacheMerge = { items: [m1, m2] };
  sb.S.items = cache111.items;
  sb.S.groupCache = { 111: cache111, 222: { items: [m2] }, merge: cacheMerge };
  const ok = sb.applyAttitudeUpdate({ type: "attitude", gid: 111,
    mid: "9000000000000002", attitudes: [{ name: "赞", count: 2 }] });
  assert.strictEqual(ok, true);
  assert.deepStrictEqual(m1.attitudes, [{ name: "赞", count: 2 }]);
  assert.deepStrictEqual(m2.attitudes, [{ name: "另一个群", count: 1 }]);
  assert.deepStrictEqual(sb.attitudeFor(m1), [{ name: "赞", count: 2 }]);
  assert.deepStrictEqual(sb.calls, [["dom", 111, "9000000000000002"]]);
});

test("空列表是明确清除：覆盖层保留 []，不回退旧 attitudes", () => {
  const sb = makeSandbox();
  const m = msg(111, "9000000000000002", [{ name: "旧", count: 1 }]);
  sb.S.items = [m]; sb.S.groupCache = { 111: { items: sb.S.items } };
  sb.applyAttitudeUpdate({ type: "attitude", gid: 111, mid: m.mid, attitudes: [] });
  assert.deepStrictEqual(m.attitudes, []);
  assert.strictEqual(sb.S.attOv.has("111:" + m.mid), true);
  assert.deepStrictEqual(sb.S.attOv.get("111:" + m.mid), []);
  assert.deepStrictEqual(sb.attitudeFor(m), []);
});

test("引用回跳快照同步：覆盖缓存被淘汰也不恢复旧表态", () => {
  const sb = makeSandbox();
  const m = msg(111, "9000000000000002", [{ name: "旧", count: 1 }]);
  sb.S.jumpStack = [{ items: [m] }];
  sb.applyAttitudeUpdate({ type: "attitude", gid: 111, mid: m.mid, attitudes: [] });
  sb.S.attOv.clear();
  assert.deepStrictEqual(sb.attitudeFor(m), []);
});

test("gid 不符不更新别的群同 mid 的消息，也不改 DOM", () => {
  const sb = makeSandbox();
  const m = msg(111, "9000000000000002", [{ name: "旧", count: 1 }]);
  sb.S.items = [m];
  sb.S.groupCache = { 111: { items: [m] } };
  sb.applyAttitudeUpdate({ type: "attitude", gid: 222, mid: m.mid,
    attitudes: [{ name: "不应生效", count: 9 }] });
  assert.deepStrictEqual(m.attitudes, [{ name: "旧", count: 1 }]);
  assert.deepStrictEqual(sb.calls, []);
});

test("合并视图只在包含该群时才改 DOM", () => {
  const sb = makeSandbox();
  sb.S.merge = true;
  sb.S.current = 111;
  sb.S.mergeGids = [111, 222];
  const m = msg(222, "9000000000000003", []);
  sb.S.items = [m];
  sb.applyAttitudeUpdate({ type: "attitude", gid: 222, mid: m.mid,
    attitudes: [{ name: "赞", count: 1 }] });
  assert.deepStrictEqual(sb.calls, [["dom", 222, m.mid]]);
  sb.S.mergeGids = [111];
  sb.applyAttitudeUpdate({ type: "attitude", gid: 222, mid: m.mid, attitudes: [] });
  assert.strictEqual(sb.calls.length, 1);
});

test("临时覆盖缓存有上限，且新写入淘汰最旧", () => {
  const sb = makeSandbox();
  for (let i = 0; i < 405; i++) sb.applyAttitudeUpdate({
    type: "attitude", gid: 111, mid: String(9000000000000000 + i), attitudes: [],
  });
  assert.strictEqual(sb.S.attOv.size, 400);
  assert.strictEqual(sb.S.attOv.has("111:9000000000000000"), false);
  assert.strictEqual(sb.S.attOv.has("111:9000000000000404"), true);
});

test("非法事件（缺 gid/mid/attitudes）不改数据、不抛异常", () => {
  const sb = makeSandbox();
  const m = msg(111, "9000000000000002", [{ name: "旧", count: 1 }]);
  sb.S.items = [m];
  assert.strictEqual(sb.applyAttitudeUpdate(null), false);
  assert.strictEqual(sb.applyAttitudeUpdate({ gid: 111, mid: "", attitudes: [] }), false);
  assert.strictEqual(sb.applyAttitudeUpdate({ gid: 111, mid: m.mid, attitudes: null }), false);
  assert.deepStrictEqual(m.attitudes, [{ name: "旧", count: 1 }]);
});

test("DOM 更新核对消息 data-gid：正确群更新、错误群/空覆盖清除", () => {
  const sb = makeSandbox();
  const atts = { removed: false, innerHTML: "", remove() { this.removed = true; } };
  const body = { children: [], appendChild(n) { this.children.push(n); } };
  let current = null;
  const node = {
    dataset: { mid: "9000000000000002", gid: "222" },
    querySelector(sel) { return sel === ".m-atts" ? current : body; },
    closest() { return { dataset: { gid: "222" } }; },
  };
  sb.listEl = { querySelector: () => node };
  sb.S.attOv = new Map([["222:9000000000000002", [{ name: "赞", count: 1 }]]]);
  vm.runInContext(extract("updateAttitudeDom"), sb);
  sb.updateAttitudeDom(111, "9000000000000002");       // gid 不符
  assert.strictEqual(body.children.length, 0);
  sb.S.merge = true;
  sb.updateAttitudeDom(222, "9000000000000002");       // 正确群：新建 chips
  assert.strictEqual(body.children.length, 1);
  current = atts;
  sb.S.attOv.set("222:9000000000000002", []);
  sb.updateAttitudeDom(222, "9000000000000002");       // 空列表：移除
  assert.strictEqual(atts.removed, true);
  assert.deepStrictEqual(sb.calls, [["layout", 30], ["layout", 30]]);
});
