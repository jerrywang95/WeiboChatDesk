// 微博卡片配图的实况（Live Photo）：缩略图带 data-live + 「◉ 实况」角标，点开灯箱直接播实况视频
// 运行：node tests/card_live_photo.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-card-live-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=cardLivePhoto`, path.join(profileRoot, "cardLivePhoto"));
    if (DUMP) console.log(dom.slice(0, 20000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    if (process.env.CLP_DEBUG) console.log("data=" + JSON.stringify(r.data));
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;

    assert.strictEqual(d.hasWrap, true, "实况配图应包一层 .c-live-pic（放角标）");
    assert.strictEqual(d.liveAttr, "/api/video?u=https%3A%2F%2Fvideo.weibo.com%2Fmedia%2Fplay%3Flivephoto%3Dtest.mov",
      "缩略图应带 data-live（实况视频地址）：" + d.liveAttr);
    assert.strictEqual(d.tag, "◉ 实况", "角标文案应为「◉ 实况」：" + d.tag);
    assert.strictEqual(d.tagVisible, true, "角标应可见");
    assert.strictEqual(d.plainNoLive, true, "普通配图不应带 data-live");
    assert.strictEqual(d.plainWrap, false, "普通配图不应包 .c-live-pic");
    // 点开灯箱：直接播实况视频（图片隐藏、视频显示、有「静图/播放」切换）
    assert.strictEqual(d.lbOpen, true, "点击缩略图应打开灯箱");
    assert.strictEqual(d.videoShown, true, "灯箱应显示实况视频层");
    assert.strictEqual(d.videoSrc, "/api/video?u=https%3A%2F%2Fvideo.weibo.com%2Fmedia%2Fplay%3Flivephoto%3Dtest.mov",
      "灯箱视频 src 应为实况地址：" + d.videoSrc);
    assert.strictEqual(d.imgHidden, true, "播实况时静态图应隐藏");
    assert.strictEqual(d.toggleHidden, false, "应显示「静图 / 播放」切换按钮");
    assert.strictEqual(d.itemLive, "/api/video?u=https%3A%2F%2Fvideo.weibo.com%2Fmedia%2Fplay%3Flivephoto%3Dtest.mov",
      "灯箱图集该项应带 live（左右翻页时仍播实况）：" + d.itemLive);

    console.log("OK card live photo browser");
  } finally {
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
