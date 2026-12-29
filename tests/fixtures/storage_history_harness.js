/* 存储空间（计划式清理）与「聊天记录 → 获取全部历史消息」浏览器夹具（离线 headless Chromium）
 * 在 frontend/app.js 之前加载，拦截 /api/*；不联网、不碰真实配置。
 * 用例通过 ?s=<scenario> 选择，结果写入 <pre id="sh-result">。
 */
(function () {
  "use strict";
  var SC = new URLSearchParams(location.search).get("s") || "storage";
  var LEGACY = SC === "legacy";
  var calls = [];
  var cleanCalls = [];
  var clearCalls = [];
  var startCalls = [];
  var actionCalls = [];
  var usageCalls = 0;

  function clone(obj) { return obj == null ? obj : JSON.parse(JSON.stringify(obj)); }
  function jsonResp(obj, status) {
    var st = status || 200;
    return { ok: st >= 200 && st < 300, status: st, json: function () { return Promise.resolve(clone(obj)); } };
  }

  var USAGE = {
    program: 3000, database: 500, media: 2000, cache: 1200, other: 100, shared: 0,
    reclaim: 1024, removed: 0, freed: 0, skipped: 0,
    categories: { program: 3000, database: 500, images: 1500, video: 300, voice: 100, files: 100,
                  favorites: 60, other: 40, unknown: 176, cache: 1024 },
    plan_id: "plan-abc123", plan_bytes: 1024, plan_items: 2,
  };
  var TASKS = [{
    id: "t1", gid: 101, name: "群A", mode: "default", state: "running",
    cursor: "900", oldest_ts: 1755944640000, newest_ts: 1798000000000,
    expected_from: 1735286400000, pages: 3, seen: 120, added: 100, existing: 20,
    confirm: 0, attempts: 0, error: "", retry_at: 0,
    media_saved: 5, media_pending: 2, created_at: 1798000000000, updated_at: 1798000000000,
  }];

  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") !== 0) return Promise.resolve(jsonResp({}));
    calls.push(u);
    if (u.indexOf("/api/bootstrap") === 0) {
      return Promise.resolve(jsonResp({
        groups: [
          { gid: 101, name: "群A", preview: "", last_ts: 0, unread: 0, total: 0 },
          { gid: 102, name: "群B", preview: "", last_ts: 0, unread: 0, total: 0 },
        ],
        read: {}, owners: {}, admins: {}, guests: {}, ai: null,
        send: { enabled: true, own_uid: 9, own_name: "测试者", cred: "cred-x", identity_stale: false },
        live: { connected: false, state: "idle" }, version: { version: "0.6.3" }, update: null,
        storage_usage: true, storage_plan: !LEGACY,
        history: LEGACY ? { enabled: false } : { enabled: true, version: 1 },
        file_settings: null, demo: false, server_time: Date.now(),
      }));
    }
    if (u.indexOf("/api/storage/usage") === 0) {
      usageCalls++;
      return Promise.resolve(jsonResp(USAGE));
    }
    if (u.indexOf("/api/storage/clear-cache") === 0) {
      clearCalls.push(JSON.parse((opts && opts.body) || "{}"));
      return Promise.resolve(jsonResp(Object.assign({}, USAGE, { removed: 2, freed: 1024 })));
    }
    if (u.indexOf("/api/storage/clean") === 0) {
      cleanCalls.push(JSON.parse((opts && opts.body) || "{}"));
      return Promise.resolve(jsonResp({ ok: true, removed: 1, freed: 1024, skipped: 0, failed: 0, plan_id: "plan-abc123" }));
    }
    if (u.indexOf("/api/history/estimate") === 0) {
      return Promise.resolve(jsonResp({
        ok: true, now_ms: 1798000000000, timezone: "+08:00",
        items: [
          { gid: 101, name: "群A", expected_from: 1735286400000, basis: "two_years", joined_ms: null,
            local_count: 3, local_earliest: 1767225600000, local_latest: 1798000000000 },
          { gid: 102, name: "群B", expected_from: 1775779200000, basis: "joined", joined_ms: 1775779200000,
            local_count: 0, local_earliest: 0, local_latest: 0 },
        ],
      }));
    }
    if (u.indexOf("/api/history/tasks") === 0) {
      return Promise.resolve(jsonResp({ ok: true, items: clone(TASKS), active: 1 }));
    }
    if (u.indexOf("/api/history/start") === 0) {
      var b = JSON.parse((opts && opts.body) || "{}");
      startCalls.push(b);
      TASKS.push({
        id: "t2", gid: 102, name: "群B", mode: b.mode, state: "queued", cursor: "",
        oldest_ts: 0, newest_ts: 0, expected_from: 1775779200000, pages: 0, seen: 0, added: 0,
        existing: 0, confirm: 0, attempts: 0, error: "", retry_at: 0, media_saved: 0, media_pending: 0,
        created_at: 1798000001000, updated_at: 1798000001000,
        until_ts: b.until_ts || 0, max_msgs: b.max_msgs || 0,
      });
      return Promise.resolve(jsonResp({ ok: true, items: clone(TASKS.slice(-1)) }));
    }
    if (u.indexOf("/api/history/task") === 0) {
      var a = JSON.parse((opts && opts.body) || "{}");
      actionCalls.push(a);
      if (a.action === "media") {
        return Promise.resolve(jsonResp({ ok: true, requeued: 1, task: clone(TASKS.filter(function (x) { return x.id === a.id; })[0] || {}) }));
      }
      var t = TASKS.filter(function (x) { return x.id === a.id; })[0];
      if (t) {
        if (a.action === "pause") t.state = "paused";
        if (a.action === "resume" || a.action === "retry" || a.action === "rescan") t.state = "queued";
        if (a.action === "stop") t.state = "stopped";
      }
      return Promise.resolve(jsonResp({ ok: true, task: clone(t || {}) }));
    }
    if (u.indexOf("/api/messages") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
    if (u.indexOf("/api/profiles") === 0) {
      return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
    }
    if (u.indexOf("/api/status") === 0) {
      return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
    }
    if (u.indexOf("/api/storage") === 0) {
      return Promise.resolve(jsonResp({ ok: true, can_edit: false, demo: true, path: "", active_path: "" }));
    }
    if (u.indexOf("/api/update/check") === 0) {
      return Promise.resolve(jsonResp({ ok: true, demo: true, current: "0.6.3", update_available: false }));
    }
    return Promise.resolve(jsonResp({}));
  };

  function FakeWS() { this.readyState = 1; this.url = ""; }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", "101");
    localStorage.setItem("wcd.compact", "0");
    if (SC === "narrow") localStorage.setItem("wcd.theme", "dark");
  } catch (e) {}

  var wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  function until(fn, ms) {
    var end = Date.now() + (ms || 4000);
    return new Promise(function (resolve, reject) {
      (function tick() {
        var v = null;
        try { v = fn(); } catch (e) { v = null; }
        if (v) return resolve(v);
        if (Date.now() > end) return reject(new Error("等待超时"));
        setTimeout(tick, 40);
      })();
    });
  }
  function txt(n) { return n ? String(n.textContent || "").replace(/\s+/g, " ").trim() : ""; }
  var $ = function (id) { return document.getElementById(id); };

  function spaceSnap() {
    var rows = [];
    var rr = $("space-rows") ? $("space-rows").querySelectorAll(".st-row") : [];
    for (var i = 0; i < rr.length; i++) rows.push(txt(rr[i]));
    return {
      hidden: !$("space-data") || $("space-data").hidden,
      total: txt($("space-total")),
      rows: rows,
      reclaim: txt($("space-reclaim")),
      reclaimDesc: txt($("space-reclaim-desc")),
      clearDisabled: !$("space-clear") || $("space-clear").disabled,
      confirmHidden: !$("space-confirm") || $("space-confirm").hidden,
      confirmText: txt($("space-confirm-text")),
      status: txt($("space-status")),
    };
  }
  function histSnap() {
    var gs = [];
    var gr = $("hist-groups") ? $("hist-groups").querySelectorAll(".hist-group-row") : [];
    for (var i = 0; i < gr.length; i++) {
      var cb = gr[i].querySelector('input[type="checkbox"]');
      gs.push({ name: txt(gr[i].querySelector(".st-row-main")), desc: txt(gr[i].querySelector(".hist-group-desc")),
                checked: !!(cb && cb.checked) });
    }
    var ts = [];
    var tr = $("hist-tasks") ? $("hist-tasks").querySelectorAll(".hist-task") : [];
    for (var j = 0; j < tr.length; j++) {
      var lines = [];
      var ls = tr[j].querySelectorAll(".hist-task-line");
      for (var k = 0; k < ls.length; k++) lines.push(txt(ls[k]));
      var btns = [];
      var bs = tr[j].querySelectorAll(".hist-task-btns button");
      for (var m = 0; m < bs.length; m++) btns.push(txt(bs[m]));
      ts.push({ name: txt(tr[j].querySelector(".hist-task-name")), lines: lines, btns: btns });
    }
    return {
      tabVisible: !!($("st-history-tab") && !$("st-history-tab").hidden),
      btnVisible: !!($("btn-history") && !$("btn-history").hidden),
      groups: gs,
      all: !!($("hist-all") && $("hist-all").checked),
      tasks: ts,
    };
  }
  function dlgSnap() {
    var d = $("hist-dialog");
    return {
      open: !!(d && d.open),
      body: txt($("hist-confirm-body")),
      mode: (document.querySelector('input[name="hist-mode"]:checked') || {}).value || "",
      scope: (document.querySelector('input[name="hist-scope"]:checked') || {}).value || "",
      status: txt($("hist-dialog-status")),
    };
  }

  async function bootReady() {
    await until(function () {
      return document.querySelectorAll("#group-list .group-item").length >= 1 && $("btn-open-settings");
    }, 9000);
    await wait(120);
  }
  async function openTab(name) {
    $("btn-open-settings").click();
    await until(function () { var d = $("settings-dialog"); return d && d.open; }, 3000);
    document.querySelector('#st-nav [data-st-tab="' + name + '"]').click();
    await wait(80);
  }

  var SCEN = {};
  SCEN.storage = async function () {
    await bootReady();
    var capsBefore = { historyTab: !!($("st-history-tab") && !$("st-history-tab").hidden),
                       historyBtn: !!($("btn-history") && !$("btn-history").hidden) };
    await openTab("space");
    await until(function () { return !spaceSnap().hidden; }, 4000);
    var loaded = spaceSnap();
    $("space-clear").click();
    await wait(60);
    var confirming = spaceSnap();
    $("space-yes").click();
    await until(function () { return cleanCalls.length === 1 && /已清理/.test(spaceSnap().status); }, 4000);
    await wait(100);
    var after = spaceSnap();
    return { capsBefore: capsBefore, loaded: loaded, confirming: confirming, after: after,
             cleanCalls: cleanCalls, usageCalls: usageCalls };
  };
  SCEN.history = async function () {
    await bootReady();
    window.__shStage = "openTab";
    await openTab("history");
    window.__shStage = "waitGroups:" + JSON.stringify(histSnap().groups.length) + ":" + JSON.stringify(histSnap().tasks.length);
    await until(function () { return histSnap().groups.length === 2 && histSnap().tasks.length === 1; }, 4000);
    var pane = histSnap();
    window.__shStage = "allCheck";
    $("hist-all").click();
    await wait(60);
    var allChecked = histSnap();
    window.__shStage = "start";
    $("hist-start").click();
    await until(function () { return dlgSnap().open && /账号/.test(dlgSnap().body); }, 4000);
    await wait(80);
    var dlg = dlgSnap();
    window.__shStage = "go";
    var defaultScope = dlgSnap().scope;
    document.querySelector('input[name="hist-mode"][value="messages"]').checked = true;
    // 范围：只取到 2026-12-20（含当天）
    document.querySelector('input[name="hist-scope"][value="until"]').checked = true;
    $("hist-until").value = "2026-12-20";
    $("hist-go").click();
    await until(function () { return startCalls.length === 1; }, 4000);
    var startCountAfterFirst = startCalls.length;
    window.__shStage = "waitTasks2:" + JSON.stringify(histSnap().tasks.length);
    await until(function () { return histSnap().tasks.length === 2; }, 4000);
    await wait(80);
    var afterStart = histSnap();
    window.__shStage = "pauseBtn";
    // 暂停第一个任务
    var pauseBtn = null;
    var btns = $("hist-tasks").querySelectorAll(".hist-task-btns button");
    for (var i = 0; i < btns.length; i++) if (txt(btns[i]) === "暂停") { pauseBtn = btns[i]; break; }
    if (pauseBtn) pauseBtn.click();
    await until(function () { return actionCalls.length === 1; }, 3000);
    await wait(80);
    window.__shStage = "afterPause";
    var afterPause = histSnap();
    // 暂停后的任务有媒体待办 → 出现「补齐媒体」按钮
    var mediaBtn = null;
    var btns2 = $("hist-tasks").querySelectorAll(".hist-task-btns button");
    for (var j = 0; j < btns2.length; j++) if (txt(btns2[j]) === "补齐媒体") { mediaBtn = btns2[j]; break; }
    if (mediaBtn) mediaBtn.click();
    if (mediaBtn) await until(function () { return actionCalls.length === 2; }, 3000);
    await wait(60);
    window.__shStage = "dialogFromBtn";
    // 顶栏按钮：当前群直接打开确认框
    $("btn-history").click();
    await until(function () { return dlgSnap().open && /目标群/.test(dlgSnap().body); }, 3000);
    await wait(60);
    var dlgFromBtn = dlgSnap();
    $("hist-cancel").click();
    await wait(40);
    var closedAfterCancel = !dlgSnap().open;
    // 范围：每群最多 333 条（标题栏按钮 → 当前群），提交后卡片显示范围
    $("btn-history").click();
    await until(function () { return dlgSnap().open; }, 3000);
    await wait(40);
    document.querySelector('input[name="hist-scope"][value="max"]').checked = true;
    $("hist-max").value = "333";
    $("hist-go").click();
    await until(function () { return startCalls.length === 2; }, 3000);
    await wait(150);
    var afterMax = histSnap();
    return { pane: pane, allChecked: allChecked, dlg: dlg, defaultScope: defaultScope,
             afterStart: afterStart, afterPause: afterPause, mediaBtn: !!mediaBtn,
             actionCalls: actionCalls, startCalls: startCalls, dlgFromBtn: dlgFromBtn,
             closedAfterCancel: closedAfterCancel, afterMaxTasks: afterMax.tasks,
             startCountAfterFirst: startCountAfterFirst };
  };

  SCEN.legacy = async function () {
    await bootReady();
    var caps = {
      historyTabVisible: !!($("st-history-tab") && !$("st-history-tab").hidden),
      historyBtnVisible: !!($("btn-history") && !$("btn-history").hidden),
      spaceTabVisible: !!($("st-space-tab") && !$("st-space-tab").hidden),
    };
    await openTab("space");
    await until(function () { return !spaceSnap().hidden; }, 4000);
    var loaded = spaceSnap();
    $("space-clear").click();
    await wait(60);
    $("space-yes").click();
    await until(function () { return clearCalls.length === 1; }, 4000);
    await wait(80);
    return { caps: caps, loaded: loaded, clearCalls: clearCalls, status: spaceSnap().status };
  };

  SCEN.narrow = async function () {
    await bootReady();
    await openTab("space");
    await until(function () { return !spaceSnap().hidden; }, 4000);
    var pane = document.querySelector('#settings-dialog [data-st-pane="space"]');
    var btn = $("space-clear");
    var rb = btn ? btn.getBoundingClientRect() : { width: 0, right: 0 };
    var m1 = {
      theme: localStorage.getItem("wcd.theme") || "",
      vw: window.innerWidth,
      rows: spaceSnap().rows.length,
      paneOverflow: pane ? pane.scrollWidth - pane.clientWidth : -1,
      clearVisible: rb.width > 0 && rb.right <= window.innerWidth + 1,
    };
    document.querySelector('#st-nav [data-st-tab="history"]').click();
    await until(function () { return histSnap().groups.length === 2; }, 4000);
    var pane2 = document.querySelector('#settings-dialog [data-st-pane="history"]');
    $("hist-all").click();
    await wait(60);
    $("hist-start").click();
    await until(function () { return dlgSnap().open; }, 3000);
    await wait(80);
    var dlgEl = $("hist-dialog");
    var box = dlgEl.querySelector(".gs-box") || dlgEl;
    var r2 = box.getBoundingClientRect();
    var go = $("hist-go").getBoundingClientRect();
    var m2 = {
      histPaneOverflow: pane2 ? pane2.scrollWidth - pane2.clientWidth : -1,
      dialogFits: r2.left >= -1 && r2.right <= window.innerWidth + 1,
      dialogHOverflow: dlgEl.scrollWidth - dlgEl.clientWidth,
      goVisible: go.width > 0 && go.right <= window.innerWidth + 2,
      width: Math.round(r2.width),
    };
    $("hist-cancel").click();
    await wait(40);
    return { m1: m1, m2: m2 };
  };

  (async function () {
    var out = { ok: false };
    try {
      var name = SC;
      var fn = SCEN[name] || SCEN.storage;
      out.data = await fn();
      out.ok = true;
    } catch (e) {
      out.error = String((e && e.stack) || e);
      out.stage = window.__shStage;
    }
    var pre = document.createElement("pre");
    pre.id = "sh-result";
    pre.style.display = "none";
    pre.textContent = JSON.stringify(out, null, 1);
    document.body.appendChild(pre);
  })();
})();
