// 「监控群设置」UI 纯逻辑回归（离线 Node，无需浏览器）
// 从 frontend/app.js 抽取 gs* 函数，在 vm 沙箱里验证：
//   - 群号规范化：非法类型剔除、去重、保留顺序
//   - 勾选/取消勾选不会打乱已选顺序
//   - 初始选择优先「待重启生效」，且只保留仍在已加入列表里的群
//   - 空选择 / 已不在列表里的群会被前端拦下
// 运行：node tests/group_settings.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

function blockEnd(src, openIdx) {
  let depth = 0, i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch; i++;
      while (i < src.length) {
        if (src[i] === "\\") { i += 2; continue; }
        if (src[i] === q) break;
        i++;
      }
    } else if (ch === "/" && src[i + 1] === "/") {
      i = src.indexOf("\n", i); if (i < 0) break;
    } else if (ch === "/" && src[i + 1] === "*") {
      i = src.indexOf("*/", i) + 2;
    } else if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  throw new Error("unbalanced braces");
}

function extract(name) {
  const re = new RegExp("function\\s+" + name + "\\s*\\(");
  const m = re.exec(SRC);
  assert(m, "app.js 里找不到函数 " + name + "（结构变了？）");
  const bodyOpen = SRC.indexOf("{", SRC.indexOf(")", m.index));
  return SRC.slice(m.index, blockEnd(SRC, bodyOpen));
}

const names = ["gsGidOf", "gsNormalizeGids", "gsSameGids", "gsToggleGid",
               "gsInitialSelection", "gsMissingConfigured", "gsSelectionError"];
const ctx = {};
vm.createContext(ctx);
vm.runInContext(names.map(extract).join("\n"), ctx);

// vm 沙箱里的数组来自另一个 realm：deepStrictEqual 会因原型不同而失败。
// 统一转成当前 realm 的普通值再比较（JSON 只包含数字，无精度损失）。
const plain = (v) => JSON.parse(JSON.stringify(v));
const eq = (actual, expected, msg) => assert.deepStrictEqual(plain(actual), expected, msg);

const n = (list) => ctx.gsNormalizeGids(list);
const joined = [1001, 1002, 1003];

// 规范化：只保留正整数、去重、保留首次出现顺序
eq(n([1003, 1001, 1003, 1002, 1001]), [1003, 1001, 1002]);
eq(n([0, -1, 1.5, true, "1001", null, NaN, 1001]), [1001]);
eq(n([Number.MAX_SAFE_INTEGER]), [Number.MAX_SAFE_INTEGER]);
eq(n([Number.MAX_SAFE_INTEGER + 1, 9007199254740993, 1001]), [1001],
   "超出 JS 安全整数范围的群号必须丢弃");
eq(n("1001"), []);
eq(n(null), []);

// 顺序敏感比较：合并视图/双栏按顺序取群
assert.strictEqual(ctx.gsSameGids([1001, 1002], [1001, 1002]), true);
assert.strictEqual(ctx.gsSameGids([1001, 1002], [1002, 1001]), false);
assert.strictEqual(ctx.gsSameGids([], []), true);
assert.strictEqual(ctx.gsSameGids([1001], [1001, 1002]), false);

// 勾选追加到末尾；取消不影响其它群的相对顺序；重复勾选不会重复
let sel = [1002];
sel = ctx.gsToggleGid(sel, 1001, true);
eq(sel, [1002, 1001]);
sel = ctx.gsToggleGid(sel, 1002, false);
eq(sel, [1001]);
sel = ctx.gsToggleGid(sel, 1001, false);
eq(sel, []);
sel = ctx.gsToggleGid([1001, 1002], 1001, true);
eq(sel, [1001, 1002], "重复勾选不能改变顺序");
eq(ctx.gsToggleGid([1001], 0, true), [1001]);
eq(ctx.gsToggleGid([1001], "1002", true), [1001]);

// 初始选择：无待重启差异时用 current；有待重启时用 pending；都只保留仍在列表里的
eq(ctx.gsInitialSelection([1003], [1001, 1002], joined, false),
   [1001, 1002]);
eq(ctx.gsInitialSelection([1003, 1001], [1001], joined, true),
   [1003, 1001]);
eq(ctx.gsInitialSelection([1001, 9999], [1001], joined, true),
   [1001], "已不在已加入列表里的旧群不能默认勾选");
eq(ctx.gsInitialSelection([], [1001], [], false), []);

// 原配置里已被移出/退出的群要能被单独识别出来提示
const data1 = { pending_restart: false, current: [{ gid: 1001 }, { gid: 9999 }],
                pending: [{ gid: 1001 }], joined: [{ gid: 1001 }, { gid: 1002 }] };
eq(ctx.gsMissingConfigured(data1), [9999]);
const data2 = { pending_restart: true, current: [{ gid: 1001 }],
                pending: [{ gid: 1001 }, { gid: 8888 }],
                joined: [{ gid: 1001 }, { gid: 1002 }] };
eq(ctx.gsMissingConfigured(data2), [8888], "有待重启配置时提示待生效里的旧群");
eq(ctx.gsMissingConfigured(null), []);

// 空选择 / 未知群：前端明确拦下（后端仍会再校验一次）
assert.ok(ctx.gsSelectionError([], joined).indexOf("至少") >= 0);
assert.ok(ctx.gsSelectionError([1001, 9999], joined).indexOf("9999") >= 0);
assert.strictEqual(ctx.gsSelectionError([1003, 1001, 1003], joined), "");
assert.strictEqual(ctx.gsSelectionError([1001], []),
                   "这些群已不在已加入列表里：1001。请重新加载后再保存。",
                   "空已加入列表不能误报成“至少选一个”");

console.log("OK group settings UI logic");
