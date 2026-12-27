// 「消息呈现 · 按内容减弱」浏览器回归（离线 headless Chromium）
// 固定节日祝福语（整条相等）/ 关键词过滤（包含）+ 五档 + 面板输入 / 恢复默认 / 清空
// 运行：node tests/presentation_content.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-present-content-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=presentationContent`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 20000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    // 初始：分类命中与默认档位
    assert.strictEqual(d.initial.f1pcat, "content:festival", "节日祝福语应命中 content:festival：" + d.initial.f1pcat);
    assert.strictEqual(d.initial.f2pcat, "content:festival", "相同祝福语第二条也应命中：" + d.initial.f2pcat);
    assert(d.initial.summaries.join("|").indexOf("已折叠 2 条节日祝福语") >= 0,
      "节日祝福语默认折叠文案不对：" + JSON.stringify(d.initial.summaries));
    assert.strictEqual(d.initial.festCollapsed, true, "默认折叠应把祝福语收起");
    assert.strictEqual(d.initial.kwPcat, "content:keyword", "关键词命中应是 content:keyword：" + d.initial.kwPcat);
    assert(d.initial.kwClass.indexOf("prc-capsule") >= 0, "关键词默认档应是胶囊：" + d.initial.kwClass);
    assert(d.initial.kwPill.indexOf("这条消息里有关键字") >= 0, "胶囊应显示消息摘要：" + d.initial.kwPill);
    assert.strictEqual(d.initial.plainPcat, "", "普通消息不应命中：" + d.initial.plainPcat);
    assert(d.initial.plainText.indexOf("普通消息，不命中") >= 0, "普通消息应正常显示");
    assert.strictEqual(d.initial.greetKwPcat, "content:keyword", "关键词应优先于「早安」小类：" + d.initial.greetKwPcat);
    assert.strictEqual(d.initial.sysPcat, "sys:join", "系统消息仍走系统分类、不套关键词：" + d.initial.sysPcat);
    assert.strictEqual(d.initial.quotePcat, "", "引用消息只按 own_text 匹配（引用文字不算）：" + d.initial.quotePcat);
    assert.strictEqual(d.initial.kw2Pcat, "", "未命中关键词的消息不应被分类：" + d.initial.kw2Pcat);
    // 面板 UI
    assert.strictEqual(d.ui.hasFestivalInput, true, "面板应有节日祝福语输入框");
    assert.strictEqual(d.ui.hasKeywordInput, true, "面板应有关键词输入框");
    assert.strictEqual(d.ui.festivalVal, "🎉 中秋快乐，月圆人团圆！", "祝福语输入框应回填已保存列表：" + d.ui.festivalVal);
    assert.strictEqual(d.ui.keywordVal, "关键字\n早安", "关键词输入框应回填已保存列表：" + d.ui.keywordVal);
    assert(d.ui.festivalCount.indexOf("已设置 1 条祝福语") >= 0, "祝福语计数不对：" + d.ui.festivalCount);
    assert(d.ui.keywordCount.indexOf("已设置 2 个关键词") >= 0, "关键词计数不对：" + d.ui.keywordCount);
    assert.strictEqual(d.ui.contentTracks, 2, "按内容减弱应有两条五档轨道");
    assert.deepStrictEqual(d.ui.contentLabels, ["固定节日祝福语", "关键词过滤"], "两个分类名称不对");
    // 五档：隐藏 / 原文 / 精简 / 折叠
    assert.strictEqual(d.festHide.f1, false, "节日祝福语隐藏后应被剔除");
    assert.strictEqual(d.festHide.f2, false, "节日祝福语隐藏后第二条也应被剔除");
    assert.strictEqual(d.festHide.kw, true, "隐藏节日祝福语不应影响关键词消息");
    assert.strictEqual(d.festRaw.exists, true, "原文档应显示消息");
    assert(d.festRaw.text.indexOf("中秋快乐") >= 0, "原文档应显示原始正文：" + d.festRaw.text);
    assert.strictEqual(d.festRaw.collapsed, false, "原文档不应折叠");
    assert.strictEqual(d.festCompact.cover, true, "精简档应有摘要封面");
    assert(d.festCompact.hint.indexOf("中秋快乐") >= 0, "精简档封面应显示正文摘要：" + d.festCompact.hint);
    assert(d.festFold.summaries.join("|").indexOf("已折叠 2 条节日祝福语") >= 0,
      "折叠档汇总文案不对：" + JSON.stringify(d.festFold.summaries));
    assert.strictEqual(d.kwHide.kw, false, "关键词隐藏后应被剔除");
    assert.strictEqual(d.kwHide.kg, false, "关键词「早安」隐藏后也应被剔除");
    assert.strictEqual(d.kwHide.plain, true, "普通消息不受影响");
    assert.strictEqual(d.kwHide.kw2, true, "未命中的消息不受影响");
    assert.strictEqual(d.kwCapsule.covered, true, "关键词档位切回胶囊应生效");
    assert(d.kwCapsule.pill.indexOf("这条消息里有关键字") >= 0, "胶囊摘要不对：" + d.kwCapsule.pill);
    // 面板里改文本：新祝福语 + 新关键词
    assert.deepStrictEqual(d.afterInput.saved.festival, ["🎉 中秋快乐，月圆人团圆！", "春节快乐，万事如意！"],
      "祝福语保存不对：" + JSON.stringify(d.afterInput.saved));
    assert.deepStrictEqual(d.afterInput.saved.keyword, ["不命中词", "新的密语"],
      "关键词保存不对：" + JSON.stringify(d.afterInput.saved));
    assert.strictEqual(d.afterInput.kw2Pcat, "content:keyword", "改关键词后新命中消息应被分类：" + d.afterInput.kw2Pcat);
    assert.strictEqual(d.afterInput.kw2Capsule, true, "新命中消息应套用关键词当前档位（胶囊）");
    assert.strictEqual(d.afterInput.kwPcat, "", "被移出关键词的消息不应再被分类：" + d.afterInput.kwPcat);
    assert.strictEqual(d.afterInput.kgPcat, "greet", "「早安」不再命中关键词后应回到 greetings 小类：" + d.afterInput.kgPcat);
    assert.strictEqual(d.afterInput.plainPcat, "", "普通消息仍不受影响");
    assert(d.afterInput.countAfter.indexOf("已设置 2 个关键词") >= 0, "改关键词后计数不对：" + d.afterInput.countAfter);
    // 恢复默认：档位复位、文本保留
    assert.deepStrictEqual(d.afterReset.custom.festival, ["🎉 中秋快乐，月圆人团圆！", "春节快乐，万事如意！"], "恢复默认不应清空祝福语");
    assert.deepStrictEqual(d.afterReset.custom.keyword, ["不命中词", "新的密语"], "恢复默认不应清空关键词");
    assert.strictEqual(d.afterReset.festTier, "fold", "恢复默认后节日祝福语应回默认折叠：" + d.afterReset.festTier);
    assert.strictEqual(d.afterReset.kwTier, "capsule", "恢复默认后关键词应回默认胶囊：" + d.afterReset.kwTier);
    // 清空按钮
    assert.deepStrictEqual(d.afterClear.keyword, [], "清空按钮应清空关键词");
    assert(d.afterClear.keywordCount.indexOf("未设置") >= 0, "清空后应显示未设置：" + d.afterClear.keywordCount);
    console.log("OK presentation content browser");
  } finally {
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
