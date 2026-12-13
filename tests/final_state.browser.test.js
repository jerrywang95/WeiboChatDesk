// 两个「只看到请求、没看到结果」的场景：断言最终 DOM（离线 headless Chromium）
//   unread：首屏之外的第一条未读 → 点胶囊后落在真正那条并高亮（可见）
//   merge ：合并时间线恢复历史后 → 后台续载真正加载到最新一条（hasMoreDown=false）
// 运行：node tests/final_state.browser.test.js [--dump]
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
                      '<script src="/fixtures/final_state_harness.js"></script>\n'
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
    const args = ["--dump-dom", "--virtual-time-budget=40000",
      "--user-data-dir=" + profileDir, "--no-first-run", "--no-default-browser-check",
      "--disable-gpu", "--hide-scrollbars", "--window-size=1280,900", "--disable-extensions",
      "--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--metrics-recording-only", "--no-sandbox", "--disable-dev-shm-usage", url];
    const ch = spawn(CHROME, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    ch.stdout.on("data", (d) => { out += d; });
    ch.stderr.on("data", (d) => { err += d; });
    const t = setTimeout(() => { try { ch.kill(); } catch (e) {} reject(new Error("chrome 超时\n" + err.slice(-2000))); }, 120000);
    ch.on("error", (e) => { clearTimeout(t); reject(e); });
    ch.on("close", () => { clearTimeout(t); resolve(out); });
  });
}

function parseResult(dom) {
  const m = /<pre id="fs-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}

async function scenario(port, name, profileRoot) {
  const prof = path.join(profileRoot, name);
  fs.mkdirSync(prof, { recursive: true });
  const dom = await runChrome(`http://127.0.0.1:${port}/?s=${encodeURIComponent(name)}`, prof);
  if (DUMP) console.log(dom.slice(0, 3000));
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果`);
  if (r.error) {
    console.error("[debug] " + JSON.stringify(r.debug || null));
    throw new Error(`[${name}] 页面内异常：\n${r.error}`);
  }
  const jsErrors = (r.errors || []).filter((s) => !/ResizeObserver loop/.test(s));
  if (jsErrors.length) throw new Error(`[${name}] 页面内 JS 错误: ${jsErrors.join(" | ")}`);
  if (DUMP) console.log(JSON.stringify(r.data, null, 1));
  return r.data;
}

(async () => {
  if (!CHROME || !fs.existsSync(CHROME)) {
    try { CHROME = findChrome(); } catch (e) { console.error(e.message); process.exit(2); }
  }
  const srv = await serve();
  const port = srv.address().port;
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-fs-"));
  try {
    // 1) 首屏之外的第一条未读：点胶囊必须落在第 51 条（水位之后的真正第一条）并高亮
    const unread = await scenario(port, "unread", profileRoot);
    assert.ok(unread.flashMid, "跳转后要有高亮节点");
    assert.strictEqual(unread.flashMid, "101",
      `应落在第 101 条（水位之后的第一条未读），实际 ${unread.flashMid}；` +
      `DOM 首条=${unread.first.domTop}`);
    assert.strictEqual(unread.visible, true, "目标消息必须在视口里可见");
    assert.strictEqual(unread.inItems, true, "目标消息必须在当前窗口里");
    assert.ok(unread.around >= 1, "应通过 /api/around 载入目标窗口");

    // 2) 合并时间线恢复历史后：后台续载真正到最新
    const merge = await scenario(port, "merge", profileRoot);
    assert.strictEqual(merge.ctxRestore, false, "续载完成后应退出 ctxRestore 状态");
    assert.strictEqual(merge.hasMoreDown, false, "必须真的没有更晚的消息了");
    assert.strictEqual(merge.newestInDom, true,
      `DOM 里要出现最新一条（200），实际最后一条 ${merge.lastMid}、共 ${merge.count} 条`);
    assert.strictEqual(merge.lastMid, "200", "最后一条就是最新那条");
    assert.strictEqual(merge.mode, "live", "到达最新后应切回实时模式");

    console.log("OK final state browser");
  } finally {
    srv.close();
    fs.rmSync(profileRoot, { recursive: true, force: true });
  }
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
