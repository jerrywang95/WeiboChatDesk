// 「回到上次离开的位置」的落点纯函数回归。
// 只测 lastLanding 的优先级；DOM 居中/后台续载由浏览器 E2E 覆盖。
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const src = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");
const m = src.match(/function lastLanding\([\s\S]*?\r?\n  \}\r?\n/);
if (!m) throw new Error("找不到 lastLanding 函数");

const ctx = vm.createContext({});
vm.runInContext(m[0] + "\nthis.lastLanding = lastLanding;", ctx);
const lastLanding = ctx.lastLanding;

// 参数：(hasSaved, savedAtBottom, anchorInWindow)
//   锚点还在最新 80 条里 → 离开时在底部照旧贴底，不在底部原地还原；
//   锚点已被大量新消息挤出首屏（anchorInWindow=false）→ 一律 around：
//   先回到上次那个屏幕，新消息挂在下方浮标里（含「离开时在底部」的情况）。
const cases = [
  ["没有存档 → 最新（不看线）", [false, false, false], "bottom"],
  ["没有存档（哪怕在底部）→ 最新", [false, true, true], "bottom"],
  ["有存档、不在底部、锚点在首屏 → 原地还原", [true, false, true], "saved"],
  ["有存档、在底部、锚点在首屏 → 最新（照旧贴底）", [true, true, true], "bottom"],
  ["有存档、不在底部、锚点被挤出首屏 → 载入锚点附近", [true, false, false], "around"],
  ["有存档、在底部、锚点被挤出首屏 → 也要回上次位置（不能直接跨到最新）", [true, true, false], "around"],
];

let passed = 0;
for (const [name, args, want] of cases) {
  const got = lastLanding(...args);
  if (got !== want) throw new Error(`${name}: 期望 ${want}，实际 ${got}`);
  passed++;
  console.log("ok   " + name);
}
console.log(`\nlastLanding: ${passed}/${cases.length} passed`);
