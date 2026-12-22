/* PDF 预览（应用内 blob）回归夹具（离线、假数据、无真实文件）
 * ------------------------------------------------------------------
 * 只在 headless Chromium 里跑：真实 frontend/app.js + frontend/style.css，
 * 后端全部假响应（不连微博、不碰真实数据库、不开 8766）。
 * PDF 字节是手写的占位串 —— 用例只验证 DOM 行为，不验证 PDF 渲染。
 *
 * 背景：群聊文件里的 PDF 以前是「把 /media/xxx.pdf 交给浏览器导航」。装了
 * 下载软件（IDM 等把 PDF 列进自动接管类型）时这一下会被截成下载，标签页留白。
 * 现在改成 fetch → Blob → 弹窗 iframe（blob:），这里守住这条链路。
 *
 * 页面在 app.js 之前引入本文件；用 ?s=<scenario> 选择用例。
 * 结果写进 <pre id="pdf-result">（JSON），由 tests/pdf_preview.browser.test.js 读取断言。
 */
(function () {
  "use strict";

  var Q = new URLSearchParams(location.search);
  var SC = Q.get("s") || "";
  var G1 = 111;
  var BASE = new Date(2026, 11, 11, 10, 0, 0).getTime();
  var _mid = 0;

  // ── 假 PDF 字节（只要不是空、带 %PDF 头就行）────────────────────
  var PDF_BYTES = (function () {
    var s = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n"
          + "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
          + "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n"
          + "trailer<</Root 1 0 R>>\n%%EOF\n";
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  })();
  var FAIL_URL = "/media/files/broken.pdf?name=broken.pdf";

  function jsonResp(obj) {
    var copy = obj == null ? obj : JSON.parse(JSON.stringify(obj));
    return { ok: true, status: 200, json: function () { return Promise.resolve(copy); } };
  }
  // 分三块吐，模拟真实下载进度（用例里等一会儿就能看到 100%）
  function pdfResp() {
    var step = 0;
    return Promise.resolve({
      ok: true, status: 200,
      headers: { get: function (k) {
        var key = String(k).toLowerCase();
        if (key === "content-length") return String(PDF_BYTES.length);
        if (key === "content-type") return "application/pdf";
        return null;
      } },
      body: { getReader: function () { return { read: function () {
        return new Promise(function (res) {
          setTimeout(function () {
            if (step === 0) { step = 1; res({ done: false, value: PDF_BYTES.slice(0, 12) }); }
            else if (step === 1) { step = 2; res({ done: false, value: PDF_BYTES.slice(12, 60) }); }
            else if (step === 2) { step = 3; res({ done: false, value: PDF_BYTES.slice(60) }); }
            else { res({ done: true }); }
          }, 30);
        });
      } }; } },
      arrayBuffer: function () { return Promise.resolve(PDF_BYTES.buffer); },
    });
  }

  var realFetch = window.fetch ? window.fetch.bind(window) : null;
  window.fetch = function (url, opts) {
    var u = String(url);
    if (u.indexOf("/api/") === 0) {
      if (u.indexOf("/api/bootstrap") === 0) {
        return Promise.resolve(jsonResp({
          groups: [{ gid: G1, name: "左群", preview: "", last_ts: BASE, unread: 0,
                     total: 0, member_count: 0 }],
          read: {}, owners: {}, ai: null, send: { enabled: false },
          live: { connected: false, state: "idle" },
        }));
      }
      if (u.indexOf("/api/messages") === 0) return Promise.resolve(jsonResp({ items: FIX.items }));
      if (u === "/api/files/open") {
        FIX.openCalls.push(JSON.parse((opts || {}).body || "{}"));
        return Promise.resolve(jsonResp({ ok: true }));
      }
      if (u.indexOf("/api/emotions") === 0) return Promise.resolve(jsonResp({ items: [] }));
      if (u.indexOf("/api/profiles") === 0) {
        return Promise.resolve(jsonResp({ items: [], dir: "", exists: false, configured: false }));
      }
      if (u.indexOf("/api/status") === 0) {
        return Promise.resolve(jsonResp({ live: { connected: false, state: "idle" } }));
      }
      return Promise.resolve(jsonResp({}));
    }
    if (u === FAIL_URL) {
      return Promise.resolve({ ok: false, status: 404, headers: { get: function () { return null; } },
                               body: null, json: function () { return Promise.resolve({}); } });
    }
    if (u.indexOf("/media/") === 0) return pdfResp();
    return realFetch ? realFetch(url, opts) : Promise.resolve(jsonResp({}));
  };

  function FakeWS(url) {
    this.url = String(url || "");
    this.readyState = 1;
    var self = this;
    setTimeout(function () { if (self.onopen) self.onopen({}); }, 0);
  }
  FakeWS.prototype.send = function () {};
  FakeWS.prototype.close = function () { this.readyState = 3; };
  FakeWS.prototype.addEventListener = function () {};
  window.WebSocket = FakeWS;

  try {
    localStorage.setItem("wcd.seen", "1");
    localStorage.setItem("wcd.gid", String(G1));
    localStorage.setItem("wcd.compact", "0");
    localStorage.setItem("wcd.follow", "0");
    try {
      localStorage.setItem("wcd.present", JSON.stringify({
        v: 4,
        enhance: { ownerBubble: true, antiRecall: true },
        optimize: { linkCards: "enhanced", quoteParse: "enhanced", textEnhance: "enhanced", systemTemplate: "enhanced", mediaCards: "enhanced" },
      }));
    } catch (e) {}

  } catch (e) {}

  // ── 假消息 ───────────────────────────────────────────────
  var FIX = { items: [], openCalls: [] };
  function base(gid, sec, kind) {
    _mid += 1;
    return { id: 9000 + _mid, mid: gid + "-" + kind + "-" + _mid, gid: gid, ts: BASE + sec * 1000,
             sender_id: 11, sender_name: "甲", media_type: 5, kind: kind };
  }
  function pdfMsg(sec, name, urlPath, local) {
    var m = base(G1, sec, "file");
    m.text = name;
    m.own_text = name;
    m.file = { name: name, url: urlPath + "?name=" + encodeURIComponent(name),
               local: local !== false, size: PDF_BYTES.length };
    return m;
  }
  function fileMsg(sec, name, local) {
    var m = base(G1, sec, "file");
    m.text = name;
    m.own_text = name;
    m.file = { name: name, url: "/media/files/" + encodeURIComponent(name) + "?name=" + encodeURIComponent(name),
               local: local !== false, size: 2048 };
    return m;
  }
  function txtMsg(sec) {
    var m = base(G1, sec + 100, "file");
    var name = "笔记.txt";
    m.text = name;
    m.own_text = name;
    m.file = { name: name, url: "/media/files/" + encodeURIComponent(name) + "?name=" + encodeURIComponent(name),
               local: true, size: 1024 };
    return m;
  }

  // ── 工具 ─────────────────────────────────────────────────
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function st() { return window.__wcd.state(); }
  function listNode() { return document.getElementById("msg-list"); }
  async function booted() {
    for (var i = 0; i < 240; i++) {
      if (window.__wcd && st() && listNode().children.length) { await wait(350); return true; }
      await wait(50);
    }
    throw new Error("app.js 没能在夹具里启动（bootstrap 失败？）");
  }
  function cardOf(name) {
    var cards = [].slice.call(document.querySelectorAll("a.m-file"));
    for (var i = 0; i < cards.length; i++) {
      var n = cards[i].querySelector(".f-name");
      if (n && String(n.textContent || "").trim() === name) return cards[i];
    }
    return null;
  }
  function hintOf(card) {
    var h = card && card.querySelector(".f-hint");
    return h ? String(h.textContent || "").trim() : "";
  }
  function overlay() { return document.getElementById("pdfview"); }
  function click(node, opts) {
    var ev = new MouseEvent("click", Object.assign({ bubbles: true, cancelable: true, button: 0 }, opts || {}));
    node.dispatchEvent(ev);
    return ev;
  }

  // ── 用例 ─────────────────────────────────────────────────
  var SCEN = {};
  function def(n, fn) { SCEN[n] = fn; }

  // 1. 点卡片 → 应用内弹窗，iframe 拿到 blob 地址；关闭后节点和 blob 都清掉
  def("preview", async function () {
    FIX.items = [pdfMsg(1, "饲养员手记20261211.pdf", "/media/files/饲养员手记20261211.pdf", false), txtMsg(2)];
    await booted();
    var out = {};
    var card = cardOf("饲养员手记20261211.pdf");
    if (!card) throw new Error("没渲染出 PDF 文件卡片");
    out.hint = hintOf(card);
    out.href = card.getAttribute("href");
    out.target = card.getAttribute("target");
    out.hasDownloadAttr = card.hasAttribute("download");

    var ev = click(card);
    out.prevented = ev.defaultPrevented;
    out.overlayRightAfterClick = !!overlay();
    var box = overlay();
    out.loadingShown = !!(box && box.querySelector(".pv-loading")
                          && !box.querySelector(".pv-loading").classList.contains("hidden"));
    out.name = box ? String((box.querySelector(".pv-name") || {}).textContent || "") : "";
    out.hasActions = !!(box && box.querySelector('[data-act="close"]')
                        && box.querySelector('[data-act="save"]')
                        && box.querySelector('[data-act="tab"]'));

    await wait(500);          // 三块字节 30ms 一块 + blob 建立
    box = overlay();
    var frame = box ? box.querySelector(".pv-frame") : null;
    out.frameSrc = frame ? String(frame.getAttribute("src") || "") : "";
    out.frameIsBlob = out.frameSrc.indexOf("blob:") === 0;
    var tabA = box ? box.querySelector('[data-act="tab"]') : null;
    out.tabIsAnchor = tabA ? tabA.tagName === "A" : null;
    out.tabHrefBlob = tabA ? String(tabA.getAttribute("href") || "").indexOf("blob:") === 0 : false;
    out.tabEnabled = tabA ? !tabA.hasAttribute("aria-disabled") : false;
    out.loadingHidden = !!(box && box.querySelector(".pv-loading")
                           && box.querySelector(".pv-loading").classList.contains("hidden"));
    out.isolatedTopLevel = String(location.href).indexOf(".pdf") < 0;   // 页面没被导航走

    // 关闭按钮
    var close = box && box.querySelector('[data-act="close"]');
    if (close) click(close);
    await wait(120);
    out.closed = !overlay();
    return out;
  });

  // 2. Esc 关闭（不能被灯箱/面板的 Esc 逻辑抢走）
  def("esc", async function () {
    FIX.items = [pdfMsg(1, "茧房日报261211.pdf", "/media/files/茧房日报261211.pdf", false)];
    await booted();
    var card = cardOf("茧房日报261211.pdf");
    click(card);
    await wait(400);
    var out = { opened: !!overlay() };
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await wait(150);
    out.closed = !overlay();
    out.lightboxStillHidden = document.getElementById("lightbox").classList.contains("hidden");
    return out;
  });

  // 3. Ctrl / Cmd+点击不拦，保留浏览器原语义（新标签打开）
  def("modifier", async function () {
    FIX.items = [pdfMsg(1, "带修饰键.pdf", "/media/files/带修饰键.pdf", false)];
    await booted();
    var card = cardOf("带修饰键.pdf");
    var out = {};
    var ev = click(card, { ctrlKey: true });
    await wait(200);
    out.prevented = ev.defaultPrevented;
    out.overlay = !!overlay();
    out.target = card.getAttribute("target");
    return out;
  });

  // 4. 取不到文件：错误态 + 「用原始地址打开」兜底
  def("fail", async function () {
    var m = pdfMsg(1, "broken.pdf", "/media/files/broken.pdf", false);
    m.file.url = FAIL_URL;
    FIX.items = [m];
    await booted();
    click(cardOf("broken.pdf"));
    await wait(400);
    var box = overlay();
    var out = { opened: !!box };
    var err = box ? box.querySelector(".pv-err") : null;
    out.errShown = !!(err && !err.classList.contains("hidden"));
    out.errText = err ? String(err.textContent || "") : "";
    var link = err ? err.querySelector("a") : null;
    out.fallbackHref = link ? link.getAttribute("href") : "";
    out.loadingHidden = !!(box && box.querySelector(".pv-loading")
                           && box.querySelector(".pv-loading").classList.contains("hidden"));
    return out;
  });

  // 4.5 已经落盘的 PDF：点击交给后端用系统默认程序打开，浏览器完全不参与
  def("local", async function () {
    FIX.items = [pdfMsg(1, "本地报告.pdf", "/media/files/本地报告.pdf")];
    await booted();
    var card = cardOf("本地报告.pdf");
    var out = { hint: hintOf(card), target: card.getAttribute("target"),
                href: card.getAttribute("href"), hasDownloadAttr: card.hasAttribute("download") };
    var ev = click(card);
    out.prevented = ev.defaultPrevented;
    await wait(400);
    out.overlay = !!overlay();
    out.openCalls = FIX.openCalls.slice();
    return out;
  });

  // 5. 非 PDF 的「可预览」类型照旧：提示语不变、不弹 PDF 预览
  def("others", async function () {
    FIX.items = [txtMsg(1)];
    await booted();
    var card = cardOf("笔记.txt");
    var out = { hint: hintOf(card), target: card.getAttribute("target") };
    out.pdfOverlayBefore = !!overlay();
    return out;
  });

  // 6. 图标方框：扩展名 3/4 个字符（EPUB、XLSX、DOCX…）不能顶出 34px 的底框
  def("icons", async function () {
    var names = ["报告.epub", "表格.xlsx", "文档.docx", "说明.txt", "演示.pptx", "素材.zip", "音频.m4a"];
    FIX.items = names.map(function (n, i) { return fileMsg(i + 1, n); });
    await booted();
    var out = [];
    [].slice.call(document.querySelectorAll("a.m-file")).forEach(function (a) {
      var ic = a.querySelector(".f-icon");
      var nm = a.querySelector(".f-name");
      if (!ic || !nm) return;
      var ir = ic.getBoundingClientRect();
      out.push({ ext: String(ic.textContent || ""), name: String(nm.textContent || "").trim(),
                 sw: ic.scrollWidth, cw: ic.clientWidth,
                 fontSize: getComputedStyle(ic).fontSize,
                 box: Math.round(ir.width), h: Math.round(ir.height),
                 radius: getComputedStyle(ic).borderTopLeftRadius });
    });
    return out;
  });

  // ── 运行 ─────────────────────────────────────────────────
  var RES = { scenario: SC, data: {}, error: null, errors: [] };
  function put() {
    var pre = document.getElementById("pdf-result");
    if (!pre) { pre = document.createElement("pre"); pre.id = "pdf-result"; document.body.appendChild(pre); }
    pre.textContent = JSON.stringify(RES);
  }
  window.addEventListener("error", function (e) { RES.errors.push(String(e.message || e)); put(); });
  window.addEventListener("unhandledrejection", function (e) {
    RES.errors.push("rejection: " + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason));
    put();
  });

  (async function () {
    try {
      var fn = SCEN[SC];
      if (!fn) throw new Error("未知用例: " + SC);
      RES.data = await fn();
    } catch (e) {
      RES.error = String((e && (e.stack || e.message)) || e);
    }
    put();
  })();
})();
