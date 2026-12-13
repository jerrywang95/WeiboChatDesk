// 换号重启后草稿隔离（P1-01）浏览器回归 · 离线 headless Chromium
// A 写草稿 → 服务以 B 重启（同群）→ 不得继承/发出 A 的草稿；切回 A 能恢复；
// 同账号重启保留草稿；队列中途换号不产生 B 身份的上传。
// 运行：node tests/restart_identity.browser.test.js [--dump]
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
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };
let CHROME = process.env.CHROME_BIN || "";

function patchedIndex() {
  let html = fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8");
  html = html.replace('<link rel="stylesheet" href="/assets/style.css">',
                      '<link rel="stylesheet" href="/frontend/style.css">');
  html = html.replace('<script src="/assets/app.js"></script>',
                      '<script src="/fixtures/restart_identity_harness.js"></script>\n'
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
  const m = /<pre id="ri-result">([\s\S]*?)<\/pre>/.exec(dom);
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-ri-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/`, path.join(profileRoot, "p"));
    if (DUMP) console.log(dom.slice(0, 3000));
    const r = parseResult(dom);
    if (!r) throw new Error("页面没写回结果");
    if (r.error) throw new Error("页面内异常：\n" + r.error);
    const jsErrors = (r.errors || []).filter((s) => !/ResizeObserver loop/.test(s));
    if (jsErrors.length) throw new Error("页面内 JS 错误: " + jsErrors.join(" | "));
    if (DUMP) console.log(JSON.stringify(r.data, null, 1));
    const d = r.data;

    // 1) 前置：草稿确实写进了输入框
    assert.strictEqual(d.before.input, "A的私人草稿");

    // 2) 换号后：输入框清空，状态提示账号变更
    assert.strictEqual(d.afterSwap.input, "", "B 不能继承 A 的草稿");
    assert.ok(/账号已变更/.test(d.afterSwap.status), "要提示账号已变更：" + d.afterSwap.status);

    // 3) B 身份下点发送：一个请求都不能发出去
    assert.deepStrictEqual(d.afterClick.sends, [], "B 不得发出 A 的草稿");
    assert.strictEqual(d.afterClick.input, "", "被拦住后输入框仍为空");
    assert.ok(/账号已变更|停止发送|刷新/.test(d.afterClick.status),
              "要明确提示停止发送：" + d.afterClick.status);

    // 4) 切回 A：草稿恢复
    assert.strictEqual(d.backToA.input, "A的私人草稿", "切回原账号应恢复草稿");

    // 5) 同账号重启：草稿保留
    assert.strictEqual(d.sameAccount.input, "同账号草稿", "同账号重启不能丢草稿");

    // 6) 队列中途换号：后续附件不得以 B 上传
    assert.strictEqual(d.queue.leaked, 0, "不能出现 sess=B 的上传：" + JSON.stringify(d.queue.uploads));
    assert.ok(d.queue.uploads.length <= 1, "最多只有换号前已开始的那一个：" + d.queue.uploads.length);

    console.log("OK restart identity browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
