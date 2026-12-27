// 微博卡片正文内联链接：官方网页版里博文里的 <a>（「Steed的围脖的微博视频」/「#话题#」）是蓝色可点链接，
// 我们也要与官方一致（不能只剩纯文本）。运行：node tests/card_inline_link.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-cardlink-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=cardInlineLink`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    assert(d && d.card, "微博卡片应渲染出来：" + JSON.stringify(d));
    assert.strictEqual(d.cardTag, "DIV", "带内联链接的卡片本体必须是 div，不能是 <a>（嵌套链接非法）：" + d.cardTag);
    assert.strictEqual(d.nestedA, 0, "不能出现 a 嵌 a：" + d.nestedA);
    assert.strictEqual(d.n, 2, "正文应有 2 个内联链接（话题 + 视频）：" + JSON.stringify(d.texts));
    assert.deepStrictEqual(d.texts, ["#助推器捕获成功#", "Steed的围脖的微博视频"], "链接文字不对：" + JSON.stringify(d.texts));
    assert.deepStrictEqual(d.hrefs, [
      "https://s.weibo.com/weibo?q=%23%E5%8A%A9%E6%8E%A8%E5%99%A8%E6%8D%95%E8%8E%B7%E6%88%90%E5%8A%9F%23",
      "https://video.weibo.com/show?fid=1034:5378802067636229",
    ], "链接目标不对：" + JSON.stringify(d.hrefs));
    assert(d.targets.every((t) => t === "_blank"), "链接应在新标签打开：" + JSON.stringify(d.targets));
    assert(d.rels.every((t) => t && t.indexOf("noopener") >= 0), "外链需带 noopener：" + JSON.stringify(d.rels));
    assert.notStrictEqual(d.linkColor, d.descColor, "链接颜色应与正文灰色不同（链接色）：" + d.linkColor + " vs " + d.descColor);
    assert.strictEqual(d.linkDecoration, "none", "链接默认不应带下划线：" + d.linkDecoration);
    assert(d.hasVideo, "补到 video 后卡片里仍应有播放器（.c-video）");
    assert(d.positioned, "原博视频应仅出现一次，位于原博正文下方");
    assert(d.autoCover && d.inlinePlayer, "仅视频原博自动显示封面，点击后才就地播放 "+JSON.stringify(d));
    assert(d.descText.indexOf("Michael Baylor（@michaelbaylor）") >= 0, "其余正文不能丢：" + d.descText);
    assert(d.descText.indexOf("Steed的围脖的微博视频") >= 0, "链接文字仍在正文里：" + d.descText);
    console.log("OK card_inline_link browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
