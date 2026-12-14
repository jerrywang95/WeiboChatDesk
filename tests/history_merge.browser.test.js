// 首次回填 / 历史批次归并 · 真实 DOM 回归（离线 headless Chromium）
// ---------------------------------------------------------------------------
// 用户报的两个界面问题：
//   ① 空库启动后，后台分两批推送历史（先较新 50 条、再较早 50 条，批内从旧到新），
//      较旧的 50 条排到了较新的 50 条后面；
//   ② 第一批消息上屏后，空状态「这个群还没有本地消息」仍留在列表里。
// 再从补抓完成（sync 事件）之后复查一遍：两个问题都不能回来。
//
// 走真实入口：frontend/app.js 的 handleEvent（window.__wcd.event），
// 后端/实时通道全部用假响应（tests/fixtures/history_merge_harness.js），
// 不连微博、不碰真实数据库、不开 8766。
//
// 每个用例单独加载一次页面：--dump-dom + --virtual-time-budget，
// 页面把结果写进 <pre id="mg-result">，这里解析后断言。
//
// 运行：node tests/history_merge.browser.test.js [--dump]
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
                      '<script src="/fixtures/history_merge_harness.js"></script>\n'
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
      "--virtual-time-budget=30000",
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
  const m = /<pre id="mg-result">([\s\S]*?)<\/pre>/.exec(dom);
  if (!m) return null;
  const txt = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'");
  return JSON.parse(txt);
}

async function runScenario(port, name, profileRoot) {
  const prof = path.join(profileRoot, name);
  fs.mkdirSync(prof, { recursive: true });
  const dom = await runChrome(`http://127.0.0.1:${port}/?s=${encodeURIComponent(name)}`, prof);
  if (DUMP) {
    console.log("\n───── " + name + " raw ─────\n" + dom.slice(0, 6000));
  }
  const r = parseResult(dom);
  if (!r) throw new Error(`[${name}] 页面没写回结果（脚本异常/超时）`);
  if (r.error) throw new Error(`[${name}] 页面内异常:\n${r.error}`);
  // 页面里的 JS 报错不能当没事：空跑出来的“通过”是假的
  if (r.errors && r.errors.length) throw new Error(`[${name}] 页面内 JS 错误: ${r.errors.join(" | ")}`);
  return r.data;
}

// ── 断言小工具 ─────────────────────────────────────────────
const checks = [];
function check(name, fn) { checks.push([name, fn]); }
function orderAsc(label, got, expect) {
  assert.strictEqual(got.length, expect.length, `${label}：消息数 ${got.length} != ${expect.length}`);
  assert.deepStrictEqual(got, expect, `${label}：顺序不对`);
}
function noDup(label, n) {
  assert.strictEqual(n, 0, `${label}：有 ${n} 条重复消息`);
}
function near(label, got, want, tol) {
  assert(got != null, `${label}：取不到位置`);
  assert(Math.abs(got - want) <= (tol == null ? 2 : tol),
    `${label}：位置 ${got} 与插入前 ${want} 相差 ${Math.round((got - want) * 10) / 10}px`);
}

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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-hm-"));
  const R = {};
  const names = ["firstFill", "liveBetween", "readingHistory", "midGap", "allHidden", "mergeRemind", "seenMarkSingle", "seenMarkDay", "pillMatchesBadge", "readOnScroll", "hiddenTailRead"];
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

    // ── 断言：空群首次回填 ─────────────────────────────────
    check("firstFill: 空群启动时显示「还没有本地消息」", () => {
      const d = R.firstFill; assert(d, "用例未跑");
      assert.strictEqual(d.emptyBefore, true, "空群没有空状态");
      assert(d.emptyTextBefore.includes("这个群还没有本地消息"),
        `空状态文案不对：${d.emptyTextBefore.slice(0, 40)}`);
      assert.strictEqual(d.countBefore, 0, `空群不该有消息（${d.countBefore} 条）`);
      assert.strictEqual(d.itemsBefore, 0, `空群 S.items 不该有消息（${d.itemsBefore} 条）`);
    });
    check("firstFill: 第一批（较新 50 条）上屏后空提示消失、顺序正确", () => {
      const d = R.firstFill; assert(d, "用例未跑");
      assert.strictEqual(d.emptyAfterFirst, false, "第一批消息上屏后空状态还在");
      assert.strictEqual(d.countAfterFirst, 50, `第一批消息数 ${d.countAfterFirst} != 50`);
      orderAsc("第一批", d.orderAfterFirst, d.expectOrder.slice(50));
    });
    check("firstFill: 较旧的一批并入后 100 条按 (ts,id) 从旧到新、无重复", () => {
      const d = R.firstFill; assert(d, "用例未跑");
      assert.strictEqual(d.countAfterSecond, 100, `消息数 ${d.countAfterSecond} != 100`);
      orderAsc("DOM", d.orderAfterSecond, d.expectOrder);
      orderAsc("S.items", d.itemsAfterSecond, d.expectOrder);
      noDup("第二批之后", d.dupAfterSecond);
      assert.strictEqual(d.emptyAfterSecond, false, "两批都到了空状态还在");
    });
    check("firstFill: 补抓完成（sync）之后顺序/去重/空状态都保持正确", () => {
      const d = R.firstFill; assert(d, "用例未跑");
      assert.strictEqual(d.countAfterSync, 100, `sync 后消息数 ${d.countAfterSync} != 100`);
      orderAsc("sync 后 DOM", d.orderAfterSync, d.expectOrder);
      orderAsc("sync 后 S.items", d.itemsAfterSync, d.expectOrder);
      noDup("sync 后", d.dupAfterSync);
      assert.strictEqual(d.emptyAfterSync, false, "sync 后空状态又出现了");
    });

    // ── 断言：两批历史之间夹一条实时消息 ───────────────────
    check("liveBetween: 实时消息先按尾部追加", () => {
      const d = R.liveBetween; assert(d, "用例未跑");
      orderAsc("实时消息到达后", d.orderAfterLive, d.expectAfterLive);
    });
    check("liveBetween: 较早的历史后到，实时消息仍在最后、整体从旧到新", () => {
      const d = R.liveBetween; assert(d, "用例未跑");
      assert.strictEqual(d.count, 101, `消息数 ${d.count} != 101`);
      orderAsc("DOM", d.order, d.expectOrder);
      orderAsc("S.items", d.items, d.expectOrder);
      assert.strictEqual(d.order[d.order.length - 1], d.liveMid, "实时消息不在最后一条");
      noDup("历史插入后", d.dup);
      assert.strictEqual(d.empty, false, "空状态还在");
    });
    check("liveBetween: sync 之后顺序不变", () => {
      const d = R.liveBetween; assert(d, "用例未跑");
      orderAsc("sync 后", d.orderAfterSync, d.expectOrder);
      noDup("sync 后", d.dupAfterSync);
    });

    // ── 断言：停在历史里补进更早的一批 ─────────────────────
    check("readingHistory: 顶部补入更早一批后，正在看的消息位置不动", () => {
      const d = R.readingHistory; assert(d, "用例未跑");
      assert(d.anchorMid, "取不到视口顶部锚点消息");
      assert.strictEqual(d.count, 60, `消息数 ${d.count} != 60`);
      orderAsc("DOM", d.order, d.expectOrder);
      noDup("历史插入后", d.dup);
      near("插入后立即", d.anchorOffAfter, d.anchorOff);
      near("沉降后", d.anchorOffSettled, d.anchorOff);
      assert(d.scAfter > d.scBefore, `scrollTop 没有随插入前移（${d.scBefore} → ${d.scAfter}）`);
      assert.strictEqual(d.empty, false, "空状态还在");
    });

    // ── 断言：中间补洞（补抓补进窗口内部） ─────────────────
    check("midGap: 中间补洞后仍按 (ts,id) 顺序、视口不动、重复推送不重复上屏", () => {
      const d = R.midGap; assert(d, "用例未跑");
      assert.strictEqual(d.countBefore, 40, `初始消息数 ${d.countBefore} != 40`);
      assert(d.anchorMid, "取不到视口顶部锚点消息");
      assert.strictEqual(d.count, 60, `补洞后消息数 ${d.count} != 60`);
      orderAsc("DOM", d.order, d.expectOrder);
      orderAsc("S.items", d.items, d.expectOrder);
      noDup("补洞后", d.dup);
      near("补洞后立即", d.anchorOffAfter, d.anchorOff);
      assert.strictEqual(d.countAgain, 60, `重复推送后消息数变成 ${d.countAgain}`);
      noDup("重复推送后", d.dupAgain);
      assert.strictEqual(d.empty, false, "空状态还在");
    });

    // ── 断言：合并视图里「插在中途」的新消息仍要提醒 ───────
    check("mergeRemind: A 群新消息插在 B 群最新之前，排序正确", () => {
      const d = R.mergeRemind; assert(d, "用例未跑");
      assert.strictEqual(d.merge, true, "没有进入合并视图");
      assert.deepStrictEqual(d.mergeGids, [111, 222], `合并群不对：${JSON.stringify(d.mergeGids)}`);
      assert.strictEqual(d.countBefore, 100, `初始消息数 ${d.countBefore} != 100`);
      assert.strictEqual(d.countAfter, 101, `新消息后条数 ${d.countAfter} != 101`);
      assert(d.freshIndex >= 0 && d.bNewestIndex >= 0, "消息不在 S.items 里");
      assert(d.freshIndex < d.bNewestIndex,
        `新消息 ${d.freshIndex} 没有排在 B 群最新 ${d.bNewestIndex} 之前`);
      assert.strictEqual(d.aCol[d.aCol.length - 1], d.freshMid,
        `A 栏最后一条不是新消息（栏尾 ${d.aColTail.join(",")}）`);
      // 合并视图严格拉链：后一条（B 群最新）必须在新消息下面
      assert(d.freshRect && d.bNewestRect, "取不到像素位置");
      assert(d.bNewestRect.top >= d.freshRect.bottom - 1,
        `B 群最新一条压到了新消息上面：${JSON.stringify([d.freshRect, d.bNewestRect])}`);
      assert.strictEqual(d.empty, false, "空状态还在");
    });
    check("readOnScroll: 停在历史里往下翻也推进已读水位（线才会跟着走）", () => {
    const d = R.readOnScroll; assert(d, "用例未跑");
    assert(d.reads.length >= 1, "往下翻之后没有发出 /api/read（水位不动，重开会回到原处）");
    const top = Math.max(...d.reads.map(r => Number(r.ts) || 0));
    assert(top > d.before, `提交的水位 ${top} 没有超过进视图时的 ${d.before}`);
    assert.strictEqual(d.after, top, `本地水位没跟上：${d.after} != ${top}`);
  });

  check("hiddenTailRead: 尾部是折叠招呼 / 防诈提醒时，已读水位也要推到最后一条", () => {
    const d = R.hiddenTailRead; assert(d, "用例未跑");
    assert.strictEqual(d.hiddenNodes, 4, `隐藏消息数 ${d.hiddenNodes} != 4（3 条招呼 + 1 条防诈）`);
    assert(d.summary && d.summary.includes("隐藏了 3 条打招呼信息"),
      `没有折叠成打招呼汇总条：${d.summary}`);
    assert.strictEqual(d.atBottom, true, "夹具没有落到底部（贴底是前提）");
    assert.strictEqual(d.read, d.lastTs,
      `水位只到 ${d.read}，没跟上最后一条隐藏消息 ${d.lastTs}（角标会一直挂着）`);
    const top = Math.max(...d.reads.map(r => Number(r.ts) || 0));
    assert(top >= d.lastTs, `提交的 /api/read 水位 ${top} 没覆盖最后一条 ${d.lastTs}`);
  });

  check("seenMarkDay: 边界是当天第一条时，线不横穿日期分隔条", () => {
    const d = R.seenMarkDay; assert(d, "用例未跑");
    assert.strictEqual(d.exists, true, "没有画出「上次看到这里」");
    assert(d.seps.length >= 2, `日期分隔条数量不对：${JSON.stringify(d.seps)}`);
    const hit = d.seps.filter(sep => d.markTop > sep.top - 2 && d.markTop < sep.bottom - 1);
    assert.strictEqual(hit.length, 0,
      `线压在日期条上：线 ${d.markTop} / 日期条 ${JSON.stringify(hit)}`);
  });

  check("pillMatchesBadge: 胶囊数字 = 侧栏角标总数（本地未读，与加载窗口无关）", () => {
    const d = R.pillMatchesBadge; assert(d, "用例未跑");
    assert.strictEqual(d.pillHidden, false, "有未读时胶囊不该隐藏");
    assert.strictEqual(d.mergedBadge, "28", `合并角标 ${d.mergedBadge} != 28`);
    assert.strictEqual(d.pill, "28", `胶囊 ${d.pill} 跟角标 ${d.mergedBadge} 不一致`);
  });

  check("mergeRemind: 关跟读 + 不在视口 + 浏览器在后台时，浮标与桌面通知照常触发", () => {
      const d = R.mergeRemind; assert(d, "用例未跑");
      assert.strictEqual(d.follow, false, "自动跟读应当是关的（夹具前提）");
      assert.strictEqual(d.notif, true, "桌面通知应当打开（夹具前提）");
      assert.strictEqual(d.hidden, true, "没有模拟出「浏览器在后台」");
      assert.strictEqual(d.atBottomBefore, false, "滚到顶部后仍被判定在底部（夹具问题）");
      assert.strictEqual(d.pillPending, true, "新消息没有进「N 条新消息」浮标");
      assert.strictEqual(d.pillHidden, false, "浮标被隐藏了（未读数 > 0 时必须可见）");
      assert.strictEqual(d.pillCount, "1", `浮标计数 ${d.pillCount} != 1`);
      assert.strictEqual(d.notes.length, 1, `桌面通知 ${d.notes.length} 条（应为 1）`);
      assert(d.notes[0].title.includes("示例群聊"),
        `通知标题没带群名：${d.notes[0].title}`);
      assert.strictEqual(d.notes[0].tag, "111:" + d.freshMid,
        `通知 tag ${d.notes[0].tag} 不是这条消息`);
    });

    // ── 断言：全被黑名单「完全不显示」 ─────────────────────
    check("allHidden: 消息全被黑名单隐藏时保留对应提示", () => {
      const d = R.allHidden; assert(d, "用例未跑");
      assert.strictEqual(d.emptyBefore, true, "空群没有空状态");
      assert.strictEqual(d.kindBefore, "none", `空群提示类型 ${d.kindBefore} != none`);
      assert.strictEqual(d.msgAfterFirst, 0, "被黑名单隐藏的消息被渲染了");
      assert.strictEqual(d.emptyAfterFirst, true, "消息全被隐藏时空状态不该消失");
      assert.strictEqual(d.kindAfterFirst, "blk", `提示类型 ${d.kindAfterFirst} != blk`);
      assert(d.textAfterFirst.includes("都被黑名单隐藏"),
        `提示文案不对：${d.textAfterFirst.slice(0, 40)}`);
      assert.strictEqual(d.msgAfterSecond, 0, "第二批被隐藏的消息被渲染了");
      assert.strictEqual(d.emptyAfterSecond, true, "两批全被隐藏时空状态不该消失");
      assert.strictEqual(d.kindAfterSecond, "blk", `两批后提示类型 ${d.kindAfterSecond} != blk`);
      assert.strictEqual(d.msgAfterSync, 0, "sync 后被隐藏的消息被渲染了");
      assert.strictEqual(d.emptyAfterSync, true, "sync 后空状态不该消失");
      assert.strictEqual(d.kindAfterSync, "blk", `sync 后提示类型 ${d.kindAfterSync} != blk`);
    });

    // ── 断言：单群「上次看到这里」临时分割线 ───────────────
    check("seenMarkSingle: 单群已读水位处画线，且不占消息流高度", () => {
      const d = R.seenMarkSingle; assert(d, "用例未跑");
      assert.strictEqual(d.exists, true, "单群没有出现「上次看到这里」分割线");
      assert.strictEqual(d.text, "以下是新消息", `分割线文案不对：${d.text}`);
      assert.strictEqual(d.position, "absolute", `分割线参与消息流布局了（position=${d.position}）`);
      assert(d.markTop != null && d.boundaryTop != null,
        `缺少定位数据：mark=${d.markTop}, boundary=${d.boundaryTop}`);
      assert(Math.abs(d.markTop - (d.boundaryTop - 20)) <= 3,
        `分割线没有贴在第一条未读上方（mark=${d.markTop}, boundary=${d.boundaryTop}, mid=${d.boundaryMid}）`);
      assert.strictEqual(d.msgCount, 60, `分割线不该影响消息渲染数量（${d.msgCount} != 60）`);
    });

  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }

  // ── 汇总 ───────────────────────────────────────────────
  let pass = 0, fail = 0;
  for (const [name, fn] of checks) {
    try { fn(); console.log("  PASS  " + name); pass++; }
    catch (e) {
      console.log("  FAIL  " + name + "\n        " + String(e.message).replace(/\n/g, "\n        "));
      fail++;
    }
  }
  console.log(`\n${pass} passed, ${fail} failed, ${failed} 用例执行失败`);
  if (DUMP) {
    console.log("\n=== 原始数据 ===\n" + JSON.stringify(R, null, 1));
  }
  process.exit(fail || failed ? 1 : 0);
})();
