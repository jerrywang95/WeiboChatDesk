// GitHub 链接：正文短链换「GitHub」黑色标签 + 卡片 GitHub 徽标（gh 样式）
// 运行：node tests/github_card.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-ghcard-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=githubCard`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    assert(d && d.card, "GitHub 链接应渲染出链接卡片：" + JSON.stringify(d));
    assert.strictEqual(d.chip, "GitHub", "正文里的 t.cn 应换成「GitHub」标签：" + d.chip);
    assert(d.chipCls.indexOf("lnk-chip") >= 0 && d.chipCls.indexOf("gh") >= 0, "标签样式类不对：" + d.chipCls);
    assert.strictEqual(d.chipHref, "https://github.com/jerrywang95/WeiboChatDesk", "标签链接不对：" + d.chipHref);
    assert.strictEqual(d.badge, "GitHub", "卡片徽标不是 GitHub：" + d.badge);
    assert(d.badgeCls.indexOf("gh") >= 0, "卡片徽标样式类不对：" + d.badgeCls);
    assert.strictEqual(d.bookBadge, "豆瓣图书");
    assert.strictEqual(d.movieTitle, "电影名 (2025)");
    assert.strictEqual(d.movieDesc, "导演 甲 主演 乙");
    assert.strictEqual(d.githubTitle, "jerrywang95/WeiboChatDesk");
    assert(d.bookLayout && d.fetchedBookTitle, "图书标题应紧邻徽标，摘要另起一行 "+JSON.stringify(d));
    assert.strictEqual(d.bookChip, "豆瓣图书");
    assert.strictEqual(d.bookColor, "rgb(0, 119, 34)");
    assert.strictEqual(d.badgeColor, "rgb(36, 41, 47)", "GitHub 徽标文字应是黑色 #24292f：" + d.badgeColor);
    assert.strictEqual(d.badgeBg, "rgba(23, 23, 23, 0.07)", "GitHub 徽标底色不对：" + d.badgeBg);
    assert.strictEqual(d.title, "jerrywang95/WeiboChatDesk", "卡片标题不对：" + d.title);
    assert.strictEqual(d.url, "github.com", "域名行不对：" + d.url);
    console.log("OK github_card browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
