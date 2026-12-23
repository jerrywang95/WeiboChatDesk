// 长图灯箱 FLIP 动画回归（离线 headless Chromium，真实 app.js + style.css）
// 运行：node tests/lightbox_long.browser.test.js [--dump]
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
                      '<script src="/fixtures/live_harness.js"></script>\n'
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-lblong-"));
  try {
    for (const reduced of [false, true]) {
      const dom = await runChrome(`http://127.0.0.1:${port}/?s=longMotion&reduced=${reduced ? 1 : 0}`, path.join(profileRoot, reduced ? "reduced" : "long"));
      if (DUMP) console.log(dom.slice(-6000));
      const r = parseResult(dom);
      assert(r, "页面没写回结果");
      assert(!r.error, "页面内异常：" + r.error);
      assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
      const d = r.data;
      assert.strictEqual(d.reduced, reduced, "动效偏好夹具不对");
      assert.strictEqual(d.enterAnimated, !reduced, "长图打开动画不符合动效偏好：" + JSON.stringify({ nativeReduced: d.nativeReduced, click: d.dbgClick, after: d.dbgAfter, settled: d.afterEnter, history: d.enterHistory }));
      if (!reduced) assert(d.enterTransform && d.enterTransform !== "none", "长图打开动画起始 transform 为空");
      if (!reduced) assert.strictEqual(d.enterLong, true, "打开动画期间不在长图模式");
      assert.strictEqual(d.afterEnter.hidden, false, "打开后灯箱不可见");
      assert.strictEqual(d.afterEnter.long, true, "打开后没有保持长图模式");
      assert.strictEqual(d.afterEnter.transform, "", "打开结束后 transform 没清空");
      assert.strictEqual(d.afterEnter.transition, "", "打开结束后 transition 没清空");
      assert.strictEqual(d.afterEnter.opacity, "", "打开结束后图片仍透明");
      assert(d.afterEnter.natH / d.afterEnter.natW >= 2.5, "夹具不是长图");
      assert.strictEqual(d.closeAnimated, !reduced, "长图关闭动画不符合动效偏好：" + JSON.stringify({ settled: d.afterClose, history: d.closeHistory }));
      if (!reduced) assert(d.closeTransform && d.closeTransform.indexOf("translate3d") === 0, "长图关闭动画 transform 异常：" + d.closeTransform);
      assert.strictEqual(d.afterClose.hidden, true, "关闭后灯箱仍显示");
      assert.strictEqual(d.afterClose.long, false, "关闭后仍残留 lb-long");
      assert.strictEqual(d.afterClose.width, "", "关闭后 width 没清理");
    }
    console.log("OK long image lightbox normal/reduced motion browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
