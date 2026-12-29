// 视频清晰度菜单（离线）浏览器回归（QA-064 round4）
// 验证：本地可播两档时角标可见且初始标签=实际默认档；点击切换保留进度并继续播放。
// 运行：node tests/video_quality.browser.test.js [--dump]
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
                      '<script src="/fixtures/video_quality_harness.js"></script>\n'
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
      "--metrics-recording-only", "--mute-audio", "--no-sandbox", "--disable-dev-shm-usage", url];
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
  const m = /<pre id="vq-result"[^>]*>([\s\S]*?)<\/pre>/.exec(dom);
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-vq-"));
  let failed = 0;
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/`, profileRoot);
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    if (!r) throw new Error("页面没写回结果");
    if (r.error) throw new Error(`页面内异常（stage=${r.stage}）：\n${r.error}`);
    if (!r.ok) throw new Error(`场景失败（stage=${r.stage}）`);
    const { before, after } = r.data;

    assert.strictEqual(before.chipHidden, false, "本地两档可播时清晰度角标可见");
    assert.strictEqual(before.chip, "720P", "初始标签 = 服务端 default（与实际播放档一致）：" + before.chip);
    assert.ok(/\/api\/video\?oid=1034%3A123456789$/.test(before.src) || /\/api\/video\?oid=1034:123456789$/.test(before.src),
              "初始播放地址不带 q（走服务端默认档）：" + before.src);
    assert.strictEqual(before.infoCalls, 1, "开关卡时查询一次 videoinfo");

    assert.strictEqual(after.chip, "1080P", "点击后标签切到下一档：" + after.chip);
    assert.ok(/[?&]q=1080p\b/.test(after.src), "切换后 src 带 q=1080p：" + after.src);
    assert.strictEqual(after.currentTime, 5.5, "切换后保留原进度 5.5s：" + after.currentTime);
    assert.ok(after.seeks.includes(5.5), "loadeddata 后回设 currentTime=5.5：" + JSON.stringify(after.seeks));
    assert.ok(after.plays.some((s) => /q=1080p/.test(s)), "切换后继续播放新源：" + JSON.stringify(after.plays));
    console.log("video quality: 1/1 passed");
  } catch (e) {
    failed = 1;
    console.error("FAIL:", e.message);
  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(failed);
})();
