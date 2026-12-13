// 灯箱飞行动画 + 卡片视频缩略图点击语义（不需要浏览器）。
// 从 app.js 按名字抽出真身，在 vm 沙箱里喂桩对象跑。
//
// 守两件事：
//   1. FLIP 的起始变换必须两个轴分开算（缩略图是 cover 裁过的，宽高比常和大图不同）；
//      旋转 90° 时局部轴与视觉轴互换，两个轴要跟着换。
//   2. 点视频缩略图只就地播放，不能顺带打开微博原文。实测的坑是：startVideo() 在
//      冒泡途中把卡片内容整块换掉，事件目标脱离文档，外层 .m-card 用 closest()
//      找不到 .c-video 祖先 → 播放和开链接同时发生。所以判定必须走 composedPath()。
// 运行：node tests/lightbox_motion.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

// —— 与 frontend_scope.test.js / card_video_click.test.js 相同的抽函数工具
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
  return SRC.slice(head, blockEnd(SRC, bodyOpen));
}

let n = 0;
function ok(cond, label) {
  assert(cond, label);
  n++;
}
const near = (a, b, eps) => Math.abs(a - b) <= (eps === undefined ? 1e-6 : eps);

// ── 1. 飞行起始变换：两轴分开缩 ─────────────────────────────
{
  const ctx = vm.createContext({ window: { innerWidth: 1200, innerHeight: 800 } });
  vm.runInContext(extract("lbBaseOf"), ctx);
  vm.runInContext(extract("lbFlight"), ctx);
  const flight = vm.runInContext("lbFlight", ctx);

  // 竖构图大图 1080×789，缩略图 300×220（cover 裁过，比例本来就不同）
  const node = { offsetWidth: 1080, offsetHeight: 789 };
  const from = { left: 324, top: 103, width: 300, height: 220 };
  const f = flight(node, from, false);
  ok(near(f.kx, 300 / 1080), "kx 应等于 缩略图宽/基座宽，实得 " + f.kx);
  ok(near(f.ky, 220 / 789), "ky 应等于 缩略图高/基座高，实得 " + f.ky);
  ok(!near(f.kx, f.ky, 1e-4), "两轴比例本来不同，不能共用同一个缩放值");
  ok(near(f.dx, (324 + 150) - 600), "dx 应等于 两中心水平差，实得 " + f.dx);
  ok(near(f.dy, (103 + 110) - 400), "dy 应等于 两中心垂直差，实得 " + f.dy);
  ok(f.rz === "", "不旋转时不该带 rotate");
}

// ── 2. 旋转 90°：视觉轴与局部轴互换 ────────────────────────
{
  const ctx = vm.createContext({ window: { innerWidth: 1200, innerHeight: 800 } });
  vm.runInContext(extract("lbBaseOf"), ctx);
  vm.runInContext(extract("lbFlight"), ctx);
  const flight = vm.runInContext("lbFlight", ctx);

  // 横向 1920×1080 的视频，CSS 转了 90° → 视觉上是竖的 1080×1920
  const node = { offsetWidth: 1920, offsetHeight: 1080 };
  const from = { left: 100, top: 200, width: 220, height: 300 };
  const f = flight(node, from, true);
  // 基座（视觉）宽高 = 1080 / 1920
  ok(near(f.kx, 300 / 1920), "旋转后 kx 应作用在局部 X（=视觉 Y），实得 " + f.kx);
  ok(near(f.ky, 220 / 1080), "旋转后 ky 应作用在局部 Y（=视觉 X），实得 " + f.ky);
  ok(f.rz === " rotate(90deg)", "旋转节点必须带上 rotate(90deg)");
}

// ── 3. transform 字符串：rotate 在 scale 左侧（先缩后转），两轴都写 ──
{
  const ctx = vm.createContext({});
  vm.runInContext(extract("lbFlightT"), ctx);
  const t = vm.runInContext("lbFlightT", ctx)({ kx: 0.2, ky: 0.3, dx: 10, dy: -20, rz: " rotate(90deg)" });
  ok(/^translate3d\(10\.00px,-20\.00px,0\) rotate\(90deg\) scale\(0\.2000,0\.3000\)$/.test(t),
    "飞行 transform 顺序/写法不对：" + t);
}

// ── 4. 静止态：图片落在 scale(fit)，函数顺序与飞行态一致 ─────
{
  const ctx = vm.createContext({});
  vm.runInContext("var lbzImg = { tag: 'img' }; var lbz = { s: 0.475, tx: 0, ty: 0 };", ctx);
  vm.runInContext(extract("lbRestT"), ctx);
  const restT = vm.runInContext("lbRestT", ctx);
  const img = vm.runInContext("lbzImg", ctx);
  const s1 = restT(img, false);
  ok(s1 === "translate3d(0.00px,0.00px,0) scale(0.4750,0.4750)",
    "图片静止态应是 scale(fit,fit)，实得 " + s1);
  const s2 = restT({ tag: "video" }, true);
  ok(s2 === "translate3d(0px,0px,0) rotate(90deg) scale(1,1)",
    "视频静止态应是 rotate 在前、scale(1,1) 在后，实得 " + s2);
  // 关键：两种状态的函数顺序必须一致（translate → rotate? → scale）
  ok(/translate3d\([^)]*\)( rotate\(90deg\))? scale\(/.test(s1)
    && /translate3d\([^)]*\)( rotate\(90deg\))? scale\(/.test(s2),
    "静止态与飞行态的函数顺序不一致，浏览器会退化成矩阵插值");
}

// ── 5. 卡片点击判定：composedPath 快照，目标被移除也命中 ────
{
  const ctx = vm.createContext({});
  vm.runInContext(extract("clickWithin"), ctx);
  const clickWithin = vm.runInContext("clickWithin", ctx);

  const videoBox = { nodeType: 1, matches: (s) => s === ".c-video" };
  const cardEl = { nodeType: 1, matches: (s) => s === ".m-card" };
  // 目标已被 startVideo() 换掉：closest 找不到任何东西（真实现场）
  const detached = { nodeType: 1, matches: () => false, closest: () => null };
  const ev = { target: detached, composedPath: () => [detached, videoBox, cardEl] };
  ok(clickWithin(ev, ".c-video"), "composedPath 里有 .c-video 时必须命中（目标已脱离文档也是）");

  const ev2 = { target: detached, composedPath: () => [detached, cardEl] };
  ok(!clickWithin(ev2, ".c-video"), "路径里没有 .c-video 时不能误判");

  // 老浏览器没有 composedPath：退回 closest
  const live = { nodeType: 1, matches: (s) => s === ".c-video", closest: () => videoBox };
  ok(clickWithin({ target: live }, ".c-video"), "没有 composedPath 时应退回 closest()");
}

// ── 6. cardElFor 端到端：点视频区不开链接，点正文开链接 ─────
{
  const opened = [];
  const ctx = vm.createContext({
    window: { open: (u) => opened.push(u) },
    shareHttpsUrl: (u) => u,
    el: (tag, cls) => ({
      tagName: String(tag).toUpperCase(), className: cls, dataset: {}, style: {},
      _on: {}, addEventListener(t, fn) { (this._on[t] = this._on[t] || []).push(fn); },
    }),
  });
  vm.runInContext(extract("clickWithin"), ctx);
  vm.runInContext(extract("cardElFor"), ctx);
  const cardElFor = vm.runInContext("cardElFor", ctx);
  const card = cardElFor({ video: { play: "http://cdn/a.mp4" } }, "https://weibo.com/1/abc");
  ok(card.tagName === "DIV", "有视频的卡片必须是 div（否则原生播放控件会被 <a> 吃掉）");
  const click = card._on.click && card._on.click[0];
  ok(!!click, "视频卡片应当挂了点击处理");

  const videoBox = { nodeType: 1, matches: (s) => s === ".c-video" };
  const detached = { nodeType: 1, matches: () => false, closest: () => null };
  click({ target: detached, composedPath: () => [detached, videoBox, card] });
  ok(opened.length === 0, "点视频缩略图不该打开微博原文，却打开了：" + opened.join(","));

  click({ target: detached, composedPath: () => [detached, card] });
  ok(opened.length === 1 && opened[0] === "https://weibo.com/1/abc", "点卡片正文仍应打开原文");
}

// ── 7. 缩略图点击处理必须自己截断冒泡（源码级，防回归） ─────
{
  const body = extract("videoCard");
  const clickPart = body.slice(body.indexOf('addEventListener("click"'));
  ok(/preventDefault\(\)/.test(clickPart), "videoCard 的点击处理必须 preventDefault（<a> 默认激活拦不住冒泡）");
  ok(/stopPropagation\(\)/.test(clickPart), "videoCard 的点击处理必须 stopPropagation，别让外层卡片再开一次原文");
  // 必须在真正调用 startVideo(d, v, m) 之前截断（注释里提到函数名不算）
  ok(clickPart.indexOf("e.stopPropagation()") < clickPart.indexOf("startVideo(d, v, m)"),
    "截断冒泡要发生在 startVideo 之前（它会把事件目标整块换掉）");
}

console.log(`lightboxMotion: ${n} 项全部通过`);
