// 未读校准竞态回归：本地事件（实时消息 / 已读 / 别的窗口读）不能被迟到的校准响应覆盖。
// 目标时序：未读 2 → 发起校准 → 实时消息把它变成 3 → 旧响应返回 2 ⇒ 角标必须还是 3。
// 不依赖浏览器：从 app.js 抽出真实函数，在 vm 里用桩对象跑。
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const SRC = fs.readFileSync(path.join(__dirname, "..", "frontend", "app.js"), "utf8");

function extract(name) {
  const re = new RegExp("(?:async\\s+)?function\\s+" + name + "\\s*\\(");
  const m = re.exec(SRC);
  assert(m, "app.js 找不到函数 " + name);
  let i = SRC.indexOf("{", SRC.indexOf(")", SRC.indexOf("(", m.index)) + 1);
  let depth = 0;
  for (; i < SRC.length; i++) {
    const ch = SRC[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch; i++;
      while (i < SRC.length && SRC[i] !== q) { if (SRC[i] === "\\") i++; i++; }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return SRC.slice(m.index, i + 1);
  }
  throw new Error("unbalanced " + name);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const tick = () => new Promise((r) => setImmediate(r));

function makeCtx(opts) {
  opts = opts || {};
  const groups = opts.groups || { 111: { gid: 111, unread: 2 }, 222: { gid: 222, unread: 0 } };
  const calls = [], renders = [], syncs = [], bumps = [];
  const base = {
    S: Object.assign({
      mode: "live", current: 111, merge: false, mergeGids: [], read: {},
    }, opts.S || {}),
    unreadRev: new Map(),
    calls, renders, syncs,
    groupById: (gid) => groups[Number(gid)] || null,
    api: (url) => {
      const d = deferred();
      calls.push({ url, d });
      return d.promise;
    },
    renderGroups: () => renders.push(1),
    syncPill: () => {},
    scheduleUnreadSync: (delay) => syncs.push(delay),
    console,
  };
  const ctx = vm.createContext(base);
  ["unreadBump", "unreadRevOf", "syncUnread", "setBadge", "applyUnreadRead"].forEach((n) =>
    vm.runInContext(extract(n), ctx));
  return base;
}

(async () => {
  // 1. 校准在途时来了实时消息：旧响应不能把 3 改回 2，并且要再校准一次
  {
    const c = makeCtx();
    const p = c.syncUnread();
    await tick();
    assert.strictEqual(c.calls.length, 1);
    c.setBadge(111, 3);                       // 实时消息：2 → 3
    c.calls[0].d.resolve({ counts: { "111": 2 }, read: {} });
    await p; await tick();
    assert.strictEqual(c.groupById(111).unread, 3, "迟到的校准不能把实时角标改回 2");
    assert.ok(c.syncs.length >= 1, "被本地事件抢跑后必须安排重新校准");
    assert.ok(c.syncs[c.syncs.length - 1] > 0, "重新校准要延后，避免和实时消息打架");
  }

  // 2. 别的窗口已读（read 事件清零）后，旧校准不能把数字顶回去
  {
    const c = makeCtx({ groups: { 111: { gid: 111, unread: 5 }, 222: { gid: 222, unread: 4 } } });
    c.S.merge = true; c.S.mergeGids = [111, 222];
    const p = c.syncUnread();
    await tick();
    c.setBadge(222, 0);                       // 另一个窗口读到最新 → 推 read 事件清角标
    c.calls[0].d.resolve({ counts: { "111": 5, "222": 4 }, read: { "222": 900 } });
    await p; await tick();
    assert.strictEqual(c.groupById(222).unread, 0, "已读清零后不能被旧校准覆盖");
    assert.strictEqual(c.groupById(111).unread, 5, "没被本地事件动过的群仍按服务端校准");
    assert.strictEqual(c.S.read[222], 900, "别的窗口推进的水位要同步");
  }

  // 3. 合并视图：某个群期间有变化，只丢弃这个群
  {
    const c = makeCtx({ groups: { 111: { gid: 111, unread: 2 }, 222: { gid: 222, unread: 7 } } });
    c.S.merge = true; c.S.mergeGids = [111, 222];
    const p = c.syncUnread();
    await tick();
    c.setBadge(111, 3);                       // A 群来了实时消息
    c.calls[0].d.resolve({ counts: { "111": 2, "222": 1 }, read: {} });
    await p; await tick();
    assert.strictEqual(c.groupById(111).unread, 3, "A 群有本地变更：丢弃旧值");
    assert.strictEqual(c.groupById(222).unread, 1, "B 群没动过：照常校准");
  }

  // 4. 读完一批（applyUnreadRead）后旧校准不能顶回去
  {
    const c = makeCtx({ groups: { 111: { gid: 111, unread: 9 } } });
    const p = c.syncUnread();
    await tick();
    c.applyUnreadRead(111, 4);                // 9 - 4 = 5
    c.calls[0].d.resolve({ counts: { "111": 9 }, read: {} });
    await p; await tick();
    assert.strictEqual(c.groupById(111).unread, 5, "刚读过不能被旧快照改回 9");
  }

  // 5. 两次校准：先发后到的响应整批作废（只认最后一次）
  {
    const c = makeCtx();
    const first = deferred();
    const second = deferred();
    const queue = [first, second];
    c.api = (url) => {
      const d = queue.shift();
      c.calls.push({ url, d });
      return d.promise;
    };
    const p1 = c.syncUnread();
    await tick();
    const p2 = c.syncUnread();
    await tick();
    second.resolve({ counts: { "111": 4 }, read: {} });
    await p2; await tick();
    assert.strictEqual(c.groupById(111).unread, 4);
    first.resolve({ counts: { "111": 99 }, read: {} });
    await p1; await tick();
    assert.strictEqual(c.groupById(111).unread, 4, "先发后到的响应不能覆盖");
  }

  // 6. 切群后迟到的响应：不属于当前 scope 的群不受影响
  {
    const c = makeCtx({ groups: { 111: { gid: 111, unread: 2 }, 333: { gid: 333, unread: 8 } } });
    const p = c.syncUnread();                 // scope=[111]
    await tick();
    c.S.current = 333;                        // 用户切到别的群
    c.setBadge(333, 9);                       // 新群的实时消息
    c.calls[0].d.resolve({ counts: { "111": 2, "333": 0 }, read: {} });
    await p; await tick();
    assert.strictEqual(c.groupById(111).unread, 2, "旧 scope 的群照常校准");
    assert.strictEqual(c.groupById(333).unread, 9, "新群的本地数字不能被旧响应改掉");
  }

  // 7. 历史补录（history_only）不算未读：角标 / 胶囊 / 分隔线 / 首条未读定位同一口径
  {
    const read111 = { 111: 1000 };
    const hctx = vm.createContext({
      S: { send: { own_uid: 7 }, current: 111, read: read111 },
      groupById: (g) => ({ gid: Number(g), unread: 1 }),
    });
    ["isOwnMsg", "unreadSince", "unreadSnapshot", "seenBoundaryMsg"].forEach((n) =>
      vm.runInContext(extract(n), hctx));
    const read = read111;
    const hist = { mid: "h1", gid: 111, ts: 1500, sender_id: 9, history_only: true };
    const real = { mid: "r1", gid: 111, ts: 2000, sender_id: 9 };
    const own = { mid: "o1", gid: 111, ts: 3000, sender_id: 7 };
    assert.strictEqual(hctx.unreadSince(hist, read), false, "补录消息不算未读");
    assert.strictEqual(hctx.unreadSince(real, read), true, "实时消息算未读");
    assert.strictEqual(hctx.unreadSince(own, read), false, "自己发的不算");
    const snap = hctx.unreadSnapshot([hist, real, own], [111]);
    assert.strictEqual(JSON.stringify(snap.items.map((m) => m.mid)), JSON.stringify(["r1"]), "未读快照不含补录行");
    assert.strictEqual(snap.first.mid, "r1", "首条未读是实时消息而不是更早的补录行");
    // 分隔线（seenBoundaryMsg）同样跳过补录行
    const ctxB = vm.createContext({ S: { items: [hist, real] }, seenRead: read });
    ["isOwnMsg", "seenBoundaryMsg"].forEach((n) => vm.runInContext(extract(n), ctxB));
    assert.strictEqual(ctxB.seenBoundaryMsg().mid, "r1", "分隔线落在首条实时未读消息");
  }

  console.log("unread race: 7/7 passed");
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
