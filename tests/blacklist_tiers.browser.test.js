// 黑名单五档真实渲染回归（离线 headless Chromium）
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-blkt-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=blacklistTiers`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    assert.strictEqual(d.defaultMode, "compact", "黑名单默认配置读取失败：" + d.defaultMode);
    assert(d.defaultCls.indexOf("prc-compact") >= 0, "黑名单精简档 class 不对：" + d.defaultCls);
    assert.strictEqual(d.defaultCover, true, "黑名单精简档应有压缩条");
    assert(d.defaultHint.indexOf("黑名单消息1") >= 0, "黑名单精简档应显示压缩文本：" + d.defaultHint);
    assert.strictEqual(d.otherHasBlk, false, "非黑名单成员不应被精简");
    assert.strictEqual(d.raw.pcat, "blk:raw:77", "黑名单原文档 pcat 不对");
    assert.strictEqual(d.raw.rawOnly, true, "黑名单原文档应直接显示原始正文");
    assert(d.raw.text.indexOf("黑名单消息1") >= 0, "黑名单原文档正文不对");
    assert(d.capsule.cls.indexOf("prc-capsule") >= 0, "黑名单胶囊档 class 不对：" + d.capsule.cls);
    assert(d.capsule.pill.indexOf("黑名单消息1") >= 0, "黑名单胶囊档摘要不对：" + d.capsule.pill);
    assert(d.fold.summaries.some((x) => x.indexOf("已折叠 3 条黑名单消息") >= 0), "黑名单折叠档应合并 3 条：" + JSON.stringify(d.fold.summaries));
    assert.strictEqual(d.fold.hidden, true, "黑名单折叠档应隐藏单条节点");
    assert.strictEqual(d.hide.exists, false, "黑名单隐藏档应完全不显示");
    assert.strictEqual(d.hiddenCards,0);
    assert.strictEqual(d.restoredCards,2);
    assert.strictEqual(d.compactOpen, true, "黑名单精简档点击后应展开原文");
    console.log("OK blacklist tiers browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
