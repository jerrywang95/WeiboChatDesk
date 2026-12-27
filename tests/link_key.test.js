// 链接归一化 / 多链接展示（不需要浏览器，直接抽 app.js 里的函数跑 vm）：
//   linkKey()     主机名小写；路径与查询参数保留大小写；只剔明确的追踪参数，其余按名排序（用于正文短链→品牌标签）
//   msgLinkList() 正文里有几个链接就返回几个（不去重），顺序按正文出现先后
//   richText()    正文品牌标签各自跳自己的链接（LINK_PLAT 不能被同路径不同 query 的链接串台）
// 运行：node tests/link_key.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8")
  .replace(/\r\n?/g, "\n");

function extract(name) {
  const re = new RegExp("^  (?:async\\s+)?function\\s+" + name + "\\s*\\(", "m");
  const m = re.exec(SRC);
  assert(m, "app.js 里找不到函数 " + name + "（结构变了？）");
  const tail = /^  \}\r?$/m.exec(SRC.slice(m.index));
  assert(tail, "app.js 里找不到函数结束行 " + name);
  return SRC.slice(m.index, m.index + tail.index + tail[0].length);
}
function constSource(name) {
  const re = new RegExp("const\\s+" + name + "\\s*=\\s*[\\s\\S]*?;\\s*(?://[^\\n]*)?\\n");
  const m = re.exec(SRC);
  assert(m, "app.js 里找不到常量 " + name);
  return m[0];
}

let n = 0;
function ok(cond, label) {
  assert(cond, label);
  n++;
}
function eq(got, want, label) {
  assert.strictEqual(got, want, `${label}：期望 ${JSON.stringify(want)} 实得 ${JSON.stringify(got)}`);
  n++;
}
function ne(a, b, label) {
  assert.notStrictEqual(a, b, `${label}：不应相等（${JSON.stringify(a)}）`);
  n++;
}

const ctx = vm.createContext({});
for (const name of ["LINK_TRACK_PARAM", "LINK_TRACK_HOST"]) vm.runInContext(constSource(name), ctx);
for (const name of ["linkKey", "msgLinkList"]) vm.runInContext(extract(name), ctx);
const key = (u) => vm.runInContext("linkKey(" + JSON.stringify(u) + ")", ctx);
const list = (m) => JSON.parse(vm.runInContext("JSON.stringify(msgLinkList(" + JSON.stringify(m) + "))", ctx));

// ── 1. 路径大小写保留 ────────────────────────────────────────
eq(key("http://t.cn/AXQnvDBC"), "t.cn/AXQnvDBC", "t.cn 短码保留大小写");
ne(key("http://t.cn/AXQnvDBC"), key("http://t.cn/axqnvdbc"), "仅大小写不同的 t.cn 短码是两条链接");
ne(key("https://www.bilibili.com/video/BV1xfUfzmENR"), key("https://www.bilibili.com/video/BV1XFUFZMENR"),
  "B 站 BV 号区分大小写");
ne(key("https://mp.weixin.qq.com/s/AbCdEf"), key("https://mp.weixin.qq.com/s/abcdef"), "公众号短码路径区分大小写");
ne(key("https://example.com/Path"), key("https://example.com/path"), "普通路径区分大小写");
eq(key("https://weibo.com/1401527553/AbC12"), "weibo.com/1401527553/AbC12", "微博 mid 大小写保留");

// ── 2. 主机名小写 / 协议 / 末尾斜杠 / 片段 / &amp; ───────────
eq(key("HTTPS://WWW.YouTube.COM/watch?v=AbCdEfGhIjK"), "www.youtube.com/watch?v=AbCdEfGhIjK", "主机名小写");
eq(key("http://weibo.com/1401527553/AbC12/"), "weibo.com/1401527553/AbC12", "http/https 同键、去末尾斜杠");
eq(key("https://weibo.com/1401527553/AbC12?refer_flag=1001030103_#comment"),
   "weibo.com/1401527553/AbC12", "去掉 fragment 与 refer_flag");
eq(key("https://example.com/x?a=1&amp;b=2"), "example.com/x?a=1&b=2", "&amp; 归一化");
eq(key("https://m.weibo.cn/detail/3483286519338975?&jumpfrom=weibocom"),
   "m.weibo.cn/detail/3483286519338975", "空 query 段 + jumpfrom");
eq(key(""), "", "空串");

// ── 3. 内容识别参数必须保留（不同内容 → 不同 key） ───────────
ne(key("https://www.youtube.com/watch?v=AbCdEfGhIjK"), key("https://www.youtube.com/watch?v=abcdefghijk"),
  "YouTube v= 区分大小写");
ne(key("https://www.youtube.com/watch?v=AbCdEfGhIjK"), key("https://www.youtube.com/watch?v=ZzYyXxWwVvU"),
  "YouTube 不同 v= 是不同视频");
ne(key("https://www.youtube.com/watch?v=AbCdEfGhIjK"), key("https://www.youtube.com/watch"),
  "缺了 v= 不能当成同一个");
ne(key("https://mp.weixin.qq.com/s?__biz=MzA1&mid=1001&idx=1&sn=aaa111"),
   key("https://mp.weixin.qq.com/s?__biz=MzA1&mid=1002&idx=1&sn=bbb222"), "微信旧格式不同 mid/sn 是不同文章");
ne(key("https://mp.weixin.qq.com/s?__biz=MzA1&mid=1001&idx=1&sn=aaa111"),
   key("https://mp.weixin.qq.com/s?__biz=MzA1&mid=1001&idx=2&sn=aaa111"), "微信旧格式不同 idx 是不同文章");
ne(key("https://mp.weixin.qq.com/s?__biz=MQ==&mid=1&idx=1&sn=aaa"), key("https://mp.weixin.qq.com/s?__biz=Mg==&mid=1&idx=1&sn=aaa"),
  "微信 __biz 保留");
ne(key("https://www.bilibili.com/video/BV1xfUfzmENR?p=1"), key("https://www.bilibili.com/video/BV1xfUfzmENR?p=2"),
  "B 站分 P 参数 p 保留");
ne(key("https://pan.baidu.com/s/1PvB2JDgJp06q9G5iIeJbrQ?pwd=zyjj"),
   key("https://pan.baidu.com/s/1PvB2JDgJp06q9G5iIeJbrQ?pwd=aaaa"), "网盘提取码 pwd 保留");
ne(key("https://www.douyin.com/video/7587703060271934757"), key("https://www.douyin.com/video/7587703060271934760"),
  "抖音视频 id 不同");
ne(key("https://m.weibo.cn/c/wbox?id=4265682188&page=pages/groupSignIn/groupSignIn&gid=5152823595766382"),
   key("https://m.weibo.cn/c/wbox?id=4265682189&page=pages/groupSignIn/groupSignIn&gid=5152823595766382"), "id 参数保留");

// ── 4. 只剔明确的追踪参数（相同内容 → 同 key） ───────────────
eq(key("https://www.youtube.com/watch?v=AbCdEfGhIjK&feature=share"),
   key("https://www.youtube.com/watch?v=AbCdEfGhIjK&si=SHARE_TOKEN_9&pp=ygU&ab_channel=Foo"),
   "YouTube 追踪参数剔除");
eq(key("https://www.youtube.com/watch?v=AbCdEfGhIjK&utm_source=x&utm_medium=y"),
   key("https://www.youtube.com/watch?v=AbCdEfGhIjK"), "utm_* 剔除");
eq(key("https://mp.weixin.qq.com/s?sn=aaa111&idx=1&mid=1001&__biz=MzA1&chksm=xx1&scene=21&click_id=26&poc_token=TOK#rd"),
   key("https://mp.weixin.qq.com/s?__biz=MzA1&mid=1001&idx=1&sn=aaa111"),
   "微信：内容参数相同、顺序不同 + 追踪参数 → 同 key");
eq(key("https://mp.weixin.qq.com/s/gpaWOyNPpYLuC9CMkeX_yg?scene=262&from=industrynews#rd"),
   key("https://mp.weixin.qq.com/s/gpaWOyNPpYLuC9CMkeX_yg"), "微信新格式：scene/from 剔除");
eq(key("https://www.bilibili.com/video/BV1xfUfzmENR/?share_source=copy_web&vd_source=aaa&mid=123&spm_id_from=333.337&buvid=XX&is_story_h5=false&timestamp=1"),
   key("https://www.bilibili.com/video/BV1xfUfzmENR?vd_source=bbb&mid=456"),
   "B 站：分享/追踪参数与分享者 mid 剔除");
eq(key("https://www.bilibili.com/video/BV1xfUfzmENR?spm_id_from=333.1387.homepage.video_card.click&vd_source=a"),
   "www.bilibili.com/video/BV1xfUfzmENR", "B 站参数剔除后剩规范路径");
eq(key("https://www.zhihu.com/question/41849757/answer/640054352?share_code=1e6vYeUn74IjE&utm_psn=1967177630513096079"),
   key("https://www.zhihu.com/question/41849757/answer/640054352"), "知乎 share_code/utm_psn 剔除");
eq(key("https://www.xiaohongshu.com/explore/6747AbCd?xsec_token=TOK1&xsec_source=pc_search"),
   key("https://www.xiaohongshu.com/explore/6747AbCd?xsec_token=TOK2"), "小红书 xsec_token 剔除，笔记 id 保留");
ne(key("https://www.xiaohongshu.com/explore/6747AbCd"), key("https://www.xiaohongshu.com/explore/6747abcd"),
   "小红书笔记 id 区分大小写");
eq(key("https://weibo.com/2318910945/QxBTbiZMS?refer_flag=1001030103_&pagetype=homefeed&wm=3333_2001&from=feed"),
   key("https://weibo.com/2318910945/QxBTbiZMS"), "微博 refer_flag/pagetype/wm/from 剔除");
// 参数按名排序（同名保持原序）；不同名参数顺序不同仍是同一个链接
eq(key("https://example.com/x?b=2&a=1&a=0"), key("https://example.com/x?a=1&a=0&b=2"), "参数顺序归一（同名保序）");
eq(key("https://example.com/x?b=2&a=1&a=0"), "example.com/x?a=1&a=0&b=2", "排序结果");

// ── 5. 平台记忆不串台：同路径不同 v= 的两条 YouTube 长链各自跳自己 ──
const richCtx = vm.createContext({ URL, console });
vm.runInContext(constSource("SHARE_HTTPS_HOSTS"), richCtx);
for (const name of ["LINK_PLAT", "LINK_PLAT_MAX", "LINK_BADGE", "LINK_TRACK_PARAM", "LINK_TRACK_HOST"]) {
  vm.runInContext(constSource(name), richCtx);
}
for (const name of ["shareHttpsUrl", "esc", "linkKey", "doubanPlatform", "rememberLinks", "linkBadgeOf", "richText"]) {
  vm.runInContext(extract(name), richCtx);
}
vm.runInContext(`
  var S = { emoji: {} };
  rememberLinks({ links: [
    { u: "https://www.youtube.com/watch?v=AbCdEfGhIjK", l: "https://www.youtube.com/watch?v=AbCdEfGhIjK", p: "youtube" },
    { u: "https://www.youtube.com/watch?v=abcdefghijk", l: "https://www.youtube.com/watch?v=abcdefghijk", p: "youtube" }
  ] });
`, richCtx);
const html = vm.runInContext(
  "richText(" + JSON.stringify("A https://www.youtube.com/watch?v=AbCdEfGhIjK B https://www.youtube.com/watch?v=abcdefghijk") + ")",
  richCtx);
const [beforeB, afterB] = html.split(" B ");
ok(beforeB.includes('href="https://www.youtube.com/watch?v=AbCdEfGhIjK"'), "第一个标签应跳 v=AbCd…：" + html);
ok(afterB.includes('href="https://www.youtube.com/watch?v=abcdefghijk"'), "第二个标签应跳 v=abc…：" + html);
ok(beforeB.includes('class="lnk-chip yt"') && afterB.includes('class="lnk-chip yt"'), "两条都应是 YouTube 品牌标签：" + html);

// ── 6. msgLinkList：正文里有几个链接就返回几个（不去重），顺序按正文里出现的先后 ──
// 6a. url_objects 顺序与正文顺序相反 → 按正文顺序返回
{
  const txt = "看 http://t.cn/A1 然后 http://t.cn/A2 最后 http://t.cn/A3";
  const got = list({ own_text: txt, links: [
    { u: "http://t.cn/A3", l: "https://weibo.com/1/ccc", p: "weibo" },
    { u: "http://t.cn/A1", l: "https://weibo.com/1/aaa", p: "weibo" },
    { u: "http://t.cn/A2", l: "https://weibo.com/1/bbb", p: "weibo" },
  ] });
  assert.deepStrictEqual(got.map((x) => x.u), ["http://t.cn/A1", "http://t.cn/A2", "http://t.cn/A3"], "按正文顺序");
  n++;
}
// 6b. 同一视频不同追踪参数的两条链接也各出一张（不去重）
{
  const txt = "http://t.cn/B1 http://t.cn/B2 http://t.cn/B3";
  const got = list({ own_text: txt, links: [
    { u: "http://t.cn/B1", l: "https://www.youtube.com/watch?v=AbCdEfGhIjK&si=1", p: "youtube" },
    { u: "http://t.cn/B2", l: "https://www.youtube.com/watch?v=AbCdEfGhIjK&feature=share", p: "youtube" },
    { u: "http://t.cn/B3", l: "https://www.youtube.com/watch?v=abcdefghijk", p: "youtube" },
  ] });
  assert.deepStrictEqual(got.map((x) => x.u), ["http://t.cn/B1", "http://t.cn/B2", "http://t.cn/B3"],
    "3 条链接返回 3 条，原样保留");
  n++;
}
// 6c. 微信旧格式：4 条链接（含重复文章）→ 4 条，顺序按正文
{
  const txt = "①http://t.cn/C1 ②http://t.cn/C2 ③http://t.cn/C3 ④http://t.cn/C4";
  const got = list({ own_text: txt, links: [
    { u: "http://t.cn/C4", l: "https://mp.weixin.qq.com/s?mid=2&__biz=MzA1&idx=1&sn=bbb&scene=21", p: "wechat" },
    { u: "http://t.cn/C2", l: "https://mp.weixin.qq.com/s?__biz=MzA1&mid=1&idx=1&sn=aaa&chksm=x", p: "wechat" },
    { u: "http://t.cn/C1", l: "https://mp.weixin.qq.com/s?__biz=MzA1&mid=1&idx=1&sn=aaa", p: "wechat" },
    { u: "http://t.cn/C3", l: "https://mp.weixin.qq.com/s?mid=3&__biz=MzA1&idx=1&sn=ccc", p: "wechat" },
  ] });
  assert.deepStrictEqual(got.map((x) => x.u),
    ["http://t.cn/C1", "http://t.cn/C2", "http://t.cn/C3", "http://t.cn/C4"],
    "4 条链接都保留，顺序按正文");
  n++;
}
// 6d. B 站：同一 BV 不同分享参数 / 大小写不同 → 都各出一张
{
  const txt = "http://t.cn/D1 http://t.cn/D2 http://t.cn/D3";
  const got = list({ own_text: txt, links: [
    { u: "http://t.cn/D1", l: "https://www.bilibili.com/video/BV1xfUfzmENR/?share_source=copy_web&vd_source=aaa&mid=123", p: "bilibili" },
    { u: "http://t.cn/D2", l: "https://www.bilibili.com/video/BV1xfUfzmENR?spm_id_from=333.337&mid=456", p: "bilibili" },
    { u: "http://t.cn/D3", l: "https://www.bilibili.com/video/BV1XFUFZMENR", p: "bilibili" },
  ] });
  assert.deepStrictEqual(got.map((x) => x.u), ["http://t.cn/D1", "http://t.cn/D2", "http://t.cn/D3"],
    "B 站 3 条链接全部保留");
  n++;
}
// 6e. 没有短链 u 只有长链 l 时也能按正文定位；正文里找不到的排最后（保持原序）
{
  const txt = "先 https://weibo.com/1/aBc 再 https://weibo.com/1/AbC";
  const got = list({ own_text: txt, links: [
    { u: "", l: "https://weibo.com/1/AbC", p: "weibo" },
    { u: "http://t.cn/E9", l: "https://weibo.com/1/zzz", p: "weibo" },
    { u: "", l: "https://weibo.com/1/aBc", p: "weibo" },
  ] });
  assert.deepStrictEqual(got.map((x) => x.l), [
    "https://weibo.com/1/aBc", "https://weibo.com/1/AbC", "https://weibo.com/1/zzz",
  ], "长链也参与定位，认不出位置的排最后");
  n++;
}
// 6f. 重复的短链 / 空项：重复也各出一张，空项忽略
{
  const txt = "http://t.cn/F1 http://t.cn/F1 http://t.cn/F2";
  const got = list({ own_text: txt, links: [
    { u: "http://t.cn/F1", l: "https://weibo.com/1/one", p: "weibo" },
    null,
    { u: "http://t.cn/F2", l: "https://weibo.com/1/two", p: "weibo" },
    { u: "http://t.cn/F1", l: "https://weibo.com/1/one", p: "weibo" },
  ] });
  assert.deepStrictEqual(got.map((x) => x.u), ["http://t.cn/F1", "http://t.cn/F1", "http://t.cn/F2"],
    "重复短链不去重（有几个出几张）、忽略空项");
  n++;
}

console.log(`link_key 前端: ${n} 项全部通过`);
