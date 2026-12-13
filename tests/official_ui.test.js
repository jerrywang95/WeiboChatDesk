// 官方收藏写操作：会话没配好时不能先传图床；账号切换后旧页面必须被拒（expect_uid）；
// 上传成功但加入收藏失败要分开提示。
// 从 app.js 抽真实函数，在 vm 里用桩对象跑（不联网、不碰真实收藏）。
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

function httpError(message, code, extra) {
  const e = new Error(message);
  if (code) e.code = code;
  Object.assign(e, extra || {});
  return e;
}

function makeCtx(opts) {
  opts = opts || {};
  const calls = [], refreshes = [], confirms = [];
  const els = {
    "cp-official-add": { disabled: opts.disabled === true, title: "" },
    "cp-official-status": { textContent: "", className: "" },
  };
  const CP = {
    officialBusy: false,
    officialConfigured: opts.configured === undefined ? null : opts.configured,
    officialHidden: 0,
    officialLoaded: false,
    officialUid: opts.uid === undefined ? "" : opts.uid,
  };
  const base = {
    CP,
    S: { send: { max_sticker: 10 * 1048576 }, officialStickers: [] },
    els, calls, refreshes, confirms,
    $: (id) => els[id] || null,
    api: async (url, o) => {
      calls.push({ url, opts: o || {} });
      if (opts.respond) return opts.respond(url, o);
      return { ok: true };
    },
    cpOfficialRefresh: async () => { refreshes.push(1); },
    cpOfficialRender: () => {},
    window: { confirm: (msg) => { confirms.push(msg); return opts.confirm !== false; } },
    encodeURIComponent,
    Math,
    console,
  };
  const ctx = vm.createContext(base);
  const fns = ["cpOfficialStatus", "cpOfficialButtons", "cpOfficialUidQS", "cpOfficialStale",
               "cpOfficialUpload", "cpOfficialDelete"];
  // 只有需要验证「刷新后记住账号」的用例才用真实 cpOfficialRefresh；
  // 其它用例依赖上面的桩（避免上传后刷新列表多打一次接口）
  if (opts.realRefresh) fns.push("cpOfficialRefresh");
  fns.forEach((n) => vm.runInContext(extract(n), ctx));
  return base;
}

const file = (name, size) => ({ name, size: size === undefined ? 1000 : size });

(async () => {
  // 1. 没有会话：上传按钮禁用，点了也不发请求
  {
    const c = makeCtx({ configured: false });
    await c.cpOfficialUpload([file("a.gif")]);
    assert.strictEqual(c.calls.length, 0, "未配置会话时不能上传（否则白传图床）");
    assert.ok(/未配置/.test(c.els["cp-official-status"].textContent));
    c.els["cp-official-add"].disabled = false;
    vm.runInContext("cpOfficialButtons()", c);
    assert.strictEqual(c.els["cp-official-add"].disabled, true);
    assert.ok(/官方收藏会话/.test(c.els["cp-official-add"].title));
  }

  // 2. 已配置：正常上传并刷新列表
  {
    const c = makeCtx({ configured: true });
    await c.cpOfficialUpload([file("a.gif")]);
    assert.strictEqual(c.calls.length, 1);
    assert.ok(c.calls[0].url.startsWith("/api/official-stickers/upload"));
    assert.strictEqual(c.refreshes.length, 1, "上传成功后要刷新列表");
    assert.ok(/已加入官方收藏 1 个/.test(c.els["cp-official-status"].textContent));
  }

  // 3. 后端在上传前拦下（official_session_missing）：提示“没有上传”，并禁用按钮
  {
    const c = makeCtx({
      configured: true,
      respond: () => { throw httpError("还没有配置官方收藏会话", "official_session_missing"); },
    });
    await c.cpOfficialUpload([file("a.gif")]);
    const st = c.els["cp-official-status"];
    assert.strictEqual(c.CP.officialConfigured, false);
    assert.ok(/没有上传/.test(st.textContent), st.textContent);
    assert.strictEqual(c.els["cp-official-add"].disabled, true);
  }

  // 4. 图片已传到图床但加入收藏失败：必须分阶段提示
  {
    const c = makeCtx({
      configured: true,
      respond: () => {
        throw httpError("官方收藏接口失败：boom", "official_api_error", { uploaded: true });
      },
    });
    await c.cpOfficialUpload([file("a.gif")]);
    const st = c.els["cp-official-status"].textContent;
    assert.ok(/已上传到微博图床/.test(st), st);
    assert.ok(/加入官方收藏失败/.test(st), st);
    assert.ok(/1 个失败/.test(st), "汇总里要说清楚失败了几个");
  }

  // 5. 空文件/超大文件在上传前就被跳过
  {
    const c = makeCtx({ configured: true });
    await c.cpOfficialUpload([file("empty.gif", 0), file("big.gif", 11 * 1048576)]);
    assert.strictEqual(c.calls.length, 0, "不合格文件不该发请求");
    assert.ok(/2 个失败/.test(c.els["cp-official-status"].textContent));
  }

  // 6. 写操作带上列表所属账号；服务端 409 时重新加载列表
  {
    const c = makeCtx({ configured: true, uid: "10000001" });
    await c.cpOfficialUpload([file("a.gif")]);
    assert.ok(c.calls[0].url.includes("expect_uid=10000001"),
              "上传要带加载列表时的账号：" + c.calls[0].url);
  }
  {
    const c = makeCtx({
      configured: true, uid: "10000001",
      respond: () => { throw httpError("账号已切换", "official_session_changed"); },
    });
    await c.cpOfficialUpload([file("a.gif")]);
    assert.strictEqual(c.refreshes.length, 1, "409 后要重新加载列表");
    assert.ok(/账号已切换/.test(c.els["cp-official-status"].textContent));
  }

  // 7. 删除：带 expect_uid；确认框取消时不发请求；409 重新加载
  {
    const c = makeCtx({ configured: true, uid: "10000001" });
    c.S.officialStickers = [{ pid: "testpic0000000001" }];
    await c.cpOfficialDelete("testpic0000000001");
    assert.strictEqual(c.confirms.length, 1);
    assert.ok(c.calls[0].url.startsWith("/api/official-stickers/testpic0000000001"));
    assert.ok(c.calls[0].url.includes("expect_uid=10000001"));
    assert.strictEqual(c.calls[0].opts.method, "DELETE");
    assert.strictEqual(c.S.officialStickers.length, 0, "删除成功后要从列表移除");
  }
  {
    const c = makeCtx({ configured: true, uid: "10000001", confirm: false });
    await c.cpOfficialDelete("testpic0000000001");
    assert.strictEqual(c.calls.length, 0, "确认框取消不能发请求");
  }
  {
    const c = makeCtx({
      configured: true, uid: "10000001",
      respond: () => { throw httpError("账号已切换", "official_session_changed"); },
    });
    await c.cpOfficialDelete("testpic0000000001");
    assert.strictEqual(c.refreshes.length, 1);
    assert.ok(/账号已切换/.test(c.els["cp-official-status"].textContent));
  }

  // 8. 列表刷新会把「列表所属账号」记下来，后续写操作自动带上
  {
    const c = makeCtx({
      configured: true, realRefresh: true,
      respond: () => ({ configured: true, uid: "10000009",
                        items: [{ pid: "testpic0000000001" }] }),
    });
    await c.cpOfficialRefresh();
    assert.strictEqual(c.CP.officialUid, "10000009", "刷新后要记住列表所属账号");
    assert.ok(c.CP.officialConfigured);
    assert.strictEqual(c.S.officialStickers.length, 1);
    c.calls.length = 0;
    await c.cpOfficialDelete("testpic0000000001");
    assert.ok(c.calls[0].url.includes("expect_uid=10000009"),
              "刷新后的删除要带新账号：" + c.calls[0].url);
  }

  console.log("official ui: 12/12 passed");
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
