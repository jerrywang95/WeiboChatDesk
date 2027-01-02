// 灯箱「100%」= 1 图片像素对 1 屏幕物理像素（devicePixelRatio=1.5 模拟 150% 系统缩放）
// 运行：node tests/lightbox_zoom.browser.test.js [--dump]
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
      "--force-device-scale-factor=1.5",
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

const near = (a, b, eps = 0.002) => Math.abs(a - b) <= eps;

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-lightbox-zoom-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=lightboxZoom`, path.join(profileRoot, "lightboxZoom"));
    if (DUMP) console.log(dom.slice(0, 20000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    if (process.env.LBZ_DEBUG) console.log("data=" + JSON.stringify(r.data));
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;

    assert(near(d.longOpen.dpr, 1.5, 1e-6), "应模拟 150% 缩放（dpr=1.5）：" + d.longOpen.dpr);
    assert(near(d.longOpen.one, 1 / 1.5, 1e-6), "100% 的 s 应为 1/dpr，实得 " + d.longOpen.one);

    // 长图（3000×9000）：打开=适应宽度（<1:1），双击到 100% 时物理宽度正好是 3000（= 原图像素）
    assert.strictEqual(d.longOpen.long, true, "3000×9000 应进长图模式");
    assert(d.longOpen.fit < d.longOpen.one - 0.01, "长图 fit 应小于 1:1（窗口放不下 3000 CSS px 宽）：" + JSON.stringify(d.longOpen));
    assert.strictEqual(d.longOpen.label, Math.round(d.longOpen.fit / d.longOpen.one * 100) + "%",
      "打开时的百分比应按物理像素口径算：" + d.longOpen.label);
    assert.strictEqual(d.long100.label, "100%", "双击后应显示 100%：" + d.long100.label);
    assert(near(d.long100.s, d.long100.one, 1e-5), "100% 的 s 应为 one：" + d.long100.s + " vs " + d.long100.one);
    assert(near(d.long100.cssW * d.long100.dpr, d.long100.natW, 1.01),
      "100% 时屏幕物理宽度应等于原图宽 " + d.long100.natW + "，实得 " + (d.long100.cssW * d.long100.dpr));
    assert.strictEqual(d.longBack.label, d.longOpen.label, "再双击应还原适应宽度：" + d.longBack.label);

    // 普通图（1200×800）：fit 封顶在 1:1（物理像素）→ 打开即 100%，双击 → 200%
    assert.strictEqual(d.normOpen.long, false, "1200×800 不应进长图模式");
    assert.strictEqual(d.normOpen.label, "100%", "小图打开应正好 100%（物理 1:1）：" + d.normOpen.label);
    assert(near(d.normOpen.s, d.normOpen.one, 1e-5), "小图 fit 应封顶在 one：" + d.normOpen.s);
    assert.strictEqual(d.norm2.label, "200%", "双击后应 200%：" + d.norm2.label);
    assert(near(d.norm2.s, 2 * d.norm2.one, 1e-5), "200% 的 s 应为 2*one：" + d.norm2.s);

    console.log("OK lightbox zoom 100% browser");
  } finally {
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
