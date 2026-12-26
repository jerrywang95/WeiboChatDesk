// 抖音链接卡片：徽标「抖音」+ 作者 + 发布时间 + 点赞/评论/转发/收藏 + 正文（/api/linkpreview 解析）
// 运行：node tests/douyin_card.browser.test.js [--dump]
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

// Format the known UTC fixture independently of app.js, using the actual browser zone.
function expectedTime(browserYear, timeZone, priorYear) {
  const epoch = Date.UTC(browserYear - (priorYear ? 1 : 0), 9, 9, 12, 10, 59);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(epoch);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const year = Number(p.year) === browserYear ? "" : p.year + "年";
  return `${year}${Number(p.month)}月${Number(p.day)}日 ${p.hour}:${p.minute}`;
}

// Guard the expected formatter itself against assuming the runner’s local zone.
assert.strictEqual(expectedTime(2026, "UTC", false), "10月9日 12:10");
assert.strictEqual(expectedTime(2026, "Asia/Shanghai", false), "10月9日 20:10");
assert.strictEqual(expectedTime(2026, "UTC", true), "2025年10月9日 12:10");
assert.strictEqual(expectedTime(2026, "Asia/Shanghai", true), "2025年10月9日 20:10");

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-douyincard-"));
  try {
    for (const priorYear of [false, true]) {
      const scenario = priorYear ? "previous" : "current";
      const dom = await runChrome(`http://127.0.0.1:${port}/?s=douyinCard&priorYear=${priorYear ? 1 : 0}`, path.join(profileRoot, scenario));
      if (DUMP) console.log(dom.slice(0, 12000));
      const r = parseResult(dom);
      assert(r, "页面没写回结果");
      assert(!r.error, "页面内异常：" + r.error);
      assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
      const d = r.data;
      assert(d && d.card, "抖音链接应渲染出链接卡片：" + JSON.stringify(d));
      assert.strictEqual(d.chip, "抖音", "正文里的 t.cn 应换成「抖音」标签：" + d.chip);
      assert(d.chipCls.indexOf("lnk-chip") >= 0 && d.chipCls.indexOf("dy") >= 0, "标签样式类不对：" + d.chipCls);
      assert.strictEqual(d.chipHref, "https://v.douyin.com/Dbkq0FEvNWE/", "标签应指向展开后的抖音链接：" + d.chipHref);
      assert.strictEqual(d.badge, "抖音", "卡片徽标不对：" + d.badge);
      assert(d.badgeCls.indexOf("dy") >= 0, "卡片徽标样式类不对：" + d.badgeCls);
      assert.strictEqual(d.byline, "Flex27", "作者名不对：" + d.byline);
      assert(Number.isInteger(d.browserYear) && d.timeZone, "缺少浏览器时区或年份");
      assert.strictEqual(d.time, expectedTime(d.browserYear, d.timeZone, priorYear), "发布时间不对（" + d.timeZone + "）");
      assert.strictEqual(d.desc, "标题文案 #话题", "正文不对：" + d.desc);
      assert.strictEqual(d.stats, "赞 20.3万 · 评论 6472 · 转发 11.6万 · 收藏 3.6万", "赞/评/转/藏 一行不对：" + d.stats);
      assert.strictEqual(d.title, "", "抖音卡片不另放标题（文案已在正文）：" + d.title);
      assert.strictEqual(d.url, "v.douyin.com", "域名行不对：" + d.url);
      assert(d.msg.indexOf("复制打开抖音") >= 0, "原消息正文应保留：" + d.msg);
    }
    console.log("OK douyin_card browser (current and previous year)");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
