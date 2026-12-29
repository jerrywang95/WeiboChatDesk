// 存储空间（计划式清理）与「聊天记录 → 获取全部历史消息」浏览器回归（离线 headless Chromium）
// 运行：node tests/storage_history.browser.test.js [--dump]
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
                      '<script src="/fixtures/storage_history_harness.js"></script>\n'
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
function runChrome(url, profileDir, size) {
  return new Promise((resolve, reject) => {
    const args = ["--dump-dom", "--virtual-time-budget=30000",
      "--user-data-dir=" + profileDir, "--no-first-run", "--no-default-browser-check",
      "--disable-gpu", "--hide-scrollbars", "--window-size=" + (size || "1280,900"), "--disable-extensions",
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
  const m = /<pre id="sh-result"[^>]*>([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}
async function scenario(port, name, profileRoot, size) {
  const prof = path.join(profileRoot, name);
  fs.mkdirSync(prof, { recursive: true });
  const dom = await runChrome(`http://127.0.0.1:${port}/?s=${encodeURIComponent(name)}`, prof, size);
  if (DUMP) console.log("\n───── " + name + " ─────\n" + dom.slice(0, 12000));
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果`);
  if (r.error) throw new Error(`[${name}] 页面内异常（stage=${r.stage}）：\n${r.error}`);
  if (!r.ok) throw new Error(`[${name}] 场景失败`);
  return r.data;
}

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-sh-"));
  try {
    // ── 存储空间：分类展示 + 计划 + 确认清理 ──
    const st = await scenario(port, "storage", profileRoot);
    assert.deepStrictEqual(st.capsBefore, { historyTab: true, historyBtn: true }, "能力位开启时出现聊天记录入口");
    assert.strictEqual(st.loaded.hidden, false, "统计完成后展示数据");
    assert.strictEqual(st.loaded.rows.length, 10, "十类全展示（含其他本地数据 / 待确认数据 / 可再生缓存）");
    assert.ok(st.loaded.rows.some((r) => /其他本地数据/.test(r)), st.loaded.rows.join(" | "));
    assert.ok(st.loaded.rows.some((r) => /待确认数据/.test(r)), st.loaded.rows.join(" | "));
    assert.ok(st.loaded.rows.some((r) => /可再生缓存/.test(r)), st.loaded.rows.join(" | "));
    assert.ok(/可清理 1 ?KB/.test(st.loaded.reclaim), "可清理显示字节数：" + st.loaded.reclaim);
    assert.strictEqual(st.loaded.clearDisabled, false, "有可清理项且已统计时可点清理");
    assert.strictEqual(st.loaded.confirmHidden, true, "确认行默认隐藏");
    assert.strictEqual(st.confirming.confirmHidden, false, "点清理后出现确认行");
    assert.ok(/预计释放 1 ?KB/.test(st.confirming.confirmText), st.confirming.confirmText);
    assert.ok(/保留聊天记录、图片、视频、语音、文件及收藏/.test(st.confirming.confirmText), "确认文案写明保护范围");
    assert.strictEqual(st.cleanCalls.length, 1, "确认后才发清理请求");
    assert.strictEqual(st.cleanCalls[0].confirm, true);
    assert.strictEqual(st.cleanCalls[0].plan_id, "plan-abc123", "清理必须带统计时拿到的计划号");
    assert.strictEqual(st.cleanCalls[0].sess, "cred-x", "清理带当前账号凭证");
    assert.ok(/已清理 1 个文件，释放 1 ?KB/.test(st.after.status), st.after.status);
    assert.ok(st.usageCalls >= 2, "清理后自动重新统计");

    // ── 聊天记录：群列表 / 任务 / 确认框 / 开始 / 暂停 ──
    const h = await scenario(port, "history", profileRoot);
    assert.strictEqual(h.pane.groups.length, 2, "列出可选的群");
    assert.ok(/按近两年估算，入群时间未知/.test(h.pane.groups[0].desc), h.pane.groups[0].desc);
    assert.ok(/按入群时间/.test(h.pane.groups[1].desc), h.pane.groups[1].desc);
    assert.ok(/本地 3 条/.test(h.pane.groups[0].desc), h.pane.groups[0].desc);
    assert.strictEqual(h.pane.tasks.length, 1, "展示已有任务");
    assert.ok(/群A · 正在获取历史消息/.test(h.pane.tasks[0].name), h.pane.tasks[0].name);
    assert.ok(h.pane.tasks[0].lines.some((l) => /已提交 3 页 · 已核对 120 条 · 新增 100 条 · 已有 20 条/.test(l)), h.pane.tasks[0].lines.join(" | "));
    assert.ok(h.pane.tasks[0].lines.some((l) => /媒体已保存 5 项 · 待处理 2 项/.test(l)), h.pane.tasks[0].lines.join(" | "));
    assert.ok(h.pane.tasks[0].lines.some((l) => /预计可追溯到/.test(l)), "显示预计可追溯到");
    assert.ok(h.pane.tasks[0].btns.includes("暂停") && h.pane.tasks[0].btns.includes("停止"), h.pane.tasks[0].btns.join(","));
    assert.strictEqual(h.allChecked.all, true, "全选");
    assert.strictEqual(h.allChecked.groups.every((g) => g.checked), true);
    assert.strictEqual(h.dlg.open, true, "点开始先出确认框（不直接发请求）");
    assert.ok(/账号：测试者/.test(h.dlg.body), h.dlg.body);
    assert.ok(/目标群：群A、群B/.test(h.dlg.body), h.dlg.body);
    assert.ok(/预计可追溯到/.test(h.dlg.body), "确认框展示预计边界");
    assert.strictEqual(h.defaultScope, "all", "范围默认=全部可访问历史");
    assert.strictEqual(h.startCountAfterFirst, 1, "第一次点开始只发一次创建请求");
    assert.deepStrictEqual(h.startCalls[0].gids, [101, 102], "gids 按选择的群提交");
    assert.strictEqual(h.startCalls[0].mode, "messages", "媒体策略按选择提交");
    assert.strictEqual(h.startCalls[0].sess, "cred-x");
    assert.strictEqual(h.startCalls[0].until_ts, Date.parse("2026-12-20T00:00:00+08:00"), "选截止日期 → 提交 until_ts（北京时间当天 0 点）");
    assert.strictEqual(h.startCalls[0].max_msgs, undefined, "只设日期时不带 max_msgs");
    assert.ok(h.afterStart.tasks.some((t) => t.lines.some((l) => /范围：只取到 2026-12-20（含当天）/.test(l))),
      "任务卡片显示范围：" + JSON.stringify(h.afterStart.tasks.map((t) => t.lines)));
    assert.strictEqual(h.afterStart.tasks.length, 2, "开始后任务列表多一条");
    assert.ok(h.afterStart.tasks.some((t) => /群B · 排队中/.test(t.name)), JSON.stringify(h.afterStart.tasks.map((t) => t.name)));
    assert.strictEqual(h.actionCalls[0].action, "pause", "点暂停 → POST history/task");
    assert.strictEqual(h.mediaBtn, true, "有媒体待办的暂停任务出现「补齐媒体」按钮");
    assert.strictEqual(h.actionCalls.length, 2);
    assert.strictEqual(h.actionCalls[1].action, "media", "补齐媒体 → POST history/task media");
    assert.ok(h.afterPause.tasks.some((t) => t.name.indexOf("群A · 已暂停") === 0), JSON.stringify(h.afterPause.tasks.map((t) => t.name)));
    assert.ok(/目标群：群A/.test(h.dlgFromBtn.body), "标题栏按钮默认选中当前群：" + h.dlgFromBtn.body);
    assert.strictEqual(h.dlgFromBtn.scope, "all", "每次打开确认框默认选「全部」");
    assert.strictEqual(h.closedAfterCancel, true);
    assert.strictEqual(h.startCalls.length, 2, "第二次从标题栏按钮开始（每群最多 333 条）");
    assert.strictEqual(h.startCalls[1].max_msgs, 333, "选每群最多条数 → 提交 max_msgs");
    assert.strictEqual(h.startCalls[1].until_ts, undefined, "只设条数时不带 until_ts");
    assert.deepStrictEqual(h.startCalls[1].gids, [101], "标题栏按钮 → 当前群 101");
    assert.ok(h.afterMaxTasks.some((t) => t.lines.some((l) => /范围：每群最多 333 条/.test(l))),
      "任务卡片显示条数范围：" + JSON.stringify(h.afterMaxTasks.map((t) => t.lines)));

    // ── 旧后端（无 storage_plan / history 能力位）：不显示历史入口，存储页走旧的按目录清理 ──
    const lg = await scenario(port, "legacy", profileRoot);
    assert.strictEqual(lg.caps.historyTabVisible, false, "无能力位时不出现聊天记录页签");
    assert.strictEqual(lg.caps.historyBtnVisible, false, "无能力位时不出现标题栏历史按钮");
    assert.strictEqual(lg.caps.spaceTabVisible, true);
    assert.strictEqual(lg.loaded.rows.length, 5, "旧后端显示旧的五类");
    assert.ok(/预计可释放/.test(lg.loaded.reclaim), lg.loaded.reclaim);
    assert.strictEqual(lg.clearCalls.length, 1, "确认后调用旧 clear-cache 接口");
    assert.strictEqual(lg.clearCalls[0].confirm, true);
    assert.strictEqual(lg.clearCalls[0].sess, "cred-x");
    assert.ok(/已清理 2 个文件，预计释放 1 ?KB/.test(lg.status), lg.status);

    // ── 窄窗口 + 深色主题：两个页签与确认框都不横向溢出、按钮可见 ──
    const nw = await scenario(port, "narrow", profileRoot, "430,820");
    assert.strictEqual(nw.m1.theme, "dark");
    assert.ok(nw.m1.vw <= 470, "窄窗口宽度：" + nw.m1.vw);
    assert.ok(nw.m1.paneOverflow <= 1, "存储页横向溢出 " + nw.m1.paneOverflow);
    assert.strictEqual(nw.m1.rows, 10);
    assert.strictEqual(nw.m1.clearVisible, true, "窄窗口下清理按钮仍完整可见");
    assert.ok(nw.m2.histPaneOverflow <= 1, "聊天记录页横向溢出 " + nw.m2.histPaneOverflow);
    assert.strictEqual(nw.m2.dialogFits, true, "确认框不超出窗口宽度");
    assert.ok(nw.m2.dialogHOverflow <= 1, "确认框内部横向溢出 " + nw.m2.dialogHOverflow);
    assert.strictEqual(nw.m2.goVisible, true, "确认框的开始按钮可见");

    console.log("OK storage & history browser");
  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch (e) {}
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
