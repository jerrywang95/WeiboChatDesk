// 消息呈现五档 / 展示优化开关真实渲染回归（离线 headless Chromium）
// 运行：node tests/presentation_preview.browser.test.js [--dump]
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-presentation_tiers-"));
  try {
    const dom = await runChrome(`http://127.0.0.1:${port}/?s=presentationTiers`, path.join(profileRoot, "pv"));
    if (DUMP) console.log(dom.slice(0, 12000));
    const r = parseResult(dom);
    assert(r, "页面没写回结果");
    assert(!r.error, "页面内异常：" + r.error);
    assert(!(r.errors && r.errors.length), "页面内 JS 错误：" + (r.errors || []).join(" | "));
    const d = r.data;
    // 默认全部按「优化」档：表情图+@可点、丰富卡片、引用块、增强媒体、模板链接
    assert(d.defaults.sysClass.indexOf("msg-system") >= 0, "系统消息默认应为胶囊外壳");
    assert.strictEqual(d.defaults.sysText, "群友 加入了群", "系统模板默认应走模板渲染：" + d.defaults.sysText);
    assert.strictEqual(d.defaults.emoji, 1, "默认优化档应显示 [表情] 转图");
    assert.strictEqual(d.defaults.mention, 1, "默认优化档 @ 应可点");
    assert.strictEqual(d.defaults.link, 1, "默认优化档 URL 应渲染成链接");
    assert(d.defaults.linkText.indexOf("https://example.com") >= 0, "默认优化档 URL 应可点原文：" + d.defaults.linkText);
    assert(d.defaults.linkCard >= 1, "默认优化档纯链接消息应补上微博卡片");
    assert(d.defaults.linkCardText.indexOf("链接解析标题") >= 0 && d.defaults.linkCardText.indexOf("链接解析摘要") >= 0,
      "默认优化档链接卡片应只显示链接解析出的标题/摘要：" + d.defaults.linkCardText);
    assert(d.defaults.linkCardText.indexOf("RK3588") < 0,
      "链接卡片不能把原消息正文当标题：" + d.defaults.linkCardText);
    assert.strictEqual(d.defaults.weblink, 0, "优化档链接不是官方「网页链接」样式");
    assert.strictEqual(d.defaults.cardBasic, false, "默认优化档卡片不应是基础卡片");
    assert(d.defaults.cardPics >= 1, "默认优化档应显示卡片附图：" + d.defaults.cardPics);
    assert.strictEqual(d.defaults.cardRt, true, "默认优化档应显示原博");
    assert.strictEqual(d.defaults.cardRawBtn, true, "卡片仍应提供「原文」入口");
    assert.strictEqual(d.defaults.sysRawBtn, true, "系统消息应提供「原文」入口");
    assert.strictEqual(d.defaults.quoteBlock, true, "默认优化档应拆成引用块");
    assert.strictEqual(d.defaults.quoteJump, 1, "默认优化档应有引用跳转按钮");
    assert(d.defaults.quoteBody.indexOf("被引用正文内容") >= 0, "默认引用块正文不对：" + d.defaults.quoteBody);
    assert(d.defaults.quoteText.indexOf("我的回复") >= 0, "默认引用消息本层正文不对：" + d.defaults.quoteText);
    assert.strictEqual(d.defaults.imgBasic, false, "默认优化档媒体应是增强图片");
    assert.strictEqual(d.defaults.fraudLinks, 1, "默认优化档防诈模板链接应可点");
    assert.strictEqual(d.defaults.fraudLinkText, "查看案例", "防诈模板链接文字不对");
    assert(d.defaults.fraudHref.indexOf("https://example.com/case") === 0, "防诈模板链接地址不对：" + d.defaults.fraudHref);
    assert.strictEqual(d.defaults.summaries, 1, "默认早安应折叠成 1 条汇总");
    assert(d.defaults.summaryText.indexOf("已折叠 3 条打招呼信息") >= 0, "默认折叠文案不对：" + d.defaults.summaryText);
    assert.strictEqual(d.defaults.thanksChip, true, "红包感谢语默认精简（🧧 提示）");
    assert.strictEqual(d.defaults.greetHidden, true, "默认折叠的招呼应收起");
    assert.strictEqual(d.optInfo.tracks, 5, "5 项展示优化都应使用三档轨道");
    assert.deepStrictEqual(d.optInfo.btns, ["原文", "官方", "优化"], "展示优化档位名称不对");
    assert.strictEqual(d.optInfo.checkboxes, 0, "旧复选框应全部移除");
    // 链接卡片化：原文=裸链接；优化=丰富卡片；官方=基础卡片/网页链接（默认已校验）
    assert.strictEqual(d.linkRaw.cardCount, 0, "链接卡片化原文档不应显示卡片");
    assert(d.linkRaw.cardText.indexOf("http://t.cn/A6raw") >= 0, "原文档应露出裸链接：" + d.linkRaw.cardText);
    assert(d.linkRaw.linkText.indexOf("http://t.cn/A6WX") >= 0 && d.linkRaw.weblink === 0,
      "原文档纯链接消息应显示裸地址：" + d.linkRaw.linkText);
    // 链接卡片化：官方=基础卡片 + 公众号「网页链接」跳转到真实地址
    assert.strictEqual(d.linkOfficial.cardBasic, true, "官方档应是基础卡片");
    assert.strictEqual(d.linkOfficial.cardPics, 0, "官方基础卡片不应带附图增强：" + d.linkOfficial.cardPics);
    assert.strictEqual(d.linkOfficial.cardRt, false, "官方基础卡片不应带原博增强");
    assert.strictEqual(d.linkOfficial.linkCard, 0, "官方档纯链接消息不补我们的卡片");
    assert.strictEqual(d.linkOfficial.weblink, 1, "官方档纯链接消息应显示「网页链接」");
    assert(d.linkOfficial.weblinkHref.indexOf("https://weibo.cn/sinaurl?u=https%3A%2F%2Fmp.weixin.qq.com%2Fs%2Fabc") === 0,
      "官方「网页链接」应跳到展开后的真实地址：" + d.linkOfficial.weblinkHref);
    assert(d.linkOfficial.linkText2.indexOf("网页链接") >= 0 && d.linkOfficial.linkText2.indexOf("http://t.cn") < 0,
      "官方档不应露出裸短链：" + d.linkOfficial.linkText2);
    assert.strictEqual(d.linkEnh.cardBasic, false, "优化档不应是基础卡片");
    assert(d.linkEnh.cardPics >= 1, "优化档应显示卡片附图：" + d.linkEnh.cardPics);
    assert.strictEqual(d.linkEnh.cardRt, true, "优化档应显示原博");
    assert(d.linkEnh.linkCard >= 1, "优化档应给纯链接消息补上微博卡片");
    assert(d.linkEnh.linkCardText.indexOf("链接解析标题") >= 0 && d.linkEnh.linkCardText.indexOf("RK3588") < 0,
      "优化档链接卡片应只显示链接解析出的标题/摘要：" + d.linkEnh.linkCardText);
    // 文本增强：原文=纯文本；官方=表情图；优化=表情图+@可点
    assert.strictEqual(d.textRaw.emoji, 0, "文本增强原文档不应有表情图");
    assert.strictEqual(d.textRaw.mention, 0, "文本增强原文档 @ 不应成链接");
    assert(d.textRaw.text.indexOf("[太阳]") >= 0 && d.textRaw.text.indexOf("@群友") >= 0,
      "文本增强原文档应显示纯文本：" + d.textRaw.text);
    assert.strictEqual(d.textOfficial.emoji, 1, "官方档应有官方表情图");
    assert.strictEqual(d.textOfficial.mention, 0, "官方档 @ 仍应是普通文字");
    assert(d.textOfficial.text.indexOf("@群友") >= 0 && d.textOfficial.text.indexOf("[太阳]") < 0,
      "官方档文本显示不对：" + d.textOfficial.text);
    assert.strictEqual(d.textEnh.emoji, 1, "优化档应有表情图");
    assert.strictEqual(d.textEnh.mention, 1, "优化档 @ 应可点");
    // 引用解析：优化=结构化引用块+跳转；原文/官方=不拆引用块
    assert.strictEqual(d.quoteEnh.block, true, "优化档应显示引用块");
    assert.strictEqual(d.quoteEnh.jump, 1, "优化档应有引用跳转");
    assert(d.quoteEnh.qtext.indexOf("被引用正文内容") >= 0, "引用块正文不对");
    assert.strictEqual(d.quoteRaw.block, false, "引用解析原文档不应拆引用块");
    assert(d.quoteRaw.text.indexOf("//@甲") >= 0, "引用解析原文档应显示全文");
    assert.strictEqual(d.quoteOfficial.block, false, "引用解析官方档不拆引用块（官方网页版行为）");
    assert.strictEqual(d.quoteOfficial.jump, 0, "官方档不应有引用跳转按钮");
    assert(d.quoteOfficial.text.indexOf("//@甲") >= 0 && d.quoteOfficial.text.indexOf("我的回复") >= 0,
      "官方档应直接显示全文：" + d.quoteOfficial.text);
    // 系统模板：原文=界面原始 content；官方/优化=模板数据渲染
    assert(d.sysRawOpt.text.indexOf("{{nick.DATA}}") >= 0, "系统模板原文档应显示原始占位内容：" + d.sysRawOpt.text);
    assert.strictEqual(d.sysRawOpt.cls.indexOf("msg-system") >= 0, true, "系统模板原文档仍是胶囊外壳");
    assert(d.fraudRawOpt.text.indexOf("{{cases.DATA}}") >= 0 && d.fraudRawOpt.links === 0,
      "系统模板原文档不应渲染链接：" + JSON.stringify(d.fraudRawOpt));
    assert.strictEqual(d.sysOfficialOpt.text, "群友 加入了群", "系统模板官方档应渲染模板：" + d.sysOfficialOpt.text);
    assert.strictEqual(d.sysOfficialOpt.links, 1, "官方模板中的链接应可点");
    assert.strictEqual(d.sysOfficialOpt.linkText, "查看案例", "官方模板链接文字不对");
    assert(d.sysOfficialOpt.href.indexOf("https://example.com/case") === 0, "官方模板链接地址不对：" + d.sysOfficialOpt.href);
    assert.strictEqual(d.sysEnhOpt.text.indexOf("群友 加入了群") >= 0, true, "系统模板优化档应渲染模板：" + d.sysEnhOpt.text);
    assert.strictEqual(d.fraudEnhOpt.links, 1, "优化档模板链接应可点");
    // 媒体卡片化：原文=纯文本；官方=基础图片；优化=增强图片
    assert.strictEqual(d.mediaRaw.imgs, 0, "媒体原文档不应显示图片");
    assert.strictEqual(d.mediaRaw.rawOnly, true, "媒体原文档应为纯文本节点");
    assert(d.mediaRaw.text.indexOf("分享图片") >= 0, "媒体原文档应显示原始文字：" + d.mediaRaw.text);
    assert.strictEqual(d.mediaOfficial.basic, true, "媒体官方档应是基础图片");
    assert.strictEqual(d.mediaOfficial.imgs, 1, "媒体官方档应显示基础图片");
    assert.strictEqual(d.mediaEnh.basic, false, "媒体优化档不应是基础图片");
    assert.strictEqual(d.mediaEnh.imgs, 1, "媒体优化档应显示图片");
    // 五档呈现（系统/问候/感谢语）
    assert(d.sysRaw.text.indexOf("{{nick.DATA}}") >= 0, "系统原文档应显示原始 content：" + d.sysRaw.text);
    assert.strictEqual(d.sysRaw.pcat, "sys:join");
    assert.strictEqual(d.sysCompact.cover, true, "系统精简档应有精简条");
    assert(d.sysCompact.cls.indexOf("prc-compact") >= 0, "系统精简档 class 不对");
    assert(d.sysCompact.hint.indexOf("群友") >= 0 || d.sysCompact.hint.indexOf("粉丝群") >= 0, "系统精简档应保留发言人：" + d.sysCompact.hint);
    assert(d.sysFold.summaries.some((x) => x.indexOf("已折叠 2 条新成员加群提醒") >= 0), "系统折叠档应合并两条系统消息：" + JSON.stringify(d.sysFold.summaries));
    assert.strictEqual(d.sysFold.hidden, true, "系统折叠档应隐藏单条节点");
    assert.strictEqual(d.sysHide.exists, false, "系统隐藏档应完全不显示");
    assert.strictEqual(d.greetRaw.sum, 0, "早安原文档不应折叠");
    assert.strictEqual(d.greetRaw.exists, true, "早安原文档应显示消息");
    assert.strictEqual(d.greetRaw.text, "早安～");
    assert(d.greetCapsule.cls.indexOf("prc-capsule") >= 0, "早安胶囊档应使用胶囊 class");
    assert(d.greetCapsule.pill.indexOf("早安～") >= 0, "早安胶囊档应显示摘要：" + d.greetCapsule.pill);
    assert(d.greetCompact.cls.indexOf("prc-compact") >= 0, "早安精简档应使用精简 class");
    assert(d.greetCompact.hint.indexOf("早安～") >= 0, "早安精简档应显示压缩文本：" + d.greetCompact.hint);
    assert.strictEqual(d.greetFold.summaries, 1, "早安折叠档应合并成 1 条汇总");
    assert.strictEqual(d.greetHide.exists, false, "早安隐藏档应完全不显示");
    console.log("OK presentation_tiers browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
