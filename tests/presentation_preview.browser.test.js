// 消息呈现面板 · 样式实时预览浏览器回归（离线 headless Chromium）
// 运行：node tests/presentation_preview.browser.test.js [--dump]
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
    const args = ["--dump-dom", "--virtual-time-budget=30000",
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

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-prpv-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=presentPreview`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    assert.deepStrictEqual(d.greetOpts, ["raw", "capsule", "compact", "fold", "hide"], "每个小类都应提供五档");
    assert.strictEqual(d.initialMode, "fold", "早安/打招呼默认应为折叠");
    assert(d.initial.summary.indexOf("已折叠 3 条打招呼信息") >= 0,
      "初始折叠预览不对：" + JSON.stringify(d.initial));
    assert(d.initial.caps.join("|").indexOf("原文（接口原始内容）") >= 0,
      "预览应同时展示原文对照：" + JSON.stringify(d.initial.caps));
    assert.strictEqual(d.raw.mode, "raw");
    assert(d.raw.bubble.indexOf("早") >= 0, "原文档预览不对：" + JSON.stringify(d.raw));
    assert.strictEqual(d.capsule.mode, "capsule");
    assert(d.capsule.pill.indexOf("群友：早安～") >= 0, "胶囊档预览不对：" + JSON.stringify(d.capsule));
    assert.strictEqual(d.compact.mode, "compact");
    assert(d.compact.hint.indexOf("群友：早安～") >= 0, "精简档预览不对：" + JSON.stringify(d.compact));
    assert.strictEqual(d.fold.mode, "fold");
    assert(d.fold.summary.indexOf("已折叠 3 条") >= 0, "折叠档预览不对：" + JSON.stringify(d.fold));
    assert.strictEqual(d.hide.hidden, true, "隐藏档预览未显示占位说明");
    assert.strictEqual(d.fraudRaw.mode, "raw");
    assert(d.fraudRaw.text.indexOf("{{cases.DATA}}") >= 0, "防诈原文应显示模板占位原始内容：" + JSON.stringify(d.fraudRaw));
    assert(d.optRaw && d.optRaw.key === "opt:linkCards" && d.optRaw.mode === "raw",
      "展示优化原文档预览不对：" + JSON.stringify(d.optRaw));
    assert(d.optRaw.caps.join("|").indexOf("原文") >= 0 && d.optRaw.caps.join("|").indexOf("官方") >= 0
      && d.optRaw.caps.join("|").indexOf("优化") >= 0, "展示优化预览应三档并列：" + JSON.stringify(d.optRaw.caps));
    assert(d.optRaw.text.indexOf("http://t.cn/A6xxxx") >= 0, "原文档预览应显示裸链接");
    assert(d.optEnhanced && d.optEnhanced.mode === "enhanced", "切到优化档后预览状态不对：" + JSON.stringify(d.optEnhanced));
    assert(d.optEnhanced.text.indexOf("附图") >= 0, "优化档预览应显示增强卡片");
    assert(d.optOfficial && d.optOfficial.mode === "official", "切回官方档后预览状态不对：" + JSON.stringify(d.optOfficial));
    assert(d.optOfficial.text.indexOf("网页链接") >= 0, "官方档预览应显示「网页链接」");
    assert.deepStrictEqual(d.blkOpts, ["raw", "capsule", "compact", "fold", "hide"], "黑名单也应提供五档");
    assert(d.blk && d.blk.key === "blk:capsule" && d.blk.pill.indexOf("群友：") >= 0,
      "黑名单胶囊预览不对：" + JSON.stringify(d.blk));
    assert.strictEqual(d.enhanceOn.tab, "enhance");
    assert.strictEqual(d.enhanceOn.owner, true, "加强预览未显示群主橙色气泡");
    assert.strictEqual(d.enhanceOn.recalled, true, "加强预览未显示保留原文");
    assert.strictEqual(d.enhanceOff.owner, false, "关闭后预览仍有橙色气泡");
    assert.strictEqual(d.enhanceOff.recalled, false, "关闭防撤回后预览仍显示原文");
    assert(d.enhanceOff.pill.indexOf("撤回了一条消息") >= 0, "关闭防撤回预览未显示系统提示");
    assert.strictEqual(d.backReduce.tab, "reduce", "切回减弱后预览未切回");
    console.log("OK presentation preview browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
