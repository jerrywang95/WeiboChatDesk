// 视图级设置（左侧显示 / 合并时间线）浏览器回归（离线 headless Chromium）
// 真点击入口 / 勾选 / 保存 / 上限下限 / 栏序 / 本机持久化恢复。
// 运行：node tests/view_settings.browser.test.js [--dump]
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
                      '<script src="/fixtures/view_settings_harness.js"></script>\n'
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
  const m = /<pre id="vs-result">([\s\S]*?)<\/pre>/.exec(dom);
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
const gids = (rows) => (rows || []).map((x) => x.gid);
const checkedGids = (rows) => (rows || []).filter((x) => x.checked).map((x) => x.gid);
const orders = (rows) => (rows || []).filter((x) => x.checked).map((x) => x.order);

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-vs-"));
  try {
    // 左侧显示：默认全选 → 取消 C → 隐藏当前群自动切走 → 全不选时禁止保存
    const filter = await scenario(port, "filter", profileRoot);
    assert.deepStrictEqual(names(filter.before.names),
      ["合并时间线", "群A", "群B", "群C", "群D", "群E"]);
    assert.strictEqual(filter.before.active, "群A");
    assert.deepStrictEqual(checkedGids(filter.opened.rows), [111, 222, 333, 444, 555]);
    assert.strictEqual(filter.opened.selection, "已选 5 / 5 个群");
    assert.strictEqual(filter.unchecked.rows.find((x) => x.gid === 333).checked, false);
    assert.strictEqual(filter.unchecked.saveDisabled, false);
    assert.deepStrictEqual(names(filter.saved.names),
      ["合并时间线", "群A", "群B", "群D", "群E"]);
    assert.strictEqual(filter.saved.badge, "1");
    assert.strictEqual(filter.saved.badgeHidden, false);
    assert.ok(filter.saved.filterTitle.indexOf("4/5") >= 0, filter.saved.filterTitle);
    assert.strictEqual(filter.stored, "[333]");
    assert.strictEqual(filter.reopened.rows.find((x) => x.gid === 333).checked, false);
    assert.strictEqual(filter.none.selection, "已选 0 / 5 个群");
    assert.strictEqual(filter.none.saveDisabled, true, "全不选时保存必须禁用");
    assert.ok(filter.none.hint.indexOf("至少") >= 0, filter.none.hint);
    assert.deepStrictEqual(names(filter.afterHideCurrent.names),
      ["合并时间线", "群B", "群C", "群D", "群E"]);
    assert.strictEqual(filter.afterHideCurrent.chat, "群B", "隐藏当前群后要切走");
    assert.ok(filter.toast.indexOf("已隐藏「群A」") >= 0, filter.toast);
    assert.ok(filter.toast.indexOf("群B") >= 0, filter.toast);

    // 合并选择：2–4 个、顺序=栏序、第 5 个被拒绝
    const merge = await scenario(port, "merge", profileRoot);
    assert.deepStrictEqual(checkedGids(merge.opened.rows), [111, 222, 333, 444]);
    assert.deepStrictEqual(orders(merge.opened.rows), ["1", "2", "3", "4"]);
    assert.strictEqual(merge.opened.rows[0].upDisabled, true);
    assert.strictEqual(merge.opened.rows[3].downDisabled, true);
    assert.ok(merge.two.selection.indexOf("已选 2 个群") >= 0, merge.two.selection);
    assert.strictEqual(merge.one.saveDisabled, true, "只选 1 个群时保存必须禁用");
    assert.ok(merge.one.hint.indexOf("至少选择 2 个群") >= 0, merge.one.hint);
    assert.ok(merge.reordered.selection.indexOf("群C → 群A → 群B") >= 0, merge.reordered.selection);
    assert.deepStrictEqual(orders(merge.reordered.rows), ["2", "3", "1"]);  // DOM 按群列表顺序
    assert.ok(merge.saved.mergePreview.indexOf("3 个群 · 群C + 群A + 群B") >= 0, merge.saved.mergePreview);
    assert.strictEqual(merge.stored, "[333,111,222]");
    assert.ok(merge.mergeUrl.indexOf("gids=333,111,222") >= 0, merge.mergeUrl);
    assert.deepStrictEqual(orders(merge.reopened.rows), ["2", "3", "1"]);
    assert.deepStrictEqual(checkedGids(merge.capped.rows), [111, 222, 333, 444]);  // DOM 按群列表顺序
    assert.strictEqual(merge.capped.rows.find((x) => x.gid === 555).checked, false, "最多 4 个群");
    assert.ok(merge.toast.indexOf("最多选 4 个群") >= 0, merge.toast);
    assert.strictEqual(merge.cancelled.open, false);
    assert.deepStrictEqual(merge.view.merge, [333, 111, 222], "取消不能改动已保存的设置");

    // 本机持久化恢复：隐藏 B、合并 D→C、上次停在 B -> 回落到 A
    const restore = await scenario(port, "restore", profileRoot);
    assert.deepStrictEqual(names(restore.sidebar.names),
      ["合并时间线", "群A", "群C", "群D", "群E"]);
    assert.strictEqual(restore.sidebar.badge, "1");
    assert.strictEqual(restore.sidebar.chat, "群A", "上次看的群被隐藏时回落到第一个仍显示的群");
    assert.ok(restore.sidebar.mergePreview.indexOf("2 个群 · 群D + 群C") >= 0, restore.sidebar.mergePreview);
    assert.deepStrictEqual(restore.view.hidden, [222]);
    assert.deepStrictEqual(restore.view.merge, [444, 333]);
    assert.deepStrictEqual(checkedGids(restore.mergeDialog.rows), [333, 444]);
    assert.deepStrictEqual(orders(restore.mergeDialog.rows), ["2", "1"]);  // D 是第 1 栏、C 是第 2 栏
    assert.ok(restore.mergeDialog.selection.indexOf("群D → 群C") >= 0, restore.mergeDialog.selection);

    console.log("OK view settings browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
