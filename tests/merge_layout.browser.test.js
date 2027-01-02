// 双栏消息气泡纵向定位 · 真实 DOM 像素回归（离线 headless Chromium）
// ---------------------------------------------------------------------------
// 用真实 frontend/app.js + frontend/style.css，后端/实时通道全部用假响应
// （tests/fixtures/mg_harness.js），不连微博、不碰真实数据库、不开 8766。
//
// 每个用例单独加载一次页面：--dump-dom + --virtual-time-budget，
// 页面把测量结果写进 <pre id="mg-result">，这里解析后断言。
//
// 运行：node tests/merge_layout.browser.test.js [--dump]
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const assert = require("assert");
const { findChrome, spawnHeadlessChrome } = require("./_chrome");

const ROOT = path.join(__dirname, "..");
// 跨机器定位浏览器：优先 CHROME_BIN，其次自动发现 Playwright / 常见安装 / PATH。
let CHROME = process.env.CHROME_BIN || "";
const DUMP = process.argv.includes("--dump");

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
               ".css": "text/css; charset=utf-8" };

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

async function runScenario(port, name, profileRoot, extra) {
  const prof = path.join(profileRoot, name + (extra ? "-" + extra.replace(/[^a-z0-9]/gi, "") : ""));
  fs.mkdirSync(prof, { recursive: true });
  const q = `?s=${encodeURIComponent(name)}` + (extra ? "&" + extra : "");
  const dom = await runChrome(`http://127.0.0.1:${port}/${q}`, prof);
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
function noOverlap(label, ov) {
  assert.deepStrictEqual(ov || [], [], `${label}：发现纵向重叠 ${JSON.stringify(ov)}`);
}
function yAsc(label, ms, mids) {
  for (let i = 1; i < mids.length; i++) {
    const a = ms[mids[i - 1]], b = ms[mids[i]];
    assert(a && b && !a.missing && !b.missing, `${label}：节点缺失 ${JSON.stringify([a, b])}`);
    assert(b.top >= a.bottom - 1, `${label}：${mids[i]} 没有排在 ${mids[i - 1]} 之后（${JSON.stringify([a, b])}）`);
  }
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
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wcd-mg-"));
  const R = {};
  const names = ["emptyColNew", "emptyColLate", "emptyAll", "asyncHeightTail",
                 "settleBound", "settleScrolling", "anchor", "systemAnchor", "foldAffectsOld",
                 "foldLateSummary", "summaryGluedToFirst", "summarySameTs", "tailAppendPerf", "emptySwitch",
                 "lateBareGreet", "ctxExitToLatest",
                 "resumeMergePos", "resumeMergeSetChanged", "resumeMergeUnread",
                 "resumeMergeBottomDrift", "resumeMergeBottomNear", "resumeGroupBottomDrift",
                 "ctxBottomUnread", "nearBottomReadTail",
                 "seenMark", "seenMarkAllRead",
                 "seenMarkFold", "seenMarkFoldToggle", "seenMarkAnchor", "seenMarkCont",
                 "cardVideo", "cardVideoEnhance", "historyAnchor", "historyWindow", "remotePaging", "remotePagingOff", "remotePagingFail", "mergeSkewedCursor"];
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
    // 首条未读定位的时序压力变体：慢接口 / 定位过程中延迟布局。
    // 断言与基准完全一致，只改变环境，不改期望。
    for (const [key, extra] of [["resumeMergeUnreadSlow", "slow=900"],
                                ["resumeMergeUnreadLate", "late=1"]]) {
      try {
        R[key] = await runScenario(port, "resumeMergeUnread", profileRoot, extra);
        console.log("· " + key + " ok");
      } catch (e) {
        R[key] = null;
        console.log("✗ " + key + "\n  " + String(e.message).split("\n")[0]);
        failed++;
      }
    }

    // ── 断言：单空栏 + 新消息 ──────────────────────────────
    check("单侧加载只提示空栏，空结果或收到消息后结束", () => {
      const d = R.emptyColNew;
      assert.strictEqual(d.rightLoading, true);
      assert.strictEqual(d.leftLoading, false);
      assert.strictEqual(d.emptyLabel, "这一段没有消息");
      assert.strictEqual(d.stillBusy, false);
    });
    check("emptyColNew: 占位在收到首条消息后消失", () => {
      const d = R.emptyColNew; assert(d, "用例未跑");
      assert.strictEqual(d.emptyBefore, true, "右栏本来应当是空栏占位");
      assert.strictEqual(d.emptyAfter, false, "新消息落地后 .mg-empty 占位必须移除");
      assert(d.dsepAfter >= 1, "新消息落地后必须创建日期分隔");
    });
    check("emptyColNew: 立即无重叠、顺序正确、登记完整", () => {
      const d = R.emptyColNew;
      noOverlap("新消息立即", d.overlapNow);
      noOverlap("新消息沉降后", d.overlapSettled);
      yAsc("新消息沉降后", d.settled, d.expectOrder);
      assert.strictEqual(d.seqNow.detached, 0, "定位序列里不能有 detached 节点");
      assert.strictEqual(d.seqNow.missingInSeq, 0, "DOM 里的消息必须都登记进定位序列");
      assert.strictEqual(d.seqSettled.missingInSeq, 0, "沉降后 DOM 与定位序列仍须一致");
    });

    // ── 断言：单空栏 + 迟到消息 ────────────────────────────
    check("emptyColLate: 占位移除 + 日期分隔创建 + 登记", () => {
      const d = R.emptyColLate; assert(d, "用例未跑");
      assert.strictEqual(d.emptyBefore, true, "右栏本来应当是空栏占位");
      assert.strictEqual(d.emptyAfter, false, "迟到首条落地后必须移除 .mg-empty");
      assert(d.dsepAfter >= 1, "迟到首条必须创建日期分隔");
      assert.strictEqual(d.seqNow.detached, 0, "定位序列不能有 detached 节点");
    });
    check("emptyColLate: 迟到首条不与已有消息重叠（现算与沉降后都算）", () => {
      const d = R.emptyColLate;
      noOverlap("迟到立即", d.overlapNow);
      noOverlap("迟到沉降后", d.overlapSettled);
      yAsc("迟到沉降后", d.settled, d.expectOrder);   // A(1s) → B(2s) → C(3s)
      assert.strictEqual(d.seqSettled.missingInSeq, 0, "迟到消息必须登记进定位序列");
      assert(d.seqSettled.seps >= 1, "定位序列里必须有日期分隔记录");
    });

    // ── 断言：空整表 → 第一条消息 ──────────────────────────
    check("emptyAll: 空表早返清账本，再来消息能正常上屏", () => {
      const d = R.emptyAll; assert(d, "用例未跑");
      assert.strictEqual(d.renderedEmpty, true, "空表的空状态没渲染");
      assert.strictEqual(d.msgCount, 1, `空→非空第一条没渲染（msgCount=${d.msgCount}）`);
      assert.strictEqual(d.cols, 2, "空→非空后应重建双栏");
      assert.strictEqual(d.emptyStateLeft, false, "空状态提示要清掉");
      assert.strictEqual(d.seqNow.missingInSeq, 0, "定位序列必须覆盖新消息");
      assert(d.pos && !d.pos.missing, "新消息节点不存在");
      noOverlap("空→首条", d.overlapSettled);
    });

    // ── 断言：异步长高 + 尾追加 ────────────────────────────
    check("asyncHeightTail: 撑高后立刻尾追加不得重叠", () => {
      const d = R.asyncHeightTail; assert(d, "用例未跑");
      assert(d.grownH > 150, "A 没被撑高（夹具问题）: " + d.grownH);
      noOverlap("撑高后立即追加", d.overlapNow);
      noOverlap("撑高后沉降", d.overlapSettled);
      const mids = Object.keys(d.now);
      yAsc("撑高后立即", d.now, mids);
    });

    // ── 断言：沉降有界 ─────────────────────────────────────
    check("settleBound: 持续事件下沉降不能被无限推迟", () => {
      const d = R.settleBound; assert(d, "用例未跑");
      assert(d.settlesDuring > d.settlesBefore,
        `持续 1.5s 重新调度期间一次沉降都没跑（before=${d.settlesBefore}, during=${d.settlesDuring}）`);
      noOverlap("沉降有界", d.overlapSettled);
    });

    // ── 断言：锚点 ─────────────────────────────────────────
    check("anchor: 迟到插入不得抢走视口锚点", () => {
      const d = R.anchor; assert(d, "用例未跑");
      assert(d.anchorMid, "没抓到锚点（夹具问题）");
      assert(Math.abs(d.anchorOffAfter - d.anchorOff) <= 2,
        `锚点漂移 ${d.anchorOff} → ${d.anchorOffAfter}`);
      assert(Math.abs(d.anchorOffSettled - d.anchorOff) <= 2,
        `沉降后锚点漂移 ${d.anchorOff} → ${d.anchorOffSettled}`);
      noOverlap("锚点用例", d.overlapAfter);
    });
    check("systemAnchor: 锚点是系统胶囊时也要还原", () => {
      const d = R.systemAnchor; assert(d, "用例未跑");
      assert(d.found, "没把系统胶囊滚到视口顶部（夹具问题）");
      assert(Math.abs(d.anchorOffAfter - d.anchorOff) <= 2,
        `系统胶囊锚点漂移 ${d.anchorOff} → ${d.anchorOffAfter}`);
    });

    // ── 断言：持续用户 input 下沉降仍须有上限 ──────────────
    check("settleScrolling: 用户持续滚动时沉降到上限也要定位，且不抢 scrollTop", () => {
      const d = R.settleScrolling; assert(d, "用例未跑");
      assert(d.settlesDuring > d.settlesBefore,
        `持续滚动 1.5s 内一次沉降都没跑（before=${d.settlesBefore}, during=${d.settlesDuring}）`);
      assert(Math.abs(d.scrollAfter - d.scrollBefore) <= 2,
        `沉降不应显式改 scrollTop（${d.scrollBefore} → ${d.scrollAfter}）`);
      noOverlap("滚动中沉降", d.overlapSettled);
    });

    // ── 断言：折叠 + 迟到插入不会重复/残留汇总条 ───────────
    check("foldLateSummary: 迟到补入后汇总条只有一条、无重叠、整组不被顶下去", () => {
      const d = R.foldLateSummary; assert(d, "用例未跑");
      assert.strictEqual(d.sumsBefore, 1, `初始应有 1 条汇总条（实际 ${d.sumsBefore}）`);
      assert.strictEqual(d.sumsNow, 1, `迟到插入后汇总量出现 ${d.sumsNow} 条（同一个 key 不能重复）`);
      assert.strictEqual(d.sumsSettled, 1, `沉降后汇总量 ${d.sumsSettled} 条`);
      assert.strictEqual(new Set(d.forSettled).size, d.forSettled.length, "汇总条 key 不能重复");
      assert.strictEqual(d.sumRecs, 1, `定位序列里汇总条记录 ${d.sumRecs} 条（应为 1）`);
      assert.strictEqual(d.msgCount, d.expectCount, `消息数 ${d.msgCount} != ${d.expectCount}`);
      noOverlap("迟到立即", d.overlapNow);
      noOverlap("迟到沉降后", d.overlapSettled);
      yAsc("迟到沉降后", d.pos, d.expectOrder);
      assert.strictEqual(d.hiddenH, 0, "折叠中的招呼消息应当是隐藏的（夹具检查）");
      assert.strictEqual(d.sumsExpanded, 1, `展开后汇总条 ${d.sumsExpanded} 条（应为 1）`);
      yAsc("展开后", d.posExpanded, [d.expectOrder[0], d.expectOrder[1], d.expectOrder[2], d.forSettled[0]]);
      noOverlap("展开后", d.overlapExpanded);
      assert.strictEqual(d.seqExpanded.dup, 0, `展开后定位序列重复登记了 ${d.seqExpanded.dup} 个节点`);
      assert.strictEqual(d.seqExpanded.missingInSeq, 0, "展开后 DOM 与定位序列不一致");
      assert.strictEqual(d.seqNow.detached, 0, "定位序列不能有 detached 记录");
      assert.strictEqual(d.seqNow.dup, 0, `定位序列重复登记了 ${d.seqNow.dup} 个节点`);
      assert.strictEqual(d.seqSettled.dup, 0, `沉降后定位序列重复登记了 ${d.seqSettled.dup} 个节点`);
      assert.strictEqual(d.seqSettled.missingInSeq, 0, "沉降后 DOM 与定位序列不一致");
    });

    // ── 断言：折叠影响已有节点 ─────────────────────────────
    check("foldAffectsOld: 折叠产生/删除都要就地重定位", () => {
      const d = R.foldAffectsOld; assert(d, "用例未跑");
      assert.strictEqual(d.summariesAfter, 1, "打开折叠没有产生汇总条");
      noOverlap("折叠后", d.overlapFolded);
      noOverlap("折叠沉降后", d.overlapFoldedSettled);
      noOverlap("取消折叠后", d.overlapOff);
      assert.strictEqual(d.summariesOff, 0, "关闭折叠后汇总条没删除");
      assert.strictEqual(d.seqFolded.detached, 0, "折叠后定位序列残留 detached 记录");
      assert.strictEqual(d.seqOff.detached, 0, "取消折叠后定位序列残留 detached 记录");
      assert.strictEqual(d.seqOff.missingInSeq, 0, "取消折叠后 DOM 与定位序列不一致");
      assert(d.sumRec && d.sumRec.isSep && d.sumRec.beforeMid === d.sumNextMid,
        `汇总记录的排序锚点 ${d.sumRec && d.sumRec.beforeMid} 与 DOM 下一组首 ${d.sumNextMid} 不一致`);
      assert(d.sumNextTop == null || d.sumPos.bottom <= d.sumNextTop + 1,
        `汇总条没有贴在其下一可见块之上: ${JSON.stringify([d.sumPos, d.sumNextTop])}`);
    });

    // ── 断言：展开态汇总条与第一条消息紧挨着（不被对面群高消息打断）──
    check("summaryGluedToFirst: 展开态汇总条紧贴第一条被折叠消息", () => {
      const d = R.summaryGluedToFirst; assert(d, "用例未跑");
      assert.strictEqual(d.summaries, 1, "没有产生汇总条");
      assert(d.firstPos && d.sumPos, "展开后找不到汇总条或首条消息");
      assert(d.gap != null && d.gap >= -1 && d.gap <= 24,
        `汇总条与第一条消息间距过大：${JSON.stringify({ gap: d.gap, sum: d.sumPos, first: d.firstPos, tall: d.tallPos })}`);
      noOverlap("汇总贴首条", d.overlap);
    });

    // ── 断言：普通尾追加的性能（不做整表重定位） ───────────
    check("tailAppendPerf: 无高度变化的尾追加不走整表重定位且不错位", () => {
      const d = R.tailAppendPerf; assert(d, "用例未跑");
      assert.strictEqual(d.relocates, 0, `普通尾追加触发了 ${d.relocates} 次整表重定位（性能回退）`);
      assert.strictEqual(d.count, d.expect, `消息数不对：${d.count} != ${d.expect}`);
      noOverlap("尾追加", d.overlapNow);
      noOverlap("尾追加沉降后", d.overlapSettled);
      assert(d.last && !d.last.missing, "最后一条没渲染");
      // 纯尾追加只登记一次：定位序列里同一节点不能出现两次
      assert.strictEqual(d.seq.dup, 0, `定位序列重复登记了 ${d.seq.dup} 个节点`);
      assert.strictEqual(d.seq.detached, 0, "定位序列不能有 detached 记录");
      assert.strictEqual(d.seq.missingInSeq, 0, "尾追加后 DOM 与定位序列不一致");
    });

    // ── 断言：切窗口的空状态 ───────────────────────────────
    check("emptySwitch: 空合并视图切窗口回来仍能上屏", () => {
      const d = R.emptySwitch; assert(d, "用例未跑");
      assert.strictEqual(d.emptyRendered, true, "空合并视图没有空状态");
      assert.strictEqual(d.emptyAfterSwitch, true, "切回合并的空视图应当仍是空状态");
      assert.strictEqual(d.colsAfterMessage, 2, `切窗口回来后没有重建双栏（cols=${d.colsAfterMessage}）`);
      assert.strictEqual(d.msgCount, 1, `切窗口回来后第一条消息漏渲（msgCount=${d.msgCount}）`);
      assert.strictEqual(d.seqNow.missingInSeq, 0, "定位序列没有覆盖新消息");
      noOverlap("切窗口空状态", d.overlapSettled);
      // 真的切了群、真的切回合并（只看 DOM 数量会被残留空状态骗过）
      assert.strictEqual(Number(d.currentAfterSelect), 111, `select(G1) 没切过去（current=${d.currentAfterSelect}）`);
      assert.strictEqual(d.mergeAfterSelect, false, "切单群后 merge 仍为真");
      assert.strictEqual(d.mergeAfterMerge, true, "merge() 没有切回合并视图");
      assert.deepStrictEqual(d.mergeGidsAfterMerge, [111, 222], `合并群不对：${JSON.stringify(d.mergeGidsAfterMerge)}`);
    });

    // ── 断言：同秒汇总排序 ────────────────────────────────
    check("summarySameTs: 汇总记录绑定其 DOM 下一组首的完整排序键", () => {
      const d = R.summarySameTs; assert(d, "用例未跑");
      assert.strictEqual(d.hasSum, true, "没有产生汇总条");
      assert(d.sumRec && d.sumRec.isSep, "汇总记录必须按分隔条参与定位");
      assert.strictEqual(d.sumRec.beforeMid, d.nextMid,
        `汇总记录的排序锚点 ${d.sumRec && d.sumRec.beforeMid} 与 DOM 下一组首 ${d.nextMid} 不一致`);
      assert(d.sum && d.next && d.sum.bottom <= d.next.top + 1,
        "汇总条没有排在其锚定消息之前");
      noOverlap("同秒汇总", d.overlap);
    });
    // ── 断言：裸节点续条并回问候所在组 ─────────────────────
    check("lateBareGreet: 正常消息并进问候同组、成可见组首、序列唯一、无重叠", () => {
      const d = R.lateBareGreet; assert(d, "用例未跑");
      assert.strictEqual(d.compact, true, "折叠没打开（夹具问题）");
      assert(d.sumsNow >= 1, `问候没有被折叠（汇总条 ${d.sumsNow} 条）`);
      assert(d.nExists && d.hExists, `节点缺失 ${JSON.stringify({ n: d.nExists, h: d.hExists }, null, 0)}`);
      assert.strictEqual(d.nBare, false, `正常消息仍裸挂在栏里（DOM: ${JSON.stringify(d.dom)}）`);
      assert.strictEqual(d.sameRun, true, `正常消息没有和问候同组（DOM: ${JSON.stringify(d.dom)}）`);
      assert.strictEqual(d.sameRunSettled, true, `沉降后正常消息又脱离问候组（DOM: ${JSON.stringify(d.dom)}）`);
      assert.strictEqual(d.nGfirstSettled, "1", `沉降后正常消息不是可见组首（gfirst=${d.nGfirstSettled}）`);
      for (const [k, s] of [["立即", d.seqNow], ["沉降后", d.seqSettled]]) {
        assert.strictEqual(s.dup, 0, `${k}定位序列重复登记 ${s.dup} 个节点`);
        assert.strictEqual(s.detached, 0, `${k}定位序列有 detached 记录`);
        assert.strictEqual(s.missingInSeq, 0, `${k} DOM 与定位序列不一致`);
      }
      noOverlap("裸节点续条立即", d.overlapNow);
      noOverlap("裸节点续条沉降后", d.overlapSettled);
    });

    // ── 断言：合并上下文「回到最新」 ──────────────────────
    check("ctxExitToLatest: 普通进入合并视图仍停在第一条未读", () => {
      const d = R.ctxExitToLatest; assert(d, "用例未跑");
      assert.strictEqual(d.posMode, "unread", `阅读位置不是第一条未读（${d.posMode}）`);
      assert.strictEqual(d.atBottomAfterBoot, false, `普通进入合并视图贴底了（first=${d.bootFirstMid}）`);
      assert(d.firstUnreadTop != null, "第一条未读不在 DOM 里");
      // 模式 2 = 线居中：第一条未读应当落在视口中段（不是贴顶，也不是贴底）
      assert(d.firstUnreadTop >= d.scH * 0.28 && d.firstUnreadTop <= d.scH * 0.75,
        `第一条未读没有居中（top=${d.firstUnreadTop}，视口高=${d.scH}，首条=${d.bootFirstMid}）`);
    });
    check("ctxExitToLatest: 上下文「回到最新」必须贴底、不能跳回第一条未读", () => {
      const d = R.ctxExitToLatest; assert(d, "用例未跑");
      assert.strictEqual(d.ctxMode, "context", "没有进入上下文视图");
      assert.strictEqual(d.ctxBannerHidden, false, "上下文提示条没出现");
      assert.strictEqual(d.exitMode, "live", `退出上下文后 mode=${d.exitMode}`);
      assert.strictEqual(d.exitAtBottom, true, `回到最新没贴底（gap=${d.exitGap}）`);
      assert.strictEqual(d.exitLastVisible, true, "最后一条消息不在视口内");
      assert.strictEqual(d.exitBannerHidden, true, "退出上下文后提示条还在");
    });

    // ── 断言：合并视图跨重启位置恢复 ──────────────────────
    check("resumeMergePos: 合并视图有本机位置时停回锚点，不落到底部", () => {
      const d = R.resumeMergePos; assert(d, "用例未跑");
      assert.strictEqual(d.atBottom, false, `合并视图启动后贴底了（gap=${d.gap}）`);
      assert.strictEqual(d.firstVisibleMid, d.anchorMid,
        `视口首条不是上次离开的锚点（first=${d.firstVisibleMid}, anchor=${d.anchorMid}）`);
      assert(d.anchorTop != null && d.anchorTop >= -24 && d.anchorTop <= 120,
        `锚点没有停在视口顶部（top=${d.anchorTop}）`);
    });
    check("resumeMergeSetChanged: 合并范围/栏序变过时不套用旧位置", () => {
      const d = R.resumeMergeSetChanged; assert(d, "用例未跑");
      assert.strictEqual(d.atBottom, true, `换过合并范围后没有贴底（gap=${d.gap}）`);
      assert.notStrictEqual(d.firstVisibleMid, d.anchorMid,
        "gids 不一致的旧位置档案被错误套用了");
    });
    check("resumeMergeBottomDrift: 在底部离开、锚点被新消息挤出首屏 → 回到上次那个屏幕", () => {
      const d = R.resumeMergeBottomDrift; assert(d, "用例未跑");
      assert.strictEqual(d.posMode, "last", `阅读位置不是回到上次位置（${d.posMode}）`);
      assert(d.early, "没有早样本");
      assert.strictEqual(d.early.mode, "context", `没有载入历史窗口（mode=${d.early.mode}）`);
      assert(d.early.aroundCalls >= 1, `没走 /api/around 载入锚点附近（calls=${d.early.aroundCalls}）`);
      assert.strictEqual(d.early.atBottom, false, "刚载入历史窗口就贴底了");
      assert.strictEqual(d.early.atBottomBanner, false, "恢复上次位置不该弹顶部上下文条");
      assert.strictEqual(d.atBottom, false,
        `后台续载到最新后又被拽回底部（gap=${d.gap}）`);
      assert.strictEqual(d.settled, true, "取样时页面还没真正稳定（settleStable 超时）");
      assert.strictEqual(d.firstVisibleMid, d.anchorMid,
        `视口首条不是上次离开时的锚点（first=${d.firstVisibleMid}, anchor=${d.anchorMid}）`);
      assert(d.anchorTop != null && Math.abs(d.anchorTop + 20) <= 6,
        `锚点没有停回上次离开时的位置（top=${d.anchorTop}，期望≈-20）`);
      assert(d.msgCount >= 120, `后台没有续载到最新（msgCount=${d.msgCount}）`);
      assert(d.pill && d.pill.pending === 80,
        `新消息没有全部进「N 条新消息」浮标（pill=${JSON.stringify(d.pill)}）`);
      const bad = (d.readCalls || []).filter((c) => c.ts >= d.newFirstTs);
      assert.strictEqual(bad.length, 0,
        `回到上次位置时把新消息自动标已读了（calls=${JSON.stringify(d.readCalls)}）`);
    });
    check("resumeGroupBottomDrift: 单群同样回到上次那个屏幕（不贴底、不标已读）", () => {
      const d = R.resumeGroupBottomDrift; assert(d, "用例未跑");
      assert.strictEqual(d.posMode, "last", `阅读位置不是回到上次位置（${d.posMode}）`);
      assert.strictEqual(d.merge, false, "用例没有跑在单群视图里");
      assert.strictEqual(d.early.mode, "context", `单群没有载入历史窗口（mode=${d.early.mode}）`);
      assert(d.early.aroundCalls >= 1, `单群没走 /api/around（calls=${d.early.aroundCalls}）`);
      assert.strictEqual(d.settled, true, "取样时页面还没真正稳定（settleStable 超时）");
      assert.strictEqual(d.atBottom, false, `单群后台续载到最新后又被拽回底部（gap=${d.gap}）`);
      assert.strictEqual(d.firstVisibleMid, d.anchorMid,
        `单群视口首条不是上次离开时的锚点（first=${d.firstVisibleMid}, anchor=${d.anchorMid}）`);
      assert(d.anchorTop != null && Math.abs(d.anchorTop + 20) <= 6,
        `单群锚点没有停回上次位置（top=${d.anchorTop}，期望≈-20）`);
      assert.strictEqual(d.msgCount, 120, `单群没有续载到最新（msgCount=${d.msgCount}）`);
      assert(d.pill && d.pill.pending === 80,
        `单群新消息没有全部进浮标（pill=${JSON.stringify(d.pill)}）`);
      const bad = (d.readCalls || []).filter((c) => c.ts >= d.newFirstTs);
      assert.strictEqual(bad.length, 0,
        `单群回到上次位置时把新消息自动标已读了（calls=${JSON.stringify(d.readCalls)}）`);
    });
    check("resumeMergeBottomNear: 在底部离开、锚点还在首屏 80 条里 → 照旧贴底最新", () => {
      const d = R.resumeMergeBottomNear; assert(d, "用例未跑");
      assert.strictEqual(d.posMode, "last", `阅读位置不是回到上次位置（${d.posMode}）`);
      assert.strictEqual(d.atBottom, true, `锚点还在首屏时没有贴底（gap=${d.gap}）`);
      assert.strictEqual(d.aroundCalls, 0, `不该绕 /api/around（calls=${d.aroundCalls}）`);
      assert.strictEqual(d.msgCount, 80, `不该多载旧消息（msgCount=${d.msgCount}）`);
    });
    const assertUnreadLanding = (label, d) => {
      assert(d, `${label}：用例未跑`);
      assert.strictEqual(d.posMode, "unread", `${label}：阅读位置不是第一条未读（${d.posMode}）`);
      assert.strictEqual(d.atBottom, false, `${label}：首条未读定位失败，贴底了（gap=${d.gap}）`);
      assert(d.firstUnreadTop != null
        && d.firstUnreadTop >= d.scH * 0.28 && d.firstUnreadTop <= d.scH * 0.75,
        `${label}：首条未读没有居中（top=${d.firstUnreadTop}，视口高=${d.scH}，首条=${d.firstVisibleMid}）`);
      assert(d.msgCount >= 50, `${label}：后台没有续载到最新（msgCount=${d.msgCount}）`);
      assert.strictEqual(d.settled, true, `${label}：取样时页面还没真正稳定（settleStable 超时）`);
    };
    check("resumeMergeUnread: 首条未读在首屏之外时载入真正起点", () => {
      assertUnreadLanding("resumeMergeUnread", R.resumeMergeUnread);
    });
    check("resumeMergeUnreadSlow: 接口慢 900ms 时定位依然正确", () => {
      assertUnreadLanding("resumeMergeUnreadSlow", R.resumeMergeUnreadSlow);
    });
    check("resumeMergeUnreadLate: 定位过程中行高变化（延迟布局）后锚点仍居中", () => {
      assertUnreadLanding("resumeMergeUnreadLate", R.resumeMergeUnreadLate);
    });

    check("ctxBottomUnread: 上下文已到最底时回到实时并提交已读", () => {
      const d = R.ctxBottomUnread; assert(d, "用例未跑");
      assert.strictEqual(d.atBottom, true, "没有真的到最底（用例前提不成立）");
      assert.strictEqual(d.mode, "live", `到最底后仍在 ${d.mode} 模式，markRead 会被挡住`);
      const hit = (d.calls || []).filter((c) => c.gid === 222 && c.ts >= d.lastTs);
      assert(hit.length >= 1,
        `到最底后没有把已读水位推到最新（calls=${JSON.stringify(d.calls)}，lastTs=${d.lastTs}）`);
    });

    check("nearBottomReadTail: 差 120px 到最底时最后一条也要算读过", () => {
      const d = R.nearBottomReadTail; assert(d, "用例未跑");
      assert(d.gap < 140, `用例前提不成立：gap=${d.gap}`);
      const hit = (d.calls || []).filter((c) => c.gid === 222 && c.ts >= d.lastTs);
      assert(hit.length >= 1,
        `在底部附近仍把最后一条算成未读（calls=${JSON.stringify(d.calls)}，lastTs=${d.lastTs}）`);
      assert(d.read222 >= d.lastTs, `本地已读水位没推进到最新（read222=${d.read222}）`);
    });

    // ── 断言：「上次看到这里」临时分割线 ──────────────────
    check("seenMark: 已读水位处出现「上次看到这里」，且不占布局", () => {
      const d = R.seenMark; assert(d, "用例未跑");
      assert.strictEqual(d.exists, true, "没有出现「上次看到这里」分割线");
      assert.strictEqual(d.syncImmediate, true, "重新渲染返回时分割线还没出现（仍在等 rAF/定时器，会先画消息再闪线）");
      assert.strictEqual(d.text, "以下是新消息", `分割线文案不对：${d.text}`);
      assert.strictEqual(d.inList, true, "分割线不在消息列表容器里");
      assert.strictEqual(d.position, "absolute", `分割线参与布局了（position=${d.position}）`);
      assert(d.markTop != null && d.boundaryTop != null,
        `缺少定位数据：mark=${d.markTop}, boundary=${d.boundaryTop}`);
      const refTop = d.groupTop != null ? d.groupTop : d.boundaryTop;
      assert(Math.abs(d.markTop - (refTop - 20)) <= 3,
        `分割线没有贴在第一条未读上方（mark=${d.markTop}, group=${refTop}, boundary=${d.boundaryTop}）`);
      assert.strictEqual(d.overlapsPrev, false,
        `分割线文字压到了上一条消息（labelTop=${d.labelTop}, prevBottom=${d.prevBottom}）`);
      if (d.prevBottom != null && d.labelTop != null) {
        assert(d.labelTop > d.prevBottom, `线标签顶 ${d.labelTop} 没让开上一条消息底 ${d.prevBottom}`);
      }
    });
    // ── 「以下是新消息」留白：必须是真实 .seen-gap 元素（方案 2），线画在它的几何中心 ──
    check("seenMarkFold: 折叠汇总条 + 跨栏锚点决定的边界，线不压消息头", () => {
      const d = R.seenMarkFold; assert(d, "用例未跑");
      assert(d.mark && d.label && d.bn && d.gap, "缺少线/胶囊/边界消息/gap：" + JSON.stringify(d));
      assert.strictEqual(d.gapH, 34, "seen-gap 高度必须是 34：" + d.gapH);
      assert(d.gapNext && d.gapNext.indexOf("msg-run") === 0, "gap 必须紧贴在边界消息的组容器前面：" + d.gapNext);
      assert(d.label.top >= d.gap.top && d.label.bottom <= d.gap.bottom,
        `线胶囊必须完全落在 gap 里（label ${d.label.top}~${d.label.bottom}, gap ${d.gap.top}~${d.gap.bottom}）`);
      assert(d.label.top > d.summary.bottom, `汇总条不能被胶囊压住（summary.bottom=${d.summary.bottom}, label.top=${d.label.top}）`);
      assert(d.label.bottom <= d.bn.top, `胶囊压进了边界消息（label.bottom=${d.label.bottom}, msg.top=${d.bn.top}）`);
      assert(d.label.bottom <= d.head.top && d.label.bottom <= d.ptime.top,
        `线压到了昵称/时间（label.bottom=${d.label.bottom}, head=${d.head.top}, ptime=${d.ptime.top}）`);
      if (d.prevBottom != null) assert(d.label.top > d.prevBottom, `胶囊压到上一条消息（prev.bottom=${d.prevBottom}, label.top=${d.label.top}）`);
      const center = Math.round((d.gap.top + d.gap.bottom) / 2 * 10) / 10;
      assert(Math.abs(parseFloat(d.markTop) - center) <= 1.5, `线不在 gap 中心（markTop=${d.markTop}, center=${center}）`);
      assert(d.bn.top >= d.gap.bottom - 1, `边界消息顶部不能在 gap 上面（bn=${d.bn.top}, gap.bottom=${d.gap.bottom}）`);
    });
    check("seenMarkFoldToggle: 点击展开折叠汇总条重排后，线/空隙仍不压消息", () => {
      const d = R.seenMarkFoldToggle; assert(d, "用例未跑");
      assert(d.mark && d.label && d.bn && d.gap, "缺少线/胶囊/边界消息/gap：" + JSON.stringify(d));
      assert(d.sumText.indexOf("收起") === 0, "汇总条应已展开：" + d.sumText);
      assert.strictEqual(d.gapCount, 1, "仍应只有一个 seen-gap：" + d.gapCount);
      assert(d.label.top >= d.gap.top && d.label.bottom <= d.gap.bottom,
        `线胶囊必须落在 gap 里（label ${d.label.top}~${d.label.bottom}, gap ${d.gap.top}~${d.gap.bottom}）`);
      assert(d.label.bottom <= d.bn.top, `胶囊压进消息（label.bottom=${d.label.bottom}, msg.top=${d.bn.top}）`);
      assert(d.label.bottom <= d.bnHead.top && d.label.bottom <= d.bnPtime.top,
        `线压到昵称/时间（label.bottom=${d.label.bottom}, head=${d.bnHead.top}, ptime=${d.bnPtime.top}）`);
    });
    check("seenMarkAnchor: 边界位置由对面栏锚点决定时，gap 仍在消息正上方", () => {
      const d = R.seenMarkAnchor; assert(d, "用例未跑");
      assert(d.mark && d.label && d.bn && d.gap, "缺少线/胶囊/边界消息/gap：" + JSON.stringify(d));
      assert.strictEqual(d.gapCount, 1, "只应有一个 seen-gap：" + d.gapCount);
      assert(d.gapNext && d.gapNext.indexOf("msg-run") === 0, "gap 必须紧贴在组容器前：" + d.gapNext);
      assert(d.label.top >= d.gap.top && d.label.bottom <= d.gap.bottom,
        `线胶囊必须落在 gap 里（label ${d.label.top}~${d.label.bottom}, gap ${d.gap.top}~${d.gap.bottom}）`);
      assert(d.label.bottom <= d.bn.top, `胶囊压进消息（label.bottom=${d.label.bottom}, msg.top=${d.bn.top}）`);
      assert(Math.abs(d.bn.top - (d.gap.bottom + 8)) <= 1.5, `边界顶应在 gap 底 + 8（bn=${d.bn.top}, gap.bottom=${d.gap.bottom}）`);
      const m = /margin-top:\s*(-?[0-9.]+)px/.exec(d.avStyle || "");
      assert(m && parseFloat(m[1]) >= 3, "组首头像不能再用负 margin 抵扣（avStyle=" + d.avStyle + "）");
      assert(!/margin-top/.test(d.runStyle || ""), "组容器不应再被塞 marginTop（runStyle=" + d.runStyle + "）");
    });
    check("seenMarkCont: 边界是组内续条时，gap 插在组内两条消息之间", () => {
      const d = R.seenMarkCont; assert(d, "用例未跑");
      assert(d.mark && d.label && d.bn && d.gap, "缺少线/胶囊/边界消息/gap：" + JSON.stringify(d));
      assert.strictEqual(d.gapH, 34, "seen-gap 高度必须是 34：" + d.gapH);
      assert(d.gapParent && d.gapParent.indexOf("msg-run") >= 0, "续条边界：gap 应在组容器内：" + d.gapParent);
      assert(d.gapNext === "msg" || (d.gapNext || "").indexOf("msg") === 0, "gap 后面应紧跟边界消息：" + d.gapNext);
      assert(d.gap.top >= d.an.bottom - 0.5, `gap 应在组内上一条消息之后（gap.top=${d.gap.top}, an.bottom=${d.an.bottom}）`);
      assert(d.label.top >= d.gap.top && d.label.bottom <= d.gap.bottom,
        `线胶囊必须落在 gap 里（label ${d.label.top}~${d.label.bottom}, gap ${d.gap.top}~${d.gap.bottom}）`);
      assert(d.label.bottom <= d.bn.top, `胶囊压进消息（label.bottom=${d.label.bottom}, msg.top=${d.bn.top}）`);
      assert(Math.abs(d.bn.top - d.gap.bottom) <= 1.5, `续条边界顶应贴着 gap 底（bn=${d.bn.top}, gap.bottom=${d.gap.bottom}）`);
      assert.strictEqual(d.bnGfirst, "0", "续条不应带头像/名字：" + d.bnGfirst);
    });
    check("seenMarkAllRead: 全部已读时不画「上次看到这里」", () => {
      const d = R.seenMarkAllRead; assert(d, "用例未跑");
      assert.strictEqual(d.exists, false, "全部已读时仍画了「上次看到这里」");
    });

    // ── 断言：微博卡片里的视频 ──────────────────────────────
    check("cardVideo: 离线 status 带视频时卡片内可播放", () => {
      const d = R.cardVideo; assert(d, "用例未跑");
      assert.strictEqual(d.exists, true, "卡片没有渲染视频封面");
      assert.strictEqual(d.video, true, "点播放后卡片内没有出现 <video>");
      assert.strictEqual(d.still, true, "点视频把消息列表弄丢了（<a> 默认跳转没拦住？）");
      assert.strictEqual(d.tag, "DIV", `视频卡片不应是 <a>（tag=${d.tag}）`);
      assert(/^https:\/\/weibo\.com\//.test(d.href || ""), `卡片链接不对：${d.href}`);
    });
    check("cardVideoEnhance: 联网预览补到的视频也要渲染并可播放", () => {
      const d = R.cardVideoEnhance; assert(d, "用例未跑");
      assert.strictEqual(d.exists, true, "联网补到视频后没有渲染视频封面");
      assert.strictEqual(d.video, true, "点播放后卡片内没有出现 <video>");
      assert(d.hint.includes("enhanced"), `卡片没有走增强路径：${d.hint}`);
    });

  } finally {
    srv.close();
    try { fs.rmSync(profileRoot, { recursive: true, force: true }); } catch (e) {}
  }

    check("历史批量插入保持阅读位置，不新增已读请求", () => {
      const d = R.historyAnchor;
      assert(d && d.count === 35 && d.fetched === 35 && d.read === 0 && Math.abs(d.shift) <= 2, JSON.stringify(d));
    });
    check("历史入库后自动补洞、恢复上翻、切群缓存同步且重复事件不重复插入", () => {
      const d = R.historyWindow;
      assert(!d.before && d.more && d.singleMore, JSON.stringify(d));
      assert.deepStrictEqual(d.merge, ["A","B","inserted","C"]);
      assert(!d.fetchedOld && d.calls === 2, JSON.stringify(d));
      assert.deepStrictEqual(d.single, ["old","A","inserted","second","C"]);
      assert.deepStrictEqual(d.cached, ["A","B","inserted","second","C"]);
      assert.deepStrictEqual(d.loaded, ["older","old","A","B","inserted","second","C"]);
    });
    check("remotePaging: 合并首屏请求带 per=1，本地到底后按群向服务器上翻一页", () => {
      const d = R.remotePaging; assert(d, "用例未跑");
      assert(d.s0.onlySecond && d.s0.finished, "慢请求仅标记右栏，完成后清除");
      assert(/per=1/.test(d.s0.url0), "合并首屏要带 per=1：" + d.s0.url0);
      assert.strictEqual(d.s0.n, 160, "两群各 80 条都应上屏");
      assert.strictEqual(d.s0.hasMore, true, "每群都满 80 → 可能还有更早的");
      assert.deepStrictEqual(d.calls, [111, 222], "本地翻到底 → 每群各请求一次 /api/history/page");
      assert.strictEqual(d.n1, 220, "两群各补 30 条更早的消息");
      assert.ok(d.cols["111"].n > 0 && d.cols["222"].n > 0, "补回来的两群消息都在两栏里显示");
    });
    check("remotePagingFail: 上翻请求失败不把它当成「没有更早」，保留按钮且重试成功", () => {
      const d = R.remotePagingFail; assert(d, "用例未跑");
      assert.strictEqual(d.s1.fail, 2, "第一次点击两群都失败");
      assert.strictEqual(d.s1.n, 160, "失败时列表不变");
      assert.strictEqual(d.s1.hasMore, true, "失败不能显示「没有更早的消息了」");
      assert.strictEqual(d.s1.remoteAtEnd, false, "失败不能记住 remoteAtEnd");
      assert.deepStrictEqual(d.s2.calls, [111, 222], "再点一次按群重试");
      assert.strictEqual(d.s2.n, 220, "重试成功补回两群各 30 条");
    });
    check("mergeSkewedCursor: 合并视图活跃度悬殊（A 100 条较新 / B 1 条很旧）按群独立游标上翻，A 的 20 条不丢", () => {
      const d = R.mergeSkewedCursor; assert(d, "用例未跑");
      assert.strictEqual(d.s0.n, 81, "首屏每群各自 80 / 1 条");
      assert.strictEqual(d.s0.hasMore, true, "A 还没翻完");
      assert.strictEqual(d.n, 101, "第二页按 A 自己的游标补回 20 条：合计 101");
      assert.strictEqual(d.uniq, 101, "无重复");
      assert.strictEqual(d.hasA1, true, "A 最早一条 A1 被补回（旧实现按全局游标会跳过）");
      assert.strictEqual(d.hasA20, true);
      assert.strictEqual(d.hasA50, true);
      assert.strictEqual(d.hasB, true, "B 的唯一消息保留、没有丢");
      assert.strictEqual(d.hasMore, false, "两群都翻完 → 显示已到头");
      assert.strictEqual(d.sorted, true, "底层 S.items 本身按 (ts,id) 升序（合并上翻后不能把新页乱序堆在前面）");
      assert.strictEqual(d.first, "B唯一", "最旧的一条仍在列表最前");
    });
    check("remotePagingOff: 后端不支持按需上翻时不发请求、显示已到头", () => {
      const d = R.remotePagingOff; assert(d, "用例未跑");
      assert.deepStrictEqual(d.calls, [], "没有 history_page 能力位 → 不发 /api/history/page");
      assert.strictEqual(d.n1, 160, "不会凭空多出消息");
      assert.strictEqual(d.hasMore1, false, "本地翻完就显示已是最早消息");
    });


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
