// 「监控群设置」浏览器回归（离线 headless Chromium）
// 真点击入口 / 保存 / 关闭重开 / 读取失败 / 空群 / 异步竞态，验证侧栏不切换。
// 运行：node tests/group_settings.browser.test.js [--dump]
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
                      '<script src="/fixtures/group_settings_harness.js"></script>\n'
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
  const m = /<pre id="gs-result">([\s\S]*?)<\/pre>/.exec(dom);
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

const names = (arr) => (arr || []).map((s) => String(s));
const gids = (list) => (list || []).map((x) => x.gid);
const chips = (arr) => (arr || []).join(" ");

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-gs-"));
  try {
    // 入口 → 保存 → 侧栏不变 → 关闭/重开仍显示待重启
    const save = await scenario(port, "save", profileRoot);
    assert.deepStrictEqual(names(save.before.names), ["合并时间线", "左群", "右群"]);
    assert.strictEqual(save.before.active, "左群");
    assert.deepStrictEqual(gids(save.opened.list), [111, 222]);
    assert.deepStrictEqual(save.opened.list.filter((x) => x.checked).map((x) => x.gid), [111]);
    assert.deepStrictEqual(gids(save.checked.list.filter((x) => x.checked)), [111, 222]);
    assert.strictEqual(save.during.saveText, "保存中…");
    assert.strictEqual(save.during.saveDisabled, true);
    assert.strictEqual(save.during.closeDisabled, true);
    assert.strictEqual(save.during.cancelDisabled, true);
    assert.strictEqual(save.during.retryDisabled, true);
    assert.strictEqual(save.duringCloseTry.dialogOpen, true, "保存中不能被点关");
    assert.strictEqual(save.saved.pendingVisible, true);
    assert.deepStrictEqual(gids(save.saved.list.filter((x) => x.checked)), [111, 222]);
    assert.ok(save.saved.status.indexOf("重启") >= 0, save.saved.status);
    assert.deepStrictEqual(chips(save.saved.currentChips), "左群111");
    assert.deepStrictEqual(chips(save.saved.pendingChips), "左群111 右群222");
    assert.deepStrictEqual(save.sidebarAfter, save.before, "保存后侧栏群列表/当前群不能切换");
    assert.strictEqual(save.closed.dialogOpen, false);
    assert.strictEqual(save.reopened.pendingVisible, true);
    assert.deepStrictEqual(gids(save.reopened.list.filter((x) => x.checked)), [111, 222]);
    assert.strictEqual(save.reopened.state.data.revision, "r2");
    assert.strictEqual(save.calls.post, 1);
    assert.deepStrictEqual(save.calls.lastPost.post.gids, [111, 222]);
    assert.strictEqual(save.calls.lastPost.post.base_revision, "r1");

    // GET 失败：不能沿用旧 can_edit/revision；重试成功后恢复
    const lf = await scenario(port, "loadFail", profileRoot);
    assert.strictEqual(lf.failed.errorVisible, true);
    assert.strictEqual(lf.failed.saveDisabled, true);
    assert.strictEqual(lf.failed.state.data, null, "失败后必须丢弃旧数据");
    assert.strictEqual(lf.failed.retryDisabled, false);
    assert.strictEqual(lf.retried.saveDisabled, false);
    assert.strictEqual(lf.retried.state.data.revision, "r2");
    assert.deepStrictEqual(gids(lf.retried.list), [111, 222]);

    // 关闭/重开：旧的慢 GET 结果必须被丢弃
    const race = await scenario(port, "race", profileRoot);
    assert.deepStrictEqual(gids(race.after.list), [222], "旧请求结果不能覆盖新打开的面板");
    assert.deepStrictEqual(chips(race.after.currentChips), "右群222");
    assert.deepStrictEqual(race.after.sidebar, race.before, "竞态期间侧栏不能切换");
    assert.ok(race.calls.get >= 2);

    // 没有已加入的群：空态、不可保存
    const empty = await scenario(port, "empty", profileRoot);
    assert.strictEqual(empty.opened.emptyVisible, true);
    assert.deepStrictEqual(empty.opened.list, []);
    assert.strictEqual(empty.opened.saveDisabled, true);

    // 原配置群已不在已加入列表：明确提示，且不能默认勾选
    const missing = await scenario(port, "missing", profileRoot);
    assert.ok(missing.opened.status.indexOf("999") >= 0, missing.opened.status);
    assert.ok(missing.opened.status.indexOf("不在已加入列表") >= 0, missing.opened.status);
    assert.deepStrictEqual(gids(missing.opened.list.filter((x) => x.checked)), [111]);
    assert.strictEqual(missing.opened.pendingVisible, true);
    assert.ok(chips(missing.opened.pendingChips).indexOf("已退出的群") >= 0);

    console.log("OK group settings browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
