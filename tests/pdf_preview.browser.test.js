// PDF 预览（应用内 blob）· 真实 DOM 回归（离线 headless Chromium）
// ---------------------------------------------------------------------------
// 用真实 frontend/app.js + frontend/style.css，后端/媒体全部假数据
// （tests/fixtures/pdf_harness.js），不连微博、不碰真实数据库、不开 8766。
//
// 守的是一条链路：PDF 文件卡片左键 → 应用内弹窗（fetch → Blob → iframe blob:），
// 不再把 .pdf 地址交给浏览器导航 —— 装了 IDM 这类下载软件的机器上，导航会被截成
// 下载、标签页留白（实测）。同时守住：修饰键点击不拦、Esc 能关、取不到文件有兜底。
//
// 运行：node tests/pdf_preview.browser.test.js [--dump]
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { spawn } = require("child_process");
const { findChrome } = require("./_chrome");

const ROOT = path.join(__dirname, "..");
let CHROME = process.env.CHROME_BIN || "";
const DUMP = process.argv.includes("--dump");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };

function patchedIndex() {
  let html = fs.readFileSync(path.join(ROOT, "frontend", "index.html"), "utf8");
  html = html.replace('<link rel="stylesheet" href="/assets/style.css">',
                      '<link rel="stylesheet" href="/frontend/style.css">');
  html = html.replace('<script src="/assets/app.js"></script>',
                      '<script src="/fixtures/pdf_harness.js"></script>\n'
                      + '<script src="/frontend/app.js"></script>');
  return html;
}

function serve() {
  const html = patchedIndex();
  const srv = http.createServer((req, res) => {
    const u = decodeURIComponent((req.url || "/").split("?")[0]);
    if (u === "/" || u === "/index.html") {
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      res.end(html);
      return;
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
    const args = [
      "--dump-dom",
      "--virtual-time-budget=25000",
      "--user-data-dir=" + profileDir,
      "--no-first-run", "--no-default-browser-check", "--disable-gpu",
      "--hide-scrollbars", "--window-size=1280,900",
      "--disable-extensions", "--disable-background-networking",
      "--disable-component-update", "--disable-sync", "--metrics-recording-only",
      "--no-sandbox", "--disable-dev-shm-usage",
      url,
    ];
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
  const m = /<pre id="pdf-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}

async function runScenario(port, name, profileRoot) {
  const prof = path.join(profileRoot, name);
  fs.mkdirSync(prof, { recursive: true });
  const dom = await runChrome(`http://127.0.0.1:${port}/?s=${encodeURIComponent(name)}`, prof);
  if (DUMP) console.log("\n───── " + name + " raw ─────\n" + dom.slice(0, 6000));
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果（脚本异常/超时）`);
  if (r.error) throw new Error(`[${name}] 页面内异常:\n${r.error}`);
  if (r.errors && r.errors.length) throw new Error(`[${name}] 页面内 JS 错误: ${r.errors.join(" | ")}`);
  return r.data;
}

const checks = [];
function check(name, fn) { checks.push([name, fn]); }

check("preview: PDF 卡片左键不再导航，改为应用内弹窗", () => {
  const d = R.preview; assert(d, "用例未跑");
  assert.strictEqual(d.prevented, true, "点击没有被 preventDefault —— 说明又把 .pdf 地址交给浏览器导航了");
  assert.strictEqual(d.overlayRightAfterClick, true, "点完没有立刻出现预览弹窗");
  assert.strictEqual(d.isolatedTopLevel, true, "页面被导航到 PDF 地址了");
  assert(/^在线获取 · 点击预览/.test(d.hint || ""), `在线 PDF 提示语不对：${d.hint}`);
  assert(/^\/media\//.test(d.href || ""), `href 应当保留原地址（右键另存/拖拽仍要用）：${d.href}`);
  assert.strictEqual(d.target, "_blank", "target 应当保留 _blank");
  assert.strictEqual(d.hasDownloadAttr, false, "可预览文件不该带 download 属性");
});

check("preview: iframe 拿到 blob 地址，加载态收起，文件名与按钮齐全", () => {
  const d = R.preview;
  assert.strictEqual(d.loadingShown, true, "刚打开时应先显示加载态");
  assert.strictEqual(d.name, "饲养员手记20261211.pdf", `弹窗标题：${d.name}`);
  assert.strictEqual(d.hasActions, true, "缺少 新标签/下载/关闭 按钮");
  assert.strictEqual(d.frameIsBlob, true, `iframe 不是 blob 地址（下载软件会重新接管）：${d.frameSrc}`);
  assert.strictEqual(d.loadingHidden, true, "字节读完以后加载态没收起");
  // 「新标签」必须是真实 <a target=_blank>：window.open 会被弹窗拦截，anchor 不会
  assert.strictEqual(d.tabIsAnchor, true, "「新标签」不是 <a>，window.open 在无手势场景会被拦");
  assert.strictEqual(d.tabHrefBlob, true, "「新标签」的 href 不是 blob 地址");
  assert.strictEqual(d.tabEnabled, true, "blob 就绪后「新标签」仍是禁用态");
});

check("local: 已落盘的 PDF 走本机程序打开，浏览器不参与", () => {
  const d = R.local; assert(d, "用例未跑");
  assert(/^本地文件 · 用本机程序打开/.test(d.hint || ""), `本地 PDF 提示语不对：${d.hint}`);
  assert.strictEqual(d.prevented, true, "点击没有拦下来（会走浏览器导航 → 被下载软件接管）");
  assert.strictEqual(d.overlay, false, "本地 PDF 不该弹应用内预览");
  assert.strictEqual(d.target, null, "本地 PDF 不该 target=_blank 开新标签");
  assert.strictEqual(d.hasDownloadAttr, false, "可预览文件不该带 download 属性");
  assert.strictEqual(d.openCalls.length, 1, `应调用一次 /api/files/open，实际 ${d.openCalls.length}`);
  assert.strictEqual(d.openCalls[0] && d.openCalls[0].url, d.href, `传给后端的地址不对：${JSON.stringify(d.openCalls[0])}`);
});

check("preview: 关闭按钮收掉弹窗", () => {
  const d = R.preview;
  assert.strictEqual(d.closed, true, "关闭后 #pdfview 还在 DOM 里");
});

check("esc: Esc 关闭 PDF 弹窗，且不误伤灯箱/面板状态", () => {
  const d = R.esc; assert(d, "用例未跑");
  assert.strictEqual(d.opened, true, "弹窗没打开");
  assert.strictEqual(d.closed, true, "Esc 没关掉弹窗");
  assert.strictEqual(d.lightboxStillHidden, true, "Esc 顺带把灯箱打开了（不该发生）");
});

check("modifier: Ctrl+点击不拦，保留新标签打开", () => {
  const d = R.modifier; assert(d, "用例未跑");
  assert.strictEqual(d.prevented, false, "Ctrl+点击被拦了，用户没法用原来的新标签打开");
  assert.strictEqual(d.overlay, false, "Ctrl+点击也弹了预览");
  assert.strictEqual(d.target, "_blank", "target 丢了");
});

check("fail: 取不到文件时给错误态和原始地址兜底", () => {
  const d = R.fail; assert(d, "用例未跑");
  assert.strictEqual(d.opened, true, "弹窗没打开");
  assert.strictEqual(d.loadingHidden, true, "失败后加载态没收起");
  assert.strictEqual(d.errShown, true, "没有显示错误态");
  assert(/打不开这个 PDF/.test(d.errText), `错误文案：${d.errText}`);
  assert(/^\/media\//.test(d.fallbackHref || ""), `兜底链接不对：${d.fallbackHref}`);
});

check("icons: 扩展名文字不顶出图标方框（EPUB / XLSX / DOCX…）", () => {
  const d = R.icons; assert(d && d.length >= 6, `用例未跑（拿到 ${d ? d.length : 0} 个卡片）`);
  const bad = d.filter(x => x.sw > x.cw || x.h !== 34 || x.box < 34);
  assert.strictEqual(bad.length, 0,
    "角标尺寸不对：" + JSON.stringify(bad.map(x => ({ ext: x.ext, 文字宽: x.sw, 框内宽: x.cw, 框宽: x.box, 高: x.h }))));
  const epub = d.find(x => x.ext === "EPUB");
  assert(epub, "没渲染出 EPUB 卡片");
  assert(parseFloat(epub.fontSize) <= 12, `EPUB 字号没收窄：${epub.fontSize}`);
  // 4 个字符的块子必须比基础 34px 宽出一点点，否则就是又把字挤在方框里了
  assert(epub.box > 34, `EPUB 角标没有随文字变宽：${epub.box}px`);
  const m4a = d.find(x => x.ext === "M4A");
  assert(m4a && parseFloat(m4a.fontSize) >= 12, `3 字符字号不该跟着缩：${m4a && m4a.fontSize}`);
});

check("others: 非 PDF 的其它可预览类型不受影响", () => {
  const d = R.others; assert(d, "用例未跑");
  assert.strictEqual(d.hint, "本地文件 · 点击在浏览器中打开 · 1 KB", `txt 提示语被改坏了：${d.hint}`);
  assert.strictEqual(d.target, "_blank", "txt 的 target 丢了");
  assert.strictEqual(d.pdfOverlayBefore, false, "txt 也弹了 PDF 预览");
});

const R = {};

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try {
      CHROME = findChrome();
    } catch (e) {
      console.error(e.message);
      process.exit(2);
    }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-pdf-"));
  const names = ["preview", "esc", "modifier", "fail", "local", "icons", "others"];
  let failed = 0;
  try {
    for (const n of names) {
      try {
        R[n] = await runScenario(port, n, profileRoot);
        console.log("· " + n + " ok");
      } catch (e) {
        R[n] = null;
        console.log("✗ " + n + "\n  " + String(e.message).split("\n")[0]);
        failed++;
      }
    }
    let ok = 0;
    for (const [label, fn] of checks) {
      try {
        fn();
        ok++;
        console.log("ok   " + label);
      } catch (e) {
        failed++;
        console.log("FAIL " + label + "\n  " + String(e.message).split("\n")[0]);
      }
    }
    console.log(`\npdf preview: ${ok}/${checks.length} passed`);
  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(failed ? 1 : 0);
})();
