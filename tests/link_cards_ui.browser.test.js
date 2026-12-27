// 链接卡片 / 人物档案悬停开关 的界面回归（离线夹具，不联网）：
//  1) linkBubble        正文 + 链接卡片在同一个气泡里；多条链接 → 多张卡片按正文顺序依次叠放
//  2) wechatDescMention 公众号卡片正文里的 @抖音账号 不做成跳微博主页的链接（微博卡片仍可点）
//  3) bilibiliCard      B 站卡片用结构化数据（UP 主/时间/播放·弹幕·点赞·投币·收藏·转发/封面时长）
//  4) pfHoverToggle     悬停头像人物档案卡默认关闭；设置 → AI 与人物 → 人物档案 里有开关，打开才显示
//  5) linkOrder         多链接：有几个链接就显示几张卡片（不去重），顺序按正文先后；
//                       正文品牌标签各自跳自己的链接（不能交叉跳错）
// 运行：node tests/link_cards_ui.browser.test.js [--dump]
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

// Compare the fixture's fixed timestamp in the actual browser timezone,
// independently of app.js. Preserve the year prefix when the calendar rolls over.
function expectedPubTime(epochSeconds, browserYear, timeZone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(epochSeconds * 1000);
  const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  const prefix = Number(p.year) === browserYear ? "" : p.year + "年";
  return `${prefix}${Number(p.month)}月${Number(p.day)}日 ${p.hour}:${p.minute}`;
}
assert.strictEqual(expectedPubTime(1797840323, 2026, "UTC"), "12月21日 08:05");
assert.strictEqual(expectedPubTime(1797840323, 2026, "Asia/Shanghai"), "12月21日 16:05");
assert.strictEqual(expectedPubTime(1797840323, 2027, "Asia/Shanghai"), "2026年12月21日 16:05");

async function runScenario(serverPort, sc, profileRoot) {
  const dom = await runChrome(`http://127.0.0.1:${serverPort}/?s=${sc}`, path.join(profileRoot, sc));
  if (DUMP) console.log(dom.slice(0, 12000));
  const r = parseResult(dom);
  assert(r, sc + ": 页面没写回结果");
  assert(!r.error, sc + ": 页面内异常：" + r.error);
  assert(!(r.errors && r.errors.length), sc + ": 页面内 JS 错误：" + (r.errors || []).join(" | "));
  return r.data;
}

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-linkui-"));
  try {
    {
      const d = await runScenario(port, "attachmentSettings", profileRoot);
      assert.deepStrictEqual(d,{visible:true,disabled:true,settings:{auto:false,limit:8,click:"open"},opens:["51","52"],saves:1});
    }
    // ── 1) 正文 + 卡片同一个气泡；多条链接多张卡片 ──────────────
    {
      const d = await runScenario(port, "linkBubble", profileRoot);
      const one = d.one, two = d.two, pure = d.pure;
      assert(one.hasBubble && one.bubbleHasCardCls, "单链接消息应有 has-card 气泡：" + JSON.stringify(one));
      assert(one.textInBubble, "正文应在气泡里");
      assert.strictEqual(one.cardsInBubble, 1, "单链接消息：卡片应在同一气泡里：" + JSON.stringify(one));
      assert.strictEqual(one.cardsTotal, 1, "单链接消息只有一张卡片：" + one.cardsTotal);
      assert(one.cardTop > one.textTop && one.cardBottom <= one.bubbleBottom,
        "卡片应位于正文下方且在气泡范围内：" + JSON.stringify(one));
      assert(one.cardBg === "rgba(0, 0, 0, 0)", "气泡里的卡片不应再套白色实底：" + one.cardBg);
      assert.notStrictEqual(one.cardBorderTop, "0px", "正文与卡片之间应有分隔线：" + one.cardBorderTop);
      assert(one.bubbleBg !== "rgba(0, 0, 0, 0)", "气泡应有底色：" + one.bubbleBg);
      assert.strictEqual(one.titles[0], "视频标题", "链接解析标题应写入卡片：" + JSON.stringify(one.titles));
      // 多链接：两张卡片都在同一气泡，顺序按正文里先出现的短链（AXQt1 → /bbb，AXQt2 → /aaa）
      assert(two.hasBubble && two.bubbleHasCardCls, "多链接消息应有 has-card 气泡：" + JSON.stringify(two));
      assert.strictEqual(two.cardsInBubble, 2, "两条链接应渲染两张卡片且都在气泡里：" + JSON.stringify(two));
      assert.deepStrictEqual(two.descs, ["第二条链接的博文", "第一条链接的博文"],
        "卡片顺序应按正文里链接出现的先后：" + JSON.stringify(two.descs));
      assert(two.card2Top > two.cardTop, "第二张卡片应排在第一张下方：" + JSON.stringify(two));
      assert(two.cardTop > two.textTop, "卡片应在正文下方：" + JSON.stringify(two));
      assert(two.cardBottom <= two.bubbleBottom, "所有卡片都应在同一个气泡内：" + JSON.stringify(two));
      assert.notStrictEqual(two.cardBorderTop, "0px", "正文与第一张卡片之间应有分隔线：" + two.cardBorderTop);
      assert.notStrictEqual(two.card2BorderTop, "0px", "第二张卡片上方应有分隔线：" + two.card2BorderTop);
      // 纯链接消息：正文（裸链接）被省略，没有独立正文块 → 维持单张卡片（不再多包一层气泡）
      assert.strictEqual(pure.textInBubble, false, "纯链接消息不应再显示裸 URL 文本：" + JSON.stringify(pure));
      assert.strictEqual(pure.cardsTotal, 1, "纯链接消息应有一张卡片：" + JSON.stringify(pure));
      assert.strictEqual(pure.titles[0], "纯链接标题", "纯链接卡片标题应来自解析：" + JSON.stringify(pure.titles));
      assert.strictEqual(pure.msgText, "", "纯链接消息不应有裸 URL 文本：" + pure.msgText);
      assert.strictEqual(pure.hasBubble, false, "纯链接消息没有正文，不需要额外气泡：" + JSON.stringify(pure));
    }
    // ── 2) 公众号卡片正文里的 @抖音账号不可点；微博卡片里的 @ 仍可点 ──
    {
      const d = await runScenario(port, "wechatDescMention", profileRoot);
      assert(d.wechat.card, "公众号卡片应渲染出来");
      assert(d.wechat.descText.indexOf("@脆皮阿秀") >= 0, "公众号正文应保留原文：" + d.wechat.descText);
      assert.strictEqual(d.wechat.mentionCount, 0, "公众号卡片正文里的 @账号不应是链接：" + JSON.stringify(d.wechat));
      assert.strictEqual(d.wechat.userAttrCount, 0, "公众号卡片里不应有跳主页的 data-user/profile-url：" + JSON.stringify(d.wechat));
      assert.strictEqual(d.wechat.byline, "深圳卫健委", "公众号名应显示在署名行：" + d.wechat.byline);
      assert.strictEqual(d.wechat.bylineIsLink, false, "公众号名不应是微博主页链接");
      assert.strictEqual(d.weibo.mentionCount, 1, "微博卡片里的 @用户名 仍应是可点 mention：" + JSON.stringify(d.weibo));
      assert.strictEqual(d.weibo.bylineIsLink, true, "微博卡片作者应可点主页：" + JSON.stringify(d.weibo));
    }
    // ── 3) B 站卡片结构化展示 ─────────────────────────────────
    {
      const d = await runScenario(port, "bilibiliCard", profileRoot);
      assert(d.card && d.bilicard, "B 站卡片应带上 bilicard 样式类：" + JSON.stringify(d));
      assert.strictEqual(d.badge, "哔哩哔哩", "徽标不对：" + d.badge);
      assert(d.badgeCls.indexOf("bili") >= 0, "徽标应有 bili 品牌色：" + d.badgeCls);
      assert.strictEqual(d.byline, "小鹤的播客仓库", "应显示 UP 主：" + d.byline);
      assert.strictEqual(d.bylineLink, false, "UP 主不应是微博主页链接");
      assert(Number.isInteger(d.browserYear) && d.timeZone, "缺少浏览器时区或年份");
      assert.strictEqual(d.time, expectedPubTime(1797840323, d.browserYear, d.timeZone), "应显示发布时间（" + d.timeZone + "）");
      assert.strictEqual(d.title, "接入Skydive后，真正的豆包手机出现了", "标题不对：" + d.title);
      assert.strictEqual(d.desc, "", "desc 为空（'-'）时不应显示摘要：" + d.desc);
      assert.deepStrictEqual(d.stats, ["6.6万", "33", "2633", "205", "1903", "1986"],
        "统计行应依次为 播放/弹幕/点赞/投币/收藏/转发：" + JSON.stringify(d.stats));
      assert.deepStrictEqual(d.statsTitles, ["播放", "弹幕", "点赞", "投币", "收藏", "转发"],
        "统计项 title 应是中文含义：" + JSON.stringify(d.statsTitles));
      assert.strictEqual(d.statsIcons, 6, "每个统计项应有图标：" + d.statsIcons);
      assert(d.cover, "应显示 16:9 封面");
      assert.strictEqual(d.dur, "0:59", "封面右下角应显示时长：" + d.dur);
      assert.strictEqual(d.urlText, "bilibili.com", "来源行应为 bilibili.com：" + d.urlText);
      assert.strictEqual(d.href, "https://www.bilibili.com/video/BV1xfUfzmENR", "卡片链接应为规范地址：" + d.href);
      assert(d.inBubble && d.bubbleText, "B 站卡片应与消息正文在同一个气泡里");
    }
    // ── 4) 悬停头像档案卡开关 ──────────────────────────────────
    {
      const d = await runScenario(port, "pfHoverToggle", profileRoot);
      assert(d.hasAvatar, "应渲染出头像元素");
      assert.strictEqual(d.cardDefaultHidden, true, "默认应隐藏悬停卡");
      assert.strictEqual(d.hoverDefaultShows, false, "默认关闭时悬停头像不应弹出档案卡：" + JSON.stringify(d));
      assert.strictEqual(d.hasSwitch, true, "设置 → AI 与人物 → 人物档案里应有开关");
      assert.strictEqual(d.switchCheckedDefault, false, "开关默认应为关闭：" + JSON.stringify(d));
      assert.strictEqual(d.stored, "1", "打开后应记住 wcd.pfhover=1：" + d.stored);
      assert.strictEqual(d.hoverAfterOn, true, "打开开关后悬停应显示档案卡：" + JSON.stringify(d));
      assert.strictEqual(d.afterOffHidden, true, "关掉开关应立刻收起档案卡：" + JSON.stringify(d));
      assert.strictEqual(d.storedOff, "0", "关闭后应记住 wcd.pfhover=0：" + d.storedOff);
    }
    // ── 5) 多链接：有几个显示几张（不去重）、按正文顺序、标签跳转不乱 ──
    {
      const d = await runScenario(port, "linkOrder", profileRoot);
      assert.strictEqual(d.cardCount, 9, "9 条链接应原样渲染 9 张卡片（不去重）：" + JSON.stringify(d));
      assert.deepStrictEqual(d.titles, ["YT-A", "YT-B", "YT-A", "WX-A", "WX-B", "WX-A", "BILI-A", "BILI-A", "BILI-CASE"],
        "卡片按正文顺序一一对应（重复内容的链接也各占一张）：" + JSON.stringify(d));
      assert.deepStrictEqual(d.hrefs, [
        "https://www.youtube.com/watch?v=AbCdEfGhIjK&feature=share",
        "https://www.youtube.com/watch?v=abcdefghijk",
        "https://www.youtube.com/watch?v=AbCdEfGhIjK&si=SHARE_TOKEN_9",
        "https://mp.weixin.qq.com/s?__biz=MzA1&mid=1001&idx=1&sn=aaa111&chksm=xx1&scene=21#wechat_redirect",
        "https://mp.weixin.qq.com/s?__biz=MzA1&mid=1002&idx=1&sn=bbb222",
        "https://mp.weixin.qq.com/s?mid=1001&__biz=MzA1&sn=aaa111&idx=1&click_id=26&poc_token=TOK",
        "https://www.bilibili.com/video/BV1xfUfzmENR/?share_source=copy_web&vd_source=aaa&mid=123",
        "https://www.bilibili.com/video/BV1xfUfzmENR?spm_id_from=333.337&vd_source=bbb&mid=456",
        "https://www.bilibili.com/video/BV1XFUFZMENR",
      ], "卡片点击地址应保留原链接（含大小写/内容参数/片段）：" + JSON.stringify(d.hrefs));
      assert.strictEqual(d.chipCount, 2, "正文两条 YouTube 长链应都渲染成品牌标签：" + JSON.stringify(d));
      assert.deepStrictEqual(d.chipHrefs, [
        "https://www.youtube.com/watch?v=AbCdEfGhIjK",
        "https://www.youtube.com/watch?v=abcdefghijk",
      ], "正文品牌标签应各自跳自己的视频，不能都跳到后记住的那条：" + JSON.stringify(d.chipHrefs));
      assert.deepStrictEqual(d.chipTexts, ["YouTube", "YouTube"], "品牌标签文字：" + JSON.stringify(d.chipTexts));
    }
    console.log("OK link_cards_ui browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
