// 卡片修复回归：微博头条文章卡片 / 正文图片链接原地替换 / 黑名单覆盖撤回通知（离线 headless Chromium）
// 运行：node tests/card_article_photo_recall.browser.test.js [--dump]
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
// 1x1 透明 PNG：卡片封面 / 正文图片都走 /api/proxy，测试服务器给一张能加载的图
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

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
    if (u === "/api/proxy") { res.writeHead(200, { "Content-Type": "image/png" }); res.end(PNG_1X1); return; }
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-card-fixes-"));
  const run = async (scenario) => {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=${scenario}`, path.join(profileRoot, scenario));
    if (DUMP) console.log(dom.slice(0, 20000));
    const r = parseResult(dom);
    assert(r, `${scenario}: 页面没写回结果`);
    assert(!r.error, `${scenario}: 页面内异常：` + r.error);
    assert(!(r.errors && r.errors.length), `${scenario}: 页面内 JS 错误：` + (r.errors || []).join(" | "));
    return r.data;
  };
  try {
    // 1) 微博头条文章卡片
    {
      const d = await run("cardArticle");
      assert.strictEqual(d.badge1, "微博文章", "文章卡片徽标应是「微博文章」：" + d.badge1);
      assert.strictEqual(d.title1, "灵气是一种穿透力", "文章卡片应显示标题：" + d.title1);
      assert.strictEqual(d.byline1, "吴苏媚", "文章卡片应显示作者：" + d.byline1);
      assert(d.time1.indexOf("12月26日 18:57") >= 0, "文章卡片应显示发布时间：" + d.time1);
      assert.strictEqual(d.hasDescEl1, false, "摘要为空时不应渲染 desc 块");
      assert(d.pic1.indexOf("/api/proxy") === 0 && d.pic1.indexOf("cov.jpg") >= 0, "文章卡片应显示封面缩略图：" + d.pic1);
      assert.strictEqual(d.href1, "https://weibo.com/ttarticle/p/show?id=2309405380449886667130", "文章卡片应指向原文：" + d.href1);
      assert.strictEqual(d.title2, "有摘要的文章", "有摘要的文章也要显示标题：" + d.title2);
      assert.strictEqual(d.badge2, "微博文章", "文章卡片徽标不对：" + d.badge2);
      assert.strictEqual(d.desc2, "这是文章摘要正文，会显示在标题下面。", "文章摘要正文应显示：" + d.desc2);
      assert(d.time2.indexOf("1月2日 03:04") >= 0, "跨年文章时间应带年份：" + d.time2);
      assert(d.time2.indexOf("2025年") >= 0, "跨年文章时间应带年份：" + d.time2);
      assert.strictEqual(d.previewCalls, 0, "文章卡片信息来自离线字段，不应发起 /api/linkpreview 请求");
    }
    // 2) 正文图片链接原地替换
    {
      const d = await run("photoLinkReplace");
      assert.strictEqual(d.img, true, "t.cn 图片链接应被替换成图片");
      assert(d.imgSrc.indexOf("/api/proxy") === 0 && d.imgSrc.indexOf("4242e8adgy1ikemjjyw8yj20l419dnp0") >= 0,
        "图片地址不对：" + d.imgSrc);
      assert.strictEqual(d.bound, "1", "替换出的图片应绑好灯箱点击（dataset.bound）");
      assert.deepStrictEqual(d.linkTexts, ["http://example.com/x"], "只应替换图片链接，普通链接保留：" + JSON.stringify(d.linkTexts));
      assert.strictEqual(d.linkCount, 1, "普通外链仍应是 a.c-inline-link");
      assert.strictEqual(d.cpicRows, 0, "不应再把缩略图补到段落 / 转发链末尾（.c-pics 应为 0）");
      assert.strictEqual(d.inlinePics, 1, "正文里应只有 1 张替换出的图片");
      assert(d.descText.indexOf("又搜了下") >= 0 && d.descText.indexOf("假设上海只有100辆网约车") >= 0,
        "替换图片后正文文字应保留：" + d.descText);
      assert.strictEqual(d.display, "block", "替换图片应独占一行（块级）：" + d.display);
      assert.strictEqual(d.maxH, "280px", "替换图片应限制最大高度：" + d.maxH);
    }
    // 3) 黑名单覆盖撤回通知
    {
      const d = await run("blacklistRecall");
      assert.strictEqual(d.initial.b, false, "黑名单成员的消息应被隐藏");
      assert.strictEqual(d.initial.recallB, false, "黑名单成员的撤回通知默认也应被隐藏");
      assert.strictEqual(d.initial.recallN, true, "普通成员的撤回通知应正常显示");
      assert.strictEqual(d.initial.sysNode, true, "系统提示不受黑名单影响");
      assert.strictEqual(d.capsule.recallB, true, "黑名单改成胶囊后撤回通知应重新出现");
      assert.strictEqual(d.capsule.pcat, "blk:capsule:77", "撤回通知应套用黑名单分类：" + d.capsule.pcat);
      assert(d.capsule.text.indexOf("黑名单人 撤回了一条消息") >= 0, "胶囊应显示撤回文案：" + d.capsule.text);
      assert.strictEqual(d.compact.recallB, true, "黑名单改成精简后撤回通知应显示");
      assert(d.compact.cls.indexOf("prc-compact") >= 0, "精简档应套在撤回通知上：" + d.compact.cls);
      assert.strictEqual(d.compact.cover, true, "精简档应有展开封面");
      assert.strictEqual(d.raw.pcat, "blk:raw:77", "原文档 pcat 不对：" + d.raw.pcat);
      assert(d.raw.text.indexOf("黑名单人 撤回了一条消息") >= 0, "原文档应显示撤回原文：" + d.raw.text);
      assert.strictEqual(d.hide.recallB, false, "切回隐藏后撤回通知应再次被剔除");
      assert.strictEqual(d.hide.recallN, true, "普通成员的撤回通知不受影响");
      assert.strictEqual(d.hide.sysNode, true, "系统提示仍显示");
      assert.strictEqual(d.hide.b, false, "黑名单成员消息仍隐藏");
    }
    console.log("OK card article / photo replace / blacklist recall browser");
  } finally {
    try { srv.close(); } catch (e) {}
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
