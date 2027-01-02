// 群主橙色气泡里的链接卡片：保留白底板（卡片默认配色），不压平到橙底上（离线 headless Chromium）
// 运行：node tests/owner_card_style.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-owner-card-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=ownerCardStyle`, path.join(profileRoot, "ownerCardStyle"));
    if (DUMP) console.log(dom.slice(0, 20000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    if (process.env.OCS_DEBUG) console.log("data=" + JSON.stringify(r.data));
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;

    assert.strictEqual(d.owner, true, "应识别为群主消息（.msg.owner）");
    assert.strictEqual(d.hasBubble, true, "文字 + 卡片应渲染在同一个 .m-bubble 里");
    assert.strictEqual(d.hasCard, true, "气泡里应有链接卡片");
    // 气泡仍是群主橙，但卡片回到白底板（普通卡片配色），不再把卡片压平在橙底上
    assert.strictEqual(d.bubbleBg, "rgb(242, 165, 75)", "群主气泡底色应为默认橙色：" + d.bubbleBg);
    assert.strictEqual(d.cardBg, "rgb(255, 255, 255)", "卡片应有白色底板：" + d.cardBg);
    assert.strictEqual(d.cardRadius, "10px", "卡片应保留圆角：" + d.cardRadius);
    assert.strictEqual(d.cardPadding, "12px", "卡片应保留内边距：" + d.cardPadding);
    // 卡片内部颜色回到默认配色（不是橙底白字那一套）
    assert.strictEqual(d.titleColor, "rgb(31, 35, 41)", "标题应为默认深色：" + d.titleColor);
    assert.strictEqual(d.descColor, "rgb(122, 130, 142)", "正文应为默认灰色：" + d.descColor);
    assert.strictEqual(d.descOpacity, "1", "正文不应再被压到 0.82 透明度：" + d.descOpacity);
    assert.strictEqual(d.badgeBg, "rgba(251, 114, 153, 0.16)", "B 站徽标应为浅粉底：" + d.badgeBg);
    assert.strictEqual(d.badgeColor, "rgb(208, 68, 122)", "B 站徽标应为品牌色字：" + d.badgeColor);
    // 正文 4 行截断的按钮文案是「展开更多」（不是「展开全文」）
    assert.strictEqual(d.moreVisible, true, "长正文应出现展开按钮");
    assert.strictEqual(d.moreText, "展开更多", "展开按钮文案应为「展开更多」：" + d.moreText);
    assert.strictEqual(d.moreColor, "rgb(250, 125, 0)", "展开按钮应为强调色（白底上可读）：" + d.moreColor);

    console.log("OK owner card style browser");
  } finally {
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
