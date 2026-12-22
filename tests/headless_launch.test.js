"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const child = require("node:child_process");
const { spawnHeadlessChrome } = require("./_chrome");

// 用替身捕获启动参数，回归测试本身不打开浏览器。
const original = child.spawn;
try {
  child.spawn = (exe, args, options) => ({ exe, args, options });
  assert.throws(() => spawnHeadlessChrome("chrome", []), /用户数据目录/);
  for (const exe of ["msedge.exe", "chrome.exe", "chrome-headless-shell"]) {
    const args = ["--dump-dom", "--user-data-dir=test-profile", "about:blank"];
    const result = spawnHeadlessChrome(exe, args);
    assert.deepEqual(result.args, ["--headless", ...args]);
    assert.equal(result.options.windowsHide, true);
  }
} finally {
  child.spawn = original;
}

const suites = fs.readdirSync(__dirname).filter(name => name.endsWith(".browser.test.js"));
assert.ok(suites.length);
for (const suite of suites) {
  const source = fs.readFileSync(path.join(__dirname, suite), "utf8");
  assert.match(source, /spawnHeadlessChrome\(/, suite);
  assert.doesNotMatch(source, /\bspawn\(/, suite);
}
console.log("OK: headless launch, " + suites.length + " browser suites");
