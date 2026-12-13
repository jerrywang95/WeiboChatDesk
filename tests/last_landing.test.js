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

const cases = [
  ["有存档且不在底部 → 完全还原", [true, false], "saved"],
  ["有存档但离开时在底部 → 最新", [true, true], "bottom"],
  ["没有存档 → 最新（不看线）", [false, false], "bottom"],
];

let passed = 0;
for (const [name, args, want] of cases) {
  const got = lastLanding(...args);
  if (got !== want) throw new Error(`${name}: 期望 ${want}，实际 ${got}`);
  passed++;
  console.log("ok   " + name);
}
console.log(`\nlastLanding: ${passed}/${cases.length} passed`);
