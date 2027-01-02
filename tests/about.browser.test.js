// 关于与更新（应用内版本 / 检查更新）浏览器回归（离线 headless Chromium）
// 验证：版本号展示、发现新版、更新说明展开、下载链接、已是最新、检查失败降级、手动强制检查。
// 运行：node tests/about.browser.test.js [--dump]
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
                      '<script src="/fixtures/about_harness.js"></script>\n'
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
  const m = /<pre id="about-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}

async function scenario(port, name, profileRoot) {
  const prof = path.join(profileRoot, name);
  fs.mkdirSync(prof, { recursive: true });
  const dom = await runChrome(`http://127.0.0.1:${port}/?s=${encodeURIComponent(name)}`, prof);
  if (DUMP) console.log("\n───── " + name + " ─────\n" + dom.slice(0, 8000));
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果`);
  if (r.error) throw new Error(`[${name}] 页面内异常：\n${r.error}`);
  if (r.errors && r.errors.length) throw new Error(`[${name}] 页面内 JS 错误: ${r.errors.join(" | ")}`);
  return r.data;
}

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-about-"));
  try {
    // 发现新版：侧栏版本号、当前版本、下载链接、更新说明展开
    const desktop = await scenario(port, "legacyRust", profileRoot);
    assert.strictEqual(desktop.opened.latestVersion, "v0.6.4");
    assert.ok(desktop.opened.status.includes("v0.6.4"));
    assert.ok(desktop.opened.checked.includes("2027"), desktop.opened.checked);
    assert.strictEqual(desktop.notes.notes, "桌面更新");
    assert.ok(desktop.opened.download.endsWith("/releases/tag/v0.6.4"));
    const up = await scenario(port, "update", profileRoot);
    assert.strictEqual(up.before.sideVersion, "v0.2.0");
    assert.strictEqual(up.before.current, "v0.2.0");
    assert.ok(up.before.commit.indexOf("daea693") >= 0, up.before.commit);
    assert.ok(up.before.source.indexOf("v0.2.0") >= 0, up.before.source);
    assert.strictEqual(up.opened.open, true);
    assert.strictEqual(up.opened.latestVisible, true);
    assert.strictEqual(up.opened.latestVersion, "v0.3.0");
    assert.strictEqual(up.opened.download, "https://example.com/WeiboChatDesk-share-0.3.0.zip");
    assert.strictEqual(up.opened.downloadText, "下载新版");
    assert.ok(up.opened.status.indexOf("发现新版本") >= 0, up.opened.status);
    assert.strictEqual(up.opened.notesVisible, false, "说明默认收起");
    assert.strictEqual(up.notes.notesVisible, true);
    assert.ok(up.notes.notes.indexOf("升级助手") >= 0, up.notes.notes);
    assert.strictEqual(up.notes.notesBtn, "收起更新说明");
    assert.strictEqual(up.closedNotes.notesVisible, false);
    assert.strictEqual(up.afterClose.open, false, "关闭按钮要能关掉对话框");
    assert.ok(up.calls.length >= 1, "打开对话框应触发一次更新检查（启动时可能已缓存一次）");

    // 已是最新
    const same = await scenario(port, "noupdate", profileRoot);
    assert.strictEqual(same.snap.latestVisible, false);
    assert.ok(same.snap.status.indexOf("已是最新") >= 0, same.snap.status);

    // 断网：错误提示保留，界面不崩
    const bad = await scenario(port, "error", profileRoot);
    assert.ok(bad.snap.status.indexOf("OSError") >= 0, bad.snap.status);
    assert.strictEqual(bad.snap.latestVisible, false);
    assert.ok(bad.snap.sideVersion === "v0.2.0", "版本信息仍然可见");

    // 手动检查必须带 force=1
    const manual = await scenario(port, "manual", profileRoot);
    assert.ok(manual.calls.some((u) => u.indexOf("force=1") >= 0), manual.calls.join(","));

    // 演示模式：只显示本地信息，不联网
    const demo = await scenario(port, "demo", profileRoot);
    assert.ok(demo.snap.status.indexOf("演示模式") >= 0, demo.snap.status);
    assert.strictEqual(demo.snap.latestVisible, false);
    assert.strictEqual(demo.snap.dotVisible, false);

    console.log("OK about/update browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
