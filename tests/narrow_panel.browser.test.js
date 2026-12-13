// 窄屏（≤860px）右栏布局浏览器回归（离线 headless Chromium，760×900）
// 打开右栏：左栏自动折叠、右栏参与布局（不覆盖对话区与输入框）；
// 关闭右栏：左栏恢复；用户主动展开左栏后不再被强行折叠。
// 运行：node tests/narrow_panel.browser.test.js [--dump]
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { spawn } = require("child_process");
const { findChrome } = require("./_chrome");

const ROOT = path.join(__dirname, "..");
const DUMP = process.argv.includes("--dump");
const WIDTH = 760;
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };
let CHROME = process.env.CHROME_BIN || "";

function patchedIndex() {
  let html = fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8");
  html = html.replace('<link rel="stylesheet" href="/assets/style.css">',
                      '<link rel="stylesheet" href="/frontend/style.css">');
  html = html.replace('<script src="/assets/app.js"></script>',
                      '<script src="/fixtures/narrow_harness.js"></script>\n'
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
      "--disable-gpu", "--hide-scrollbars",
      "--window-size=" + WIDTH + ",900", "--disable-extensions",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--metrics-recording-only", "--no-sandbox", "--disable-dev-shm-usage", url];
    const ch = spawn(CHROME, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    ch.stdout.on("data", (d) => { out += d; });
    ch.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => { try { ch.kill(); } catch (e) {} reject(new Error("chrome 超时\n" + err.slice(-2000))); }, 90000);
    ch.on("error", (e) => { clearTimeout(t); reject(e); });
    ch.on("close", () => { clearTimeout(t); resolve(out); });
  });
}

function parseResult(dom) {
  const m = /<pre id="np-result">([\s\S]*?)<\/pre>/.exec(dom);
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-np-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/`, path.join(profileRoot, "p"));
    if (DUMP) console.log(dom.slice(0, 8000));
    const r = parseResult(dom);
    if (DUMP && r) console.log(JSON.stringify(r.data, null, 1));
    if (!r) throw new Error("页面没写回结果");
    if (r.error) throw new Error("页面内异常：\n" + r.error);
    // ResizeObserver 的「loop completed」是无头浏览器的布局告警，不影响业务断言
    const jsErrors = (r.errors || []).filter((s) => !/ResizeObserver loop/.test(s));
    if (jsErrors.length) throw new Error("页面内 JS 错误: " + jsErrors.join(" | "));
    const d = r.data;

    assert.ok(d.closed.innerWidth <= 860, "窗口宽度必须命中窄屏断点：" + d.closed.innerWidth);
    assert.strictEqual(d.closed.collapsed, false, "初始左栏是展开的");
    assert.strictEqual(d.closed.panelOpen, false);
    assert.ok(d.closed.sidebar.width > 100, "初始左栏可见：" + JSON.stringify(d.closed.sidebar));

    // 打开右栏：左栏自动折叠
    assert.strictEqual(d.opened.panelOpen, true);
    assert.strictEqual(d.opened.collapsed, true, "窄屏打开右栏时必须自动折叠左栏");
    assert.strictEqual(d.opened.sidebarVis, "hidden", "折叠后左栏应隐藏");
    assert.ok(d.opened.sidebar.right <= 0, "折叠后左栏移出视口：" + JSON.stringify(d.opened.sidebar));
    assert.strictEqual(d.opened.expandVisible, true, "折叠后要能点「»」展开");
    // 右栏参与布局：不覆盖对话区
    assert.ok(d.opened.main.width > 300, "中央区仍有可用宽度：" + JSON.stringify(d.opened.main));
    assert.ok(d.opened.panel.left >= d.opened.main.right - 1,
      "右栏不能压在对话区上：" + JSON.stringify({ main: d.opened.main, panel: d.opened.panel }));
    if (d.opened.composer && d.opened.composer.width > 0) {
      assert.ok(d.opened.panel.left >= d.opened.composer.right - 1,
        "右栏不能压住输入区：" + JSON.stringify({ composer: d.opened.composer, panel: d.opened.panel }));
      assert.ok(d.opened.input.width >= 120, "输入框至少 120px：" + d.opened.input.width);
    }
    assert.ok(d.opened.scrollWidth <= d.opened.innerWidth + 1,
      "出现横向滚动说明布局溢出：" + JSON.stringify({ scroll: d.opened.scrollWidth, w: d.opened.innerWidth }));

    // 关闭右栏：左栏恢复
    assert.strictEqual(d.reclosed.panelOpen, false);
    assert.strictEqual(d.reclosed.collapsed, false, "关闭右栏后左栏要恢复");
    assert.strictEqual(d.reclosed.sidebarVis, "visible");
    assert.ok(d.reclosed.sidebar.width > 100, "左栏宽度恢复：" + d.reclosed.sidebar.width);
    assert.strictEqual(d.reclosed.expandVisible, false, "左栏展开时「»」应隐藏");

    // 用户主动展开：尊重选择，不再强行折叠
    assert.strictEqual(d.reopened.collapsed, true);
    assert.strictEqual(d.manual.collapsed, false, "点「»」后左栏展开");
    assert.ok(d.manual.sidebar.width > 100);
    assert.strictEqual(d.afterResize.collapsed, false, "用户手动展开后 resize 不应再折叠");

    console.log("OK narrow panel browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
