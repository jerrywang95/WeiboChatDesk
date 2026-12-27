// 微博卡片正文 4 行截断溢出 → 「展开全文 / 收起」按钮（离线 headless Chromium）
// 运行：node tests/card_desc_more.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-card-more-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=cardDescMore`, path.join(profileRoot, "cardDescMore"));
    if (DUMP) console.log(dom.slice(0, 20000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;

    // 默认：长正文 4 行截断 + 「展开全文」按钮；短正文没有按钮；转发原博长正文也有按钮
    assert.strictEqual(d.before.m1.has, true, "应渲染卡片正文");
    assert(d.before.m1.sh > d.before.m1.h + 2, "长正文默认应被 4 行截断：" + JSON.stringify(d.before.m1));
    assert.strictEqual(d.before.m1.open, false, "默认不应是展开态");
    assert.strictEqual(d.before.m1.hasBtn, true, "溢出时应有「展开全文」按钮");
    assert.strictEqual(d.before.m1.btn, "展开全文", "按钮文案应为「展开全文」：" + d.before.m1.btn);
    assert.strictEqual(d.before.m2.hasBtn, false, "短正文不该出现按钮：" + JSON.stringify(d.before.m2));
    assert.strictEqual(d.before.m3.has, true, "应渲染转发原博正文");
    assert.strictEqual(d.before.m3.hasBtn, true, "转发原博长正文也应有「展开全文」按钮");
    assert.strictEqual(d.before.m3.btn, "展开全文", "转发原博按钮文案不对：" + d.before.m3.btn);

    // 点展开：正文全显、按钮变「收起」、点击不触发打开原文
    assert.strictEqual(d.afterOpen.m1.open, true, "点击后应展开");
    assert(d.afterOpen.m1.h > d.before.m1.h + 20, "展开后正文高度应变高：" + d.before.m1.h + " → " + d.afterOpen.m1.h);
    assert.strictEqual(d.afterOpen.m1.h, d.afterOpen.m1.sh, "展开后不再截断（clientHeight 应等于 scrollHeight）");
    assert.strictEqual(d.afterOpen.m1.btn, "收起", "展开后按钮应写「收起」：" + d.afterOpen.m1.btn);
    assert.strictEqual(d.afterOpen.opened, 0, "点按钮不应触发打开卡片链接");

    // 再点收起：回到 4 行截断
    assert.strictEqual(d.afterClose.m1.open, false, "再点应收起");
    assert.strictEqual(d.afterClose.m1.h, d.before.m1.h, "收起后高度应回到 4 行截断高度");
    assert.strictEqual(d.afterClose.m1.btn, "展开全文", "收起后按钮应恢复「展开全文」");

    // 重新渲染（切群再切回，整表重建）：展开态仍在
    if (process.env.CDM_DEBUG) console.log("afterReload=" + JSON.stringify(d.afterReload));
    assert.strictEqual(d.afterReload.mode, "live", "应回到单群实时视图");
    assert.strictEqual(d.afterReload.m1.open, true, "重建后展开态应保留（S.presentOpen）");
    assert.strictEqual(d.afterReload.m1.btn, "收起", "重建后按钮应是「收起」");
    assert.strictEqual(d.afterReload.opened, 0, "全程不应触发 window.open");

    console.log("OK card desc more browser");
  } finally {
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
