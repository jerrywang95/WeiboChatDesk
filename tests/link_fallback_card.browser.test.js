// 纯文本消息里的链接卡片：卡面只能来自链接解析（/api/linkpreview），不能把原消息正文当标题。
// 运行：node tests/link_fallback_card.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-linkfallback-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=linkFallbackCard`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    assert(d && d.hit && d.miss, "两条消息都应渲染出链接卡片：" + JSON.stringify(d));
    // 解析成功：卡面 = 解析出的标题/摘要/徽标/域名，不包含原消息正文
    assert.strictEqual(d.hit.badge, "哔哩哔哩", "平台徽标不对：" + d.hit.badge);
    assert.strictEqual(d.hit.title, "解析出的视频标题", "卡片标题应来自链接解析：" + d.hit.title);
    assert.strictEqual(d.hit.desc, "解析出的视频简介", "卡片摘要应来自链接解析：" + d.hit.desc);
    assert.strictEqual(d.hit.host, "b23.tv", "卡片域名不对：" + d.hit.host);
    assert.strictEqual(d.hit.href, "https://b23.tv/sUQztK1", "卡片应指向展开后的长链：" + d.hit.href);
    assert(d.hit.text.indexOf("刚好看到相关一期节目") < 0 && d.hit.text.indexOf("某个视频标题") < 0,
      "卡片里不应出现原消息正文：" + d.hit.text);
    assert(d.hit.msgText.indexOf("刚好看到相关一期节目") >= 0, "原消息正文仍应在气泡里：" + d.hit.msgText);
    // 解析失败：卡片只剩平台徽标 + 域名，绝不退回显示原消息正文
    assert.strictEqual(d.miss.title, "", "解析失败时不应有标题：" + d.miss.title);
    assert.strictEqual(d.miss.desc, "", "解析失败时不应有摘要：" + d.miss.desc);
    assert.strictEqual(d.miss.host, "b23.tv", "解析失败时仍应显示域名：" + d.miss.host);
    assert(d.miss.text.indexOf("看看这个") < 0, "解析失败时卡片不应显示原消息正文：" + d.miss.text);
    assert(d.calls >= 2, "两条链接都应请求 /api/linkpreview：" + d.calls);
    console.log("OK link_fallback_card browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
