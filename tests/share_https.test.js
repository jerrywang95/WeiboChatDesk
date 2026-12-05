// 分享链接默认 HTTPS：前端最终 href / 正文链接 / 卡片 HTML 回归（不需要浏览器）。
// 运行：node tests/share_https.test.js
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

// app.js 的 IIFE 顶层函数统一缩进两格；按结束行抽取，避免 JS 正则和模板字符串干扰括号计数。
function extract(name) {
  const re = new RegExp("^  (?:async\\s+)?function\\s+" + name + "\\s*\\(", "m");
  const m = re.exec(SRC);
  assert(m, "app.js 里找不到函数 " + name + "（结构变了？）");
  const tail = /^  \}\r?$/m.exec(SRC.slice(m.index));
  assert(tail, "app.js 里找不到函数结束行 " + name);
  return SRC.slice(m.index, m.index + tail.index + tail[0].length);
}
function constSource(name) {
  const re = new RegExp("const\\s+" + name + "\\s*=\\s*[\\s\\S]*?;\\n");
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

const shareCtx = vm.createContext({ URL, console });
vm.runInContext(constSource("SHARE_HTTPS_HOSTS"), shareCtx);
vm.runInContext(extract("shareHttpsUrl"), shareCtx);
const share = (u) => vm.runInContext("shareHttpsUrl(" + JSON.stringify(u) + ")", shareCtx);

// 1. 只升级官方主机，保留 path/query/fragment/编码
eq(share("http://weibo.com/1/Abc?x=1&y=%2F#frag"),
   "https://weibo.com/1/Abc?x=1&y=%2F#frag", "weibo.com 长链");
eq(share("http://WEIBO.COM/Up"), "https://WEIBO.COM/Up", "大小写兼容");
eq(share("HTTP://WEIBO.COM/Up"), "https://WEIBO.COM/Up", "协议大小写兼容");
eq(share("http://t.cn/A6abc?x=1#f"), "https://t.cn/A6abc?x=1#f", "t.cn 短链");
for (const h of ["www.weibo.com", "weibo.cn", "m.weibo.cn", "video.weibo.com", "h5.video.weibo.com"]) {
  eq(share("http://" + h + "/a"), "https://" + h + "/a", h);
}

// 2. 第三方 / 仿冒 / 账号信息 / 显式端口 / 空白反斜杠不动
for (const s of [
  "https://weibo.com/a",
  "http://example.com/a",
  "http://weibo.com.evil.example/a",
  "http://evilweibo.com/a",
  "http://m.weibo.cn.evil.example/a",
  "http://***@weibo.com/a",
  "http://weibo.com@evil.example/a",
  "http://weibo.com:80/a",
  "http://weibo.com:8080/a",
  "http://weibo.com/a b",
  "http://weibo.com/a\\b",
  "http://weibo.com/a\x00b",
  "",
]) eq(share(s), s, "保持原样 " + JSON.stringify(s));

// 3. 正文链接：实际生成的 <a href> 是 HTTPS，显示文本仍是原文
const richCtx = vm.createContext({ URL, console });
vm.runInContext(constSource("SHARE_HTTPS_HOSTS"), richCtx);
vm.runInContext(extract("shareHttpsUrl"), richCtx);
vm.runInContext(extract("esc"), richCtx);
vm.runInContext("var S = { emoji: {} };", richCtx);
vm.runInContext(extract("richText"), richCtx);
const rich = (s) => vm.runInContext("richText(" + JSON.stringify(s) + ")", richCtx);
const html = rich("看 http://weibo.com/1/Abc?x=1#f 和 http://example.com/b 和 http://weibo.com.evil.example/c");
ok(html.includes('<a href="https://weibo.com/1/Abc?x=1#f"'), "正文官方链接 href 未升级：" + html);
ok(html.includes('>http://weibo.com/1/Abc?x=1#f</a>'), "正文显示文本应保持原文");
ok(html.includes('<a href="http://example.com/b"'), "第三方链接被改动：" + html);
ok(html.includes('<a href="http://weibo.com.evil.example/c"'), "仿冒域被改动：" + html);
const upper = rich("HTTP://WEIBO.COM/a?x=1&y=%2F#frag");
ok(upper.includes('<a href="https://WEIBO.COM/a?x=1&amp;y=%2F#frag"'), "实际链接应保留 query/fragment");

// 4. 视频分享的链接卡片 href
const doc = { createElement: (tag) => ({ tagName: tag, className: "", href: "", target: "", rel: "", innerHTML: "" }) };
const linkCtx = vm.createContext({ URL, console, document: doc });
for (const name of ["SHARE_HTTPS_HOSTS", "shareHttpsUrl", "esc", "el", "linkShareCard"]) {
  vm.runInContext(name === "SHARE_HTTPS_HOSTS" ? constSource(name) : extract(name), linkCtx);
}
const card = vm.runInContext('linkShareCard({"href":"http://video.weibo.com/show?fid=1&x=1#f","title":"视频"})', linkCtx);
eq(card.href, "https://video.weibo.com/show?fid=1&x=1#f", "视频分享 href");
ok(card.innerHTML.includes("video.weibo.com"), "视频分享 host 展示");

// 5. 原博回跳 chip 的 data-rt-url
const rtCtx = vm.createContext({
  console, URL,
  picsHTML: () => "", proxyPic: (u) => u, pubTimeText: () => "",
});
for (const name of ["SHARE_HTTPS_HOSTS", "shareHttpsUrl", "esc", "rtHTML"]) {
  vm.runInContext(name === "SHARE_HTTPS_HOSTS" ? constSource(name) : extract(name), rtCtx);
}
const rtHtml = vm.runInContext('rtHTML({"author":"甲","text":"http://t.cn/A6abc","url":"http://weibo.com/1/Abc?x=1#f","pics":[]})', rtCtx);
ok(rtHtml.includes('data-rt-url="https://weibo.com/1/Abc?x=1#f"'), "原博回跳未升级：" + rtHtml);
ok(rtHtml.includes("原博 ↗"), "原博链接缺失");

console.log(`share_https 前端: ${n} 项全部通过`);
