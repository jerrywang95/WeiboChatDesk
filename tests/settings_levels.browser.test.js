// 三级设置页返回层级回归：设置(1) → 消息呈现(2) → 提醒规则/黑名单(3)
// 关 3 回 2、关 2 回 1（保留原分类）；离线 headless Chromium。
// 运行：node tests/settings_levels.browser.test.js [--dump]
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { findChrome, spawnHeadlessChrome } = require("./_chrome");
const ROOT = path.join(__dirname, "..");
const DUMP = process.argv.includes("--dump");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };
let CHROME = process.env.CHROME_BIN || "";
function patchedIndex() {
  let html = fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8");
  html = html.replace('<link rel="stylesheet" href="/assets/style.css">',
                      '<link rel="stylesheet" href="/frontend/style.css">');
  html = html.replace('<script src="/assets/app.js"></script>',
                      '<script src="/fixtures/mg_harness.js"></script>\n'
                      + '<script src="/frontend/app.js"></script>');
  return html;
}
function serve() {
  const html = patchedIndex();
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/" || u === "/index.html") {
      res.writeHead(200, { "Content-Type": MIME[".html"] }); res.end(html); return;
    }
    let file = null;
    if (u.startsWith("/frontend/")) file = path.join(ROOT, "frontend", u.slice("/frontend/".length));
    else if (u.startsWith("/fixtures/")) file = path.join(ROOT, "tests", "fixtures", u.slice("/fixtures/".length));
    if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404); res.end("not found"); return;
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv)));
}
function runChrome(url, profileDir) {
  return new Promise((resolve, reject) => {
    const args = ["--dump-dom", "--virtual-time-budget=40000",
      "--user-data-dir=" + profileDir, "--no-first-run", "--no-default-browser-check",
      "--disable-gpu", "--hide-scrollbars", "--window-size=1280,900", "--disable-extensions",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--metrics-recording-only", "--no-sandbox", "--disable-dev-shm-usage", url];
    const ch = spawnHeadlessChrome(CHROME, args);
    let out = "", err = "";
    ch.stdout.on("data", (d) => { out += d; });
    ch.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => { try { ch.kill(); } catch (e) {} reject(new Error("chrome 超时\n" + err.slice(-2000))); }, 90000);
    ch.on("error", (e) => { clearTimeout(t); reject(e); });
    ch.on("close", () => { clearTimeout(t); resolve(out); });
  });
}
function parseResult(dom) {
  const m = /<pre id="mg-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}
function eq(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, label + "，实际 " + JSON.stringify(actual));
}
(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-levels-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=settingsLevels`, path.join(profileRoot, "lv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    eq(d.aLevel2, ["present-dialog"], "设置→消息呈现");
    eq(d.aLevel3, ["notif-dialog", "present-dialog"], "消息呈现→提醒规则应叠在消息呈现之上（第 3 级）");
    eq(d.aAfter3, ["present-dialog"], "关闭提醒规则应回到消息呈现");
    assert.strictEqual(d.aPresentTab, "enhance", "回到消息呈现后应保持原标签页");
    eq(d.aAfter2, ["settings-dialog"], "关闭消息呈现应回到设置");
    assert.strictEqual(d.aTab, "reading", "回到设置应保持原分类");
    eq(d.aAfter1, [], "关闭设置应全部退出");
    eq(d.bLevel2, ["present-dialog"], "设置→消息呈现（黑名单路径）");
    eq(d.bLevel3, ["blk-dialog", "present-dialog"], "消息呈现→黑名单应叠在消息呈现之上（第 3 级）");
    eq(d.bAfter3, ["present-dialog"], "关闭黑名单应回到消息呈现");
    eq(d.bAfter2, ["settings-dialog"], "关闭消息呈现应回到设置");
    assert.strictEqual(d.bTab, "reading", "黑名单路径回到设置应保持原分类");
    eq(d.bAfter1, [], "关闭设置应全部退出（黑名单路径）");
    const storage = parseResult(await runChrome('http://127.0.0.1:' + port + '/?s=storageUsage', path.join(profileRoot, "space")));
    assert(storage && !storage.error && !storage.errors?.length, JSON.stringify(storage));
    assert.deepStrictEqual(storage.data, {total:"4 KB",confirmation:true,canceled:true,
      clears:[{confirm:true,sess:"fake"}],after:"3 KB",disabled:true});
    console.log("OK settings levels browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
