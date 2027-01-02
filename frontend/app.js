/* WeiboChatDesk 前端逻辑（原生 JS，无构建步骤） */
(function () {
  "use strict";

  // ── 视图级偏好（只影响本机显示，不写 config.json、不影响监控/归档）────
  // gid 列表用数字数组存 localStorage；隐私模式等不可用场景静默退回默认值。
  function readGidArray(key) {
    try {
      const arr = JSON.parse(localStorage.getItem(key) || "null");
      return Array.isArray(arr)
        ? arr.map(Number).filter((n) => Number.isFinite(n) && n > 0) : [];
    } catch (e) { return []; }
  }
  function writeGidArray(key, arr) {
    try { localStorage.setItem(key, JSON.stringify((arr || []).map(Number))); } catch (e) {}
  }
  // 切群落点（本机偏好，只影响阅读位置）：
  //   last   = 回到上次离开的位置（默认，Telegram 式）
  //   unread = 第一条未读（飞书式）
  //   latest = 最新一条消息（微博 / 微信式）
  const POS_MODE_KEY = "wcd.posmode";
  const POS_SAVE_KEY = "wcd.posmap";
  function readPosMode() {
    try {
      const v = localStorage.getItem("wcd.posmode");
      return v === "unread" || v === "latest" ? v : "last";
    } catch (e) { return "last"; }
  }
  // 每群上次离开的位置（跨重启）：gid -> {mid, top, scrollTop, atBottom, ts}
  function readPosMap() {
    try {
      const obj = JSON.parse(localStorage.getItem(POS_SAVE_KEY) || "{}");
      return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  }
  function writePosMap(map) {
    try { localStorage.setItem(POS_SAVE_KEY, JSON.stringify(map || {})); } catch (e) {}
  }
  // 服务端阅读位置文件（/api/view_state，数据目录 view_state.json）：
  // 桌面版 WebView2 被托盘退出/强杀时 localStorage 可能来不及刷盘，服务端落盘才是可靠备份。
  function pushPosMap(map) {
    if (!S || !S.viewStateRemote) return;
    try {
      let last = "", lastTs = 0;
      try {
        last = localStorage.getItem("wcd.gid") || "";
        lastTs = Number(localStorage.getItem("wcd.gid_ts")) || Date.now();
      } catch (e) {}
      fetch("/api/view_state", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ posmap: map || {}, last, last_ts: lastTs }),
        keepalive: true,
      }).catch(() => {});
    } catch (e) {}
  }
  // 每个群的提醒规则（本机，不写服务端）：gid -> {mode, follow, followed, mention, admins, keyword, keywords, redpacket}
  function readNotifRules() {
    try {
      const obj = JSON.parse(localStorage.getItem("wcd.notifRules") || "{}");
      return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  }
  function writeNotifRules(obj) {
    try { localStorage.setItem("wcd.notifRules", JSON.stringify(obj || {})); } catch (e) {}
  }
  // 每个群的消息黑名单（本机，不写服务端）：gid -> {mode:"raw"|"capsule"|"compact"|"fold"|"hide", ids:[{id,name}]}
  function readBlacklist() {
    try {
      const obj = JSON.parse(localStorage.getItem("wcd.blacklist") || "{}");
      return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : {};
    } catch (e) { return {}; }
  }
  function writeBlacklist(obj) {
    try { localStorage.setItem("wcd.blacklist", JSON.stringify(obj || {})); } catch (e) {}
  }

  // ── 消息呈现：统一「减弱 / 增强」各类消息（只影响本机显示，不写服务端）──────
  // localStorage["wcd.present"] = {
  //   v:5,
  //   reduce:{类别:"raw"|"capsule"|"compact"|"fold"|"hide"},
  //   enhance:{ownerBubble,antiRecall},
  //   optimize:{linkCards,quoteParse,textEnhance,systemTemplate,mediaCards: "raw"|"official"|"enhanced"}
  // }
  //   五档：原文(raw)=接口原始内容；胶囊(capsule)=单条官方风格胶囊；
  //         精简(compact)=保留头像/发言人压缩正文；折叠(fold)=连续多条合并汇总胶囊；隐藏(hide)=不显示
  //   展示优化每项三档：原文(raw)=接口原始内容；官方(official)=按微博网页版行为渲染；优化(enhanced)=本工具增强。
  const PRESENT_LS = "wcd.present";
  const PRESENT_TREATS = ["raw", "capsule", "compact", "fold", "hide"];
  const PRESENT_TREAT_LABEL = { raw: "原文", capsule: "胶囊", compact: "精简", fold: "折叠", hide: "隐藏" };
  const PRESENT_OPT_MODES = ["raw", "official", "enhanced"];
  const PRESENT_OPT_LABEL = { raw: "原文", official: "官方", enhanced: "优化" };
  const PRESENT_OPT_DEFS = [
    ["linkCards", "链接卡片化", "原文=裸链接；官方=按微博网页版显示「网页链接」/基础卡片；优化=本工具的丰富卡片（附图 / 视频 / 原博等）"],
    ["quoteParse", "引用消息解析", "原文/官方=直接显示接口全文（官方网页版不拆引用块）；优化=引用块 + 作者回查 + 跳转原消息"],
    ["textEnhance", "文本增强", "原文=表情/@ 纯文本；官方=微博表情转图（官方行为）；优化=表情图 + 编号表情 + @ 可点 + 品牌链接（正文 URL 由上一项控制）"],
    ["systemTemplate", "系统消息模板渲染", "原文=接口原始内容/模板占位符；官方=按模板数据渲染链接；优化=官方模板渲染 + 安全链接与兜底"],
    ["mediaCards", "媒体卡片化", "原文=只显示原始文字；官方=基础图片/视频/语音/文件外观；优化=实况、封面、语音条、文件卡等增强"],
  ];
  const PRESENT_SECTIONS = [
    {
      id: "system", title: "系统提示与通知",
      note: "默认胶囊（与官方网页版一致）。每个小类可选：原文 / 胶囊 / 精简 / 折叠 / 隐藏。",
      rows: [
        ["sys:fraud", "防诈提醒", "资金安全 / 谨防诈骗等安全提示"],
        ["sys:join", "新成员加群提醒", "xxx 加入了群"],
        ["sys:levelup", "成员升级提醒", "恭喜 xxx 升级至…"],
        ["sys:title:early", "称号 · 早鸟", "获得 / 蝉联「早鸟」标识"],
        ["sys:title:night", "称号 · 夜猫", "获得 / 蝉联「夜猫」标识"],
        ["sys:title:lark", "称号 · 百灵", "获得 / 蝉联「百灵」标识"],
        ["sys:title:dragon", "称号 · 龙王", "获得 / 蝉联「龙王」标识"],
        ["sys:title:koi", "称号 · 锦鲤", "获得 / 蝉联「锦鲤」标识"],
        ["sys:title:other", "称号 · 其他", "未列出的称号获得提醒"],
        ["sys:mute", "全员禁言提醒", "开启 / 关闭全员禁言等管理提示"],
        ["sys:checkin", "签到提醒", "连续签到等粉丝群助手提醒"],
        ["sys:weibo", "微博分享", "xxx 发布了新微博…"],
        ["recall", "撤回提醒", "xxx 撤回了一条消息"],
        ["sys:other", "其他系统提示", "其余未归类的系统提示 / 粉丝群助手消息"],
      ],
    },
    {
      id: "rp", title: "红包相关消息",
      note: "红包卡片与红包往来提示；默认胶囊，红包感谢语默认精简。",
      rows: [
        ["redpacket", "红包卡片", "群里的红包消息卡片"],
        ["rp:lucky", "最佳手气提示", "xxx 是本轮最佳手气 / 你是本轮最佳手气…"],
        ["rp:got", "领取红包提示", "你领取了 xxx 的红包"],
        ["rp:thanks", "红包感谢语", "1.23元，@xx 谢谢老板…"],
      ],
    },
    {
      id: "low", title: "低信息量消息",
      note: "早安 / 晚安默认折叠；每个小类都可单独选五档。",
      rows: [
        ["greet", "早安 / 打招呼", "早 / 早安 / 早上好…"],
        ["night", "晚安消息", "晚安 / 晚上好 / 安安…"],
      ],
    },
    {
      id: "content", title: "按内容减弱（自定义）",
      note: "按消息正文匹配：整条等于节日祝福语，或正文包含任一关键词，就套用对应档位；列表为空时不生效。",
      rows: [
        ["content:festival", "固定节日祝福语", "APP 节日按钮发出的整句祝福语：整条完全一致才命中（忽略首尾空白 / 换行）"],
        ["content:keyword", "关键词过滤", "正文包含下面任意一个关键词就命中（英文不分大小写）"],
      ],
    },
  ];
  const PRESENT_LABEL = {
    "greet": "打招呼信息", "night": "晚安消息", "rp:thanks": "红包感谢",
    "redpacket": "红包消息", "rp:lucky": "最佳手气提示", "rp:got": "领取红包提示",
    "sys:fraud": "防诈提醒", "sys:join": "新成员加群提醒", "sys:levelup": "成员升级提醒",
    "sys:title:early": "早鸟提醒", "sys:title:night": "夜猫提醒", "sys:title:lark": "百灵提醒",
    "sys:title:dragon": "龙王提醒", "sys:title:koi": "锦鲤提醒", "sys:title:other": "称号提醒",
    "sys:mute": "全员禁言提醒", "sys:checkin": "签到提醒", "sys:weibo": "微博分享",
    "recall": "撤回提醒", "sys:other": "系统提示",
    "content:festival": "节日祝福语", "content:keyword": "关键词消息",
  };
  function presentLabelOf(cat) {
    if (String(cat || "").indexOf("blk:") === 0) return "黑名单消息";
    return PRESENT_LABEL[cat] || "消息";
  }
  function presentDefaultTier(k) {
    if (k === "greet" || k === "night") return "fold";       // 连续多条问候默认折叠
    if (k === "rp:thanks") return "compact";                 // 红包感谢语默认精简
    if (k === "content:festival") return "fold";             // 节日祝福语默认折叠
    if (k === "content:keyword") return "capsule";           // 关键词命中默认收成胶囊
    return "capsule";                                        // 系统 / 红包 / 撤回等默认胶囊
  }
  function presentDefaults() {
    const reduce = {};
    PRESENT_SECTIONS.forEach((sec) => sec.rows.forEach(([k]) => { reduce[k] = presentDefaultTier(k); }));
    const optimize = {};
    PRESENT_OPT_DEFS.forEach(([k]) => { optimize[k] = "enhanced"; });
    return { v: 6, reduce, enhance: { ownerBubble: true, antiRecall: true }, optimize,
      custom: { festival: [], keyword: [] } };
  }
  function presentAllowedMap() {
    const m = {};
    PRESENT_SECTIONS.forEach((sec) => sec.rows.forEach(([k]) => { m[k] = PRESENT_TREATS; }));
    return m;
  }
  function readPresent() {
    const def = presentDefaults();
    let raw = null;
    try { raw = JSON.parse(localStorage.getItem(PRESENT_LS) || "null"); } catch (e) { raw = null; }
    const ver = raw && typeof raw === "object" ? Number(raw.v) : 0;
    if (!(ver === 3 || ver === 4 || ver === 5 || ver === 6)) return def;
    const src = raw;
    const allow = presentAllowedMap();
    const reduce = {};
    Object.keys(allow).forEach((k) => {
      const v = src.reduce && allow[k].indexOf(src.reduce[k]) >= 0 ? src.reduce[k] : def.reduce[k];
      reduce[k] = v;
    });
    const enh = src.enhance && typeof src.enhance === "object" ? src.enhance : {};
    const optimize = {};
    if (ver === 5 || ver === 6) {
      const opt = src.optimize && typeof src.optimize === "object" ? src.optimize : {};
      PRESENT_OPT_DEFS.forEach(([k]) => {
        const v = opt[k];
        optimize[k] = PRESENT_OPT_MODES.indexOf(v) >= 0 ? v : "enhanced";
      });
    } else if (ver === 3) {
      // v3 是布尔开关（true=我们的增强）：保留用户显式关掉的项，其余用优化。
      const opt = src.optimize && typeof src.optimize === "object" ? src.optimize : {};
      PRESENT_OPT_DEFS.forEach(([k]) => { optimize[k] = opt[k] === false ? "official" : "enhanced"; });
    } else {
      // v4 默认「官方」是上一版的默认口径，升级后统一回到默认「优化」；五档/加强设置保留。
      PRESENT_OPT_DEFS.forEach(([k]) => { optimize[k] = "enhanced"; });
    }
    // v6 新增「按内容减弱」自定义列表（festival=整条祝福语，keyword=关键词）；v5 及更早为空
    const custom = { festival: [], keyword: [] };
    if (ver === 6 && src.custom && typeof src.custom === "object") {
      ["festival", "keyword"].forEach((k) => {
        const arr = Array.isArray(src.custom[k]) ? src.custom[k] : [];
        const out = [], seen = {};
        arr.forEach((x) => {
          const t = String(x == null ? "" : x).trim();
          if (!t) return;
          const low = t.toLowerCase();
          if (seen[low]) return;
          seen[low] = 1;
          out.push(t);
        });
        custom[k] = out;
      });
    }
    return { v: 6, reduce, enhance: {
      ownerBubble: enh.ownerBubble === undefined ? true : !!enh.ownerBubble,
      antiRecall: enh.antiRecall === undefined ? true : !!enh.antiRecall,
    }, optimize, custom };
  }
  function writePresent() {
    try {
      S.present.v = 6;
      localStorage.setItem(PRESENT_LS, JSON.stringify(S.present));
    } catch (e) {}
  }
  function presentLowActive() {
    return ["greet", "night", "rp:thanks"].some((k) => presentTreat(k) !== "raw");
  }
  // 某小类当前生效的减弱方式；黑名单节点用 "blk:<tier>:<sender>" 合成类别。
  function presentTreat(cat) {
    const c = String(cat || "");
    if (c.indexOf("blk:") === 0) {
      const t = c.split(":")[1] || "hide";
      return PRESENT_TREATS.indexOf(t) >= 0 ? t : "hide";
    }
    const r = (S.present && S.present.reduce) || {};
    return r[c] || "raw";
  }
  function presentEnh(key) {
    const e = (S.present && S.present.enhance) || {};
    if (key === "ownerBubble") return e.ownerBubble !== false;
    if (key === "antiRecall") return e.antiRecall !== false;   // 默认开启防撤回
    return !!e[key];
  }
  function presentOpt(key) {
    const o = (S.present && S.present.optimize) || {};
    const v = o[key];
    return PRESENT_OPT_MODES.indexOf(v) >= 0 ? v : "enhanced";   // 展示优化默认「优化」
  }

  // ── 按内容减弱（自定义）：固定节日祝福语（整条相等）/ 关键词过滤（包含）────
  // 只存本机 wcd.present.custom：festival=整条祝福语数组，keyword=关键词数组；列表为空时不生效。
  function presentCustomNorm(s) {
    return String(s == null ? "" : s).replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  }
  function presentCustomParse(key, raw) {
    const src = String(raw == null ? "" : raw);
    const parts = key === "festival" ? src.split(/\r?\n/) : src.split(/[\r\n,，、;；]+/);
    const out = [], seen = {};
    parts.forEach((x) => {
      const t = key === "festival" ? presentCustomNorm(x) : String(x == null ? "" : x).replace(/\u00a0/g, " ").trim();
      if (!t) return;
      const low = t.toLowerCase();
      if (seen[low]) return;
      seen[low] = 1;
      out.push(t);
    });
    return out;
  }
  let PR_CUSTOM_CACHE = null;
  function presentCustomRules() {
    const c = (S.present && S.present.custom) || {};
    const fv = Array.isArray(c.festival) ? c.festival : [];
    const kw = Array.isArray(c.keyword) ? c.keyword : [];
    const sig = fv.join("\u0001") + "\u0002" + kw.join("\u0001");
    if (PR_CUSTOM_CACHE && PR_CUSTOM_CACHE.sig === sig) return PR_CUSTOM_CACHE;
    const fest = Object.create(null);
    fv.forEach((x) => { const n = presentCustomNorm(x); if (n) fest[n] = 1; });
    const kws = [];
    kw.forEach((x) => { const t = String(x || "").trim().toLowerCase(); if (t) kws.push(t); });
    PR_CUSTOM_CACHE = { sig, fest, kws };
    return PR_CUSTOM_CACHE;
  }
  // 一条消息命中的「按内容减弱」分类（"" = 不命中）；黑名单在 renderMsg 里另行覆盖
  function presentCustomCategory(m) {
    if (!m) return "";
    const kind = String(m.kind || "normal");
    if (kind === "system" || kind === "recall" || kind === "redpacket") return "";
    if (m.template || Number(m.msg_type || 0) === 100) return "";
    if (Number(m.sender_id || 0) === FRAUD_SENDER_ID) return "";
    const c = (S.present && S.present.custom) || {};
    if (!((c.festival && c.festival.length) || (c.keyword && c.keyword.length))) return "";
    const raw = m.own_text != null ? String(m.own_text) : String(m.text || "");
    const norm = presentCustomNorm(raw);
    if (!norm) return "";
    const R = presentCustomRules();
    if (R.fest[norm]) return "content:festival";
    if (R.kws.length) {
      const low = norm.toLowerCase();
      for (let i = 0; i < R.kws.length; i++) if (low.indexOf(R.kws[i]) >= 0) return "content:keyword";
    }
    return "";
  }

  // ── 状态 ────────────────────────────────────────────────
  const S = {
    groups: [],
    current: null,          // 当前 gid
    mode: "live",           // live | context
    ctxRestore: false,      // context 视图是「回上次位置」载入的历史窗口（不是引用/搜索跳转）
    items: [],              // 当前渲染的消息数组（升序）
    mids: new Set(),
    renderedLast: null,     // 最后一条已渲染消息（分组用）
    lastReal: null,         // 单群：最后一条「真人」消息（系统胶囊不参与连发分组）
    sysSince: false,        // 单群：自上一段以来是否插过系统胶囊（续段不重复头像）
    renderedFirstEl: null,
    hasMore: true,
    remotePage: false,        // 后端支持按需上翻（bootstrap.history_page）
    remoteAtEnd: false,       // 本次会话里服务器已确认没有更早的消息
    hasMoreDown: true,      // 上下文模式：下方（更晚方向）是否还有消息可加载
    loadingNewer: false,    // 触底续载进行中（与 S.loading 独立，便于底部提示）
    loading: false,
    read: {},
    live: null,
    ws: null,
    wsRetry: 2000,
    wsTimer: null,
    pingTimer: null,
    emoji: {},
    emojiItems: [],          // [{p,u,c,hot}]：p=短语，c=官方系列，hot=热门
    favorites: [],           // 本地收藏（工具自有，不与 APP 同步）
    stickers: [],            // 表情包库（pid 优先，按 media_type=15 发送）
    officialStickers: [],    // 官方自定义表情收藏（与 App 账号级同步）
    notif: localStorage.getItem("wcd.notif") === "1",
    theme: localStorage.getItem("wcd.theme") || "light",
    instance: "",            // 服务进程身份（重启后变化：用于刷新群表/发送设置）
    searchCursor: null,
    _searchSeq: 0,             // 搜索代次：最新条件生效，迟到响应整批丢弃
    _searchBusy: false,
    _searchHasMore: false,
    _searchCount: 0,
    panel: null,
    sendingRead: false,
    groupCache: {},         // gid -> {items, mids, hasMore, scrollTop, atBottom, anchorMid, anchorDelta, pending}
    compact: localStorage.getItem("wcd.compact") !== "0",   // 低信息量消息精简（默认开）
    compactOpen: new Set(), // 已展开的折叠组（key=首条 mid / 红包消息 mid）
    present: readPresent(), // 统一「消息呈现」设置：reduce 分类减弱方式 + enhance 增强开关
    presentOpen: new Set(), // 已展开的胶囊条 / 折叠消息（key=pf:... / pf:fold:...）
    hideFraud: false,  // 兼容旧工具栏纽：由「消息呈现」的 sys:fraud 档位派生
    noticeReveal: new Set(),  // 搜索跳转时放行的防诈提醒 mid
    linkPreviews: boundedCache(512),  // url -> Promise<预览数据>（会话级缓存）
    rtvCache: boundedCache(512),      // 原博链接 -> /api/rtvideo 结果（会话级；非视频也缓存，避免反复探测）
    ptime: localStorage.getItem("wcd.ptime") !== "0",  // 精确时间显示（默认开）
    bubble: localStorage.getItem("wcd.bubble") !== "0",  // 消息气泡样式（默认开）
    attitude: localStorage.getItem("wcd.attitude") !== "0",  // 消息表态显示（默认开）
    nameColor: localStorage.getItem("wcd.namecolor") === "color" ? "color" : "gray",  // 人名颜色：默认深灰；显式设为 "color" 才是彩色
    accent: "",               // 自定义主题色 #rrggbb；空 = 默认橙色（浅/深主题各自默认）
    msgFs: 100,               // 消息文字大小百分比（80–160，1% 步进；写 --msg-fs 倍率）
    chatBg: null,             // 聊天背景 {global:{mode,color,image}, groups:{gid:{...}}}（稍后从 localStorage 读）
    stTab: "appearance",      // 设置面板当前分类
    stBgTarget: "",           // 聊天背景当前编辑对象：__global__ 或 gid
    attOv: new Map(),         // "gid:mid" -> 最新表态（WS 推送覆盖；[]=明确清除；有上限）
    attMine: new Map(),       // "gid:mid" -> Set(表态名)：本会话里自己点过的表态（用于再点取消）
    jumpStack: [],            // 引用跳转返回栈（帧=来源视图快照：items/锚点/模式/气泡状态）
    owners: {},               // gid -> 群主 uid（bootstrap 下发）
    admins: {},               // gid -> [管理员 uid]（bootstrap 下发）
    guests: {},               // gid -> [特邀嘉宾 uid]（bootstrap 下发）
    groupMeta: {},            // gid -> {nicks:{uid:群昵称}, titles:{uid:[{name,icon,since,until}]}}
    groupMetaAt: {},          // gid -> 上次成功/尝试拉取时间
    groupMetaBusy: {},        // gid -> 正在拉取
    groupMetaFail: {},        // gid -> 上次是否失败（失败 60s 后再试）
    notifRules: readNotifRules(), // gid -> 本群提醒规则（本机 localStorage）
    blacklist: readBlacklist(),   // gid -> {mode, ids}（本群消息黑名单，本机 localStorage）
    blkOpen: new Set(),           // 已点开看原文的黑名单消息（"gid:mid"，会话级）
    aiConf: null,             // {configured, tavily, model}（bootstrap 下发）
    send: null,               // 发送能力 {enabled, own_uid, own_name, max_*}（bootstrap 下发）
    versionInfo: null,        // {version, tag, commit, source}（bootstrap 下发）
    updateInfo: null,         // 最近一次更新检查结果（bootstrap 缓存 / 手动检查）
    merge: false,             // 双群合并视图开关
    mergeGids: readGidArray("wcd.mergegids"), // 合并时间线显示哪些群（顺序=栏序；bootstrap 后校验）
    hiddenGids: new Set(readGidArray("wcd.hidegids")), // 左侧列表隐藏的群（仍接收实时消息/未读）
    mgc: {},                  // gid -> 合并视图配色
    mgBottom: {},             // 双栏：每栏内容底部（定位游标）
    mgDay: {},                // 双栏：每栏当前日期
    mgLast: {},               // 双栏：每栏最后一条消息（分组用）
    mgLastReal: {},           // 双栏：每栏最后一条「真人」消息（系统胶囊不参与连发分组）
    mgSysSince: {},           // 双栏：每栏自上一段以来是否插过系统胶囊
    mgLastTop: 0,             // 双栏：上一条消息的顶部（分隔线参考）
    mgLastBottom: 0,          // 双栏：上一条消息的底部（严格时序排布基准）
    mgLastGid: null,          // 双栏：上一条消息所属群（判断跨栏）
    mgSeq: null,              // 双栏：当前定位序列（沉降修正用）
    mgLate: null,             // 双栏：本次补录插入的节点集合（只在本批恢复滚动时排除锚点，不永久标记）
    userAwayBottom: false,    // 用户主动上滚脱离底部（实时跟读用）
    // 自动跟读：新消息到达时是否把视图滚到最新。默认关（用户要求：停在原处，靠“N 条新消息”胶囊自己滑）
    follow: localStorage.getItem("wcd.follow") === "1",
    // 切群落点：last=回上次位置（默认）/ unread=第一条未读 / latest=最新消息
    posMode: readPosMode(),
    restoring: false,         // 正在恢复缓存位置：期间不要因为瞬时贴底误判而开启自动跟读
  };

  const $ = (id) => document.getElementById(id);
  const sc = $("msg-scroll");
  const listEl = $("msg-list");
  const dateFloatEl = $("date-float");
  const dateFloatPill = dateFloatEl ? dateFloatEl.querySelector(".df-pill") : null;
  const groupListEl = $("group-list");
  let viewGen = 0;   // 视图代次：切群/进出上下文时递增，作废旧视图遗留的贴底/恢复滚动定时器
  // 阅读导航代次：就地引用跳转、切换发送目标等「用户还在读/还在操作」的意图。
  // 单独于 viewGen：只让迟到的发送/上传放弃自动贴底、返回实时，不打断在途加载
  // （loadOlder/gapSync）和引用返回栈。
  let readGen = 0;
  let lastScrollTop = 0;   // 上一次 scroll 位置（判断用户是否向上滚，含滚动条拖动）

  // ── 工具 ────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  // 分享链接默认 HTTPS：只升级已确认支持 TLS 的微博官方主机（精确匹配、大小写兼容）。
  // 只替换 scheme，path / query / fragment / 编码原样保留；第三方、仿冒后缀、
  // 带账号信息、显式端口或空白/反斜杠的 URL 一律不动。后端 JSON 可能来自旧缓存，
  // 所以前端在最终 href / fetch 入口再兜一次。
  const SHARE_HTTPS_HOSTS = new Set([
    "weibo.com", "www.weibo.com", "weibo.cn", "m.weibo.cn",
    "video.weibo.com", "h5.video.weibo.com", "t.cn",
  ]);
  function shareHttpsUrl(u) {
    const s = String(u == null ? "" : u);
    if (/[\s\\\x00-\x1f\x7f]/.test(s)) return s;
    const m = /^http:\/\/([^/?#]*)([\s\S]*)$/i.exec(s);
    if (!m) return s;
    const auth = m[1];
    if (!auth || /[@:\\\s]/.test(auth)) return s;   // 账号信息 / 端口 / 反斜杠 / 空白
    if (!/^[A-Za-z0-9.-]+$/.test(auth)) return s;
    if (!SHARE_HTTPS_HOSTS.has(auth.toLowerCase())) return s;
    return "https://" + auth + m[2];
  }
  function pad(n) { return n < 10 ? "0" + n : "" + n; }
  function fmtTime(ts) { const d = new Date(ts); return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
  function fmtTimeSec(ts) { const d = new Date(ts); return pad(d.getHours()) + ":" + pad(d.getMinutes()) + ":" + pad(d.getSeconds()); }
  const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
  function dayKey(ts) { const d = new Date(ts); return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function fmtDay(ts) {
    const d = new Date(ts), now = new Date();
    const k = dayKey(ts), kn = dayKey(now.getTime());
    const yd = new Date(now.getTime() - 86400000);
    let label = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 星期${WEEK[d.getDay()]}`;
    if (k === kn) label = "今天 · " + label;
    else if (k === dayKey(yd.getTime())) label = "昨天 · " + label;
    return label;
  }
  function fmtShort(ts) {
    if (!ts) return "";
    const d = new Date(ts), now = new Date();
    if (dayKey(ts) === dayKey(now.getTime())) return fmtTime(ts);
    if (dayKey(ts) === dayKey(now.getTime() - 86400000)) return "昨天";
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  }
  function fullTime(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTime(ts)}`;
  }
  // 撤回存档等需要精确到秒的场合（微博 created_at 本身是毫秒级）
  function fullTimeSec(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${fmtTimeSec(ts)}`;
  }
  // 分享的微博/公众号博文发布时间。三种来源格式并存：
  //   库内 url_objects.status.created_at = "Fri Jun 26 13:06:05 +0800 2026"（微博开放接口原样）
  //   联网补全（m.weibo.cn）          = "2026-06-26 13:06:05"
  //   公众号文章                     = 秒级时间戳字符串
  // 返回「6月26日 13:06」，跨年补年份；解析不出就返回空串（不显示，别编时间）。
  function pubTimeText(s) {
    // 微博开放接口的月份缩写（英文三字母，大小写敏感）
    const MON3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    s = String(s == null ? "" : s).trim();
    if (!s) return "";
    let d = null;
    if (/^\d{9,13}$/.test(s)) {
      d = new Date(Number(s) * (s.length > 12 ? 1 : 1000));
    } else {
      let m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
      if (m) {
        d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
      } else {
        m = /^\w{3} (\w{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(s);
        const mon = m ? MON3.indexOf(m[1]) : -1;
        if (mon >= 0) {
          const off = (m[6] === "-" ? -1 : 1) * (+m[7] * 60 + +m[8]);   // 分钟
          d = new Date(Date.UTC(+m[9], mon, +m[2], +m[3], +m[4], +m[5]) - off * 60000);
        }
      }
    }
    if (!d || isNaN(d.getTime()) || d.getFullYear() < 2000) return "";
    const y = d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + "年" : "";
    return `${y}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  function colorFor(id) {
    const hues = [210, 268, 340, 20, 130, 180, 40, 300, 235, 95];
    const n = Number(id || 0) % hues.length;
    return `hsl(${hues[n]} 55% 52%)`;
  }
  function initials(name) {
    name = (name || "?").trim();
    return name ? name[0].toUpperCase() : "?";
  }
  function previewText(m) {
    if (!m) return "";
    if (m.kind === "image") return (m.live && m.live.video) ? "[实况照片]" : "[图片]";
    if (m.kind === "file") return "[文件] " + (m.file ? (filePending(m.file) ? "接收中…" : m.file.name) : "");
    if (m.kind === "video") return (m.video && m.video.play) ? "[视频]" : ((m.video && m.video.href) ? ("[链接] " + (m.video.title || "")) : "[视频]");
    if (m.kind === "voice") return "[语音]";
    if (m.kind === "redpacket") return "[红包]";
    if (m.kind === "card" || m.kind === "minicard") return "[链接] " + (((m.cards || [])[0] || {}).title || "");
    if (m.kind === "system" || m.kind === "recall") return (m.system_text || m.text || "").slice(0, 50);
    let t = m.own_text || m.text || "";
    if (!t && m.quote) t = "「" + (m.quote.text || "").slice(0, 40) + "」";
    return String(t).replace(/\n/g, " ").slice(0, 70);
  }
  function toast(msg, ms) {
    // 首屏提示固定在底部，会压住表情面板第二行页签；面板开着时不弹这条（其它提示照常）。
    const panel = $("cp-emoji-panel");
    if (/^小提示/.test(String(msg || "")) && panel && !panel.classList.contains("hidden")) return;
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(el._t);
    el._t = setTimeout(() => el.classList.add("hidden"), ms || 2600);
  }
  // 浏览器能直接展示的类型（PDF 查看器 / HTML / 文本 / 图片 / 音视频）：
  // 点击在新标签打开；其余类型直接下载，避免先弹一个空白标签页再关掉。
  function fileViewable(name) {
    return /\.(pdf|html?|xhtml|txt|md|markdown|log|json|jsonl|xml|svg|png|jpe?g|gif|webp|bmp|ico|mp3|wav|ogg|m4a|flac|mp4|webm|m4v|mov)$/i
      .test(String(name || "").trim());
  }
  // 实时文件消息先入库、后下载：下载完成前只有「分享文件」占位文本，没有扩展名。
  // 这时显示「文件接收中…」，等 /api/bymids 拿到落盘名后自动换成真实卡片。
  function filePending(f) {
    if (!f || f.local || f._giveUp || (f.file_mid && f._info?.name)) return false;
    const n = String(f.name || "").trim();
    return !n || n === "未命名文件" || !/\.[A-Za-z0-9]{1,8}$/.test(n);
  }
  // 文件卡片左下角类型标签：优先用真实文件名，拿不到名字时显示 FILE
  function fileExtLabel(name) {
    const n = String(name || "");
    const i = n.lastIndexOf(".");
    return (i >= 0 && i < n.length - 1) ? n.slice(i + 1).toUpperCase().slice(0, 4) : "FILE";
  }
  function fmtBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return "";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
    const v = i === 0 ? Math.round(n) : (n >= 100 ? Math.round(n) : Math.round(n * 10) / 10);
    return v + " " + units[i];
  }
  const FILE_WATCH_DELAYS = [1500, 2500, 3500, 5000, 7000, 3000, 4000, 6000, 10000, 15000, 25000];
  // 可重新查询的元数据缓存按最近访问淘汰，不持有无限量的链接和媒体。
  function boundedCache(limit) {
    return new class extends Map {
      get(k) {
        const value = super.get(k);
        if (super.has(k)) { super.delete(k); super.set(k,value); }
        return value;
      }
      set(k,value) {
        super.delete(k);
        super.set(k,value);
        if (this.size > limit) super.delete(this.keys().next().value);
        return this;
      }
    }();
  }
  const fileWatchTimers = new Map();   // mid -> 定时器（同一消息只轮询一次）
  const fileInfoCache = boundedCache(1024);     // 原始 msget URL -> {name,size,content_type}
  function fileInfoUrl(f) {
    try {
      const u = new URL(f.url, location.href);
      if (u.pathname === "/api/proxy") return u.searchParams.get("u") || "";
    } catch (e) {}
    return "";
  }
  async function fetchFileInfo(m) {
    const f = m && m.file;
    if (!f || f._info) return;
    const raw = fileInfoUrl(f);
    if (!raw) return;
    if (fileInfoCache.has(raw)) {
      f._info = fileInfoCache.get(raw);
      updateFileCard(m);
      return;
    }
    try {
      const d = await api("/api/fileinfo?u=" + encodeURIComponent(raw));
      if (!d || (!d.name && !d.size && !d.content_type)) return;
      if (m.file !== f || m.file.local) return;   // 期间已落盘/换对象，别覆盖本地卡片
      f._info = d;
      fileInfoCache.set(raw, d);
      updateFileCard(m);
    } catch (e) {}
  }
  function shouldWatchFile(m) {
    if (!m || m.kind !== "file" || !m.file || m.file.local) return false;
    // 只盯实时新到的/最近 10 分钟的：历史里下载失败的老文件不反复轮询
    return !!m._live || (Date.now() - Number(m.ts || 0) < 10 * 60 * 1000);
  }
  function watchFileMessage(m) {
    if (!shouldWatchFile(m)) return;
    fetchFileInfo(m);       // 下载前先拿文件名/体积/类型（只读响应头，不下载）
    const mid = String(m.mid);
    if (fileWatchTimers.has(mid)) return;
    fileWatchTimers.set(mid, 0);
    let i = 0;
    const tick = () => {
      if (i >= FILE_WATCH_DELAYS.length) {
        fileWatchTimers.delete(mid);
        if (m.file && !m.file.local) {          // 下载一直没完成：恢复为可点击的普通卡片
          m.file = Object.assign({}, m.file, { _giveUp: true });
          updateFileCard(m);
        }
        return;
      }
      const wait = FILE_WATCH_DELAYS[i++];
      const timer = setTimeout(async () => {
        try {
          const d = await api(`/api/bymids?mids=${encodeURIComponent(mid)}`);
          const it = (d.items || []).find((x) => String(x.mid) === mid);
          if (it && it.kind === "image" && it.images && it.images.length) {
            // 实时文件消息下载完成后被判定为图片（.png 等）：切成图片消息样式
            fileWatchTimers.delete(mid);
            syncFileBecameImage(m, it);
            return;
          }
          if (it && it.file && it.file.local) {
            const info = m.file && m.file._info;
            m.file = it.file;
            if (info) {                     // 保留下载前拿到的体积，卡片上继续显示
              m.file._info = info;
              if (!m.file.size && info.size) m.file.size = info.size;
            }
            if (it.text) { m.text = it.text; m.own_text = it.own_text; }
            fileWatchTimers.delete(mid);
            syncFileReady(m);
            return;
          }
        } catch (e) {}
        tick();
      }, wait);
      fileWatchTimers.set(mid, timer);
    };
    tick();
  }
  function updateFileCard(m) {
    if (!m || !m.file) return;
    const node = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(m.mid))}"]`);
    if (!node) return;
    const old = node.querySelector(".m-file");
    if (old) old.replaceWith(fileCardEl(m.file));
  }
  function syncFileReady(m) {
    // 当前列表与各群缓存里可能是同一对象的副本，逐个更新，切群后也不会退回旧名字
    const mid = String(m.mid);
    const upd = (arr) => {
      const x = (arr || []).find((y) => String(y.mid) === mid);
      if (x && x !== m) { x.file = m.file; if (m.text) x.text = m.text; }
    };
    upd(S.items);
    for (const k in S.groupCache) upd(S.groupCache[k] && S.groupCache[k].items);
    const g = groupById(m.gid);
    if (g && Number(g.last_ts) === Number(m.ts)) { g.preview = previewText(m); renderGroups(); }
    updateFileCard(m);
  }
  // 文件消息（media_type=5）解析出图片文件名后，服务端改按图片消息返回；
  // 把当前对象、缓存与已渲染的卡片都就地切到图片样式。
  function syncFileBecameImage(m, it) {
    const mid = String(m.mid);
    const apply = (x) => {
      if (!x) return;
      x.kind = "image";
      x.images = (it.images || []).slice();
      x.file = null;
      if (it.text != null) { x.text = it.text; x.own_text = it.own_text; }
    };
    apply(m);
    apply((S.items || []).find((y) => String(y.mid) === mid));
    for (const k in S.groupCache) {
      apply(((S.groupCache[k] && S.groupCache[k].items) || []).find((y) => String(y.mid) === mid));
    }
    const g = groupById(m.gid);
    if (g && Number(g.last_ts) === Number(m.ts)) { g.preview = previewText(m); renderGroups(); }
    const node = listEl.querySelector(`.msg[data-mid="${CSS.escape(mid)}"]`);
    if (node) {
      node.dataset.kind = "image";
      const old = node.querySelector(".m-file");
      if (old && m.images && m.images.length) old.replaceWith(imagesGridEl(m));
    }
  }
  // ── 视频 / 链接分享 ─────────────────────────────────────────
  // 把视频卡片按真实宽高比撑开：封面图和 metadata 探测共用同一套规则。
  // 竖屏视频把卡片收窄（否则 340 宽会把竖屏拉成一大块）。
  function applyVideoRatio(d, cover, w, h) {
    if (!w || !h || !d.isConnected) return;
    if (d.querySelector("video")) return;      // 已经在播放，别再改卡片尺寸
    if (h > w) {
      d.classList.add("portrait");
      d.style.width = "min(232px, 100%)";
    }
    const ratio = `${w} / ${h}`;
    cover.style.aspectRatio = ratio;
    cover.style.height = "auto";
    // 把比例留给播放器：否则 video 在元数据到达前按默认 300×150 排版，
    // 宽撑满后只有 ~170 高，拿到真实比例才撑开——看起来就是"画面突然变大又变回去"。
    d.dataset.ratio = ratio;
  }

  // 没有封面图时，微博只给播放地址，前端不知道视频是宽是扁。
  // 默认的 176px 占位（约 1.92:1）对宽银幕视频偏矮、对竖屏偏扁：点开后不是
  // 底下留一条黑边，就是卡片突然变高。这里在卡片滚进视口时，用 preload=metadata
  // 的隐藏 <video> 先探一次真实宽高，把占位提前撑对——点开前后尺寸完全一致。
  let ratioProbeIO = null;
  let ratioProbeHost = null;
  function probeVideoRatio(d, v) {
    if (!v || !v.play || d.dataset.ratio || d.dataset.probe === "1") return;
    d.dataset.probe = "1";
    d.dataset.probeSrc = v.play;
    if (!ratioProbeIO) {
      ratioProbeIO = new IntersectionObserver((entries) => {
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          ratioProbeIO.unobserve(en.target);
          runRatioProbe(en.target);
        });
      }, { root: sc, rootMargin: "200px 0px" });
    }
    ratioProbeIO.observe(d);
  }
  function runRatioProbe(d) {
    if (!d.isConnected || d.querySelector("video") || d.dataset.ratio) return;
    const cover = d.querySelector(".v-cover");
    const src = d.dataset.probeSrc;
    if (!cover || !src) return;
    if (!ratioProbeHost) {
      ratioProbeHost = el("div", "v-probe-host");
      ratioProbeHost.setAttribute("aria-hidden", "true");
      document.body.appendChild(ratioProbeHost);
    }
    const pv = document.createElement("video");
    pv.preload = "metadata";
    pv.muted = true;
    pv.playsInline = true;
    const done = () => {
      pv.removeAttribute("src");
      try { pv.load(); } catch (e) {}
      if (pv.parentNode) pv.parentNode.removeChild(pv);
    };
    pv.addEventListener("loadedmetadata", () => {
      applyVideoRatio(d, cover, pv.videoWidth, pv.videoHeight);
      done();
    }, { once: true });
    pv.addEventListener("error", done, { once: true });
    pv.src = src;
    ratioProbeHost.appendChild(pv);
  }
  function videoCard(m, v, onPlay = null) {
    const d = el("div", "m-video-card");
    const cover = el("div", "v-cover");
    if (v.cover) {
      // 用 <img> 而不是 CSS 背景图：只有这样才能读到 naturalWidth/naturalHeight。
      // 微博的封面就是视频首帧，比例与视频一致（竖屏 1080×1920 的视频，封面是 540×960），
      // 所以点开前就能把卡片撑成正确比例，不再把竖屏视频显示成横屏。
      const img = new Image();
      img.alt = "";
      img.decoding = "async";
      img.onload = () => applyVideoRatio(d, cover, img.naturalWidth, img.naturalHeight);
      img.onerror = () => {
        cover.classList.add("noimg");
        img.remove();
        probeVideoRatio(d, v);   // 封面挂了就退回探测播放地址
      };
      img.src = proxyPic(v.cover);
      cover.appendChild(img);
    } else {
      cover.classList.add("noimg");
      probeVideoRatio(d, v);
    }
    // 时长角标：15 分钟的片子和 15 秒的短片一眼分得开（mt=10 的库内视频没有时长，不显示）
    const dur = Number(v.duration) || 0;
    if (dur > 1) cover.appendChild(el("span", "v-dur", fmtDur(dur)));
    cover.appendChild(el("span", "v-play", "▶"));
    d.appendChild(cover);
    // 不再加「视频 · 点击在线播放」那行：中间的 ▶ 已经足够说明这是可播放的视频，
    // 少一行文字卡片更干净，封面高度也正好等于视频高度（点开后不会变高变矮）。
    d.addEventListener("click", (e) => {
      // 点缩略图的语义只有一条：就地播放，绝不打开微博原文。
      // 这里必须自己截住冒泡：startVideo() 会把卡片内容整块换掉，事件目标随之脱离
      // 文档，外层 .m-card 再靠 closest() 找 .c-video 祖先就找不到了 → 播放和
      // "打开这条微博"会同时发生（实测）。preventDefault 兜住万一还挂在 <a> 里的情况。
      if (e) { e.preventDefault(); e.stopPropagation(); }
      // 已经有播放器就别再重建：否则点一下画面/进度条就会把 video 整个换掉、进度归零，
      // 30 秒的视频看起来就像「播完又自动从头开始」。
      if (d.querySelector("video")) return;
      if (onPlay) onPlay(d);
      else startVideo(d, v, m);
    });
    return d;
  }
  function startVideo(card, v, m) {
    if (!card.isConnected) return;
    if (card.querySelector("video")) return;   // 已经在播放，别重建
    // 点开前的内容高度（不含卡片自身 1px 边框）：清空卡片的瞬间用它占位。
    // 用 offsetHeight 会把边框也算进去，卡片就会比原来高 2px —— 正是残留的"跳一下"。
    const prevH = card.clientHeight;
    const vid = document.createElement("video");
    vid.controls = true;
    vid.autoplay = true;
    vid.playsInline = true;
    vid.preload = "auto";
    vid.src = v.play;
    // 用封面比例先占好位：视频元数据到达前浏览器按 300×150 默认比例排版，
    // 那一瞬间画面会先"小"一下再撑开（用户看到的是"变大又变回去"）。
    if (card.dataset.ratio) vid.style.aspectRatio = card.dataset.ratio;
    const box = el("div", "m-video-box");
    // 高度直接钉死（不是 min-height）：视频在元数据到达前按 300×150 排版、到达后按真实比例，
    // 这个"从小撑大"的过程一旦让容器跟着变高，下面的消息就会跳一下。
    // 钉死后容器高度恒定，画面只在框内变化。
    if (prevH > 0) box.style.height = prevH + "px";
    // 用封面图垫底：点开后封面立刻被移除、视频还没出画面，这一瞬间区域里是空的，
    // 视觉上像"闪了一下"。把封面留作背景，视频就绪后淡入覆盖，过渡就平滑了。
    if (v.cover) box.style.background = `#000 url("${proxyPic(v.cover)}") center/cover no-repeat`;
    vid.style.opacity = "0";
    // 与灯箱同一族曲线（easeOutExpo）：封面到画面的交接是渐进的，不是"啪"一下换掉
    vid.style.transition = "opacity .24s cubic-bezier(.16,1,.3,1)";
    // 全屏时 UA 给 video 加 position:fixed，元素脱离文档流 → 父容器高度塌陷 →
    // 列表整体变矮、内容上移（就是"右边消息往上蹦一下"）。把非全屏时的实际高度
    // 记成 min-height，进出全屏都能保住这块占位。
    const lockBoxHeight = () => {
      if (!vid.isConnected || document.fullscreenElement) return;
      const h = vid.getBoundingClientRect().height;
      if (h <= 0) return;
      // 高度已钉死，这里只兜底「视频比封面还高」的极端情况（避免被裁掉内容）
      const cur = parseFloat(box.style.height || "0") || 0;
      if (h > cur + 1) box.style.height = h.toFixed(2) + "px";
    };
    vid.addEventListener("loadeddata", lockBoxHeight, { once: true });
    // 真实宽高比一到就把播放框校正到画面实际高度（可能变矮）：
    // 封面/探测比例不准、或用户点得比探测快时兜底，避免下方留一条黑底。
    vid.addEventListener("loadedmetadata", () => {
      if (!vid.isConnected || document.fullscreenElement) return;
      const w = vid.videoWidth, h = vid.videoHeight;
      if (w && h) vid.style.aspectRatio = `${w} / ${h}`;
      const bh = vid.getBoundingClientRect().height;
      if (bh > 0) box.style.height = bh.toFixed(2) + "px";
    }, { once: true });
    // 播放器自身的点击（暂停/拖动进度条）不要冒泡回 card：
    // card 上挂着「点击播放」的重建逻辑，冒泡过去会把 video 整个重建、进度归零。
    ["click", "mousedown", "pointerdown"].forEach((ev) =>
      vid.addEventListener(ev, (e) => e.stopPropagation()));
    const loading = el("div", "v-loading");
    loading.innerHTML = '<span class="v-spin"></span> 正在加载视频…';
    box.appendChild(loading);
    vid.addEventListener("loadeddata", () => {
      if (loading.isConnected) loading.remove();
      // 淡入前若已经播过一小段，退回起点，保证用户看到的是开头而不是中间帧
      if (vid.currentTime > 0.35) { try { vid.currentTime = 0; } catch (e) {} }
      vid.style.opacity = "1";          // 首帧就绪后再淡入，避免"封面消失→黑块→画面"的闪烁
    }, { once: true });
    vid.addEventListener("error", () => {
      if (loading.isConnected) loading.remove();
      if (!box.isConnected) return;
      box.innerHTML = "";
      // 说明文字与操作链接分成两组：inline-flex 里直接混排时空间不够会把
      // 「重试」「在浏览器打开」逐字折成竖排（实测）
      const f = el("div", "v-fail");
      f.appendChild(el("span", "v-msg", "视频加载失败（可能已过期或网络不通）"));
      const acts = el("span", "v-acts");
      const r = el("span", "v-retry", "重试");
      r.addEventListener("click", (e) => {
        e.stopPropagation();
        const fresh = videoCard(m, v);
        if (card.parentNode) { card.parentNode.replaceChild(fresh, card); startVideo(fresh, v, m); }
      });
      acts.appendChild(r);
      // 解析不到可播地址（视频被删 / 仅限地区 / 已过期）时至少还能回原站：
      // 分享视频的 href 就是 video.weibo.com/show?fid=…（链接卡片时代点开的就是它）
      if (v.href) {
        const a = el("a", "v-open", "在浏览器打开");
        a.href = shareHttpsUrl(v.href); a.target = "_blank"; a.rel = "noopener";
        a.addEventListener("click", (e) => e.stopPropagation());
        acts.appendChild(a);
      }
      f.appendChild(acts);
      box.appendChild(f);
    });
    box.appendChild(vid);
    attachQuality(box, vid, v);
    // 同步记下滚动位置，替换 DOM 后立刻校正：卡片替换会让滚动锚定有机会挪一下视口，
    // 哪怕只有 1~2px，看起来就是"下方的消息动了一下"。
    const stBefore = sc.scrollTop;
    card.innerHTML = "";
    card.appendChild(box);
    if (Math.abs(sc.scrollTop - stBefore) > 0.5) sc.scrollTop = stBefore;
    try { vid.play().catch(() => {}); } catch (e) {}
  }

  // 清晰度角标（分享的微博视频才有 oid；mt=10 的库内视频只有一个源，不给入口）
  // 只有一档时整个角标不出现；点击按 480P→720P→1080P 循环，
  // 换源保留当前进度与播放状态（否则切一下就得从头看）。
  function attachQuality(box, vid, v) {
    if (!v || !v.oid) return;
    const chip = el("span", "v-q", "");
    chip.hidden = true;
    box.appendChild(chip);
    let qs = [], cur = "";
    const label = () => {
      chip.textContent = String(cur || "").toUpperCase();
      chip.title = `切换清晰度（当前 ${String(cur).toUpperCase()}）`;
    };
    const switchTo = (q) => {
      const t = vid.currentTime;
      const playing = !vid.paused;
      chip.classList.add("switching");
      const onReady = () => {
        if (Number.isFinite(t) && t > 0.2) { try { vid.currentTime = t; } catch (e) {} }
        if (playing) { try { vid.play().catch(() => {}); } catch (e) {} }
        chip.classList.remove("switching");
      };
      vid.addEventListener("loadeddata", onReady, { once: true });
      cur = q;
      label();
      vid.src = "/api/video?oid=" + encodeURIComponent(v.oid) + "&q=" + encodeURIComponent(q);
      try { vid.load(); } catch (e) {}
      try { vid.play().catch(() => {}); } catch (e) {}
    };
    fetch("/api/videoinfo?oid=" + encodeURIComponent(v.oid))
      .then((r) => r.json())
      .then((j) => {
        if (!j || !j.ok || !Array.isArray(j.qualities) || j.qualities.length < 2) return;
        qs = j.qualities.slice();
        cur = j.default || qs[qs.length - 1];
        label();
        chip.hidden = false;
        chip.addEventListener("click", (e) => {
          e.stopPropagation();
          const i = qs.indexOf(cur);
          switchTo(qs[(i + 1) % qs.length]);
        });
      })
      .catch(() => {});
  }

  // ── 语音消息（media_type=4；后端 AMR → MP3） ───────────────
  const VOICE_BARS = 26;
  function fmtSec(s) {
    s = Math.max(0, Math.round(s || 0));
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }
  // 视频时长角标：超过 1 小时带小时位（15:00 / 1:05:12）
  function fmtDur(s) {
    s = Math.max(0, Math.round(s || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
    return (h ? h + ":" + String(m).padStart(2, "0") : String(m)) + ":" + String(ss).padStart(2, "0");
  }
  function voiceCard(m) {
    const v = m.voice || {};
    const card = el("div", "m-voice");
    if (!v.play) {
      card.classList.add("disabled");
      card.innerHTML = '<span class="v-dis">🎤 语音（未保存，可在微博客户端收听）</span>';
      return card;
    }
    const btn = el("button", "v-btn");
    btn.type = "button";
    btn.title = "播放语音";
    const ico = () => btn.querySelector(".v-ico");
    btn.innerHTML = '<span class="v-ico">▶</span>';
    const track = el("div", "v-track");
    track.title = "点击跳转播放位置";
    const bars = [];
    let seed = (Number(String(m.mid).slice(-5)) || 7) % 233280;
    for (let i = 0; i < VOICE_BARS; i++) {
      seed = (seed * 9301 + 49297) % 233280;
      const h = 5 + Math.round((seed / 233280) * 13);
      const b = el("span", "v-bar");
      b.style.height = (i % 2 ? h : Math.max(5, h - 2)) + "px";
      track.appendChild(b);
      bars.push(b);
    }
    const time = el("span", "v-time", "语音");
    card.append(btn, track, time);
    let au = null, failed = false;
    function paint() {
      const dur = au && isFinite(au.duration) && au.duration > 0 ? au.duration : 0;
      const cur = au ? au.currentTime : 0;
      const on = dur ? Math.round((cur / dur) * VOICE_BARS) : 0;
      bars.forEach((b, i) => b.classList.toggle("on", i < on));
      time.textContent = dur ? fmtSec(dur) : (failed ? "加载失败" : "语音");
    }
    function reset() {
      if (au) { try { au.pause(); } catch (e) {} au.removeAttribute("src"); try { au.load(); } catch (e) {} }
      au = null;
    }
    function fail() {
      failed = true;
      card.classList.remove("loading", "playing");
      ico().textContent = "▶";
      card.title = "加载失败，点击重试";
      paint();
      if (v.raw && !card.querySelector(".v-dl")) {
        const a = el("a", "v-dl", "下载");
        a.href = v.raw;
        a.title = "下载原始语音（AMR）";
        card.appendChild(a);
      }
    }
    function start() {
      failed = false;
      card.classList.add("loading");
      paint();
      au = new Audio();
      au.preload = "auto";
      au.src = v.play;
      au.addEventListener("loadedmetadata", () => { card.classList.remove("loading"); paint(); });
      au.addEventListener("timeupdate", paint);
      au.addEventListener("play", () => { card.classList.add("playing"); ico().textContent = "❚❚"; });
      au.addEventListener("pause", () => { card.classList.remove("playing"); ico().textContent = "▶"; });
      au.addEventListener("ended", () => { card.classList.remove("playing"); ico().textContent = "▶"; paint(); });
      au.addEventListener("error", fail);
      au.play().catch(() => { card.classList.remove("loading"); paint(); });
    }
    function toggle() {
      if (failed) { reset(); start(); return; }
      if (!au) { start(); return; }
      if (au.paused) au.play().catch(() => {}); else au.pause();
    }
    btn.addEventListener("click", toggle);
    track.addEventListener("click", (e) => {
      if (!au || !isFinite(au.duration)) { toggle(); return; }
      const r = track.getBoundingClientRect();
      const p = Math.min(1, Math.max(0, (e.clientX - r.left) / Math.max(1, r.width)));
      au.currentTime = p * au.duration;
      paint();
    });
    return card;
  }
  function linkShareCard(v) {
    const a = el("a", "m-share-card");
    const href = shareHttpsUrl(v.href);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    let host = "";
    try { host = new URL(href).hostname; } catch (e) {}
    a.innerHTML = `<span class="s-ico">🔗</span><span class="s-main">`
      + `<span class="s-title">${esc(v.title || host || href)}</span>`
      + `<span class="s-url">${esc(host)} · 点击在浏览器打开</span></span>`;
    return a;
  }
  async function api(url, opts) {
    const r = await fetch(url, opts);
    if (!r.ok) {
      // 后端错误带 {error, code}：把中文原因带给界面（发送失败时尤其重要，
      // 只显示 "502 /api/send" 用户看不出是 cookie 过期还是文件太大）
      let msg = `${r.status} ${url}`;
      let code = "";
      let extra = null;
      try {
        const j = await r.json();
        if (j && j.error) msg = j.error;
        if (j && j.code) code = String(j.code);   // 发送结果未确认等要单独提示
        extra = j && typeof j === "object" ? j : null;
      } catch (e) {}
      const err = new Error(msg);
      err.status = r.status;
      if (code) err.code = code;
      // 换号/配置变更：所有写操作共用同一套提示，页面立刻停止发送
      if (code === "identity_changed") {
        if (S.send) S.send.identity_stale = true;
        try { refreshComposer(); } catch (e) {}
        try { toast(msg || "登录账号已变更，页面已停止发送；请刷新页面", 9000); } catch (e) {}
      }
      // 官方收藏上传：图片可能已经传到图床、只是「加入收藏」失败，界面要分段提示
      if (extra && extra.uploaded) err.uploaded = true;
      throw err;
    }
    return r.json();
  }

  // ── 富文本渲染（转义 → 表情 → 链接 → @） ─────────────────
  function emojiImg(url, alt, big) {
    const src = "/api/proxy?u=" + encodeURIComponent(url);
    return `<img class="emoji${big ? " emoji-lg" : ""}" src="${esc(src)}" alt="${esc(alt)}" loading="lazy">`;
  }
  // ── 品牌链接标签：正文里的裸短链（t.cn）按平台换成「哔哩哔哩 / 小红书」色标 ──
  // 平台判定在后端（store.PLATFORMS 的 host 白名单），前端只记「短链 → 平台」，
  // 渲染时按记忆替换；没记到的链接照旧显示原文，不影响其它站点。
  const LINK_PLAT = new Map();     // 归一化 URL → {p: 平台 key, l: 展开后的长链}
  const LINK_PLAT_MAX = 5000;
  const LINK_BADGE = {             // 平台 key → [标签文字, 样式类]（样式见 style.css .lnk-chip）
    bilibili: ["哔哩哔哩", "bili"],
    xiaohongshu: ["小红书", "xhs"],
    zhihu: ["知乎", "zhihu"],
    twitter: ["推特", "twt"],
    youtube: ["YouTube", "yt"],
    douyin: ["抖音", "dy"],
    github: ["GitHub", "gh"],
    douban: ["豆瓣", "douban"],
    doubanBook: ["豆瓣图书", "douban"],
    doubanMovie: ["豆瓣电影", "douban"],
    doubanMusic: ["豆瓣音乐", "douban"],
  };
  function doubanPlatform(host) {
    const h = String(host || "").toLowerCase().replace(/\.$/, "");
    if (!/(^|\.)douban\.com$/.test(h)) return "";
    if (h === "book.douban.com") return "doubanBook";
    if (h === "movie.douban.com") return "doubanMovie";
    if (h === "music.douban.com") return "doubanMusic";
    return "douban";
  }
  // 链接归一化键（只用于「正文短链 → 平台品牌标签 / 展开长链」的平台记忆，不用于多链接去重）：
  // · 只把主机名转小写（域名不分大小写）；路径与查询参数保留原始大小写 —— t.cn 短码、xhslink 码、
  //   B 站 BV 号、YouTube v=、微信 sn 都区分大小写。
  // · 去掉 #fragment 与末尾斜杠。
  // · 查询参数只剔除明确的分享/流量追踪参数，其余（v / __biz&mid&idx&sn / pwd / p 等）保留并按参数名排序；
  //   若把整条 URL 小写并砍掉全部 query，同路径不同 v= 的两条 YouTube 长链会共用一个 Map key，
  //   正文里的品牌标签会互相串到另一条链接的跳转地址（2026-12-22 修）。
  const LINK_TRACK_PARAM = /^(?:utm_[a-z0-9_]+|spm_id_from|spm|from_spmid|vd_source|share_[a-z0-9_]+|from_source|is_story_h5|buvid|bbid|unique_k|plat_id|timestamp|refer_flag|pagetype|jumpfrom|scene|click_id|clicktag|clickpos|from_safari|ascene|devicetype|poc_token|chksm|wxfrom|wxscene|wxshare_count|isappinstalled|xsec_token|xsec_source|fbclid|gclid|igshid|yclid|msclkid|twclid|mc_cid|mc_eid|ref_src|ref_url|referer|refer|ref|weibo_client_from|wm|from)$/i;
  const LINK_TRACK_HOST = [
    [/(^|\.)(?:youtube\.com|youtu\.be)$/i, /^(?:feature|si|pp|ab_channel)$/i],
    [/(^|\.)bilibili\.com$/i, /^mid$/i],
  ];
  function linkKey(u) {
    let s = String(u || "").trim().replace(/&amp;/g, "&");
    s = s.replace(/^https?:\/\//i, "").replace(/#.*$/, "");
    let q = "";
    const qi = s.indexOf("?");
    if (qi >= 0) { q = s.slice(qi + 1); s = s.slice(0, qi); }
    const si = s.indexOf("/");
    const host = (si < 0 ? s : s.slice(0, si)).toLowerCase();
    const path = (si < 0 ? "" : s.slice(si)).replace(/\/+$/, "");
    const extra = [];
    for (const pair of LINK_TRACK_HOST) if (pair[0].test(host)) extra.push(pair[1]);
    const params = [];
    if (q) {
      q.split("&").forEach((kv, i) => {
        if (!kv) return;
        const eq = kv.indexOf("=");
        const name = eq < 0 ? kv : kv.slice(0, eq);
        if (!name) return;
        if (LINK_TRACK_PARAM.test(name) || extra.some((pre) => pre.test(name))) return;
        params.push({ name: name, kv: kv, i: i });
      });
      params.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.i - b.i));
    }
    return host + path + (params.length ? "?" + params.map((p) => p.kv).join("&") : "");
  }
  function rememberLinks(m) {
    const arr = m && Array.isArray(m.links) ? m.links : null;
    if (!arr || !arr.length) return;
    arr.forEach((it) => {
      if (!it) return;
      let p = it.p;
      if (!LINK_BADGE[p]) {
        try { p = doubanPlatform(new URL(it.l || it.u).hostname); } catch (_) { return; }
        if (!p) return;
      }
      const k = linkKey(it.u) || linkKey(it.l);
      if (k) LINK_PLAT.set(k, { p, l: it.l || "" });
    });
    while (LINK_PLAT.size > LINK_PLAT_MAX) LINK_PLAT.delete(LINK_PLAT.keys().next().value);
  }
  function linkBadgeOf(u) {
    const hit = LINK_PLAT.get(linkKey(u));
    return hit ? LINK_BADGE[hit.p] : null;
  }
  // 纯文本消息里的链接清单（一张卡片一个）：正文里有几个链接就显示几张卡片，不去重。
  // 显示顺序按链接在正文里出现的先后（t.cn 短链在外层 url_objects 里的顺序经常和正文顺序相反，
  // 直接按数组顺序会和正文对不上）；认不出位置的排在最后、保持原序。
  function msgLinkList(m) {
    const txt = String(m && (m.own_text != null ? m.own_text : m.text) || "");
    const rows = [];
    ((m && m.links) || []).forEach((x, i) => {
      if (!x || !(x.u || x.l)) return;
      let idx = -1;
      [x.u, x.l].forEach((v) => {
        if (idx >= 0 || !v) return;
        const at = txt.indexOf(String(v));
        if (at >= 0) idx = at;
      });
      rows.push({ link: x, idx: idx >= 0 ? idx : 1e9 + i, ord: i });
    });
    rows.sort((a, b) => (a.idx - b.idx) || (a.ord - b.ord));
    return rows.map((o) => o.link);
  }
  // 卡片正文里的内联链接：官方网页版把博文 HTML 里的 <a>（视频页 / 话题搜索 / 外链）渲染成蓝色可点链接；
  // 后端 desc 是 clean() 后的纯文本，所以另给 links:[{text,url}]（从 HTML <a> 提取）。
  // 这里按文字把片段换成 <a class="c-inline-link">：先用占位符替换再做表情/@ 变换，最后还原，
  // 避免链接文字被后续正则改坏或被二次转义。只接受 http(s)。
  function cardLinkTokens(escaped, links) {
    const items = [];
    let s = String(escaped == null ? "" : escaped);
    (Array.isArray(links) ? links : []).forEach((l) => {
      if (!l || !l.text || !l.url) return;
      const url = String(l.url);
      if (!/^https?:\/\//i.test(url)) return;
      const text = esc(String(l.text)).replace(/\r?\n/g, " ");
      if (!text) return;
      let find = text;
      let at = s.indexOf(find);
      if (at < 0) {
        find = text.replace(/\s+/g, " ");
        if (find === text) return;
        at = s.indexOf(find);
        if (at < 0) return;
      }
      const tok = "\u0001" + items.length + "\u0001";
      s = s.slice(0, at) + tok + s.slice(at + find.length);
      items.push({ tok: tok, text: find, url: shareHttpsUrl(url) });
    });
    return { s: s, items: items };
  }
  function cardLinkRestore(html, items) {
    let s = String(html == null ? "" : html);
    (items || []).forEach((it) => {
      s = s.split(it.tok).join(
        `<a class="c-inline-link" href="${esc(it.url)}" target="_blank" rel="noopener noreferrer" title="${esc(it.url)}">${it.text}</a>`);
    });
    return s;
  }
  function richText(text, opts) {
    opts = opts || {};
    let s = esc(text);
    const ck = (opts.links && opts.links.length) ? cardLinkTokens(s, opts.links) : null;
    if (ck) s = ck.s;
    // 微博编号表情 [/eeXXXX.png]（十进制/十六进制编号，如 ee8592 / ee8caa）→ inline 图片
    s = s.replace(/\[\/(ee[0-9A-Za-z]+\.png)\]/g,
      (m0, code) => emojiImg("https://img.t.sinajs.cn/t4/appstyle/expression/emimage/" + code, code, opts.big));
    // 表情（[短语] 与遗留 :code 两种风格）
    s = s.replace(/\[[^\[\]\n]{1,24}\]/g, (m) => {
      const u = S.emoji[m];
      return u ? emojiImg(u, m, opts.big) : m;
    });
    s = s.replace(/:([a-zA-Z_][a-zA-Z0-9_]{0,24})(?![a-zA-Z0-9_])/g, (m0, name) => {
      const u = S.emoji["[" + name + "]"];
      return u ? emojiImg(u, name, opts.big) : m0;
    });
    // 链接（认得平台的换成品色标：B 站 / 小红书；其余照旧显示原文）
    // 卡片正文用 noLinks 保持纯文本（卡片本身可点，避免嵌套链接/误触）
    if (!opts.noLinks) {
      s = s.replace(/(https?:\/\/[^\s<>\x22\x27）)】]+)/gi,
        (m0) => {
          const raw = m0.replace(/&amp;/g, "&");
          const badge = linkBadgeOf(raw);
          if (!badge) {
            return `<a href="${shareHttpsUrl(m0)}" target="_blank" rel="noopener noreferrer">${m0}</a>`;
          }
          const hit = LINK_PLAT.get(linkKey(raw));
          const target = shareHttpsUrl((hit && hit.l) || raw);
          return `<a class="lnk-chip ${badge[1]}" href="${esc(target)}" target="_blank"`
            + ` rel="noopener noreferrer" title="${esc(target)}">${badge[0]}</a>`;
        });
    }
    // @提及：前面可以是任意非 ASCII 字母数字（中文、顿号、引号、括号……），
    // 这样「新年好、@小蓝」「谢谢@小明」都能识别；邮箱 a@b 仍不会误判。
    // 统一输出带 data-user 的 span，由 capture 点击处理器打开 weibo.com/n/<name> 主页
    //（不用 <a>：卡片外层可能本身是 <a>，嵌套链接非法且点击会冲突）。
    // noMention：非微博来源的正文（公众号文章 / 抖音文案 / 网页摘要）里的 @账号
    // 不是微博用户，不能做成跳微博主页的链接（点了是同名/不存在的微博账号）。
    if (!opts.noMention) {
      s = s.replace(/(^|[^A-Za-z0-9_@])@([\u4e00-\u9fa5A-Za-z0-9_\-.]{1,24})/g, (m0, pre, raw) => {
        const name = raw.replace(/[.\-_,]+$/, "");
        const tail = raw.slice(name.length);
        if (!name) return m0;
        return `${pre}<span class="mention" role="link" tabindex="0" data-user="${esc(name)}" title="打开主页">@${opts.mention ? opts.mention(name) : name}</span>${tail}`;
      });
    }
    if (ck) s = cardLinkRestore(s, ck.items);
    return s;
  }
  // ── 「原文」/ 展示优化开关的文本渲染辅助 ─────────────────────
  function rawTextOf(m) {
    if (!m) return "";
    if (m.raw_text != null && String(m.raw_text).trim()) return String(m.raw_text);
    return String(m.text == null ? "" : m.text);
  }
  function plainTextHtml(text) {
    return esc(String(text == null ? "" : text)).replace(/\r\n?|\n/g, "<br>");
  }
  function officialLinkTarget(raw, ctx) {
    const u = String(raw || "").replace(/&amp;/g, "&");
    let long = "";
    if (ctx && Array.isArray(ctx.links)) {
      for (const it of ctx.links) {
        if (!it) continue;
        const a = String(it.u || ""), b = String(it.l || "");
        if (a && a === u) { long = b || a; break; }
        if (b && b === u) { long = b; break; }
      }
    }
    if (!long) {
      try { const hit = LINK_PLAT.get(linkKey(u)); long = (hit && hit.l) || ""; } catch (e) {}
    }
    if (long && long !== u) return "https://weibo.cn/sinaurl?u=" + encodeURIComponent(long);
    return /^https?:/i.test(u) ? u : shareHttpsUrl(u);
  }
  // 按「文本增强 / 链接卡片化」的实际档位渲染正文：
  //   文本增强：raw=纯文本；official=官方表情图；enhanced=表情图+编号/:code 表情+@可点
  //   链接卡片化：raw=裸 URL；official=官方「网页链接」锚点；enhanced=我们的链接/品牌标签
  function renderTextByModes(text, ctx, opts) {
    opts = opts || {};
    const tm = presentOpt("textEnhance");
    const lm = opts.linkMode || presentOpt("linkCards");
    let s = esc(String(text == null ? "" : text));
    const ck = (opts.links && opts.links.length) ? cardLinkTokens(s, opts.links) : null;
    if (ck) s = ck.s;
    if (tm !== "raw") {
      s = s.replace(/\[\/(ee[0-9A-Za-z]+\.png)\]/g,
        (m0, code) => emojiImg("https://img.t.sinajs.cn/t4/appstyle/expression/emimage/" + code, code, opts.big));
      s = s.replace(/\[[^\[\]\n]{1,24}\]/g, (m) => {
        const u = S.emoji[m];
        return u ? emojiImg(u, m, opts.big) : m;
      });
    }
    if (tm === "enhanced") {
      s = s.replace(/:([a-zA-Z_][a-zA-Z0-9_]{0,24})(?![a-zA-Z0-9_])/g, (m0, name) => {
        const u = S.emoji["[" + name + "]"];
        return u ? emojiImg(u, name, opts.big) : m0;
      });
    }
    if (!opts.noLinks && lm !== "raw") {
      s = s.replace(/(https?:\/\/[^\s<>\x22\x27）)】]+)/gi, (m0) => {
        const raw = m0.replace(/&amp;/g, "&");
        if (lm === "official") {
          const target = officialLinkTarget(raw, ctx);
          return `<a class="weblink" href="${esc(target)}" target="_blank" rel="noopener noreferrer" title="${esc(raw)}">网页链接</a>`;
        }
        const badge = linkBadgeOf(raw);
        if (!badge) {
          return `<a href="${shareHttpsUrl(m0)}" target="_blank" rel="noopener noreferrer">${m0}</a>`;
        }
        const hit = LINK_PLAT.get(linkKey(raw));
        const target = shareHttpsUrl((hit && hit.l) || raw);
        return `<a class="lnk-chip ${badge[1]}" href="${esc(target)}" target="_blank"` +
          ` rel="noopener noreferrer" title="${esc(target)}">${badge[0]}</a>`;
      });
    }
    if (tm === "enhanced" && !opts.noMention) {
      s = s.replace(/(^|[^A-Za-z0-9_@])@([\u4e00-\u9fa5A-Za-z0-9_\-.]{1,24})/g, (m0, pre, raw) => {
        const name = raw.replace(/[.\-_,]+$/, "");
        const tail = raw.slice(name.length);
        if (!name) return m0;
        return `${pre}<span class="mention" role="link" tabindex="0" data-user="${esc(name)}" title="打开主页">@${opts.mention ? opts.mention(name) : name}</span>${tail}`;
      });
    }
    if (ck) s = cardLinkRestore(s, ck.items);
    return s;
  }
  function textRichHtml(text, opts, ctx) {
    return renderTextByModes(text, ctx || null, opts);
  }
  function officialTemplateHtml(tmpl, data, m) {
    const d = data && typeof data === "object" ? data : {};
    const src = esc(String(tmpl || ""));
    return src.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (all, expr) => {
      const parts = String(expr).split(".").reverse();
      let obj = { data: d };
      for (const key of parts) {
        if (key === "DATA" && obj && typeof obj === "object" && "data" in obj) { obj = obj.data; continue; }
        if (obj && typeof obj === "object" && key in obj) obj = obj[key];
        else return all;
      }
      if (obj == null) return "";
      if (typeof obj === "object") {
        const val = obj.value != null ? String(obj.value) : "";
        if (!val) return "";
        const scheme = typeof obj.scheme === "string" ? obj.scheme : "";
        const color = /^#[0-9a-fA-F]{3,8}$/.test(String(obj.color || "")) ? String(obj.color) : "";
        if (/^https?:\/\//i.test(scheme)) {
          return `<a href="${esc(scheme)}" target="_blank" rel="noopener noreferrer"` +
            `${color ? ` style="color:${esc(color)}"` : ""}>${esc(val)}</a>`;
        }
        return color ? `<span style="color:${esc(color)}">${esc(val)}</span>` : esc(val);
      }
      return esc(String(obj));
    });
  }
  function shortTextExcerpt(text, max) {
    const t = String(text == null ? "" : text).replace(/\s+/g, " ").trim();
    const arr = Array.from(t);
    const n = max || 44;
    return arr.length > n ? arr.slice(0, n).join("") + "…" : t;
  }
  function basicImagesEl(m) {
    const grid = el("div", "m-images basic");
    (m.images || []).forEach((u) => {
      const cell = el("span", "m-img-item");
      const img = el("img", "m-image");
      img.src = u; img.loading = "lazy"; img.alt = "[图片]";
      applyImgDims(img, u);
      img.addEventListener("click", () => openImageWithLoader(u, null, img));
      cell.appendChild(img);
      grid.appendChild(cell);
    });
    return grid;
  }
  function basicFileEl(f) {
    const a = el("a", "m-file basic");
    if (f && f.url) { a.href = f.url; a.target = "_blank"; a.rel = "noopener"; }
    if (f?.file_mid) bindAttachment(a, f, f._info?.name || f.name);
    a.textContent = "📄 " + ((f && f.name) || "文件");
    return a;
  }
  function isEmojiOnly(text) {
    if (!text) return false;
    const stripped = text.replace(/\[[^\[\]\n]{1,24}\]/g, "").replace(/:[a-zA-Z_][a-zA-Z0-9_]*/g, "").trim();
    return stripped === "" && /(\[|:)/.test(text);
  }
  function proxyPic(u) {
    if (!u) return "";
    if (u.startsWith("http")) return "/api/proxy?u=" + encodeURIComponent(u);
    return u;
  }

  // ── 图片尺寸预取 ──────────────────────────────────────────
  // <img> 在加载完成前高度是 0，加载后突然变成 max-height(250px) —— 这会把
  // 它下面的所有消息往下推（滚动时看到的“跳变”第二大来源，实测 236~248px）。
  // 渲染前先把这一批消息里的图片用 Image() 预取一遍（走 /api/proxy，本地缓存，
  // 通常几十毫秒），拿到 naturalWidth/Height 后写进 width/height 属性，浏览器
  // 就能在图片到达前按真实宽高比预留空间，加载完成时高度不再变化。
  const IMG_DIMS = boundedCache(4096);        // url -> {w,h} | null
  const IMG_DIM_WAIT = new Map();    // url -> true（预取中）
  function collectImageUrls(items) {
    const out = [];
    (items || []).forEach((m) => {
      (m.images || []).forEach((u) => { if (u) out.push(u); });
    });
    return out;
  }
  function preloadImageDims(items, timeout) {
    const todo = [], seen = new Set();
    collectImageUrls(items).forEach((u) => {
      if (IMG_DIMS.has(u) || IMG_DIM_WAIT.has(u) || seen.has(u)) return;
      seen.add(u); todo.push(u);
    });
    if (!todo.length) return Promise.resolve();
    const cap = todo.slice(0, 48);          // 单批最多预取 48 张，防止整页图片拖慢首屏
    return Promise.all(cap.map((u) => new Promise((res) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        IMG_DIM_WAIT.delete(u);
        res();
      };
      IMG_DIM_WAIT.set(u, true);
      const im = new Image();
      im.onload = () => {
        if (im.naturalWidth && im.naturalHeight) IMG_DIMS.set(u, { w: im.naturalWidth, h: im.naturalHeight });
        finish();
      };
      im.onerror = () => { if (!IMG_DIMS.has(u)) IMG_DIMS.set(u, null); finish(); };
      im.src = u;
      setTimeout(finish, timeout || 800);   // 超时先渲染，迟到的尺寸只对下次渲染生效
    })));
  }
  function applyImgDims(img, u) {
    const d = IMG_DIMS.get(u);
    if (d && d.w && d.h) { img.width = d.w; img.height = d.h; }
    return img;
  }

  // ── 消息渲染 ────────────────────────────────────────────
  function el(tag, cls, html) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (html != null) e.innerHTML = html;
    return e;
  }

  // 引用里的媒体占位：平台只复制了「图片/视频/语音…」这类类型名，没有原文（也就没有缩略图）。
  // 裸文字在灰条里像个无名标签，配个图标才读得出「引用的是一张图片」。
  const Q_MEDIA_ICON = {
    "图片": "🖼", "[图片]": "🖼", "分享图片": "🖼",
    "视频": "🎬", "[视频]": "🎬", "分享视频": "🎬",
    "语音": "🎙", "[语音]": "🎙", "分享语音": "🎙",
    "文件": "📄", "[文件]": "📄", "分享文件": "📄",
    "链接": "🔗", "[链接]": "🔗", "网页链接": "🔗", "分享链接": "🔗",
    "动画表情": "😊", "[动画表情]": "😊", "表情": "😊",
    "位置": "📍", "[位置]": "📍", "名片": "👤", "[名片]": "👤",
    "红包": "🧧", "[红包]": "🧧", "转账": "💰", "[转账]": "💰",
  };

  // 引用回复：目标消息 →「被引用部分」。口径与 backend/quoting.py::quote_source 一致
  // （平台引用媒体消息时只复制类型名，不复制媒体本体；卡片按「微博/链接」）。
  // 后端发送时以库内全文重新拼装，这里只负责预览和「有没有内容可引用」的判断。
  function msgQuoteSource(m) {
    if (!m) return "";
    const kind = m.kind || "normal";
    if (kind === "redpacket") return "红包";
    if (Number(m.media_type) === 15) return "动画表情";
    const byKind = { image: "图片", voice: "语音", file: "文件", video: "视频" };
    if (byKind[kind]) return byKind[kind];
    if (kind === "card" || kind === "minicard") {
      const c = (m.cards && m.cards[0]) || {};
      let isWb = c.kind === "weibo";
      if (!isWb && c.url) {
        try { isWb = /(^|\.)weibo\.(com|cn)$/i.test(new URL(c.url).hostname); } catch (e) {}
      }
      return isWb ? "微博" : "链接";
    }
    const t = String(m.text == null ? "" : m.text);
    if (!t.trim() && m.images && m.images.length) return "图片";
    return t;
  }
  // 预览用：引用内容里的换行/连续空白压成一行，避免把引用条撑高
  function msgQuotePreview(src) {
    return String(src || "").replace(/\s+/g, " ").trim();
  }
  // 引用条的预览文本：目标自己也是引用消息时，显示它的「本层发言」而不是整段嵌套结构
  // （发送时仍然按平台格式复制整段原文，这里只是给人看的）。
  function msgQuotePreviewOf(m) {
    if (!m) return "";
    if (m.quote && String(m.own_text || "").trim()) return msgQuotePreview(m.own_text);
    return msgQuotePreview(msgQuoteSource(m));
  }
  // 引用块：ctx={gid,mid,ts} 供"跳转到原消息"使用；每层带独立跳转按钮
  // 每层结构（与原始文本顺序一致）：更内层的引用（被引用的消息）在上，本层作者+正文在下
  function quoteHtml(q, depth, ctx, basic) {
    if (!q || depth > 5) return "";
    const qid = `${ctx.mid}:${depth}`;
    rememberQuoteObj(qid, q);
    const inner = quoteHtml(q.quote, depth + 1, ctx, basic);
    // 关闭「引用消息解析」：保留官方基础引用块，只去掉作者回查/跳转等增强
    const showAuthor = q.author && !(basic && q.author_inferred);
    const author = showAuthor
      ? `<span class="q-author${(!basic && q.author_inferred) ? " q-inferred" : ""}"` +
        `${(!basic && q.author_inferred) ? ' title="根据历史消息定位到的原消息作者"' : ""}>${esc(q.author)}：</span>`
      : "";
    const qraw = String(q.text || "");
    const mic = Q_MEDIA_ICON[qraw.trim()];
    const body = mic
      ? `<span class="q-media"><span class="q-mi">${mic}</span>${esc(qraw.trim())}</span>`
      : textRichHtml(qraw, null, ctx);
    // 截断状态显式交给后端：qlen 是引用正文的真实长度，qell=1 表示微博自己用「…」截过。
    // 末尾没有省略号也可能已经被我们 300 字/接口 200 字截断 —— 后端按 qlen 判断，不靠猜。
    const qcp = Array.from(String(q.text || ""));   // 码点数组：与后端 Python len() 同口径，emoji 不会多数
    const qtext = qcp.join("");
    const ell = /(?:…|\.\.\.)\s*$/.test(qtext) ? 1 : 0;
    const peek = qtext.replace(/\s+/g, " ").trim().slice(0, 16);
    const who = q.author ? `（${q.author}）` : "";
    const jtitle = `跳转到这一层的原消息${who}：${peek}${qcp.length > 16 ? "…" : ""}`;
    // qtext 给匹配用（最多 300 码点，不 split emoji）；qfull 只在超过 300 时带全文，供缓存键用
    const qattr = qcp.slice(0, 300).join("");
    const qfull = qcp.length > 300 ? qtext : "";
    const jbtn = (!basic && qtext.trim().length >= 4)
      ? `<button type="button" class="q-jump" data-qid="${esc(qid)}" data-qtext="${esc(qattr)}" ` +
        `data-qlen="${qcp.length}" data-qell="${ell}" data-qfull="${esc(qfull)}" ` +
        `data-qts="${ctx.ts}" data-qgid="${ctx.gid}" data-qsrc="${esc(String(ctx.mid))}" ` +
        `title="${esc(jtitle)}" aria-label="${esc(jtitle)}">↩</button>`
      : "";
    return `<div class="quote-block${(mic && !q.author) ? " q-media-only" : ""}` +
      `${q.author_inferred ? " q-resolved" : ""}" data-qid="${esc(qid)}">${inner}` +
      `<div class="q-body">${jbtn}${author}<span class="q-text">${body}</span></div></div>`;
  }

  function avatarEl(name, avatar, id, sizeCls) {
    if (avatar) {
      const img = el("img", sizeCls);
      img.src = avatar; img.alt = name || ""; img.loading = "lazy";
      img.onerror = function () { this.replaceWith(initAvatar(name, id, sizeCls)); };
      return img;
    }
    return initAvatar(name, id, sizeCls);
  }
  function initAvatar(name, id, sizeCls) {
    const d = el("div", sizeCls + " init");
    d.textContent = initials(name);
    d.style.background = colorFor(id);
    return d;
  }

  // 文件卡片：实时消息下载完成前显示「文件接收中…」，避免卡片上只有「分享文件」
  // 或「未命名文件」；下载完成后由 watchFileMessage 原地替换成本函数生成的新卡片。
  //
  // 点击语义（2026-12-09）：文件已经在 media 目录里时，点击 = 用系统默认程序打开
  // 本机文件 —— 再走一次「下载」只会多复制一份到下载目录（实测重复了）；在线文件
  // （未落盘、代理取回）点击 = 先弹「另存为」再下载，不再静默写进默认下载目录。
  // 群聊文件不可信：这些类型点了不能直接「打开」（= 执行），改为另存为。
  function fileOpenUnsafe(name) {
    return /\.(exe|bat|cmd|com|scr|pif|msi|msp|ps1|psm1|vbs|vbe|js|jse|wsf|wsh|hta|lnk|reg|cpl|jar|inf|scf|url)$/i
      .test(String(name || "").trim());
  }
  function fileClickAction(f, viewable, name) {
    if (!f || !f.url) return "";
    const label = String(name || f.name || "");
    if (f.file_mid && S.fileSettings && !/\.(png|jpe?g|gif|webp|bmp|ico|svg|avif|heic|heif|tiff?|mp4|webm|m4v|mov|avi|mkv|flv|wmv|mpe?g|3gp|m2ts)$/i.test(label.trim())) {
      if (fileOpenUnsafe(label) || !/\.[a-z0-9]{1,8}$/i.test(label.trim())) return "save";
      return f.local ? "local" : (S.fileSettings?.click === "open" ? "download-open" : "save");
    }
    // 本地 PDF 交给系统默认程序打开：不经过浏览器，下载软件（IDM 等连 fetch 都截）
    // 没有插手的余地。在线 PDF 才走应用内预览。
    if (viewable) return (f.local && isPdfName(label)) ? "open" : "tab";
    if (!f.local) return "save";
    const n = String(label || "").trim();
    if (!n || n === "未命名文件" || fileOpenUnsafe(n)) return "save";
    return "open";
  }
  function fileClickHint(f, viewable, canSaveAs, name) {
    if (!f || !f.url) return "文件尚未保存到本地";
    const label = String(name || f.name || "");
    const action = fileClickAction(f, viewable, label);
    if (action === "local") return "已下载 · 点击用默认程序打开";
    if (action === "download-open") return "点击下载后用默认程序打开";
    if (action === "tab") {
      // PDF 走应用内预览（openPdfPreview）：提示语跟真实动作对齐
      if (isPdfName(label)) return f.local ? "本地文件 · 点击预览" : "在线获取 · 点击预览";
      return f.local ? "本地文件 · 点击在浏览器中打开" : "在线获取 · 点击在浏览器中打开";
    }
    if (action === "open") return isPdfName(label) ? "本地文件 · 用本机程序打开" : "本地文件 · 点击打开";
    if (f.local) return canSaveAs ? "本地文件 · 点击另存为" : "本地文件 · 点击下载";
    return canSaveAs ? "在线获取 · 点击另存为" : "在线获取 · 点击下载";
  }
  const openingAttachments = new Set();
  function bindAttachment(a, f, name) {
    if (!f.file_mid || !f.url || !S.fileSettings) return false;
    const viewable = fileViewable(name);
    const action = fileClickAction(f, viewable, name);
    if (action === "tab" || action === "open") return false;
    a.title = fileClickHint(f, viewable, typeof window.showSaveFilePicker === "function", name);
    if (viewable) { a.target = "_blank"; a.rel = "noopener"; }
    else a.setAttribute("download", name || "download");
    a.addEventListener("click", (ev) => {
      if (ev.defaultPrevented || ev.button > 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
      ev.preventDefault();
      if (fileClickAction(f, viewable, name) === "save") saveFileAs({...f,name});
      else openAttachment(f);
    });
    return true;
  }
  async function openAttachment(f) {
    const mid = f.file_mid;
    if (openingAttachments.has(mid)) return;
    openingAttachments.add(mid);
    try {
      if (!f.local) toast("正在下载文件…");
      await api("/api/files/open", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({file_mid:mid}),
      });
    } catch (e) {
      toast("打开失败：" + (e?.message || e), 3600);
    } finally {
      openingAttachments.delete(mid);
      if (!f.local) refreshAttachment(mid).catch(() => {});
    }
  }
  async function refreshAttachment(mid) {
    const instance = S.instance;
    const items = (await api("/api/bymids?mids="+encodeURIComponent(mid))).items || [];
    if (instance !== S.instance) return;
    const row = items.find(x => String(x.mid) === String(mid));
    if (row?.file?.local) syncFileReady(row);
    else if (row?.kind === "image" && row.images?.length) {
      const msg = S.items.find(m => String(m.mid) === String(mid));
      if (msg?.file) syncFileBecameImage(msg, row);
    }
  }
  // 本地文件：交给后端用系统默认程序打开。服务只接受本机同源请求，
  // 且只允许 media_root 下的文件。
  async function openLocalFile(f) {
    try {
      await api("/api/files/open", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: f.url }),
      });
    } catch (e) {
      toast("打开失败：" + (e && e.message ? e.message : e), 3600);
    }
  }
  // 在线文件：先选保存位置（Chromium 的文件选择器 = 另存为）再下载；
  // 不支持/被禁用的浏览器退回原来的默认下载，不让操作走进死路。
  async function saveFileAs(f) {
    const name = (f.name && f.name !== "未命名文件") ? f.name : "download";
    const href = new URL(f.url, location.href).href;
    const fallback = () => {
      const a = el("a", "");
      a.href = href;
      a.setAttribute("download", name);
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast(`开始下载：${name}`);
    };
    if (typeof window.showSaveFilePicker !== "function") { fallback(); return; }
    let handle;
    try {
      handle = await window.showSaveFilePicker({ suggestedName: name });
    } catch (e) {
      if (e && e.name === "AbortError") return;   // 用户主动取消
      fallback();
      return;
    }
    try {
      const r = await fetch(href);
      if (!r.ok || !r.body) throw new Error("HTTP " + r.status);
      const w = await handle.createWritable();
      await r.body.pipeTo(w);
      toast(`已保存：${handle.name || name}`, 2200);
    } catch (e) {
      toast("保存失败：" + (e && e.message ? e.message : e), 3600);
    }
  }
  function fileCardEl(f) {
    const a = el("a", "m-file");
    const pending = filePending(f);
    const meta = f._info || null;
    const metaName = meta && meta.name ? meta.name : "";
    const displayName = metaName || f.name;
    const viewable = !pending && fileViewable(displayName);
    const canSaveAs = typeof window.showSaveFilePicker === "function";
    const sizeTxt = fmtBytes((meta && meta.size) || f.size);
    if (pending) {
      a.classList.add("pending");
      a.title = "文件正在下载，完成后自动显示文件名";
    } else if (f.url) {
      a.href = f.url;
      if (bindAttachment(a, f, displayName)) {
        // 桌面端按文件设置处理。
      } else if (viewable) {
        const isPdf = isPdfName(displayName);
        // 已经落盘的 PDF：交给系统默认程序打开（后端 os.startfile），浏览器完全不参与，
        // IDM 这类连 fetch 都截的下载软件也就无从下手。在线 PDF 才走应用内 blob 预览。
        const localOpen = isPdf && f.local;
        if (!localOpen) { a.target = "_blank"; a.rel = "noopener"; }
        if (isPdf) {
          a.title = localOpen
            ? "点击用本机程序打开（不经过浏览器，不会被下载软件接管）"
            : "点击预览（应用内打开，不会被下载软件接管）";
          // 其余点击方式保留原来的链接语义（右键「链接另存为」、拖到文件夹、
          // Cmd/Ctrl+点击开新标签都照旧）。
          a.addEventListener("click", (ev) => {
            if (ev.defaultPrevented || ev.button > 0 || ev.metaKey || ev.ctrlKey
                || ev.shiftKey || ev.altKey) return;
            ev.preventDefault();
            if (localOpen) openLocalFile(f);
            else openPdfPreview(f, displayName);
          });
        }
      } else {
        // download 属性保留：拖到文件夹、右键「链接另存为」仍可复制一份原名文件。
        a.setAttribute("download", displayName || "download");
        const action = fileClickAction(f, viewable, displayName);
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          if (action === "open") openLocalFile(f);
          else saveFileAs(f);
        });
      }
    } else {
      a.classList.add("disabled");
    }
    const ext = pending ? (metaName ? fileExtLabel(metaName) : "FILE") : fileExtLabel(displayName);
    const shownName = pending ? (metaName || "文件接收中…") : displayName;
    const sizePart = sizeTxt ? " · " + sizeTxt : "";
    const hint = pending
      ? (meta ? ("正在下载" + sizePart) : "正在获取文件信息…")
      : fileClickHint(f, viewable, canSaveAs, displayName) + sizePart;
    const unknown = !pending && (!displayName || displayName === "未命名文件");
    const shown = unknown ? "文件（文件名未知）" : shownName;
    const unknownHint = !f.url ? "文件尚未保存到本地"
      : (canSaveAs ? "文件名未知 · 点击另存为" : "文件名未知 · 点击下载");
    const tip = unknown ? (unknownHint + sizePart) : hint;
    // 角标里的扩展名最多 4 个字符（EPUB/XLSX/FILE…）：4 字符时标 x4 收窄字距、
    // 块子按 min-width + padding 自适应宽度，文字不会顶出底色
    const iconText = unknown ? "FILE" : ext;
    const iconCls = "f-icon" + (iconText.length >= 4 ? " x4" : "");
    a.innerHTML = `<span class="${iconCls}">${esc(iconText)}</span>
      <span><div class="f-name">${esc(shown)}</div>
      <div class="f-hint">${esc(tip)}</div></span>`;
    return a;
  }

  // ── PDF 预览（应用内，blob 直开）────────────────────────────────
  // 群聊文件里的 PDF 以前点开就是把 /media/xxx.pdf 交给浏览器导航。响应本身是
  // `Content-Type: application/pdf` + `Content-Disposition: inline`，浏览器本该
  // 内嵌显示；但装了下载软件（IDM 之类会把 PDF 列进「自动接管」类型）时，这一下
  // 会在半路被截成下载 —— 标签页留在空白，或者直接弹下载框。
  // 现在先 fetch 成 Blob，再把 blob: 地址喂给弹窗里的 <iframe>：blob 没有扩展名、
  // 也不产生文档导航，下载软件的浏览器集成没有插手的余地。
  const PDF_MAX_BYTES = 240 * 1024 * 1024;   // 超过就不整包读进内存，退回原始地址
  let pdfView = null;                        // { box, frame, ctrl, objURL, keyFn }
  function isPdfName(name) {
    return /\.pdf$/i.test(String(name || "").trim());
  }
  function pdfViewOpen() {
    return !!(pdfView && pdfView.box && pdfView.box.isConnected);
  }
  function pdfViewClose() {
    if (!pdfView) return;
    const v = pdfView;
    pdfView = null;
    try { if (v.ctrl) v.ctrl.abort(); } catch (e) {}
    try { document.removeEventListener("keydown", v.keyFn, true); } catch (e) {}
    try { v.frame.src = "about:blank"; } catch (e) {}
    try { v.box.remove(); } catch (e) {}
    if (v.objURL) { try { URL.revokeObjectURL(v.objURL); } catch (e) {} }
  }
  function pdfShell(name, sizeTxt) {
    const box = el("div", "");
    box.id = "pdfview";
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.innerHTML =
      `<div class="pv-bar">
        <span class="pv-doc">
          <span class="pv-icon">PDF</span>
          <span class="pv-name">${esc(name)}</span>
          ${sizeTxt ? `<span class="pv-size">${esc(sizeTxt)}</span>` : ""}
        </span>
        <span class="pv-acts">
          <a class="pv-btn" data-act="tab" target="_blank" rel="noopener" aria-disabled="true" title="在新标签打开（blob 地址，下载软件接管不到）">↗ 新标签</a>
          <button type="button" class="pv-btn" data-act="save" title="另存一份到本机">⤓ 下载</button>
          <button type="button" class="pv-btn pv-x" data-act="close" title="关闭 (Esc)" aria-label="关闭">✕</button>
        </span>
      </div>
      <div class="pv-stage">
        <iframe class="pv-frame" title="PDF 预览" referrerpolicy="no-referrer"></iframe>
        <div class="pv-loading">
          <div class="pv-pct">正在载入 PDF…</div>
          <div class="pv-track"><div class="pv-fill"></div></div>
        </div>
        <div class="pv-err hidden"></div>
      </div>`;
    return box;
  }
  async function openPdfPreview(f, name) {
    if (!f || !f.url) return;
    if (pdfViewOpen()) pdfViewClose();       // 连点两张卡片：先收掉旧的
    const title = String(name || f.name || "文件");
    const known = Number((f._info && f._info.size) || f.size || 0) || 0;
    if (known > PDF_MAX_BYTES) {
      toast("文件太大，改用原始地址打开：" + title, 3200);
      window.open(f.url, "_blank", "noopener");
      return;
    }
    const box = pdfShell(title, fmtBytes(known));
    document.body.appendChild(box);
    const frame = box.querySelector(".pv-frame");
    const loading = box.querySelector(".pv-loading");
    const pct = box.querySelector(".pv-pct");
    const fill = box.querySelector(".pv-fill");
    const errBox = box.querySelector(".pv-err");
    const ctrl = typeof AbortController === "function" ? new AbortController() : null;
    const keyFn = (ev) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      ev.stopPropagation();
      pdfViewClose();
    };
    box.addEventListener("click", (ev) => {
      const hit = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
      if (!hit) return;
      const act = hit.getAttribute("data-act");
      const objURL = pdfView && pdfView.objURL;
      // 「新标签」是真实 <a target=_blank>：交给浏览器自己导航，既不吃弹窗拦截也不怕下载软件
      if (act === "tab") return;
      ev.preventDefault();
      if (act === "close") pdfViewClose();
      else if (act === "save" && objURL) {
        const a = el("a", "");
        a.href = objURL;
        a.setAttribute("download", title);
        document.body.appendChild(a);
        a.click();
        a.remove();
      }
    });
    pdfView = { box, frame, ctrl, objURL: "", keyFn };
    document.addEventListener("keydown", keyFn, true);
    const alive = () => !!(pdfView && pdfView.box === box);
    try {
      const r = await fetch(f.url, { cache: "no-store", signal: ctrl ? ctrl.signal : undefined });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const total = Number(r.headers.get("content-length") || 0) || 0;
      const chunks = [];
      let got = 0;
      if (r.body && r.body.getReader) {
        const reader = r.body.getReader();
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          if (!alive()) { try { reader.cancel(); } catch (e) {} return; }
          if (step.value) { chunks.push(step.value); got += step.value.length || 0; }
          if (total) {
            const p = Math.min(100, Math.round((got / total) * 100));
            fill.style.width = p + "%";
            pct.textContent = "正在载入 PDF… " + p + "%";
          } else {
            pct.textContent = "正在载入 PDF… " + fmtBytes(got);
          }
        }
      } else {
        const buf = await r.arrayBuffer();
        chunks.push(new Uint8Array(buf));
      }
      if (!alive()) return;
      const objURL = URL.createObjectURL(new Blob(chunks, { type: "application/pdf" }));
      pdfView.objURL = objURL;
      const tabA = box.querySelector('[data-act="tab"]');
      if (tabA) { tabA.href = objURL; tabA.removeAttribute("aria-disabled"); }
      loading.classList.add("hidden");
      frame.src = objURL;
    } catch (e) {
      if (!alive() || (e && e.name === "AbortError")) return;
      loading.classList.add("hidden");
      errBox.classList.remove("hidden");
      errBox.innerHTML =
        `<div class="pv-err-t">打不开这个 PDF：${esc((e && e.message) || e)}</div>` +
        `<div class="pv-err-d">可以先「下载」到本机再用本机程序打开；用原始地址打开时，装了下载软件的机器可能仍会被接管。</div>` +
        `<a class="pv-btn" href="${esc(f.url)}" target="_blank" rel="noopener">用原始地址打开</a>`;
    }
  }

  function roleHas(ids, sid) {
    const n = Number(sid || 0);
    if (!n || !ids) return false;
    if (Array.isArray(ids)) return ids.some((x) => Number(x) === n);
    if (typeof ids === "object") return Object.prototype.hasOwnProperty.call(ids, String(n));
    return false;
  }

  // ── 微博个人主页卡片（链接是单个数字 uid 的主页时，展示基本资料）──
  const PROF_CARDS = boundedCache(512);     // uid -> {data, promise}（会话缓存；后端另有 7 天磁盘缓存）
  function weiboProfileUid(url) {
    const u = String(url || "").trim();
    let m = /^https?:\/\/(?:(?:www|m)\.)?weibo\.com\/(?:u\/)?(\d{5,20})\/?(?:[?#].*)?$/i.exec(u);
    if (!m) m = /^https?:\/\/(?:(?:www|m)\.)?weibo\.cn\/u\/(\d{5,20})\/?(?:[?#].*)?$/i.exec(u);
    return m ? m[1] : "";
  }
  function pcCount(n) {
    n = Number(n) || 0;
    if (n >= 100000000) return (n / 100000000).toFixed(1).replace(/\.0$/, "") + "亿";
    if (n >= 10000) return (n / 10000).toFixed(1).replace(/\.0$/, "") + "万";
    return String(n);
  }
  // 视频时长：59 → "0:59"；3661 → "1:01:01"
  function biliDurText(sec) {
    const n = Math.floor(Number(sec) || 0);
    if (n <= 0) return "";
    const h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    return (h ? h + ":" + pad(m) : String(m)) + ":" + pad(s);
  }
  function profileCardEl(card, uid) {
    const url = shareHttpsUrl(String((card && card.url) || ("https://weibo.com/u/" + uid)));
    const a = el("a", "m-profile-card");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.title = "微博个人主页：" + url;
    a.innerHTML = `<span class="pc-av pc-loading"></span>` +
      `<span class="pc-main"><span class="pc-name">微博个人主页</span>` +
      `<span class="pc-desc">UID ${esc(uid)}</span>` +
      `<span class="pc-meta">正在读取资料…</span></span>` +
      `<span class="pc-go">查看主页 ›</span>`;
    const fill = (d) => {
      const meta = a.querySelector(".pc-meta");
      if (!d || !d.ok) {
        a.classList.add("pc-failed");
        if (meta) meta.textContent = "点击打开微博主页";
        return;
      }
      const av = a.querySelector(".pc-av");
      if (av && d.avatar) {
        av.classList.remove("pc-loading");
        av.innerHTML = `<img src="${esc(proxyPic(d.avatar))}" alt="">`;
      }
      const nm = a.querySelector(".pc-name");
      if (nm) {
        nm.innerHTML = esc(d.name || ("UID " + uid)) +
          (d.verified ? `<span class="pc-v" title="${esc(d.verified_reason || "微博认证")}">V</span>` : "");
      }
      const desc = a.querySelector(".pc-desc");
      if (desc) desc.textContent = d.desc || (d.location ? d.location : "微博个人主页");
      if (meta) {
        meta.textContent = `粉丝 ${pcCount(d.followers)} · 微博 ${pcCount(d.statuses)}` +
          (d.location ? " · " + d.location : "");
      }
      if (d.profile_url) a.href = shareHttpsUrl(d.profile_url);
    };
    const hit = PROF_CARDS.get(uid);
    if (hit && hit.data) fill(hit.data);
    else {
      const p = (hit && hit.promise) ||
        api(`/api/profile-card?uid=${encodeURIComponent(uid)}`).catch(() => ({ ok: false }));
      if (!hit) PROF_CARDS.set(uid, { data: null, promise: p });
      p.then((d) => { PROF_CARDS.set(uid, { data: d, promise: null }); fill(d); });
    }
    return a;
  }

  // 图片网格（普通图片消息 / 文件消息里的图片共用）
  function imagesGridEl(m) {
    const grid = el("div", "m-images");
    const liveV = (m.live && m.live.video && m.images.length === 1) ? m.live.video : null;
    m.images.forEach((u, imgIdx) => {
      const cell = el("span", "m-img-item");
      const img = el("img", "m-image" + (m.kind === "image" ? "" : " emoji-pic"));
      img.src = u; img.loading = "lazy"; img.alt = "[图片]";
      applyImgDims(img, u);            // 预留真实宽高比，加载完成时不再撑高
      if (liveV) img.dataset.live = liveV;
      img.addEventListener("click", () => openImageWithLoader(u, liveV, img));
      cell.appendChild(img);
      // 表情（mt15 动画表情 / mt9 t.cn 表情包）收藏进「表情包」库：只存 pid，
      // 不下载、不重新上传；普通图片（mt1）仍收藏到本机图片收藏。
      const mtype = Number(m.media_type);
      const stickerable = !m.recalled && (mtype === 15 || mtype === 9);
      const favoritable = !m.recalled && m.kind === "image" && mtype === 1;
      if (m.mid != null && (stickerable || favoritable) && cpVisible() && !SC_STATIC) {
        const fb = el("button", "m-fav-btn");
        fb.type = "button";
        fb.textContent = "☆";
        fb.title = stickerable ? "收藏这个表情到「我的收藏」" : "收藏这张图片到「我的收藏」";
        fb.setAttribute("aria-label", fb.title);
        fb.addEventListener("click", (ev) => {
          ev.preventDefault(); ev.stopPropagation();
          if (stickerable) cpStickerFromMessage(m, imgIdx, fb);
          else cpFavFromMessage(m, imgIdx, fb);
        });
        cell.appendChild(fb);
      }
      grid.appendChild(cell);
    });
    if (liveV) attachLive(grid, liveV);
    return grid;
  }

  function mkRawViewBtn(m, cls) {
    const b = el("button", cls || "m-raw-btn");
    b.type = "button";
    b.dataset.mid = String(m.mid || "");
    b.dataset.gid = String(m.gid || 0);
    const t = "查看这条消息的原始原文与原始 JSON";
    b.title = t;
    b.setAttribute("aria-label", t);
    b.innerHTML = '<span class="mq-ico" aria-hidden="true">≡</span><span>原文</span>';
    b.addEventListener("click", (ev) => {
      ev.preventDefault(); ev.stopPropagation();
      if (typeof openRawDialog === "function") openRawDialog(m);
    });
    return b;
  }
  function cardHeading(bd, c, extras, title) {
    const badge = '<span class="c-badge' + (bd.cls ? " "+bd.cls : "") + '">' + esc(bd.text) + '</span>';
    if (!bd.isWb && !bd.isSearch && title) {
      return '<div class="c-top">' + badge +
        '<span class="c-title c-link-title">' + esc(title) + '</span></div>' +
        (extras ? '<div class="c-link-meta">' + extras + '</div>' : "");
    }
    if (bd.isSearch) {
      const q = c.query || c.title || "";
      return '<div class="c-top">' + badge +
        (q ? '<span class="c-title c-search-q">' + esc(q) + '</span>' : "") + '</div>';
    }
    return '<div class="c-top">' + badge + extras + '</div>' +
      (title ? '<div class="c-title">' + esc(title) + '</div>' : "");
  }
  function basicCardEl(c) {
    const curl = c && c.url ? shareHttpsUrl(c.url) : "";
    const a = el("a", "m-card basic");
    if (curl) { a.href = curl; a.target = "_blank"; a.rel = "noopener"; }
    let host = "";
    try { host = curl ? new URL(curl).hostname : ""; } catch (e) {}
    const bd = cardBadge(c || {}, host);
    if (bd.isSearch) a.classList.add("searchcard");
    const title = c && c.title && c.title !== host ? c.title : "";
    const desc = c && c.desc ? shortTextExcerpt(c.desc, 120) : "";
    const extra = c && (c.account || c.author) ? `<span class="c-byline">${esc(c.account || c.author)}</span>` : "";
    a.innerHTML = `<div class="c-main">${cardHeading(bd,c,extra,title)}` +
      `${desc ? `<div class="c-desc">${esc(desc)}</div>` : ""}` +
      `${host ? `<div class="c-url">${esc(host)}</div>` : ""}</div>`;
    return a;
  }
  function renderMsg(m, groupFirst, isTarget) {
    const reuse = windowReuse?.get(m);
    if (reuse && reuse.dataset.gfirst === (groupFirst ? "1":"0")) {
      reuse.classList.remove("seen-boundary", "seen-boundary-cont");
      reuse.style.removeProperty("margin-top");
      return reuse;
    }
    rememberLinks(m);   // 正文链接 → 平台记忆（B 站 / 小红书标签要用）
    const daySet = groupFirst === undefined;
    const wrap = el("div", "msg" + (groupFirst ? "" : " grouped") + (isTarget ? " target" : ""));
    wrap.dataset.mid = m.mid;
    wrap.dataset.gid = String(m.gid || 0);   // 表态更新按群校验，避免串栏/串群覆盖
    wrap.dataset.ts = String(m.ts || 0);   // 双栏折叠汇总条定位需要
    if (m.history_only) wrap.dataset.hist = "1";   // 历史补录：不算未读 / 不参与胶囊与定位
    // 悬浮头像用：连发消息只有第一条有头像 → 记住是否组首、发件人信息
    wrap.dataset.gfirst = groupFirst === undefined ? "0" : (groupFirst ? "1" : "0");
    wrap.dataset.sname = m.sender_name || "";
    wrap.dataset.sid = String(m.sender_id || 0);
    wrap.dataset.savatar = m.avatar || "";
    wrap.dataset.kind = m.kind || "normal";   // 供双栏「重新署名」判断：图片/视频/文件高度不稳，不参与间距判定
    wrap.__msg = m;             // 「原文」查看 / 精简摘要取原始字段
    const recalledSys = recalledAsSystem(m);
    const sysNode = m.kind === "system" || m.kind === "recall" || m.kind === "redpacket" || recalledSys;
    let pcat = recalledSys ? "recall" : presentCategory(m);
    // 黑名单按发言人覆盖（撤回通知也跟随黑名单：blkEffectiveMode 里只豁免系统 / 红包）
    const blkMode = (!SC_STATIC && typeof blkEffectiveMode === "function")
      ? (blkEffectiveMode(m) || "") : "";
    if (blkMode) pcat = "blk:" + blkMode + ":" + String(m.sender_id || 0);
    wrap.dataset.pcat = pcat;
    if (blkMode) wrap.dataset.blk = blkMode;
    const pTier = presentTreat(pcat);
    const gidKey = String(m.gid || 0);
    const gInfo = (typeof groupById === "function" && gidKey) ? groupById(gidKey) : null;
    const ownerId = S.owners[gidKey] || (gInfo && gInfo.owner_id) || 0;
    const isOwner = !!ownerId && Number(m.sender_id) === Number(ownerId);
    const isGuest = !isOwner && roleHas(S.guests[gidKey], m.sender_id);

    if (sysNode) {
      wrap.className = "msg-system" + (isTarget ? " target" : "") + (recalledSys ? " recall-replaced" : "");
      wrap.dataset.sname = m.sender_name || "";
      wrap.dataset.sid = String(m.sender_id || 0);
      wrap.dataset.savatar = m.avatar || "";
      const inner = el("div", "sys-inner");
      const sysOpt = presentOpt("systemTemplate");
      const sysRaw = pTier === "raw"
        || (sysOpt === "raw" && (m.kind === "system" || m.kind === "recall") && !recalledSys);
      let txt;
      if (recalledSys) {
        const who = String(m.recalled_by || "").trim();
        txt = textRichHtml(who ? `${who} 撤回了一条消息` : "撤回了一条消息", null, m);
      }
      else if (m.kind === "recall") {
        const fb = String(m.sender_name || "").trim() ? `${String(m.sender_name).trim()} 撤回了一条消息` : "撤回了一条消息";
        const rawNote = rawTextOf(m) || m.system_text || m.text || fb;
        txt = sysRaw ? plainTextHtml(rawNote) : textRichHtml(m.system_text || m.text || fb, null, m);
      }
      else if (m.kind === "redpacket") {
        if (pTier === "raw") txt = plainTextHtml(rawTextOf(m) || m.text || "红包消息");
        else {
          const who = String(m.sender_name || "").trim();
          txt = who ? `🧧 ${esc(who)} 发了一个红包` : "🧧 红包消息";
        }
      }
      else if (sysRaw) txt = plainTextHtml(rawTextOf(m) || m.system_text || m.text || m.msg_type_name);
      else {
        const tmpl = m.system_template || m.template || "";
        const tdat = m.system_data || m.template_data || null;
        if (tmpl && tdat && (sysOpt === "official" || sysOpt === "enhanced")) {
          txt = officialTemplateHtml(tmpl, tdat, m);
          if (sysOpt === "enhanced") txt = `<span class="sys-official">${txt}</span>`;
        } else {
          txt = textRichHtml(m.system_text || m.text || m.msg_type_name, null, m);
        }
      }
      // 系统通知里的可点链接（如防诈提醒的「查看案例」）——仅「优化」档额外兜底；
      // 官方档的模板链接已由官方模板渲染出来。
      if (!sysRaw && sysOpt === "enhanced" && !(m.system_template && m.system_data)
          && m.system_link && m.system_link.url) {
        const label = esc(m.system_link.text || "");
        if (label && txt.includes(label)) {
          txt = txt.replace(label,
            `<a href="${esc(m.system_link.url)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
        }
      }
      inner.innerHTML = txt;
      // 撤回通知：可查看被撤回消息的存档内容
      if (m.kind === "recall" && m.recall_mids && m.recall_mids.length) {
        const btn = el("span", "recall-btn");
        btn.dataset.mids = m.recall_mids.join(",");
        btn.textContent = m.recall_mids.length > 1 ? `查看被撤回的 ${m.recall_mids.length} 条消息` : "查看被撤回的消息";
        inner.appendChild(btn);
      }
      // 344 历史撤回通知：抓取时原文就已经被服务端替换成这条通知，
      // **它就是那条被撤回的消息**（raw 里不带原消息 id，也没有别的消息可关联）。
      // 所以直接给它自己打「已撤回」标记，不再去找"被撤回的是哪一条"。
      // 文案同时去掉重复的「撤回」动词：「已撤回」+「某群友 的一条消息」。
      if (m.kind === "recall" && m.recall_self) {
        txt = txt.replace(/撤回了一条(成员)?消息/, "的一条$1消息");
        inner.innerHTML = txt;
        const tg = el("span", "recalled-tag self");
        tg.textContent = "已撤回";
        tg.title = "这条通知就是被撤回的那条消息：原文在服务端已被替换，本地没有抓到内容";
        inner.insertBefore(tg, inner.firstChild);
        wrap.classList.add("recalled-self");
      }
      wrap.appendChild(inner);
      wrap.appendChild(el("span", "m-ptime", fmtTimeSec(m.ts)));
      if (String(rawTextOf(m) || "").trim()) wrap.appendChild(mkRawViewBtn(m, "sys-raw-btn"));
      if (m.kind === "system" && Number(m.sender_id) === FRAUD_SENDER_ID
          && FRAUD_RE.test(String(m.system_text || m.text || ""))) {
        wrap.dataset.hideable = "antifraud";
      }
      return wrap;
    }

    if (isOwner) {
      wrap.dataset.owner = "1";
      if (presentEnh("ownerBubble")) wrap.classList.add("owner");
    }
    else if (isGuest) wrap.classList.add("guest");
    wrap.appendChild(el("span", "m-ptime", fmtTimeSec(m.ts)));

    // 头像：组首头像统一由 .msg-run > .run-av 提供（在滚动内容里、能 sticky 吸顶），
    // 消息内只留 36px 空位。**双栏以前还渲染一份内联头像**，静止时与 .run-av 像素级重合，
    // 一旦开始吸顶，内联那份跟着消息往上滚 → 同时看到两个头像（用户 2026-11-03 报），已去掉。
    const avWrap = el("div", "m-avatar-wrap");
    avWrap.appendChild(el("div", "m-avatar-placeholder"));
    wrap.appendChild(avWrap);

    const body = el("div", "m-body");
    if (groupFirst) body.appendChild(msgHeadEl(m, m.sender_id, m.sender_name, m.ts, m.gid));

    // 「原文」档位（系统类/红包类/问候类或黑名单原文）：直接展示接口原始正文，不做任何加工
    if (pcat && pTier === "raw") {
      const tdiv = el("div", "m-text prc-raw-text", plainTextHtml(rawTextOf(m)));
      body.appendChild(tdiv);
      wrap.classList.add("prc-raw-only");
      wrap.appendChild(body);
      if (m.recalled) {
        wrap.classList.add("recalled");
        wrap.appendChild(recalledTagEl(m.recalled_by || ""));
      }
      return wrap;
    }

    const mediaMode = presentOpt("mediaCards");
    const linkMode = presentOpt("linkCards");
    const quoteMode = presentOpt("quoteParse");
    const mediaKind = ["image", "video", "voice", "file"].indexOf(m.kind) >= 0;
    // 媒体卡片化「原文」：不显示任何图片/视频/语音/文件，只显示接口原始文字
    if (mediaMode === "raw" && mediaKind) {
      const fallback = m.kind === "image" ? "[图片]" : m.kind === "video" ? "[视频]" : m.kind === "voice" ? "[语音]" : "[文件]";
      const tdiv = el("div", "m-text prc-raw-text", plainTextHtml(rawTextOf(m) || m.text || fallback));
      body.appendChild(tdiv);
      wrap.classList.add("prc-raw-only");
      wrap.appendChild(body);
      if (m.recalled) {
        wrap.classList.add("recalled");
        wrap.appendChild(recalledTagEl(m.recalled_by || ""));
      }
      return wrap;
    }

    const cardsExist = (m.kind === "card" || m.kind === "minicard") && m.cards && m.cards.length;
    const cardMeaningful = (c) => !!(c && (c.kind === "weibo" || c.kind === "search" || c.title
      || c.desc || c.pic || (c.pics && c.pics.length) || c.rt || (c.video && c.video.play)));
    const willShowCards = cardsExist && linkMode !== "raw"
      && (linkMode === "enhanced" || m.cards.some(cardMeaningful));
    // 纯链接消息已在下方以卡片/官方「网页链接」呈现，避免重复展示裸 URL
    let text;
    if (m.quote && quoteMode !== "enhanced") text = rawTextOf(m) || m.text || "";
    else text = m.own_text != null ? m.own_text : m.text;
    const hasLinkFallback = linkMode === "enhanced" && m.kind === "normal"
      && !cardsExist && !!(m.links && m.links.length);
    if (cardsExist && text && /^\s*https?:\/\/\S+\s*$/.test(text)) {
      if (linkMode === "enhanced" || (linkMode === "official" && willShowCards)) text = "";
    }
    if (hasLinkFallback && text && /^\s*https?:\/\/\S+\s*$/.test(text)) {
      const pu = /^https?:\/\/\S+$/i.test(String(text).trim()) ? weiboProfileUid(String(text).trim()) : "";
      if (!pu) text = "";
    }
    // 动画表情（media_type=15）：表情图已在下方单独渲染，"[动画表情]"占位文本不再重复显示
    if (m.media_type === 15 && m.images && m.images.length && mediaMode !== "raw" && text.trim() === "[动画表情]") {
      text = "";
    }
    const textShown = !!(text && text.trim())
      && (m.kind === "normal" || m.kind === "card" || m.kind === "minicard");

    // 引用块：只有「优化」档拆成结构化引用块并做作者回查/跳转；
    // 原文/官方档都直接显示接口全文（官方网页版本身不拆引用块）。
    // 正文 + 链接卡片也放进同一个气泡（与引用回复里气泡内「正文—分隔线—卡片」一致）：
    // 卡片独立在气泡外时看着像另一条消息；一条消息有多个链接时卡片会在气泡内依次向下叠放。
    let bubble = null;
    if (m.quote && quoteMode === "enhanced") {
      bubble = el("div", "m-bubble");
      bubble.insertAdjacentHTML("beforeend", quoteHtml(m.quote, 0, m, false));
      body.appendChild(bubble);
    } else if (textShown && (willShowCards || hasLinkFallback)) {
      bubble = el("div", "m-bubble has-card" + (hasLinkFallback ? " has-link" : ""));
      body.appendChild(bubble);
    }
    // 引用消息的所有内容都进同一个气泡：只把文字放进去、卡片/图片留在外面时，
    // 引用块和正文分属两个视觉块，读者会当成两条消息（用户 2026-11-23 报
    // 「引用了图片 + 正文是一条链接」看不出引用关系）。
    const pbody = bubble || body;   // 消息正文容器（有气泡时是气泡内部）

    if (textShown) {
      const emojiOnly = presentOpt("textEnhance") !== "raw" && isEmojiOnly(text);
      const tdiv = el("div", "m-text", textRichHtml(text, { big: false }, m));
      if (emojiOnly) wrap.classList.add("emoji-only"), tdiv.innerHTML = textRichHtml(text, { big: true }, m);
      pbody.appendChild(tdiv);
    }

    // 图片（官方=基础图片外观；优化=实况/收藏等增强；原文已在上面提前返回）
    if (m.images && m.images.length && mediaMode !== "raw") {
      pbody.appendChild(mediaMode === "enhanced" ? imagesGridEl(m) : basicImagesEl(m));
    }

    // 文件
    if (m.kind === "file" && m.file) {
      if (mediaMode === "enhanced") {
        pbody.appendChild(fileCardEl(m.file));
        watchFileMessage(m);
      } else {
        pbody.appendChild(basicFileEl(m.file));
      }
    }

    // 链接卡片：原文=不显示卡片只留裸链接；官方=基础卡片（无附图/视频/原博/资料卡/联网补全）或「网页链接」；
    // 优化=完整增强卡片。
    if (cardsExist && linkMode !== "raw") {
      if (linkMode === "official") {
        m.cards.slice(0, 8).forEach((c) => { if (cardMeaningful(c)) pbody.appendChild(basicCardEl(c)); });
      } else {
      m.cards.slice(0, 8).forEach((c) => {
        const puid = weiboProfileUid(c && c.url);      // 微博个人主页链接：换资料卡
        if (puid) { pbody.appendChild(profileCardEl(c, puid)); return; }
        const curl = c.url ? shareHttpsUrl(c.url) : "";
        const a = cardElFor(c, curl);
        const cardPics = (c.pics || []).filter((p) => p && p.thumb);
        if (cardPics.length) a.classList.add("has-pics");
        const pic = (!cardPics.length && c.pic)
          ? `<img class="c-pic" src="${esc(proxyPic(c.pic))}" loading="lazy" onerror="this.style.display='none'">` : "";
        let host = "";
        try { host = curl ? new URL(curl).hostname : ""; } catch (e) {}
        const bd = cardBadge(c, host);
        const isWb = bd.isWb, isWx = bd.isWx, isSearch = bd.isSearch;
        const byline = c.account || c.author || "";
        const byUrl = byline ? weiboUserUrl(byline, c.author_uid, c.author_url, isWb) : "";
        const bylineHtml = byline
          ? (byUrl
              ? `<span class="c-byline c-user-link" role="link" tabindex="0" data-profile-url="${esc(byUrl)}" title="打开主页">${esc(byline)}</span>`
              : `<span class="c-byline">${esc(byline)}</span>`)
          : "";
        // 博文发布时间：只有微博卡片能拿到（库内 status.created_at / 联网补全），解析不出不显示
        const pub = isWb ? pubTimeText(c.created) : "";
        // 微博文章卡片要露出标题（微博博文卡片没有独立标题，正文就是博文）
        const headTitle = c.kind === "article" ? (c.title || "")
          : (!isWb && c.title !== byline ? c.title : "");
        a.innerHTML = `<div class="c-main">
            ${cardHeading(bd,c,bylineHtml + (pub ? `<span class="c-time">${esc(pub)}</span>` : ""),
              headTitle)}
            ${c.desc && !(c.rt && c.desc.trim() === "转发微博") ? `<div class="c-desc">${textRichHtml(c.desc, { noLinks: true, links: c.links, noMention: !isWb }, m)}</div>` : ""}
            ${picsHTML(cardPics)}
            ${rtHTML(c.rt)}
            ${host ? `<div class="c-url">${esc(host)}</div>` : ""}
          </div>${pic}`;
        if (isWb) decorateWeiboLinks(a);
        bindThumbs(a);
        attachPostVideos(a, c, c, m);
        bindOriginalLink(a);
        pbody.appendChild(a);
        if (!SC_STATIC && !isSearch) {      // 卡片是静态快照/搜索卡片：不做链接预览/视频探测，避免无谓请求与 DOM 变动
          enhanceCard(a, c, isWb, m);
          probeRtVideos(a);
        }
      });
      }
    }

    // 纯链接文本在「优化」档下补链接卡片（官方档已在正文中显示「网页链接」）。
    // 一条消息里可能有多个链接：按正文出现顺序排，每个链接一张卡片，依次叠在气泡里。
    if (hasLinkFallback) {
      const only = String(m.own_text != null ? m.own_text : m.text || "").trim();
      const lks = msgLinkList(m);
      lks.forEach((lk) => {
        const longU = lk.l || lk.u;
        // 卡面只呈现「链接本身解析出来的内容」：标题/摘要/配图都等 enhanceCard 走 /api/linkpreview 补，
        // 不能拿原消息正文当标题——正文已在上方气泡里，重复一遍既冗余，又把转发语误当成链接标题。
        const curl = shareHttpsUrl(longU);
        const isOnlyOne = lks.length === 1 && /^https?:\/\/\S+$/i.test(only);
        const puid = isOnlyOne ? weiboProfileUid(curl) : "";
        if (puid) { pbody.appendChild(profileCardEl({ url: only }, puid)); return; }
        const c = { url: longU, title: "", desc: "", platform: lk.p || "" };
        const a = cardElFor(c, curl);
        let host = "";
        try { host = new URL(curl).hostname; } catch (e) {}
        const bd = cardBadge(c, host);
        a.innerHTML = `<div class="c-main"><div class="c-top"><span class="c-badge${bd.cls ? " " + bd.cls : ""}">${esc(bd.text)}</span></div>` +
          `${host ? `<div class="c-url">${esc(host)}</div>` : ""}</div>`;
        pbody.appendChild(a);
        if (!SC_STATIC) enhanceCard(a, c, false, m);
      });
    }

    // 视频 / 链接分享
    if (m.kind === "video") {
      const v = m.video || {};
      if (mediaMode !== "enhanced") {
        if (v.play) {
          const vd = el("video", "m-video-basic");
          vd.controls = true; vd.preload = "none";
          if (v.cover) vd.poster = proxyPic(v.cover);
          vd.src = v.play;
          pbody.appendChild(vd);
        } else if (v.href) pbody.appendChild(linkShareCard(v));
        else pbody.appendChild(el("div", "m-video-note", "🎬 视频（未保存到本地，可在微博客户端查看）"));
      }
      else if (v.play) pbody.appendChild(videoCard(m, v));
      else if (v.href) pbody.appendChild(linkShareCard(v));
      else pbody.appendChild(el("div", "m-video-note", "🎬 视频（未保存到本地，可在微博客户端查看）"));
    }

    // 语音消息（media_type=4）
    if (m.kind === "voice" && m.voice) {
      if (mediaMode !== "enhanced") {
        const v = m.voice || {};
        if (v.play) {
          const au = el("audio", "m-voice-basic");
          au.controls = true; au.preload = "none"; au.src = v.play;
          pbody.appendChild(au);
        } else pbody.appendChild(el("div", "m-video-note", "🎤 语音（未保存，可在微博客户端收听）"));
      } else pbody.appendChild(voiceCard(m));
    }

    // 表态（态度/点赞）chips（覆盖按 gid+mid 取，空数组=明确清除）
    const atts = attitudeFor(m);
    if (atts && atts.length) {
      const d = el("div", "m-atts");
      d.innerHTML = atts.slice(0, 12).map((a) => attChipHtml(a, m.gid, m.mid)).join("");
      body.appendChild(d);
    }

    // 低信息量消息标记（渲染后由 applyCompaction 统一折叠/精简）
    if (m.kind === "normal" && !m.quote && !(m.images && m.images.length)
        && !(m.cards && m.cards.length) && !m.file) {
      const ot = m.own_text != null ? String(m.own_text) : "";
      if (m.media_type === 0 && isGreeting(ot)) {
        wrap.dataset.compact = "greet";
      } else if (ot) {
        const rp = RP_THANKS_RE.exec(ot.trim());
        if (rp) {
          wrap.dataset.compact = "rp";
          wrap.dataset.compactLabel = `抢到了 ${rp[2]} 的 ${rp[1]} 元红包`;
        }
      }
    }

    if (m.recalled) {
      wrap.classList.add("recalled");
      wrap.appendChild(recalledTagEl(m.recalled_by || ""));   // 绝对定位：右上角精确时间正下方
    }

    wrap.appendChild(body);

    // 悬停操作（右上角，精确时间左侧）：引用 + 撤回。.msg 本身是相对定位；
    // 分享挑选模式（body.pick-mode）和不可发送时由 CSS 隐藏，避免抢点击。
    // 撤回只给自己的消息：微博只允许撤回自己发的（own_uid 来自 /api/send/info）。
    // 平台没有本地时间门槛——普通成员超过 3 分钟由服务端拒绝，群主实测更早也能撤。
    if (!m.recalled) {
      const acts = el("div", "m-acts");
      if (isOwnMessage(m)) {
        const rcb = el("button", "m-recall-btn");
        rcb.type = "button";
        rcb.dataset.mid = String(m.mid);
        rcb.dataset.gid = String(m.gid || 0);
        const rt = "撤回这条消息（群里显示「撤回了一条消息」，本地仍保留原文）";
        rcb.title = rt;
        rcb.setAttribute("aria-label", rt);
        rcb.innerHTML = '<span class="mq-ico" aria-hidden="true">↶</span><span>撤回</span>';
        acts.appendChild(rcb);
      }
      // 表情消息（mt15 动画表情 / mt9 t.cn 表情包）：一键「同款」直接复用 pid，
      // 不收藏、不下载、不重新上传。
      const sType = Number(m.media_type);
      if (m.mid != null && (sType === 15 || sType === 9) && cpVisible() && !SC_STATIC) {
        const sb = el("button", "m-sticker-btn");
        sb.type = "button";
        sb.dataset.mid = String(m.mid);
        sb.dataset.gid = String(m.gid || 0);
        const st = "把这张表情原样再发一次（复用图片 ID，不重新上传）";
        sb.title = st;
        sb.setAttribute("aria-label", st);
        sb.innerHTML = '<span class="mq-ico" aria-hidden="true">↻</span><span>同款</span>';
        acts.appendChild(sb);
      }
      const qsrc = msgQuoteSource(m);
      if (String(qsrc || "").trim()) {
        const peekAll = msgQuotePreviewOf(m);
        const who = String(m.sender_name || "").trim();
        const title = `引用${who ? " " + who : ""}的这条消息：${peekAll.slice(0, 18)}${peekAll.length > 18 ? "…" : ""}`;
        const qb = el("button", "m-quote-btn");
        qb.type = "button";
        qb.dataset.mid = String(m.mid);
        qb.title = title;
        qb.setAttribute("aria-label", title);
        qb.innerHTML = '<span class="mq-ico" aria-hidden="true">↩</span><span>引用</span>';
        acts.appendChild(qb);
      }
      if (String(rawTextOf(m) || "").trim()) acts.appendChild(mkRawViewBtn(m));
      // 表态：从来没被表态过的消息也需要入口（点开官方表情表选择，值固定）
      const ab = el("button", "m-att-btn");
      ab.type = "button";
      ab.dataset.mid = String(m.mid);
      ab.dataset.gid = String(m.gid || 0);
      ab.title = "对本条消息表态（表情取值来自微博官方表态表）";
      ab.setAttribute("aria-label", ab.title);
      ab.innerHTML = '<span class="mq-ico" aria-hidden="true">☺</span><span>表态</span>';
      acts.appendChild(ab);
      if (acts.children.length) wrap.appendChild(acts);
    }
    scheduleQuoteResolve();
    return wrap;
  }

  // 自己的消息（撤回入口只在自家消息上出现）
  function isOwnMessage(m) {
    const own = Number((S.send || {}).own_uid || 0);
    return !!own && !!m && Number(m.sender_id) === own;
  }

  // 被撤回消息：弱化显示 + "已撤回"标记
  function recalledTagEl(who) {
    const tg = el("span", "recalled-tag");
    tg.textContent = "已撤回";
    tg.title = who ? `已被 ${who} 撤回（本地保留了原文）` : "已被撤回（本地保留了原文）";
    return tg;
  }
  function markRecalledNode(mid, who) {
    const node = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(mid))}"]`);
    if (!node) return;
    node.classList.add("recalled");
    // 已撤回的消息不能再引用/表态：远端撤回也要把悬停操作收掉，
    // 否则按钮还在、点了才提示「不能引用」（本机撤回原本就走这里）。
    node.querySelectorAll(".m-acts").forEach((n) => n.remove());
    let tg = node.querySelector(".recalled-tag");
    if (!tg) {
      tg = recalledTagEl(who);
      node.appendChild(tg);   // 绝对定位：右上角精确时间正下方
    } else if (who) {
      tg.title = `已被 ${who} 撤回（本地保留了原文）`;
    }
  }
  // 331 撤回到达时同步改内存与各群缓存：只在 DOM 上打标不够——目标消息不在视口
  //（在别的群/上下文模式/断线补齐后）时 markRecalledNode 找不到节点，切群缓存恢复
  // 或重新渲染后「已撤回」标签就丢了，看起来像撤回通知没关联到消息。
  function markRecalledData(mid, who) {
    const ms = String(mid);
    let hit = false;
    const apply = (arr) => {
      if (!Array.isArray(arr)) return;
      for (const m of arr) {
        if (m && String(m.mid) === ms) {
          m.recalled = true;
          if (who) m.recalled_by = who;
          hit = true;
        }
      }
    };
    apply(S.items);
    for (const k in S.groupCache) {
      const c = S.groupCache[k];
      if (c && c.items !== S.items) apply(c.items);
    }
    return hit;
  }

  // 博文配图缩略图：经本地代理按需加载（浏览到才加载，不预存/不落媒体库），点击开大图灯箱
  // 卡片配图的实况视频地址（后端给的是 {video: "/api/video?u=…"}；也兼容直接给字符串）
  function picLiveUrl(p) {
    const lv = p && p.live;
    return (lv && (typeof lv === "string" ? lv : lv.video)) || "";
  }
  function picsHTML(list) {
    if (!list || !list.length) return "";
    return `<div class="c-pics">` + list.map((p) => {
      const lv = picLiveUrl(p);
      const img = `<img class="c-thumb" src="${esc(proxyPic(p.thumb))}" data-large="${esc(proxyPic(p.large || p.thumb))}"${lv ? ` data-live="${esc(lv)}"` : ""} loading="lazy" decoding="async" alt="[图片]">`;
      // 实况照片（Live Photo）：缩略图左下角挂「◉ 实况」小标，点开灯箱直接播实况视频
      return lv ? `<span class="c-live-pic">${img}<i class="c-live-tag">◉ 实况</i></span>` : img;
    }).join("") + `</div>`;
  }

  // 微博用户名 → 个人主页链接（优先后端给的 author_url/author_uid，缺省用微博昵称路由 /n/<name>）
  function weiboUserUrl(name, uid, url, allowName) {
    let u = String(url || "").trim();
    if (!u && uid && /^\d{5,20}$/.test(String(uid).trim())) u = "https://weibo.com/u/" + String(uid).trim();
    if (!u && allowName !== false && name) u = "https://weibo.com/n/" + encodeURIComponent(String(name).trim());
    if (!u || !/^https?:\/\//i.test(u)) return "";
    try {
      const h = new URL(u).hostname.toLowerCase();
      if (!/(^|\.)weibo\.(com|cn)$/.test(h)) return "";
    } catch (e) { return ""; }
    return shareHttpsUrl(u);
  }
  function cardUserSpan(name, uid, url, cls, allowName, prefix) {
    const nm = String(name || "").trim();
    if (!nm) return "";
    const pu = weiboUserUrl(nm, uid, url, allowName);
    const c = (cls ? cls + " " : "") + (pu ? "c-user-link" : "");
    const at = prefix || "";
    if (!pu) return `<span class="${esc(cls || "")}">${esc(at + nm)}</span>`;
    return `<span class="${esc(c)}" role="link" tabindex="0" data-profile-url="${esc(pu)}" title="打开主页">${esc(at + nm)}</span>`;
  }

  // 转发微博：被转发的原博（作者 + 正文 + 配图），点「原博」在新标签打开
  // 转发链可能多层（rt.rt）：每层的用户名都高亮成可点主页链接，正文里的 @提及也可点。
  function rtHTML(rt, depth) {
    depth = depth || 0;
    if (!rt || (!rt.text && !rt.author)) return "";
    const rtUrl = shareHttpsUrl(rt.url);
    const pics = (rt.pics || []).filter((p) => p && p.thumb);
    const hasTcn = /https?:\/\/t\.cn\/\w+/.test(rt.text || "");   // 视频原博通常带 t.cn 视频链接
    // 探测标记不占位，只有确认可播放后才挂载预览。
    // 只凭「正文里有 t.cn」就当视频会骗人（实测 24 条里 10 条不是视频：文章/已删/无权限）。
    const acts = depth > 0 ? "" : (
      ((hasTcn || rt.has_video) && rtUrl && !rt.video?.play ? `<span class="c-rt-video" hidden data-rt-url="${esc(rtUrl)}"></span>` : "") +
      (rtUrl ? `<span class="c-rt-link" data-rt-url="${esc(rtUrl)}" title="在新标签打开原博">原博 ↗</span>` : ""));
    const rtPub = pubTimeText(rt.created);
    const nested = depth < 4 ? rtHTML(rt.rt, depth + 1) : "";
    const authorHtml = typeof cardUserSpan === "function"
      ? cardUserSpan(rt.author || "", rt.author_uid, rt.author_url, "c-rt-by", true, "@")
      : `<span class="c-rt-by">@${esc(rt.author || "")}</span>`;
    const descHtml = rt.text
      ? (typeof richText === "function" ? richText(rt.text, { noLinks: true, links: rt.links }) : esc(rt.text))
      : "";
    return `<div class="c-rt${depth ? " c-rt-sub" : ""}">` +
      `<div class="c-rt-head">${authorHtml}` +
      (rtPub ? `<span class="c-rt-time">${esc(rtPub)}</span>` : "") +
      (acts ? `<span class="c-rt-acts">${acts}</span>` : "") +
      `</div>` +
      (descHtml ? `<div class="c-rt-desc">${descHtml}</div>` : "") +
      picsHTML(pics) + nested +
      `</div>`;
  }

  // 点击是否落在 sel 内部。用 composedPath() 而不是 closest()：它对"派发瞬间"
  // 的祖先链做快照，事件目标在半路被替换/移除也照样命中。视频卡片就是这种情形——
  // startVideo() 在冒泡途中把卡片内容整块换掉，closest('.c-video') 于是返回 null，
  // 结果是"就地播放"和"打开微博原文"同时发生。
  function clickWithin(e, sel) {
    if (!e) return false;
    const path = typeof e.composedPath === "function" ? e.composedPath() : null;
    if (path && path.length) {
      for (let i = 0; i < path.length; i++) {
        const n = path[i];
        if (n && n.nodeType === 1 && n.matches && n.matches(sel)) return true;
      }
      return false;
    }
    const t = e.target;
    return !!(t && t.closest && t.closest(sel));
  }
  // 卡片容器：有视频的卡片不能套 <a>（原生播放控件需要自己的点击默认行为，
  // <a> 会把控件点击当成打开原文；preventDefault 又会把播放/拖动一起拦掉）。
  // → 视频卡片用 <div class="m-card">，点卡片空白处仍然打开原文。
  function cardElFor(c, url) {
    // 有视频、或正文带内联链接（<a> 里不能再嵌 <a>）→ 用 <div>，点空白处仍打开原文
    const hasLk = !!(c && Array.isArray(c.links) && c.links.length);
    const hasVid = !!(c?.kind === "weibo" || c?.rt || (c?.kind !== "search" && /^https?:\/\/(?:[\w-]+\.)?weibo\.(?:com|cn)\//i.test(url)) || (c && c.video && c.video.play) || (c && c.has_video) || hasLk);
    const searchCls = c && c.kind === "search" ? " searchcard" : "";
    if (!hasVid) {
      const a = el("a", "m-card" + searchCls);
      if (url) { a.href = url; a.target = "_blank"; a.rel = "noopener"; }
      return a;
    }
    const d = el("div", "m-card" + searchCls);
    if (url) {
      d.dataset.href = shareHttpsUrl(url);
      d.style.cursor = "pointer";
      d.addEventListener("click", (e) => {
        // 视频缩略图/播放器自己处理（就地播放）；只放过真正的视频区域。
        // 不能用整个 .c-video：它是占满卡片宽度的块容器，缩略图右侧同高的空白
        // 也属于 .c-video，点那里既不会播放也不该“没反应”——那应当打开原博。
        if (clickWithin(e, ".m-video-card, .m-video-box, .c-rt-player, .c-video video, .mention, .c-user-link, .c-inline-link, .c-more")) return;
        window.open(shareHttpsUrl(url), "_blank", "noopener");
      });
    }
    return d;
  }
  // 已经建成 <a> 的卡片在增强阶段才发现是视频：把链接壳换成 div（保留 class 和内容）
  function unlinkCard(cardEl) {
    if (!cardEl || cardEl.tagName !== "A") return cardEl;
    const d = cardElFor({ has_video: true }, cardEl.getAttribute("href") || "");
    d.className = cardEl.className;
    while (cardEl.firstChild) d.appendChild(cardEl.firstChild);
    cardEl.replaceWith(d);
    return d;
  }

  // 微博卡片里的视频：封面 + 播放按钮，点开就地播放（卡片已保证是 div，不在 <a> 里）
  function cardVideoEl(m, v) {
    if (!v || !v.play) return null;
    const d = videoCard(m || {}, v);
    if (v.title) d.title = v.title;
    return d;
  }
  function bindOriginalLink(cardEl) {
    const rtl = cardEl.querySelector(".c-rt-link");
    if (rtl) rtl.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      window.open(shareHttpsUrl(rtl.dataset.rtUrl), "_blank", "noopener");
    });
  }
  function attachPostVideos(cardEl, card, data, m) {
    // 联网返回的 page_info 有时把原博视频挂在转发层。按原博标记定位，
    // 不因转发正文中恰好有短链就移动独立视频。
    let parent = cardEl.querySelector(".c-main");
    let owner = null, local = card.rt, remote = data.rt;
    while (parent && local) {
      const box = parent.querySelector(":scope > .c-rt");
      if (!box) break;
      const video = local.video?.play ? local.video : remote?.video;
      if (video?.play || local.has_video || remote?.has_video) owner = box;
      if (video?.play) attachCardVideo(cardEl, video, m, box);
      parent = box;
      local = local.rt;
      remote = remote?.rt;
    }
    if (!data.video?.play) return cardEl;
    return attachCardVideo(cardEl, data.video, m, card.has_video ? null : owner);
  }
  function attachCardVideo(cardEl, v, m, owner = null) {
    if (!cardEl || !v || !v.play) return cardEl;
    cardEl = unlinkCard(cardEl);
    const main = cardEl.querySelector(".c-main");
    if (!main) return cardEl;
    const outer = main.querySelector(":scope > .c-video");
    if (owner) {
      if (outer?._rtPlay === v.play) outer.remove();
      if (owner.querySelector(":scope > .c-video, :scope > .m-video-card, :scope > .c-rt-player")) return cardEl;
      owner.querySelector(":scope > .c-rt-head .c-rt-video")?.remove();
    } else if (outer) return cardEl;
    const box = el("div", "c-video");
    // 外层预览和原博探测可能以任意顺序返回同一个视频。
    if (!owner && [...main.querySelectorAll(".c-rt .c-video, .c-rt .m-video-card, .c-rt .c-rt-player")]
        .some(node => node._rtPlay === v.play)) return cardEl;
    const d = cardVideoEl(m, v);
    if (!d) return cardEl;
    box._rtPlay = v.play;
    box.appendChild(d);
    const target = owner || main;
    const ref = target.querySelector(":scope > .c-pics, :scope > .c-rt, :scope > .c-url");
    target.insertBefore(box, ref);
    return cardEl;
  }

  // 原博视频确认后才展示封面，探测队列最多 4 并发。
  const RTV_QUEUE = [];
  let RTV_RUNNING = 0;
  function probeRtVideos(root) {
    root.querySelectorAll(".c-rt-video[hidden]").forEach((chip) => {
      if (chip.dataset.q) return;
      chip.dataset.q = "1";
      RTV_QUEUE.push(chip);
    });
    if (RTV_QUEUE.length) setTimeout(rtvPump, 60);
  }
  function rtvPump() {
    while (RTV_RUNNING < 4 && RTV_QUEUE.length) {
      const chip = RTV_QUEUE.shift();
      if (!chip.isConnected || !chip.hidden) continue;
      RTV_RUNNING++;
      rtvProbe(chip).finally(() => {
        RTV_RUNNING--;
        if (RTV_QUEUE.length) setTimeout(rtvPump, 40);
      });
    }
  }
  function rtCover(value) {
    const raw = typeof value === "string" ? value : value?.url;
    if (typeof raw !== "string") return "";
    const s = raw.trim();
    if (s.startsWith("/api/proxy?")) return s;
    if (/^[a-zA-Z0-9]{10,}$/.test(s)) return "https://wx1.sinaimg.cn/large/" + s + ".jpg";
    return shareHttpsUrl(s.startsWith("//") ? "https:" + s : s);
  }
  async function rtvProbe(chip) {
    const url = shareHttpsUrl(chip.dataset.rtUrl);
    if (!url) return;
    const apply = (r) => {
      if (!chip.isConnected || !r?.ok || !r.video || !r.play) return;
      const box = chip.closest(".c-rt");
      if (!box) return;
      const outer = box.closest(".c-main")?.querySelector(":scope > .c-video");
      if (outer?._rtPlay === r.play) {
        chip.remove();
        box.insertBefore(outer, box.querySelector(":scope > .c-pics, :scope > .c-rt"));
        return;
      }
      const preview = videoCard({}, {...r, cover:rtCover(r.cover)}, rtPlayVideo);
      preview._rtPlay = r.play;
      preview.dataset.rtUrl = url;
      preview.title = "播放原博视频";
      chip.remove();
      box.insertBefore(preview, box.querySelector(":scope > .c-pics, :scope > .c-rt"));
    };
    if (S.rtvCache.has(url)) return apply(S.rtvCache.get(url));
    try {
      const r = await fetch("/api/rtvideo?u=" + encodeURIComponent(url)).then((x) => x.json());
      S.rtvCache.set(url, r);     // 非视频也存：下次渲染直接按结论藏起来，不再探测
      apply(r);
    } catch (e) { /* 网络抖动：不缓存，下次渲染再试 */ }
  }

  // 卡片内视频的画面点击语义。
  // 这类播放器挂在 <a class="m-card" target="_blank"> 里面：stopPropagation 只拦监听器，
  // 拦不住浏览器对 <a> 的「激活」默认行为 —— 实测点画面依旧会新开一条微博标签页
  //（播完再点、全屏里单击/双击都一样）。必须 preventDefault 才截得住；代价是原生
  //「单击播放/暂停、双击全屏」也一起被取消，所以这两条在这里自己补回来。
  // 控制条是 UA 影子 DOM，它的点击不会派发到 <video> 上，因此不受影响。
  function bindCardVideo(v) {
    // 拖进度条、按控制条按钮不冒泡到外层卡片；不 preventDefault，保住焦点与原生交互。
    ["mousedown", "pointerdown"].forEach((ev) =>
      v.addEventListener(ev, (e) => e.stopPropagation()));
    v.addEventListener("click", (e) => {
      e.preventDefault();     // 关键：否则外层 <a> 在同一次点击里打开微博
      e.stopPropagation();
      if (!v.isConnected) return;
      if (v.ended) {          // 播完后再点画面 = 从头重播（与控制条上的重播按钮一致）
        try { v.currentTime = 0; } catch (err) {}
        const p = v.play();
        if (p && p.catch) p.catch(() => {});
        return;
      }
      if (v.paused) { const p = v.play(); if (p && p.catch) p.catch(() => {}); }
      else v.pause();
    });
    // 双击：全屏 / 退出全屏。两次单击的播放状态切换会互相抵消，和原生双击一致。
    v.addEventListener("dblclick", (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleVideoFullscreen(v);
    });
  }
  // 卡片内视频进出全屏时，UA 会把 <video> 提到 top layer（脱离文档流）：
  // 外层播放器容器没有钉住高度的话会瞬间塌成 0 高，消息气泡变矮 → 列表下方全部上移；
  // 退出全屏 video 回到文档流又把气泡撑回原高 → 又往下跳一下。请求全屏前把承载容器
  // 的当前高度临时钉成 min-height，退出时立刻还原，气泡高度全程不变。
  let fsVideoLock = null;      // {host, prevMinH}
  let fsLayoutLock = null;     // 全屏期间锁定消息列表宽度，防止窗口变宽触发气泡重排
  let fsEnterArmed = false;    // toggleVideoFullscreen 已提前记录 fsScrollBefore
  function armVideoFsEnter() {
    try { fsScrollBefore = sc.scrollTop; } catch (e) {}
    fsEnterArmed = true;
  }
  function disarmVideoFsEnter() { fsEnterArmed = false; }
  function lockVideoFsHost(v) {
    unlockVideoFsHost();
    const host = v && v.closest ? (v.closest(".m-video-box") || v.closest(".c-rt") || v.closest(".msg")) : null;
    if (!host) return;
    const h = host.getBoundingClientRect().height;
    if (!(h > 0)) return;
    fsVideoLock = { host: host, prevMinH: host.style.minHeight || "" };
    host.style.minHeight = h.toFixed(2) + "px";
  }
  function unlockVideoFsHost() {
    if (!fsVideoLock) return;
    const lock = fsVideoLock;
    fsVideoLock = null;
    try { lock.host.style.minHeight = lock.prevMinH; } catch (e) {}
  }
  function lockVideoFsLayout() {
    if (fsLayoutLock) return;
    const app = document.getElementById("app");
    if (!app) return;
    const w = window.innerWidth, h = window.innerHeight;
    if (!(w > 0 && h > 0)) return;
    fsLayoutLock = { width: app.style.width, height: app.style.height, w: w, h: h };
    // 冻结整个应用外壳尺寸：全屏窗口变宽/变高时，背后的聊天页保持原尺寸不变。
    // 这样既不会因 #msg-list 变宽触发气泡重排，也不会因
    // 滚动视口变高把接近底部的 scrollTop 夹小（退出后要等 600ms 才还原 → 小跳一下）。
    app.style.width = w + "px";
    app.style.height = h + "px";
  }
  function unlockVideoFsLayout() {
    if (!fsLayoutLock) return;
    const lock = fsLayoutLock;
    fsLayoutLock = null;
    try {
      const app = document.getElementById("app");
      if (app) { app.style.width = lock.width; app.style.height = lock.height; }
    } catch (e) {}
  }
  function toggleVideoFullscreen(v) {
    const d = document;
    if (d.fullscreenElement || d.webkitFullscreenElement) {
      const ex = d.exitFullscreen || d.webkitExitFullscreen;
      if (ex) { const p = ex.call(d); if (p && p.catch) p.catch(() => {}); }
      return;
    }
    // webkitEnterFullscreen（旧 iOS）是同步接口、不返回 Promise
    const req = v.requestFullscreen || v.webkitRequestFullscreen
      || v.webkitEnterFullscreen || v.msRequestFullscreen;
    if (!req) return;
    // 必须在进入全屏前记 scrollTop：全屏后视口变高可能已把 scrollTop 夹小
    if (typeof armVideoFsEnter === "function") armVideoFsEnter();
    if (typeof lockVideoFsHost === "function") lockVideoFsHost(v);
    if (typeof lockVideoFsLayout === "function") lockVideoFsLayout();
    try {
      const p = req.call(v);
      if (p && p.catch) p.catch(() => {
        if (typeof disarmVideoFsEnter === "function") disarmVideoFsEnter();
        if (typeof unlockVideoFsHost === "function") unlockVideoFsHost();
        if (typeof unlockVideoFsLayout === "function") unlockVideoFsLayout();
      });
    } catch (err) { /* 没有用户手势或被策略拒绝：保持原状 */
      if (typeof disarmVideoFsEnter === "function") disarmVideoFsEnter();
      if (typeof unlockVideoFsHost === "function") unlockVideoFsHost();
      if (typeof unlockVideoFsLayout === "function") unlockVideoFsLayout();
    }
  }

  // 预览可复用会话缓存，点击时再刷新有时效的播放地址。
  async function rtPlayVideo(preview) {
    if (preview.dataset.busy) return;
    const url = shareHttpsUrl(preview.dataset.rtUrl);
    const icon = preview.querySelector(".v-play");
    preview.dataset.busy = "1";
    icon.textContent = "…";
    const reset = (txt, ms) => {
      icon.textContent = "↻";
      preview.title = txt;
      setTimeout(() => { icon.textContent = "▶"; preview.title = "播放原博视频"; delete preview.dataset.busy; }, ms || 1800);
    };
    try {
      const r = await fetch("/api/rtvideo?u=" + encodeURIComponent(url)).then((x) => x.json());
      if (!preview.isConnected) return;
      if (!r || !r.ok || !r.video || !r.play) {
        // 原博已删除或权限变化时保留打开原博的兜底。
        const tgt = shareHttpsUrl((r && r.page_url) || url);
        try { window.open(tgt, "_blank", "noopener"); } catch (e) {}
        reset("已打开原博", 1500);
        return;
      }
      const v = el("video", "c-rt-player");
      v._rtPlay = preview._rtPlay;
      v.controls = true;
      v.autoplay = true;
      v.playsInline = true;
      v.preload = "auto";
      v.src = r.play;
      const cover = rtCover(r.cover);
      if (cover) v.poster = proxyPic(cover);
      if (r.orientation === "vertical") v.classList.add("vertical");
      bindCardVideo(v);   // 画面点击只管播放/全屏，不再冒泡去开微博
      preview.replaceWith(v);
    } catch (e) {
      reset("解析失败");
    }
  }
  const repostCache = boundedCache(256);
  function weiboPhotoSource(href) {
    try {
      const u = new URL(href);
      if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return "";
      u.protocol = "https:";
      return u.hostname.endsWith(".sinaimg.cn") && /\.(?:jpg|png|jpeg|gif|webp|avif)$/i.test(u.pathname) ? u.href : "";
    } catch { return ""; }
  }
  async function resolveRepostPhoto(href) {
    const direct = weiboPhotoSource(href);
    if (direct) return direct;
    if (!/^https?:\/\/(?:t\.cn\/[\w-]+|photo\.weibo\.com\/h5\/repost\/reppic_id\/[\w:-]+)\/?$/i.test(href)) return "";
    const url = href.replace(/^http:/i,"https:");
    let pending = repostCache.get(url);
    if (!pending) {
      pending = fetch("/api/linkpreview?photo=1&u="+encodeURIComponent(url))
        .then(r=>r.json()).then(d=>d.ok ? weiboPhotoSource(d.image) : "")
        .catch(()=>{repostCache.delete(url); return "";});
      repostCache.set(url,pending);
    }
    return pending;
  }
  // 仅处理尚未标注的文字，避免覆盖官方话题、视频链接或生成嵌套锚点。
  function decorateWeiboLinks(root) {
    for (const desc of root.querySelectorAll(".c-desc,.c-rt-desc")) {
      const walk = document.createTreeWalker(desc,NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walk.nextNode()) if (!walk.currentNode.parentElement.closest("a,.mention")) nodes.push(walk.currentNode);
      for (const node of nodes) {
        const text = node.data;
        let pos = 0;
        const frag = document.createDocumentFragment();
        for (const hit of text.matchAll(/https?:\/\/[^\s<>"'，。！？、；：（）【】「」\u200b]+/gi)) {
          const raw = hit[0].replace(/[.,;:!?)\]]+$/,"");
          let u;
          try { u = new URL(raw); } catch { continue; }
          if (u.username || u.password) continue;
          const a = el("a","c-inline-link");
          a.href = shareHttpsUrl(u.href);
          a.textContent = raw;
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          frag.append(text.slice(pos,hit.index),a);
          pos = hit.index+raw.length;
        }
        if (pos) { frag.append(text.slice(pos)); node.replaceWith(frag); }
      }
      if (SC_STATIC) continue;
      for (const link of [...desc.querySelectorAll(".c-inline-link")].slice(0, 8)) {
        if (link.dataset.photoChecked) continue;
        link.dataset.photoChecked = "1";
        resolveRepostPhoto(link.href).then(src => {
          if (!src || !link.isConnected) return;
          const box = desc.parentElement, url = proxyPic(src);
          if ([...box.querySelectorAll(":scope > .c-pics .c-thumb")].some(n => n.dataset.large === url || n.getAttribute("src") === url)) return;
          // 直接在当前链接的位置换成图片（点击看大图），不再把缩略图补到整段文字 / 转发链末尾
          const img = el("img", "c-thumb c-inline-photo");
          img.dataset.large = url;
          img.alt = "[图片]";
          img.loading = "lazy";
          img.title = "点击查看大图";
          img.addEventListener("error", () => {
            if (img.isConnected) img.replaceWith(link);
            syncCardMores(desc);
          }, { once: true });
          link.replaceWith(img);
          bindThumbs(desc);
          syncCardMores(desc);   // 正文变矮/变高后重算要不要「展开更多」
          img.src = url;
        });
      }
    }
  }
  function bindThumbs(root) {
    root.querySelectorAll(".c-thumb").forEach((img) => {
      if (img.dataset.bound) return;
      img.dataset.bound = "1";
      img.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        openImageWithLoader(img.dataset.large || img.src, img.dataset.live || null, img);
      });
      img.addEventListener("mouseenter", () => {
        const pre = new Image();   // 悬停预取大图，点击秒开
        pre.src = img.dataset.large || img.src;
      }, { once: true });
      img.addEventListener("error", () => { img.style.display = "none"; });
    });
  }

  // 链接卡片徽标：微博 / 微信公众号 / 品牌平台（B 站、小红书）/ 裸域名。
  // 平台 key 由后端下发（store.PLATFORMS 的 host 白名单），前端不再维护域名表。
  // B 站卡片统计行用的小图标（线性、跟随文字颜色）
  const BILI_ICO = {
    play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5v15l12.5-7.5z"/></svg>',
    danmaku: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="5" width="18" height="13" rx="2.5"/><path d="M7 10h5M7 14h8"/></svg>',
    like: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M7 10v10H4V10zM7 10l4.2-6.4a1.6 1.6 0 0 1 2.9 1.2L13 9h5.1a1.9 1.9 0 0 1 1.8 2.5l-2 6.5a2 2 0 0 1-1.9 1.4H7"/></svg>',
    coin: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8.5"/><path d="M9.2 9.2h5.6M12 9.2v6.2M9.4 12.2h5.2" stroke-linecap="round"/></svg>',
    favorite: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 4.6l2.3 4.7 5.2.8-3.8 3.7.9 5.2L12 16.5 7.4 19l.9-5.2L4.5 10l5.2-.8z"/></svg>',
    share: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 5l6 5-6 5v-3.2c-4.5 0-7.6 1.4-9.5 4.4.9-4.8 3.9-8.2 9.5-8.8z"/></svg>',
  };
  function cardBadge(c, host) {
    const isSearch = c.kind === "search";
    const isArticle = c.kind === "article";
    const isWb = !isSearch && (c.kind === "weibo" || /weibo\.(com|cn)$/i.test(host || ""));
    const isWx = c.kind === "wechat" || /(^|\.)mp\.weixin\.qq\.com$/i.test(host || "");
    const isYt = !isSearch && !isWb && !isWx && (c.kind === "youtube" || /(^|\.)(youtube\.com|youtu\.be)$/i.test(host || ""));
    const pb = (isSearch || isWb || isWx) ? null : LINK_BADGE[doubanPlatform(host) || c.platform || ""];
    return {
      isWb, isWx, isSearch,
      text: isSearch ? "微博搜索" : (isWb ? (isArticle ? "微博文章" : "微博") : (isWx ? "微信公众号" : (pb ? pb[0] : (isYt ? "YouTube" : (host || "链接"))))),
      cls: isSearch ? "search" : (isWb ? "wb" : (isWx ? "wx" : (pb ? pb[1] : (isYt ? "yt" : "")))),
    };
  }

  // 链接卡片正文（.c-desc = 博文正文 / .c-rt-desc = 转发原博正文）默认 4 行截断。
  // 量出溢出就在正文下方补一个「展开更多 / 收起」小按钮：默认高度不变（不占额外空间），
  // 想看全的卡片点一下展开完整正文；展开态记在 S.presentOpen（key=fc:<mid>:<正文序号>），重渲染不丢。
  function syncCardMore(desc) {
    if (!desc || !desc.closest || !desc.closest("#msg-list")) return;
    const card = desc.closest(".m-card");
    const msgEl = desc.closest(".msg");
    const mid = (msgEl && msgEl.dataset.mid) || "";
    const all = card ? [...card.querySelectorAll(".c-desc, .c-rt-desc")] : [desc];
    const idx = all.indexOf(desc);
    const key = mid ? `fc:${mid}:${idx}` : "";
    const open = !!(key && S.presentOpen && S.presentOpen.has(key));
    desc.classList.toggle("c-open", open);
    let btn = desc.nextElementSibling;
    if (!btn || !btn.classList || !btn.classList.contains("c-more")) btn = null;
    const over = desc.scrollHeight > desc.clientHeight + 2;
    if (!open && !over) { if (btn) btn.hidden = true; return; }
    if (!btn) {
      btn = el("button", "c-more");
      btn.type = "button";
      btn.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        const k = btn.dataset.fcKey || "";
        const isOpen = desc.classList.toggle("c-open");
        if (k && S.presentOpen) { if (isOpen) S.presentOpen.add(k); else S.presentOpen.delete(k); }
        btn.textContent = isOpen ? "收起" : "展开更多";
        btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        if (S.merge && listEl.classList.contains("merged-cols")) scheduleMgSettle(40); else scheduleSticky(50);
        requestAnimationFrame(anchorCapture);
      });
      desc.after(btn);
    }
    btn.dataset.fcKey = key;
    btn.hidden = false;
    btn.textContent = open ? "收起" : "展开更多";
    btn.setAttribute("aria-expanded", open ? "true" : "false");
  }
  function syncCardMores(root) {
    if (SC_STATIC || !root || !root.querySelectorAll) return;
    if (root.matches && root.matches(".c-desc, .c-rt-desc")) syncCardMore(root);
    root.querySelectorAll(".c-desc, .c-rt-desc").forEach(syncCardMore);
  }
  let cardMoresTimer = 0;
  function scheduleCardMores(ms) {
    clearTimeout(cardMoresTimer);
    cardMoresTimer = setTimeout(() => { cardMoresTimer = 0; try { syncCardMores(listEl); } catch (e) {} }, ms || 120);
  }

  // 链接卡片正文预览：微博博文（后端从库内 status 提取 / 联网补全）、普通网页（og+正文）
  function enhanceCard(cardEl, c, isWb, msg, force) {
    if (c && (c.kind === "search" || c.kind === "article")) return;   // 搜索 / 文章卡片信息已由后端完整解析，不再联网补预览
    const curl = shareHttpsUrl(c.url);
    if (!curl || !/^https?:/i.test(curl)) return;
    // 微博卡片缺正文/长文截断时联网；离线 status 标记了是视频但没带 page_info 时也要联网补视频
    const need = !isWb || !c.desc || c.truncated || (c.has_video && !(c.video && c.video.play));
    if (!need && !force) return;
    let p = S.linkPreviews.get(curl);
    if (!p) {
      p = fetch("/api/linkpreview?u=" + encodeURIComponent(curl))
        .then((r) => r.json())
        .catch(() => ({ ok: false }));
      S.linkPreviews.set(curl, p);
    }
    p.then((data) => {
      if (!data || !data.ok || !cardEl.isConnected) return;
      // 联网补到的正文带内联链接：<a> 卡片不能嵌 <a>（非法 HTML 且点击冲突）→ 先换成 <div>
      if (Array.isArray(data.links) && data.links.length) cardEl = unlinkCard(cardEl) || cardEl;
      const main = cardEl.querySelector(".c-main");
      if (!main) return;
      const text = isWb ? (data.text || "") : (data.text || data.desc || "");
      const topRow = main.querySelector(".c-top");
      const keepLocal = data.kind === "web" && !!topRow?.querySelector(".c-badge.douban");
      if (text && !(keepLocal && c.desc)) {
        let descEl = main.querySelector(".c-desc");
        if (!descEl) {
          descEl = el("div", "c-desc");
          const urlEl = main.querySelector(".c-url");
          main.insertBefore(descEl, urlEl || null);
        }
        // 只有微博来源的正文才把 @某人 做成跳微博主页的链接；公众号 / 抖音 / 网页里的
        // 「来源：抖音@xxx」是别的平台的账号，链到 weibo.com/n/<name> 只会落到不存在的用户
        descEl.innerHTML = richText(text, {
          noLinks: true, links: data.links,
          noMention: !(isWb || data.kind === "weibo"),
        });
      }
      if (!isWb && data.kind !== "weibo" && data.title && !(keepLocal && c.title)) {
        let t = main.querySelector(".c-title");
        if (!t) {
          t = el("span", "c-title c-link-title");
          const badge = topRow?.querySelector(".c-badge");
          if (badge) badge.after(t);
          else (topRow || main).prepend(t);
        }
        t.textContent = data.title;
      }
      // 微信公众号：徽标 + 公众号名（官方样式：不代表微博，也不该显示域名）
      if (data.kind === "wechat") {
        const badge = main.querySelector(".c-badge");
        if (badge) { badge.textContent = "微信公众号"; badge.classList.add("wx"); }
        if (data.account) {
          let by = main.querySelector(".c-byline");
          if (!by) {
            by = el("span", "c-byline");
            const top = main.querySelector(".c-top");
            (top || main).appendChild(by);
          }
          by.textContent = data.account;
        }
        cardEl.classList.add("wxcard");
      }
      // YouTube：频道名放署名行；有简介时把播放量/时长/日期挪到底部来源行
      if (data.kind === "youtube") {
        if (data.author) {
          let by = main.querySelector(".c-byline");
          if (!by) {
            by = el("span", "c-byline");
            const top = main.querySelector(".c-top");
            (top || main).appendChild(by);
          }
          if (!by.textContent.trim()) by.textContent = data.author;
        }
        if (data.desc && data.meta) {
          const urlEl = main.querySelector(".c-url");
          if (urlEl) urlEl.textContent = data.meta;
        }
      }
      // 微博卡片：博主名。t.cn 分享的 url_objects 里常常没有作者（info.title/description 都为空，
      // 也没有 status 子对象），只能靠联网预览补；不补的话卡片上就只剩正文和域名。
      if (data.kind === "weibo" && data.author) {
        let by = main.querySelector(".c-byline");
        if (!by) {
          by = el("span", "c-byline");
          const top = main.querySelector(".c-top");
          (top || main).appendChild(by);
        }
        if (!by.textContent.trim()) by.textContent = data.author;
        const byPu = weiboUserUrl(by.textContent, data.author_uid, data.author_url, true);
        if (byPu) {
          by.classList.add("c-user-link");
          by.dataset.profileUrl = byPu;
          by.setAttribute("role", "link");
          by.tabIndex = 0;
          by.title = "打开主页";
        }
      }
      // 微博卡片：发布时间（离线卡片没有 created 时由联网预览补）
      if (data.kind === "weibo" && !main.querySelector(".c-time")) {
        const pub = pubTimeText(data.created);
        if (pub) {
          const sp = el("span", "c-time");
          sp.textContent = pub;
          (main.querySelector(".c-top") || main).appendChild(sp);
        }
      }
      // 抖音：作者 / 发布时间 / 点赞·评论·转发·收藏（来自分享页 _ROUTER_DATA，不是正文）
      if (data.kind === "douyin") {
        if (data.author) {
          let by = main.querySelector(".c-byline");
          if (!by) {
            by = el("span", "c-byline");
            const top = main.querySelector(".c-top");
            (top || main).appendChild(by);
          }
          if (!by.textContent.trim()) by.textContent = data.author;
        }
        if (!main.querySelector(".c-time")) {
          const pub = pubTimeText(data.created);
          if (pub) {
            const sp = el("span", "c-time");
            sp.textContent = pub;
            (main.querySelector(".c-top") || main).appendChild(sp);
          }
        }
        const st = data.stats || {};
        const bits = [];
        if (st.like != null) bits.push("赞 " + pcCount(st.like));
        if (st.comment != null) bits.push("评论 " + pcCount(st.comment));
        if (st.share != null) bits.push("转发 " + pcCount(st.share));
        if (st.collect != null) bits.push("收藏 " + pcCount(st.collect));
        if (bits.length && !main.querySelector(".c-stats")) {
          const sp = el("div", "c-stats", esc(bits.join(" · ")));
          const urlEl = main.querySelector(".c-url");
          main.insertBefore(sp, urlEl || null);
        }
      }
      // B 站视频：UP 主 / 发布时间 / 播放·弹幕·点赞·投币·收藏·转发 / 16:9 封面 + 时长
      // （来自 B 站公开接口，不是 og:description 里那串拼接文案）
      if (data.kind === "bilibili") {
        cardEl.classList.add("bilicard");
        if (data.url && /^https?:\/\//i.test(String(data.url))) {
          const cu = shareHttpsUrl(String(data.url));
          if (cardEl.tagName === "A") { cardEl.href = cu; } else { cardEl.dataset.href = cu; }
        }
        const badge = main.querySelector(".c-badge");
        if (badge) { badge.textContent = "哔哩哔哩"; badge.classList.add("bili"); }
        if (data.author && !main.querySelector(".c-byline")) {
          const by = el("span", "c-byline");
          by.textContent = data.author;
          (main.querySelector(".c-top") || main).appendChild(by);
        }
        if (!main.querySelector(".c-time")) {
          const pub = pubTimeText(data.created);
          if (pub) {
            const sp = el("span", "c-time");
            sp.textContent = pub;
            (main.querySelector(".c-top") || main).appendChild(sp);
          }
        }
        const st = data.stats || {};
        const items = [
          ["play", "播放", st.view], ["danmaku", "弹幕", st.danmaku],
          ["like", "点赞", st.like], ["coin", "投币", st.coin],
          ["favorite", "收藏", st.favorite], ["share", "转发", st.share],
        ].filter((x) => x[2] != null);
        if (items.length && !main.querySelector(".bili-stats")) {
          const sp = el("div", "c-stats bili-stats");
          sp.innerHTML = items.map(([k, label, v]) =>
            `<span class="bs-item" title="${esc(label)}"><span class="bs-ico" aria-hidden="true">${BILI_ICO[k] || ""}</span>${esc(pcCount(v))}</span>`
          ).join("");
          const urlEl = main.querySelector(".c-url");
          main.insertBefore(sp, urlEl || null);
        }
        const uEl = main.querySelector(".c-url");
        if (uEl) uEl.textContent = "bilibili.com";
        if (data.image && !cardEl.querySelector(".c-bili-cover")) {
          const dur = biliDurText(data.duration);
          cardEl.insertAdjacentHTML("beforeend",
            `<div class="c-bili-cover"><img class="c-pic" src="${esc(proxyPic(data.image))}" loading="lazy" alt="" onerror="this.remove()">` +
            (dur ? `<span class="c-bili-dur">${esc(dur)}</span>` : "") + "</div>");
        }
      }
      // 联网补齐的作者、账号、时间跟在标题下方，不能挤占标题行。
      if (topRow?.querySelector(".c-link-title")) {
        let meta = main.querySelector(".c-link-meta");
        for (const node of topRow.querySelectorAll(".c-byline,.c-time")) {
          if (!meta) {
            meta = el("div", "c-link-meta");
            topRow.after(meta);
          }
          meta.appendChild(node);
        }
      }
      // 通用外链的封面图（og:image / 公众号封面）：补成卡片右侧缩略图（没有配图行时）
      if (data.image && !cardEl.querySelector(".c-pic") && !cardEl.querySelector(".c-pics")) {
        cardEl.insertAdjacentHTML("beforeend",
          `<img class="c-pic" src="${esc(proxyPic(data.image))}" loading="lazy" alt="" onerror="this.remove()">`);
      }
      // 联网补到的博文配图：注入缩略图行（已有则不重复）
      const dpics = (data.pics || []).filter((p) => p && p.thumb);
      if (dpics.length && !main.querySelector(".c-pics")) {
        cardEl.classList.add("has-pics");
        const urlEl = main.querySelector(".c-url");
        (urlEl || main).insertAdjacentHTML(urlEl ? "beforebegin" : "beforeend", picsHTML(dpics));
        bindThumbs(main);
        const oldPic = cardEl.querySelector(".c-pic");
        if (oldPic) oldPic.remove();
      }
      // 联网补到的微博视频（status.page_info）：封面 + 播放按钮，卡片内直接播
      if (data.video?.play || data.rt) {
        cardEl = attachPostVideos(cardEl, c, data, msg) || cardEl;
        // 卡片可能刚从 <a> 换成 <div>：重挂一次，别让搜索结果的行点击顺带跳上下文
        cardEl.addEventListener("click", (e) => e.stopPropagation());
      }
      if (isWb || data.kind === "weibo") {
        cardEl = unlinkCard(cardEl);
        decorateWeiboLinks(cardEl);
      }
      syncCardMores(cardEl);   // 联网补到的正文可能也超 4 行 → 补「展开更多」
      cardEl.classList.add("enhanced");
    });
  }

  // 表态 chip：名称映射到微博表情图（[名称] 键），无映射时回退文字。
  // 可点击（官方行为）：点自己已选的那项 = 取消，点其它/没表态过的 = +1。
  function attChipHtml(a, gid, mid) {
    const name = String((a && a.name) || "");
    const u = S.emoji["[" + name + "]"];
    const cnt = a.count > 1 ? ` <b>${a.count}</b>` : "";
    const sel = a.selected === 1 || attMineHas(gid, mid, name);
    const cls = "att-chip" + (sel ? " sel" : "");
    const attrs = `type="button" class="${cls}" data-att="${esc(name)}"` +
      (gid != null ? ` data-gid="${esc(String(gid))}"` : "") +
      (mid != null ? ` data-mid="${esc(String(mid))}"` : "") +
      ` title="${esc(name)} · ${sel ? "点击取消表态" : "点击表态 +1"}"`;
    if (u) {
      return `<button ${attrs}>` +
        `<img class="emoji" src="${esc("/api/proxy?u=" + encodeURIComponent(u))}" loading="lazy" alt="${esc(name)}">${cnt}</button>`;
    }
    return `<button ${attrs}>${esc(name)}${cnt}</button>`;
  }

  // 表态覆盖缓存：按「群 + 消息」定位（mid 虽是全局唯一，仍显式校验 gid）。
  // 只留最近的若干条，避免长时间运行无限增长；[] 是明确清除，不能用 || 回退。
  const ATT_OV_LIMIT = 400;
  // 在途表态操作：key = gid:mid → [{token,gid,mid,name,type,base,covered}]。
  // HTTP 与 9999 推送是两条独立链路，谁先到都可能；发送前记下基线计数，
  // 推送里同一表态的计数已朝本次操作的方向变化，就算「权威状态已覆盖本次操作」。
  const ATT_OPS = new Map();
  let ATT_OP_SEQ = 0;
  function attKey(gid, mid) { return String(gid) + ":" + String(mid); }
  function attPushReflects(op, atts) {
    if (!op) return false;
    const hit = (atts || []).find((a) => a && String(a.name) === op.name);
    const selected = hit && hit.selected !== undefined && hit.selected !== null
      ? (Number(hit.selected) === 1 ? 1 : 0) : null;
    if (selected !== null) {
      const expected = op.type === 2 ? 0 : 1;
      // 权威推送明确说「我还没选中/还选中」→ 本次操作没被反映，计数变化是别人造成的。
      if (selected !== expected) return false;
      // 我的选中态确实需要变化（0→1 / 1→0），selected 已经对上 → 就算总数没变也算覆盖。
      if (Number(op.wasSelected) !== expected) return true;
      // selected 在操作前就是目标值，无法证明变化，退回计数判断。
    }
    return attCountCovers(op, atts);
  }
  function attSelectedCovers(op, hit) {
    if (!hit || hit.selected === undefined || hit.selected === null) return false;
    const selected = Number(hit.selected) === 1 ? 1 : 0;
    const expected = op.type === 2 ? 0 : 1;
    return selected === expected && Number(op.wasSelected) !== expected;
  }
  function attCountCovers(op, atts) {
    const hit = (atts || []).find((a) => a && String(a.name) === op.name);
    const count = hit ? Math.max(0, Number(hit.count) || 0) : 0;
    if (op.type === 2) return count <= Math.max(0, op.base - 1);
    return count >= op.base + 1;
  }
  function attMarkCovered(gid, mid, atts) {
    const list = ATT_OPS.get(attKey(gid, mid));
    if (!list || !list.length) return;
    // 同一消息同一表态可能连点多次：按「基线 → 推送计数」的差额覆盖最老的 N 个操作，
    // 而不是一次推送把所有在途操作都标记掉（否则第二个操作会少更新一次）。
    const groups = new Map();
    for (const op of list) {
      if (op.covered) continue;
      const k = op.name + "\u0000" + op.type;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(op);
    }
    for (const ops of groups.values()) {
      const first = ops[0];
      if (!attPushReflects(first, atts)) continue;
      const hit = (atts || []).find((a) => a && String(a.name) === first.name);
      const count = hit ? Math.max(0, Number(hit.count) || 0) : 0;
      const delta = first.type === 2
        ? Math.max(0, first.base - count)   // 取消：计数掉了几个就覆盖几个操作
        : Math.max(0, count - first.base);  // 添加：计数涨了几个就覆盖几个操作
      // selected 明确确认了选中态变化时，即使总数被别人的操作抵消（delta=0）也覆盖 1 个。
      const n = Math.max(attSelectedCovers(first, hit) ? 1 : 0, delta);
      for (let i = 0; i < Math.min(n, ops.length); i++) ops[i].covered = true;
    }
  }
  function attMineHas(gid, mid, name) {
    if (gid == null || mid == null) return false;
    const set = S.attMine.get(attKey(gid, mid));
    return !!(set && set.has(String(name)));
  }
  function attMineSet(gid, mid, name, on) {
    const k = attKey(gid, mid);
    let set = S.attMine.get(k);
    if (!set) { set = new Set(); S.attMine.set(k, set); }
    if (on) set.add(String(name)); else set.delete(String(name));
    if (!set.size) S.attMine.delete(k);
    while (S.attMine.size > ATT_OV_LIMIT) {
      S.attMine.delete(S.attMine.keys().next().value);
    }
  }
  function attitudeFor(m) {
    if (!m) return [];
    const k = attKey(m.gid, m.mid);
    if (S.attOv.has(k)) return S.attOv.get(k) || [];
    return Array.isArray(m.attitudes) ? m.attitudes : [];
  }
  function rememberAttitude(gid, mid, atts) {
    const k = attKey(gid, mid);
    if (S.attOv.has(k)) S.attOv.delete(k);   // 重新插入 = 最近使用
    S.attOv.set(k, atts);
    while (S.attOv.size > ATT_OV_LIMIT) {
      const first = S.attOv.keys().next().value;
      S.attOv.delete(first);
    }
  }

  // 实时表态：先更新内存里的消息对象（当前列表 + 各群缓存），再按群校验后改 DOM。
  // 不能只改 DOM：切群/重渲染/合并双栏重建后，标签会退回旧值或丢覆盖。
  function applyAttitudeUpdate(ev, opts) {
    const gid = Number(ev && ev.gid);
    const mid = String((ev && ev.mid) || "");
    const atts = ev && Array.isArray(ev.attitudes) ? ev.attitudes.slice() : null;
    if (!Number.isFinite(gid) || gid <= 0 || !mid || !atts) return false;
    // 权威推送先到：标记在途操作已被覆盖，HTTP 成功返回后不再本地 +1
    if (opts && opts.live) attMarkCovered(gid, mid, atts);
    rememberAttitude(gid, mid, atts);
    const seen = new Set();
    const apply = (arr) => {
      if (!Array.isArray(arr) || seen.has(arr)) return;
      seen.add(arr);
      for (const m of arr) {
        if (m && Number(m.gid) === gid && String(m.mid) === mid) {
          m.attitudes = atts.slice();
        }
      }
    };
    apply(S.items);
    for (const k in S.groupCache) {
      const c = S.groupCache[k];
      if (c && c.items) apply(c.items);
    }
    // 引用跳转保留的是来源快照；覆盖缓存淘汰后回跳也不能复活旧表态。
    for (const frame of (S.jumpStack || [])) {
      if (frame) apply(frame.items);
    }
    // 只有事件所属群在视口内才改 DOM；合并视图按栏（data-gid）再校验一次
    const inView = S.merge ? (S.mergeGids || []).some((g) => Number(g) === gid)
                           : Number(S.current) === gid;
    if (inView) updateAttitudeDom(gid, mid);
    return true;
  }

  // 表态更新后刷新已渲染消息的 chips（必须核对消息所属群，防止双栏串栏）
  function updateAttitudeDom(gid, mid) {
    const node = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(mid))}"][data-gid="${CSS.escape(String(gid))}"]`);
    if (!node) return;
    let nodeGid = Number((node.dataset && node.dataset.gid) || 0);
    if (!nodeGid && node.closest) {
      const col = node.closest(".mg-col[data-gid]");
      if (col) nodeGid = Number(col.dataset.gid || 0);
    }
    if (!nodeGid || nodeGid !== Number(gid)) return;
    const atts = S.attOv.get(attKey(gid, mid)) || [];
    let d = node.querySelector(".m-atts");
    if (!atts.length) {
      if (d) {
        d.remove();
        if (S.merge) scheduleMgSettle(30);
      }
      return;
    }
    if (!d) {
      d = el("div", "m-atts");
      const body = node.querySelector(".m-body") || node;
      body.appendChild(d);
    }
    d.innerHTML = atts.slice(0, 12).map((a) => attChipHtml(a, gid, mid)).join("");
    if (S.merge) scheduleMgSettle(30);
  }

  function daySepEl(ts) {
    return el("div", "day-sep", `<span>${esc(fmtDay(ts))}</span>`);
  }

  // 单群顶部日期浮条：显示「视口顶部当前所属日期」。
  // 取视口顶上方最近的一条日期分隔；分隔条本身还露在视口顶端时先不显示，
  // 避免浮条和真实分隔条叠在一起。双栏（merge）不用这套。
  let dateFloatRaf = 0;
  // 同一栏内消息按正常文档流排列。缓存节点顺序，位置仍读实时坐标，
  // 因此图片加载、折叠、缩放都不需要缓存估算高度。
  let scrollColumns = null, scrollDates = null, readPlan = null;
  function invalidateScrollNodes() {
    scrollColumns = scrollDates = readPlan = null;
  }
  const scrollChanges = new MutationObserver(invalidateScrollNodes);
  scrollChanges.observe(listEl, {
    subtree: true, childList: true, attributes: true, attributeFilter: ["data-mid", "data-ts", "data-gid"],
  });
  function scrollNodeColumns() {
    if (scrollChanges.takeRecords().length) invalidateScrollNodes();
    if (!scrollColumns) {
      const cols = listEl.querySelectorAll(".mg-col");
      scrollColumns = Array.from(cols.length ? cols : [listEl], col =>
        col.querySelectorAll(".msg[data-mid], .msg-system[data-mid]"));
    }
    return scrollColumns;
  }
  function firstMessageBetween(nodes, top, bottom, onlyChat) {
    let lo = 0, hi = nodes.length, found = null;
    while (lo < hi) {
      const pivot = (lo + hi) >>> 1;
      let i = pivot, rect;
      // 隐藏的系统提示、精简消息无坐标，不能用 0 去判断搜索方向。
      for (; i < hi; i++) {
        rect = nodes[i].getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && (!onlyChat || nodes[i].classList.contains("msg"))) break;
      }
      if (i === hi) { hi = pivot; continue; }
      if (rect.bottom <= top) lo = i + 1;
      else {
        if (rect.top < bottom) found = nodes[i];
        hi = pivot;
      }
    }
    return found;
  }
  function updateDateFloat() {
    if (!dateFloatEl || !dateFloatPill) return;
    if (S.merge || !S.items.length) { dateFloatEl.classList.add("hidden"); return; }
    if (scrollChanges.takeRecords().length) invalidateScrollNodes();
    const seps = scrollDates || (scrollDates = listEl.querySelectorAll(".day-sep"));
    if (!seps.length) { dateFloatEl.classList.add("hidden"); return; }
    const top = sc.getBoundingClientRect().top;
    let cur = null;
    // 从最后一个日期条往前找：贴底时通常第一条就命中，避免每次滚动都量完所有日期条
    for (let i = seps.length - 1; i >= 0; i--) {
      const r = seps[i].getBoundingClientRect();
      if (r.top - top <= 0.5) { cur = seps[i]; break; }
    }
    if (!cur) { dateFloatEl.classList.add("hidden"); return; }
    const r = cur.getBoundingClientRect();
    if (r.bottom - top > 0) { dateFloatEl.classList.add("hidden"); return; }  // 分隔条还在视口里
    const txt = (cur.querySelector("span") || cur).textContent.trim();
    if (!txt) { dateFloatEl.classList.add("hidden"); return; }
    if (dateFloatPill.textContent !== txt) dateFloatPill.textContent = txt;
    dateFloatEl.classList.remove("hidden");
  }
  function scheduleDateFloat() {
    if (dateFloatRaf) return;
    dateFloatRaf = requestAnimationFrame(() => { dateFloatRaf = 0; updateDateFloat(); });
  }

  function sameGroup(a, b) {
    return a && b
      && a.gid === b.gid
      && a.sender_id === b.sender_id
      && a.kind !== "system" && b.kind !== "system"
      && a.kind !== "recall" && b.kind !== "recall"
      && dayKey(a.ts) === dayKey(b.ts)
      && (b.ts - a.ts) < 5 * 60 * 1000;
  }

  // ── 渲染主入口 ─────────────────────────────────────────
  // 连发组容器：组首头像放在这里，用 CSS sticky 吸顶（浏览器合成器负责，滚动零延迟）
  // 这三类消息渲染成 .msg-system（居中胶囊），不进“连发组”，也没有头像
  // 防撤回关闭 + 实时收到撤回通知：被撤回的原消息原位变成「某某某 撤回了一条消息」系统提示
  function recalledAsSystem(m) {
    if (!m || !m.recalled) return false;
    if (m.kind === "recall" || m.kind === "system" || m.kind === "redpacket") return false;
    if (typeof SC_STATIC !== "undefined" && SC_STATIC) return false;
    return !presentEnh("antiRecall");
  }
  function isSysKind(m) {
    if (m && (m.kind === "system" || m.kind === "recall" || m.kind === "redpacket")) return true;
    return typeof recalledAsSystem === "function" && recalledAsSystem(m);
  }
  // 连发分组只看「真人消息」：系统胶囊（防诈提醒/撤回通知/红包）插在同一个人两条消息中间，
  // 不打断这一段——后一条仍然是续条（无头像、无昵称）。
  // 胶囊是独立的居中元素，不能塞进 .msg-run（会破坏组容器的 sticky 头像与折叠逻辑），
  // 所以后一条要另开一个**不带头像的续段容器** `.msg-run.cont`（cont 段没有 .run-av，
  // syncRunHeads/applyRunAv 都会跳过它）。
  function avatarNode(m) {
    const av = avatarEl(m.sender_name, m.avatar, m.sender_id, "m-avatar");
    av.setAttribute("aria-label", m.sender_name || "");   // 用 aria-label 代替 title：头像已有画像卡，别再让浏览器弹原生 tooltip 方块
    av.dataset.uid = String(m.sender_id);
    av.addEventListener("click", () => onAvatarClick(m.sender_id, m.sender_name));
    av.addEventListener("mouseenter", (e) => pfCardHover(m.sender_id, m.sender_name, e));
    av.addEventListener("mousemove", (e) => { pfCardX = e.clientX; pfCardY = e.clientY; pfCardMoveQueued(); });
    av.addEventListener("mouseleave", () => pfCardLater());
    return av;
  }
  function runAvEl(m) {
    const ra = el("div", "run-av");
    ra.dataset.uid = String(m.sender_id);   // 挂在容器上：图挂了被替换成首字色块时仍然有效
    ra.appendChild(avatarNode(m));
    return ra;
  }
  function runEl(m, cont) {
    const run = el("div", cont ? "msg-run cont" : "msg-run");
    if (cont) return run;
    run.appendChild(runAvEl(m));
    return run;
  }
  // 组头像必须永远属于组内第一条消息。迟到插入/切组会让消息在组容器之间搬动，
  // 而 .run-av 里的 <img> 是建组时按当时的组首画的——不校验就会出现
  // 「A 的发言挂着 B 的头像、署名却是 A」（2026-11-26 实测：迟到插入插到别人组最前面）。
  function msgDataOfNode(node) {
    return msgOfNode(node) || {
      sender_id: Number(node.dataset.sid || 0),
      sender_name: node.dataset.sname || "",
      avatar: node.dataset.savatar || "",
    };
  }
  function runAvMatches(ra, node) {
    if (!ra || !node) return false;
    const uid = ra.dataset.uid != null ? ra.dataset.uid : ((ra.querySelector("[data-uid]") || {}).dataset || {}).uid;
    if (uid == null) return false;
    if (String(uid) !== String(node.dataset.sid || "0")) return false;
    const img = ra.querySelector("img");
    // 图挂掉时头像已回落成「首字色块」（颜色由 uid 决定）：视为已经对上，别每轮重建、反复发请求
    if (!img) return true;
    return (img.getAttribute("src") || "") === (node.dataset.savatar || "");
  }
  function ensureRunAv(run, node) {
    const ra = runAvOf(run);
    if (!ra || !node) return ra;
    if (runAvMatches(ra, node)) return ra;
    const nr = runAvEl(msgDataOfNode(node));
    nr.className = ra.className;      // 保留 run-av-off / pinnable 等状态类
    ra.replaceWith(nr);
    return nr;
  }
  function runAvOf(run) { return run ? run.querySelector(":scope > .run-av") : null; }
  function lastRunEl(list) {
    const kids = list.children;
    for (let i = kids.length - 1; i >= 0; i--) if (kids[i].classList.contains("msg-run")) return kids[i];
    return null;
  }

  // 只读本地授予通知。按群和消息所在日合并请求，不依赖当前佩戴者。
  const titleDays = boundedCache(48);
  function titlesAt(periods, ts) {
    const latest = new Map();
    for (const t of Array.isArray(periods) ? periods : []) {
      if (!t?.icon || !t.name || !(Number(t.since)>0 && Number(t.since)<=ts && ts<Number(t.until))) continue;
      if ((latest.get(t.name)?.since || 0) < Number(t.since)) latest.set(t.name,t);
    }
    return [...latest.values()];
  }
  function titlePeriods(gid, sid, ts) {
    if (!Number(gid) || !(ts>0) || SC_STATIC) return [];
    const day = Math.floor(ts/86400000)*86400000;
    const key = gid+":"+day;
    let entry = titleDays.get(key);
    if (!entry || (!entry.pending && Date.now()-entry.at>60000)) {
      entry = {pending:true,periods:entry?.periods};
      titleDays.set(key,entry);
      api("/api/group_meta?gid="+encodeURIComponent(gid)+"&title_day="+day).then(d=>{
        if (!d?.periods || titleDays.get(key)!==entry) return;
        entry.periods = d.periods;
        for (const nm of listEl.querySelectorAll(".m-name[data-sid]")) {
          const head = nm.closest(".m-head");
          if (head && nm.dataset.gid===String(gid) && Math.floor(Number(head.dataset.ts)/86400000)*86400000===day)
            applySenderMetaToHead(head,gid,nm.dataset.sid);
        }
      }).catch(()=>{}).finally(()=>{entry.pending=false;entry.at=Date.now();});
    }
    return entry.periods?.[sid] || [];
  }
  // 群昵称 + 发言时佩戴的头衔（早鸟/夜猫/百灵/锦鲤/龙王）：挂在署名旁。
  // 数据来自 /api/group_meta：群昵称走官方 query_nick.json；头衔由本地获得通知按
  // 获得时间推算（普通 1 天、龙王 7 天），图标取通知里的 icon 或用内置 CDN 兜底。
  function applySenderMetaToHead(head, gid, sid) {
    if (!head) return;
    const nameEl = head.querySelector(".m-name");
    if (!nameEl) return;
    head.querySelectorAll(".m-gnick, .m-badges").forEach((e) => e.remove());
    const gm = (S.groupMeta && S.groupMeta[String(gid)]) || {};
    const nick = String(((gm.nicks || {})[String(sid)]) || "").trim();
    const ts = Number(head.dataset.ts);
    const titles = titlesAt([...titlePeriods(gid,sid,ts),...(gm.titles?.[sid] || [])],ts);
    let anchor = nameEl;
    if (nick) {
      const g = el("span", "m-gnick", esc("（" + nick + "）"));
      g.title = "群昵称";
      anchor.insertAdjacentElement("afterend", g);
      anchor = g;
    }
    if (titles.length) {
      const wrap = el("span", "m-badges");
      for (const t of titles) {
        const img = document.createElement("img");
        img.className = "m-title-badge";
        img.src = String(t.icon);
        img.alt = String(t.name || "头衔");
        const until = Number(t.until || 0);
        img.title = String(t.name || "头衔") + (until ? " · 佩戴至 " + fullTime(until) : "");
        img.loading = "lazy";
        img.addEventListener("error", () => img.remove());
        wrap.appendChild(img);
      }
      if (wrap.children.length) anchor.insertAdjacentElement("afterend", wrap);
    }
  }
  function refreshGroupMetaUI() {
    document.querySelectorAll("#msg-list .msg .m-head .m-name[data-sid]").forEach((nm) => {
      const head = nm.closest(".m-head");
      if (!head) return;
      let gid = nm.dataset.gid || "";
      if (!gid) {
        const col = nm.closest(".mg-col");
        if (col && col.dataset.gid) gid = col.dataset.gid;
      }
      if (!gid) gid = S.merge ? "" : String(S.current || "");
      applySenderMetaToHead(head, gid, nm.dataset.sid || "0");
    });
  }
  async function loadGroupMetaFor(gids, force) {
    const now = Date.now();
    const keys = [...new Set((gids || []).map((g) => Number(g)).filter(Boolean).map(String))];
    const todo = keys.filter((gid) => {
      if (S.groupMetaBusy[gid]) return false;
      const ttl = S.groupMeta[gid] ? 60000 : (S.groupMetaFail[gid] ? 60000 : 0);
      return force || (now - (S.groupMetaAt[gid] || 0) >= ttl);
    });
    if (!todo.length) { refreshGroupMetaUI(); return; }
    todo.forEach((gid) => { S.groupMetaBusy[gid] = true; });
    await Promise.all(todo.map(async (gid) => {
      try {
        const d = await api(`/api/group_meta?gid=${encodeURIComponent(gid)}`);
        S.groupMeta[gid] = {
          nicks: (d && d.nicks && typeof d.nicks === "object") ? d.nicks : {},
          titles: (d && d.titles && typeof d.titles === "object") ? d.titles : {},
        };
        S.groupMetaFail[gid] = false;
      } catch (e) {
        if (!S.groupMeta[gid]) S.groupMeta[gid] = { nicks: {}, titles: {} };
        S.groupMetaFail[gid] = true;
      } finally {
        S.groupMetaBusy[gid] = false;
        S.groupMetaAt[gid] = Date.now();
      }
    }));
    refreshGroupMetaUI();
  }

  // ── 连发组「可见组首」────────────────────────────────────
  // 折叠/展开、精简开关、防诈隐藏、补录插入都只改变消息的可见性；
  // 头像和昵称永远挂在组内**第一条可见消息**上，不靠各条隐藏路径自己维护。
  function msgHeadEl(m, sid, name, ts, gid) {
    const head = el("div", "m-head");
    const nm = el("span", "m-name", esc(name));
    nm.dataset.sid = String(sid || 0);
    const gidKey = String((m && m.gid) || gid || 0);
    nm.dataset.gid = gidKey;
    if (S.nameColor === "color") nm.style.color = colorFor(sid);
    nm.addEventListener("click", () => openMemberSearch(sid, name));
    head.appendChild(nm);
    head.dataset.ts = String(ts || 0);
    applySenderMetaToHead(head, gidKey, sid);
    const ownerId = S.owners[gidKey];
    if (ownerId && Number(sid) === Number(ownerId)) {
      head.appendChild(el("span", "m-owner-tag", "群主"));
    } else {
      if (roleHas(S.admins[gidKey], sid)) head.appendChild(el("span", "m-admin-tag", "管理员"));
      if (roleHas(S.guests[gidKey], sid)) head.appendChild(el("span", "m-guest-tag", "特邀嘉宾"));
    }
    const t = el("span", "m-time", fmtTime(ts));
    t.title = fullTime(ts);
    head.appendChild(t);
    return head;
  }

  function msgOfNode(node) {
    const mid = String(node.dataset.mid || "");
    if (!mid) return null;
    const items = S.items || [];
    for (let i = items.length - 1; i >= 0; i--) if (String(items[i].mid) === mid) return items[i];
    return null;
  }

  function promoteMsg(node) {
    const body = node.querySelector(":scope > .m-body");
    if (!body) return;
    const head = body.querySelector(":scope > .m-head");
    const clean = !node.classList.contains("grouped") && node.dataset.gfirst === "1" && head && head.style.display !== "none";
    if (clean) return;
    node.classList.remove("grouped");
    node.dataset.gfirst = "1";
    if (head) { head.style.display = ""; return; }
    const m = msgOfNode(node);
    const sid = Number(node.dataset.sid || (m && m.sender_id) || 0);
    const name = node.dataset.sname || (m && m.sender_name) || "";
    const ts = Number(node.dataset.ts || (m && m.ts) || 0);
    let gid = m && m.gid;
    if (!gid) {
      const col = node.closest(".mg-col");
      gid = col ? Number(col.dataset.gid) : Number(S.current) || 0;
    }
    body.insertBefore(msgHeadEl(m, sid, name, ts, gid), body.firstChild);
  }

  function demoteMsg(node) {
    const head = node.querySelector(":scope > .m-body > .m-head");
    if (node.classList.contains("grouped") && node.dataset.gfirst === "0" && !head) return;
    node.classList.add("grouped");
    node.dataset.gfirst = "0";
    if (head) head.remove();
  }

  function syncRunHeads(runs) {
    if (!listEl) return;
    // 先只读（getClientRects 会触发布局），再统一写，避免每栏各排一次
    const plan = [];
    (runs || listEl.querySelectorAll(".msg-run")).forEach((run) => {
      const ra = runAvOf(run);
      if (!ra) return;
      const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
      if (!msgs.length) return;
      const vis = msgs.filter((n) => n.getClientRects().length);
      plan.push({ run, ra, msgs, head: vis[0] || null });
    });
    plan.forEach(({ run, ra, msgs, head }) => {
      // 头像是组的身份：先按组内第一条消息校正（迟到插入会把别人组的头像留在原地）
      ra = ensureRunAv(run, msgs[0]) || ra;
      if (!head) {
        ra.classList.add("run-av-off");
        ra.classList.remove("pinnable");
        return;
      }
      ra.classList.remove("run-av-off");
      msgs.forEach((n) => { if (n === head) promoteMsg(n); else demoteMsg(n); });
      if (ra.nextElementSibling !== head) run.insertBefore(ra, head);
    });
  }

  // ── 消息全序 / 去重 / 空状态 ─────────────────────────────
  // (ts, id) 升序：与后端分页游标、resyncWindow 的归并口径一致。
  // 只比 ts 时同一毫秒的多条消息顺序不稳定，首次回填里很常见。
  function cmpTsId(a, b) {
    return ((Number(a && a.ts) || 0) - (Number(b && b.ts) || 0))
        || ((Number(a && a.id) || 0) - (Number(b && b.id) || 0));
  }
  // 按 mid 去重（保留第一次出现的那条）。同一批里也可能重复：补抓和实时推送会撞车。
  function dedupeByMid(items) {
    const seen = new Set();
    const out = [];
    (items || []).forEach((m) => {
      if (!m || m.mid == null) return;
      const k = String(m.mid);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(m);
    });
    return out;
  }
  // 单群空状态文案：区分「真的没有消息」和「有消息但全被黑名单完全不显示」
  function emptyChatHTML(rawCount) {
    const kind = rawCount ? "blk" : "none";
    return rawCount
      ? `<div class="empty-state chat-empty" data-empty="${kind}">这个群的消息都被黑名单隐藏了` +
        `<span>在群名右侧「黑名单」里可以调整名单或显示方式。</span></div>`
      : `<div class="empty-state chat-empty" data-empty="${kind}">这个群还没有本地消息` +
        `<span>首次启动每群只取最近 100 条；往上翻会按需再取，也可以在「设置 → 聊天记录」获取全部历史。` +
        `也可以点右上角 ⟳ 立即同步。</span></div>`;
  }
  // 空状态只在「列表里一条可见消息都没有」时出现。有消息就清掉：
  // 首次回填的推送不经过整表渲染，空状态会一直挂在那里（用户报的「消息来了提示还在」）。
  function refreshEmptyState() {
    if (!listEl || S.merge) return;      // 双栏有自己的 .mg-empty / 整表空状态
    if (listEl.querySelector(".msg, .msg-system")) {
      const es = listEl.querySelector(".empty-state.chat-empty");
      if (es) es.remove();
      return;
    }
    if (listEl.querySelector(".empty-state:not(.chat-empty)")) return;   // 「加载失败」等提示不覆盖
    const want = (S.items || []).length ? "blk" : "none";
    const es = listEl.querySelector(".empty-state.chat-empty");
    if (es) {
      if (es.dataset.empty !== want) es.outerHTML = emptyChatHTML(want === "blk");
      return;
    }
    listEl.insertAdjacentHTML("beforeend", emptyChatHTML(want === "blk"));
  }

  // 长时间线保留完整消息数据，只把阅读位置附近的消息交给原来的排版器。
  // 两栏共享时间顺序和上下留白；跨窗口以真实消息的屏幕坐标校正估算误差。
  // 只在实时列表底部、空闲且已确认读过时释放旧页。保留一段回看区，
  // 使用既有 before_ts + before_id 分页，不写数据库或变更已读水位。
  const HISTORY_KEEP = 2048, HISTORY_BATCH = 1024;
  let historyTimer = 0;
  function queueHistoryRelease(v) {
    if (!v || v.items.length < HISTORY_KEEP+HISTORY_BATCH || v.end !== v.items.length || historyTimer) return;
    historyTimer = setTimeout(() => {
      historyTimer = 0;
      releaseHistory(currentWindow());
    }, 1200);
  }
  function releaseHistory(v) {
    if (!v || v !== currentWindow() || SC_STATIC || S.mode !== "live" || S.loading || S.loadingNewer ||
        S.restoring || S.ctxRestore || S.jumpStack.length || S.userAwayBottom || SHARE.on || SHARE.busy ||
        lbGal.items.length || pillHold || S.sendingRead || drawingWindow || !nearBottom() ||
        v.end !== v.items.length || !S.current) return 0;
    const items = v.items, limit = Math.min(v.start-1,items.length-HISTORY_KEEP);
    if (limit < HISTORY_BATCH) return 0;
    let cut = 0;
    for (;cut < limit;cut++) {
      const m = items[cut];
      if (!(m.id>0 && m.ts>0 && m.ts<=Number(S.read[m.gid || S.current])) ||
          m._target || pillPending.has(String(m.mid))) break;
    }
    // 同一时间戳的记录留在同一页，防止合并排序和数据库次序不同。
    while (cut && Number(items[cut-1].ts)===Number(items[cut].ts)) cut--;
    if (cut < HISTORY_BATCH || !(items[cut].id>0 && items[cut].ts>0)) return 0;
    const gap = sc.scrollHeight-sc.scrollTop, rest = items.slice(cut);
    const next = windowData(rest);
    next.start = v.start-cut;
    next.end = rest.length;
    next.rows = v.rows;
    next.edge = v.edge;
    next.capacity = v.capacity;
    next.avg = v.avg;
    next.measured = v.measured;
    for (let i=next.start-1;i>=0 && next.before.size<(S.merge?S.mergeGids.length:1);i--) {
      const m = rest[i], gid = Number(m.gid || S.current);
      if (!m.history_only && !next.before.has(gid)) next.before.set(gid,Number(m.ts)||0);
    }
    S.items = rest;
    S.mids = new Set(next.index.keys());
    S.hasMore = true;
    if (S.merge) mgUpReset(true);
    timeline = next;
    // 当前视图在切走时会重新保存，避免缓存继续持有整份旧数组。
    const key = S.merge ? "merge" : S.current;
    S.groupCache[key] = null;
    invalidatePillIndex();
    windowPadding(next);
    updateLoadTop();
    sc.scrollTop = sc.scrollHeight-gap;
    anchorCapture();
    return cut;
  }
  const WINDOW_LIMIT = 360, WINDOW_SIZE = 160, WINDOW_EDGE = 32;
  let timeline = null, drawingWindow = false, windowReuse = null;
  function currentWindow() {
    return timeline && timeline.items === S.items && timeline.gen === viewGen ? timeline : null;
  }
  function clearWindow() {
    clearTimeout(historyTimer); historyTimer = 0;
    timeline = null;
    listEl.style.removeProperty("padding-top");
    listEl.style.removeProperty("padding-bottom");
    invalidateScrollNodes();
    invalidatePillIndex();
    pillNodes.clear();
  }
  function windowAnchor() {
    const box = sc.getBoundingClientRect();
    let best = null;
    for (const col of scrollNodeColumns()) {
      const node = firstMessageBetween(col, box.top + 1, box.bottom);
      if (!node) continue;
      const top = node.getBoundingClientRect().top - box.top;
      if (!best || top < best.top) best = {mid:node.dataset.mid, top};
    }
    return best;
  }
  function windowData(items) {
    const index = new Map(), counts = new Map();
    const v = {items, gen:viewGen, index, counts, start:0, end:0, avg:72, before:new Map()};
    indexItems(v,items,0);
    return v;
  }
  // JSON 解析后正文、原文、去引用正文可能是三份相同字符串。
  // 只共享逐字相等的不可变值，字段仍可独立覆盖，绝不合并不同的原文。
  function shareMessageStrings(m, senders) {
    if (typeof m.text === "string") {
      if (m.raw_text === m.text) m.raw_text = m.text;
      if (m.own_text === m.text) m.own_text = m.text;
    }
    if (m.sender_id == null || !m.avatar) return;
    const prev = senders.get(m.sender_id);
    if (prev && prev.avatar === m.avatar && prev.name === m.sender_name) {
      m.avatar = prev.avatar;
      m.sender_name = prev.name;
    } else senders.set(m.sender_id,{avatar:m.avatar,name:m.sender_name});
  }
  function indexItems(v, items, offset) {
    v.senders ||= boundedCache(512);
    items.forEach((m,i) => {
      shareMessageStrings(m,v.senders);
      v.index.set(String(m.mid), offset+i);
      const gid = Number(m.gid);
      if (S.merge && !blkDropped(m)) v.counts.set(gid,(v.counts.get(gid)||0)+1);
    });
  }
  function windowPadding(v) {
    const body = S.merge && listEl.querySelector(".mg-body");
    if (body) body.style.marginTop = v.start * v.avg + "px";
    else listEl.style.paddingTop = v.start * v.avg + "px";
    listEl.style.paddingBottom = (v.items.length - v.end) * v.avg + "px";
    if (S.merge) for (const el of listEl.querySelectorAll(".mg-head .cnt")) {
      const label = (v.counts.get(Number(el.dataset.g)) || 0) + " 条";
      if (el.textContent !== label) el.textContent = label;
    }
  }
  // 相邻窗口的普通独立消息组按 mid 复用。跨天、连发、折叠等走原分组器。
  function patchWindowRows(rows) {
    if (S.merge) return patchMergeWindow(rows);
    if (!windowReuse?.size || !rows.length || !listEl.firstElementChild?.matches(".day-sep")) return false;
    const day = dayKey(rows[0].ts);
    if (listEl.querySelectorAll(".day-sep").length !== 1 || dayKey(S.renderedLast?.ts) !== day) return false;
    const runs = [...listEl.querySelectorAll(".msg-run")];
    if (runs.length !== windowReuse.size || listEl.querySelector(".msg-system,.compact-summary,.msg.grouped")) return false;
    if (rows.some((m,i) => dayKey(m.ts)!==day || isSysKind(m) || presentCategory(m) || blkEffectiveMode(m)
        || recalledAsSystem(m) || (i && sameGroup(rows[i-1],m)))) return false;
    const keep = new Set(rows);
    for (const run of runs) {
      const msg = run.querySelector(".msg");
      if (!msg || !windowReuse.has(msg.__msg)) return false;
    }
    for (const run of runs) if (!keep.has(run.querySelector(".msg").__msg)) run.remove();
    let after = listEl.firstElementChild;
    for (const m of rows) {
      const old = windowReuse.get(m);
      const run = old ? old.parentElement : runEl(m);
      if (!old) run.appendChild(renderMsg(m,true,m._target));
      if (after.nextElementSibling !== run) after.after(run);
      after = run;
    }
    S.renderedFirstEl = listEl.lastElementChild;
    S.renderedLast = S.lastReal = rows[rows.length-1];
    S.sysSince = false;
    scheduleDateFloat();
    scheduleSticky(40);
    scheduleSeenMark();
    return true;
  }
  function drawWindow(v, index, anchor, edge) {
    if (drawingWindow) return;
    drawingWindow = true;
    try {
      if (timeline === v) {
        windowReuse = new Map();
        for (const n of listEl.querySelectorAll(".msg[data-mid]")) {
          if (n.__msg && !n.dataset.pcat && !n.dataset.compact && !n.classList.contains("target")) {
            windowReuse.set(n.__msg,n);
          }
        }
      }
      timeline = v;
      const items = v.items;
      // 双栏每次要同时测量并对齐两列，按视口预留缓冲。
      v.edge = S.merge ? 20 : WINDOW_EDGE;
      const size = S.merge ? Math.max(88, Math.ceil(sc.clientHeight / 18)+2*v.edge)
        : Math.max(WINDOW_SIZE, Math.ceil(sc.clientHeight / 12)+2*v.edge);
      v.capacity = size;
      v.start = Math.max(0, Math.min(items.length-size, index-Math.floor(size/2)));
      v.end = Math.min(items.length, v.start+size);
      // 不把完全过滤掉的消息当作可滚动的空白页。
      let visible = 0;
      for (let i=v.start; i<v.end; i++) if (!blkDropped(items[i])) visible++;
      while (visible < WINDOW_EDGE && (v.start || v.end < items.length)) {
        if (v.start && !blkDropped(items[--v.start])) visible++;
        if (v.end < items.length && !blkDropped(items[v.end++])) visible++;
      }
      v.before.clear();
      const groups = S.merge ? S.mergeGids.length : 1;
      for (let i=v.start-1; i>=0 && v.before.size<groups; i--) {
        const m=items[i], gid=Number(m.gid)||Number(S.current);
        if (!m.history_only && !v.before.has(gid)) v.before.set(gid,Number(m.ts)||0);
      }
      v.rows = items.slice(v.start, v.end);
      singleAnch = null;
      pillNodes.clear();
      invalidatePillIndex();
      invalidateScrollNodes();
      listEl.style.removeProperty("padding-top");
      listEl.style.removeProperty("padding-bottom");
      if (!patchWindowRows(v.rows)) renderRows(v.rows);
      if (ratioProbeIO && windowReuse) {
        for (const n of windowReuse.values()) if (!n.isConnected) {
          for (const d of n.querySelectorAll("[data-probe]")) ratioProbeIO.unobserve(d);
        }
      }
      if (SHARE.on) {
        for (const n of shareSelectableNodes()) n.classList.toggle("picked",SHARE.sel.has(n.dataset.mid));
      }
      applyCachedQuoteOrigins();
      const h = v.measured ? 0 : listEl.getBoundingClientRect().height;
      if (!v.measured && h > 0) {
        v.avg = Math.max(24, Math.min(400, Math.round(h/v.rows.length)));
        v.measured = true;
      }
      windowPadding(v);
      queueHistoryRelease(v);
      scheduleSeenMark();
      let node = anchor && listEl.querySelector(`[data-mid="${CSS.escape(String(anchor.mid))}"]`);
      // 滚动条落点可能恰好被过滤或折叠，改用序号最近的可见消息。
      if (anchor && !edge && !node?.getBoundingClientRect().height) {
        node = null;
        let distance = Infinity;
        for (const col of scrollNodeColumns()) for (const row of col) {
          const delta = Math.abs(v.index.get(row.dataset.mid) - index);
          if (delta < distance && row.getBoundingClientRect().height) {
            node = row;
            distance = delta;
          }
        }
      }
      if (edge === "end") sc.scrollTop = sc.scrollHeight;
      else if (edge === "start") sc.scrollTop = 0;
      else if (node) {
        sc.scrollTop += node.getBoundingClientRect().top - sc.getBoundingClientRect().top - anchor.top;
      }
      anchorCapture();
      if (pillPending.size || pillHold) pillRefreshSoon();
    } finally { windowReuse = null; drawingWindow = false; }
  }
  function mountMid(mid) {
    const v = currentWindow();
    if (!v || drawingWindow || mid == null) return;
    const index = v.index.get(String(mid));
    if (index == null || (index >= v.start && index < v.end)) return;
    drawWindow(v,index,{mid,top:80});
  }
  function windowScroll() {
    const v = currentWindow();
    if (!v || drawingWindow) return;
    const gap = sc.scrollHeight - sc.clientHeight - sc.scrollTop;
    if (gap < 140) queueHistoryRelease(v);
    if (!v.start && v.end===v.items.length) return;
    if (sc.scrollTop <= 1 && v.start) return drawWindow(v,0,null,"start");
    if (gap <= 1 && v.end<v.items.length) return drawWindow(v,v.items.length-1,null,"end");
    const anchor = windowAnchor();
    const i = anchor && v.index.get(anchor.mid);
    if (i != null) {
      if ((v.start && i < v.start+v.edge) ||
          (v.end<v.items.length && i >= v.end-v.edge)) drawWindow(v,i,anchor);
      return;
    }
    // 拖动滚动条一次跨越整个窗口时，从落点两侧的占位高度反查目标消息。
    const top = sc.scrollTop;
    const tail = v.items.length-v.end;
    if (top >= v.start*v.avg && gap >= tail*v.avg) return;
    const target = Math.max(0, Math.min(v.items.length-1, top < v.start*v.avg ?
      Math.floor(top/v.avg) : v.items.length-1-Math.floor((gap+sc.clientHeight)/v.avg)));
    drawWindow(v,target,{mid:v.items[target].mid,top:0});
  }
  sc.addEventListener("scroll",windowScroll,{passive:true});
  function renderAll(items, returnAnchor = null) {
    const previous = currentWindow();
    const anchor = returnAnchor || (previous && windowAnchor());
    clearWindow();
    if (SHARE.on) exitSharePick();
    if (items === S.items && items.length > WINDOW_LIMIT) {
      const v = windowData(items);
      const i = anchor && v.index.get(anchor.mid);
      drawWindow(v, i ?? 0, anchor, i == null ? "start" : "");
    } else renderRows(items);
  }
  function renderRows(items) {
    if (SHARE.on && !drawingWindow) exitSharePick();     // 整表重建（切群/跳日期/进上下文）：勾选状态作废
    scheduleDateFloat();               // 重建后日期浮条按新内容重算（双栏会自行隐藏）
    if (S.merge) { renderMergeCols(items); scheduleSeenMark(); return; }   // 合并视图：左右双栏
    listEl.classList.remove("merged-cols");
    if (S.mgSeq) mgObservedReset();
    S.mgSeq = null;
    closeRecallPop();          // 列表整体重建：撤回存档气泡的锚点没了，直接收掉
    const all = Array.isArray(items) ? items : [];
    items = all.filter((m) => !blkDropped(m));   // 黑名单「完全不显示」：渲染前直接剔除
    listEl.innerHTML = "";
    if (!items.length) {
      // 空库/新群：不能只留一片空白（首次启动补抓要几秒，用户会以为工具没数据）
      listEl.innerHTML = emptyChatHTML(all.length);
      S.renderedLast = null; S.renderedFirstEl = null;
      S.lastReal = null; S.sysSince = false;
      return;
    }
    let prev = null, curRun = null, lastReal = null, sysSince = false;
    items.forEach((m) => {
      if (!prev || dayKey(prev.ts) !== dayKey(m.ts)) {
        listEl.appendChild(daySepEl(m.ts));
        prev = null; curRun = null; lastReal = null; sysSince = false;
      }
      if (isSysKind(m)) {
        listEl.appendChild(renderMsg(m, true, m._target));
        prev = m; curRun = null; sysSince = true; return;
      }
      // 分组只看上一个真人消息：被系统胶囊隔开（sysSince）时另开续段容器，不重复头像/昵称
      const first = !lastReal || !sameGroup(lastReal, m);
      if (first) { curRun = runEl(m); listEl.appendChild(curRun); }
      else if (sysSince || !curRun) { curRun = runEl(m, true); listEl.appendChild(curRun); }
      curRun.appendChild(renderMsg(m, first, m._target));
      prev = m; lastReal = m; sysSince = false;
    });
    S.lastReal = lastReal; S.sysSince = sysSince;
    S.renderedLast = items.length ? items[items.length - 1] : null;
    S.renderedFirstEl = listEl.children.length ? listEl.children[listEl.children.length - 1] : null;
    applyCompaction();
    scheduleSeenMark();     // 「上次看到这里」：整表重建后重新贴到未读边界（纯视觉，不进布局）
  }

  // 普通消息不会改变前面的折叠段。分类消息仍按完整呈现规则计算。
  function plainTail(nodes) {
    return nodes.length && nodes.every(n => n.classList.contains("msg") &&
      !n.dataset.pcat && !n.dataset.hideable && !n.dataset.compact);
  }
  function syncTailHeads(nodes) {
    const runs = new Set(nodes.map(n => n.closest(".msg-run")).filter(Boolean));
    syncRunHeads(runs);
    applyRunAv(runs);
    requestAnimationFrame(anchorCapture);
  }
  // 追加发生在完整数据集写入之后。历史阅读时只增长尾部占位，不构造离屏消息。
  function appendWindow(items) {
    if (S.items.length <= WINDOW_LIMIT) return false;
    let v = currentWindow();
    const oldLength = S.items.length-items.length;
    if (!v || v.index.size !== oldLength) {
      const a = windowAnchor();
      v = windowData(S.items);
      drawWindow(v,(a && v.index.get(a.mid)) ?? oldLength,a);
      return true;
    }
    indexItems(v,items,oldLength);
    if (v.end < oldLength) {
      windowPadding(v);
      return true;
    }
    if (v.rows.length+items.length > v.capacity+ (S.merge ? 32 : 64)) {
      const a = windowAnchor();
      drawWindow(v,(a && v.index.get(a.mid)) ?? oldLength,a);
      return true;
    }
    v.end = S.items.length;
    v.rows.push(...items);
    queueHistoryRelease(v);
    return false;
  }
  function appendItems(items, tail) {
    if (appendWindow(items)) return true;
    if (S.merge) return appendMergeCols(items, tail);   // 合并视图：按栏追加
    items = (items || []).filter((m) => !blkDropped(m));
    // 全被黑名单「完全不显示」：不渲染消息，但提示要跟着原因走（换掉「还没有本地消息」）
    if (!items.length) { refreshEmptyState(); return; }
    const added = [];
    let prev = S.renderedLast, curRun = lastRunEl(listEl);
    let lastReal = S.lastReal || null, sysSince = !!S.sysSince;
    items.forEach((m) => {
      if (!prev || dayKey(prev.ts) !== dayKey(m.ts)) {
        listEl.appendChild(daySepEl(m.ts));
        prev = null; curRun = null; lastReal = null; sysSince = false;
      }
      if (isSysKind(m)) {
        added.push(renderMsg(m, true, m._target));
        listEl.appendChild(added[added.length - 1]);
        prev = m; curRun = null; sysSince = true; return;
      }
      const first = !lastReal || !sameGroup(lastReal, m);
      if (first) { curRun = runEl(m); listEl.appendChild(curRun); }
      else if (sysSince || !curRun) { curRun = runEl(m, true); listEl.appendChild(curRun); }
      added.push(renderMsg(m, first, m._target));
      curRun.appendChild(added[added.length - 1]);
      prev = m; lastReal = m; sysSince = false;
    });
    S.lastReal = lastReal; S.sysSince = sysSince;
    S.renderedLast = items.length ? items[items.length - 1] : S.renderedLast;
    if (plainTail(added)) {
      syncTailHeads(added);
      if (tail) tail.nodes = added;
    }
    else applyCompaction();
    scheduleDateFloat();
    scheduleSeenMark();     // 尾追加可能带来第一条未读：分割线要跟到它上面
    // 第一条可见消息已经上屏：清掉残留的空状态（首次回填不经过 renderAll）
    if (listEl.firstElementChild?.classList.contains("empty-state")) refreshEmptyState();
  }

  // 实时追加消息的统一入口：不跟读时把滚动位置钉回原处。
  // 坑：浏览器原生滚动锚定在“视口正好贴底”的状态下会把视口连同新内容一起顶上去（实测某群 +125px，
  // 且没有任何 JS 调用 scrollToBottom），所以 stick=false 时还要显式回填一次；
  // 同一任务里改 scrollTop 才会在绘制前生效（实测不会看到跳动）。
  function appendLive(items, stick, tail) {
    const st0 = sc.scrollTop;
    const before = tail && listEl.getBoundingClientRect();
    if (before && pillIndex && !pillIndexValid(before)) invalidatePillIndex();
    // 合并视图的「迟到插入」会自己按锚点补滚动位置（返回值 true）；
    // 这时不能再回填 st0，否则刚补好的位置会被这一行原样撤销（实测历史视图里回退 151px）。
    const selfScrolled = appendItems(items, tail);
    // 这次高度变化仅来自已处理的新消息组。图片晚加载、窗口调整等仍会完整复核。
    if (before && stickyBox && tail.nodes && before.width === stickyBox.width && before.height === stickyBox.height) {
      const after = listEl.getBoundingClientRect();
      if (after.width === before.width) stickyBox = after;
    }
    if (!selfScrolled && !stick && Math.abs(sc.scrollTop - st0) > 0.5) sc.scrollTop = st0;
  }

  // 视口锚点：要么「在底部」，要么钉住「视口顶部第一条可见消息 + 它的屏幕坐标」。
  // 折叠/防诈隐藏的节点 rect 全 0，不参与锚点。
  function captureViewAnchor(exactBottom = false) {
    const atBottom = exactBottom ? sc.scrollHeight - sc.scrollTop - sc.clientHeight < 3 : nearBottom();
    let anchor = null;
    if (!atBottom) {
      const box = sc.getBoundingClientRect();
      for (const n of listEl.querySelectorAll(".msg[data-mid], .msg-system[data-mid]")) {
        if (!n.getClientRects().length) continue;             // 折叠/防诈隐藏的不参与锚点
        const r = n.getBoundingClientRect();
        if (r.bottom > box.top + 1) { anchor = { mid: n.dataset.mid, top: r.top }; break; }
      }
    }
    return { atBottom, anchor, prevTop: sc.scrollTop };
  }
  function restoreViewAnchor(a) {
    if (!a) return;
    if (a.atBottom) { scrollToBottom(false, true); return; }
    if (a.anchor) mountMid(a.anchor.mid);
    const node = a.anchor ? listEl.querySelector(
      `.msg[data-mid="${CSS.escape(a.anchor.mid)}"], ` +
      `.msg-system[data-mid="${CSS.escape(a.anchor.mid)}"]`) : null;
    if (node && node.getClientRects().length) {
      sc.scrollTop += node.getBoundingClientRect().top - a.anchor.top;
      return;
    }
    // 锚点被移走/藏起来（不能用它的假 rect 算偏移）：退回重建前的 scrollTop
    sc.scrollTop = Math.min(a.prevTop, Math.max(0, sc.scrollHeight - sc.clientHeight));
  }

  // 整表重建但保住用户正在看的位置（补抓/历史插入走这里；同任务里改 scrollTop 才不会先画错一帧）。
  function renderKeepPosition(exactBottom = false) {
    const a = captureViewAnchor(exactBottom);
    renderAll(S.items);
    restoreViewAnchor(a);
  }

  // 实时批次并入当前视图（handleEvent 的唯一入口），只负责「插到哪里」：
  // 默认每一批都是「比当前最新还新」——只有这种批次走尾部追加（不重排、不动滚动）；
  // 含更早消息的批次必须先按 (ts,id) 归并再上屏，否则老消息会排到最新消息后面
  // （用户报的「较旧的 50 条排在较新的 50 条后面」）。
  // 注意：这里**不返回**「是不是历史批次」——插入位置不能当作来源/提醒依据。
  // messages 事件目前不区分实时与补抓（补抓也走同一事件，live 恒为 true），
  // 合并视图里 A 群的新消息也会落在 B 群最新消息之前；提醒一律沿用原来的未读/跟读/通知规则。
  function mergeLiveItems(items, stick) {
    const tail = S.items[S.items.length - 1] || null;
    const late = !!tail && items.some((m) => cmpTsId(m, tail) < 0);
    if (!late) {
      S.items.push(...items);
      const batch = {};
      appendLive(items, stick, batch);
      return batch.nodes;
    }
    // 双栏：appendMergeCols 自己会按 mgCmp 把迟到消息插到正确位置并补滚动位置
    if (currentWindow() || (!SHARE.on && S.items.length+items.length>WINDOW_LIMIT)) {
      const a = windowAnchor();
      S.items = dedupeByMid(S.items.concat(items)).sort(cmpTsId);
      const v = windowData(S.items);
      drawWindow(v,(a && v.index.get(a.mid)) ?? 0,a);
      return;
    }
    if (S.merge) {
      S.items = dedupeByMid(S.items.concat(items)).sort(cmpTsId);
      appendLive(items, stick);
      return;
    }
    const first = S.items[0] || null;
    const prefix = !!first && items.every((m) => cmpTsId(m, first) < 0);
    const firstNode = first
      ? listEl.querySelector(`.msg[data-mid="${CSS.escape(String(first.mid))}"]`) : null;
    const a = captureViewAnchor();
    S.items = dedupeByMid(S.items.concat(items)).sort(cmpTsId);
    if (prefix && firstNode) {
      // 整批都早于当前第一条（首次回填的典型顺序）：顶部插入，不重建 DOM
      // （图片/卡片不用重载，用户正在看的内容不动）。
      prependItems(items, first, firstNode);
      restoreViewAnchor(a);
    } else {
      // 批里有落在列表中间的（补抓补洞、合并视图之外的迟到消息）：整表重建 + 锚点
      // （双栏在上面已经交给 appendMergeCols，走到这里一定是单群）
      renderAll(S.items);
      restoreViewAnchor(a);
    }
    scheduleSticky(0);
  }

  function prependItems(items, oldFirstMsg, oldFirstNode) {
    // 在列表顶部插入；先按“连发组”切好，再修正与原有首条的分组/日期边界
    items = (items || []).filter((m) => !blkDropped(m));
    if (!items.length) return;
    const frag = document.createDocumentFragment();
    let prev = null, curRun = null, lastReal = null, sysSince = false;
    items.forEach((m) => {
      const newDay = !prev || dayKey(prev.ts) !== dayKey(m.ts);
      if (newDay) { frag.appendChild(daySepEl(m.ts)); curRun = null; lastReal = null; sysSince = false; }
      // 合并视图不走这里（loadOlder 在 S.merge 时整栏 renderMergeCols 重建），
      // 原来这里调用的 grpSepEl() 从来没定义过（初始提交起就缺），删掉避免再次调用到未定义函数。
      if (isSysKind(m)) { frag.appendChild(renderMsg(m, true, m._target)); prev = m; curRun = null; sysSince = true; return; }
      const first = !lastReal || !sameGroup(lastReal, m);
      if (first) { curRun = runEl(m); frag.appendChild(curRun); }
      else if (sysSince || !curRun) { curRun = runEl(m, true); frag.appendChild(curRun); }
      curRun.appendChild(renderMsg(m, first, m._target));
      prev = m; lastReal = m; sysSince = false;
    });
    if (oldFirstMsg && oldFirstNode) {
      const oldRun = oldFirstNode.closest(".msg-run");
      const oldHead = runAvOf(oldRun);
      const anchorAfter = oldRun ? oldRun.nextElementSibling : null;
      // 顶部旧分隔（日期/群切换）先清掉，按新边界统一重建
      let cut = oldRun ? oldRun.previousElementSibling : null;
      while (cut && (cut.classList.contains("day-sep") || cut.classList.contains("grp-sep"))) {
        const prevEl = cut.previousElementSibling;
        cut.remove();
        cut = prevEl;
      }
      const sameDay = prev && dayKey(prev.ts) === dayKey(oldFirstMsg.ts);
      const sameRun = lastReal && sameGroup(lastReal, oldFirstMsg);
      if (sameRun && !sysSince) {
        // 旧首条变成上翻批次的连发续条：搬进最后一个组里，旧组自己的头像去掉
        const regrouped = renderMsg(oldFirstMsg, false, oldFirstMsg._target);
        regrouped.dataset.gfirst = "0";
        oldFirstNode.replaceWith(regrouped);
        curRun.appendChild(regrouped);
        // 旧组里剩的续条也一起搬过去：只搬组首会让它们留在没有头像的旧组里
        if (oldRun) {
          [...oldRun.children].forEach((n) => { if (n.classList.contains("msg")) curRun.appendChild(n); });
        }
        if (oldHead) oldHead.remove();
        if (oldRun && oldRun.isConnected) oldRun.remove();
      } else if (sameRun && sysSince) {
        // 系统胶囊挡在批次末尾与旧首条之间：不能并进上面的组（会跑到胶囊前面、顺序错），
        // 按「胶囊不打断连发」另开一个不带头像的续段容器，放在胶囊后面（旧组的位置）。
        demoteMsg(oldFirstNode);
        const cont = runEl(null, true);
        if (oldRun) [...oldRun.children].forEach((n) => { if (n.classList.contains("msg")) cont.appendChild(n); });
        if (oldHead) oldHead.remove();
        frag.appendChild(cont);
        if (oldRun && oldRun.isConnected) oldRun.remove();
      } else {
        oldFirstNode.replaceWith(renderMsg(oldFirstMsg, true, oldFirstMsg._target));
      }
      const ref = (oldRun && oldRun.isConnected) ? oldRun : anchorAfter;
      listEl.insertBefore(frag, ref || null);
      if (prev && !sameDay) listEl.insertBefore(daySepEl(oldFirstMsg.ts), ref || null);
    } else {
      listEl.insertBefore(frag, listEl.firstChild);
    }
    applyCompaction();
    scheduleDateFloat();
    scheduleSeenMark();    // 上方补历史后整段下移：重新贴线
    scheduleSticky(0);     // 补历史后组高变了：沿用现有的防抖调度重算吸顶头像
  }

  // ── 连发消息「吸附头像」────────────────────────────────
  // ── 组内吸顶头像 ─────────────────────────────────────────
  // 头像现在在 .msg-run 里（滚动内容中），用 CSS position:sticky 吸顶：
  // 位置由浏览器合成器负责，滚动帧里没有任何 JS → 不会再慢一帧。
  // 这里只负责判定“哪些组需要吸顶”（B 规则：这一段高过可视区才需要），
  // 以及双栏下把 sticky 的 top 让到群名条 + 日期条下面。
  let runAvT = 0, runAvRAF = 0;
  let stickyBox = null;
  function applyRunAv(runs) {
    if (!listEl || !listEl.isConnected) return;
    const H = sc.clientHeight;
    const merge = S.merge && listEl.classList.contains("merged-cols");
    // sticky 的 top 相对滚动区“内容盒”（#msg-scroll 有 8px padding-top），要扣掉
    const padTop = parseFloat(getComputedStyle(sc).paddingTop) || 0;
    let target = 6;
    if (merge) {
      const scRect = sc.getBoundingClientRect();
      const hd = listEl.querySelector(".mg-head");
      const dsep = listEl.querySelector(".mg-dsep");
      const headBottom = hd ? hd.getBoundingClientRect().bottom : scRect.top;
      target = Math.max(6, Math.round(headBottom - scRect.top) + (dsep ? dsep.offsetHeight : 0) + 4);
    }
    const top = Math.round(target - padTop) + "px";
    if (listEl.style.getPropertyValue("--run-av-top") !== top) listEl.style.setProperty("--run-av-top", top);
    // 先量后写：判定与 class 切换分开，避免每个组各触发一次同步布局
    const pending = [];
    (runs || listEl.querySelectorAll(".msg-run")).forEach((run) => {
      const ra = runAvOf(run);
      if (!ra) return;
      let last = null, n = 0;
      run.querySelectorAll(".msg").forEach((el) => { if (el.getClientRects().length) { last = el; n++; } });
      // 判据：同一人连发的「一组」≥ 2 条就一直跟着（组有多高就钉多高）；
      // 单条消息只有高过一屏才值得钉（一条普通消息钉个头像没意义）。
      const need = !!last && (n >= 2 || (last.getBoundingClientRect().bottom - run.getBoundingClientRect().top) >= H);
      if (ra.classList.contains("pinnable") !== need) pending.push([ra, need]);
    });
    pending.forEach(([ra, need]) => ra.classList.toggle("pinnable", need));
  }
  function scheduleSticky(ms) {
    clearTimeout(runAvT);
    runAvT = setTimeout(() => {
      if (runAvRAF) return;
      runAvRAF = requestAnimationFrame(() => { runAvRAF = 0; applyRunAv(); });
    }, ms == null ? 60 : ms);
  }
  // 判据（段高 ≥ 可视区）两边都会变：窗口/侧栏改变可视区高度，图片晚加载、折叠开关改变组高。
  // pinnable 只是给头像加/去一个 class，**不重算就会一直保持旧结论** —— 窗口从小变大后，
  // 一堆不到一屏的组仍在吸顶，头像跟着整组一路走（用户 2026-11-02 报“头像向下跟了太多消息”）。
  // RO 回调里只排一个延时的 scheduleSticky，不直接读写布局，避免 RO 循环告警。
  try { new ResizeObserver(() => scheduleSticky(120)).observe(sc); } catch (e) {}
  try {
    new ResizeObserver(() => {
      const box = listEl.getBoundingClientRect();
      if (!stickyBox || box.width !== stickyBox.width || box.height !== stickyBox.height) scheduleSticky(120);
      stickyBox = box;
    }).observe(listEl);
  } catch (e) {}
  window.addEventListener("resize", () => { scheduleSticky(120); scheduleCardMores(140); }, { passive: true });
  function hideSticky() { /* 头像已在滚动内容内，灯箱/加载期间无需额外处理 */ }

  // ── 单群滚动锚点（后备层）──
  // 主要的同帧补偿由浏览器原生滚动锚定完成（CSS #msg-scroll{overflow-anchor:auto}，
  // 在布局阶段就把 scrollTop 调好，不晚帧）。这里只是兜底：原生锚定帮不上（锚点节点
  // 被替换、或浏览器不支持）时，按"顶部可见消息屏幕位置不变"再补一次。
  // 原生锚定生效时 singleAnch.st 已被它改过 → 本函数会重新采样并返回，不会双补。
  let singleAnch = null;
  function anchorCapture() {
    if (S.merge) return;
    const r0 = sc.getBoundingClientRect();
    // elementFromPoint 在长列表顶部每次命中测试都可能穿过数千个图层。
    const node = firstMessageBetween(scrollNodeColumns()[0], r0.top + 2, r0.top + 40);
    if (!node) { singleAnch = null; return; }
    singleAnch = {
      mid: node.dataset.mid || "",
      off: node.getBoundingClientRect().top - r0.top,
      st: sc.scrollTop,
    };
  }
  function anchorRestore() {
    if (S.merge || !singleAnch) return;
    if (S.restoring) return;   // 恢复缓存位置期间由 restoreScroll 负责，别抢
    if (bootPin) { sc.scrollTop = sc.scrollHeight; return; }   // 初始贴底：高度变化一律继续贴底
    if (S.loading || listEl.classList.contains("jump-stabilize")) return;
    if (S.mode === "live" && (S.follow || pinActive()) && !S.userAwayBottom) {
      sc.scrollTop = sc.scrollHeight;   // 跟读模式 / 刚加载的贴底窗口：内容长高（图片/新消息）就继续贴底
      return;
    }
    if (Math.abs(sc.scrollTop - singleAnch.st) > 0.5) { anchorCapture(); return; }  // 用户自己滚过了
    const node = singleAnch.mid ? listEl.querySelector(`[data-mid="${CSS.escape(singleAnch.mid)}"]`) : null;
    if (!node) { anchorCapture(); return; }
    const off = node.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    const d = off - singleAnch.off;
    if (Math.abs(d) > 0.5) {
      sc.scrollTop += d;
      singleAnch.st = sc.scrollTop;
    }
  }
  try {
    S.singleRO = new ResizeObserver(() => {
      if (S.merge) return;   // 双栏有自己的 mgOnResize / mgSettle
      if (S.restoring && S.restoreFix) { S.restoreFix(); return; }
      anchorRestore();
    });
    S.singleRO.observe(listEl);
  } catch (e) {}
  sc.addEventListener("scroll", anchorCapture, { passive: true });
  ["wheel", "touchstart", "pointerdown"].forEach((t) =>
    sc.addEventListener(t, bootPinUserEnd, { passive: true }));
  ["wheel", "touchstart", "pointerdown"].forEach((t) =>
    sc.addEventListener(t, restoreUserEnd, { passive: true }));
  window.addEventListener("keydown", (e) => {
    bootPinUserEnd();
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    if (["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(e.key)) {
      bootUserTouched = true;
      restoreUserEnd();
    }
  });

  // ── 合并视图：左右双栏（共用时间轴）────────────────────
  // 规则：① 单栏内尽可能紧凑（贴靠、零间隙起步，如同单群视图）；
  //      ② 从上往下扫两栏合并后时间必须递增——密集侧把稀疏侧往下挤；
  //      ③ 总高度 = 两栏中更低者的底（由更密的一侧决定）。
  const MG_MIN_GAP = 0;            // 单栏内连发消息最小间隙（贴靠）
  const MG_MIN_GAP_NEW = 8;        // 单栏内换人/首条最小间隙
  // 说明：同人连发「是否被断开」不再用像素阈值判断，改为在分组阶段看全局顺序里
  // 有没有夹着对面群的消息（见 renderMergeCols 的 interrupted）。间距只是结果，
  // 会随图片加载/字号/缩放漂移，2026-11-05 因此误判过。

  function dayStartMs(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  function mgGapFloor(prev, m) {
    return (!prev || !sameGroup(prev, m)) ? MG_MIN_GAP_NEW : MG_MIN_GAP;
  }
  // 汇总条（折叠胶囊）的 before 键是否就是紧随其后的这条消息
  function mgSummaryBound(before, s) {
    if (!before || !s || s.isSep || !s.m) return false;
    const m = s.m;
    return (Number(m.ts) || 0) === (Number(before.ts) || 0)
      && mgOrdOf(s) === (Number(before.ord) || 0)
      && (Number(m.id) || 0) === (Number(before.id) || 0)
      && String(m.mid == null ? "" : m.mid) === String(before.mid == null ? "" : before.mid);
  }

  // 全局顺序定位：两栏节点按时间顺序统一测量 + 就位。
  // 规则（严格时序/拉链）：每条消息都接在「时间上的上一条」之后——
  //   ① 同群连发：顺位贴紧上一条（零间隙，同单群模式）；
  //   ② 跨群：放到上一条消息的下方（跨栏也严格往下走，绝不与上一条并排同高）；
  //   ③ 若本栏内容更靠下，则以本栏为准（取二者更深者）。
  // 汇总条（展开态）不是独立时间线节点：它必须紧贴在它所折叠的第一条消息上方；
  // 若让汇总条按旧逻辑停在更早的全局位置、而消息被对面群大卡片推到下面，就会在
  // 同栏里出现「胶囊在顶、消息在半屏下方」的空白。所以展开态的汇总条与紧随其后的
  // 消息作为一个整体定位（消息被推多低，胶囊跟着下去贴着它）。
  function mgPlaceGlobal(seq, startBottoms, lastTop0, lastBottom0, lastGid0) {
    // 用小数高度（offsetHeight 会取整）：长列表里每条 ±0.5px 的误差会累积成整栏漂移，
    // 而跨栏定位拿 lastBottom 当基准，漂移会吃掉 8px 余量 → 出现跨栏倒挂。
    // 恢复前台时会整表重排。先批量读取可见性和高度，避免每写一次 margin
    // 就在下一行 getClientRects 时强制浏览器同步布局。
    const heights = seq.map((s) => s.node.getClientRects().length
      ? s.node.getBoundingClientRect().height : null);
    // 定位这一刻的高度就是账本用的基线：写回 _mgH（border-box，和 ResizeObserver 的
    // borderBoxSize 同口径），这样「插完 DOM 到 RO 首次回调之间」的异步长高（引用作者行、
    // 图片真尺寸、卡片补内容）不会被当成“首次量到的基准”吞掉——否则账本停在旧高度、
    // 这一栏下面整段错位，而且不会再有任何回调来修（实测：+19px 整栏下移一直留在屏上）。
    for (let i = 0; i < seq.length; i++) if (heights[i] !== null) seq[i].node._mgH = heights[i];
    // 预扫：展开态汇总条（可见，且紧随的组内第一条消息也可见、排序键匹配）推迟到
    // 那条消息定位时一起贴上去；折叠态（消息 display:none）仍按原来的独立标记定位。
    const defer = new Map();   // 消息下标 → [汇总条项]
    const skipped = new Set();
    for (let i = 0; i < seq.length; i++) {
      const s = seq[i];
      if (!s || !s.isSep || s.isDaySep || !s.before) continue;
      if (heights[i] === null) continue;
      let j = i + 1;
      while (j < seq.length && seq[j] && seq[j].isSep && !seq[j].isDaySep) j++;
      const nx = seq[j];
      if (nx && !nx.isSep && heights[j] !== null
          && Number(nx.gid) === Number(s.gid) && mgSummaryBound(s.before, nx)) {
        skipped.add(i);
        if (!defer.has(j)) defer.set(j, []);
        defer.get(j).push({ s, i });
      }
    }
    const bottoms = Object.assign({}, startBottoms);
    let lastTop = lastTop0 || 0;         // 上一条消息的顶（仅分隔线参考）
    let lastBottom = lastBottom0 || 0;   // 上一条消息的底（严格时序基准）
    let lastGid = lastGid0 || null;      // 上一条消息所在群（判断跨栏）
    const trace = [];   // DEBUG
    const lastPlaced = {};               // 每栏最后一条“真实参与布局”的节点（账本再锚定用）
    let lastNode = null;                 // 全局最后一条
    seq.forEach((s, i) => {
      if (skipped.has(i)) return;          // 展开态汇总条：等绑定消息一起放
      if (heights[i] === null) { s.node.style.marginTop = "0px"; return; }   // display:none（如被隐藏的防诈提醒）不参与布局
      const b = bottoms[s.gid] || 0;
      const gap = s.isSep ? 8 : mgGapFloor(s.prev, s.m);
      // 「以下是新消息」的 34px 留白是一个真实的 .seen-gap 占位元素（只带 before 的 isSep 项，
      // 和折叠汇总条一起走下面的 defer 栈），这里不再把 +34 塞进 marginTop、更不用头像负 margin 抵扣。
      const ownFloor = b > 0 ? b + gap : 0;   // 栏首从 0 开始
      let target;
      const pend = !s.isSep ? defer.get(i) : null;
      if (s.isSep) {
        if (s.isDaySep) {
          // 日期分隔线代表当天 00:00:00：左右栏同一天的日期条必须落在同一个高度，
          // 取「跨天前最后一条全局消息的底边 + 间距」；各栏自身底边只用于防重叠兜底。
          target = Math.max(ownFloor, lastBottom > 0 ? lastBottom + gap : 0);
        } else {
          target = Math.max(ownFloor, lastTop);   // 折叠态胶囊条/汇总条：贴本栏，不推挤对栏
        }
      } else {
        const cross = lastGid !== null && s.gid !== lastGid;
        const anchor = lastBottom > 0 ? lastBottom + (cross ? MG_MIN_GAP_NEW : 0) : 0;
        if (pend && pend.length) {
          // 汇总条栈 + 本条消息作为整体：消息目标 = max(全局时序锚点, 本栏上一条底部 + 8 + 胶囊栈高 + 消息间距)
          const sumH = pend.reduce((a, p) => a + heights[p.i], 0) + 8 * (pend.length - 1);
          const minTop = (b > 0 ? b + 8 : 0) + sumH + gap;
          target = Math.max(anchor, minTop);
          const stackTop = target - gap - sumH;
          let cur = stackTop;
          pend.forEach((p) => {
            const h = heights[p.i];
            const from = bottoms[s.gid] || 0;
            const pm = Math.max(0, Math.round((cur - from) * 100) / 100);
            p.s.node.style.marginTop = pm + "px";
            trace.push({ mid: "SEP", gid: s.gid, b: Math.round(from), gap: 8,
                         own: Math.round(from + 8), lastB: Math.round(lastBottom),
                         tgt: Math.round(cur), mrg: pm, h });
            bottoms[s.gid] = cur + h;
            lastPlaced[s.gid] = p.s.node;
            cur += h + 8;
          });
        } else {
          target = Math.max(ownFloor, anchor);
        }
      }
      const baseB = bottoms[s.gid] || 0;   // 若刚放了汇总条，这里是最后一条胶囊的底
      const mrg = Math.max(0, Math.round((target - baseB) * 100) / 100);
      s.node.style.marginTop = mrg + "px";
      // 组首：头像占的 39px（36 + 3）由**这条消息的负 margin** 拉回来，头像自己保持正常盒高。
      // 不能给 sticky 头像加负 margin-bottom：吸附范围按外边距盒高度算，头像会被推到组盒子外面
      // （实测 mrg=706 的组，头像落到组底下方 710px 的空白里，看起来“悬空”）。
      // 只有「组容器的第一条消息」才决定组首头像的位置（往组中间补的头像
      // 署名节点也是 gfirst=1，若它也来写头像外边距，会把组首头像拽到组中间（错人）。
      if (s.node.dataset.gfirst === "1") {
        const run = s.node.parentNode && s.node.parentNode.classList.contains("msg-run")
          ? s.node.parentNode : null;
        const ra = run ? runAvOf(run) : null;
        if (ra && ra.nextElementSibling === s.node) {
          // 正常组首：头像顶 = 消息内边距线（+3）；消息用 -42 抵消「头像 36 + 底部 3px 退出余量 + 3」。
          // 重新署名的组首：名字标签贴在消息上方 -17px，头像要跟它同高 → 头像上移到 -17，
          // 消息的负 margin 变成 -(36 + 3 - 17) = -22，抵消后消息仍然正好落在账本 target 上。
          const signed = s.node.dataset.regroup === "1";
          if (run) run.style.marginTop = "";
          ra.style.marginTop = (mrg + (signed ? -17 : 3)) + "px";
          ra.style.marginBottom = "0px";
          s.node.style.marginTop = (signed ? -22 : -42) + "px";
        }
      }
      trace.push({mid: s.isSep ? "SEP" : String(s.m.mid), gid: s.gid, b: Math.round(b), gap,
                  own: Math.round(ownFloor), lastB: Math.round(lastBottom), tgt: Math.round(target), mrg, h: heights[i]});
      bottoms[s.gid] = target + heights[i];
      lastPlaced[s.gid] = s.node;
      if (!s.isSep) { lastTop = target; lastBottom = target + heights[i]; lastGid = s.gid; lastNode = s.node; }
    });
    // 账本再锚定：一次实测，把每栏的底与全局底拉回真实值。
    // 上面的账本是「模型值」，只要模型与真实布局有 1px 级出入（CSS 边距、取整、隐藏节点），
    // 逐条累积后跨栏处就会吃掉 8px 余量。以最后一次实测为准，误差不跨次累积。
    if (seq.length) {
      const realBottom = (node) => {
        // sticky 元素的 rect 是“吸附后”的位置（.mg-dsep 滚到顶部时贴在上沿），不能拿来记账
        if (getComputedStyle(node).position === "sticky") return null;
        const col = node.closest(".mg-col") || listEl;
        return node.getBoundingClientRect().bottom - col.getBoundingClientRect().top;
      };
      Object.keys(lastPlaced).forEach((g) => {
        const n = lastPlaced[g];
        if (!n.isConnected) return;
        const rb = realBottom(n);
        if (rb != null) bottoms[g] = rb;
      });
      if (lastNode && lastNode.isConnected) {
        const rb = realBottom(lastNode);
        if (rb != null) lastBottom = rb;
      }
    }
    window.__mgTrace = trace;   // DEBUG
    return { bottoms, lastTop, lastBottom, lastGid };
  }


  // 定位 → 重新署名 → 再定位（补上的头像/昵称会改变高度，需要重排吸收）
  // 现在分组阶段就用「有没有被对面群插话」判定了，不再需要事后按距离补救，
  // 因此这里只做一次全局定位（图片加载后的重排仍由 mgSettle 负责）。
  function mgPlaceAndRegroup(seq, startBottoms, lastTop0, lastBottom0, lastGid0) {
    mgSyncSeenGaps();
    return mgPlaceGlobal(seq, startBottoms, lastTop0, lastBottom0, lastGid0);
  }

  // ── 合并视图的唯一排序口径：先时间，再栏序（同毫秒时左栏在前）──
  // 分组（谁带头像/名字）和排版（谁在上面）必须共用这一套顺序。微博时间戳只到秒，
  // 两个群在同一秒各说一句就是精确同毫秒；两套口径不一致时（分组按入库顺序、排版按栏序），
  // 排版会把对面那条插进两人中间，分组却仍算作一段 → 屏幕上「连发被插开了却没重新署名」。
  // 实测两个群近 7 天同秒撞车 66 次、其中 27 次两套顺序相反。
  let mgOrdMap = {};
  function mgBuildOrd() {
    mgOrdMap = {};
    (S.mergeGids || []).forEach((g, i) => { mgOrdMap[Number(g)] = i; });
    return mgOrdMap;
  }
  function mgOrdOf(s) {
    if (s && typeof s.ord === "number") return s.ord;
    const g = Number(s && (s.gid != null ? s.gid : (s.m && s.m.gid)));
    return mgOrdMap[g] != null ? mgOrdMap[g] : 999;
  }
  function mgMidOf(s) {
    if (!s) return "";
    if (s.mid != null) return String(s.mid);
    if (s.m && s.m.mid != null) return String(s.m.mid);
    return "";
  }
  function mgIdOf(s) {
    if (!s) return 0;
    const v = s.id != null ? s.id : (s.m && s.m.id);
    return Number(v) || 0;
  }
  // 排序键：{ts, ord, id, mid}，附一个 pre 位区分「同一条消息之前的标记」。
  // 汇总条（折叠）不是「同 ts 一律排最前」：它绑定在 DOM 上紧随其后的那条消息的完整键上，
  // 只排在那一条之前。否则同秒时它会插到同栏更早的普通消息前面（marginTop 写在组前，
  // 组却被排到别处 → 整组错位），而且 isSep 的 -1/+1 比较本身也不满足确定性。
  function mgSortKey(s) {
    if (s && s.isSep && s.before) {
      const b = s.before;
      return { ts: Number(b.ts) || 0, ord: b.ord == null ? 0 : Number(b.ord) || 0,
               id: Number(b.id) || 0, mid: b.mid == null ? "" : String(b.mid), pre: -1,
               sord: Number(s.sord) || 0 };
    }
    return { ts: Number(s && s.ts) || 0, ord: mgOrdOf(s), id: mgIdOf(s), mid: mgMidOf(s), pre: 0,
             sord: 0 };
  }
  function mgCmp(a, b) {
    const x = mgSortKey(a), y = mgSortKey(b);
    const d = x.ts - y.ts;
    if (d) return d;
    const o = x.ord - y.ord;
    if (o) return o;
    // 同栏同秒：按入库顺序（后端 ORDER BY created_at, id）。原先这里返回 0 靠 sort 的稳定性，
    // 增量插入时「后来的一条」会被当成更新的消息排到后面 → 与整表渲染的顺序不一致。
    const i = x.id - y.id;
    if (i) return i;
    if (x.mid !== y.mid) return x.mid < y.mid ? -1 : 1;
    if (x.pre !== y.pre) return x.pre - y.pre;
    // 多条汇总条绑定同一个组首：按 DOM 先后（顺序放在组首），不靠 sort 的稳定性
    return x.sord - y.sord;
  }

  // ── 连发组的「局部重排」：迟到/乱序插入后按最终全局排序修正署名 ──────────
  // 分组是全局顺序的纯函数（ts → 栏序 → 入库顺序，再看对面群有没有插话）。
  // 只要插入改变了全局顺序，就要按同一套口径重算；下面只改「判定变了」的那几条，
  // 真正拆分/合并 .msg-run，消息节点原地复用（不重建、不重载图片）。
  function mgFrameOf(node) {
    const run = node && node.parentElement;
    return run && run.classList.contains("msg-run") ? run : null;
  }
  // node 成为组首：新容器（带头像）+ 名字行；node 后面的兄弟一起搬过去
  function mgMakeRunStart(node) {
    const run = mgFrameOf(node);
    const m = msgOfNode(node) || {};
    if (!run) {
      // 裸节点（迟到插入直接挂在日盒里）：就地包一个带头像的新组
      const nr = runEl(m);
      node.parentNode.insertBefore(nr, node);
      nr.appendChild(node);
      promoteMsg(node);
      return true;
    }
    const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
    const isFirst = msgs[0] === node;
    const hasAv = !!runAvOf(run);
    if (isFirst && hasAv) { ensureRunAv(run, node); promoteMsg(node); return true; }      // 已经是独立组的组首（头像仍要校验：可能刚被别人插到组前）
    if (isFirst && !hasAv) {
      // 跨系统胶囊的续段容器（.msg-run.cont）升级成真组：换成带头像的容器，节点原样搬过去
      const nr = runEl(m);
      run.parentNode.insertBefore(nr, run);
      while (run.firstChild) nr.appendChild(run.firstChild);
      run.remove();
      promoteMsg(node);
      return true;
    }
    const nr = runEl(m);
    // 新容器先挂到本组后面，再把 node 及其后面的兄弟搬进去（node 在组内，不能直接拿它当参照插到组外）
    run.parentNode.insertBefore(nr, run.nextElementSibling);
    let cur = node;
    while (cur && cur.classList.contains("msg")) {
      const nxt = cur.nextElementSibling;
      nr.appendChild(cur);
      cur = nxt;
    }
    promoteMsg(node);
    if (![...run.children].some((n) => n.classList.contains("msg"))) run.remove();
    return true;
  }
  // 把 node 之后（同组内）的消息切到新的续段容器里，node 成为旧组的末条。
  // 返回新容器；node 本来就是组末时返回 null。系统胶囊要插进两人中间时用这个先腾出位置。
  function mgSplitRunAfter(node) {
    const run = mgFrameOf(node);
    if (!run) return null;
    if (!node.nextElementSibling) return null;
    const nr = el("div", "msg-run cont");
    run.parentNode.insertBefore(nr, run.nextElementSibling);
    let cur = node.nextElementSibling;
    while (cur) { const nxt = cur.nextElementSibling; nr.appendChild(cur); cur = nxt; }
    return nr;
  }
  // node 变回续条：并进上一组（前面是系统胶囊/日期条时保留无头像的续段容器）
  function mgMakeContinuation(node) {
    const run = mgFrameOf(node);
    if (!run) {
      // 裸节点：能并进上一组就并，否则包一个无头像的续段容器
      demoteMsg(node);
      // 汇总条是展示标记、不是系统分隔：跳过它再判断上一组
      let prev = node.previousElementSibling;
      while (prev && (prev.classList.contains("compact-summary") || prev.classList.contains("seen-gap"))) prev = prev.previousElementSibling;
      if (prev && prev.classList.contains("msg-run")) { prev.appendChild(node); return true; }
      const nr = el("div", "msg-run cont");
      node.parentNode.insertBefore(nr, node);
      nr.appendChild(node);
      return true;
    }
    const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
    if (msgs[0] !== node) { demoteMsg(node); return true; }        // 组内非首条：本来就是续条
    // 汇总条是展示标记、不是系统分隔：跳过它再判断上一组
    let prev = run.previousElementSibling;
    while (prev && (prev.classList.contains("compact-summary") || prev.classList.contains("seen-gap"))) prev = prev.previousElementSibling;
    const prevRun = prev && prev.classList.contains("msg-run") ? prev : null;
    if (prevRun) {
      demoteMsg(node);
      msgs.forEach((n) => prevRun.appendChild(n));
      run.remove();
      return true;
    }
    demoteMsg(node);
    const ra = runAvOf(run);
    if (ra) ra.remove();
    run.classList.add("cont");
    return true;
  }
  // 按最终顺序算出每条真人消息该不该带头像/昵称（与 renderMergeCols 完全同一套口径）
  function mgFirstFlags(items) {
    const gids = (S.mergeGids || []).map(Number);
    const ordered = (items || []).filter((m) => gids.includes(Number(m.gid))).slice().sort(mgCmp);
    const sinceOther = {}, lastReal = {}, day = {};
    gids.forEach((g) => { sinceOther[g] = false; lastReal[g] = null; day[g] = null; });
    const flags = new Map();
    ordered.forEach((m) => {
      const g = Number(m.gid);
      const dk = dayKey(m.ts);
      const newDay = day[g] !== dk;
      day[g] = dk;
      for (const k of Object.keys(sinceOther)) if (Number(k) !== g) sinceOther[k] = true;
      const interrupted = !!sinceOther[g];
      sinceOther[g] = false;
      if (isSysKind(m)) { if (newDay) lastReal[g] = null; return; }
      const prev = newDay ? null : lastReal[g];
      flags.set(String(m.mid), newDay || interrupted || !prev || !sameGroup(prev, m));
      lastReal[g] = m;
    });
    return flags;
  }
  // 只动「结构不对」的那几条（按文档顺序）：该成组的必须有带头像的组，该续条的必须并回上一组。
  // 注意判据是**容器结构**，不是 dataset.gfirst —— 折叠/隐藏会让 syncRunHeads 把署名挂到
  // 组内第一条可见消息上（gfirst=1 但并非数据意义上的组首），只看 gfirst 会漏掉该拆的组。
  function mgApplyFirstFlags(flags) {
    let changed = 0;
    (S.mergeGids || []).forEach((gg) => {
      const col = listEl.querySelector(`.mg-col[data-gid="${gg}"]`);
      if (!col) return;
      const nodes = [...col.querySelectorAll(".msg")];
      nodes.forEach((node) => {
        const f = flags.get(String(node.dataset.mid || ""));
        if (f === undefined) return;
        const run = mgFrameOf(node);
        const msgs = run ? [...run.children].filter((n) => n.classList.contains("msg")) : [];
        const isFirst = !!run && msgs[0] === node;
        const cont = !!run && run.classList.contains("cont");
        if (f) {
          // 该独立成组：必须是「带头像的组」的组首
          if (!(isFirst && !cont && runAvOf(run))) { mgMakeRunStart(node); changed++; }
        } else if (!run || (isFirst && !cont)) {
          // 该是续条：并进上一组（跨系统胶囊时降级成无头像续段）
          mgMakeContinuation(node); changed++;
        }
      });
      // 结构落定后再对齐署名：只有「带头像组的组首」带名字行。
      // （compaction 之后 syncRunHeads 还会按“组内第一条可见”再调一次，这里只管数据口径。）
      nodes.forEach((node) => {
        const run = mgFrameOf(node);
        if (!run) return;
        const msgs = [...run.children].filter((n) => n.classList.contains("msg"));
        const want = msgs[0] === node && !run.classList.contains("cont");
        if (want && node.dataset.gfirst !== "1") { promoteMsg(node); changed++; }
        else if (!want && node.dataset.gfirst === "1") { demoteMsg(node); changed++; }
      });
    });
    return changed;
  }
  // 把「上次分组用到的尾巴状态」同步成最终状态，后续纯追加才不会又按旧口径算
  function mgRefreshTailState() {
    const gids = (S.mergeGids || []).map(Number);
    const ordered = (S.items || []).filter((m) => gids.includes(Number(m.gid))).slice().sort(mgCmp);
    const lastReal = {}, sysSince = {}, day = {}, last = {}, sinceOther = {};
    gids.forEach((g) => { lastReal[g] = null; sysSince[g] = false; day[g] = null; last[g] = null; sinceOther[g] = false; });
    ordered.forEach((m) => {
      const g = Number(m.gid);
      if (!(g in sysSince)) return;
      for (const k of Object.keys(sinceOther)) if (Number(k) !== g) sinceOther[k] = true;
      sinceOther[g] = false;
      const dk = dayKey(m.ts);
      if (day[g] !== dk) { day[g] = dk; lastReal[g] = null; sysSince[g] = false; }
      if (isSysKind(m)) sysSince[g] = true;
      else { lastReal[g] = m; sysSince[g] = false; }
      last[g] = m;
    });
    S.mgLastReal = lastReal;
    S.mgSysSince = sysSince;
    S.mgDay = day;
    S.mgLast = last;
    S.mgSinceOther = sinceOther;
  }
  // 迟到插入之后统一调用：按最终全局排序重算分组 + 同步尾巴状态
  function mgApplyGrouping() {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return 0;
    mgBuildOrd();
    return mgApplyFirstFlags(mgFirstFlags(S.items));
  }
  function mgRegroupAll() {
    const changed = mgApplyGrouping();
    if (S.merge) mgRefreshTailState();
    return changed;
  }

  // ── 定位序列的账本卫生 ──────────────────────────────────
  // 折叠汇总条每轮都从 DOM 重新构造（它的锚点是「DOM 下一组首」，会随折叠开合/插入漂移），
  // 脱离文档的记录一律丢弃：留着它们会让 mgPlaceGlobal 拿 detached 节点量高度（0），
  // 后续每一条都被顶到栏首。
  function mgSummaryNodes() {
    return [...listEl.querySelectorAll(".compact-summary")].filter((n) => n.getClientRects().length);
  }
  function mgSeqPrune() {
    mgSyncSeenGaps();                  // 先确保每个群的边界空隙 .seen-gap 在 DOM 里
    const out = [], seen = new Set();
    (S.mgSeq || []).forEach((s) => {
      if (!s || !s.node || !s.node.isConnected) return;                                // detached
      if (s.node.classList && (s.node.classList.contains("compact-summary")
          || s.node.classList.contains("seen-gap"))) return;                            // 汇总条/已读空隙：下面重建
      if (seen.has(s.node)) return;
      seen.add(s.node); out.push(s);
    });
    mgSummarySeq().forEach((s) => {
      if (s && s.node && !seen.has(s.node)) { seen.add(s.node); out.push(s); }
    });
    mgSeenGapSeq().forEach((s) => {
      if (s && s.node && !seen.has(s.node)) { seen.add(s.node); out.push(s); }
    });
    return out.sort(mgCmp);
  }
  // 整表就地重定位：节点全部复用（不重建、不重载图片），只重写 marginTop。
  let mgRelocN = 0;                 // DEBUG：整表就地重定位次数（普通尾追加不应触发）
  function mgRelocateAll() {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return false;
    mgRelocN++;
    const seq = mgSeqPrune();
    S.mgSeq = seq;
    const placed = mgPlaceAndRegroup(seq, {}, 0, 0, null);
    S.mgBottom = placed.bottoms;
    S.mgLastTop = placed.lastTop;
    S.mgLastBottom = placed.lastBottom;
    S.mgLastGid = placed.lastGid;
    return true;
  }
  // 账本是否已经不成立：节点异步变高（图片/长文/字体）后，本栏最后一条实测底边
  // 会和账本对不上。栏内任何一条变高都会把它之后的消息一起推下去，所以量「每栏最后一条」
  // 就能发现全部脏几何（O(栏数) 次测量）。增量尾追加若基于陈旧账本定位，后面那条
  // 就会骑到对栏的消息身上（实测重叠 181～196px），直到下一次沉降才恢复。
  function mgLedgerStale() {
    const seq = S.mgSeq || [];
    if (!seq.length) return true;
    const lastOfCol = {};
    for (let i = seq.length - 1; i >= 0; i--) {
      const s = seq[i];
      if (!s || s.isSep || lastOfCol[s.gid] || !s.node?.isConnected) continue;
      if (s.node.getClientRects().length) lastOfCol[s.gid] = s;
    }
    let stale = false;
    Object.keys(lastOfCol).forEach((g) => {
      const s = lastOfCol[g];
      const col = s.node.closest(".mg-col");
      if (!col) { stale = true; return; }
      const rb = s.node.getBoundingClientRect().bottom - col.getBoundingClientRect().top;
      const rec = S.mgBottom[g];
      if (rec == null || Math.abs(rb - rec) > 1) stale = true;
    });
    return stale;
  }

  // 同一天、两列均有普通独立发言时保留列和重叠的整组节点。
  function patchMergeWindow(rows) {
    if (!windowReuse?.size || !rows.length || !S.mgSeq || S.mgLate?.size ||
        listEl.querySelector(".compact-summary,.msg-system,.grouped,.mg-empty,.seen-gap")) return false;
    const day = dayKey(rows[0].ts);
    const cols = [...listEl.querySelectorAll(".mg-col")];
    if (cols.length !== S.mergeGids.length || listEl.querySelectorAll(".mg-day").length !== cols.length ||
        listEl.querySelectorAll(".msg-run").length !== windowReuse.size) return false;
    const per = new Map();
    for (const c of cols) {
      const g = Number(c.dataset.gid), sep = c.querySelector(".mg-dsep");
      if (!sep || S.mgDay[g] !== day) return false;
      per.set(g,{sep,seq:[]});
    }
    const ordered = rows.slice().sort(mgCmp);
    for (let i=0;i<ordered.length;i++) {
      const m = ordered[i], p = per.get(Number(m.gid));
      if (!p || dayKey(m.ts)!==day || isSysKind(m) || presentCategory(m) || blkEffectiveMode(m)
          || recalledAsSystem(m) || (i && Number(ordered[i-1].gid)===Number(m.gid) && sameGroup(ordered[i-1],m))) return false;
      p.seq.push(m);
    }
    if ([...per.values()].some(p=>!p.seq.length)) return false;
    for (const n of windowReuse.values()) {
      if (!n.parentElement.matches(".msg-run") || n.dataset.gfirst!=="1" || n.dataset.hideable) return false;
    }
    const keep = new Set(rows), all = [];
    closeRecallPop();
    mgSettleReset();
    mgObservedReset();
    for (const [m,n] of windowReuse) if (!keep.has(m)) n.parentElement.remove();
    for (const [gid,{sep,seq}] of per) {
      const ord = mgOrdMap[gid];
      all.push({node:sep,isSep:true,isDaySep:true,gid,ord,ts:dayStartMs(seq[0].ts)});
      let after = sep, prev = null;
      for (const m of seq) {
        const node = windowReuse.get(m) || renderMsg(m,true,m._target);
        const run = node.parentElement || runEl(m);
        if (!node.parentElement) run.appendChild(node);
        if (after.nextElementSibling !== run) after.after(run);
        all.push({node,m,prev,gid,ord,ts:Number(m.ts)||0});
        after = run;
        prev = m;
      }
      S.mgLastReal[gid] = S.mgLast[gid] = prev;
      S.mgSysSince[gid] = false;
      S.mgSinceOther[gid] = gid !== Number(ordered.at(-1).gid);
    }
    scheduleSticky(40);
    scheduleDateFloat();
    finishMergeWindow(all);
    S.renderedLast = rows.at(-1);
    return true;
  }
  function finishMergeWindow(all) {
    mgSyncSeenGaps();
    all.push(...mgSummarySeq());
    all.push(...mgSeenGapSeq());
    all.sort(mgCmp);
    window.__mgLast = all.map((x) => [Number(x.ts) || 0, x.isSep ? "SEP" : String(x.m.mid)]);   // DEBUG
    const placed = mgPlaceGlobal(all, {}, 0, 0, null);
    S.mgBottom = placed.bottoms;
    S.mgLastTop = placed.lastTop;
    S.mgLastBottom = placed.lastBottom;
    S.mgLastGid = placed.lastGid;
    S.mgSeq = all;                    // 沉降修正用（图片加载后就地重定位）
    hookMgImages();
    scheduleMgSettle(220);
    mgObserveAll();
    scheduleSeenMark();   // 合并双栏：边界节点重排后重新贴线（绝对定位，不参与拉链）

  }
  function renderMergeCols(items) {
    listEl.classList.add("merged-cols");
    const rawItems = Array.isArray(items) ? items : [];
    items = rawItems.filter((m) => !blkDropped(m));
    closeRecallPop();          // 整表重建：撤回存档气泡的锚点没了
    listEl.innerHTML = "";
    // 账本归零：整表重建（含「空表早返」）必须把上一轮的定位账本/观测集合清干净。
    // 否则「空整表 → 再来第一条消息」时 appendMergeCols 拿着陈旧 mgBottom/mgSeq 走增量路径，
    // 而 DOM 里连 .mg-col 都没有 → 节点落空、count=0 的漏渲。
    S.mgSeq = null;
    S.mgBottom = {};
    S.mgLastTop = 0;
    S.mgLastBottom = 0;
    S.mgLastGid = null;
    S.mgLast = {};
    S.mgDay = {};
    S.mgLastReal = {};
    S.mgSysSince = {};
    S.mgSinceOther = {};
    S.mgLate = null;
    mgObservedReset();
    mgSettleReset();          // 视图失效：丢掉上一视图的沉降 deadline / 挂起定时器
    if (!items.length) {
      listEl.innerHTML = rawItems.length
        ? `<div class="empty-state chat-empty">这些群的消息都被黑名单隐藏了` +
          `<span>在群名右侧「黑名单」里可以调整名单或显示方式。</span></div>`
        : `<div class="empty-state chat-empty">这两个群还没有本地消息` +
          `<span>首次启动每群只取最近 100 条；往上翻会按需再取，也可以在「设置 → 聊天记录」获取全部历史。</span></div>`;
      return;
    }
    S.mgSinceOther = {};                 // 每个群"自上次发言以来有没有被别的群插话"
    S.mergeGids.forEach((g) => { S.mgSinceOther[Number(g)] = false; });
    const gids = S.mergeGids.filter((g) => S.groups.some((x) => Number(x.gid) === Number(g)));
    const gOrder = mgBuildOrd();
    // 分组前先按「排版口径」排一遍：分组和排版必须是同一个顺序（见 mgCmp 注释）。
    const ordered = items.slice().sort(mgCmp);
    // 吸附顶栏：每栏群名 + 窗口内条数
    const head = el("div", "mg-head");
    head.innerHTML = gids.map((g) => {
      const grp = groupById(g);
      return `<div class="mg-h" style="--mgc:${mgColor(g)}"><span class="dot"></span>` +
             `<span class="nm">${esc(grp ? grp.name : String(g))}</span>` +
             `<span class="cnt" data-g="${g}"></span><span class="mg-wait-label" role="status">加载中</span></div>`;
    }).join("");
    listEl.appendChild(head);
    const body = el("div", "mg-body");
    listEl.appendChild(body);
    const cols = {};
    gids.forEach((g) => {
      const c = el("div", "mg-col");
      c.dataset.gid = String(g);
      body.appendChild(c);
      cols[g] = c;
    });

    // 1) 分栏收集（记录每栏前一条用于同人分组；标记日期分隔位置）
    //    interrupted：自本栏上一条消息以来，全局顺序里是否出现过别的群的消息。
    //    这就是「连发是否被打断」的唯一依据——同一个人连着说话，中间没人插话就是一段；
    //    被对面群插了话就断开、重新署名。不需要任何像素距离阈值。
    const per = {};
    gids.forEach((g) => { per[g] = { seq: [], cnt: 0, day: null, prev: null }; });
    const sinceOther = {};
    gids.forEach((g) => { sinceOther[Number(g)] = false; });
    ordered.forEach((m) => {
      const g = Number(m.gid);
      const P = per[g];
      if (!P) return;
      const dk = dayKey(m.ts);
      const needSep = P.day !== dk;
      P.day = dk;
      // 这条消息对"其他群"来说是一次插入；对本群来说，消化掉之前的插入标记
      for (const k of Object.keys(sinceOther)) {
        if (Number(k) !== g) sinceOther[k] = true;
      }
      const interrupted = !!sinceOther[g];
      sinceOther[g] = false;
      P.seq.push({ m, needSep, prev: P.prev, interrupted });
      P.prev = m;
      P.cnt += 1;
    });

    // 2) 分栏组装 DOM（先入文档流，稍后统一定位）
    const all = [];
    gids.forEach((g) => {
      const c = cols[g];
      const P = per[g];
      const frag = document.createDocumentFragment();
      let dayBox = null, curRun = null, lastReal = null, sysSince = false;
      // 分组只看上一个「真人」消息：系统胶囊（防诈提醒/撤回/红包）插在同一个人两条消息之间
      // 不打断连发——后一条接在续段容器（无头像）里，不再重复头像和昵称。
      P.seq.forEach((s) => {
        if (s.needSep) {
          dayBox = el("div", "mg-day");
          const sep = el("div", "mg-dsep", `<span>${esc(fmtDay(s.m.ts))}</span>`);
          dayBox.appendChild(sep);
          frag.appendChild(dayBox);
          curRun = null; lastReal = null; sysSince = false;
          all.push({ node: sep, isSep: true, isDaySep: true, gid: g, ord: gOrder[g], ts: dayStartMs(s.m.ts) });
        }
        if (!dayBox) { dayBox = el("div", "mg-day"); frag.appendChild(dayBox); }
        const sys = isSysKind(s.m);
        let node;
        if (sys) {
          node = renderMsg(s.m, true, s.m._target);
          dayBox.appendChild(node);
          curRun = null; sysSince = true;
          all.push({ node, m: s.m, prev: s.prev, gid: g, ord: gOrder[g], ts: Number(s.m.ts) || 0 });
          return;
        }
        const acrossSys = sysSince;
        // 被对面群插过话（interrupted）→ 断开成新的一段，自己带头像和名字
        const first = s.needSep || s.interrupted || !lastReal || !sameGroup(lastReal, s.m);
        if (first) { curRun = runEl(s.m); dayBox.appendChild(curRun); }
        else if (acrossSys || !curRun) { curRun = runEl(s.m, true); dayBox.appendChild(curRun); }
        node = renderMsg(s.m, first, s.m._target);
        curRun.appendChild(node);
        // 跨过胶囊的续条按「上一个真人消息」算间距（隐藏的胶囊不占高度，续条应贴紧上一条）
        all.push({ node, m: s.m, prev: acrossSys ? lastReal : s.prev, gid: g, ord: gOrder[g], ts: Number(s.m.ts) || 0 });
        lastReal = s.m; sysSince = false;
      });
      S.mgLastReal[g] = lastReal;
      S.mgSysSince[g] = sysSince;
      if (!P.seq.length) frag.appendChild(el("div", "mg-empty", "这一段没有消息"));
      c.appendChild(frag);
      S.mgDay[g] = P.day;
      const cntEl = head.querySelector(`.cnt[data-g="${g}"]`);
      if (cntEl) cntEl.textContent = P.cnt + " 条";
    });

    mgPaintLoading();
    // 3) 全局顺序定位（跨栏时间对齐）——先应用隐藏类（防诈等），再测量定位
    // 普通独立消息已经按正确的组头创建，无需二次读布局并重写头像。
    if (drawingWindow && all.every(s => s.isSep || (s.node.matches(".msg:not(.grouped)")
        && !s.node.dataset.pcat && !s.node.dataset.hideable && !s.node.dataset.compact
        && s.node.parentElement.querySelectorAll(".msg").length === 1))) {
      scheduleSticky(40);
    } else applyCompaction();
    finishMergeWindow(all);
    S.mgLast = {};
    gids.forEach((g) => { S.mgLast[g] = per[g].prev; });
    S.renderedLast = items.length ? items[items.length - 1] : null;
  }

  // 把「补录/乱序」消息插到它真正的时间位置：只插入这一条，不整表重渲染
  // （整表重渲染会丢掉已加载图片/卡片的高度，页面先变矮再长高，同样会跳）。
  // 这里**不判断署名**——插完之后由 mgRegroupAll() 按最终全局排序统一修（真正拆/并 .msg-run）。
  function mgInsertLate(m) {
    if (blkDropped(m)) return true;   // 不渲染：视为已处理，别触发整表兜底
    const g = Number(m.gid);
    const col = listEl.querySelector(`.mg-col[data-gid="${g}"]`);
    if (!col) return true;
    // 空栏占位：补录进来的是本栏第一条消息时，占位必须先移除。
    // 否则它留在栏首把整栏顶下去一个占位高（实测 68px），跨栏处就会和对面那条压在一起。
    const ph = col.querySelector(":scope > .mg-empty");
    if (ph) { ph.remove(); mgPaintLoading(); }
    const ord = S.mergeGids.findIndex((x) => Number(x) === g);
    // 本栏内的前后邻居按 mgCmp：同秒也要按「栏序 + 入库顺序」，只比时间戳会把顺序排反
    let prevS = null, nextS = null;
    for (const s of (S.mgSeq || [])) {
      if (!s || s.isSep || !s.m || Number(s.gid) !== g) continue;
      const c = mgCmp(s, m);
      if (c < 0) { if (!prevS || mgCmp(s, prevS) > 0) prevS = s; }
      else if (c > 0) { if (!nextS || mgCmp(s, nextS) < 0) nextS = s; }
    }
    const prevM = prevS ? prevS.m : null;
    const nextNode = nextS ? nextS.node : null;
    if (nextS && dayKey(nextS.m.ts) !== dayKey(m.ts)) return false;   // 跨天：回退整表（极少）
    if (prevM && dayKey(prevM.ts) !== dayKey(m.ts)) return false;

    const node = renderMsg(m, false, m._target);   // 先按续条渲染，署名交给 mgRegroupAll
    if (!S.mgLate) S.mgLate = new Set();
    S.mgLate.add(node);        // 只在本批恢复滚动时排除锚点（用户原本在看上面的内容），不永久标记
    const sysM = isSysKind(m);
    // 日盒：优先用「下一条」所在的（跨天已排除）；没有下一条就用本栏最后一个。
    // 本栏还没有任何日盒（空栏的第一条补录消息）时，必须连日期分隔一起建出来并登记进
    // 定位序列：只建空日盒会让这条消息没有日期条（左右栏日期不对齐），也不参与排序。
    let box = null;
    let newSep = null;
    if (nextNode) box = nextNode.closest(".mg-day") || col;
    else {
      const boxes = col.querySelectorAll(".mg-day");
      box = boxes.length ? boxes[boxes.length - 1] : null;
      if (!box) {
        box = el("div", "mg-day");
        const sep = el("div", "mg-dsep", `<span>${esc(fmtDay(m.ts))}</span>`);
        box.appendChild(sep);
        col.appendChild(box);
        newSep = { node: sep, isSep: true, isDaySep: true, gid: g, ord: Math.max(0, ord), ts: dayStartMs(m.ts) };
      }
    }
    if (!box) return false;
    if (newSep) { if (!S.mgSeq) S.mgSeq = []; S.mgSeq.push(newSep); }
    if (sysM) {
      // 系统胶囊不能塞进组容器：插到「上一条消息之后」的位置（组里还有后话时把这组就地切开）
      const prevNode = prevS ? prevS.node : null;
      if (prevNode && prevNode.parentNode) {
        const run = mgFrameOf(prevNode);
        if (run) {
          const after = mgSplitRunAfter(prevNode);      // null = 本来就是组末
          const ref = after || run.nextElementSibling;
          if (ref && ref.parentNode) ref.parentNode.insertBefore(node, ref);
          else run.parentNode.appendChild(node);
        } else if (prevNode.nextElementSibling) {
          prevNode.parentNode.insertBefore(node, prevNode.nextElementSibling);
        } else {
          prevNode.parentNode.appendChild(node);
        }
      } else if (nextNode && nextNode.parentNode) {
        // 本栏还没有前一条消息：系统通知不能跟着下一条钻进真人组容器，
        // 要作为日盒里的独立节点插在「下一条所在的组」之前（日期分隔条之后）。
        const run = mgFrameOf(nextNode);
        const anchor = run || nextNode;
        const host = anchor.parentNode || box;
        host.insertBefore(node, anchor);
      } else {
        const firstContent = [...box.children].find((c) => !c.classList.contains("mg-dsep"));
        if (firstContent) box.insertBefore(node, firstContent); else box.appendChild(node);
      }
    } else if (nextNode) {
      // 先插进下一条所在的容器（组容器内就插在该节点前），随后 regroup 会把不同发送者切出来。
      // 但**不能插到别人组的最前面**：组容器的 .run-av 是建组时按组首画的，插进去的那一刻
      // 组首就换人了、头像却还是原来那个人的 →「A 的发言挂着 B 的头像」。
      // 这种位置改成插「裸节点」到组容器之前，交给 mgApplyGrouping 重新分组（会新建带头像的组）。
      const nextRun = mgFrameOf(nextNode);
      const nextMsgs = nextRun ? [...nextRun.children].filter((n) => n.classList.contains("msg")) : [];
      if (nextRun && nextMsgs[0] === nextNode && nextRun.parentNode) {
        nextRun.parentNode.insertBefore(node, nextRun);
      } else {
        const host = nextNode.parentNode || box;
        host.insertBefore(node, nextNode);
      }
    } else {
      // 本栏最后：单独开一个无头像的临时组，别并进别人的组（否则头像会挂错人）
      const nr = el("div", "msg-run cont");
      box.appendChild(nr);
      nr.appendChild(node);
    }

    S.mgSeq.push({ node, m, prev: prevM, gid: g, ord, ts: Number(m.ts) || 0 });
    if (nextS) nextS.prev = m;
    if (!S.mgLast[g] || mgCmp(m, S.mgLast[g]) > 0) {
      S.mgLast[g] = m;
      S.mgDay[g] = dayKey(m.ts);
    }
    const cntEl = listEl.querySelector(`.mg-head .cnt[data-g="${g}"]`);
    if (cntEl) cntEl.textContent = ((parseInt(cntEl.textContent, 10) || 0) + 1) + " 条";
    return true;
  }

  // 把一批「新消息」按栏目追加成节点：只落 DOM + 收集定位序列，不做折叠/重排。
  // 分组判断用的是**调用前的尾状态**：增量路径直接用它；混合批次则在整批节点落地后
  // 由 mgApplyGrouping() 统一按最终顺序修正（不能提前把本批新消息算进尾状态）。
  function mgAppendNewNodes(items) {
    items = (items || []).filter((m) => !blkDropped(m));
    if (!items.length) return [];
    const seqs = {};
    // 同一批次里若含「两个群同一秒」的消息，也必须按排版口径先排一遍，
    // 否则分组按到达顺序、排版按栏序，又会出现「被插开了却没重新署名」。
    items.forEach((m) => {
      const g = Number(m.gid);
      if (!S.mergeGids.some((x) => Number(x) === g)) return;
      if (!seqs[g]) seqs[g] = [];
      const dk = dayKey(m.ts);
      const needSep = S.mgDay[g] !== dk;
      S.mgDay[g] = dk;
      // 与整表渲染同一套判断：对面群在这两条之间说过话，就算被打断
      for (const k of S.mergeGids) {
        if (Number(k) !== g) S.mgSinceOther[Number(k)] = true;
      }
      const interrupted = !!S.mgSinceOther[g];
      S.mgSinceOther[g] = false;
      seqs[g].push({ m, needSep, prev: S.mgLast[g], interrupted });
      S.mgLast[g] = m;
    });
    const all = [];
    const gOrder = mgOrdMap;
    Object.keys(seqs).forEach((g) => {
      const c = listEl.querySelector(`.mg-col[data-gid="${g}"]`);
      if (!c) return;
      // 空栏占位：本栏第一条消息落地时必须移除，否则整栏被占位高度顶下去（实测 68px），
      // 与对栏的消息在时间轴上压在一起，而且沉降也不会自己消失。
      const ph = c.querySelector(":scope > .mg-empty");
      if (ph) { ph.remove(); mgPaintLoading(); }
      let dayBox = (c.lastElementChild && c.lastElementChild.classList.contains("mg-day"))
        ? c.lastElementChild : null;
      let curRun = dayBox ? lastRunEl(dayBox) : null;
      let lastReal = S.mgLastReal[g] || null, sysSince = !!S.mgSysSince[g];
      seqs[g].forEach((s) => {
        if (s.needSep) {
          dayBox = el("div", "mg-day");
          const sep = el("div", "mg-dsep", `<span>${esc(fmtDay(s.m.ts))}</span>`);
          dayBox.appendChild(sep);
          c.appendChild(dayBox);
          curRun = null; lastReal = null; sysSince = false;
          all.push({ node: sep, isSep: true, isDaySep: true, gid: Number(g), ord: gOrder[Number(g)], ts: dayStartMs(s.m.ts) });
        }
        if (!dayBox) { dayBox = el("div", "mg-day"); c.appendChild(dayBox); }
        const sys = isSysKind(s.m);
        let node;
        if (sys) {
          node = renderMsg(s.m, true, s.m._target);
          dayBox.appendChild(node);
          curRun = null; sysSince = true;
          all.push({ node, m: s.m, prev: s.prev, gid: Number(g), ord: gOrder[Number(g)], ts: Number(s.m.ts) || 0 });
          return;
        }
        const acrossSys = sysSince;
        // 被对面群插过话（interrupted）→ 断开成新的一段，自己带头像和名字；
        // 只被系统胶囊隔开（acrossSys）→ 仍算同一段，接进无头像的续段容器。
        const first = s.needSep || s.interrupted || !lastReal || !sameGroup(lastReal, s.m);
        if (first) { curRun = runEl(s.m); dayBox.appendChild(curRun); }
        else if (acrossSys || !curRun) { curRun = runEl(s.m, true); dayBox.appendChild(curRun); }
        node = renderMsg(s.m, first, s.m._target);
        curRun.appendChild(node);
        all.push({ node, m: s.m, prev: acrossSys ? lastReal : s.prev, gid: Number(g), ord: gOrder[Number(g)], ts: Number(s.m.ts) || 0 });
        lastReal = s.m; sysSince = false;
      });
      S.mgLastReal[g] = lastReal;
      S.mgSysSince[g] = sysSince;
      const cntEl = listEl.querySelector(`.mg-head .cnt[data-g="${g}"]`);
      if (cntEl) {
        const n = (parseInt(cntEl.textContent, 10) || 0) + seqs[g].length;
        cntEl.textContent = n + " 条";
      }
    });
    return all;
  }

  function appendMergeCols(items, batch) {
    items = (items || []).filter((m) => !blkDropped(m));
    if (!items.length) return false;
    // 空表/空状态（renderMergeCols([]) 或切窗口后没有栏）不能走增量路径：没有 .mg-col 时
    // mgAppendNewNodes 会直接 return，节点落地后谁都不认（实测 count=0、mgSeq 却涨到 3），
    // 而陈旧的 mgBottom 又让它误以为“增量可行”。这类情况一律回退整表渲染。
    if (!S.mgSeq || !S.mgSeq.length || !S.mgBottom || !listEl.classList.contains("merged-cols")
        || !listEl.querySelector(".mg-col")) {
      renderMergeCols(currentWindow()?.rows || S.items);
      return false;
    }
    mgBuildOrd();   // 与整表渲染同一套排序口径（见 mgCmp）
    // 补录/乱序消息：不能先按“最新”塞到栏底 —— 220ms 后 mgSettle 按 ts 排回中间，
    // 用户会看到消息在底部闪一下、再跳上去（2026-10-19 报）。改为直接插到正确的时间位置。
    const inScope = (m) => S.mergeGids.some((g) => Number(g) === Number(m.gid));
    const orderedAll = items.filter(inScope).slice().sort(mgCmp);
    // 当前全局尾巴按 mgCmp（完整顺序）而不是只看 ts：同秒跨栏时，左栏那条虽然时间戳不更晚，
    // 按最终排序仍应排在右栏那条之前 —— 只比 ts 会把它当成“新消息”追加到栏底，顺序与整表渲染相反。
    let tailS = null;
    (S.mgSeq || []).forEach((s) => {
      if (s && !s.isSep && s.m && (!tailS || mgCmp(s, tailS) > 0)) tailS = s;
    });
    const lateItems = tailS ? orderedAll.filter((m) => mgCmp(m, tailS) < 0) : [];
    // 同一批里可能既有迟到消息又有新消息（补抓/同步 + 实时同时到达）：旧实现只处理迟到
    // 那部分就 return，同批的新消息被整批丢掉（漏渲染）。
    const newItems = tailS ? orderedAll.filter((m) => mgCmp(m, tailS) >= 0) : orderedAll;

    if (lateItems.length) {
      // 迟到批次只可能是更早的历史（首次打开同步历史、断线补齐旧页），不是“新消息”。
      // 用户就在底部（或还在首屏贴底窗口）时，插入更早的页应当继续贴住最新，
      // 不能因为“自动跟读”默认关闭就按视口最上方那条做锚点：双栏里插入某一栏的旧页
      // 会把该栏可见消息整体顶下去，按它恢复视口会让另一栏瞬间消失（首次同步跳动）。
      const wasBottom = (!S.userAwayBottom && nearBottom())
        || (typeof bootPin !== "undefined" && bootPin)
        || (typeof pinActive === "function" && pinActive());
      const r0 = sc.getBoundingClientRect();
      let anchorMid = null, anchorOff = 0, anchorSys = false, anchorNode = null;
      if (!wasBottom) {
        let bestTop = Infinity;
        for (const el of listEl.querySelectorAll(".msg, .msg-system")) {
          if (!el.getClientRects().length) continue;            // 隐藏（折叠/防诈）不参与锚点
          const r = el.getBoundingClientRect();
          if (r.bottom <= r0.top + 8) continue;                 // 视口上方
          if (r.top >= r0.bottom) continue;                     // 视口下方（含不在视口的节点）
          const t = r.top - r0.top;
          if (t < bestTop) {
            bestTop = t; anchorMid = el.dataset.mid; anchorOff = t;
            anchorSys = el.classList.contains("msg-system");
            anchorNode = el;
          }
        }
      }
      const keepTop = sc.scrollTop;
      const ui0 = mgLastUserInput;
      const restoreScroll = () => {
        if (wasBottom) { sc.scrollTop = sc.scrollHeight; return; }
        // 用户在本批插入期间自己滚过：位置归用户，抢回来反而会跟手势打架
        if (mgLastUserInput > ui0 && Math.abs(sc.scrollTop - keepTop) > 2) return;
        if (!anchorMid) { sc.scrollTop = keepTop; return; }
        // 锚点可能是系统胶囊：必须按同类选择器找，找不到再退回「任意带这个 mid 的元素」，
        // 都找不到就回填原 scrollTop（旧实现只查 .msg，遇到 .msg-system 直接不动 → 视口被抢走）
        const midSel = `[data-mid="${CSS.escape(anchorMid)}"]`;
        const n = listEl.querySelector((anchorSys ? ".msg-system" : ".msg") + midSel)
          || listEl.querySelector(".msg" + midSel)
          || (anchorNode && anchorNode.isConnected ? anchorNode : null);
        let dbg = { found: !!n, d: null };
        if (n && n.getClientRects().length) {
          const d = (n.getBoundingClientRect().top - sc.getBoundingClientRect().top) - anchorOff;
          dbg.d = Math.round(d * 100) / 100;
          if (Math.abs(d) > 2) sc.scrollTop += d;
        } else {
          // 锚点被折叠/移走（display:none 时 rect 全 0）或已不在文档里：
          // 不能用它的假 rect 去算偏移，退回原 scrollTop
          dbg.fallback = "keepTop";
          if (Math.abs(sc.scrollTop - keepTop) > 0.5) sc.scrollTop = keepTop;
        }
        window.__mgLastLate.restore = dbg;
        window.__mgLastLate.stAfter = Math.round(sc.scrollTop);
      };
      let ok = true;
      for (const m of lateItems) { if (!mgInsertLate(m)) { ok = false; break; } }
      S.items.sort(mgCmp);
      window.__mgLastLate = { n: lateItems.length, wasBottom, anchorMid, anchorOff, keepTop };   // DEBUG
      if (!ok) {
        // 兜底：S.items 里已经包含整批（迟到 + 新），整表渲染一次成型。
        // 这里**不能**再追加 newItems —— 它们已经渲染过，会重复出现。
        renderMergeCols(S.items);
        restoreScroll();
        scheduleSticky(0);
        return true;
      }
      // 整批节点全部落地后再统一处理：先插迟到、再追加新消息（此时尾状态仍是本批之前的），
      // 然后按最终全局顺序重算分组、刷新尾状态、折叠、定位。
      // 顺序不能反：先用 S.items 刷新尾状态会让同批的新消息「把自己当成上一个人」→
      // 判成续条、丢昵称、挂到别人的头像组下。
      if (newItems.length) {
        // 同批的「新消息」也要上屏。mgAppendNewNodes 返回的是这一批刚落地的定位记录
        // （含新开的日期分隔），必须并进 S.mgSeq：旧实现只调不接返回值，节点虽然
        // 在 DOM 里，却不参与本轮定位，也不会被后续 mgSettle 重排 → 新消息停在栏底、
        // 其余内容按旧序列错位。按 node 去重，迟到分支里已经登记过的不会重复。
        const added = mgAppendNewNodes(newItems) || [];
        const seq0 = S.mgSeq || (S.mgSeq = []);
        const known0 = new Set(seq0.map((s) => s && s.node).filter(Boolean));
        added.forEach((s) => {
          if (s && s.node && !known0.has(s.node)) { seq0.push(s); known0.add(s.node); }
        });
      }
      mgApplyGrouping();
      mgRefreshTailState();
      applyCompaction();
      // 折叠在这一步会新增/移动/删除汇总条：旧记录里 `before` 绑的是当时 DOM 上的组首，
      // 迟到插入后就过期了。只按「已知 node」去重继续用旧记录 → 旧汇总条排在旧位置、
      // 新汇总条又插一条（同一个 key 两条），整组被顶下去一个汇总条高。
      // 迟到分支一律按最终 DOM 重建定位序列（mgSeqPrune 会重建汇总条记录并保留 compactOpen），
      // 整表就地重新定位——节点全部复用，不重建 DOM、不重载图片。
      mgRelocateAll();
      hookMgImages();
      scheduleMgSettle(220);
      mgObserveAll();
      restoreScroll();
      if (wasBottom && typeof pinBottomWindow === "function") pinBottomWindow(1800);   // 补历史时图片陆续到位也别停在半路；用户一滚就失效
      if (S.mgLate) S.mgLate.clear();     // 本批插入结束：迟到的节点不再永久排除在锚点之外
      scheduleSticky(0);
      scheduleSeenMark();
      return true;        // 迟到插入已按锚点补过滚动位置，调用方不要再回填
    }
    const all = mgAppendNewNodes(newItems);
    if (all.length) {
      // 折叠会就地生成/挪动/删除汇总条，同时改变已有节点的高度：先记下汇总条集合
      const added = all.map(s => s.node);
      const simple = plainTail(added);
      const sumBefore = simple ? [] : mgSummaryNodes();
      if (simple) syncTailHeads(added);
      else applyCompaction();
      const gapsChanged = mgSyncSeenGaps();
      const sumAfter = simple ? [] : mgSummaryNodes();
      const sumChanged = sumBefore.length !== sumAfter.length
        || sumBefore.some((n, i) => n !== sumAfter[i]);
      const stale = sumChanged || gapsChanged > 0 || mgLedgerStale();
      const seq0 = (S.mgSeq || (S.mgSeq = []));
      // 普通尾追加的节点来自本次 renderMsg，既有汇总和已读空隙都已定位。
      const incremental = simple && !stale;
      const seen = incremental ? new Set() : new Set(seq0.map((s) => s && s.node).filter(Boolean));
      const tail = [];
      all.forEach((s) => {
        if (!s || !s.node || seen.has(s.node)) return;
        seen.add(s.node); tail.push(s); seq0.push(s);
      });
      if (stale) {
        mgRelocateAll();
      } else {
        // 只把"本次新产生"的折叠汇总条/已读空隙并入定位序列，并接在旧账本之后定位
        if (!incremental) mgSummarySeq().forEach((s) => { if (s && s.node && !seen.has(s.node)) { tail.push(s); seen.add(s.node); } });
        if (!incremental) mgSeenGapSeq().forEach((s) => { if (s && s.node && !seen.has(s.node)) { tail.push(s); seen.add(s.node); } });
        tail.sort(mgCmp);
        const placed = mgPlaceAndRegroup(tail, S.mgBottom || {}, S.mgLastTop || 0, S.mgLastBottom || 0, S.mgLastGid || null);
        S.mgBottom = placed.bottoms;
        S.mgLastTop = placed.lastTop;
        S.mgLastBottom = placed.lastBottom;
        S.mgLastGid = placed.lastGid;
      }
      if (incremental && batch) batch.nodes = added;
      hookMgImages(incremental ? new Set(added.map(node => node.closest(".msg-run") || node)) : null);
      // 新节点定位后复核末端；实际高度变化由图片和 ResizeObserver 触发重排。
      if (!incremental || typeof ResizeObserver === "undefined" || mgLedgerStale()) scheduleMgSettle(220);
      mgObserveAll(incremental ? added : null);
    }
    S.renderedLast = newItems.length ? newItems[newItems.length - 1] : S.renderedLast;
    scheduleSeenMark();   // 尾追加后：第一条未读可能刚上屏
    return false;
  }

  // ── 布局变化检测（ResizeObserver）──
  // 这里只负责"高度变了 → 稍后重跑定位/初始贴底"，**不再直接改 scrollTop**：
  // 在 ResizeObserver 里改 scrollTop 要等到下一帧的滚动步进才生效，浏览器会先把
  // 错位的那一帧画出来（实测 95~250px 的可见跳变）；同帧补偿交给原生滚动锚定
  // （#msg-scroll{overflow-anchor:auto}，在布局阶段完成）。
  function mgOnResize(entries) {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return;
    let needPin = false;
    for (const en of entries) {
      const node = en.target;
      // 用 border-box 高（与 mgPlaceGlobal 记账的 getBoundingClientRect().height 同口径）。
      // 旧实现用 contentRect（content-box）比自己：.msg 上下各 3px padding → 永远差 6px，
      // 只能靠 _mgH 由 RO 自己写的旧基线比；基线一旦被“首次回调”吞掉就再也发现不了变高。
      const bb = en.borderBoxSize?.[0] ?? en.borderBoxSize;
      const h = bb?.blockSize ?? node.getBoundingClientRect().height;
      const prev = node._mgH;
      if (prev === null || prev === undefined) {
        node._mgH = h;
        if (bootPin) needPin = true;    // 首次量到真实高度：初始加载也贴底
        continue;
      }
      // 与上次实际排版的高度比，连续多次不足 1px 的变化也能累计触发重排。
      if (Math.abs(h - prev) < 1) continue;
      scheduleMgSettle(250);            // 高度晚增长（头像/图片/字体）→ 稍后重跑定位，维持严格时序
    }
    if (needPin) sc.scrollTop = sc.scrollHeight;   // 仅初始加载兜底（其余交给原生锚定）
  }
  function mgObserveAll(added) {
    if (!S.merge) return;
    try {
      if (!S.mgRO) S.mgRO = new ResizeObserver(mgOnResize);
      // 只观测**新节点**：以前每次都 disconnect + 把全部 _mgH 置空，等于把「上次高度」
      // 全部忘掉——紧接着发生的一次真实变高会被当成“首次量到”而吞掉（不触发重排）。
      const seen = S.mgObsSet || (S.mgObsSet = new WeakSet());
      (added || listEl.querySelectorAll(".msg, .msg-system")).forEach((n) => {
        if (seen.has(n)) return;
        seen.add(n);
        // 已经定位过的节点：_mgH 由 mgPlaceGlobal 写成“记账用的那一刻高度”= 真基线，
        // 不能再清成 null（清掉就回到“首次回调当基准”的老坑）。没定位过的才是 null。
        S.mgRO.observe(n, {box:"border-box"});
      });
      // 双栏整体高度变化：仅初始加载阶段兜底贴底；其余情况由原生滚动锚定在布局期补偿
      if (added && S.mgBodyRO && !bootPin) return;
      if (!S.mgBodyRO) {
        S.mgBodyRO = new ResizeObserver(() => {
          if (!S.merge || !listEl.classList.contains("merged-cols")) return;
          if (bootPin) sc.scrollTop = sc.scrollHeight;
        });
      }
      S.mgBodyRO.disconnect();
      const mgBody = listEl.querySelector(".mg-body");
      if (mgBody) S.mgBodyRO.observe(mgBody);
    } catch (e) { /* 环境不支持 ResizeObserver：忽略，位置由浏览器原生锚定负责 */ }
  }

  function mgObservedReset() {
    // 整表重建：DOM 全部换新，观测集合与旧高度基线一起作废
    S.mgObsSet = new WeakSet();
    try { if (S.mgRO) S.mgRO.disconnect(); } catch (e) {}
  }
  // ── 沉降修正：图片异步加载会改变消息高度，加载完成后就地重跑定位 ──
  let mgSettleT = null;
  let mgSettleFrom = 0;             // 本集沉降的起点（首次请求时刻，0 = 当前没有待办）
  const MG_SETTLE_MAX_WAIT = 600;   // 一次沉降最多被推迟这么久
  let mgSettleN = 0, mgPromoN = 0;   // DEBUG：沉降/重新署名次数（只统计真正定位的次数）
  let mgKeepRAF = null, mgKeepUntil = 0, mgLastUserInput = 0;
  // 视图失效（整表重建/切视图）：丢掉本集的 deadline 基准与挂起的定时器，
  // 否则新视图的第一次请求会被上一个视图留下的 deadline 逼成立即定位。
  function mgSettleReset() {
    clearTimeout(mgSettleT);
    mgSettleT = null;
    mgSettleFrom = 0;
  }
  // 用户手动展开/收起（点击汇总条、折叠消息、黑名单折叠）：同步重排，别等延迟沉降。
  // 同步排完后立刻把观测高度基线写回，否则 ResizeObserver 又看到高度从 0→实高，再把
  // scheduleMgSettle(250) 排一遍（双击重复定位至少无视觉变化，但白做重排）。
  function mgSettleNow() {
    if (!S.merge || !listEl.classList.contains("merged-cols")) return;
    mgSettleReset();
    mgSettle(true);
    try {
      if (S.mgObsSet) {
        listEl.querySelectorAll(".msg, .msg-system").forEach((n) => {
          if (S.mgObsSet.has(n)) n._mgH = n.getBoundingClientRect().height;
        });
      }
    } catch (e) {}
  }
  // 定时器到点后必须保留 mgSettleFrom：它是这一集的 deadline 基准。
  // 旧实现在这里清零，随后 mgSettle 每次都按“新的一集”重算上限 → 持续滚动时永远到不了上限。
  function armMgSettle(delay) {
    clearTimeout(mgSettleT);
    mgSettleT = setTimeout(() => { mgSettleT = null; mgSettle(); }, Math.max(0, delay));
  }
  // 合并同一集里的多次请求；但整集最多推迟 MG_SETTLE_MAX_WAIT。
  // 旧实现每次都 clearTimeout 重约，图片陆续加载 / 频繁 push / 连续 resize 可以无限推迟沉降
  // （实测持续 push 时一次都不跑），脏几何就一直在屏幕上。
  function scheduleMgSettle(ms) {
    if (!S.merge) return;
    const now = performance.now();
    if (!mgSettleFrom) mgSettleFrom = now;           // 新的一集：记住首次请求（保留到真正定位/视图失效）
    const cap = Math.max(0, mgSettleFrom + MG_SETTLE_MAX_WAIT - now);
    armMgSettle(Math.min(Math.max(0, ms || 250), cap));
  }
  // mgSettle 内部「这次还不能排」（全屏切换中）时用：不重置限界基准，但至少隔 120ms 再试
  function deferMgSettle(ms) {
    if (!S.merge) return;
    const now = performance.now();
    if (!mgSettleFrom) mgSettleFrom = now;
    const cap = Math.max(0, mgSettleFrom + MG_SETTLE_MAX_WAIT - now);
    armMgSettle(Math.max(120, Math.min(Math.max(0, ms || 250), cap)));
  }
  function mgAtBottomish() {
    // 跟随开关关掉时只有“刚加载完的贴底窗口”内才算在底部；其余一律按锚定处理，
    // 内容变高/新消息到达都不改动视口。
    return S.mode === "live" && (bootPin || (!S.userAwayBottom &&
           (pinActive() || (S.follow && (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 900)))));
  }
  // 视口锚定：以"布局变化量"补偿（Δ偏移+Δ滚动=上方内容变化量），
  // 用户滚动过程当中也能补偿，且绝不与用户的滚动相冲突。
  // 注意：ResizeObserver 可用时以它为准（同帧修正、更早），本循环仅作后备。
  function startMgKeeper(ms) {
    if (S.mgRO) return;
    if (!S.merge || !listEl.classList.contains("merged-cols")) return;
    if (mgAtBottomish()) return;   // 底部跟读走"回贴底"逻辑，不需要锚定
    mgKeepUntil = Math.max(mgKeepUntil, performance.now() + (ms || 1100));
    if (mgKeepRAF) return;
    const r0 = sc.getBoundingClientRect();
    let anchor = null;
    for (const el of listEl.querySelectorAll(".msg, .msg-system")) {
      if (!el.getClientRects().length) continue;                 // 隐藏（折叠/防诈）节点不当锚点
      const r = el.getBoundingClientRect();
      if (r.top >= r0.bottom) continue;                          // 视口下方
      if (r.bottom > r0.top + 8) { anchor = el; break; }
    }
    if (!anchor) return;
    let lastSt = sc.scrollTop;
    let lastOff = anchor.getBoundingClientRect().top - r0.top;
    const tick = () => {
      mgKeepRAF = null;
      if (!S.merge || !anchor.getClientRects().length || mgAtBottomish()) return;
      const st = sc.scrollTop;
      const off = anchor.getBoundingClientRect().top - sc.getBoundingClientRect().top;
      const layoutShift = (off - lastOff) + (st - lastSt);   // 上方内容的高度变化量
      lastSt = st; lastOff = off;
      if (Math.abs(layoutShift) > 1) sc.scrollTop += layoutShift;
      if (performance.now() < mgKeepUntil) mgKeepRAF = requestAnimationFrame(tick);
    };
    mgKeepRAF = requestAnimationFrame(tick);
  }
  function hookMgImages(roots) {
    const images = roots ? [...roots].flatMap(root => [...root.querySelectorAll("img")]) : listEl.querySelectorAll("img");
    images.forEach((img) => {
      if (img._mgHooked) return;
      img._mgHooked = true;
      img.addEventListener("load", () => {
        if (pinActive()) pinBottomWindow(1800);          // 还在贴底窗口且图片陆续到位：顺延窗口，别停在半路
        scheduleMgSettle(300); startMgKeeper(1100);
      }, { once: true });
      img.addEventListener("error", () => {
        if (pinActive()) pinBottomWindow(1800);
        scheduleMgSettle(300); startMgKeeper(1100);
      }, { once: true });
    });
  }
  // 双栏：把折叠汇总条收集为定位序列项（isSep 语义：不推挤对栏、不更新 lastTop）
  function mgSummarySeq() {
    const out = [];
    if (!S.merge || !listEl.classList.contains("merged-cols")) return out;
    listEl.querySelectorAll(".compact-summary").forEach((n, idx) => {
      if (!n.getClientRects().length) return;
      const col = n.closest(".mg-col");
      const gid = col ? Number(col.dataset.gid) : 0;
      let ord = 0;
      try { ord = Math.max(0, S.mergeGids.findIndex((x) => Number(x) === gid)); } catch (e) {}
      // 汇总条 DOM 上挂在「整组之前」，dataset.ts 是第一条被折叠打招呼的时间；
      // 同一组里可能先有一条正常消息（ts 更早）才跟打招呼。用 dataset.ts 排序会把汇总条
      // 排到组首消息之后，可它的 marginTop 仍写在组前 → 整组被顶下去一个汇总条高（实测 32px）。
      // 排序键必须取「紧随其后的组内第一条消息」，与 DOM 位置一致。
      // 并且要取那条消息的**完整**键（ts/栏序/入库 id/mid）绑定成 before-message：
      // 只按 ts 比较会让同秒的汇总条抢到同栏更早的普通消息前面。
      let ts = 0, before = null;
      // 同一个组首前可能排着多条汇总条（多段折叠）：它们不是消息，找真正的组首时必须跳过
      let nx = n.nextElementSibling;
      while (nx && nx.classList && (nx.classList.contains("compact-summary")
             || nx.classList.contains("seen-gap"))) nx = nx.nextElementSibling;
      if (nx) {
        const firstMsg = nx.classList.contains("msg-run")
          ? nx.querySelector(".msg")
          : (nx.classList.contains("msg") || nx.classList.contains("msg-system")
              ? nx : nx.querySelector(".msg, .msg-system"));
        ts = Number(firstMsg && firstMsg.dataset.ts) || 0;
        if (firstMsg) {
          const gm = msgOfNode(firstMsg);       // 取入库 id（同秒同栏的次级键）
          before = { ts: ts, gid: gid, ord: ord,
                     id: gm ? Number(gm.id) || 0 : 0,
                     mid: String(firstMsg.dataset.mid || "") };
        }
      }
      if (!ts) ts = Number(n.dataset.ts) || 0;
      // sord：DOM 顺序。多条汇总条绑定同一个组首时（同 ts/同栏/同 id），比较结果是 0，
      // 排序就不再稳定；按 DOM 先后兜底，保证“顺序放在组首”。
      out.push({ node: n, isSep: true, gid, ord, ts, before, sord: idx });
    });
    return out;
  }
  let fsSwitchAt = 0;                 // 最近一次全屏切换的时刻（切换动画期间不做双栏重排）
  let fsScrollBefore = 0;             // 进全屏前的滚动位置，退出时还原
  function onFullscreenChange() {
    fsSwitchAt = performance.now();
    const entering = !!document.fullscreenElement;
    if (entering) {
      if (!fsEnterArmed) fsScrollBefore = sc.scrollTop;
      fsEnterArmed = false;
    } else {
      fsEnterArmed = false;
      // 退出全屏：立刻还原承载容器高度并恢复进入前的滚动位置（不要等 600ms 定时器）。
      // 宽度锁继续保留到过渡结束，避免窗口缩回动画期间中间宽度把气泡重排一遍。
      if (typeof unlockVideoFsHost === "function") unlockVideoFsHost();
      const target = fsScrollBefore;
      if (Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      [80, 180, 320].forEach((ms) => setTimeout(() => {
        if (document.fullscreenElement) return;
        if (Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      }, ms));
    }
    // 视频进出全屏时尺寸会骤变：原生滚动锚定会跟着调 scrollTop，
    // 双栏定位又会重算所有 top —— 两者叠加就会先画出一帧错位再被修正。
    // 切换期间先关掉锚定、推迟重排，等动画结束一次性校准。
    sc.classList.add("fs-switching");
    setTimeout(() => {
      sc.classList.remove("fs-switching");
      fsSwitchAt = 0;
      if (entering) { scheduleMgSettle(60); return; }
      // 退出过渡结束：等窗口尺寸回到进全屏前的宽高再释放外壳锁（动画可能还没结束，
      // 提前释放会让中间宽度把气泡重排一遍）；释放后布局应与冻结时完全一致，
      // 再校正滚动位置；若双栏需要重排，同步排一次，别让 60ms 后的 settle 再挤偏。
      const target = fsScrollBefore;
      const lock0 = fsLayoutLock;
      const started = performance.now();
      const finishExit = () => {
        if (typeof unlockVideoFsLayout === "function") unlockVideoFsLayout();
        if (Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
        if (S.merge && listEl.classList.contains("merged-cols")) mgSettleNow(); else scheduleMgSettle(60);
      };
      const tryRelease = () => {
        if (!fsLayoutLock) { finishExit(); return; }
        const back = !document.fullscreenElement && lock0
          && Math.abs(window.innerWidth - lock0.w) <= 1 && Math.abs(window.innerHeight - lock0.h) <= 1;
        if (back || performance.now() - started > 1200) { finishExit(); return; }
        setTimeout(tryRelease, 80);
      };
      tryRelease();
      setTimeout(() => {
        if (!document.fullscreenElement && Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      }, 160);
      setTimeout(() => {
        if (!document.fullscreenElement && Math.abs(sc.scrollTop - target) > 0.5) sc.scrollTop = target;
      }, 320);
    }, 600);
  }
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);

  function mgSettle(force) {
    if (!S.merge || !S.mgSeq || !S.mgSeq.length || !listEl.classList.contains("merged-cols")) { mgSettleFrom = 0; return; }
    const now = performance.now();
    if (fsSwitchAt && now - fsSwitchAt < 600) { deferMgSettle(300); return; }   // 全屏切换保护：稍后再排（唯一允许无限推迟的例外）
    if (!mgSettleFrom) mgSettleFrom = now;
    // 到上限就必须定位，即使还在滚动（否则持续滚动会把沉降无限推迟，脏几何一直留在屏幕上）
    const overdue = now - mgSettleFrom >= MG_SETTLE_MAX_WAIT - 1;
    const scrolling = now - mgLastUserInput < 400;                             // 用户正在滚动
    if (!force && !overdue && scrolling) { deferMgSettle(MG_SETTLE_MAX_WAIT - (now - mgSettleFrom)); return; }
    mgSettleN++;                                                              // 只有真正定位才计数
    mgSettleFrom = 0;                                                          // 本集结束
    const quiet = !force && scrolling && overdue;                              // 达上限但仍在滚动：只重定位，不抢 scrollTop
    const wasAtBottom = !quiet && mgAtBottomish();
    // 非底部：先记录视口锚点，重排后把用户正在看的位置恢复回去
    let anchor = null, anchorOff = 0;
    if (!quiet && !wasAtBottom && !bootPin && !mgKeepRAF && !S.restoring) {
      const r0 = sc.getBoundingClientRect();
      for (const el of listEl.querySelectorAll(".msg, .msg-system")) {
        // 本批刚补录插进来的消息不作为锚点（用户原本在看上面的内容）；批次结束即失效，
        // 不再用 dataset.late 永久排除
        if (S.mgLate && S.mgLate.has(el)) continue;
        if (!el.getClientRects().length) continue;
        const r = el.getBoundingClientRect();
        if (r.bottom <= r0.top + 8) continue;             // 在视口上方
        if (r.top >= r0.bottom) continue;                 // 在视口下方：隐藏/不在视口的节点不当锚点
        const t = r.top - r0.top;
        if (!anchor || t < anchorOff) { anchor = el; anchorOff = t; }
      }
    }
    // 定位序列每轮都从 DOM 重建汇总条记录、丢掉 detached 记录，再统一排序
    S.mgSeq = mgSeqPrune();
    const seq = S.mgSeq;
    const placed = mgPlaceAndRegroup(seq, {}, 0, 0, null);
    S.mgBottom = placed.bottoms;
    S.mgLastTop = placed.lastTop;
    S.mgLastBottom = placed.lastBottom;
    S.mgLastGid = placed.lastGid;
    if (quiet) {                                                              // 滚动中达上限：绝不显式改 scrollTop
      scheduleSticky(60);
      scheduleSeenMark();
      return;
    }
    if (S.restoring && S.restoreFix) {
      // 切回视图的定位由 restoreScroll 统一负责（它保存的是切走时的精确锚点），
      // 这里排完版立刻再校正一次，避免先画出一帧旧位置。
      S.restoreFix();
    } else if ((wasAtBottom || bootPin) && !lineHold
               && !listEl.classList.contains("jump-stabilize")) {
      scrollToBottom(false, bootPin);
    } else if (anchor && anchor.getClientRects().length && !lineHold) {
      const r1 = sc.getBoundingClientRect();
      const d = (anchor.getBoundingClientRect().top - r1.top) - anchorOff;
      if (Math.abs(d) > 2) sc.scrollTop += d;
    }
    scheduleSticky(60);
    scheduleSeenMark();
  }

  // ── 账本巡检（自愈）：静默漂移兜底 ────────────────────────────
  // mgLedgerStale() 原本只在「下一次追加/沉降」时才会被调：页面一旦停住（续载结束、
  // 没有新消息、后台标签页 RO 没回调），一次被吞掉的高度变化就能让某一栏整段错位
  // 永久留在屏上（2026-12-27 用户截图：左栏 3 条整体高约 290px，右栏正常）。
  // 每 1.5s 只读「每栏最后一条节点」的底边（O(栏数) 次 rect）和账本对一下，不符就补排一次。
  let mgPatrolHits = 0, mgPatrolAt = 0;
  function mgLedgerPatrol() {
    if (!S.merge || !listEl.classList.contains("merged-cols") || !S.mgSeq || !S.mgSeq.length) return;
    if (document.hidden || S.loading || bootPin || S.restoring) return;
    if (typeof fsSwitchAt !== "undefined" && fsSwitchAt && performance.now() - fsSwitchAt < 600) return;
    if (performance.now() - mgLastUserInput < 800) return;      // 不跟正在滚动的用户抢
    if (mgSettleT) return;                                      // 已有排程，让它跑
    let stale = false;
    try { stale = mgLedgerStale(); } catch (e) { return; }
    if (!stale) { mgPatrolHits = 0; return; }
    const now = performance.now();
    // 连续补排仍不稳定时降频重试。跳过的巡检不能刷新计时，否则永远不会恢复。
    if (mgPatrolHits >= 8 && now - mgPatrolAt < 5000) return;
    if (now - mgPatrolAt >= 5000) mgPatrolHits = 0;
    mgPatrolAt = now;
    mgPatrolHits++;
    scheduleMgSettle(60);
  }
  setInterval(mgLedgerPatrol, 1500);

  // ── 低信息量消息精简 ─────────────────────────────────
  // 参考「微博聊天-整合增强版」userscript：打招呼消息折叠 + 红包感谢语精简
  // 打招呼匹配：主干 早/早早/早早早/早早早早/早上好/早安；可选 hi·hello·嗨·哈喽 前缀；
  // 可选 呀啊哈鸭哇啦 语气词与 w/v 尾巴；结尾标点与结尾表情（[太阳]/[咖啡]）忽略，大小写无关。
  // 例：早上好 / 早上好！ / 早上好呀～ / 早[太阳] / 早早W / 早早vv / hi，早上好！ → 全部折叠。
  const GREET_RE = /^(?:(?:hi|hello|嗨|哈喽|哈啰)[，,\s、]*)?(?:早早早早|早早早|早早|早上好|早安|早)(?:[呀啊哈鸭哇啦嘿]+)?[wv]*$/i;
  function greetKey(s) {
    let t = String(s == null ? "" : s).trim();
    for (let k = 0; k < 4; k++) {          // 标点与表情可能交替出现，剥到稳定为止
      const before = t;
      t = t.replace(/[\s!！~～。.…，,、?？]+$/g, "")
           .replace(/(?:\[[^\[\]]{1,8}\])+$/g, "");
      if (t === before) break;
    }
    return t;
  }
  function isGreeting(s) {
    return GREET_RE.test(greetKey(s));
  }
  const RP_THANKS_RE = /^(\d+(?:\.\d{1,2})?)元[，,]\s*@([^\s@]+)\s+\S[\s\S]*$/;
  const FRAUD_SENDER_ID = 5394206608; // 「粉丝群」系统账号
  const FRAUD_RE = /(诈骗|开盒|隐私泄露)/;
  // 晚安 / 晚上好（与早安打招呼互斥；同样忽略结尾标点与表情）
  const NIGHT_RE = /^(?:(?:hi|hello|嗨|哈喽|哈啰)[，,\s、]*)?(?:晚安安|晚安|晚上好|安安|安)(?:[呀啊哈鸭哇啦嘿]+)?[wv]*$/i;
  function isNightGreeting(s) {
    return NIGHT_RE.test(greetKey(s));
  }

  // 是否本地已收到某条被撤回的原消息（当前列表或任一群缓存）
  function recallOriginalPresent(mid) {
    const ms = String(mid);
    const has = (arr) => Array.isArray(arr) && arr.some((x) => x && String(x.mid) === ms);
    if (has(S.items)) return true;
    for (const k in (S.groupCache || {})) {
      const c = S.groupCache[k];
      if (c && c.items !== S.items && has(c.items)) return true;
    }
    return false;
  }
  // 防撤回关闭时：独立收到的撤回通知胶囊不再显示（原文已原位变为「某某某 撤回了一条消息」）
  function recallNoticeSuppressed(m) {
    if (typeof SC_STATIC !== "undefined" && SC_STATIC) return false;
    if (!m || m.kind !== "recall" || !Array.isArray(m.recall_mids) || !m.recall_mids.length) return false;
    if (presentEnh("antiRecall")) return false;
    return m.recall_mids.some((mid) => recallOriginalPresent(mid));
  }

  // 统一「消息呈现」小类判定：返回 PRESENT_SECTIONS 里的类别 key（""=不参与减弱）
  function presentCategory(m) {
    if (!m) return "";
    const kind = String(m.kind || "normal");
    const mt = Number(m.msg_type || 0);
    const media = Number(m.media_type || 0);
    const sender = Number(m.sender_id || 0);
    if (kind === "recall" || mt === 331 || mt === 344) return "recall";
    if (kind === "redpacket") return "redpacket";
    // 按内容减弱（自定义）：优先级在既有小类之前（黑名单在 renderMsg 里另行覆盖）
    const customCat = presentCustomCategory(m);
    if (customCat) return customCat;
    const isAsst = sender === FRAUD_SENDER_ID;
    const tmpl = String(m.template || "");
    const txt = String((kind === "system" ? (m.system_text || m.text) : (m.system_text || m.text)) || "").trim();
    if (kind === "system" || isAsst || tmpl || mt === 100) {
      if (isAsst && FRAUD_RE.test(txt)) return "sys:fraud";
      const tt = /“([^”]{1,12})”标识/.exec(txt);
      if (tt && /(?:恭喜|获得|蝉联)/.test(txt)) {
        const title = tt[1];
        if (title.indexOf("早鸟") >= 0) return "sys:title:early";
        if (title.indexOf("夜猫") >= 0) return "sys:title:night";
        if (title.indexOf("百灵") >= 0) return "sys:title:lark";
        if (title.indexOf("龙王") >= 0) return "sys:title:dragon";
        if (title.indexOf("锦鲤") >= 0) return "sys:title:koi";
        return "sys:title:other";
      }
      if (/加入了群/.test(txt)) return "sys:join";
      if (/升级至/.test(txt)) return "sys:levelup";
      if (/全员[^。！!]{0,8}(?:禁言|发言)|(?:禁言|发言)[^。！!]{0,8}全员/.test(txt)) return "sys:mute";
      if (/最佳手气/.test(txt)) return "rp:lucky";
      if (/^你领取了/.test(txt) || (/领取了/.test(txt) && /红包/.test(txt))) return "rp:got";
      if (/签到/.test(txt)) return "sys:checkin";
      if (mt === 100) return "sys:weibo";
      if (kind === "system" || isAsst || tmpl) return "sys:other";
    }
    if (kind === "normal" && !m.quote && !(m.images && m.images.length)
        && !(m.cards && m.cards.length) && !m.file) {
      const ot = m.own_text != null ? String(m.own_text) : String(m.text || "");
      if (media === 0 && isGreeting(ot)) return "greet";
      if (media === 0 && isNightGreeting(ot)) return "night";
      if (ot && RP_THANKS_RE.test(ot.trim())) return "rp:thanks";
    }
    return "";
  }
  // 「隐藏」：渲染前剔除（与黑名单 hide 同一口径；搜索/引用直跳的 _target 始终放行）
  function presentDropped(m) {
    if (typeof SC_STATIC !== "undefined" && SC_STATIC) return false;
    if (!m || m._target) return false;
    if (recallNoticeSuppressed(m)) return true;
    const cat = presentCategory(m);
    if (!cat) return false;
    // 粉丝群防诈提醒沿用原 CSS 隐藏（.notice-hidden + noticeReveal 搜索放行）；
    // 其它被归到防诈的非系统消息才走渲染前剔除
    if (cat === "sys:fraud" && String(m.kind || "") === "system" && Number(m.sender_id || 0) === FRAUD_SENDER_ID) return false;
    if (presentTreat(cat) !== "hide") return false;
    if (S.noticeReveal && S.noticeReveal.has(String(m.mid))) return false;
    return true;
  }

  function applyCompaction(opts) {
    const immediate = !!(opts && opts.immediate);
    // 防诈提醒：隐藏（档位=hide）+ 搜索跳转放行
    listEl.querySelectorAll('[data-hideable="antifraud"]').forEach((n) => {
      n.classList.toggle("notice-hidden",
        presentTreat("sys:fraud") === "hide" && !S.noticeReveal.has(String(n.dataset.mid)));
    });
    // 容器：单群=#msg-list 直接子级；双栏=各 .mg-day 盒（消息挂在盒内，不再是 listEl 直接子级）
    const boxes = (S.merge && listEl.classList.contains("merged-cols"))
      ? [...listEl.querySelectorAll(".mg-day")]
      : [listEl];
    boxes.forEach((box) => {
      box.querySelectorAll(".msg.compact-hidden, .m-text.compact-hidden")
        .forEach((n) => n.classList.remove("compact-hidden"));
      // 消息可能包在 .msg-run 里：摊平成“消息 / 分隔条”序列，分隔条用来打断连续段。
      const flat = [];
      [...box.children].forEach((c) => {
        if (c.classList && (c.classList.contains("compact-summary") || c.classList.contains("seen-gap"))) return;
        if (c.classList.contains("msg-run")) {
          [...c.children].forEach((k) => { if (k.classList.contains("msg") || k.classList.contains("msg-system")) flat.push(k); });
        } else if (c.classList.contains("msg") || c.classList.contains("msg-system")) {
          flat.push(c);
        } else {
          flat.push(null);
        }
      });
      const runs = [];
      const greetTreat = presentTreat("greet");
      let i = 0;
      while (i < flat.length) {
        const n = flat[i];
        if (!n) { i++; continue; }
        const kind = n.dataset.compact;
        if (kind === "greet" && greetTreat === "fold" && (n.dataset.pcat || "") === "greet") {
          const run = [n];
          let j = i + 1;
          while (j < flat.length && flat[j] && flat[j].dataset.compact === "greet"
                 && (flat[j].dataset.pcat || "") === "greet") { run.push(flat[j]); j++; }
          runs.push(run);
          i = j;
          continue;
        }
        if (kind === "rp" && (n.dataset.pcat || "") === "rp:thanks") applyRpCompact(n, presentTreat("rp:thanks") === "compact");
        i++;
      }
      foldGreetRuns(runs, box);
    });
    // 统一「消息呈现」：其它小类的五档、黑名单五档，以及群主橙色气泡增强
    applyPresentation();
    syncCardMores(listEl);   // 卡片正文超 4 行的补「展开更多 / 收起」按钮（含双栏）
    // 所有可见性变化都落定后，统一把头像/昵称挂到组内第一条可见消息
    syncRunHeads();
    // 双栏：折叠开合改变布局 → 触发重排（汇总条会并入定位序列）
    if (S.merge && listEl.classList.contains("merged-cols")) {
      if (immediate) mgSettleNow(); else scheduleMgSettle(30);
    }
    scheduleSticky(40);   // 折叠/隐藏改变高度 → 悬浮头像重新定位
    requestAnimationFrame(anchorCapture);   // 重新记录滚动锚点（布局已稳定）
  }

  // ── 统一「消息呈现」的 DOM 生效层 ─────────────────────────────
  // 原文 raw：渲染期直接输出 raw_text（不做 DOM 变形）
  // 胶囊 capsule：单条官方风格胶囊（系统/红包本位；普通消息收成一行胶囊，点击可展开）
  // 精简 compact：保留头像/发言人，正文压缩成一行摘要（点击展开原文）
  // 折叠 fold：连续多条同小类消息合并成一条可展开汇总胶囊
  // 隐藏 hide：渲染前剔除（presentDropped / blkDropped）
  // 汇总条要插在「边界空隙」.seen-gap 之前：gap 在 DOM 上紧贴它的锚点（组容器/消息），
  // 汇总条永远排在 gap 上面（截图里就是：折叠胶囊 → 34px 空隙 + 「以下是新消息」线 → 消息）。
  function mgAnchorInsertPoint(anchor) {
    let p = anchor;
    while (p && p.previousElementSibling && p.previousElementSibling.classList
           && p.previousElementSibling.classList.contains("seen-gap")) {
      p = p.previousElementSibling;
    }
    return p;
  }
  function mkPresentSummary() {
    const summary = el("div", "compact-summary");
    summary.addEventListener("click", () => {
      const k = summary.dataset.pfFor;
      if (!k) return;
      if (S.presentOpen.has(k)) S.presentOpen.delete(k); else S.presentOpen.add(k);
      applyCompaction({ immediate: true });
    });
    return summary;
  }

  function presentExcerptOf(node, max) {
    const m = node.__msg || {};
    const raw = rawTextOf(m) || m.system_text || m.text || "";
    return shortTextExcerpt(raw, max || 44);
  }

  function applyPresentCompact(node, cat) {
    const mid = String(node.dataset.mid || "");
    const key = "pf:compact:" + mid;
    const open = S.presentOpen.has(key) || !!(node.__msg && node.__msg._target);
    node.classList.add("prc-compact", "prc-fold");
    if (open) node.classList.add("prc-open");
    let cover = node.querySelector(":scope > .prc-cover");
    if (!cover) {
      cover = el("button", "prc-cover");
      cover.type = "button";
      cover.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (S.presentOpen.has(key)) S.presentOpen.delete(key); else S.presentOpen.add(key);
        applyCompaction({ immediate: true });
      });
      node.appendChild(cover);
    }
    const who = String(node.dataset.sname || (node.__msg && node.__msg.sender_name) || "").trim();
    const excerpt = presentExcerptOf(node, 46);
    const isSys = node.classList.contains("msg-system");
    const av = isSys && who ? `<span class="prc-mini-av" aria-hidden="true">${esc(who.slice(0, 1))}</span>` : "";
    cover.title = open ? "点击收起" : "点击展开原文";
    cover.setAttribute("aria-expanded", open ? "true" : "false");
    cover.innerHTML = open
      ? '<span class="prc-mini">收起</span>'
      : (av + `<span class="prc-hint">${esc((who ? who + "：" : "") + (excerpt || (presentLabelOf(cat) + "已精简")))}</span>` +
         '<span class="prc-tag">精简</span>');
  }

  function applyPresentCapsule(node, cat) {
    const mid = String(node.dataset.mid || "");
    const key = "pf:cap:" + mid;
    const open = S.presentOpen.has(key) || !!(node.__msg && node.__msg._target);
    node.classList.add("prc-capsule");
    if (open) node.classList.add("prc-open");
    let btn = node.querySelector(":scope > .prc-pillbtn");
    if (!btn) {
      btn = el("button", "prc-pillbtn");
      btn.type = "button";
      btn.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        if (S.presentOpen.has(key)) S.presentOpen.delete(key); else S.presentOpen.add(key);
        applyCompaction({ immediate: true });
      });
      node.appendChild(btn);
    }
    const who = String(node.dataset.sname || (node.__msg && node.__msg.sender_name) || "").trim();
    const excerpt = presentExcerptOf(node, 52);
    btn.title = open ? "点击收起" : "点击展开原文";
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.innerHTML = `<span class="prc-hint">${esc((who ? who + "：" : "") + (excerpt || presentLabelOf(cat)))}</span>`;
  }

  function applyPresentation() {
    if (!listEl) return;
    // 群主橙色气泡（增强）
    const ownerOn = presentEnh("ownerBubble");
    listEl.querySelectorAll('.msg[data-owner="1"]').forEach((node) => {
      node.classList.toggle("owner", ownerOn);
    });
    // 清掉上一轮的变形痕迹，按当前设置重画（展开态存在 S.presentOpen）
    listEl.querySelectorAll(".prc-fold, .prc-open, .prc-compact, .prc-capsule, .prc-collapsed, .prc-hidden")
      .forEach((n) => n.classList.remove("prc-fold", "prc-open", "prc-compact", "prc-capsule", "prc-collapsed", "prc-hidden"));
    listEl.querySelectorAll(".prc-cover, .prc-pillbtn").forEach((n) => n.remove());
    listEl.querySelectorAll("[data-pf-key]").forEach((n) => { delete n.dataset.pfKey; });
    const boxes = (S.merge && listEl.classList.contains("merged-cols"))
      ? [...listEl.querySelectorAll(".mg-day")]
      : [listEl];
    boxes.forEach((box) => {
      const flat = [];
      [...box.children].forEach((c) => {
        if (c.classList && (c.classList.contains("compact-summary") || c.classList.contains("seen-gap"))) return;
        if (c.classList.contains("msg-run")) {
          [...c.children].forEach((k) => {
            if (k.classList.contains("msg") || k.classList.contains("msg-system")) flat.push(k);
          });
        } else if (c.classList.contains("msg") || c.classList.contains("msg-system")) {
          flat.push(c);
        } else {
          flat.push(null);
        }
      });
      // 现有汇总条按 key 池化复用（避免每次重排都重建 DOM）
      const pool = new Map();
      [...box.children].forEach((c) => {
        if (!(c.classList && c.classList.contains("compact-summary") && c.dataset.pfCat)) return;
        const k = String(c.dataset.pfFor || "");
        if (!pool.has(k)) pool.set(k, []);
        pool.get(k).push(c);
      });
      const used = new Set();
      const lastAt = new Map();
      let i = 0;
      while (i < flat.length) {
        const node = flat[i];
        if (!node) { i++; continue; }
        const cat = node.dataset.pcat || "";
        if (!cat) { i++; continue; }
        const treat = presentTreat(cat);
        if (treat === "raw") { i++; continue; }
        if (treat === "hide") {
          node.classList.add("prc-hidden", "prc-collapsed");
          i++;
          continue;
        }
        if (treat === "fold") {
          if (cat === "greet") { i++; continue; }   // 问候折叠由 foldGreetRuns 处理（沿用既有 key）
          const run = [node];
          let j = i + 1;
          while (j < flat.length && flat[j] && (flat[j].dataset.pcat || "") === cat
                 && presentTreat(flat[j].dataset.pcat || "") === "fold") {
            run.push(flat[j]); j++;
          }
          if (!run.some((n) => n.classList.contains("notice-hidden"))) {
            const first = run[0];
            const key = "pf:" + cat + ":" + String(first.dataset.mid || "");
            const expanded = S.presentOpen.has(key);
            const anchor = first.closest(".msg-run") || first;
            const parent = anchor.parentNode || box;
            let summary = null;
            const cand = pool.get(key);
            if (cand && cand.length) {
              summary = cand.shift();
              cand.forEach((dup) => { used.add(dup); dup.remove(); });
              pool.set(key, []);
            }
            if (!summary) summary = mkPresentSummary();
            used.add(summary);
            const prev = lastAt.get(anchor) || null;
            const before = mgAnchorInsertPoint(anchor);
            const okPos = prev
              ? (summary.parentNode === parent && summary.previousElementSibling === prev)
              : (summary.parentNode === parent && summary.nextElementSibling === before);
            if (!okPos) {
              if (prev && prev.parentNode === parent) parent.insertBefore(summary, prev.nextSibling);
              else parent.insertBefore(summary, before);
            }
            lastAt.set(anchor, summary);
            const label = presentLabelOf(cat);
            summary.dataset.pfCat = cat;
            summary.dataset.pfFor = key;
            summary.dataset.ts = first.dataset.ts || "";
            summary.textContent = expanded
              ? `收起 ${run.length} 条${label}`
              : `🙈 已折叠 ${run.length} 条${label}（点击展开）`;
            summary.title = expanded ? "点击收起" : "点击展开原文";
            run.forEach((n) => {
              n.classList.toggle("prc-collapsed", !expanded);
              n.classList.toggle("prc-folded", !expanded);
              if (expanded) delete n.dataset.pfKey; else n.dataset.pfKey = key;
            });
          }
          i = j;
          continue;
        }
        if (treat === "compact") {
          if (cat === "rp:thanks") { i++; continue; }   // 红包感谢语保留专用精简提示（applyRpCompact）
          applyPresentCompact(node, cat);
          i++;
          continue;
        }
        if (treat === "capsule") {
          if (!node.classList.contains("msg-system")) applyPresentCapsule(node, cat);
          i++;
          continue;
        }
        i++;
      }
      pool.forEach((list) => list.forEach((n) => { if (!used.has(n)) n.remove(); }));
    });
  }

  function mkGreetSummary() {
    const summary = el("div", "compact-summary");
    summary.addEventListener("click", () => {
      const k = summary.dataset.for;
      if (!k) return;
      if (S.compactOpen.has(k)) S.compactOpen.delete(k); else S.compactOpen.add(k);
      applyCompaction({ immediate: true });
    });
    return summary;
  }

  // 一个日盒内的全部连续打招呼段：按「段首 key」复用汇总条（保留展开态），
  // 把复用到的/新建的汇总条移动/放到段首之前，并删掉本轮不再需要的汇总条。
  // 迟到插入会把某一段拆开/合并（段的首条 mid 变化、位置后移），旧实现只看
  // anchor.previousElementSibling 就地复用 → 旧汇总留在原地、新汇总又插一条，
  // 结果同一个 key 出现两条汇总条，且整组被顶下去一个汇总条高。
  function foldGreetRuns(runs, box) {
    const pool = new Map();                 // key → 盒内现有汇总条（按 DOM 顺序）
    [...box.children].forEach((c) => {
      if (!(c.classList && c.classList.contains("compact-summary"))) return;
      const k = String(c.dataset.for || "");
      if (!pool.has(k)) pool.set(k, []);
      pool.get(k).push(c);
    });
    const used = new Set();
    const lastAt = new Map();               // 组首节点 → 已放进该组的最后一条汇总条
    runs.forEach((run) => {
      const first = run[0];
      const key = String(first.dataset.mid);
      const expanded = S.compactOpen.has(key);
      const anchor = first.closest(".msg-run") || first;   // 汇总条挂在整组前面
      const parent = anchor.parentNode || box;             // 双栏下挂在 .mg-day 盒内
      let summary = null;
      const cand = pool.get(key);
      if (cand && cand.length) {
        summary = cand.shift();
        // 同 key 的多余汇总条（历史遗留的重复）：直接清掉，别留在原地
        cand.forEach((dup) => { used.add(dup); dup.remove(); });
        pool.set(key, []);
      }
      if (!summary) summary = mkGreetSummary();
      used.add(summary);
      // 位置：紧贴组首之前；同一组首已有别的段的汇总条时顺序排在它们之后（都在组首）
      const prev = lastAt.get(anchor) || null;
      const before = mgAnchorInsertPoint(anchor);
      const okPos = prev
        ? (summary.parentNode === parent && summary.previousElementSibling === prev)
        : (summary.parentNode === parent && summary.nextElementSibling === before);
      if (!okPos) {
        if (prev && prev.parentNode === parent) parent.insertBefore(summary, prev.nextSibling);
        else parent.insertBefore(summary, before);
      }
      lastAt.set(anchor, summary);
      summary.dataset.for = key;
      summary.dataset.ts = first.dataset.ts || "";
      summary.textContent = expanded
        ? `收起 ${run.length} 条打招呼信息`
        : `🙈 已折叠 ${run.length} 条打招呼信息（点击展开）`;
      run.forEach((n) => {
        n.classList.toggle("compact-hidden", !expanded);
      });
    });
    // 清理：本轮没有任何段再需要它的汇总条（折叠段消失/合并到别的 key）
    pool.forEach((list) => list.forEach((n) => { if (!used.has(n)) n.remove(); }));
    scheduleDateFloat();
  }

  function applyRpCompact(node, enabled) {
    const mid = String(node.dataset.mid);
    const body = node.querySelector(".m-body");
    const textEl = body && body.querySelector(".m-text");
    if (!body || !textEl) return;
    if (!enabled) {
      const old = body.querySelector(".rp-summary");
      if (old) old.remove();
      textEl.classList.remove("compact-hidden");
      return;
    }
    const expanded = S.compactOpen.has(mid);
    let chip = body.querySelector(".rp-summary");
    if (!chip) {
      chip = el("span", "rp-summary");
      chip.addEventListener("click", () => {
        if (S.compactOpen.has(mid)) S.compactOpen.delete(mid); else S.compactOpen.add(mid);
        applyCompaction({ immediate: true });
      });
      body.insertBefore(chip, textEl);
    }
    chip.innerHTML = `<span class="rp-emoji">🧧</span>${esc(node.dataset.compactLabel || "红包感谢")}`;
    chip.title = expanded ? "点击收起原文" : "点击查看原文";
    textEl.classList.toggle("compact-hidden", !expanded);
  }

  // ── 滚动与翻页 ─────────────────────────────────────────
  // 初始贴底（刷新 / 首次加载最新页）：首次渲染时图片、卡片、双栏 mgPlaceGlobal 都还没稳定，
  // 若先按估算高度画出来，随后几次重排会把“最新消息”顶出视口（用户看到闪一下再上跳）。
  // 这段时间：① 列表先隐藏；② 每次布局变化都强制贴底；③ 用户一动手就立即交还控制权。
  let bootPin = false, bootPinTimer = 0;
  let bootPhase = true;            // 首次启动/恢复落点期间：别用临时加载态覆盖上次位置
  let bootPosMap = readPosMap();   // 启动瞬间的存档快照：首屏任何二次切视图都读这份
  let bootUserTouched = false;     // 用户一动滚轮/触摸就放弃强制落点
  ["wheel", "touchstart", "pointerdown", "keydown"].forEach((ev) =>
    sc.addEventListener(ev, () => { bootUserTouched = true; }, { passive: true }));
  setTimeout(() => { bootPhase = false; }, 8000);   // 首屏布局/二次切视图/补抓稳定后再允许写位置
  let bootUnreadMid = null;        // 首屏要定位的「第一条未读」mid（null = 正常贴底）
  let bootPillAfterMid = null;     // 回上次位置后：把锚点下方已载入的消息计入浮标（在恢复滚动后执行）
  let bootRestorePos = null;       // 首屏要恢复的「上次离开位置」（模式=last 且有本机记录）
  let bootLineMid = null;          // 首屏要把「上次看到这里」分割线垂直居中时的边界 mid
  // 视图刚加载（切群/合并加载最新页）后的短暂贴底窗口：这段时间里图片、卡片、双栏定位还会陆续
  // 把内容撑高，需要继续贴住底部才不会停在“离最新还有几百 px”的地方。窗口结束（或新消息到达时提前结束）
  // 后就把控制权交还用户——新消息只计数、不滚动（自动跟读关闭时的行为）。
  let pinUntil = 0;
  // 贴底收敛链的代次：跳转/居中/恢复一旦接管滚动，旧的「继续贴底」链条必须立刻作废。
  // 否则两条定时链会来回抢 scrollTop（Windows 上表现为首条未读定位完又被拽到底部）。
  let scrollPinGen = 0;
  function cancelScrollPin() { scrollPinGen++; pinUntil = 0; }
  function pinBottomWindow(ms) { pinUntil = Math.max(pinUntil, performance.now() + (ms || 3000)); }
  function pinActive() { return !S.userAwayBottom && performance.now() < pinUntil; }
  function bootPinStart() {
    bootPin = true;
    S.userAwayBottom = false;
    listEl.classList.add("boot-hide");
    clearTimeout(bootPinTimer);
  }
  function bootPinArm(ms) {
    clearTimeout(bootPinTimer);
    bootPinTimer = setTimeout(bootPinEnd, ms || 3000);
  }
  function bootPinEnd() {
    bootPin = false;
    clearTimeout(bootPinTimer);
    listEl.classList.remove("boot-hide");
  }
  function bootPinUserEnd() { if (bootPin) bootPinEnd(); }
  // 首屏二次切视图/补抓可能把视口又带回最新：在启动窗口内再钉几次，用户一动就停。
  function applyBootTarget(pos) {
    if (bootUserTouched || !S.items.length) return;
    if (lineHold) return;            // 正在把「上次看到这里」居中：别把它顶回吸顶区
    // 只有存在「上次看到这里」锚点时才强制；普通「上次位置」交给 restoreScroll 原逻辑
    if (!pos.seenAboveMid && !pos.seenMid) return;
    const scTop = sc.getBoundingClientRect().top;
    const topOff = (() => {
      if (!S.merge) return 12;
      const hh = listEl.querySelector(".mg-head");
      const dd = listEl.querySelector(".mg-dsep");
      const pad = parseFloat(getComputedStyle(sc).paddingTop) || 0;
      return pad + (hh ? hh.offsetHeight : 32) + (dd ? dd.offsetHeight : 26) + 8;
    })();
    for (const mid of [pos.seenAboveMid, pos.seenMid, pos.anchorMid].filter(Boolean)) {
      const el = listEl.querySelector(
        `.msg[data-mid="${CSS.escape(String(mid))}"], .msg-system[data-mid="${CSS.escape(String(mid))}"]`);
      if (!el) continue;
      const delta = el.getBoundingClientRect().top - scTop - topOff;
      if (delta < -8 || delta > 40) sc.scrollTop = Math.max(0, sc.scrollTop + delta);
      return;
    }
  }
  function enforceBootPos(pos) {
    [700, 2000, 4500].forEach((t) => setTimeout(() => applyBootTarget(pos), t));
  }
  // 首屏不管被哪次自动重载/二次切视图带回最新，都在启动窗口内按存档快照再钉几次。
  const bootViewGid = localStorage.getItem("wcd.gid") || "";
  function enforceBootSaved() {
    if (bootUserTouched || !bootPosMap) return;
    if (bootLineMid || lineHold || lineGuard) return;   // 本次落点是「线居中」，不能再按旧书签顶到顶部
    if (bootViewGid === "merge") { if (!S.merge) return; }
    else if (!bootViewGid || S.merge || String(S.current) !== bootViewGid) return;
    const key = S.merge ? mergePosKey() : String(S.current);
    const p = bootPosMap[key];
    if (!p || p.atBottom || (!p.seenAboveMid && !p.seenMid)) return;
    if (S.merge) {
      const gids = (p.gids || []).map(Number);
      const want = S.mergeGids.map(Number);
      if (gids.length !== want.length || gids.some((g, i) => g !== want[i])) return;
    }
    applyBootTarget({ anchorMid: p.mid, seenAboveMid: p.seenAboveMid, seenMid: p.seenMid });
  }
  [900, 1800, 3200, 5000].forEach((t) => setTimeout(() => { try { enforceBootSaved(); } catch (e) {} }, t));
  function bootReveal() {
    // 先在同一帧里贴到底，再把列表显示出来
    requestAnimationFrame(() => {
      if (!bootPin && !bootLineMid && !bootRestorePos && !bootUnreadMid) return;
      // 首屏恢复「上次看到这里」：把分割线垂直居中（线是视觉层，等布局稳定后由 centerSeenLine 校正）
      if (bootLineMid) {
        const mid = String(bootLineMid);
        bootLineMid = null;
        pinUntil = 0;
        bootPinEnd();
        listEl.classList.remove("boot-hide");
        S.userAwayBottom = true;
        const node = listEl.querySelector(
          `.msg[data-mid="${CSS.escape(mid)}"], .msg-system[data-mid="${CSS.escape(mid)}"]`);
        if (node) {
          centerOnUnread(mid);
          if (bootPillAfterMid) { const m0 = bootPillAfterMid; bootPillAfterMid = null; pillAddAfterAnchor(m0); }
          return;
        }
        // 边界没渲染出来：退回贴底，别把列表留在隐藏状态
        if (typeof lineGuard !== "undefined") lineGuard = false;
      }
      // 首屏恢复「上次离开的位置」：直接按锚点落位，别再贴底
      if (bootRestorePos) {
        const pos = bootRestorePos;
        bootRestorePos = null;
        pinUntil = 0;                 // 关掉“图片继续撑高就贴底”，否则会被拉回最新
        bootPinEnd();
        listEl.classList.remove("boot-hide");
        restoreScroll(pos);
        enforceBootPos(pos);
        S.userAwayBottom = true;      // 停在历史里，别自动跟到最新
        if (bootPillAfterMid) { const m0 = bootPillAfterMid; bootPillAfterMid = null; pillAddAfterAnchor(m0); }
        return;
      }
      // 有待定位的未读：直接停在它上面，别再贴底
      if (bootUnreadMid) {
        const node = pillNode(bootUnreadMid);
        if (node) {
          pinUntil = 0;                 // 关掉“图片继续撑高就贴底”，否则会被拉回最新
          scrollToMsg(node, { top: true });
          bootPinEnd();
          node.classList.add("flash");
          setTimeout(() => node.classList.remove("flash"), 1900);
          bootUnreadMid = null;
          pillRefreshSoon();
          return;
        }
        bootUnreadMid = null;           // 节点没渲染出来就退回贴底
      }
      scrollToBottom(false, true);
      listEl.classList.remove("boot-hide");
    });
  }
  function nearBottom() {
    return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 140;
  }
  // 自动跟读总开关：关闭时（默认）新消息只计入「N 条新消息」胶囊，绝不改动滚动位置；
  // 首屏加载（bootPin）期间例外——列表此时是隐藏的，内容高度也还没稳定，必须继续贴底。
  function autoFollowOn() { return S.follow || bootPin; }
  // 上下文视图已经翻到最新（没有更晚的消息）→ 回到实时模式。
  // 触底时如果不做这一步，markRead 会一直被 "mode !== live" 挡住：
  // 用户明明滑到了最新，侧栏/胶囊却一直显示未读。
  function exitCtxToLive() {
    if (S.mode !== "context" || S.hasMoreDown) return false;
    S.ctxRestore = false;
    S.mode = "live";
    S.userAwayBottom = false;        // 当前就在底部，恢复跟读判断的基准
    hideBanner();
    updateLoadBottom();
    scheduleMarkRead();
    return true;
  }

  const SCROLL_LOG = [];              // DEBUG: 最近 200 次 scrollToBottom 调用（含调用栈），排查“不该滚时滚了”
  function scrollToBottom(smooth, force) {
    if (force && !bootPin) releaseLineHold(true);   // 明确要求回到底部：撤销线居中锚；首屏加载中的贴底不算用户意图
    // 正在按锚点居中/恢复（首条未读、上次位置、分割线）：跳转有它自己的锚定循环，
    // 这里的贴底会和它来回抢 scrollTop。让位，别启动新的收敛链。
    if (lineHold || S.restoring) return;
    const v = currentWindow();
    if (v && v.end < v.items.length) {
      drawWindow(v,v.items.length-1,null,"end");
      smooth = false;
    }
    SCROLL_LOG.push({
      t: Math.round(performance.now()), smooth: !!smooth, force: !!force,
      follow: !!S.follow, boot: bootPin, away: !!S.userAwayBottom, mode: S.mode,
      stack: String((new Error()).stack || "").split("\n").slice(1, 4).join(" | ").slice(0, 400),
    });
    if (SCROLL_LOG.length > 200) SCROLL_LOG.shift();
    const gen = viewGen;
    const pinGen = ++scrollPinGen;    // 新链条：旧的收敛链（如果有）立即作废
    if (force || bootPin) S.userAwayBottom = false;   // 明确要求回到底部 / 初始贴底：忽略“已上滚”标记
    sc.scrollTo({ top: sc.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    // 内容高度会随图片/卡片加载漂移 → 收敛式修正（不追已经离得很远的用户，也不跟正在看历史的用户抢）
    let tries = 0;
    const tick = () => {
      if (pinGen !== scrollPinGen) return;   // 已被跳转/居中/恢复接管：链条作废
      if (gen !== viewGen) return;    // 已经切到别的群/视图，旧定时器作废
      // 正在跳到某条消息（第一条未读 / 通知）：跳转有它自己的 1.4s 锚定循环，
      // 这里的强制贴底会把视口每 160ms 拽回底部，和它来回拉扯（实测页面在
      // “第一条未读”和“底部”之间反复跳 ~10000px）。跳转期间让位。
      if (listEl.classList.contains("jump-stabilize")) return;
      if (S.restoring) return;        // 正在恢复上次位置：别抢（restoreScroll 自己会钉住锚点）
      if (!force && !bootPin && S.userAwayBottom) return;   // 用户已主动上滚，停止贴底
      const delta = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      const eps = force ? 2 : 20;
      if (delta > eps && (force || bootPin || delta < 1500) && tries < 12) {
        tries += 1;
        sc.scrollTop = sc.scrollHeight;
        setTimeout(tick, 160);
      }
    };
    setTimeout(tick, smooth ? 300 : 40);
  }

  // ── 每群浏览位置记忆 ───────────────────────────────────
  function saveViewState(opts) {
    const userAction = !!(opts && opts.user);
    const allowEarly = userAction && bootUserTouched;
    if (bootPhase && !allowEarly) return;   // 首次恢复还没落定：这时 S.items/scrollTop 是临时加载态
    if (S.loading) return;                  // 加载中的半成品位置不能覆盖上次书签
    if (S.restoring && !allowEarly) return; // 正在按锚点恢复：等恢复结束再存，别把中间态写回去
    if ((!S.current && !S.merge) || (S.mode !== "live" && !S.ctxRestore) || !S.items.length) return;
    const scrollTop = sc.scrollTop;
    // 以视口顶部第一条可见消息为锚点：存「消息 + 它在视口里的位置」。
    // 不存 offsetTop：双栏重排、折叠、图片加载后 offsetTop 会变，
    // 而用户看到的是消息与视口顶部的距离。
    let anchorMid = null, anchorTop = 0, anchorBest = Infinity;
    const r0 = sc.getBoundingClientRect();
    for (const col of scrollNodeColumns()) {
      const el = firstMessageBetween(col, r0.top + 1, r0.bottom, true);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      // 取「离视口顶部最近、且真的在视口里」的那条：双栏时 DOM 顺序不等于视觉顺序，
      // 不能拿到第一条跨过视口顶的消息就停。
      if (r.height > 0 && r.bottom > r0.top + 1 && r.top < r0.bottom && r.top < anchorBest) {
        anchorBest = r.top;
        anchorMid = el.dataset.mid;
        anchorTop = r.top - r0.top;
      }
    }
    // 位置记忆的「在底部」要精确：nearBottom() 有 140px 容差，
    // 用户明明停在离底部 100px 的地方，切回来会被当成“在底部”直接吸到底。
    // ctxRestore 的窗口底部不是“最新”，别把它记成 atBottom。
    const bottomGap = sc.scrollHeight - scrollTop - sc.clientHeight;
    const atBottom = bottomGap < 2 && !S.ctxRestore;
    // 「上次看到这里」分割线如果就在这次视口里，额外记下它的消息：下次恢复时优先把线顶到
    // 吸顶区下面，而不是恢复“视口顶部那条更老的消息”（那会看起来停在分割线上方一屏）。
    let seenMid = "";
    let seenAboveMid = "";
    let historyAbove = false;
    const sb = seenBoundaryMsg();
    // 用当前真正渲染出线的节点保存：首条未读可能被黑名单/折叠隐藏，此时线画在下一条渲染出来的消息上。
    // 只按 sb.mid 查 DOM 会查不到 → 误判成“用户在翻历史”，切回来就不回线了。
    const renderedLineNode = (seenMarkNode && seenMarkNode.isConnected) ? seenMarkNode : null;
    if (!atBottom) {
      const node = renderedLineNode || (sb && listEl.querySelector(
        `.msg[data-mid="${CSS.escape(String(sb.mid))}"], .msg-system[data-mid="${CSS.escape(String(sb.mid))}"]`));
      if (node && node.getClientRects().length) {
        const nr = node.getBoundingClientRect();
        const rel = nr.top - r0.top;
        const nodeMid = String(node.dataset.mid || (sb && sb.mid) || "");
        // 线整个在视口下方 → 用户在往上翻历史；回到这个群时保持原视口，不把线拉回中间
        if (nr.top >= r0.bottom) historyAbove = true;
        // 线在视口上部 85% 才记：用户主动上翻看历史、线在屏幕底部时不强行拉回
        else if (nodeMid && nr.bottom > r0.top + 1 && rel < sc.clientHeight * 0.85) {
          seenMid = nodeMid;
          // 还要记「线上面第一条」：重开时从这条开始显示，线落在它下面
          const idx = S.items.findIndex((x) => String(x.mid) === seenMid);
          for (let k = idx - 1; k >= 0; k--) {
            const n = listEl.querySelector(
              `.msg[data-mid="${CSS.escape(String(S.items[k].mid))}"], .msg-system[data-mid="${CSS.escape(String(S.items[k].mid))}"]`);
            if (n && n.getClientRects().length) { seenAboveMid = String(S.items[k].mid); break; }
          }
        }
      } else {
        // 线不在当前窗口里：用「视口顶部这条」和它所属群的已读水位判断
        const a = S.items.find((m) => String(m.mid) === String(anchorMid));
        if (a) {
          const ag = Number(a.gid) || Number(S.current) || 0;
          const mark = Number((seenRead || {})[ag]) || 0;
          if (mark > 0 && Number(a.ts) <= mark) historyAbove = true;
        }
      }
    }
    S.groupCache[S.merge ? "merge" : S.current] = {
      items: S.items,
      mids: S.mids,
      hasMore: S.hasMore,
      scrollTop: scrollTop,
      atBottom: atBottom,
      ctxRestore: S.ctxRestore,
      anchorMid: anchorMid,
      anchorTop: anchorTop,
      anchorDelta: anchorTop,   // 兼容旧字段名
      seenMid: seenMid,
      seenAboveMid: seenAboveMid,
      historyAbove: historyAbove,
      pending: pillCount,
      pendingMids: Array.from(pillPending),
    };
    // 落点偏好 = 「回到上次离开的位置」时，位置要跨重启保留：单群和合并都记到
    // localStorage。合并视图额外存群集合/顺序，启动时不一致就不用（栏位变了，
    // 旧锚点所在的窗口也不一定是同一批消息）。
    if (S.current) {
      const map = readPosMap();
      const key = S.merge ? mergePosKey() : String(S.current);
      const rec = {
        mid: anchorMid || "", top: Math.round(anchorTop || 0),
        scrollTop: Math.round(scrollTop || 0), atBottom: atBottom, ts: Date.now(),
        seenMid: seenMid || "",
        seenAboveMid: seenAboveMid || "",
        historyAbove: historyAbove,
      };
      if (S.merge) rec.gids = S.mergeGids.map(Number);
      map[key] = rec;
      const keys = Object.keys(map);
      if (keys.length > 60) {
        keys.sort((a, b) => (Number(map[a] && map[a].ts) || 0) - (Number(map[b] && map[b].ts) || 0));
        keys.slice(0, keys.length - 60).forEach((k) => delete map[k]);
      }
      writePosMap(map);
      pushPosMap(map);
    }
  }

  // 阅读进度持久化：不能只在 pagehide/切群时存 —— 桌面版关窗是隐藏到托盘，
  // 托盘右键「退出」直接 app.exit(0)，WebView 的 pagehide 不可靠；滚动后必须自行落盘。
  let viewSaveTimer = 0;
  function scheduleSaveViewState(ms) {
    clearTimeout(viewSaveTimer);
    viewSaveTimer = setTimeout(() => {
      viewSaveTimer = 0;
      try { saveViewState({ user: true }); } catch (e) {}
    }, ms == null ? 350 : ms);
  }
  function flushViewState(force) {
    if (viewSaveTimer) { clearTimeout(viewSaveTimer); viewSaveTimer = 0; }
    try { saveViewState({ user: !!force }); } catch (e) {}
  }
  window.__wcdSaveViewState = () => { flushViewState(true); return true; };

  function savedPosFor(gid) {
    const map = (bootPhase && bootPosMap) ? bootPosMap : readPosMap();
    const p = map[String(gid)];
    return p && p.mid ? p : null;
  }

  // 合并视图的位置档案键：带上群集合与栏序，换过合并范围就互不串用。
  function mergePosKey() { return "merge:" + S.mergeGids.join(","); }

  function savedMergePos() {
    const map = (bootPhase && bootPosMap) ? bootPosMap : readPosMap();
    const p = map[mergePosKey()];
    if (!p || !p.mid) return null;
    const gids = (p.gids || []).map(Number);
    const want = S.mergeGids.map(Number);
    if (gids.length !== want.length || gids.some((g, i) => g !== want[i])) return null;
    return p;
  }

  // ── 已读分割线（线下＝新消息）─────────────────────────
  // 进入视图时冻结各群已读水位，在「最后一条已读」和「第一条未读」之间画一条线。
  // 只做视觉标记：不进 S.items、不参与排版/已读/浮标，也不写 localStorage。
  // 下次进入视图（切群/重开）会重新冻结；那时旧线自然消失，只按新水位画新线。
  let seenRead = null, seenMarkEl = null, seenMarkNode = null, seenMarkGroup = null;
  let seenMarkRaf = 0, seenMarkT = 0, seenMarkN = 0;
  // 合并双栏：除了时间最早的那条线（视口锚点），每个群各画一条自己的首条未读线。
  // key=gid；el/node/group 各自独立，锚点变量仍只指向最早那条。
  const seenExtra = new Map();
  function dropExtra(x, keepClasses) {
    if (!x) return;
    if (x.el) { if (x.el.isConnected) x.el.remove(); x.el = null; }
    if (!keepClasses && x.group) x.group.classList.remove("seen-boundary", "seen-boundary-cont");
    if (x.node) x.node = null;
    if (x.group) x.group = null;
  }
  function clearSeenExtras() {
    for (const x of seenExtra.values()) dropExtra(x, false);
    seenExtra.clear();
  }
  function captureSeenRead() {
    seenRead = Object.assign({}, S.read || {});
    seenMarkEl = null;
    mgClearSeenGaps();
    clearSeenExtras();
    if (seenMarkNode) seenMarkNode.classList.remove("seen-boundary", "seen-boundary-cont");
    if (seenMarkGroup) seenMarkGroup.classList.remove("seen-boundary", "seen-boundary-cont");
    seenMarkNode = null;
    seenMarkGroup = null;
    if (seenMarkRaf) { cancelAnimationFrame(seenMarkRaf); seenMarkRaf = 0; }
    clearTimeout(seenMarkT); seenMarkT = 0; seenMarkN = 0;
  }
  function clearSeenRead() {
    seenRead = null;
    if (seenMarkEl) { seenMarkEl.remove(); seenMarkEl = null; }
    mgClearSeenGaps();
    clearSeenExtras();
    if (seenMarkNode) seenMarkNode.classList.remove("seen-boundary", "seen-boundary-cont");
    if (seenMarkGroup) seenMarkGroup.classList.remove("seen-boundary", "seen-boundary-cont");
    seenMarkNode = null;
    seenMarkGroup = null;
    if (seenMarkRaf) { cancelAnimationFrame(seenMarkRaf); seenMarkRaf = 0; }
    clearTimeout(seenMarkT); seenMarkT = 0; seenMarkN = 0;
  }
  // 当前视图里第一条「自己群未读」的消息（按 S.items 时间升序扫）；自己发出的消息不算新消息
  function seenBoundaryMsg() {
    if (!seenRead) return null;
    for (const m of S.items || []) {
      if (isOwnMsg(m) || m.history_only) continue;   // 历史补录不算未读 / 分隔线
      const gid = Number(m.gid) || Number(S.current) || 0;
      const mark = Number(seenRead[gid]) || 0;
      if (mark > 0 && Number(m.ts) > mark) return m;
    }
    return null;
  }
  // 某个群在当前窗口里第一条真正渲染出来的未读消息（跳过自己发出的消息）
  function firstUnreadNodeOf(gid, mark) {
    if (!(mark > 0)) return null;
    const g = Number(gid) || 0;
    const v = currentWindow();
    if (v && (v.before.get(g) || 0) > mark) return null;
    for (const m of (v ? v.rows : S.items) || []) {
      if (Number(m.gid) !== g || Number(m.ts) <= mark || isOwnMsg(m) || m.history_only) continue;
      const n = listEl.querySelector(
        `.msg[data-mid="${CSS.escape(String(m.mid))}"], .msg-system[data-mid="${CSS.escape(String(m.mid))}"]`);
      if (n && n.getClientRects().length) return n;
    }
    return null;
  }
  // 把一条 .seen-mark 定位到它所属栏的范围；单群恢复默认 left/right。
  function placeSeenMark(markEl, node, top) {
    if (!markEl) return;
    let spanLeft = "", spanWidth = "";
    if (S.merge && listEl.classList.contains("merged-cols")) {
      const col = node.closest(".mg-col");
      if (col) {
        const cr = col.getBoundingClientRect(), lr = listEl.getBoundingClientRect();
        spanLeft = Math.max(0, Math.round((cr.left - lr.left) * 10) / 10) + "px";
        spanWidth = Math.max(0, Math.round(cr.width * 10) / 10) + "px";
      }
    }
    if (markEl.dataset.span !== spanLeft + ":" + spanWidth) {
      markEl.style.left = spanLeft;
      markEl.style.width = spanWidth;
      markEl.style.right = spanWidth ? "auto" : "";
      markEl.dataset.span = spanLeft + ":" + spanWidth;
    }
    if (markEl.dataset.top !== String(top)) {
      markEl.style.top = top + "px";
      markEl.dataset.top = String(top);
    }
  }
  // 合并双栏里每个群各一条线；锚点仍由上面 time 最早的 seenBoundaryMsg 决定。
  function updateSeenExtras(anchorGid) {
    if (!S.merge || !seenRead || !listEl.classList.contains("merged-cols")) {
      clearSeenExtras();
      return;
    }
    const wanted = new Set();
    const anchor = Number(anchorGid) || 0;
    for (const raw of S.mergeGids || []) {
      const g = Number(raw) || 0;
      if (!g || g === anchor) continue;
      const mark = Number(seenRead[g]) || 0;
      if (!(mark > 0)) continue;
      const node = firstUnreadNodeOf(g, mark);
      if (!node || (seenMarkNode && node === seenMarkNode)) continue;
      const key = String(g);
      wanted.add(key);
      let x = seenExtra.get(key);
      if (!x) {
        const line = el("div", "seen-mark");
        line.setAttribute("role", "separator");
        line.innerHTML = "<span>以下是新消息</span>";
        listEl.appendChild(line);
        x = { gid: g, el: line, node: null, group: null };
        seenExtra.set(key, x);
      }
      const run = node.closest(".msg-run");
      const firstMsg = run ? run.querySelector(".msg") : null;
      const atRunStart = !run || firstMsg === node;
      const group = atRunStart ? (run || node) : node;
      if (x.group && x.group !== group) x.group.classList.remove("seen-boundary", "seen-boundary-cont");
      x.node = node;
      x.group = group;
      group.classList.add(atRunStart ? "seen-boundary" : "seen-boundary-cont");
      const lb = listEl.getBoundingClientRect();
      const gap = seenGapOf(node);
      placeSeenMark(x.el, node, gap ? mgGapCenterTop(gap, lb)
        : seenMarkTop(group, lb, group.getBoundingClientRect()));
    }
    for (const [key, x] of Array.from(seenExtra.entries())) {
      if (wanted.has(key)) continue;
      const keep = !!(x.group && x.group === seenMarkGroup);
      dropExtra(x, keep);
      seenExtra.delete(key);
    }
  }
  // 合并双栏「以下是新消息」的 34px 留白是一个**真实的占位元素** .seen-gap（height:34px），
  // 它像折叠汇总条一样作为「带 before 的 isSep」参与双栏拉链定位；线画在它的几何中心。
  // （旧做法是把 +34 塞进边界消息 marginTop，再用 run.marginTop=34 / 头像 margin−34 抵扣；
  //  跨栏锚点赢过本栏 floor 时 +34 没进 target，抵扣却照做 → 消息被抬到组容器盒子上方，
  //  按 group.top−17 画的线就压在消息头上。）
  function mgSeenBoundaryNodes() {
    const out = new Map();
    if (!S.merge || !listEl || !listEl.classList.contains("merged-cols") || !seenRead) return out;
    for (const raw of S.mergeGids || []) {
      const g = Number(raw) || 0;
      const mark = Number(seenRead[g]) || 0;
      if (!(mark > 0)) continue;
      const n = firstUnreadNodeOf(g, mark);
      if (n) out.set(g, n);
    }
    return out;
  }
  // 每个群的边界消息前放一个 .seen-gap：组首 → 放整组（.msg-run）前面；续条 → 放消息自己前面。
  // 返回本轮的增/删/移动次数；>0 时调用方要整表重定位（空隙参与拉链位置）。
  function mgSyncSeenGaps() {
    if (!S.merge || !listEl || !listEl.classList.contains("merged-cols")) {
      mgClearSeenGaps();
      return 0;
    }
    const bounds = mgSeenBoundaryNodes();
    let changed = 0;
    listEl.querySelectorAll(".seen-gap").forEach((gap) => {
      const g = Number(gap.dataset.gid || 0);
      if (!bounds.has(g)) { gap.remove(); changed++; }
    });
    bounds.forEach((node, g) => {
      const run = node.closest(".msg-run");
      const firstMsg = run ? run.querySelector(".msg") : null;
      const atRunStart = !run || firstMsg === node;
      const anchor = atRunStart ? (run || node) : node;
      if (!anchor || !anchor.parentNode) return;
      let gap = listEl.querySelector('.seen-gap[data-gid="' + g + '"]');
      if (!gap) {
        gap = el("div", "seen-gap");
        gap.setAttribute("aria-hidden", "true");
        gap.dataset.gid = String(g);
        anchor.parentNode.insertBefore(gap, anchor);
        changed++;
      } else if (gap.nextElementSibling !== anchor) {
        anchor.parentNode.insertBefore(gap, anchor);
        changed++;
      }
    });
    return changed;
  }
  function mgClearSeenGaps() {
    if (!listEl) return;
    listEl.querySelectorAll(".seen-gap").forEach((n) => n.remove());
  }
  // 某个边界节点正上方的 .seen-gap（没有返回 null）
  function seenGapOf(node) {
    if (!S.merge || !node) return null;
    const run = node.closest(".msg-run");
    const firstMsg = run ? run.querySelector(".msg") : null;
    const atRunStart = !run || firstMsg === node;
    const anchor = atRunStart ? (run || node) : node;
    const prev = anchor && anchor.previousElementSibling;
    return prev && prev.classList && prev.classList.contains("seen-gap") ? prev : null;
  }
  function mgGapCenterTop(gap, lb) {
    const gr = gap.getBoundingClientRect();
    return Math.round(((gr.top + gr.height / 2) - lb.top) * 10) / 10;
  }
  // .seen-gap 进定位序列：绑定到紧随其后的那条消息（完整排序键），pre=-1 落在消息前面；
  // sord 取大值 → 和同一条消息的折叠汇总条同绑时排在汇总条之后（胶囊在上、空隙在下）。
  function mgSeenGapSeq() {
    const out = [];
    if (!S.merge || !listEl.classList.contains("merged-cols")) return out;
    let idx = 0;
    listEl.querySelectorAll(".seen-gap").forEach((n) => {
      if (!n.getClientRects().length) return;
      const nx = n.nextElementSibling;
      if (!nx || !nx.classList) return;
      const firstMsg = nx.classList.contains("msg-run") ? nx.querySelector(".msg")
        : ((nx.classList.contains("msg") || nx.classList.contains("msg-system")) ? nx : null);
      if (!firstMsg) return;
      const gid = Number(n.dataset.gid || 0) || Number(firstMsg.dataset.gid || 0);
      const ord = Math.max(0, (S.mergeGids || []).map(Number).indexOf(gid));
      const gm = msgOfNode(firstMsg);
      const ts = Number(firstMsg.dataset.ts) || 0;
      out.push({
        node: n, isSep: true, isGap: true, gid, ord, ts,
        before: { ts, gid, ord, id: gm ? Number(gm.id) || 0 : 0, mid: String(firstMsg.dataset.mid || "") },
        sord: 100000 + (idx++),
      });
    });
    return out;
  }
  function updateSeenMark() {
    seenMarkRaf = 0;
    const m = seenBoundaryMsg();
    if (!m) {
      if (seenMarkEl) { seenMarkEl.remove(); seenMarkEl = null; }
      mgClearSeenGaps();
      clearSeenExtras();
      if (seenMarkNode) seenMarkNode.classList.remove("seen-boundary", "seen-boundary-cont");
      if (seenMarkGroup) seenMarkGroup.classList.remove("seen-boundary", "seen-boundary-cont");
      seenMarkNode = null;
      seenMarkGroup = null;
      return;
    }
    // 边界消息可能被黑名单隐藏/折叠掉：向后找第一条真正渲染出来的消息
    let node = seenMarkNode;
    if (!node || !node.isConnected || node.dataset.mid !== String(m.mid)) {
      node = null;
      const i = S.items.indexOf(m);
      const v = currentWindow();
      const end = v && (i < v.start || i >= v.end) ? 0 : (v?.end ?? S.items.length);
      for (let k = Math.max(0, i); k < end; k++) {
        const n = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(S.items[k].mid))}"], .msg-system[data-mid="${CSS.escape(String(S.items[k].mid))}"]`);
        if (n && n.getClientRects().length) { node = n; break; }
      }
      if (seenMarkNode && seenMarkNode !== node) seenMarkNode.classList.remove("seen-boundary", "seen-boundary-cont");
      seenMarkNode = node || null;
    }
    if (!node) {
      if (seenMarkEl) { seenMarkEl.remove(); seenMarkEl = null; }
      mgClearSeenGaps();
      clearSeenExtras();
      if (seenMarkGroup) seenMarkGroup.classList.remove("seen-boundary", "seen-boundary-cont");
      seenMarkGroup = null;
      return;
    }
    // 边界节点：组首（含 sticky 头像的整组）或组内续条（头像在上一条上）。
    // class 只给样式/测试用；合并双栏的 34px 留白由 .seen-gap 真实占位负责。
    const run = node.closest(".msg-run");
    const firstMsg = run ? run.querySelector(".msg") : null;
    const atRunStart = !run || firstMsg === node;
    const group = atRunStart ? (run || node) : node;
    if (seenMarkGroup && seenMarkGroup !== group) {
      seenMarkGroup.classList.remove("seen-boundary", "seen-boundary-cont");
    }
    seenMarkGroup = group;
    group.classList.add(atRunStart ? "seen-boundary" : "seen-boundary-cont");
    const lb = listEl.getBoundingClientRect();
    const gap = seenGapOf(node);
    const top = gap ? mgGapCenterTop(gap, lb) : seenMarkTop(group, lb, group.getBoundingClientRect());
    if (!seenMarkEl || !seenMarkEl.isConnected) {
      seenMarkEl = el("div", "seen-mark");
      seenMarkEl.setAttribute("role", "separator");
      seenMarkEl.innerHTML = "<span>以下是新消息</span>";
      listEl.appendChild(seenMarkEl);
    }
    // 合并双栏：每条线只画在自己那一栏；单群保持整行。
    placeSeenMark(seenMarkEl, node, top);
    updateSeenExtras(Number(m.gid) || Number(S.current) || 0);
  }
  // 「上次看到这里」线的纵向位置（相对 #msg-list）。边界消息正好是「当天第一条」时，
  // -17px 会落进日期分隔条那条带子里（横穿"今天 · …"那行字）——日期条是这条线的天花板：
  // 把它挪到日期条底部，仍留在边界消息上方。
  function seenMarkTop(group, lb, gb) {
    let top = Math.max(0, Math.round((gb.top - lb.top - 17) * 10) / 10);
    const sep = prevDaySep(group);
    if (sep) {
      const sr = sep.getBoundingClientRect();
      const sepTop = sr.top - lb.top, sepBottom = sr.bottom - lb.top;
      if (top > sepTop - 26 && top < sepBottom + 2) {
        const cap = Math.max(sepBottom + 1, gb.top - lb.top - 6);
        top = Math.round(Math.max(sepBottom + 1, Math.min(sepBottom + 4, cap)) * 10) / 10;
      }
    }
    return top;
  }
  // 边界节点紧邻的日期分隔条（合并双栏是 .mg-dsep；中间可能夹着 seen-gap）
  function prevDaySep(node) {
    let n = node && node.previousElementSibling;
    for (let i = 0; n && i < 6; i++) {
      const cls = n.classList;
      if (!cls) return null;
      if (cls.contains("day-sep") || cls.contains("mg-dsep")) return n;
      if (cls.contains("seen-gap") || cls.contains("mg-row")) { n = n.previousElementSibling; continue; }
      return null;
    }
    return null;
  }
  // 图片/卡片陆续撑高会让边界节点下移：渲染后补几次定位，不重建元素。
  // 首次必须同步执行：和消息同一个任务、同一帧出现（否则会先画一帧再跳）。
  function scheduleSeenMark() {
    if (!seenRead) return;
    updateSeenMark();
    clearTimeout(seenMarkT);
    seenMarkN = 0;
    const step = () => {
      updateSeenMark();
      seenMarkN += 1;
      if (seenMarkN < 4) {
        const delay = [140, 420, 900][seenMarkN - 1] || 900;
        seenMarkT = setTimeout(step, delay);
      }
    };
    seenMarkT = setTimeout(step, 140);
  }

  // ── 把「上次看到这里」这条线垂直居中 ─────────────────
  // 线是视觉层，不能只靠一次 scrollTop：图片/卡片/双栏重排会继续把它推走。
  // 这里用一个短命的“线锚”反复校正；用户一滚动/触摸/按键就立刻交还控制权。
  let lineHold = 0;                  // 当前锁定线的 viewGen；0 = 没锁
  let lineGuard = false;             // 落点还没定（可能要回线）：先别自动标已读
  let lineHoldFix = null;
  let lineHoldRO = null;
  let lineHoldTimers = [];
  function releaseLineHold(markRead) {
    const had = !!lineHold;
    lineHold = 0;
    lineGuard = false;
    lineHoldFix = null;
    lineHoldTimers.forEach((t) => clearTimeout(t));
    lineHoldTimers = [];
    if (lineHoldRO) { try { lineHoldRO.disconnect(); } catch (e) {} lineHoldRO = null; }
    if (had && markRead && S.mode === "live") scheduleMarkRead();
  }
  function lineHoldInput() {
    if (lineHold) releaseLineHold(true);
  }
  function centerSeenLine() {
    mountMid(seenBoundaryMsg()?.mid);
    const gen = viewGen;
    releaseLineHold(false);
    lineHold = gen;
    lineGuard = true;
    S.userAwayBottom = true;
    S.restoring = false;
    restoreCancel();
    cancelScrollPin();               // 分割线居中接管滚动：作废在途的贴底链
    const fix = () => {
      if (lineHold !== gen || gen !== viewGen) return;
      updateSeenMark();
      if (!seenMarkEl || !seenMarkEl.isConnected) return;
      const top = parseFloat(seenMarkEl.style.top);
      if (!Number.isFinite(top)) return;
      const lr = listEl.getBoundingClientRect();
      const target = sc.getBoundingClientRect().top + sc.clientHeight / 2;
      const delta = (lr.top + top) - target;
      if (Math.abs(delta) <= 0.5) return;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      sc.scrollTop = Math.max(0, Math.min(max, sc.scrollTop + delta));
    };
    lineHoldFix = fix;
    requestAnimationFrame(() => { fix(); requestAnimationFrame(fix); });
    lineHoldTimers = [0, 60, 180, 400, 800, 1400, 2200].map((t) => setTimeout(fix, t));
    lineHoldTimers.push(setTimeout(() => {
      if (lineHold === gen && (!seenMarkEl || !seenMarkEl.isConnected)) releaseLineHold(false);
    }, 2600));
    try {
      lineHoldRO = new ResizeObserver(() => {
        if (lineHold === gen) requestAnimationFrame(fix);
      });
      lineHoldRO.observe(listEl);
    } catch (e) {}
    scheduleSeenMark();
  }

  // 模式 2「第一条未读」的落点：把那条未读消息的顶边对到视口垂直中央，
  // 「以下是新消息」线就贴在它上方（≈ 居中）。合并视图两栏各有一条线、高度不齐，
  // 按线居中会把另一栏的首条未读顶到屏幕外，所以统一按「首条未读消息」定位。
  function centerOnUnread(mid) {
    const gen = viewGen;
    const key = String(mid);
    releaseLineHold(false);
    lineHold = gen;
    lineGuard = true;
    S.userAwayBottom = true;
    S.restoring = false;
    restoreCancel();
    cancelScrollPin();               // 作废在途的贴底收敛链，落点由这里的锚定循环负责
    const fix = () => {
      if (lineHold !== gen || gen !== viewGen) return;
      const n = pillNode(key);
      if (!n || !n.isConnected) return;
      const target = sc.getBoundingClientRect().top + sc.clientHeight / 2;
      const delta = n.getBoundingClientRect().top - target;
      if (Math.abs(delta) <= 0.5) return;
      const max = Math.max(0, sc.scrollHeight - sc.clientHeight);
      sc.scrollTop = Math.max(0, Math.min(max, sc.scrollTop + delta));
    };
    lineHoldFix = fix;
    requestAnimationFrame(() => { fix(); requestAnimationFrame(fix); });
    lineHoldTimers = [0, 60, 180, 400, 800, 1400, 2200].map((t) => setTimeout(fix, t));
    try {
      lineHoldRO = new ResizeObserver(() => {
        if (lineHold === gen) requestAnimationFrame(fix);
      });
      lineHoldRO.observe(listEl);
    } catch (e) {}
    scheduleSeenMark();
  }

  // 当前视图里的未读快照：n=未读条数（取已读水位与侧栏角标的较大值），
  // items=窗口内的未读（升序，first 是最早一条）。角标可能含窗口外的更早未读。
  function unreadSnapshot(items, gids) {
    const read = S.read || {};
    const scope = (gids && gids.length) ? gids : [Number(S.current) || 0];
    const list = [];
    for (const m of items || []) {
      const g = Number(m.gid) || Number(S.current) || 0;
      if (!scope.includes(g)) continue;
      if (isOwnMsg(m) || m.history_only) continue;
      if (Number(m.ts) > (Number(read[g]) || 0)) list.push(m);
    }
    const badges = scope.reduce((s, gid) => s + (Number((groupById(gid) || {}).unread) || 0), 0);
    return { n: Math.max(list.length, badges), first: list[0] || null, items: list };
  }

  // 自己发出的消息（发送成功回显 / 多端同步）：永远不算「新消息」、不进未读胶囊/角标/分割线
  function isOwnMsg(m) {
    if (!m) return false;
    if (m.self === true || m.is_self === true || m.from_self === true) return true;
    const ownUid = Number((S.send || {}).own_uid || 0);
    return ownUid > 0 && Number(m.sender_id || 0) === ownUid;
  }

  // 一条消息「算不算未读」：只看它是否晚于该群的**本地已读水位**（和「上次看到这里」
  // 分割线同一口径）。补抓/重连补齐的历史消息时间早于水位 → 不算，否则胶囊会一路涨。
  function unreadSince(m, read, fallbackGid) {
    // 历史补录（history_only）：不算未读——角标 / 胶囊 / 分隔线 / 点击定位都不算它；
    // 普通翻页与搜索照常显示（后端只在未读资格查询里过滤）。
    if (!m || isOwnMsg(m) || m.history_only) return false;
    const gid = Number(m.gid) || Number(fallbackGid) || 0;
    const ts = Number(m.ts) || 0;
    return ts > (Number((read || {})[gid]) || 0);
  }
  function isUnreadMsg(m) {
    return unreadSince(m, S.read, Number(S.current) || 0);
  }

  // 切群后的落点：bottom=贴底最新 / unread=第一条未读 / restore=回上次位置
  // 纯函数，方便前端 vm 回归。
  function posLanding(mode, hasUnread, atBottom, hasPos) {
    if (mode === "latest") return "bottom";                          // 3：最新
    if (mode === "unread") return hasUnread ? "line" : "bottom";     // 2：线居中；没有未读 → 最新
    if (atBottom) return "bottom";                                   // 1：离开时在底部 → 最新
    return hasPos ? "restore" : "bottom";                            // 1：完全还原；没存档 → 最新
  }

  // 「回到上次离开的位置」的新语义：优先认「上次看到这里」这条线。
  //   history=true    → 切走前线已经在视口下方（用户在往上翻历史），恢复原视口
  //   （分割线不参与模式 1 的落点计算）
  //   有存档但不在底部 → 没有线时也要回到上次位置（历史优先）
  //   其余            → 最新
  // 模式 1「回到上次离开的位置」的落点：只认本机存档，不参考分割线。
  //   hasSaved=false   → bottom（没有本机存档 → 最新）
  //   anchorInWindow   → 存档锚点还在最新 80 条里：
  //                       离开时在底部 → bottom（照旧贴底，新消息直接可见）
  //                       不在底部     → saved（原地还原那条消息 + 同一屏幕偏移）
  //   !anchorInWindow  → around（锚点已经被大量新消息挤出首屏）：不管离开时在
  //                        不在底部，都先载入锚点附近、回到上次那个屏幕；新消息
  //                        挂在下方「N 条新消息」浮标里。旧的「在底部 → 最新」
  //                        在有几百上千条未读时会直接跨过全部未读，不能再这么判。
  function lastLanding(hasSaved, savedAtBottom, anchorInWindow) {
    if (!hasSaved) return "bottom";
    if (anchorInWindow) return savedAtBottom ? "bottom" : "saved";
    return "around";
  }
  function hasUnreadNow(gids) {
    return (gids || []).some((gid) => Number((groupById(gid) || {}).unread) > 0);
  }
  function hasWatermarkNow(gids) {
    return (gids || []).some((gid) => Number((S.read || {})[gid]) > 0);
  }
  // 「第一条未读」落点：返回线锚点（第一条未读的 mid）。线不在当前窗口里
  // （补抓进来的历史未读）先按 /api/around 载入它附近，载不到就返回 null。
  async function resolveLineAnchor(gids, snap) {
    const anchor = await currentFirstUnreadMid(gids, snap);
    if (!anchor) return null;
    if (S.items.some((m) => String(m.mid) === String(anchor))) return String(anchor);
    const hit = await loadContextWindow(anchor);
    return hit ? String(hit.mid) : null;
  }

  function savedHistoryFlag(p) {
    return !!(p && (p.historyAbove || p.histAbove));
  }
  // 当前视图真正的第一条未读：窗口内的快照只够用「未读数没有超出窗口」的时候；
  // 一下午攒几百条时 snap.first 只是首屏窗口的第一条，要用已读水位取真正起点。
  async function currentFirstUnreadMid(gids, snap) {
    if (snap && snap.first && !(snap.n > snap.items.length)) return String(snap.first.mid);
    return await firstUnreadMidOf(gids);
  }

  // 关窗/刷新前把当前位置记下来（落点偏好=上次位置时，下次启动能接着看）
  window.addEventListener("pagehide", () => {
    // 先把「已经滚过去的」那一批已读提交掉，再存位置：平时靠 scheduleMarkRead 的
    // 0.7s 防抖，如果滚完马上关窗口，定时器会被卸载清掉 → 水位停在进视图时那一格，
    // 下次打开就又回到同一条线，看起来像"位置没记住"。
    try { flushMarkRead(); } catch (e) {}
    try { flushViewState(true); } catch (e) {}
  });
  window.addEventListener("beforeunload", () => { try { flushViewState(true); } catch (e) {} });
  // 滚停后 350ms 自动记住位置：桌面版隐藏到托盘/直接退出时不会触发 pagehide，
  // 不靠退出钩子也能保住用户刚翻到的位置；用户主动滚动优先于 bootPhase。
  sc.addEventListener("scroll", () => {
    if (S.loading || S.restoring) return;
    if (bootPhase && !bootUserTouched) return;   // 首屏自动恢复/贴底的滚动不算用户位置
    scheduleSaveViewState(350);
  }, { passive: true });

  function restoreCancel() {
    S.restoreFix = null;
    if (S.restoreRO) { S.restoreRO.disconnect(); S.restoreRO = null; }
    clearTimeout(S._restoreT);
  }

  // 切回群时，用户一动滚轮/触摸/方向键，就把位置交还给用户；
  // 不能再按旧锚点反复纠偏（否则会和手势抢滚动条）。
  function restoreUserEnd() {
    if (!S.restoring) return;
    S.restoreMoved = true;
    S.restoring = false;
    restoreCancel();
  }

  function restoreScroll(cache) {
    mountMid(cache.anchorMid || cache.seenAboveMid || cache.seenMid);
    const gen = viewGen;
    cancelScrollPin();               // 恢复锚点接管滚动：别让贴底链把它拽走
    S.restoring = true;
    S.restoreMoved = false;
    clearTimeout(S._restoreT);
    S._restoreT = setTimeout(() => {
      S.restoring = false;
      restoreCancel();
      if (gen === viewGen) {
        try { saveViewState(); } catch (e) {}
        latestBtnSchedule(0);       // 恢复到历史位置后立即判断是否显示「回到最新」
      }
    }, 2600);
    const anchorTop = cache.anchorTop != null ? cache.anchorTop : (cache.anchorDelta || 0);
    // 「上次看到这里」优先：把分割线（边界消息）顶到吸顶区下面，而不是恢复更老的视口顶锚点
    const topInset = () => {
      if (!S.merge) return 12;
      const hh = listEl.querySelector(".mg-head");
      const dd = listEl.querySelector(".mg-dsep");
      const pad = parseFloat(getComputedStyle(sc).paddingTop) || 0;
      return pad + (hh ? hh.offsetHeight : 32) + (dd ? dd.offsetHeight : 26) + 8;
    };
    const resolveAnchor = () => {
      const tryMid = (mid, top) => {
        if (!mid) return null;
        const el = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(mid))}"], .msg-system[data-mid="${CSS.escape(String(mid))}"]`);
        return el ? { el, top } : null;
      };
      // 「回到上次离开的位置」= 同一条消息、同一个屏幕偏移，优先级必须是
      // 视口顶锚点本身。旧实现先拿「上次看到这里」分割线顶到 12px，
      // 结果实测 msg41 从 540px 被挪到 89px（和设置说明不符）。
      // 分割线定位只属于「第一条未读」模式（走 centerOnUnread，不经这里）。
      return tryMid(cache.anchorMid, anchorTop)
        || (cache.seenAboveMid && tryMid(cache.seenAboveMid, topInset()))
        || (cache.seenMid && tryMid(cache.seenMid, topInset()));
    };
    const applyFallback = () => {
      if (gen !== viewGen || S.restoreMoved) return;
      const target = Math.max(0, Math.min(cache.scrollTop, sc.scrollHeight - sc.clientHeight));
      if (Math.abs(sc.scrollTop - target) > 1) sc.scrollTop = target;
    };
    const fix = () => {
      if (gen !== viewGen || S.restoreMoved) return;   // 已经切走/用户接管，别再动
      const a = resolveAnchor();
      if (!a) { applyFallback(); return; }
      // 双栏的布局是异步落定的（mgSettle / 图片 / 引用作者行）：
      // 每次都用「锚点消息现在离视口顶部多远」重新算，差 0.5px 就补，
      // 不能只在大偏移时补一次——否则会停在“差一点”的位置。
      const dy = a.el.getBoundingClientRect().top - sc.getBoundingClientRect().top;
      const delta = dy - a.top;
      if (Math.abs(delta) > 0.5) sc.scrollTop += delta;
    };
    // 先按存档位置落一次；随后在布局稳定过程中反复按锚点校正。
    S.restoreFix = fix;
    // 引用返回时虚拟窗口的估算高度可能已改变，不能先写入旧滚动值再等下一帧。
    if (cache.quoteReturn) fix();
    else applyFallback();
    requestAnimationFrame(fix);
    // ResizeObserver 在布局完成、绘制之前回调：双栏/图片/引用作者行把高度改掉时，
    // 当帧就把 scrollTop 补回去，避免先画出一帧错位再拉回。
    try {
      if (S.restoreRO) S.restoreRO.disconnect();
      S.restoreRO = new ResizeObserver(() => {
        if (S.restoring && S.restoreFix) S.restoreFix();
      });
      S.restoreRO.observe(listEl);
    } catch (e) {}
    [0, 60, 180, 400, 800, 1400, 2200].forEach((t) => setTimeout(fix, t));
  }

  // 合并视图的「上次未读」起点：每个有未读的群各取自己水位后的第一条，
  // 再取时间最早的那条。不能拿全范围共用一个水位查 —— 别的群在那个时刻
  // 之后的消息可能早已读过（水位更晚），会被误当成“首条未读”。
  // 未读可能远在首屏 80 条之外（一下午攒几百条），只靠窗口内的快照会从
  // “最新 80 条的第一条”开始，跳过中间几百条 —— 这里用已读水位取真正的那条。
  async function firstUnreadMidOf(gids) {
    const read = S.read || {};
    const jobs = [];
    for (const gid of gids || []) {
      const g = groupById(gid);
      if (!g || !(Number(g.unread) > 0)) continue;
      const ts = Number(read[gid]) || 0;
      if (ts <= 0) continue;          // 没有已读水位：整群未读，不当作可定位的起点
      jobs.push((async () => {
        try {
          // skip_history=1：首条未读定位不算历史补录行（角标 / 胶囊 / 分隔线同一口径）
          const d = await api(`/api/newer?gid=${gid}&after_ts=${ts + 1}&limit=1&skip_history=1`);
          const m = (d.items || [])[0];
          return m ? { mid: String(m.mid), ts: Number(m.ts) || 0 } : null;
        } catch (e) { return null; }
      })());
    }
    if (!jobs.length) return null;
    const found = (await Promise.all(jobs)).filter(Boolean);
    if (!found.length) return null;
    found.sort((a, b) => a.ts - b.ts);
    return found[0].mid;
  }

  // 锚点在首屏窗口之外：载入锚点前后各 40 条，切到历史上下文窗口。
  // 返回锚点消息；窗口里找不到（被删/换库）返回 null，调用方退回其它落点。
  async function loadContextWindow(anchorMid) {
    const gen0 = viewGen;
    const scope = scopeQS();
    let a = null;
    try {
      a = await api(`/api/around?${scope}&mid=${encodeURIComponent(anchorMid)}&before=40&after=40`);
    } catch (e) { a = null; }
    if (gen0 !== viewGen) return null;                 // 期间切走了：整批丢弃
    const hit = a && (a.items || []).find((m) => String(m.mid) === String(anchorMid));
    if (!hit) return null;
    await preloadImageDims(a.items);
    if (gen0 !== viewGen) return null;
    S.items = a.items;
    S.mids = new Set(a.items.map((m) => String(m.mid)));
    S.hasMore = true;
    S.remoteAtEnd = false;      // 新窗口（日历/引用跳转）：重新允许向服务器上翻
    if (S.merge) mgUpReset(true);
    S.hasMoreDown = true;
    S.mode = "context";
    S.ctxRestore = true;
    renderAll(a.items);
    updateLoadTop();
    updateLoadBottom();
    startCtxCatchUp();   // 后台续载更晚的消息（只追加，不改变当前锚点）
    return hit;
  }

  // ── 合并时间线按群独立上翻 ────────────────────────────────────
  // S.mgMore[gid]：该群还有更早的消息可翻（false=已耗尽，跳过不再请求）；
  // S.mgEnd[gid]：服务器上也没有更早的了（本会话记住，成功请求确认后才置位）。
  // 以请求为单位跟踪，避免重叠请求、切群或虚拟列表重绘留下旧的加载提示。
  const mgRequests = new Set();
  let mgPendingSync = new Set();
  function mgPaintLoading() {
    if (!S.merge || !listEl) return;
    for (const count of listEl.querySelectorAll(".mg-head .cnt[data-g]")) {
      const gid = Number(count.dataset.g);
      const col = listEl.querySelector('.mg-col[data-gid="' + gid + '"]');
      if (!col) continue;
      const empty = col.querySelector(":scope > .mg-empty");
      const busy = (!!empty && mgPendingSync.has(gid)) || [...mgRequests].some(r =>
        r.visible && r.gen === viewGen && r.gids.has(gid) && (!r.emptyOnly || empty));
      const header = count.parentElement;
      header.classList.toggle("mg-wait", busy);
      if (busy) col.setAttribute("aria-busy", "true");
      else col.removeAttribute("aria-busy");
      if (empty) {
        const label = busy ? "正在加载消息…" : "这一段没有消息";
        if (empty.textContent !== label) empty.textContent = label;
      }
    }
  }
  function mgTrackLoading(gids, emptyOnly = false) {
    if (!S.merge) return () => {};
    const targets = gids instanceof Set ? gids : new Set(gids.map(Number));
    if (!targets.size) return () => {};
    const r = { gen: viewGen, gids: targets, emptyOnly, visible: false };
    mgRequests.add(r);
    const timer = setTimeout(() => {
      if (r.gen !== viewGen) return;
      r.visible = true;
      mgPaintLoading();
    }, 150);
    return () => {
      clearTimeout(timer);
      mgRequests.delete(r);
      if (r.visible) mgPaintLoading();
    };
  }
  function mgUpReset(hasMore) {
    const gids = (S.mergeGids || []).map(Number);
    S.mgMore = {}; S.mgEnd = {};
    gids.forEach((g) => { S.mgMore[g] = hasMore !== false; });
  }
  function mgAnyMore() {
    return (S.mergeGids || []).some((g) => S.mgMore && S.mgMore[Number(g)] !== false);
  }
  // 每群用自己的游标（本群当前最早一条）查本地，不足 60 条就向服务器按需取一页；各自记录
  // 「还有更早 / 已到头 / 请求失败」，取回后统一归并。不能拿「全局最早一条」当所有群的游标：
  // 活跃度悬殊时（B 只有 1 条很旧的，A 有 100 条较新），A 剩下的旧消息会被永远跳过。
  async function mgLoadOlder(scope0, gen0, pending) {
    const gids = (S.mergeGids || []).map(Number);
    if (!S.mgMore) mgUpReset(true);
    const got = [];
    let remoteFailed = false, errMsg = "";
    for (const g of gids) {
      if (S.mgMore[g] === false) continue;
      let cur = null;
      for (const m of S.items) {
        if (Number(m.gid) !== g) continue;
        if (!cur || Number(m.ts) < Number(cur.ts) || (Number(m.ts) === Number(cur.ts) && (Number(m.id) || 0) < (Number(cur.id) || 0))) cur = m;
      }
      if (!cur) cur = S.items[0];      // 该群窗口里还没有消息：从窗口最早一条之前找它
      let d;
      try {
        d = await api(`/api/messages?gid=${g}&before_ts=${cur.ts}&before_id=${cur.id}&limit=60`);
      } catch (e) {
        remoteFailed = true; if (!errMsg) errMsg = String((e && e.message) || "");
        if (scopeQS() !== scope0 || gen0 !== viewGen) return null;
        pending.delete(g);
        mgPaintLoading();
        S.mgMore[g] = true;            // 失败：保留可重试
        continue;
      }
      if (scopeQS() !== scope0 || gen0 !== viewGen) return null;
      let groupFailed = false;
      if (d.items.length < 60 && S.remotePage && !(S.mgEnd && S.mgEnd[g])) {
        try {
          const r = await api("/api/history/page", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gid: g }) });
          if (scopeQS() !== scope0 || gen0 !== viewGen) return null;
          const added = Number(r.added || 0);
          if (r.at_end || added === 0) { S.mgEnd = S.mgEnd || {}; S.mgEnd[g] = true; }
          if (added > 0) {
            d = await api(`/api/messages?gid=${g}&before_ts=${cur.ts}&before_id=${cur.id}&limit=60`);
            if (scopeQS() !== scope0 || gen0 !== viewGen) return null;
          }
        } catch (e) {
          groupFailed = true; remoteFailed = true;
          if (!errMsg) errMsg = String((e && e.message) || "");
        }
      }
      // 失败时保留「还有更早」让用户能重试；只有成功取到或确认服务器也没有了才置 false
      S.mgMore[g] = d.items.length >= 60 || groupFailed || (!!S.remotePage && !(S.mgEnd && S.mgEnd[g]));
      for (const m of d.items) if (!S.mids.has(String(m.mid))) got.push(m);
      // 两栏一起插入。空栏有内容待插入时保留提示，避免短暂显示「没有消息」。
      if (!d.items.length || !listEl.querySelector('.mg-col[data-gid="' + g + '"] > .mg-empty')) {
        pending.delete(g);
        mgPaintLoading();
      }
    }
    if (remoteFailed) toast("获取更早的消息失败" + (errMsg ? "：" + errMsg : "，请稍后重试"), 3600);
    S.hasMore = mgAnyMore();
    got.sort((a, b) => (Number(a.ts) - Number(b.ts)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
    return got;
  }

  async function loadOlder() {
    if (S.loading || !S.hasMore || !S.current || !S.items.length) return;
    const scope0 = scopeQS();          // 请求发起时的视图（单群 gid / 合并 gids）
    const gen0 = viewGen;              // 期间跳转/切群 → 这一页不再属于当前视图
    S.loading = true;
    $("btn-load-top").textContent = "加载中…";
    const mergeUp = !!(S.merge && (S.mergeGids || []).length > 1);
    const pending = new Set(mergeUp ? S.mergeGids.map(Number).filter(g => S.mgMore?.[g] !== false) : []);
    const endLoading = mgTrackLoading(pending);
    try {
      let raw = null;
      if (mergeUp) {
        raw = await mgLoadOlder(scope0, gen0, pending);
        if (raw === null) return;          // 视图已切换：整批丢弃
      } else {
        const first = S.items[0];
        let d = await api(`/api/messages?${scope0}&before_ts=${first.ts}&before_id=${first.id}&limit=60`);
        // 迟到的响应：期间切了群 / 进了上下文 / 进出合并视图 → 这一页不属于当前
        // 视图，整页丢弃（否则 A 群的「更早消息」会被追加到 B 群的列表里）。
        if (scopeQS() !== scope0 || gen0 !== viewGen) return;
        // 本地已经翻到底（这一页不足 60）：后端支持按需上翻时，向服务器再要一页，
        // 入库后重新查本地——「新开箱」默认只取最近 100 条。
        let remoteFailed = false;
        if (d.items.length < 60 && S.remotePage && !S.remoteAtEnd) {
          const gids = [Number(S.current)];
          let added = 0, atEndAll = true, failed = false, errMsg = "";
          for (const g of gids) {
            try {
              const r = await api("/api/history/page", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ gid: g }) });
              if (scopeQS() !== scope0 || gen0 !== viewGen) return;
              added += Number(r.added || 0);
              if (!r.at_end) atEndAll = false;
            } catch (e) { failed = true; if (!errMsg) errMsg = String((e && e.message) || ""); }
          }
          // 请求失败时绝不能把「服务器上也没有更早的了」记死（否则这一步之后永远不再取）：
          // 宁可保留 hasMore 让用户再点/再滚一次重试。
          if (!failed && atEndAll) S.remoteAtEnd = true;   // 服务器上也没有更早的了（本会话记住）
          if (failed && added === 0) remoteFailed = true;
          if (added > 0) {
            d = await api(`/api/messages?${scope0}&before_ts=${first.ts}&before_id=${first.id}&limit=60`);
            if (scopeQS() !== scope0 || gen0 !== viewGen) return;
          } else if (!failed && !atEndAll) {
            S.remoteAtEnd = true;               // 服务器给了页但没有新内容：不死循环
          }
          if (remoteFailed) toast("获取更早的消息失败" + (errMsg ? "：" + errMsg : "，请稍后重试"), 3600);
        }
        if (d.items.length < 60 && !remoteFailed && !(S.remotePage && !S.remoteAtEnd)) { S.hasMore = false; }
        raw = d.items;
      }
      const items = (raw || []).filter((m) => !S.mids.has(String(m.mid)));
      if (items.length) {
        await preloadImageDims(items);       // 预取宽高后再插入，避免插入后图片加载又撑一次
        const prevH = sc.scrollHeight, prevTop = sc.scrollTop;
        const oldFirstMsg = S.items[0];
        const oldFirstNode = listEl.querySelector(`.msg[data-mid="${CSS.escape(String(oldFirstMsg.mid))}"]`);
        items.forEach((m) => S.mids.add(String(m.mid)));
        const anchor = windowAnchor();
        S.items = items.concat(S.items);
        if (mergeUp) {
          // 合并视图上翻：各群游标不同，新取回的页可能是「中间段」——底层列表也按 (ts,id) 升序归并，
          // 保持与渲染排序一致（否则底层顺序错乱会影响锚点与虚拟窗口计算）。
          S.items.sort((a, b) => (Number(a.ts) - Number(b.ts)) || ((Number(a.id) || 0) - (Number(b.id) || 0)));
        }
        if (!SHARE.on && S.items.length > WINDOW_LIMIT) {
          const v = windowData(S.items);
          drawWindow(v,(anchor && v.index.get(anchor.mid)) ?? items.length,anchor);
        } else if (S.merge) {
          // 双栏：整栏重建后，用「重建前的顶部消息」为锚，在同一个任务里补 scrollTop
          // （同任务设置才会在绘制前生效；直接按 scrollHeight 差补在重建场景会偏）。
          const aSel = `.msg[data-mid="${CSS.escape(String(oldFirstMsg.mid))}"]`;
          const aNode = listEl.querySelector(aSel);
          const aTop = aNode ? aNode.getBoundingClientRect().top : null;
          renderMergeCols(S.items);          // 双栏：整栏重建（时间轴前移）
          const nNode = aTop !== null ? listEl.querySelector(aSel) : null;
          if (nNode) sc.scrollTop += nNode.getBoundingClientRect().top - aTop;
          else sc.scrollTop = sc.scrollHeight - prevH + prevTop;
        } else {
          // 单群：插入后在**同一个任务里**补 scrollTop。scrollTop 只有和 DOM 变更同任务设置
          // 才会在绘制前生效；放到 RO/rAF/setTimeout 里补会晚一帧（实测插入 60 条约 4400px 错位）。
          // （原来的 anchorRestore() 在 S.loading=true 期间直接 return，等于从来没补过。）
          prependItems(items, oldFirstMsg, oldFirstNode);
          sc.scrollTop = sc.scrollHeight - prevH + prevTop;
        }
      }
    } catch (e) { toast("加载失败：" + e.message); }
    finally {
      endLoading();
      S.loading = false;
      $("btn-load-top").textContent = "加载更早的消息";
      updateLoadTop();
    }
  }
  function updateLoadTop() {
    const box = $("load-top");
    $("btn-load-top").classList.toggle("hidden", !S.hasMore);
    $("load-top-done").classList.toggle("hidden", S.hasMore);
  }
  function updateLoadBottom() {
    const showLoading = S.loadingNewer;
    const err = !!S.newerFailStopped && S.mode === "context";
    const showDone = err || (S.mode === "context" && !S.hasMoreDown && !S.loadingNewer);
    $("load-bottom-loading").classList.toggle("hidden", !showLoading);
    $("load-bottom-done").textContent = err
      ? "加载失败 · 点这里重试" : "— 已是最新消息 · 点「回到最新」恢复实时 —";
    $("load-bottom-done").classList.toggle("hidden", err ? false : !showDone);
    $("load-bottom").classList.toggle("hidden", !(showLoading || showDone));
    $("load-bottom").classList.toggle("clickable", err);
  }
  $("load-bottom").addEventListener("click", () => {
    if (!S.newerFailStopped) return;
    S.newerFailStopped = false; S.newerFail = 0; S.newerRetryAt = 0;
    updateLoadBottom();
    if (S.ctxRestore) startCtxCatchUp(); else loadNewer();
  });
  // 「回到上次位置」载入的历史窗口：后台自动续载更晚的消息，直到真正的最新。
  // 不用等用户往下翻；途中载入的消息进浮标，数字持续上涨，到最新后稳定。
  let ctxCatchTimer = 0;
  let ctxCatchLoaded = 0;
  function stopCtxCatchUp() { clearTimeout(ctxCatchTimer); ctxCatchTimer = 0; }
  function startCtxCatchUp() {
    stopCtxCatchUp();
    ctxCatchLoaded = 0;
    const step = async () => {
      if (!S.ctxRestore || S.mode !== "context" || !S.hasMoreDown || !S.current) return;
      // 安全阀：位置可能是几个月前，别一次性把几万条都灌进 DOM
      if (ctxCatchLoaded >= 10000) {
        toast("位置太久远，已自动载入 1 万条；继续往下翻可加载更晚的消息", 4200);
        return;
      }
      if (S.loading || S.loadingNewer) { ctxCatchTimer = setTimeout(step, 250); return; }
      await loadNewer();
      if (S.ctxRestore && S.mode === "context" && S.hasMoreDown) {
        // 失败退避：指数增长、只保留一个计时器；连续失败到上限就停下来等用户点重试，
        // 不能 80ms 一轮地打接口（实测 935ms 内 64 次）。
        const wait = Math.max(80, (Number(S.newerRetryAt) || 0) - Date.now());
        ctxCatchTimer = setTimeout(step, wait);
      }
    };
    ctxCatchTimer = setTimeout(step, 350);
  }
  async function loadNewer() {
    // 上下文模式：触底自动续载更晚的消息（live 模式底部由 WS 实时推送负责，不走这里）
    if (S.loading || S.loadingNewer || S.mode !== "context" ||
        !S.hasMoreDown || !S.current || !S.items.length) return;
    if (Date.now() < (Number(S.newerRetryAt) || 0)) return;   // 退避期：不再发请求
    const scope0 = scopeQS();
    const gen0 = viewGen;              // 期间跳转/切群 → 这一页不能再往新窗口里塞
    S.loadingNewer = true;
    const endLoading = mgTrackLoading(S.mergeGids, S.ctxRestore);
    updateLoadBottom();
    const last = S.items[S.items.length - 1];
    try {
      // 游标带 id：同一毫秒有多条时只用 after_ts 会把同一批反复返回，页面停在原地
      const d = await api(`/api/newer?${scope0}&after_ts=${last.ts}&after_id=${last.id || 0}&limit=60`);
      // 迟到的响应：期间切了群 / 离开上下文视图 → 丢弃（不能追加到别的群）
      if (scopeQS() !== scope0 || gen0 !== viewGen || S.mode !== "context") return;
      const raw = d.items || [];
      if (raw.length < 60) S.hasMoreDown = false;   // 后端按 >= after_ts 取，含边界重复，仍可靠收敛
      const items = raw.filter((m) => !S.mids.has(String(m.mid)));
      if (!items.length) S.hasMoreDown = false;      // 返回的全是已见消息 → 没有后续了（防死循环）
      if (items.length) {
        S.newerFail = 0; S.newerRetryAt = 0; S.newerFailStopped = false;
        items.forEach((m) => S.mids.add(String(m.mid)));
        S.items.push(...items);
        appendItems(items);
        if (S.ctxRestore) {              // 回上次位置后自动续载：浮标数字随加载上涨
          ctxCatchLoaded += items.length;
          pillAdd(items);
        }
      }
    } catch (e) {
      S.newerFail = (Number(S.newerFail) || 0) + 1;
      if (S.newerFail === 1) toast("加载更晚的消息失败：" + e.message, 5200);
      if (S.newerFail >= 3) {
        S.newerFailStopped = true;       // 停下来，底部给「点这里重试」
        stopCtxCatchUp();
      } else {
        S.newerRetryAt = Date.now() + Math.min(30000, 1000 * Math.pow(2, S.newerFail - 1));
      }
    }
    finally {
      endLoading();
      S.loadingNewer = false;
      updateLoadBottom();
    }
    // 「回到上次位置」载入的历史窗口：翻到真正的最新后自动切回实时
    if (S.ctxRestore && !S.hasMoreDown) {
      stopCtxCatchUp();
      S.ctxRestore = false;
      S.mode = "live";
      S.userAwayBottom = !nearBottom();   // 停在历史里就继续停住；只有真的在底部才恢复跟读
      hideBanner();
      updateLoadBottom();
      scheduleMarkRead();
    } else if (S.mode === "context" && !S.hasMoreDown && nearBottom()) {
      // 最后一页可能为空，不会再触发 scroll。以请求结束时的位置为准。
      exitCtxToLive();
    }
    // append 后不会再触发滚动事件：仍贴在底部且还有后续时主动续拉（ctxRestore 由后台循环负责）
    if (!S.ctxRestore && S.mode === "context" && S.hasMoreDown && nearBottom()) setTimeout(loadNewer, 30);
  }
  sc.addEventListener("scroll", () => {
    const stNow = sc.scrollTop;
    const atHardBottom = sc.scrollHeight - stNow - sc.clientHeight < 2;
    if (stNow < lastScrollTop - 1 || nearBottom()) latestBtnMuteUntil = 0;   // 用户上滚 / 回到底部：解除「回到最新」按钮静默
    if (!bootPin && !S.restoring && !S.loading) {   // 加载/重排期间的滚动是程序行为，不能当成“用户上滚”
      if (stNow < lastScrollTop - 1) S.userAwayBottom = true;   // 任何方式向上滚（含拖滚动条）→ 脱离底部跟读
      if (nearBottom()) S.userAwayBottom = false;               // 回到底部附近：恢复跟读
      // 「一直在最新」的导航胶囊：只要离开进入时的底部位置（哪怕还在 140px 贴底区内），
      // 就开始随滚动逐条扣减；不能等滚出贴底区才动，否则前 100 多 px 数字是死的。
      if (pillHold && stNow < (Number(pillHold.startTop) || 0) - 1) {
        pillHold.moved = true;
        pillRefreshSoon();
      }
    }
    lastScrollTop = stNow;
    if (stNow < 80 && S.hasMore && !S.loading) loadOlder();
    if (nearBottom()) {
      // 回到最新：落点偏好=最新时，本次新消息的导航胶囊到此结束（用户已翻到最新）。
      // 仅在真正回到最底（或曾滚出贴底区后又滚回来）才结束；刚滚上去几十 px 时保留。
      if (pillHold && pillHold.moved && (pillHold.leftZone || atHardBottom)) pillClearHold(false);
      // 不再无脑清空：按“顶边是否已进入视口”逐条判定（关掉跟读时，末尾几条可能还没真正翻到）
      pillRefreshSoon();
      if (S.mode === "live") scheduleMarkRead();
      else if (S.mode === "context") {
        // 已经到最底、又没有更晚的消息：直接回到实时（并提交已读）。
        // 否则 markRead 被 "mode !== live" 永久挡住 —— 用户滑到底也一直显示有未读。
        if (!exitCtxToLive()) loadNewer();           // 还有更晚的消息：继续续载
      }
    } else {
      if (pillHold && !S.loading && !S.restoring) {
        pillHold.moved = true;
        pillHold.leftZone = true;
        pillRefreshSoon();
      }
      if (pillPending.size) {
        pillRefreshSoon();   // 向下翻动：按阅读进度逐步减少“新消息”计数
      }
      // 停在历史里也要提交已读：以前只有「滚到底」才 scheduleMarkRead，结果在中间往下翻
      // 看了一大段，水位一点不动 ——「以下是新消息」的线不会跟着走，关掉重开又回到原处。
      // readPositionsByGid 只认「真的滚过去、完整进过视口」的消息，往上翻看旧消息不会误推进。
      if (S.mode === "live") scheduleMarkRead();
    }
    pillSegmentsSoon();      // ↓ 段随“是否在底部”显隐（落点偏好=最新时尤其需要）
    latestBtnSchedule(140);  // 没有未读且离最新 >100 条时的「回到最新」小按钮
    scheduleDateFloat();     // 顶部日期浮条跟随视口
  });
  // 底部吸附：用户主动上滚/按键才脱离（内容变高不误判）
  sc.addEventListener("wheel", (e) => {
    lineHoldInput();
    if (e.deltaY < 0) S.userAwayBottom = true;
    S.restoring = false; mgLastUserInput = performance.now();
  }, { passive: true });
  sc.addEventListener("touchmove", () => { lineHoldInput(); S.userAwayBottom = true; mgLastUserInput = performance.now(); }, { passive: true });
  sc.addEventListener("keydown", (e) => {
    lineHoldInput();
    if (["ArrowUp", "PageUp", "Home"].includes(e.key)) S.userAwayBottom = true;
    mgLastUserInput = performance.now();
  });
  // 滚动条拖拽/点击也属于用户接管：不能让线锚继续和手势抢
  sc.addEventListener("pointerdown", () => { bootUserTouched = true; lineHoldInput(); }, { passive: true });

  // 新消息浮标（计数 = 仍在视口下方、还没翻到的“新消息”条数；
  // 向下翻动时随阅读进度逐条递减，全部翻到即自动消失）
  let pillCount = 0;
  // 落点偏好 = 最新消息时，切进群先给一枚固定的「本次 N 条新消息 ↑」导航胶囊：
  // 数字不随视口可见性自动扣减，直到点它/滑回底部/切走（见 armPillHold）。
  let pillHold = null;                // {n, mid, moved}
  const pillPending = new Set();      // 待读新消息的 mid 集合
  const pillMeta = new Map();         // mid → { ts, gid }：重算时按「当前」水位再判一次
  // 只保留仍在等待的节点。布局索引只存 mid 和坐标，不持有旧页面节点。
  const pillNodes = new Map();
  let pillPassN = 0;                  // DEBUG：全表补齐次数（正常应≈未读批次，不应随滚动增长）
  // 没有未读时：当前位置距离最新消息 >100 条 → 右下角显示「回到最新」
  let latestBtnTimer = 0;
  let latestBtnMuteUntil = 0;
  function latestBtnMute(ms) { latestBtnMuteUntil = performance.now() + (ms == null ? 2500 : ms); }
  function latestTopVisibleIndex() {
    if (!S.items.length) return -1;
    const sr = sc.getBoundingClientRect();
    const visible = new Set();
    for (const nodes of scrollNodeColumns()) {
      const first = firstMessageBetween(nodes, sr.top + 1, sr.bottom - 1);
      if (first) visible.add(first.dataset.mid);
    }
    if (!visible.size) return -1;
    const v = currentWindow();
    if (v) return Math.min(...Array.from(visible,mid => v.index.get(mid) ?? Infinity));
    return S.items.findIndex(m => m && visible.has(String(m.mid)));
  }
  function latestBtnUpdate() {
    const btn = $("latest-btn");
    if (!btn) return;
    if (performance.now() < latestBtnMuteUntil) { btn.classList.add("hidden"); return; }
    const noUnread = pillCount <= 0 && pillUnreadTotal() <= 0 && pillPending.size === 0;
    if (!noUnread || !S.current || S.items.length <= 101 || nearBottom() || bootPin || S.restoring) {
      btn.classList.add("hidden");
      return;
    }
    const topIdx = latestTopVisibleIndex();
    btn.classList.toggle("hidden", !(topIdx >= 0 && (S.items.length - 1 - topIdx) > 100));
  }
  function latestBtnSchedule(ms) {
    if (latestBtnTimer) return;
    latestBtnTimer = setTimeout(() => {
      latestBtnTimer = 0;
      try { latestBtnUpdate(); } catch (e) {}
    }, ms == null ? 140 : ms);
  }
  // 胶囊显隐：「N 条新消息 ↑」= 有计数；「↓ 回到底部」= 落点偏好为最新时，
  // 只要视图被向上滚动（手动或点 ↑ 跳转）就出现——用户明确要求落底时不需要它。
  function updatePillSegments() {
    const box = $("new-pill"), up = $("new-pill-first"), down = $("new-pill-latest");
    if (!box) return;
    const needDown = S.posMode === "latest" ? !nearBottom() : pillCount > 0;
    if (up) up.classList.toggle("hidden", pillCount <= 0);
    if (down) down.classList.toggle("hidden", !needDown);
    box.classList.toggle("hidden", pillCount <= 0 && !needDown);
    latestBtnSchedule(140);
  }
  let pillSegRaf = 0;
  function pillSegmentsSoon() {
    if (pillSegRaf) return;
    pillSegRaf = requestAnimationFrame(() => { pillSegRaf = 0; updatePillSegments(); });
  }
  function setPill(n) {
    pillCount = Math.max(0, n);
    const num = $("new-pill-n");
    if (num && num.textContent !== String(pillCount)) num.textContent = String(pillCount);
    updatePillSegments();
  }
  // 胶囊上的数字 = 本视图的「本地未读总数」，和侧栏群角标同一个来源（后端
  // `COUNT(*) WHERE created_at > 本地已读水位`）。旧实现数的是「已加载窗口里、
  // 还在视口下方的条数」——窗口外的未读永远数不到，于是角标 65、胶囊 40 两套数。
  function pillUnreadTotal() {
    const gids = S.merge ? (S.mergeGids || []) : [Number(S.current) || 0];
    let n = 0;
    for (const gid of gids) n += Number((groupById(gid) || {}).unread) || 0;
    return n;
  }
  function syncPill() {
    if (pillHold) { setPill(Math.max(0, Math.round(pillHold.remaining))); return; }
    const total = pillUnreadTotal();
    setPill(total);
  }
  // 未读校准：角标只在 bootstrap 取一次 COUNT，之后全靠本地增量；补抓补洞、别的标签页
  // 读过、推送丢帧都会让增量偏掉（数字偏小，直到刷新）。这里按需向服务端重新 COUNT
  // 一次（只回数字），顺便把其它标签页推进过的水位同步过来。
  let unreadSyncTimer = 0;
  // 每个群一个「本地变更版本」：实时消息 +n、标已读清零、读接口回写都会 +1。
  // 校准请求发出时记下版本；响应回来时版本变了，说明这条结果已被本地事件推翻
  //（典型时序：未读 2 → 发起校准 → 实时消息变成 3 → 旧响应把角标改回 2）。
  // 只对「期间没动过」的群采用服务端数字；动过的群等下一次校准。
  const unreadRev = new Map();
  function unreadBump(gid) {
    const g = Number(gid) || 0;
    if (!g) return;
    unreadRev.set(g, (unreadRev.get(g) || 0) + 1);
  }
  function unreadRevOf(gid) {
    return unreadRev.get(Number(gid) || 0) || 0;
  }
  async function syncUnread() {
    if (S.mode !== "live" || !S.current) return;
    const scope = S.merge ? (S.mergeGids || []).map(Number) : [Number(S.current) || 0];
    if (!scope.length) return;
    // 序号挂在函数自己身上：只靠函数体就能判「这次响应是不是最新的」，便于单测抽取
    const seq = (syncUnread.seq = (syncUnread.seq || 0) + 1);
    const revs = new Map(scope.map((gid) => [gid, unreadRevOf(gid)]));
    let d = null;
    try { d = await api(`/api/unread?gids=${scope.join(",")}`); } catch (e) { return; }
    if (!d || seq !== syncUnread.seq) return;       // 期间又发过一次：只认最后一次
    let changed = false, stale = false;
    const counts = d.counts || {};
    scope.forEach((gid) => {
      // 请求期间这个群的未读被本地事件改过（新消息 / 已读 / 其它窗口的 read 推送）：
      // 服务端这一份是旧快照，丢弃，不能覆盖本地较新的数字。
      if (unreadRevOf(gid) !== revs.get(gid)) { stale = true; return; }
      const g = groupById(gid);
      if (!g) return;
      const n = Number(counts[String(gid)]);
      if (Number.isFinite(n) && n !== (Number(g.unread) || 0)) { g.unread = n; changed = true; }
    });
    if (d.read) {
      Object.keys(d.read).forEach((k) => {
        const gid = Number(k), ts = Number(d.read[k]) || 0;
        if (gid && ts > (Number(S.read[gid]) || 0)) S.read[gid] = ts;   // 别的窗口读过的水位
      });
    }
    if (changed) { renderGroups(); syncPill(); }
    // 有群被本地事件抢跑：稍后再校准一次，让数字最终收敛（而不是停在旧值）
    if (stale) scheduleUnreadSync(1500);
  }
  function scheduleUnreadSync(delay) {
    clearTimeout(unreadSyncTimer);
    unreadSyncTimer = setTimeout(() => { unreadSyncTimer = 0; syncUnread(); }, delay == null ? 900 : delay);
  }
  function armPillHold(n, mid) {
    const gids = S.merge ? (S.mergeGids || []).map(Number) : [Number(S.current) || 0];
    const wmarks = {};
    gids.forEach((g) => { wmarks[g] = Number((S.read || {})[g]) || 0; });
    const initial = Math.max(1, Number(n) || 0, pillUnreadTotal());
    pillHold = {
      n: initial,
      remaining: initial,          // 向上翻动时逐条递减；停在底部/未动时固定不动
      mid: String(mid || ""),
      moved: false,
      leftZone: false,             // 是否已经向上滚出「贴底区」（>140px）
      startTop: sc.scrollTop,      // 进入时的滚动位置：任何向上滚动都能识别
      passed: new Set(),           // 已经在向上翻动中滑到视口底边以下的消息（只减不增）
      added: new Set(),            // 进入导航期间新到的消息（避免重复累加）
      gids,
      wmarks,
    };
    pillClearPending();
    try { lastScrollTop = sc.scrollTop; } catch (e) {}   // 首屏贴底后的基线：第一次向上滚也能识别
    // 未读总数超过首屏窗口时，窗口里的第一条并不是真正的第一条未读；趁自动标已读
    // 还没推进水位，先向服务端确认真正的第一条未读，后面点击胶囊才会跳对位置。
    try {
      const snap = unreadSnapshot(S.items, gids);
      if (snap.first && snap.n > snap.items.length) {
        const ref = pillHold;
        firstUnreadMidOf(gids).then((m) => {
          if (pillHold === ref && m) ref.mid = String(m);
        }).catch(() => {});
      }
    } catch (e) {}
    pillRefresh();
  }
  // 「一直在最新」模式的导航胶囊：用户往上滚时，原本固定住的数字要跟着阅读进度
  // 一点一点减小。口径：原来算未读的那些消息，一条条滑到视口底边以下（向上翻过
  // 去了）就从数字里扣掉；减过的消息不会因为再往下滚又加回来。
  // 消息在双栏、补抓、折叠后不一定按屏幕位置排序。用列表内的真实下边界
  // 建索引，滚动只消费跨过视口底边的记录，往返滚动不会重复扣减。
  let pillIndex = null;
  function invalidatePillIndex() { pillIndex = null; }
  const pillChanges = new MutationObserver(invalidatePillIndex);
  pillChanges.observe(listEl, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["class", "style", "hidden", "open", "data-mid", "data-gid", "data-ts"],
  });
  // 图片解码、字体和窗口变化不一定产生 DOM 修改。
  if (typeof ResizeObserver !== "undefined") {
    const resize = new ResizeObserver(entries => {
      if (!pillIndex) return;
      const box = listEl.getBoundingClientRect();
      if (entries.some(e => e.target === sc) || !pillIndexValid(box)) invalidatePillIndex();
    });
    resize.observe(listEl);
    resize.observe(sc);
  }
  listEl.addEventListener("load", invalidatePillIndex, true);
  listEl.addEventListener("transitionend", invalidatePillIndex, true);
  function pillForget(mid) {
    pillPending.delete(mid);
    pillNodes.delete(mid);
    pillMeta.delete(mid);
  }
  function pillBuildIndex(box) {
    const hold = pillHold;
    const v = currentWindow();
    const gids = new Set(hold ? hold.gids : []);
    const rows = [];
    pillNodes.clear();
    if (!hold) {
      for (const mid of pillPending) {
        const meta = pillMeta.get(mid);
        if (!unreadSince(meta, S.read)) pillForget(mid);
        else gids.add(meta.gid);
      }
    }
    if (v && !S.restoring && !bootPin) {
      if (hold) {
        for (let i=v.end; i<v.items.length; i++) {
          const m=v.items[i], mid=String(m.mid), gid=Number(m.gid);
          if (hold.passed.has(mid) || !gids.has(gid) || m.history_only || !(Number(m.ts) > (Number(hold.wmarks[gid])||0)) || blkDropped(m)) continue;
          hold.passed.add(mid);
          if (hold.remaining>0) hold.remaining--;
        }
      } else {
        for (const mid of pillPending) {
          if (v.index.get(mid) < v.start) pillForget(mid);
        }
      }
    }
    pillPassN++;
    for (const node of listEl.querySelectorAll(".msg[data-mid], .msg-system[data-mid]")) {
      const mid = node.dataset.mid;
      if (!mid) continue;
      if (hold) {
        if (hold.passed.has(mid)) continue;
        const gid = Number(node.dataset.gid || 0);
        if (gids.size && !gids.has(gid)) continue;
        if (node.dataset.hist === "1") continue;     // 历史补录节点不算未读胶囊 / 不参与定位
        if (!(Number(node.dataset.ts) > (Number(hold.wmarks[gid]) || 0))) continue;
      } else {
        if (!pillPending.has(mid) || pillNodes.has(mid)) continue;
        pillNodes.set(mid, node);
      }
      const rect = node.getClientRects()[0];
      if (rect) rows.push({ mid, bottom: rect.bottom - box.top });
    }
    rows.sort(hold ? (a,b) => a.bottom - b.bottom : (a,b) => b.bottom - a.bottom);
    const marks = new Map();
    if (!hold) for (const gid of gids) marks.set(gid, Number(S.read[gid]) || 0);
    return { hold, rows, marks, width: box.width, height: box.height };
  }
  function pillIndexValid(box) {
    if (!pillIndex || pillIndex.hold !== pillHold || pillIndex.width !== box.width ||
        pillIndex.height !== box.height) return false;
    for (const [gid, mark] of pillIndex.marks) {
      if ((Number(S.read[gid]) || 0) !== mark) return false;
    }
    return true;
  }
  function pillClearPending() {
    invalidatePillIndex();
    pillPending.clear();
    pillMeta.clear();
    pillNodes.clear();
  }
  function pillClearHold(repaint) {
    if (!pillHold) return;
    pillHold = null;
    invalidatePillIndex();
    if (repaint !== false) pillRefresh();
  }
  // 仅当本轮变更全部局限在新建的消息组内，原有位置索引才可复用。
  // 已有组被重新署名、分割线移动、旧图片变高等情况均回退完整测量。
  function extendPillIndex(nodes, unread) {
    if (!nodes || !pillIndex || pillHold || !nodes.length || nodes.length > 128) return false;
    const roots = new Set(nodes.map(n => n.parentElement));
    if ([...roots].some(run => !run || !run.classList.contains("msg-run") ||
        !nodes.includes(run.querySelector(".msg")))) return false;
    const inserted = new Set();
    for (const rec of pillChanges.takeRecords()) {
      if (roots.has(rec.target.closest?.(".msg-run"))) continue;
      if (rec.type !== "childList" || rec.removedNodes.length) return false;
      for (const n of rec.addedNodes) {
        if (!roots.has(n)) return false;
        inserted.add(n);
      }
    }
    if (inserted.size !== roots.size) return false;
    const box = listEl.getBoundingClientRect();
    if (box.width !== pillIndex.width || box.height < pillIndex.height) return false;
    const fresh = new Set(unread.map(m => String(m.mid)));
    const rows = [];
    for (const node of nodes) {
      const mid = node.dataset.mid;
      if (!fresh.delete(mid)) continue;
      if (pillNodes.has(mid)) return false;
      const r = node.getClientRects()[0];
      if (!r || r.bottom - box.top < (pillIndex.rows[0]?.bottom ?? 0)) return false;
      rows.push({mid, bottom:r.bottom - box.top});
    }
    if (fresh.size) return false;
    for (const node of nodes) {
      const mid = node.dataset.mid;
      if (pillPending.has(mid)) pillNodes.set(mid, node);
    }
    for (const m of unread) {
      const gid = Number(m.gid) || 0;
      if (!pillIndex.marks.has(gid)) pillIndex.marks.set(gid, Number(S.read[gid]) || 0);
    }
    rows.sort((a,b) => b.bottom - a.bottom);
    pillIndex.rows.unshift(...rows);
    pillIndex.height = box.height;
    return true;
  }
  function pillAdd(items, tailNodes) {
    // 只收「真正未读」：晚于该群本地已读水位的才算。重连补抓的历史消息虽然刚进列表，
    // 时间却早于水位 —— 计进去只会让胶囊越涨越大，和侧栏的未读彻底对不上。
    const unread = (items || []).filter((m) => m && m.mid != null && isUnreadMsg(m));
    if (pillHold) {
      invalidatePillIndex();
      // 「本次 N 条新消息」导航胶囊：新到的消息登记到待读集合/导航计数，
      // 后续向上翻时一起随阅读进度递减；点击仍跳到最早那条未读。
      let grew = false;
      unread.forEach((m) => {
        const k = String(m.mid);
        if (pillHold.added.has(k) || pillHold.passed.has(k)) return;
        pillHold.added.add(k);
        pillHold.remaining += 1;
        grew = true;
      });
      if (!grew) return;
      pillRefresh();
      return;
    }
    unread.forEach((m) => {
      const k = String(m.mid);
      pillPending.add(k);
      pillMeta.set(k, { ts: Number(m.ts) || 0, gid: Number(m.gid) || 0 });
    });
    const v = currentWindow();
    if (v && items?.length && items.every(m => v.index.get(String(m.mid)) >= v.end)) {
      syncPill();
      return;
    }
    if (!extendPillIndex(tailNodes, unread)) invalidatePillIndex();
    pillRefresh();
  }
  // 「回到上次位置」时：锚点下方（更新）的消息都算“还没翻到的新消息”，先计入浮标。
  function pillAddAfterAnchor(mid) {
    const k = String(mid || "");
    const i = k ? S.items.findIndex((m) => String(m.mid) === k) : -1;
    if (i >= 0 && i < S.items.length - 1) pillAdd(S.items.slice(i + 1));
  }
  function pillRefresh() {
    if (pillHold ? !pillHold.moved : !pillPending.size) {
      if (!pillHold) { pillNodes.clear(); invalidatePillIndex(); }
      syncPill();
      return;
    }
    // 同一任务内可能刚整体替换节点，不能等异步观察回调。
    if (pillChanges.takeRecords().length) invalidatePillIndex();
    const box = listEl.getBoundingClientRect();
    if (!pillIndexValid(box)) pillIndex = pillBuildIndex(box);
    // 首屏恢复途中只建立节点对应关系，不按临时坐标推进待读位置。
    if (!pillHold && (S.restoring || bootPin)) {
      if (currentWindow()) invalidatePillIndex();
      syncPill(); return;
    }
    const fold = sc.getBoundingClientRect().bottom + 1 - box.top;
    const rows = pillIndex.rows;
    while (rows.length) {
      const {mid, bottom} = rows[rows.length - 1];
      if (pillHold ? bottom <= fold : bottom > fold) break;
      rows.pop();
      if (!pillHold) pillForget(mid);
      else if (!pillHold.passed.has(mid)) {
        pillHold.passed.add(mid);
        if (pillHold.remaining > 0) pillHold.remaining--;
      }
    }
    syncPill();
  }
  // 滚动中每个 scroll 事件都同步重算没有意义：合并到下一帧只跑一次
  let pillRaf = 0;
  function pillRefreshSoon() {
    if (pillRaf) return;
    pillRaf = requestAnimationFrame(() => { pillRaf = 0; pillRefresh(); });
  }
  function hidePill() {
    pillClearPending();
    pillHold = null;
    setPill(0);
    const lb = $("latest-btn");
    if (lb) lb.classList.add("hidden");
  }
  // 最早的一条未读：按当前视图的时间序挑（同一秒内保持列表顺序），
  // 不用 Set 的插入顺序——双栏合并时两组消息是交错到达的。
  function pillOldest() {
    let best = null, bestTs = Infinity;
    for (const m of S.items) {
      if (!m || !pillPending.has(String(m.mid))) continue;
      const ts = Number(m.ts) || 0;
      if (ts < bestTs) { best = m; bestTs = ts; }
    }
    return best;
  }
  function pillNode(mid, snapshot) {
    const k = String(mid);
    if (snapshot) return snapshot.get(k) || null;
    mountMid(k);
    const cached = pillNodes.get(k);
    if (cached && cached.isConnected) return cached;
    return listEl.querySelector(
      `.msg[data-mid="${CSS.escape(k)}"], .msg-system[data-mid="${CSS.escape(k)}"]`);
  }
  // 目标被“低信息量精简 / 防诈提醒”折叠时没有可视盒：先就地展开（与 contextJump 同一套规则）
  function pillReveal(mid) {
    let node = pillNode(mid);
    if (!node || node.getClientRects().length) return node;
    if (node.classList.contains("compact-hidden")) {
      let probe = node;
      while (probe.previousElementSibling
             && probe.previousElementSibling.classList
             && probe.previousElementSibling.classList.contains("msg")
             && probe.previousElementSibling.dataset.compact === "greet") {
        probe = probe.previousElementSibling;
      }
      S.compactOpen.add(String(probe.dataset.mid));
    }
    if (node.classList.contains("notice-hidden")) S.noticeReveal.add(String(node.dataset.mid));
    if (node.classList.contains("prc-collapsed") && node.dataset.pfKey) S.presentOpen.add(String(node.dataset.pfKey));
    if (node.classList.contains("prc-compact")) S.presentOpen.add("pf:compact:" + String(node.dataset.mid));
    if (node.classList.contains("prc-capsule")) S.presentOpen.add("pf:cap:" + String(node.dataset.mid));
    applyCompaction();
    node = pillNode(mid);
    return node && node.getClientRects().length ? node : null;
  }
  // 未读不在已加载窗口里时：先按本地水位问服务端要第一条未读，加载到它再滚过去
  async function jumpToOldestUnreadFromServer(force) {
    const gids = S.merge ? S.mergeGids.slice() : [Number(S.current) || 0];
    let mid = "";
    try {
      // force：计数显示还有更多未读，但已加载窗口里找不到（第一条未读在窗口之前）。
      // 这时不能再拿窗口首条当起点，必须按本地水位向服务端要真正的那条。
      mid = String((force ? await firstUnreadMidOf(gids)
                          : await currentFirstUnreadMid(gids, unreadSnapshot(S.items, gids))) || "");
    } catch (e) { mid = ""; }
    if (!mid) { hidePill(); scrollToBottom(true, true); if (S.mode === "live") scheduleMarkRead(); return; }
    const hit = await loadContextWindow(mid);
    const node = pillNode(mid) || (hit ? pillNode(hit.mid) : null);
    if (!node) { hidePill(); scrollToBottom(true, true); return; }
    scrollToMsg(node, { top: true });
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1900);
    pillRefresh();
  }

  async function jumpToFirstUnread() {
    // 落点偏好=最新时切进来给的「本次 N 条新消息」导航胶囊：跳到它记下的第一条未读。
    // 跳完就撤掉计数（导航完成）；视图已在历史里，↓ 会自动出现（见 updatePillSegments）。
    releaseLineHold(false);   // 显式跳转优先：撤掉线居中锚
    restoreUserEnd();         // 正在恢复上次位置时：用户主动跳转优先，直接交还控制权
    if (pillHold) {
      const target = String(pillHold.mid || "");
      pillClearHold(false);
      let node = target ? pillReveal(target) : null;
      if (!node && target) {
        try {
          const hit = await loadContextWindow(target);
          node = hit ? pillReveal(hit.mid) : null;
        } catch (e) { node = null; }
      }
      if (node) {
        scrollToMsg(node, { top: true });
        node.classList.add("flash");
        setTimeout(() => node.classList.remove("flash"), 1900);
        setPill(0);
        return;
      }
      setPill(0);
      if (pillUnreadTotal() > 0) { void jumpToOldestUnreadFromServer(true); return; }
      scrollToBottom(true, true);
      if (S.mode === "live") scheduleMarkRead();
      return;
    }
    const m = pillOldest();
    const node = m ? pillReveal(m.mid) : null;
    if (!node) {
      // 未读可能整批落在已加载窗口之外（合并窗口一次只有 80 条）：按本地水位向服务端
      // 问「第一条未读」，加载到它再跳。直接跳底部会把这一批未读一次性读掉。
      if (pillUnreadTotal() > 0) { void jumpToOldestUnreadFromServer(); return; }
      hidePill();                                   // 没有未读了（切群 / 缓存边界）
      scrollToBottom(true, true);
      if (S.mode === "live") scheduleMarkRead();
      return;
    }
    scrollToMsg(node, { top: true });   // 顶部对齐：第一条未读贴在吸顶区下面，剩下的接着往下读
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1900);
    pillRefresh();                      // 跳到之后已进入视口的那几条立即从计数里扣掉
  }
  $("new-pill-first").addEventListener("click", jumpToFirstUnread);
  $("new-pill-latest").addEventListener("click", () => {
    restoreUserEnd();         // 主动回底部：别再被“恢复上次位置”的纠偏拉回去
    latestBtnMute(2800);
    hidePill();
    scrollToBottom(true, true);
    if (S.mode === "live") scheduleMarkRead();
  });
  function jumpToLatest() {
    const btn = $("latest-btn");
    if (btn) btn.classList.add("hidden");
    restoreUserEnd();
    latestBtnMute(4500);
    hidePill();
    if (S.mode === "context" || S.hasMoreDown) {
      // 上下文窗口可能还没载到最新一页：和顶部「回到最新」走同一套重新载入最新
      if (S.merge) selectMerge({ force: true, toLatest: true });
      else if (S.current) selectGroup(S.current, { force: true, toLatest: true });
      return;
    }
    scrollToBottom(true, true);
    if (S.mode === "live") scheduleMarkRead();
    latestBtnSchedule(200);
  }
  $("latest-btn").addEventListener("click", jumpToLatest);

  // ── 已读 ───────────────────────────────────────────────
  let readTimer = null;
  function scheduleMarkRead() {
    clearTimeout(readTimer);
    readTimer = setTimeout(doMarkRead, 700);
  }
  // 当前视图里「用户实际浏览到」的位置，按群分组：
  //   停在底部 → 各群列表末尾那条；停在历史里 → 视口内已看到的最大 ts。
  // 合并视图必须按群分别算：用列表末尾的 ts 会把两个群的未读一起清零
  // （用户停在上面 → 窗口重新获得焦点时尤其明显）。
  // 只在每栏顺序与消息数组一一对应时走二分。缺节点、乱序、未布局、
  // 折叠边界等复杂情况回到下方按消息逐条核对的实现。
  function orderedReadPositions(box, atBottom) {
    const cols = scrollNodeColumns();
    const items = currentWindow()?.rows || S.items;
    if (!readPlan || readPlan.cols !== cols || readPlan.items !== items || readPlan.size !== items.length) {
      const plan = { cols, items:items, size:items.length, groups:[], valid:false };
      readPlan = plan;
      if (cols.reduce((sum,c) => sum+c.length,0) !== items.length) return null;
      const groups = new Map();
      for (const col of cols) {
        if (!col.length) continue;
        const gid = Number(col[0].dataset.gid);
        if (!gid || groups.has(gid)) return null;
        groups.set(gid, { gid, col, count:0, ts:0 });
      }
      for (const m of items) {
        const g = groups.get(Number(m.gid));
        const node = g && g.col[g.count++];
        if (!node || !(Number(m.ts) >= g.ts)) return null;
        if (node.__msg !== m && (node.dataset.mid !== String(m.mid) ||
            Number(node.dataset.ts) !== Number(m.ts) || Number(node.dataset.gid) !== Number(m.gid))) return null;
        g.ts = Number(m.ts);
      }
      plan.groups = [...groups.values()];
      plan.valid = true;
    }
    if (!readPlan.valid) return null;
    const result = new Map();
    for (const {gid,col} of readPlan.groups) {
      let lo = 0, hi = col.length;
      while (lo < hi) {
        const i = (lo + hi) >>> 1;
        const node = col[i];
        const rect = node.getBoundingClientRect();
        if (!rect.height || !rect.width || node.matches(".compact-hidden,.notice-hidden,.blk-drop,.prc-collapsed,.prc-fold:not(.prc-open)")) return null;
        if (atBottom || rect.bottom <= box.bottom + 0.5) lo = i+1;
        else hi = i;
      }
      while (lo && col[lo-1].dataset.hist === "1") lo--;
      const ts = lo && Number(col[lo-1].dataset.ts);
      if (ts > 0) result.set(gid, ts);
    }
    return result;
  }
  function readPositionsByGid() {
    const v = typeof currentWindow === "function" ? currentWindow() : null;
    const items = v ? v.rows : S.items;
    const out = new Map(v ? v.before : []);
    if (!items.length) return out;
    const bump = (m) => {
      if (m.history_only) return;
      const g = Number(m.gid) || Number(S.current) || 0;
      if (!g) return;
      const ts = Number(m.ts) || 0;
      if (ts > (out.get(g) || 0)) out.set(g, ts);
    };
    // 一条消息算「看过了」= 它的**下边框完整进入过视口**（bottom ≤ 视口底边）。
    // 旧逻辑看的是顶边（top < 视口底 - 24）：消息刚在屏幕底部露出一点点就算已读，
    // 比一屏还高的长消息更是只看到第一行就被标成读过了。
    const box = sc.getBoundingClientRect();
    // 已经在底部（差 <140px）：这一屏就是"看完了"，不再逐条要求下边框完整露出。
    // 否则最后一条只要被输入框/底边切掉几像素就永远不算读，角标一直挂着 1。
    const atBottom = nearBottom();
    if ((v || items.length >= 256) && typeof orderedReadPositions === "function") {
      const positions = orderedReadPositions(box, atBottom);
      if (positions) {
        for (const [gid,ts] of positions) out.set(gid,Math.max(out.get(gid)||0,ts));
        return out;
      }
    }
    // 切回前台会重新计算已读。逐条 querySelector 会反复遍历整棵消息树。
    // 本轮一次性索引，保留首个匹配节点；不跨重排缓存，也不为缺失节点回扫。
    const nodes = new Map();
    for (const node of listEl.querySelectorAll(".msg[data-mid], .msg-system[data-mid]")) {
      const key = node.dataset.mid;
      if (!nodes.has(key)) nodes.set(key, node);
    }
    // 每条先分三档：seen=整条露出过视口 / hidden=界面上根本看不到 / wait=看得见但还没读到底。
    // 折叠（打招呼）与防诈提醒是 display:none，rect 全 0：既挤不进 seen 也不会被「切着」，
    // 旧写法直接 continue，于是它们永远停在未读里——群里最后几条恰好是招呼/反诈时，
    // 角标就永远挂着 1 消不掉。口径改为「**隐藏消息默认已读**」。
    const kind = [];
    for (const m of items) {
      const n = pillNode(m.mid, nodes);
      if (!n) {
        // 没有节点通常是黑名单 drop（渲染前就剔除）：同样不该把角标挂住；
        // 其余无节点的情况（没渲染过）保持老口径，不参与已读。
        kind.push(typeof blkDropped === "function" && blkDropped(m) ? "hidden" : "wait");
        continue;
      }
      const cl = n.classList;
      if (cl && (cl.contains("compact-hidden") || cl.contains("notice-hidden")
                 || cl.contains("blk-drop") || cl.contains("prc-collapsed")
                 || (cl.contains("prc-fold") && !cl.contains("prc-open")))) { kind.push("hidden"); continue; }
      // 未完成布局的普通节点也可能没有尺寸，只有明确的隐藏规则能代为推进已读。
      if (typeof n.getClientRects === "function" && !n.getClientRects().length) { kind.push("wait"); continue; }
      const r = n.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) { kind.push("wait"); continue; }
      kind.push(atBottom || r.bottom <= box.bottom + 0.5 ? "seen" : "wait");
    }
    // 水位是「最大值」，所以隐藏消息只能延长**已经读到的前缀**：它前面若还有看得见
    // 却没读到的消息，越过它就会把那批一起清掉。按群各自维护前缀（合并视图两栏
    // 节奏不同，同群子序列本身就是时间序）。
    const prefixOk = new Map();
    items.forEach((m, i) => {
      const g = Number(m.gid) || Number(S.current) || 0;
      const k = kind[i];
      if (k === "seen") { bump(m); prefixOk.set(g, true); return; }
      if (k === "hidden") {
        if (prefixOk.get(g) !== false) bump(m);
        return;
      }
      prefixOk.set(g, false);
    });
    return out;
  }
  async function doMarkRead() {
    if ((typeof lineHold !== "undefined" && lineHold)
        || (typeof lineGuard !== "undefined" && lineGuard)) return;   // 线居中/落点未定：别一进来就把「未读」读掉，否则下次线就消失了
    if (S.mode !== "live" || !S.current || S.sendingRead) return;
    const pos = readPositionsByGid();
    if (!pos.size) return;
    // 合并视图：两个群各自推进；单群：只提交自己
    const targets = S.merge ? Array.from(pos.entries())
                            : [[Number(S.current), pos.get(Number(S.current)) || 0]];
    const todo = targets.filter(([g, ts]) => g && ts > (S.read[g] || 0));
    if (!todo.length) return;
    S.sendingRead = true;
    try {
      for (const [g, ts] of todo) {
        const before = Number(S.read[g] || 0);
        const r = await api("/api/read", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ gid: g, ts: ts }),
        });
        // 按「发起请求时的群」写回结果：期间切群了也不能把 A 群的已读水位
        // 记到 B 群头上（旧代码用 S.current，迟到的响应会覆盖新群的页面状态）
        S.read[g] = r.ts;
        // 本次真正读过的条数 = 已加载列表里 ts 落在 (旧水位, 新水位] 的条数
        let readNow = 0;
        const upto = Number(r.ts || 0);
        for (const m of S.items) {
          const mg = Number(m.gid) || Number(S.current) || 0;
          const mt = Number(m.ts) || 0;
          if (mg === g && mt > before && mt <= upto) readNow += 1;
        }
        applyUnreadRead(g, readNow);
      }
      queueHistoryRelease(currentWindow());
      scheduleUnreadSync();      // 本地增量可能已经偏了：读完一批顺手向服务端校准一次
    } catch (e) { /* 忽略 */ }
    finally { S.sendingRead = false; }
  }
  // 卸载阶段把待提交的已读立刻送出去：sendBeacon 优先（浏览器保证发出去），
  // 退路是 keepalive fetch。水位只推进到「真正滚过去看过的」位置，口径和 doMarkRead 一致。
  function flushMarkRead() {
    if (S.mode !== "live" || !S.current) return;
    if ((typeof lineHold !== "undefined" && lineHold) || (typeof lineGuard !== "undefined" && lineGuard)) return;
    const pos = readPositionsByGid();
    if (!pos.size) return;
    const targets = S.merge ? Array.from(pos.entries())
                            : [[Number(S.current), pos.get(Number(S.current)) || 0]];
    for (const [gid, ts] of targets) {
      if (!gid || !(Number(ts) > (Number(S.read[gid]) || 0))) continue;
      sendReadBeacon(gid, ts);
      S.read[gid] = Number(ts);          // 本地先记上：同一次卸载里别重复发
    }
  }
  function sendReadBeacon(gid, ts) {
    const body = JSON.stringify({ gid: Number(gid), ts: Number(ts) });
    try {
      if (navigator.sendBeacon && navigator.sendBeacon("/api/read", new Blob([body], { type: "application/json" }))) return;
    } catch (e) { /* 落到 fetch */ }
    try {
      fetch("/api/read", { method: "POST", keepalive: true,
                          headers: { "Content-Type": "application/json" }, body });
    } catch (e) { /* 卸载阶段尽力而为 */ }
  }
  window.addEventListener("focus", () => { scheduleMarkRead(); scheduleUnreadSync(300); });
  document.addEventListener("visibilitychange", () => {
    // 桌面版隐藏到托盘/最小化时 Rust 会派发 visibilitychange（chat_init.js），
    // WebView 不一定会发 pagehide，先无条件把阅读位置落盘。
    try { flushViewState(true); } catch (e) {}
    if (!document.hidden) {
      scheduleMarkRead();
      scheduleUnreadSync(300);
      // 后台期间 ResizeObserver 不回调，引用作者/图片等晚增长没进双栏账本；
      // 回到前台先补一次重排（留 120ms 让浏览器完成一次布局/图片解码）。
      if (S.merge) scheduleMgSettle(120);
    }
  });

  // ── 群列表 ─────────────────────────────────────────────
  function groupById(gid) { return S.groups.find((g) => Number(g.gid) === Number(gid)); }

  // ── 监控群设置 ─────────────────────────────────────────
  // 保存只改 config.json；本进程的 CFG / 群列表 / Pipeline / 实时连接都保持
  // 原样，所以界面必须同时显示「当前生效」和「待重启生效」，绝不能把侧栏
  // 列表换成新选择来假装已经生效。
  const GS = {
    data: null,
    selection: [],
    joinedIds: new Set(),
    loading: false,
    saving: false,
    seq: 0,             // 每次打开/关闭/重新加载都自增：旧异步结果直接丢弃
    error: "",
    status: "",
    statusCls: "",
    trigger: null,
  };

  function gsGidOf(x) {
    if (x && typeof x === "object") x = x.gid;
    if (typeof x !== "number" || !isFinite(x) || Math.floor(x) !== x
        || x <= 0 || x > Number.MAX_SAFE_INTEGER) return 0;
    return x;
  }
  // 纯函数：Node 测试直接抽取这几段（不依赖 DOM / 网络）。
  function gsNormalizeGids(list) {
    const out = [];
    (Array.isArray(list) ? list : []).forEach((x) => {
      const g = gsGidOf(x);
      if (g && out.indexOf(g) < 0) out.push(g);
    });
    return out;
  }
  function gsSameGids(a, b) {
    const x = gsNormalizeGids(a), y = gsNormalizeGids(b);
    if (x.length !== y.length) return false;
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    return true;
  }
  function gsToggleGid(selected, gid, checked) {
    const g = gsGidOf(gid);
    let out = gsNormalizeGids(selected);
    if (!g) return out;
    if (checked) {
      if (out.indexOf(g) < 0) out.push(g);
    } else {
      out = out.filter((x) => x !== g);
    }
    return out;
  }
  function gsInitialSelection(pending, current, joined, pendingRestart) {
    const ids = new Set(gsNormalizeGids(joined));
    return gsNormalizeGids(pendingRestart ? pending : current).filter((g) => ids.has(g));
  }
  // 原配置里有、但这次「已加入的群」里没有的群：界面要明确提示，
  // 不能悄悄从选择里消失。
  function gsMissingConfigured(data) {
    if (!data) return [];
    const ids = new Set(gsNormalizeGids((data.joined || []).map((g) => g.gid)));
    const source = data.pending_restart ? data.pending : data.current;
    return gsNormalizeGids(source).filter((g) => !ids.has(g));
  }
  function gsSelectionError(selection, joined) {
    const sel = gsNormalizeGids(selection);
    if (!sel.length) return "至少选择一个要监控的群。";
    const ids = new Set(gsNormalizeGids(joined));
    const missing = sel.filter((g) => !ids.has(g));
    if (missing.length) {
      return "这些群已不在已加入列表里：" + missing.join("、") + "。请重新加载后再保存。";
    }
    return "";
  }
  window.__wcd = window.__wcd || {};
  window.__wcd.settings = {
    same: gsSameGids,
    normalize: gsNormalizeGids,
    toggle: gsToggleGid,
    initial: gsInitialSelection,
    missing: gsMissingConfigured,
    selectionError: gsSelectionError,
    state: () => GS,
  };

  function gsEntries(list) {
    return (Array.isArray(list) ? list : []).map((g) => ({
      gid: gsGidOf(g),
      name: (g && g.name) || ("群 " + gsGidOf(g)),
    })).filter((g) => g.gid);
  }
  function gsChipHtml(g, pending) {
    return `<span class="gs-chip${pending ? " pending" : ""}">`
      + `<b>${esc(g.name)}</b><span>${g.gid}</span></span>`;
  }
  function gsRenderChips(id, list, pending, emptyText) {
    const box = $(id);
    if (!box) return;
    const items = gsEntries(list);
    if (!items.length) {
      box.innerHTML = `<span class="gs-chip empty">${esc(emptyText)}</span>`;
      return;
    }
    box.innerHTML = items.map((g) => gsChipHtml(g, pending)).join("");
  }
  function gsSetStatus(text, cls) {
    GS.status = text || "";
    GS.statusCls = cls || "";
  }
  function gsSyncSelectionUI() {
    const save = $("gs-save");
    const sel = gsNormalizeGids(GS.selection);
    GS.selection = sel;
    const err = GS.data ? gsSelectionError(sel, (GS.data.joined || []).map((g) => g.gid)) : "";
    const count = $("gs-selection");
    if (count) {
      count.textContent = GS.data
        ? (sel.length ? `已选 ${sel.length} 个群` : "尚未选择群")
        : "";
    }
    if (save) {
      save.disabled = !(GS.data && GS.data.can_edit && !GS.loading && !GS.saving
                        && !err);
      save.textContent = GS.saving ? "保存中…" : "保存";
    }
    const cancel = $("gs-cancel"), close = $("gs-close");
    if (cancel) cancel.disabled = !!GS.saving;
    if (close) close.disabled = !!GS.saving;
    const retry = $("gs-retry");
    if (retry) retry.disabled = !!(GS.saving || GS.loading);
    const list = $("gs-list");
    if (list) {
      list.querySelectorAll(".gs-item").forEach((row) => {
        const gid = Number(row.dataset.gid || 0);
        const cb = row.querySelector("input[type=checkbox]");
        if (cb) {
          cb.checked = sel.indexOf(gid) >= 0;
          cb.disabled = !(GS.data && GS.data.can_edit) || !!GS.saving;
        }
        const ord = row.querySelector(".gs-order");
        if (ord) {
          const n = sel.indexOf(gid);
          ord.textContent = n >= 0 ? "#" + (n + 1) : "";
          ord.classList.toggle("on", n >= 0);
        }
      });
    }
  }
  function gsRenderList() {
    const list = $("gs-list");
    if (!list) return;
    list.innerHTML = "";
    if (!GS.data || GS.loading || !GS.data.joined || !GS.data.joined.length) return;
    GS.data.joined.forEach((g) => {
      const gid = gsGidOf(g);
      if (!gid) return;
      const row = document.createElement("label");
      row.className = "gs-item";
      row.dataset.gid = String(gid);
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.value = String(gid);
      cb.disabled = !GS.data.can_edit;
      cb.setAttribute("aria-label", `${g.name || ("群 " + gid)}（群号 ${gid}）`);
      cb.addEventListener("change", () => {
        GS.selection = gsToggleGid(GS.selection, gid, cb.checked);
        gsSetStatus("", "");
        gsSyncSelectionUI();
      });
      const main = document.createElement("span");
      main.className = "gs-item-main";
      const name = document.createElement("span");
      name.className = "gs-item-name";
      name.textContent = g.name || ("群 " + gid);
      const meta = document.createElement("span");
      meta.className = "gs-item-meta";
      meta.textContent = "群号 " + gid
        + (typeof g.member_count === "number" ? ` · ${g.member_count} 人` : "");
      main.appendChild(name);
      main.appendChild(meta);
      const ord = document.createElement("span");
      ord.className = "gs-order";
      row.appendChild(cb);
      row.appendChild(main);
      row.appendChild(ord);
      list.appendChild(row);
    });
    gsSyncSelectionUI();
  }
  function gsRender() {
    const data = GS.data;
    gsRenderChips("gs-current", data ? data.current : [], false,
                  data && !data.current.length ? "这台服务当前没有监控群"
                    : (GS.error ? "未读取到当前配置" : "读取中…"));
    const pendingWrap = $("gs-pending-wrap");
    if (pendingWrap) pendingWrap.classList.toggle("hidden", !(data && data.pending_restart));
    if (data && data.pending_restart) {
      gsRenderChips("gs-pending", data.pending, true, "");
    }
    const status = $("gs-status");
    if (status) {
      status.textContent = GS.status || "";
      status.className = "gs-status" + (GS.statusCls ? " " + GS.statusCls : "");
    }
    const loading = $("gs-loading");
    if (loading) loading.classList.toggle("hidden", !GS.loading);
    const errorBox = $("gs-error"), errorText = $("gs-error-text");
    if (errorBox) errorBox.classList.toggle("hidden", !GS.error);
    if (errorText) errorText.textContent = GS.error || "";
    const emptyBox = $("gs-empty");
    if (emptyBox) {
      emptyBox.classList.toggle("hidden",
        !(data && !GS.loading && !GS.error && !(data.joined || []).length));
    }
    const count = $("gs-count");
    if (count) {
      count.textContent = data && !GS.loading && (data.joined || []).length
        ? `共 ${data.joined.length} 个` : "";
    }
    gsRenderList();
    gsSyncSelectionUI();
  }

  async function gsLoad() {
    if (GS.loading || GS.saving) return;
    const seq = ++GS.seq;
    GS.loading = true;
    // 防旧数据：加载期间/失败后都不能沿用上一次的 can_edit / revision。
    GS.data = null;
    GS.selection = [];
    GS.joinedIds = new Set();
    GS.error = "";
    gsSetStatus("正在读取已加入的群…", "");
    gsRender();
    let data;
    try {
      data = await api("/api/groups/settings");
    } catch (e) {
      if (seq !== GS.seq) return;            // 已关闭/重开：丢弃过期结果
      GS.loading = false;
      GS.error = e.message || "读取失败，请稍后重试。";
      gsSetStatus("读取失败", "err");
      gsRender();
      return;
    }
    if (seq !== GS.seq) return;              // 关闭/重开使旧请求结果失效
    GS.loading = false;
    GS.data = data || {};
    const joined = GS.data.joined || [];
    GS.joinedIds = new Set(gsNormalizeGids(joined));
    GS.selection = gsInitialSelection(GS.data.pending, GS.data.current, joined,
                                      !!GS.data.pending_restart);
    const missing = gsMissingConfigured(GS.data);
    if (GS.data.error) {
      GS.error = GS.data.error;
      gsSetStatus("读取失败", "err");
    } else if (missing.length) {
      GS.error = "";
      gsSetStatus("原配置中的群 " + missing.join("、")
                  + " 已不在已加入列表里；保存时会从监控列表移除。", "warn");
    } else if (GS.data.message) {
      GS.error = "";
      gsSetStatus(GS.data.message, GS.data.demo ? "warn" : "");
    } else {
      GS.error = "";
      gsSetStatus("", "");
    }
    const side = $("btn-group-settings");
    if (side) side.classList.toggle("pending", !!GS.data.pending_restart);
    gsRender();
  }

  async function gsSave() {
    if (GS.saving || !GS.data) return;
    const err = gsSelectionError(GS.selection, (GS.data.joined || []).map((g) => g.gid));
    if (err) {
      GS.error = err;
      gsSetStatus("未保存", "err");
      gsRender();
      return;
    }
    const seq = GS.seq;
    GS.saving = true;
    GS.error = "";
    gsSetStatus("正在保存配置…", "");
    gsRender();                             // 复选框/保存/取消/关闭全部冻结
    let res;
    try {
      res = await api("/api/groups/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gids: GS.selection, base_revision: GS.data.revision || "" }),
      });
    } catch (e) {
      if (seq !== GS.seq) return;
      GS.saving = false;
      GS.error = e.message || "保存失败，请稍后重试。";
      gsSetStatus(e.code === "conflict" ? "配置已被修改，未保存" : "保存失败", "err");
      // 冲突/配置失效后，旧 revision 已经不可信：强制重新加载才能再保存。
      if (GS.data && ["conflict", "stale", "config_missing", "config_corrupt",
                      "config_invalid", "restart_required"].indexOf(e.code) >= 0) {
        GS.data.can_edit = false;
      }
      gsRender();
      return;
    }
    if (seq !== GS.seq) return;
    GS.saving = false;
    GS.data = res || {};
    const joined = GS.data.joined || [];
    GS.joinedIds = new Set(gsNormalizeGids(joined));
    GS.selection = gsInitialSelection(GS.data.pending, GS.data.current, joined,
                                      !!GS.data.pending_restart);
    GS.error = "";
    gsSetStatus(res && res.message ? res.message : "已保存。", res && res.pending_restart ? "warn" : "ok");
    const side = $("btn-group-settings");
    if (side) side.classList.toggle("pending", !!(res && res.pending_restart));
    gsRender();
  }

  function gsOpen() {
    const dlg = $("group-settings-dialog");
    if (!dlg || dlg.open) return;
    GS.seq++;                       // 作废上一次打开时还在路上的请求
    GS.trigger = document.activeElement;
    GS.data = null;
    GS.selection = [];
    GS.joinedIds = new Set();
    GS.error = "";
    GS.loading = false;
    GS.saving = false;
    gsSetStatus("", "");
    gsRender();
    try {
      if (typeof dlg.showModal === "function") dlg.showModal();
      else dlg.setAttribute("open", "");
    } catch (e) {
      dlg.setAttribute("open", "");
    }
    const close = $("gs-close");
    if (close) close.focus();
    gsLoad();
  }
  function gsClose() {
    const dlg = $("group-settings-dialog");
    if (!dlg || GS.saving) return;  // 保存中不允许关闭（按钮也禁用）
    GS.seq++;                       // 关闭后旧 GET/POST 结果一律失效
    GS.loading = false;
    try {
      if (typeof dlg.close === "function") dlg.close();
      else dlg.removeAttribute("open");
    } catch (e) {
      dlg.removeAttribute("open");
    }
    stSubDialogClosed(dlg);
    const trigger = GS.trigger;
    GS.trigger = null;
    if (trigger && typeof trigger.focus === "function") {
      setTimeout(() => { try { trigger.focus(); } catch (e) {} }, 0);
    }
  }
  function bindGroupSettings() {
    const openBtn = $("btn-group-settings");
    if (openBtn) openBtn.addEventListener("click", gsOpen);
    const dlg = $("group-settings-dialog");
    if (!dlg) return;
    const closeBtn = $("gs-close"), cancelBtn = $("gs-cancel");
    if (closeBtn) closeBtn.addEventListener("click", gsClose);
    if (cancelBtn) cancelBtn.addEventListener("click", gsClose);
    const saveBtn = $("gs-save");
    if (saveBtn) saveBtn.addEventListener("click", gsSave);
    const retryBtn = $("gs-retry");
    if (retryBtn) retryBtn.addEventListener("click", gsLoad);
    dlg.addEventListener("cancel", (e) => {
      e.preventDefault();
      gsClose();
    });
    dlg.addEventListener("click", (e) => {
      if (e.target === dlg) gsClose();
    });
    document.addEventListener("click", (e) => {
      if (e.target.closest && e.target.closest("[data-open-settings]")) {
        e.preventDefault();
        gsOpen();
      }
    });
  }

  // ── 关于与更新 ────────────────────────────────────────────
  // 版本号来自打包时写入的 version.json；检查更新只访问 GitHub 公开仓库。
  // 后端每 24 小时最多真正联网一次，前端只负责展示和手动触发。
  const UP = { checking: false, data: null, notesOpen: false };

  function upVersionText(info) {
    if (!info || !info.version) return "未知";
    return "v" + info.version;
  }
  function upSourceText(info) {
    if (!info) return "";
    if (info.source === "dev") return "源码 / 开发版（不参与升级比较）";
    return info.tag ? "正式包 · 发布标签 " + info.tag : "正式包";
  }
  // 兼容旧版桌面服务的字符串版本、顶层说明和毫秒时间。
  function updatePayload(data) {
    if (typeof data?.latest !== "string") return data;
    return { ...data, latest: { version: data.latest.replace(/^v/, ""),
      notes: data.note || "", page_url: data.release_url } };
  }
  function upTimestamp(ms) {
    if (!ms) return "";
    try {
      const stamp = Number(ms);
      const d = new Date(stamp < 1e12 ? stamp * 1000 : stamp);
      if (!Number.isFinite(d.getTime())) return "";
      return d.toLocaleString("zh-CN", { hour12: false });
    } catch (e) { return ""; }
  }
  function upUpdateAvailable() {
    return !!(UP.data && UP.data.ok && UP.data.update_available);
  }
  function upSetStatus(text, cls) {
    const el = $("about-status");
    if (!el) return;
    el.textContent = text || "";
    el.className = "gs-status" + (cls ? " " + cls : "");
  }
  function upRender() {
    const info = S.versionInfo || {};
    const cur = $("about-current");
    if (cur) cur.textContent = upVersionText(info);
    const commit = $("about-commit");
    if (commit) commit.textContent = info.commit ? "提交 " + String(info.commit).slice(0, 7) : "";
    const src = $("about-source");
    if (src) src.textContent = upSourceText(info);
    const btn = $("about-version");
    if (btn) btn.textContent = info.version ? "v" + info.version : "—";
    const sv = $("st-version");
    if (sv) sv.textContent = info.version ? "v" + info.version : "—";

    const d = UP.data;
    const checked = $("about-checked");
    if (checked) checked.textContent = d && d.checked_at ? "上次检查 " + upTimestamp(d.checked_at) : "";
    const latestBox = $("about-latest");
    if (latestBox) latestBox.classList.toggle("hidden", !upUpdateAvailable());
    if (upUpdateAvailable()) {
      const v = (d.latest && d.latest.version) || "";
      const lv = $("about-latest-version");
      if (lv) lv.textContent = "v" + v;
      const date = $("about-latest-date");
      if (date) date.textContent = d.latest && d.latest.published_at
        ? String(d.latest.published_at).slice(0, 10) : "";
      const dl = $("about-download");
      if (dl) {
        dl.href = (d.latest && (d.latest.download_url || d.latest.page_url)) || d.release_url || "#";
        dl.textContent = d.latest && d.latest.download_url ? "下载新版" : "打开发布页";
      }
      const notes = (d.latest && d.latest.notes) || "";
      const notesBtn = $("about-notes-btn");
      if (notesBtn) {
        notesBtn.classList.toggle("hidden", !notes);
        notesBtn.textContent = UP.notesOpen ? "收起更新说明" : "查看更新说明";
      }
      const pre = $("about-notes");
      if (pre) {
        pre.textContent = notes;
        pre.classList.toggle("hidden", !(UP.notesOpen && notes));
      }
    }
    const page = $("about-page");
    if (page) {
      page.href = (d && (d.release_url || (d.latest && d.latest.page_url)))
        || "https://github.com/jerrywang95/WeiboChatDesk/releases";
    }
    const dot = $("about-dot");
    if (dot) dot.classList.toggle("hidden", !upUpdateAvailable());
    const foot = $("about-foot");
    if (foot) foot.textContent = upUpdateAvailable() ? "有新版本可下载" : "";
  }
  function upApply(data) {
    if (!data || typeof data !== "object") return;
    UP.data = updatePayload(data);
    S.updateInfo = UP.data;
    upRender();
  }
  async function upCheck(force) {
    if (UP.checking) return;
    UP.checking = true;
    const btn = $("about-check");
    if (btn) { btn.disabled = true; btn.textContent = "正在检查…"; }
    upSetStatus("正在访问 GitHub Releases…", "");
    try {
      const res = updatePayload(await api("/api/update/check" + (force ? "?force=1" : "")));
      if (!res || res.ok === false) {
        upSetStatus((res && res.error) || "检查更新失败；本地功能不受影响。", "err");
        if (res) upApply(Object.assign({}, res, { update_available: false }));
        return;
      }
      upApply(res);
      if (res.demo) {
        upSetStatus(res.note || "演示模式：不联网检查更新，仅显示本机版本信息。", "");
      } else if (res.dev) {
        const lv = res.latest && res.latest.version ? "；最新发布版 v" + res.latest.version : "";
        upSetStatus("当前是源码 / 开发版，不参与版本比较" + lv + "。", "");
      } else if (res.update_available) {
        upSetStatus("发现新版本 " + (res.latest && res.latest.version
          ? "v" + res.latest.version : ""), "ok");
      } else {
        upSetStatus("已是最新版本。", "ok");
      }
    } catch (e) {
      upSetStatus("检查更新失败：" + (e && e.message ? e.message : e)
        + "；本地功能不受影响。", "err");
    } finally {
      UP.checking = false;
      if (btn) { btn.disabled = false; btn.textContent = "检查更新"; }
    }
  }
  function upOpen() {
    const dlg = $("about-dialog");
    if (!dlg || dlg.open) return;
    UP.notesOpen = false;
    try {
      if (typeof dlg.showModal === "function") dlg.showModal();
      else dlg.setAttribute("open", "");
    } catch (e) { dlg.setAttribute("open", ""); }
    upRender();
    const close = $("about-close");
    if (close) close.focus();
    // 打开时读一次（后端按 24 小时节流；没有缓存才会联网）
    upCheck(false);
  }
  function upClose() {
    const dlg = $("about-dialog");
    if (!dlg) return;
    try {
      if (typeof dlg.close === "function") dlg.close();
      else dlg.removeAttribute("open");
    } catch (e) { dlg.removeAttribute("open"); }
    stSubDialogClosed(dlg);
  }
  function bindAbout() {
    const openBtn = $("btn-about");
    if (openBtn) openBtn.addEventListener("click", upOpen);
    const dlg = $("about-dialog");
    if (!dlg) return;
    ["about-close", "about-ok"].forEach((id) => {
      const b = $(id);
      if (b) b.addEventListener("click", upClose);
    });
    const check = $("about-check");
    if (check) check.addEventListener("click", () => upCheck(true));
    const notesBtn = $("about-notes-btn");
    if (notesBtn) notesBtn.addEventListener("click", () => {
      UP.notesOpen = !UP.notesOpen;
      upRender();
    });
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); upClose(); });
    dlg.addEventListener("click", (e) => { if (e.target === dlg) upClose(); });
    upRender();
  }

  // ── 视图级设置：左侧显示哪些群 / 合并时间线选哪些群 ─────────────
  // 只影响本机显示（localStorage），不写 config.json：
  //   • 左侧筛选：隐藏的群仍照常接收实时消息、累计未读，只是不在列表占位；
  //   • 合并选择：勾选顺序就是左→右栏序，至少 2 个、最多 4 个（flex 等分栏）。
  const LG = { sel: new Set(), trigger: null };
  const MGS = { sel: [], trigger: null };

  function openViewDialog(dlg) {
    if (!dlg || dlg.open) return false;
    try {
      if (typeof dlg.showModal === "function") dlg.showModal();
      else dlg.setAttribute("open", "");
    } catch (e) { dlg.setAttribute("open", ""); }
    return true;
  }
  function closeViewDialog(dlg) {
    if (!dlg) return;
    try {
      if (typeof dlg.close === "function") dlg.close();
      else dlg.removeAttribute("open");
    } catch (e) { dlg.removeAttribute("open"); }
  }
  function restoreFocus(trigger) {
    if (trigger && typeof trigger.focus === "function") {
      setTimeout(() => { try { trigger.focus(); } catch (e) {} }, 0);
    }
  }

  // 左侧显示哪些群
  function lgRowEl(g) {
    const gid = Number(g.gid);
    const row = el("label", "vs-row");
    row.dataset.gid = String(gid);
    const unread = Number(g.unread) || 0;
    const meta = [
      g.member_count ? g.member_count + " 位成员" : "",
      "本地 " + Number(g.total || 0).toLocaleString() + " 条",
      unread ? unread + " 条未读" : "",
    ].filter(Boolean).join(" · ");
    row.innerHTML = `${g.avatar
        ? `<img class="vs-av" src="${esc(proxyPic(g.avatar))}" loading="lazy" alt="">`
        : `<div class="vs-av init" style="background:${colorFor(gid)}">${esc(initials(g.name))}</div>`}
      <span class="vs-main"><span class="vs-name">${esc(g.name)}</span>
      <span class="vs-meta">${esc(meta)}</span></span>`;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = LG.sel.has(gid);
    cb.setAttribute("aria-label", `左侧显示「${g.name}」`);
    row.insertBefore(cb, row.firstChild);
    return row;
  }
  function lgRender() {
    const list = $("lg-list");
    if (!list) return;
    list.innerHTML = "";
    S.groups.forEach((g) => list.appendChild(lgRowEl(g)));
    lgSyncUI();
  }
  function lgSyncUI() {
    const n = LG.sel.size;
    const sel = $("lg-selection");
    if (sel) sel.textContent = `已选 ${n} / ${S.groups.length} 个群`;
    const save = $("lg-save");
    if (save) save.disabled = n < 1;
    const hint = $("lg-hint");
    if (hint) hint.textContent = n < 1
      ? "至少要保留 1 个群。"
      : "未勾选的群仍会正常接收实时消息、累计未读，只是不在左侧列表显示。";
  }
  function lgOpen() {
    const dlg = $("list-groups-dialog");
    if (!dlg || dlg.open) return;
    LG.trigger = document.activeElement;
    LG.sel = new Set(visibleGroups().map((g) => Number(g.gid)));
    lgRender();
    if (!openViewDialog(dlg)) return;
    const btn = $("lg-close");
    if (btn) btn.focus();
  }
  function lgClose() {
    const dlg = $("list-groups-dialog");
    closeViewDialog(dlg);
    stSubDialogClosed(dlg);
    const t = LG.trigger; LG.trigger = null;
    restoreFocus(t);
  }
  function lgSave() {
    if (!LG.sel.size) return;
    const prev = S.current;
    const hidden = S.groups.filter((g) => !LG.sel.has(Number(g.gid))).map((g) => Number(g.gid));
    S.hiddenGids = new Set(hidden);
    writeGidArray("wcd.hidegids", hidden);
    lgClose();
    renderGroups();
    // 正在看的单群被隐藏：切到第一个仍显示的群，避免页面停在「列表里没有」的群上
    if (!S.merge && S.hiddenGids.has(Number(prev))) {
      const v = visibleGroups()[0];
      const old = groupById(prev);
      if (v) {
        toast(`已隐藏「${old ? old.name : prev}」，切换到「${v.name}」`);
        selectGroup(v.gid);
      }
    }
  }

  // 合并时间线显示哪些群（顺序=栏序）
  function mgsRowEl(g) {
    const gid = Number(g.gid);
    const idx = MGS.sel.indexOf(gid);
    const on = idx >= 0;
    const row = el("div", "vs-row");
    row.dataset.gid = String(gid);
    const meta = [
      g.member_count ? g.member_count + " 位成员" : "",
      "本地 " + Number(g.total || 0).toLocaleString() + " 条",
    ].filter(Boolean).join(" · ");
    const hiddenTag = S.hiddenGids.has(gid) ? '<span class="vs-tag">左侧已隐藏</span>' : "";
    row.innerHTML = `<label class="vs-check"><input type="checkbox" ${on ? "checked" : ""} aria-label="合并显示「${esc(g.name)}」"></label>
      ${g.avatar
        ? `<img class="vs-av" src="${esc(proxyPic(g.avatar))}" loading="lazy" alt="">`
        : `<div class="vs-av init" style="background:${colorFor(gid)}">${esc(initials(g.name))}</div>`}
      <span class="vs-main"><span class="vs-name">${esc(g.name)}${hiddenTag}</span>
      <span class="vs-meta">${esc(meta)}</span></span>
      ${on ? `<span class="vs-ord" title="第 ${idx + 1} 栏">${idx + 1}</span>` : ""}
      <span class="vs-move">
        <button type="button" class="vs-up" title="向左移一栏" aria-label="向左移一栏" ${idx <= 0 ? "disabled" : ""}>↑</button>
        <button type="button" class="vs-down" title="向右移一栏" aria-label="向右移一栏" ${idx < 0 || idx >= MGS.sel.length - 1 ? "disabled" : ""}>↓</button>
      </span>`;
    // 行空白处也能勾选（复选框 / 上下移按钮除外）
    row.addEventListener("click", (e) => {
      if (e.target.closest("button") || e.target.closest(".vs-check")) return;
      const cb = row.querySelector('input[type="checkbox"]');
      cb.checked = !cb.checked;
      cb.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return row;
  }
  function mgsRender() {
    const list = $("mgset-list");
    if (!list) return;
    list.innerHTML = "";
    S.groups.forEach((g) => list.appendChild(mgsRowEl(g)));
    mgsSyncUI();
  }
  function mgsSyncUI() {
    const n = MGS.sel.length;
    const names = MGS.sel.map((gid) => { const g = groupById(gid); return g ? g.name : String(gid); });
    const sel = $("mgset-selection");
    if (sel) {
      sel.textContent = n
        ? `已选 ${n} 个群` + (n >= 2 ? "：" + names.join(" → ") : "")
        : "尚未选择群";
    }
    const save = $("mgset-save");
    if (save) save.disabled = n < 2 || n > 4;
    const hint = $("mgset-hint");
    if (hint) hint.textContent = n < 2
      ? "至少选择 2 个群才能显示合并时间线。"
      : (n >= 4 ? "已选 4 个群（上限）。栏序：左 → 右。" : "勾选顺序就是左→右栏序，可用 ↑↓ 调整。");
  }
  function mgsToggle(gid, on) {
    const i = MGS.sel.indexOf(gid);
    if (on) {
      if (i >= 0) return true;
      if (MGS.sel.length >= 4) {
        toast("合并时间线最多选 4 个群");
        return false;
      }
      MGS.sel.push(gid);
    } else if (i >= 0) {
      MGS.sel.splice(i, 1);
    }
    return true;
  }
  function mgsOpen() {
    const dlg = $("merge-groups-dialog");
    if (!dlg || dlg.open) return;
    MGS.trigger = document.activeElement;
    MGS.sel = S.mergeGids.slice(0, 4);
    mgsRender();
    if (!openViewDialog(dlg)) return;
    const btn = $("mgset-close");
    if (btn) btn.focus();
  }
  function mgsClose() {
    const dlg = $("merge-groups-dialog");
    closeViewDialog(dlg);
    stSubDialogClosed(dlg);
    const t = MGS.trigger; MGS.trigger = null;
    restoreFocus(t);
  }
  function mgsSave() {
    if (MGS.sel.length < 2 || MGS.sel.length > 4) return;
    const next = MGS.sel.slice();
    const changed = next.length !== S.mergeGids.length
      || next.some((g, i) => Number(g) !== Number(S.mergeGids[i]));
    S.mergeGids = next;
    writeGidArray("wcd.mergegids", next);
    mgsClose();
    renderGroups();
    if (changed) {
      S.groupCache["merge"] = null;    // 旧合并缓存只属于旧的群集合
      if (S.merge) {
        selectMerge({ reason: "user", force: true });
        S.groupCache["merge"] = null;  // selectMerge 开头的 saveViewState 会写回旧集合，清掉
      }
    }
    toast(changed ? "合并时间线设置已更新" : "合并时间线设置未变化");
  }

  function bindViewSettings() {
    const lb = $("btn-list-filter");
    if (lb) lb.addEventListener("click", lgOpen);
    const ldlg = $("list-groups-dialog");
    if (ldlg) {
      const close = $("lg-close"), cancel = $("lg-cancel"), save = $("lg-save");
      if (close) close.addEventListener("click", lgClose);
      if (cancel) cancel.addEventListener("click", lgClose);
      if (save) save.addEventListener("click", lgSave);
      ldlg.addEventListener("cancel", (e) => { e.preventDefault(); lgClose(); });
      ldlg.addEventListener("click", (e) => { if (e.target === ldlg) lgClose(); });
      const list = $("lg-list");
      if (list) {
        list.addEventListener("change", (e) => {
          const row = e.target.closest(".vs-row");
          if (!row) return;
          const gid = Number(row.dataset.gid);
          if (e.target.checked) LG.sel.add(gid); else LG.sel.delete(gid);
          lgSyncUI();
        });
      }
    }
    const mdlg = $("merge-groups-dialog");
    if (mdlg) {
      const close = $("mgset-close"), cancel = $("mgset-cancel"), save = $("mgset-save");
      if (close) close.addEventListener("click", mgsClose);
      if (cancel) cancel.addEventListener("click", mgsClose);
      if (save) save.addEventListener("click", mgsSave);
      mdlg.addEventListener("cancel", (e) => { e.preventDefault(); mgsClose(); });
      mdlg.addEventListener("click", (e) => { if (e.target === mdlg) mgsClose(); });
      const list = $("mgset-list");
      if (list) {
        list.addEventListener("change", (e) => {
          const row = e.target.closest(".vs-row");
          if (!row) return;
          const gid = Number(row.dataset.gid);
          if (!mgsToggle(gid, e.target.checked)) {
            e.target.checked = false;
            return;
          }
          mgsRender();
        });
        list.addEventListener("click", (e) => {
          const up = e.target.closest(".vs-up"), down = e.target.closest(".vs-down");
          if (!up && !down) return;
          e.preventDefault(); e.stopPropagation();
          const row = e.target.closest(".vs-row");
          if (!row) return;
          const gid = Number(row.dataset.gid);
          const i = MGS.sel.indexOf(gid);
          if (i < 0) return;
          const j = up ? i - 1 : i + 1;
          if (j < 0 || j >= MGS.sel.length) return;
          MGS.sel.splice(i, 1);
          MGS.sel.splice(j, 0, gid);
          mgsRender();
        });
      }
    }
  }

  // ── 阅读位置：切群时停在哪（本机偏好，立即生效）─────────────
  const POS_OPTIONS = [
    { v: "last", t: "回到上次离开的位置（默认）",
      d: "完全还原上次离开时的位置：同一条消息、同一个屏幕位置，不参考「以下是新消息」那条线。离开时就在底部 → 回最新；没有记录过（新群、首次打开）也回最新。" },
    { v: "unread", t: "第一条未读消息",
      d: "把「以下是新消息」那条线垂直居中：线上是看过的上下文，线下从这里往下读。没有未读（没有线）时回最新。" },
    { v: "latest", t: "最新一条消息",
      d: "像微信 / 微博 / QQ：一进来就是最新消息，有未读时用「N 条新消息 ↑」气泡提示；飞书也可选「最新消息位置」。向上翻过之后才出现「↓ 回到底部」。" },
  ];
  function rpRender() {
    const list = $("rp-list");
    if (!list) return;
    list.innerHTML = "";
    POS_OPTIONS.forEach((o) => {
      const row = el("label", "rp-row" + (S.posMode === o.v ? " sel" : ""));
      row.innerHTML = `<input type="radio" name="rp-mode" value="${esc(o.v)}" ${S.posMode === o.v ? "checked" : ""}>`
        + `<span class="rp-main"><span class="rp-title">${esc(o.t)}</span>`
        + `<span class="rp-desc">${esc(o.d)}</span></span>`;
      list.appendChild(row);
    });
  }
  function setPosMode(v) {
    S.posMode = (v === "unread" || v === "latest") ? v : "last";
    try { localStorage.setItem(POS_MODE_KEY, S.posMode); } catch (e) {}
    if (S.posMode !== "latest") pillClearHold();   // 切离“最新”模式：撤掉导航胶囊
    pillSegmentsSoon();                            // ↓ 段显隐随模式变化
    rpRender();
  }
  function rpOpen() {
    rpRender();
    openViewDialog($("read-pos-dialog"));
  }
  function rpClose() { closeViewDialog($("read-pos-dialog")); }
  function bindReadPos() {
    const btn = $("btn-read-pos");
    if (btn) btn.addEventListener("click", rpOpen);
    const dlg = $("read-pos-dialog");
    if (!dlg) return;
    const close = $("rp-close"), ok = $("rp-ok");
    if (close) close.addEventListener("click", rpClose);
    if (ok) ok.addEventListener("click", rpClose);
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); rpClose(); });
    dlg.addEventListener("click", (e) => { if (e.target === dlg) rpClose(); });
    const list = $("rp-list");
    if (list) {
      list.addEventListener("change", (e) => {
        if (e.target && e.target.name === "rp-mode") setPosMode(e.target.value);
      });
    }
  }

  // ── 合并视图辅助 ────────────────────────────────────────
  function mgColor(gid) { return S.mgc[String(gid)] || "#8a8f98"; }
  // 左侧列表实际显示的群（隐藏的群仍在 S.groups 里：照常收消息、算未读）
  function visibleGroups() {
    return S.groups.filter((g) => !S.hiddenGids.has(Number(g.gid)));
  }
  // 左侧群列表的展示顺序：最新一条消息时间越新越靠前；时间相同/都无消息时保持原配置顺序（稳定）
  function sortedVisibleGroups() {
    const order = new Map();
    S.groups.forEach((g, i) => order.set(Number(g.gid), i));
    return visibleGroups().slice().sort((a, b) => {
      const ta = Number(a.last_ts) || 0;
      const tb = Number(b.last_ts) || 0;
      if (tb !== ta) return tb - ta;
      return (order.get(Number(a.gid)) || 0) - (order.get(Number(b.gid)) || 0);
    });
  }
  const GEAR_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path fill="currentColor" d="M6.9 1.1h2.2l.3 1.7c.3.1.7.3 1 .5l1.5-.9 1.5 1.6-.9 1.4c.1.3.2.7.2 1.1l1.5.8-.8 2.1-1.7-.1c-.2.3-.5.6-.8.8l.1 1.7-2 .8-.9-1.4a5 5 0 0 1-1.1 0l-.9 1.4-2-.8.1-1.7c-.3-.2-.6-.5-.8-.8l-1.7.1-.8-2.1 1.5-.8c0-.4.1-.8.2-1.1l-.9-1.4L3 2.4l1.5.9c.3-.2.7-.4 1-.5l.3-1.7ZM8 5.4a2.6 2.6 0 1 0 0 5.2 2.6 2.6 0 0 0 0-5.2Z"/></svg>';
  // 「群聊」旁的筛选入口：有隐藏群时亮起，常驻一个小数字；标题里带上隐藏群的未读
  function refreshGroupFilterBtn() {
    const btn = $("btn-list-filter");
    if (!btn) return;
    const hidden = S.groups.filter((g) => S.hiddenGids.has(Number(g.gid)));
    const hiddenUnread = hidden.reduce((s, g) => s + (Number(g.unread) || 0), 0);
    const n = btn.querySelector(".gl-n");
    btn.classList.toggle("has-hidden", hidden.length > 0);
    if (n) {
      n.textContent = hidden.length > 9 ? "9+" : String(hidden.length);
      n.classList.toggle("hidden", hidden.length === 0);
    }
    const tip = hidden.length
      ? `左侧显示 ${S.groups.length - hidden.length}/${S.groups.length} 个群 · 已隐藏 ${hidden.length} 个`
        + (hiddenUnread ? `（${hiddenUnread} 条未读）` : "")
      : "选择左侧列表显示哪些群";
    btn.title = tip;
    btn.setAttribute("aria-label", tip);
  }
  function scopeQS(sep = "&") {
    // 当前视图的查询作用域：合并模式 → gids=a,b；单群 → gid=x
    return S.merge ? "gids=" + S.mergeGids.join(",") : "gid=" + S.current;
  }
  // 合并时间线里的群：顺序必须跟 S.mergeGids（= 左→右栏序）一致，
  // 不能用 S.groups 的顺序过滤——用户调过栏序后，条目/标题会跟实际栏位对不上。
  function mergeGroups() {
    return S.mergeGids.map((gid) => groupById(gid)).filter(Boolean);
  }
  function mergeNames() {
    return mergeGroups().map((g) => g.name);
  }

  function setBadge(gid, n) {
    const g = groupById(gid);
    if (!g) return;
    g.unread = n;
    unreadBump(gid);     // 本地改写了角标：在途的校准结果对它已经过期
    renderGroups();
    syncPill();          // 胶囊数字跟侧栏角标同源，角标动了它跟着动
  }
  function renderGroups() {
    groupListEl.innerHTML = "";
    // 合并时间线条目（≥2 个群时显示；不受左侧显示筛选影响，合并选择在齿轮里设置）
    const mgs = mergeGroups();
    if (S.mergeGids.length >= 2 && mgs.length >= 2) {
      const item = el("div", "group-item merged-item" + (S.merge ? " active" : ""));
      const avs = mgs.slice(0, 2).map((g, i) => g.avatar
        ? `<img class="g-avatar mg-av mg-av${i}" src="${esc(proxyPic(g.avatar))}" loading="lazy">`
        : `<div class="g-avatar init mg-av mg-av${i}">${esc(initials(g.name))}</div>`).join("");
      const unread = mgs.reduce((s, g) => s + (Number(g.unread) || 0), 0);
      const lastTs = Math.max(...mgs.map((g) => g.last_ts || 0));
      item.innerHTML = `<div class="mg-avs">${avs}</div>
        <div class="g-main">
          <div class="g-row1"><span class="g-name">合并时间线</span>
            <button class="g-gear" type="button" title="合并时间线设置：显示哪些群、左右顺序"
                    aria-label="合并时间线设置">${GEAR_SVG}</button>
            ${lastTs ? `<span class="g-time">${esc(fmtShort(lastTs))}</span>` : ""}</div>
          <div class="g-row2"><span class="g-preview">${esc(mgs.length + " 个群 · " + mgs.map((g) => g.name).join(" + "))}</span>
            ${unread > 0 ? `<span class="g-badge">${unread}</span>` : ""}</div>
        </div>`;
      const gear = item.querySelector(".g-gear");
      if (gear) {
        gear.addEventListener("click", (e) => {
          e.preventDefault(); e.stopPropagation();
          mgsOpen();
        });
      }
      item.addEventListener("click", () => selectMerge());
      groupListEl.appendChild(item);
    }
    sortedVisibleGroups().forEach((g) => {
      const item = el("div", "group-item"
        + (!S.merge && Number(g.gid) === Number(S.current) ? " active" : ""));
      const av = g.avatar
        ? `<img class="g-avatar" src="${esc(proxyPic(g.avatar))}" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'g-avatar init',textContent:'${esc(initials(g.name))}'}))">`
        : "";
      item.innerHTML = `${av || `<div class="g-avatar init" style="background:${colorFor(g.gid)}">${esc(initials(g.name))}</div>`}
        <div class="g-main">
          <div class="g-row1"><span class="g-name">${esc(g.name)}</span>
            <span class="g-time">${esc(fmtShort(g.last_ts))}</span></div>
          <div class="g-row2"><span class="g-preview">${esc(g.preview || "暂无消息")}</span>
            ${Number(g.unread) > 0 ? `<span class="g-badge">${Number(g.unread)}</span>` : ""}</div>
        </div>`;
      item.addEventListener("click", () => selectGroup(g.gid));
      groupListEl.appendChild(item);
    });
    refreshGroupFilterBtn();
    // 角标渲染完顺手让胶囊对齐：胶囊数字就是这里的本地未读总数（启动期也不会再错位）
    syncPill();
  }

  function updateChatHeader() {
    if (S.merge) {
      const names = mergeNames();
      const total = mergeGroups().reduce((s, g) => s + (g.total || 0), 0);
      $("chat-name").textContent = "合并时间线";
      $("chat-sub").textContent = `${names.join(" + ")} · 本地共 ${total.toLocaleString()} 条消息`;
      const av = $("chat-avatar"), ini = $("chat-avatar-init");
      av.hidden = true;
      ini.classList.remove("hidden");
      ini.textContent = "合";
      ini.style.background = "linear-gradient(135deg, #4f8cff, #2fb37e)";
      refreshGroupNotifyBtn();
      refreshGroupBlockBtn();
      refreshComposer();
      return;
    }
    const g = groupById(S.current);
    if (!g) { refreshGroupNotifyBtn(); refreshGroupBlockBtn(); refreshComposer(); return; }
    $("chat-name").textContent = g.name;
    $("chat-sub").textContent = `${g.member_count ? g.member_count + " 位成员 · " : ""}本地共 ${g.total.toLocaleString()} 条消息`;
    const av = $("chat-avatar"), ini = $("chat-avatar-init");
    if (g.avatar) {
      av.src = proxyPic(g.avatar); av.hidden = false; ini.classList.add("hidden");
      av.onerror = () => { av.hidden = true; ini.classList.remove("hidden"); };
    } else {
      av.hidden = true; ini.classList.remove("hidden");
      ini.textContent = initials(g.name);
      ini.style.background = colorFor(g.gid);
    }
    refreshGroupNotifyBtn();
    refreshGroupBlockBtn();
    refreshComposer();
  }

  // 视图代次：切群/进出上下文时递增，用于取消上一视图还没跑完的贴底/恢复滚动定时器
  const NAV_LOG = [];               // DEBUG: 导航轨迹（谁把视图切走了）
  function navLog() {
    try { NAV_LOG.push([Date.now() % 100000, ...arguments].join(" ")); if (NAV_LOG.length > 200) NAV_LOG.shift(); } catch (e) {}
  }

  // 首屏请求返回前/预取图片宽高期间到达的实时消息先放进 loadBuf，统一按 mid 合并、
  // 排序后一次性上屏。注意：**takeLoadBuf 不能清掉 loadBuf**——预取图片宽高还要
  // await 一段时间，期间到达的 WS 批次如果发现 loadBuf 已空，会绕过缓冲直接
  // 渲染到正在加载的空列表上（单群/双栏都出现过「先闪一批别的群、再被正式结果覆盖」的跳动）。
  // 直到首屏真正 renderAll 之前才结束缓冲（调用方在合并完最后一批后清 S.loadBuf）。
  function takeLoadBuf(items, gen) {
    const list = Array.isArray(items) ? items.slice() : [];
    const buf = (S.loadBuf && S.loadBuf.gen === gen) ? S.loadBuf.items : [];
    if (!buf.length) return list;
    const seen = new Set(list.map((m) => String(m.mid)));
    buf.forEach((m) => {
      if (m && m.mid != null && !seen.has(String(m.mid))) { seen.add(String(m.mid)); list.push(m); }
    });
    return list.sort(cmpTsId);
  }
  function endLoadBuf(gen) {
    if (S.loadBuf && S.loadBuf.gen === gen) S.loadBuf = null;
  }

  // 加载锁只防并发加载，不该吞掉用户后来的切群：保留最后一次选择，加载完再切。
  let pendingNav = null;
  function flushPendingNav() {
    if (!pendingNav) return;
    const p = pendingNav; pendingNav = null;
    setTimeout(() => {
      if (p.merge) selectMerge(p.opts);
      else if (p.date) jumpToDate(p.date);
      else selectGroup(p.gid, p.opts);
    }, 0);
  }

  async function selectGroup(gid, opts = {}) {
    navLog("selectGroup", gid, "from", S.current, "merge", S.merge, "mode", S.mode, "reason", opts.reason || "user");
    if (!takeOverJumpNav((opts.reason || "user") === "user")) {
      if ((opts.reason || "user") === "user") pendingNav = { gid: Number(gid), opts: { ...opts } };
      return;
    }
    gid = Number(gid);
    if ((opts.reason || "user") === "user") clearJumpStack();   // 用户切群：作废返回链
    if (!S.merge && gid === Number(S.current) && S.mode === "live" && !opts.force && S.items.length) return; // 已在该群视图（空列表时允许重载）
    if (typeof releaseLineHold === "function") releaseLineHold(false);  // 旧视图的线锚作废
    viewGen++;
    searchCancel();          // 切群后，上一群的搜索请求/结果不能继续显示
    // 保存当前群的浏览位置（切回来后精确还原）。后台自动重载（补抓后重画）不算用户离开，
    // 不能用它加载中的临时落点覆盖存档。
    const autoReload = (opts.reason || "user") === "auto";
    if (!autoReload) saveViewState();
    captureSeenRead();       // 冻结本次进入时的已读水位：「上次看到这里」分割线只按这个快照画
    if (typeof lineGuard !== "undefined") lineGuard = S.posMode === "unread";  // 线居中落点定之前先别标已读
    restoreCancel();
    hidePill();
    bootPinEnd();
    bootUnreadMid = null;
    bootPillAfterMid = null;
    bootRestorePos = null;
    bootLineMid = null;

    S.merge = false;
    S.current = gid;
    S.mode = "live";
    loadGroupMetaFor([gid]);
    scheduleApplyChatBg();
    S.ctxRestore = false;
    stopCtxCatchUp();
    S.userAwayBottom = false;
    S.restoring = false;
    refreshFacetsForScope();   // 搜索面板开着：清掉旧群下拉并按新群重拉
    localStorage.setItem("wcd.gid", String(gid));
    localStorage.setItem("wcd.gid_ts", String(Date.now()));
    hideBanner();
    updateChatHeader(); renderGroups(); updateLoadBottom();
    panelScopeChanged();       // 右栏成员/统计跟着切群刷新（不能留上一个群的数据）

    const cache = (opts.force || opts.toLatest) ? null : S.groupCache[gid];
    if (cache && cache.items.length) {
      // ── 恢复缓存的视图（含离开期间收到的消息）────────────
      S.items = cache.items;
      S.mids = cache.mids;
      S.hasMore = cache.hasMore;
      S.mgMore = null;
      S.ctxRestore = !!cache.ctxRestore;
      if (S.ctxRestore) {
        S.mode = "context";          // 上次停在历史窗口里：继续按历史视图恢复
        S.hasMoreDown = true;
      }
      S.userAwayBottom = !cache.atBottom;
      renderAll(S.items);
      updateLoadTop();
      updateLoadBottom();
      if (S.ctxRestore) {
        // 切群 / 重开窗口恢复上次位置：不算「用户在阅读上下文历史」，
        // 所以不弹顶部上下文条，只给一条一次性 toast。
        if (!autoReload) toast("已回到上次阅读的位置", 2500);
        startCtxCatchUp();
      }
      const snap = unreadSnapshot(S.items, [gid]);
      // 通知点击：等一帧让缓存视图布局稳定，直接定位到通知那条，别被落点偏好抢走视口
      if (opts.revealMid != null) {
        if (cache.atBottom) scrollToBottom(false, true); else restoreScroll(cache);
        const rv = String(opts.revealMid);
        const gen0 = viewGen;
        requestAnimationFrame(() => {
          if (gen0 === viewGen && !S.merge && Number(S.current) === gid) revealNotifyTarget(rv);
        });
        return;
      }
      // 按「阅读位置」偏好落点：last=回上次位置 / unread=第一条未读 / latest=最新
      if (S.posMode === "last") {
        // 模式 1「回到上次离开的位置」：完全还原，不看线、也不做居中。
        // 离开时就在底部 → 回最新（新到的消息直接可见）。
        lineGuard = false;
        if (cache.atBottom) scrollToBottom(false, true);
        else restoreScroll(cache);
        if (S.ctxRestore) pillAddAfterAnchor(cache.anchorMid);
        else if (snap.items.length) pillAdd(snap.items);
        if (!autoReload && !cache.atBottom && !S.ctxRestore) toast("已回到上次阅读的位置", 2500);
        scheduleMarkRead();
        return;
      }
      const landing = posLanding(S.posMode, !!snap.first, cache.atBottom, true);
      if (landing === "bottom") {
        scrollToBottom(false, true);
        if (S.posMode === "latest") {
          if (snap.first) armPillHold(snap.items.length, snap.first.mid);
          scheduleMarkRead();
        } else {
          if (snap.items.length) pillAdd(snap.items);
          scheduleMarkRead();
        }
      } else if (landing === "line") {
        // 模式 2「第一条未读」：把「以下是新消息」那条线垂直居中。
        lineGuard = true;                 // 用户没动之前不自动标已读，否则线一进来就被读掉
        S.userAwayBottom = true;
        const anchor = await resolveLineAnchor([gid], snap);
        if (!anchor) { lineGuard = false; scrollToBottom(false, true); return; }
        const snap2 = unreadSnapshot(S.items, [gid]);
        if (snap2.items.length) pillAdd(snap2.items);
        const genL = viewGen;
        requestAnimationFrame(() => {
          if (genL === viewGen && !S.merge && Number(S.current) === gid) centerOnUnread(anchor);
        });
      } else { // restore：回到上次离开的位置（模式 1 用）
        restoreScroll(cache);
        if (S.ctxRestore) pillAddAfterAnchor(cache.anchorMid);
        else if (snap.items.length) pillAdd(snap.items);
        scheduleMarkRead();
      }
      return;
    }

    // ── 无缓存：加载最新一页 ──────────────────────────────
    bootPinStart();
    S.loading = true;
    showCtxLoading("正在加载消息…");
    const loadGen = viewGen;
    try {
      S.items = []; S.mids = new Set(); S.hasMore = true;
      S.loadBuf = { gen: loadGen, items: [] };
      const d = await api(`/api/messages?gid=${gid}&limit=80`);
      if (loadGen !== viewGen) return;
      let merged = takeLoadBuf(d.items, loadGen);
      // 预取图片宽高期间 WS 可能又推来消息：缓冲一直保持到真正渲染前，
      // 多合并几轮（最多再等一轮图片宽高），避免先画一版再被覆盖。
      for (let pass = 0; pass < 2; pass++) {
        await preloadImageDims(merged, pass === 0 ? undefined : 300);   // 先拿到图片宽高，渲染时就预留好空间
        if (loadGen !== viewGen) return;
        const next = takeLoadBuf(merged, loadGen);
        if (next.length === merged.length) break;
        merged = next;
      }
      endLoadBuf(loadGen);
      if (loadGen !== viewGen) return;
      S.items = merged;
      merged.forEach((m) => S.mids.add(String(m.mid)));
      S.remoteAtEnd = false;
      S.hasMore = d.items.length >= 80;
      renderAll(merged);
      updateLoadTop();
      scrollToBottom(false, true);                        // 置底（含估算漂移修正；明确加载最新 → 强制到底）
      const genBottom = viewGen;
      requestAnimationFrame(() => {
        if (genBottom !== viewGen) return;
        // 这一帧可能被后台标签页延迟到落点之后；不能把它当成“用户要最新”再贴一次底，
        // 否则刚居中的线/刚恢复的历史位置会被拽回底部。
        if ((typeof bootLineMid !== "undefined" && bootLineMid)
            || (typeof bootRestorePos !== "undefined" && bootRestorePos)
            || (typeof bootUnreadMid !== "undefined" && bootUnreadMid)
            || (typeof lineHold !== "undefined" && lineHold)
            || (typeof lineGuard !== "undefined" && lineGuard)) return;
        scrollToBottom(false, true);
      });
      bootPinArm(3000);
      pinBottomWindow(3000);
      // 打开群时按「阅读位置」偏好落点（通知点击优先）：
      //   last   = 回上次离开的位置（本机记录，找不到退回第一条未读）
      //   unread = 第一条未读；没有未读 → 最新
      //   latest = 最新一条；有未读时给「本次 N 条新消息」导航胶囊
      const snap = unreadSnapshot(d.items, [gid]);
      const saved = S.posMode === "last" ? savedPosFor(gid) : null;
      let landing;
      let lineAnchorMid = null;
      if (opts.toLatest) landing = "bottom";
      else if (opts.revealMid != null) landing = "reveal";
      else if (S.posMode === "latest") landing = "bottom";
      else if (S.posMode === "unread") {
        // 模式 2「第一条未读」：把线居中；没有未读 → 最新
        if (snap.first) {
          const anchor = await resolveLineAnchor([gid], snap);
          if (anchor) { lineAnchorMid = anchor; landing = "line"; } else landing = "bottom";
        } else landing = "bottom";
      } else {
        const inWin = (mid) => !!mid && d.items.some((m) => String(m.mid) === String(mid));
        const anchorInWin = !!saved
          && (inWin(saved.mid) || inWin(saved.seenAboveMid) || inWin(saved.seenMid));
        landing = lastLanding(!!saved, !!(saved && saved.atBottom), anchorInWin);
      }
      if (typeof lineGuard !== "undefined") lineGuard = landing === "line";

      bootUnreadMid = null;
      bootPillAfterMid = null;
      bootRestorePos = null;
      bootLineMid = null;
      if (landing === "line") {
        bootLineMid = lineAnchorMid;
        const s2 = unreadSnapshot(S.items, [gid]);
        if (s2.items.length) pillAdd(s2.items);
      } else if (landing === "reveal") {
        const target = d.items.find((m) => String(m.mid) === String(opts.revealMid)) || null;
        bootUnreadMid = target ? String(target.mid) : null;
      } else if (landing === "unread") {
        bootUnreadMid = snap.first ? String(snap.first.mid) : null;
        if (snap.items.length) pillAdd(snap.items);
      } else if (landing === "saved") {
        bootRestorePos = { anchorMid: saved.mid, anchorTop: saved.top || 0,
                           scrollTop: saved.scrollTop || 0, atBottom: false,
                           seenMid: saved.seenMid || "",
                           seenAboveMid: saved.seenAboveMid || "" };
        if (!autoReload) toast("已回到上次阅读的位置", 2500);
      } else if (landing === "around") {
        // 「回到上次位置」而锚点已经不在最新 80 条里：用 /api/around 把锚点前后
        // 一窗消息载进来，先按历史视图停回原位；往下翻到底会自动接回实时。
        // 优先「线上方第一条」→「线本身」→视口顶锚点。
        const genA = viewGen;
        let a = null, hit = null, hitAbove = "";
        for (const targetMid of [saved.seenAboveMid, saved.seenMid, saved.mid].filter(Boolean)) {
          try {
            a = await api(`/api/around?gid=${gid}&mid=${encodeURIComponent(targetMid)}&before=40&after=40`);
          } catch (e) { a = null; }
          if (genA !== viewGen) return;                 // 期间用户切走了：整批丢弃
          hit = a && (a.items || []).find((m) => String(m.mid) === String(targetMid));
          if (hit) {
            hitAbove = String(targetMid) === String(saved.seenAboveMid) ? String(saved.seenAboveMid) : "";
            break;
          }
        }
        if (hit) {
          await preloadImageDims(a.items);
          if (genA !== viewGen) return;
          S.items = a.items;
          S.mids = new Set(a.items.map((m) => String(m.mid)));
          S.hasMore = true;
          S.hasMoreDown = true;
          S.mode = "context";
          S.ctxRestore = true;
          renderAll(a.items);
          updateLoadTop();
          updateLoadBottom();
          bootRestorePos = { anchorMid: hit.mid, anchorTop: saved.top || 0,
                             scrollTop: saved.scrollTop || 0, atBottom: false,
                             seenMid: saved.seenMid ? String(saved.seenMid) : "",
                             seenAboveMid: hitAbove };
          bootPillAfterMid = saved.seenMid || hit.mid;   // 浮标从线上方第一条之后开始算
          if (!autoReload) toast("已回到上次阅读的位置", 2500);
          startCtxCatchUp();   // 后台续载更晚的消息（只追加，不改变当前锚点）
        } else {
          // 锚点消息已不存在（被删/换了库）：退回第一条未读
          S.mode = "live";
          S.ctxRestore = false;
          if (snap.first) {
            bootUnreadMid = String(snap.first.mid);
            if (snap.items.length) pillAdd(snap.items);
          }
        }
      } else if (S.posMode === "latest" && snap.n > 0 && snap.first) {
        armPillHold(snap.items.length, snap.first.mid);
      }
      bootReveal();                                       // 贴底/定位后再显示，避免先画在中间再跳
      if (bootUnreadMid || bootRestorePos || bootLineMid) S.userAwayBottom = true;  // 停在未读/历史/线居中处，别自动跟到最新
      else scheduleMarkRead();
      // 等落点/恢复滚动开始后再建缓存，避免把“贴底那一瞬”的位置写进本机记录（会覆盖上次位置）
      if (!autoReload && landing !== "line") setTimeout(() => { try { saveViewState(); } catch (e) {} }, 60);
    } catch (e) {
      listEl.innerHTML = `<div class="empty-state">加载失败：${esc(e.message)}</div>`;
      bootPinEnd();
    } finally { hideCtxLoading(); endLoadBuf(loadGen); }
    S.loading = false;
    flushPendingNav();          // 加载期间用户又点了别的群：现在切过去
    prefetchSenders(gid);        // 空闲时预热成员下拉，点开搜索即用
  }

  // ── 合并时间线（多个群共用一个时间轴）──────────────────
  async function selectMerge(opts = {}) {
    navLog("selectMerge", "merge", S.merge, "mode", S.mode, "reason", opts.reason || "user");
    if (!takeOverJumpNav((opts.reason || "user") === "user")) {
      if ((opts.reason || "user") === "user") pendingNav = { merge: true, opts: { ...opts } };
      return;
    }
    if (S.mergeGids.length < 2) { toast("至少需要配置两个群才能合并显示"); return; }
    if ((opts.reason || "user") === "user") clearJumpStack();   // 用户切换视图：作废返回链
    if (S.merge && S.mode === "live" && !opts.force) return;   // 已在该视图
    if (typeof releaseLineHold === "function") releaseLineHold(false);  // 旧视图的线锚作废
    const gen = ++viewGen;
    searchCancel();          // 切换合并范围/视图后，上一范围的搜索结果作废
    // 后台自动重载（补抓后重画）不保存当前落点：那是加载态，不是用户离开的位置。
    const autoReload = (opts.reason || "user") === "auto";
    if (!autoReload) saveViewState();
    captureSeenRead();       // 冻结本次进入时的已读水位：「上次看到这里」分割线只按这个快照画
    if (typeof lineGuard !== "undefined") lineGuard = S.posMode === "unread";  // 线居中落点定之前先别标已读
    restoreCancel();
    hidePill();
    bootPinEnd();
    bootUnreadMid = null;
    bootPillAfterMid = null;
    bootRestorePos = null;
    bootLineMid = null;

    S.merge = true;
    S.mode = "live";
    scheduleApplyChatBg();
    S.ctxRestore = false;
    stopCtxCatchUp();
    S.userAwayBottom = false;
    S.restoring = false;
    if (!S.current) S.current = S.mergeGids[0];
    refreshFacetsForScope();   // 进入合并视图也要换成合并范围的候选
    localStorage.setItem("wcd.gid", "merge");
    localStorage.setItem("wcd.gid_ts", String(Date.now()));
    hideBanner();
    updateChatHeader(); renderGroups(); updateLoadBottom();
    panelScopeChanged();
    loadGroupMetaFor(S.merge ? S.mergeGids : [S.current]);

    const cache = (opts.force || opts.toLatest) ? null : S.groupCache["merge"];
    if (cache && cache.items.length) {
      // ── 恢复缓存的合并视图 ──────────────────────────────
      S.items = cache.items;
      S.mids = cache.mids;
      S.hasMore = cache.hasMore;
      mgUpReset(S.hasMore);
      S.remoteAtEnd = false;
      // 上次停在历史窗口（ctxRestore）：合并视图要像单群一样恢复 context 模式、
      // 分页进度和后台续载，否则切回来是 live 模式，滚到底也不再加载。
      S.ctxRestore = !!cache.ctxRestore;
      if (S.ctxRestore) { S.mode = "context"; S.hasMoreDown = true; }
      S.userAwayBottom = !cache.atBottom;
      renderAll(S.items);
      updateLoadTop();
      updateLoadBottom();
      if (S.ctxRestore) startCtxCatchUp();
      const snap = unreadSnapshot(S.items, S.mergeGids);
      // 按「阅读位置」偏好落点（与单群同一套规则）
      if (S.posMode === "last") {
        // 模式 1：完全还原，不看线、不居中
        lineGuard = false;
        if (cache.atBottom) scrollToBottom(false, true);
        else restoreScroll(cache);
        if (S.ctxRestore) pillAddAfterAnchor(cache.anchorMid);
        else if (snap.items.length) pillAdd(snap.items);
        if (!autoReload && !cache.atBottom && !S.ctxRestore) toast("已回到上次阅读的位置", 2500);
        scheduleMarkRead();
        return;
      }
      const landing = posLanding(S.posMode, !!snap.first, cache.atBottom, true);
      if (landing === "bottom") {
        scrollToBottom(false, true);
        if (S.posMode === "latest") {
          if (snap.first) armPillHold(snap.items.length, snap.first.mid);
          scheduleMarkRead();
        } else {
          if (snap.items.length) pillAdd(snap.items);
          scheduleMarkRead();
        }
      } else if (landing === "line") {
        // 模式 2：线居中（合并视图取时间最早的那条线）
        lineGuard = true;
        S.userAwayBottom = true;
        const anchor = await resolveLineAnchor(S.mergeGids, snap);
        if (!anchor) { lineGuard = false; scrollToBottom(false, true); return; }
        const snap2 = unreadSnapshot(S.items, S.mergeGids);
        if (snap2.items.length) pillAdd(snap2.items);
        const genL = viewGen;
        requestAnimationFrame(() => { if (genL === viewGen) centerOnUnread(anchor); });
      } else { // restore
        restoreScroll(cache);
        if (snap.items.length) pillAdd(snap.items);
        scheduleMarkRead();
      }
      return;
    }

    S.loading = true;
    showCtxLoading("正在加载合并时间线…");
    bootPinStart();
    try {
      S.items = []; S.mids = new Set(); S.hasMore = true;
      S.loadBuf = { gen, items: [] };
      // per=1：每群各最多 80 条（否则消息多的群把另一群整个挤出首屏）
      const d = await api(`/api/messages?gids=${S.mergeGids.join(",")}&limit=80&per=1`);
      if (gen !== viewGen) return;     // 期间切群 / 改了合并设置：旧集合的结果不能上屏
      let merged = takeLoadBuf(d.items, gen);
      for (let pass = 0; pass < 2; pass++) {
        await preloadImageDims(merged, pass === 0 ? undefined : 300);
        if (gen !== viewGen) return;
        const next = takeLoadBuf(merged, gen);
        if (next.length === merged.length) break;
        merged = next;
      }
      endLoadBuf(gen);
      if (gen !== viewGen) return;
      S.items = merged;
      merged.forEach((m) => S.mids.add(String(m.mid)));
      S.remoteAtEnd = false;
      S.mgEnd = {}; S.mgMore = {};
      d.items.forEach((m) => { if (m && m.gid != null) { const k = Number(m.gid); S.mgMore[k] = (S.mgMore[k] || 0) + 1; } });
      // 每群独立：本群首屏取满 80 条，或后端支持按需上翻（本地不足 60 时会向服务器要）→ 还能继续翻
      (S.mergeGids || []).map(Number).forEach((g) => { S.mgMore[g] = (S.mgMore[g] || 0) >= 80 || !!S.remotePage; });
      S.hasMore = mgAnyMore();
      renderAll(merged);
      updateLoadTop();
      scrollToBottom(false, true);
      const genBottom = viewGen;
      requestAnimationFrame(() => {
        if (genBottom !== viewGen) return;
        if ((typeof bootLineMid !== "undefined" && bootLineMid)
            || (typeof bootRestorePos !== "undefined" && bootRestorePos)
            || (typeof bootUnreadMid !== "undefined" && bootUnreadMid)
            || (typeof lineHold !== "undefined" && lineHold)
            || (typeof lineGuard !== "undefined" && lineGuard)) return;
        scrollToBottom(false, true);
      });
      bootPinArm(3000);
      pinBottomWindow(3000);
      // 按「阅读位置」偏好落点（与单群同一套规则）：
      //   last   = 回上次离开的位置（本机记录，跨重启保留；超出首屏时载入附近）
      //   unread = 第一条未读（按已读水位取真正的那条，可能在首屏窗口之外）
      //   latest = 最新一条；有未读时给「本次 N 条新消息」导航胶囊
      // 显式 toLatest（上下文里的「回到最新」）优先于阅读偏好：一律贴底，不能再跳未读
      const snap = unreadSnapshot(d.items, S.mergeGids);
      const saved = (!opts.toLatest && S.posMode === "last") ? savedMergePos() : null;
      let landing;
      let lineAnchorMid = null;
      if (opts.toLatest) landing = "bottom";
      else if (S.posMode === "latest") landing = "bottom";
      else if (S.posMode === "unread") {
        // 模式 2：线居中；没有未读 → 最新
        if (snap.n > 0) {
          const anchor = await resolveLineAnchor(S.mergeGids, snap);
          if (anchor) { lineAnchorMid = anchor; landing = "line"; } else landing = "bottom";
        } else landing = "bottom";
      } else {
        const inWin = (mid) => !!mid && d.items.some((m) => String(m.mid) === String(mid));
        const anchorInWin = !!saved
          && (inWin(saved.mid) || inWin(saved.seenAboveMid) || inWin(saved.seenMid));
        landing = lastLanding(!!saved, !!(saved && saved.atBottom), anchorInWin);
      }
      if (typeof lineGuard !== "undefined") lineGuard = landing === "line";

      bootUnreadMid = null;
      bootPillAfterMid = null;
      bootRestorePos = null;
      bootLineMid = null;
      if (landing === "line") {
        bootLineMid = lineAnchorMid;
        const s2 = unreadSnapshot(S.items, S.mergeGids);
        if (s2.items.length) pillAdd(s2.items);
      } else if (landing === "saved") {
        bootRestorePos = { anchorMid: saved.mid, anchorTop: saved.top || 0,
                           scrollTop: saved.scrollTop || 0, atBottom: false,
                           seenMid: saved.seenMid || "",
                           seenAboveMid: saved.seenAboveMid || "" };
        if (!autoReload) toast("已回到上次阅读的位置", 2500);
      } else if (landing === "around") {
        // 优先「线上方第一条」→「线本身」→视口顶锚点；前两者失效再退回
        let hit = null, hitAbove = "";
        for (const targetMid of [saved.seenAboveMid, saved.seenMid, saved.mid].filter(Boolean)) {
          hit = await loadContextWindow(String(targetMid));
          if (hit) { hitAbove = String(targetMid) === String(saved.seenAboveMid) ? String(saved.seenAboveMid) : ""; break; }
        }
        if (hit) {
          bootRestorePos = { anchorMid: hit.mid, anchorTop: saved.top || 0,
                             scrollTop: saved.scrollTop || 0, atBottom: false,
                             seenMid: saved.seenMid ? String(saved.seenMid) : "",
                             seenAboveMid: hitAbove };
          bootPillAfterMid = saved.seenMid || hit.mid;   // 浮标从线上方第一条之后开始算
          if (!autoReload) toast("已回到上次阅读的位置", 2500);
          startCtxCatchUp();   // 后台续载更晚的消息（只追加，不改变当前锚点）
        } else {
          landing = snap.n > 0 ? "unread" : "bottom";   // 锚点已不存在：退回第一条未读
        }
      }
      if (landing === "unread") {
        let anchor = snap.first ? String(snap.first.mid) : null;
        // 窗口内未读数 < 侧栏角标：还有更早的未读没载入，按已读水位找真正起点
        if (!anchor || snap.n > snap.items.length) {
          const real = await firstUnreadMidOf(S.mergeGids);
          if (real) anchor = real;
        }
        if (anchor && d.items.some((m) => String(m.mid) === anchor)) {
          bootUnreadMid = anchor;
          if (snap.items.length) pillAdd(snap.items);
        } else if (anchor) {
          // 首条未读在首屏之外：载入它附近的窗口，仍按“未读”定位（不标已读）
          const hit = await loadContextWindow(anchor);
          if (hit) {
            bootUnreadMid = String(hit.mid);
            const snap2 = unreadSnapshot(S.items, S.mergeGids);
            if (snap2.items.length) pillAdd(snap2.items);
            showBanner("已回到第一条未读");
          }
        }
        if (!bootUnreadMid) landing = "bottom";   // 找不到未读锚点：退回最新
      }
      if (landing === "bottom" && S.posMode === "latest" && snap.n > 0 && snap.first) {
        armPillHold(snap.items.length, snap.first.mid);
      } else if (landing === "bottom" && S.posMode !== "latest" && snap.items.length) {
        pillAdd(snap.items);
      }
      bootReveal();
      if (bootUnreadMid || bootRestorePos || bootLineMid) S.userAwayBottom = true;
      else scheduleMarkRead();
      // 等落点/恢复滚动开始后再建缓存，避免把“贴底那一瞬”的位置写进本机记录（会覆盖上次位置）
      if (!autoReload && landing !== "line") setTimeout(() => { try { saveViewState(); } catch (e) {} }, 60);
    } catch (e) {
      if (gen !== viewGen) return;
      listEl.innerHTML = `<div class="empty-state">加载失败：${esc(e.message)}</div>`;
      bootPinEnd();
    } finally {
      if (gen === viewGen) { endLoadBuf(gen); hideCtxLoading(); S.loading = false; flushPendingNav(); }
    }
  }

  // ── 实时 WebSocket ─────────────────────────────────────
  function setLive(stateInfo) {
    S.live = stateInfo || S.live;
    if (Array.isArray(stateInfo?.sync_pending)) {
      mgPendingSync = new Set(stateInfo.sync_pending.map(Number));
      mgPaintLoading();
    }
    const badge = $("live-badge"), dot = $("live-dot"), txt = $("live-text");
    const st = S.live || {};
    // 登录身份可能是稍后才就绪的（首屏 send.own_uid=0）：实时连接报上来后
    // 同步到发送信息，否则自己的消息没有撤回按钮、引用自己还会显示 @TA。
    if (st.own_uid && S.send && Number(S.send.own_uid || 0) !== Number(st.own_uid)) {
      S.send.own_uid = Number(st.own_uid);
      S.send.own_name = st.own_name || S.send.own_name || "";
      // 引用条：自己引自己不需要 @；已选中的引用同步修正
      if (CP.quote && Number(CP.quote.mid) && Number(st.own_uid)) {
        try {
          const m = S.items.find((x) => String(x.mid) === String(CP.quote.mid));
          if (m && Number(m.sender_id) === Number(st.own_uid)) {
            CP.quote.self = true; CP.quote.mention = false; refreshQuoteBar();
          }
        } catch (e) {}
      }
      // 当前视图重渲染一次，补上「撤回」按钮与本人样式（只在实时视图、非分享模式）
      if (S.items.length && S.mode === "live" && !SHARE.on) {
        try {
          const anchor = captureViewAnchor();
          renderAll(S.items);
          restoreViewAnchor(anchor);
        } catch (e) {}
      }
    }
    badge.classList.remove("on", "warn");
    if (st.cookie_warn) {
      badge.classList.add("warn");
      txt.textContent = "Cookie 已过期，等待更新";
      badge.title = st.last_error || "";
    } else if (st.connected) {
      badge.classList.add("on");
      const who = st.own_name ? `（${st.own_name}）` : "";
      txt.textContent = "实时接收中" + who;
      badge.title = "已连接微博推送通道" + (st.connected_at ? "，连接于 " + fullTime(st.connected_at) : "");
    } else {
      txt.textContent = st.state === "connecting" ? "正在连接…" : "实时通道未连接";
      badge.title = st.last_error || "";
    }
  }
  $("live-badge").addEventListener("click", async () => {
    try { const d = await api("/api/status"); setLive(d.live); } catch (e) {}
    const st = S.live || {};
    toast(`状态：${st.state || "?"} · 已收实时消息 ${st.pushed || 0} 条${st.last_error ? " · " + st.last_error : ""}`, 4000);
  });

  function connectWS() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    let ws;
    try { ws = new WebSocket(`${proto}://${location.host}/ws`); } catch (e) { return retryWS(); }
    S.ws = ws;
    ws.onopen = () => {
      const reconnected = !!S.wsEverOpen;
      S.wsEverOpen = true;
      S.wsRetry = 2000;
      clearInterval(S.pingTimer);
      S.pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send("ping"); }, 25000);
      // 断线重连（非首次）：补齐断开期间遗漏的消息
      if (reconnected) setTimeout(gapSync, 600);
    };
    ws.onmessage = (e) => {
      let ev; try { ev = JSON.parse(e.data); } catch (err) { return; }
      handleEvent(ev);
    };
    ws.onclose = () => { clearInterval(S.pingTimer); setLive({ ...(S.live || {}), connected: false, state: "reconnecting", sync_pending: [] }); retryWS(); };
    ws.onerror = () => { try { ws.close(); } catch (e) {} };
  }
  function retryWS() {
    clearTimeout(S.wsTimer);
    S.wsTimer = setTimeout(connectWS, S.wsRetry);
    S.wsRetry = Math.min(S.wsRetry * 1.6, 30000);
  }

  // 页面 ↔ 本地服务连接恢复后：拉取断线期间遗漏的消息（仅"实时流"模式）
  async function gapSync(opts = {}) {
    if (S.loading || !S.current || S.mode !== "live") return;
    const scope0 = scopeQS();          // 请求发起时的视图；切群后响应必须整批丢弃
    if (!S.items || !S.items.length) return;
    const last = S.items[S.items.length - 1];
    let afterTs = Number(last.ts || 0);
    let afterId = Number(last.id || 0);
    if (!afterTs) return;
    const PAGE = 300, MAX_PAGES = 20;  // 积压超过单次上限时继续补载（最多 6000 条）
    const items = [];
    const seen = new Set();
    const endLoading = mgTrackLoading(S.mergeGids, true);
    try {
      for (let i = 0; i < MAX_PAGES; i++) {
        const d = await api(`/api/newer?${scope0}&after_ts=${afterTs}` +
                            (afterId ? `&after_id=${afterId}` : "") + `&limit=${PAGE}`);
        // 迟到的响应：期间切了群 / 离开实时视图 → 这批消息不属于当前视图，丢弃
        if (scopeQS() !== scope0 || S.mode !== "live") return;
        const raw = d.items || [];
        raw.forEach((m) => {
          const k = String(m.mid);
          if (S.mids.has(k) || seen.has(k)) return;
          seen.add(k); items.push(m);
        });
        if (raw.length < PAGE) break;                    // 没有更多积压了
        const t = raw[raw.length - 1];
        const nt = Number(t.ts || 0), ni = Number(t.id || 0);
        if (!nt || (nt === afterTs && ni === afterId)) break;   // 游标没推进 → 防死循环
        afterTs = nt; afterId = ni;
      }
    } catch (e) { return; }             // 静默失败，下次重连再试
    finally { endLoading(); }
    if (!items.length) return;
    // 采集期间实时通道可能已经把同一批里的消息推上屏（S.mids 变了）。
    // 合并前必须按**当前** S.mids 再过滤一次，否则同一条会进列表两次。
    const fresh = items.filter((m) => !S.mids.has(String(m.mid)));
    if (!fresh.length) return;
    fresh.forEach((m) => S.mids.add(String(m.mid)));
    pinUntil = 0;   // 新消息一到就结束“初始贴底窗口”：此后视图只跟随用户，不自动上顶
    const stick = autoFollowOn() && (bootPin || (!S.userAwayBottom && nearBottom()));   // 只有确实在底部才跟读，滚到历史里不抢视线
    // 补抓结果与实时推送走同一套排序合并：重连时经常是「先收到 82 的推送、
    // 再补回 81」，直接 append 会得到 80,82,81 的错误顺序。
    const tailNodes = mergeLiveItems(fresh, stick);
    if (stick) { scrollToBottom(!bootPin); scheduleMarkRead(); }
    else {
      pillAdd(fresh, tailNodes);
      const addByGid = new Map();
      fresh.forEach((m) => {
        if (!isUnreadMsg(m)) return;
        const g = Number(m.gid) || 0;
        addByGid.set(g, (addByGid.get(g) || 0) + 1);
      });
      addByGid.forEach((n, gid) => {
        const gU = groupById(gid);
        if (gU && n) setBadge(gid, (Number(gU.unread) || 0) + n);
      });
    }
    // 更新相关群的头像列表预览信息：只接受「更新」的时间和顺序号，
    // 补回的旧批次不能让侧栏预览倒退（实测列表末尾是 82，侧栏却显示旧批次末条）。
    let newest = null;
    fresh.forEach((m) => { if (!newest || cmpTsId(m, newest) > 0) newest = m; });
    if (newest) {
      const g = groupById(newest.gid);
      if (g && (!Number(g.last_ts) || Number(newest.ts) >= Number(g.last_ts))) {
        g.preview = previewText(newest); g.last_ts = newest.ts;
      }
    }
    renderGroups();
    scheduleUnreadSync();      // 断线补齐动的可能是角标口径之外的库内消息：顺手校准
    if (!opts.silent) toast(`连接恢复，已补齐 ${fresh.length} 条消息`);
  }

  // 补抓/同步还可能把消息插进「已经显示的窗口内部」：页面先加载了第 1、3 条，
  // 同步把第 2 条补进库 —— 只查「第 3 条之后」永远看不到它。这里重新拉一遍当前
  // 窗口（最新 N 条），按 (ts,id) 归并补洞，并保持视口位置。
  let windowResyncing = false;
  async function resyncWindow() {
    // 单条窗口没有「区间」可补（更早的都是历史，滚动到位再加载）
    if (S.mode !== "live" || !S.current || S.items.length < 2 || windowResyncing) return 0;
    const scope0 = scopeQS();
    windowResyncing = true;
    const endLoading = mgTrackLoading(S.mergeGids, true);
    try {
      // 范围按「窗口最早一条的位置」定，而不是「列表条数」：
      // 用条数去拉最新 N 条，一旦有人在窗口开头补进了消息，窗口整体上移，
      // 最早那几条就被挤出查询范围。
      // /api/messages 只有 before 游标，所以从「最新已加载」往回翻，
      // 一直翻到覆盖窗口最早一条为止；上限按窗口大小 + 余量保护请求数。
      const newest = S.items[S.items.length - 1];
      const oldest = S.items[0];
      const maxTs = Number(newest.ts || 0), maxId = Number(newest.id || 0);
      const minTs = Number(oldest.ts || 0), minId = Number(oldest.id || 0);
      if (!maxTs || !minTs) return 0;
      const MAX = Math.min(2000, Math.max(200, S.items.length + 120));
      const fetched = [];
      let beforeTs = maxTs, beforeId = maxId;
      while (fetched.length < MAX) {
        const lim = Math.min(300, MAX - fetched.length);
        const d = await api(`/api/messages?${scope0}&before_ts=${beforeTs}&before_id=${beforeId}&limit=${lim}`);
        if (scopeQS() !== scope0 || S.mode !== "live") return 0;
        const raw = d.items || [];
        if (!raw.length) break;
        fetched.push(...raw);
        const first = raw[0];
        const nt = Number(first.ts || 0), ni = Number(first.id || 0);
        if (!nt || (nt === beforeTs && ni === beforeId)) break;    // 游标没推进
        beforeTs = nt; beforeId = ni;
        if (nt < minTs || (nt === minTs && ni <= minId)) break;     // 已翻到窗口最早一条
        if (raw.length < lim) break;
      }
      const seenFresh = new Set();
      const fresh = fetched.filter((m) => {
        const ts = Number(m.ts || 0);
        if (ts < minTs || ts > maxTs) return false;    // 只看窗口区间，别把更早的历史灌进来
        const k = String(m.mid);
        if (S.mids.has(k) || seenFresh.has(k)) return false;
        seenFresh.add(k); return true;
      });
      if (!fresh.length) return 0;
      fresh.forEach((m) => S.mids.add(String(m.mid)));
      S.items = S.items.concat(fresh).sort(cmpTsId);
      renderKeepPosition();
      return fresh.length;
    } catch (e) { return 0; }
    finally { endLoading(); windowResyncing = false; }
  }

  // 补抓（启动/重连/手动同步）只写库，不经过实时推送 → 主动把当前视图补上。
  // 空列表时整页重载（首次安装的典型场景）；已有列表只追加更新的消息，不动滚动位置。
  let syncReloadTimer = null;
  // 顺序校正：历史批次若走过尾部追加（旧版本/其它入口），补抓事件到达时按 (ts,id) 重排一次。
  // 顺序本来就对时不动 DOM。
  function normalizeLiveOrder() {
    const items = S.items || [];
    for (let i = 1; i < items.length; i++) {
      if (cmpTsId(items[i - 1], items[i]) > 0) {
        S.items = dedupeByMid(items).sort(cmpTsId);
        renderKeepPosition();
        return true;
      }
    }
    return false;
  }
  function refreshAfterSync(gid, n) {
    if (bootPhase) return;          // 首次恢复落点还没完成：别用后台补抓的重载把它顶掉
    if (S.mode !== "live" || !n) return;
    const inView = S.merge ? S.mergeGids.includes(Number(gid))
                           : Number(gid) === Number(S.current);
    if (!inView) return;
    if (syncReloadTimer) clearTimeout(syncReloadTimer);
    const run = (tries) => {
      syncReloadTimer = null;
      // 首屏加载还在进行时 selectGroup/gapSync 都会直接返回，等它结束再补
      if (S.loading && tries < 8) {
        syncReloadTimer = setTimeout(() => run(tries + 1), 300);
        return;
      }
      // 判据看「屏幕上有没有消息」，不看 S.items.length：首次回填的推送可能一条都没到
      // （页面在补抓完成后才连上），也可能消息都在 S.items 里、列表却还停在空状态上。
      const rendered = S.merge
        ? !!listEl.querySelector(".mg-col .msg, .mg-col .msg-system")
        : !!listEl.querySelector(".msg, .msg-system");
      const hasVisible = S.items.some((m) => !blkDropped(m));
      if (!S.items.length || (!rendered && hasVisible)) {
        if (S.merge) selectMerge({ force: true, reason: "auto" });
        else selectGroup(S.current, { force: true, reason: "auto" });
      } else {
        // gapSync 只追加「末尾之后」的消息；补抓也可能把消息插进窗口内部，
        // 所以再对一次当前窗口（见 resyncWindow）
        gapSync({ silent: true }).then(() => resyncWindow()).then(() => {
          normalizeLiveOrder();   // 历史上被尾部追加错的老消息：补抓完成后重排一次
          refreshEmptyState();    // 列表与空状态对齐（全被黑名单隐藏时保留对应提示）
        });
      }
    };
    syncReloadTimer = setTimeout(() => run(0), 120);
  }

  // 已读水位推进后按「这次真正读过几条」递减徽标：不能直接清零 ——
  // 只读了 2 条里的第 1 条时，剩下的 1 条仍然是未读（实测徽标会被误清零）。
  function applyUnreadRead(gid, readCount) {
    const g = groupById(gid);
    if (!g) return;
    g.unread = Math.max(0, Number(g.unread || 0) - Math.max(0, Number(readCount || 0)));
    unreadBump(gid);     // 刚读过：作废在途校准，避免旧数字把角标顶回去
    renderGroups();
    syncPill();
  }
  // read 事件只带 ts：只有读到该群当前最新一条时才能把角标清零。
  // 合并视图里 doMarkRead 会对另一个群也发已读，服务端回推的 read 事件如果一律清零，
  // 就会把“只读到中间、下面还有未读”的群整个清空（另一群因为 gid === S.current 走本地递减，反而不清）。
  function readEventClearsBadge(g, ts) {
    if (!g) return false;
    const last = Number(g.last_ts) || 0;
    return last <= 0 || Number(ts) >= last;
  }

  // 自动同步提示文案（partial 不能看起来像「补齐了」；抽成纯函数便于回归测试）
  function syncToastText(ev) {
    if (!ev || !ev.new) return "";
    return ev.status === "partial"
      ? `已自动补齐 ${ev.new} 条，更早的还没补完（点 ⟳ 继续）`
      : `已自动补齐 ${ev.new} 条消息`;
  }
  // 把新消息并进某个缓存（按 mid 去重）。单群/合并视图共用，避免“切过去少消息”。
  // 含更早历史的批次要按 (ts,id) 插到正确位置：缓存是「切回去直接渲染」的数据源，
  // 在缓存里排错顺序，切回群就会看到老消息排在新消息后面。
  function cacheAppend(key, items) {
    const c = S.groupCache[key];
    if (!c || !items || !items.length) return 0;
    if (!c.mids) c.mids = new Set((c.items || []).map((m) => String(m.mid)));
    const fresh = items.filter((m) => m && m.mid != null && !c.mids.has(String(m.mid)));
    if (!fresh.length) return 0;
    fresh.forEach((m) => c.mids.add(String(m.mid)));
    const tail = c.items.length ? c.items[c.items.length - 1] : null;
    const late = !!tail && fresh.some((m) => cmpTsId(m, tail) < 0);
    if (late) c.items = dedupeByMid(c.items.concat(fresh)).sort(cmpTsId);
    else c.items.push(...fresh);
    if (c.items.length > 360) {
      c.senders ||= boundedCache(512);
      fresh.forEach(m=>shareMessageStrings(m,c.senders));
    }
    c.pending = (c.pending || 0) + fresh.length;
    return fresh.length;
  }
  function handleEvent(ev) {
    if (ev.type === "sync_pending" || ev.type === "hello") {
      mgPendingSync = new Set((ev.gids || ev.status?.sync_pending || []).map(Number));
      mgPaintLoading();
      if (ev.type === "sync_pending") return;
    }
    if (ev.type === "hello") {
      setLive(ev.status);
      if (ev.instance) {
        if (S.instance && ev.instance !== S.instance) {
          // 服务重启过：监控群/发送配置可能已经变了（旧页不能继续往已移除的群发）
          reloadBootstrap({ soft: true }).catch(() => {});
        } else {
          S.instance = ev.instance;
        }
      }
      return;
    }
    if (ev.type === "status") { setLive(ev.status);
      if (ev.status && ev.status.just_connected) toast("实时通道已连接");
      return; }
    if (ev.type === "read") {
      // 别的群被标已读：只有确实读到最新一条才清角标。
      // 合并视图中另一群可能只读到视口内的一条，下面还有未读；这里不能 setBadge(0)。
      if (ev.gid !== S.current) {
        const g = groupById(ev.gid);
        if (readEventClearsBadge(g, ev.ts)) setBadge(ev.gid, 0);
      }
      return;
    }
    if (ev.type === "sync") {
      const tip = ev.auto ? syncToastText(ev) : "";
      if (tip) toast(tip, ev.status === "partial" ? 5200 : 3000);
      // 补抓/启动回补可能把更早的历史写进库：引用反查结果（尤其"未找到"）作废，
      // 并重新解析当前视口里的引用（清缓存同时会作废在途请求，见 clearQuoteCache）。
      if (ev.new) { clearQuoteCache(); setTimeout(scheduleQuoteResolve, 400); }
      refreshAfterSync(ev.gid, ev.new);
      return;
    }
    if (ev.type === "history_task") {
      queueHistoryPage(ev.task);
      HIST.tasksSig = "";
      const d = $("settings-dialog");
      if (histCap() && d && d.open && S.stTab === "history") histLoadTasks();
      return;
    }
    if (ev.type === "file_ready") {
      const waiting = m => m.file && !m.file.local && String(m.mid) === ev.mid;
      if (S.items.some(waiting) || Object.values(S.groupCache).some(c => c?.items?.some(waiting))) {
        refreshAttachment(ev.mid).catch(() => {});
      }
      return;
    }
    if (ev.type === "attitude") {
      // 校验 gid/mid、更新内存（当前列表 + 各群缓存）后再改 DOM；空数组=清除
      applyAttitudeUpdate(ev, { live: true });
      return;
    }
    if (ev.type === "messages") {
      const gid = Number(ev.gid);
      // 撤回通知到达：默认「防撤回」开启 → 保留原文并打「已撤回」标记（写回 S.items 与各群缓存）；
      // 关闭防撤回时 → 被撤回的原消息原位变为「某某某撤回了一条消息」并整表重建（独占的撤回通知胶囊不重复显示）。
      const antiRecall = presentEnh("antiRecall");
      let recallDirty = false;
      (ev.items || []).forEach((m) => {
        if (m && m.kind === "recall" && Array.isArray(m.recall_mids)) {
          m.recall_mids.forEach((mid) => {
            // 撤回人用后端给的 recall_by：缺 recall_text 的推送不署名
            //（from_uid 可能是收件人自己），此时只写「已被撤回」。
            const who = m.recall_by || "";
            if (antiRecall) {
              markRecalledNode(String(mid), who);
              markRecalledData(String(mid), who);
            } else if (markRecalledData(String(mid), who)) {
              recallDirty = true;
            }
          });
        }
      });
      if (!antiRecall && recallDirty && typeof blkRerender === "function") blkRerender();
      // 按 mid 去重：S.mids 是已上屏集合，同一批里也可能出现重复（补抓与实时推送撞车）
      const seen = new Set();
      const items = (ev.items || []).filter((m) => {
        if (!m || m.mid == null) return false;
        const k = String(m.mid);
        if (S.mids.has(k) || seen.has(k)) return false;
        if (!antiRecall && m.kind === "recall" && Array.isArray(m.recall_mids)
            && m.recall_mids.some((mid) => recallOriginalPresent(mid))) {
          // 原文已原位变成系统提示：这条独立的撤回通知不再单独上屏
          S.mids.add(k);
          return false;
        }
        seen.add(k);
        return true;
      });
      if (!items.length) return;
      // 实时文件消息先入库后下载：先占位「文件接收中…」，下载完成自动补真实文件名
      items.forEach((m) => {
        if (m.kind === "file" && m.file) { m._live = true; watchFileMessage(m); }
      });
      // 批内也按 (ts,id) 升序：首次回填每批是从旧到新，但不依赖上游顺序
      items.sort(cmpTsId);
      const g = groupById(gid);
      if (g && items.length) {
        const lastNew = items[items.length - 1];
        if (!Number(g.last_ts) || Number(lastNew.ts) >= Number(g.last_ts)) {
          g.preview = previewText(lastNew);
          g.last_ts = lastNew.ts;
        }
      }
      const inView = S.merge ? S.mergeGids.includes(gid) : (gid === Number(S.current));
      // 首屏还在加载：先暂存，等首屏响应回来按 mid 合并（否则会被覆盖/永久去重）
      if (inView && S.loading && S.loadBuf && S.loadBuf.gen === viewGen) {
        items.forEach((m) => { S.mids.add(String(m.mid)); S.loadBuf.items.push(m); });
        return;
      }
      if (inView && S.mode === "live") {
        items.forEach((m) => S.mids.add(String(m.mid)));
        pinUntil = 0;   // 新消息一到就结束“初始贴底窗口”：此后视图只跟随用户，不自动上顶
        const stick = autoFollowOn() && (bootPin || (!S.userAwayBottom && nearBottom()));   // 不在底部就不滚动，避免正在阅读时被拉走
        // 只决定「插到哪里」；浮标/通知仍按原来的未读、跟读、通知规则走
        const tailNodes = mergeLiveItems(items, stick);
        if (stick) { scrollToBottom(!bootPin); scheduleMarkRead(); }
        else {
          pillAdd(items, tailNodes);
          // 角标是胶囊数字的来源，当前群也要跟着涨（否则停在历史里时胶囊纹丝不动）
          const gU = groupById(gid);
          const addU = items.filter((m) => isUnreadMsg(m)).length;
          if (gU && addU) setBadge(gid, (Number(gU.unread) || 0) + addU);
        }
        if (document.hidden && S.notif) notifyNew(items, gid);
        if (g) renderGroups();      // 最新消息时间变了：左侧群列表按活跃度重排
      } else {
        // 非当前群：消息并入该群缓存（切回时直接可见）+ 更新徽标。
        // 只把「真正未读」（时间晚于该群水位）的条数加进角标：断线补齐推来的历史消息
        // 时间早于水位，加进去会把角标（以及胶囊）虚增。
        cacheAppend(gid, items);
        if (g) {
          const addU = items.filter((m) => isUnreadMsg(m)).length;
          if (addU) setBadge(gid, (Number(g.unread) || 0) + addU);
        }
        if (document.hidden && S.notif) notifyNew(items, gid);
        renderGroups();
      }
      // 不管当前在哪个视图，把新消息同步进相关缓存：
      //   合并范围里的群 → 一定并进合并缓存（否则「先看单群、再进合并」会漏消息）；
      //   在合并视图里 → 同时并进各单群缓存。
      // mf 按 mid 去重，重复调用不会重复计数。
      if (S.mergeGids.includes(gid)) cacheAppend("merge", items);
      if (S.merge && S.mergeGids.includes(gid)) cacheAppend(gid, items);
    }
  }

  // ── 分群提醒规则（桌面通知的过滤条件）────────────────────
  // 只影响系统通知；未读、徽标、实时上屏都不受影响。
  // 规则结构：{mode:"all"|"selected", follow, followed:[{id,name}], mention, admins, keyword, keywords:[], redpacket}
  function nfNormalize(raw) {
    const r = (raw && typeof raw === "object") ? raw : {};
    const followed = Array.isArray(r.followed) ? r.followed.map((x) => {
      if (x && typeof x === "object") return { id: Number(x.id) || 0, name: String(x.name || "") };
      return { id: Number(x) || 0, name: "" };
    }).filter((x) => x.id) : [];
    return {
      mode: r.mode === "selected" ? "selected" : "all",
      follow: !!r.follow,
      followed,
      mention: !!r.mention,
      admins: !!r.admins,
      guest: !!r.guest,
      keyword: !!r.keyword,
      keywords: Array.isArray(r.keywords)
        ? [...new Set(r.keywords.map((x) => String(x || "").trim()).filter(Boolean))].slice(0, 20) : [],
      redpacket: !!r.redpacket,
    };
  }
  function notifRuleFor(gid) {
    return nfNormalize((S.notifRules || {})[String(gid)]);
  }
  function nfRuleSummary(rule) {
    if (!rule || rule.mode === "all") return "全部消息";
    const parts = [];
    if (rule.follow && rule.followed.length) parts.push("关注的人");
    if (rule.mention) parts.push("@我");
    if (rule.admins) parts.push("群主/管理员");
    if (rule.guest) parts.push("特邀嘉宾");
    if (rule.keyword && rule.keywords.length) parts.push("关键字");
    if (rule.redpacket) parts.push("红包");
    return parts.length ? parts.join("、") : "本群不提醒";
  }
  function nfRoleIds(gid) {
    const g = groupById(gid) || {};
    let adm = (S.admins && S.admins[String(gid)]) || g.admins || [];
    if (typeof adm === "string") { try { adm = JSON.parse(adm); } catch (e) { adm = []; } }
    if (!Array.isArray(adm)) adm = [];
    const ids = new Set(adm.map(Number).filter(Boolean));
    const owner = Number((S.owners && S.owners[String(gid)]) || g.owner_id || 0);
    if (owner) ids.add(owner);
    return [...ids];
  }
  function nfGuestIds(gid) {
    const g = groupById(gid) || {};
    let gs = (S.guests && S.guests[String(gid)]) || g.guests || [];
    if (typeof gs === "string") { try { gs = JSON.parse(gs); } catch (e) { gs = []; } }
    if (!Array.isArray(gs)) gs = [];
    return [...new Set(gs.map(Number).filter(Boolean))];
  }
  function notifTextOf(m) {
    return String((m && (m.own_text || m.text || m.system_text)) || "");
  }
  function notifMentionsMe(m) {
    const me = String((S.send || {}).own_name || "").trim();
    if (!me) return false;
    const hay = notifTextOf(m).toLowerCase();
    const needle = ("@" + me).toLowerCase();
    let from = 0;
    while (true) {
      const idx = hay.indexOf(needle, from);
      if (idx < 0) return false;
      const after = hay.charAt(idx + needle.length);
      // 名字后面不能再接名字字符，避免 @张三 命中 @张三丰
      if (!after || !/[a-z0-9_\u4e00-\u9fa5.-]/.test(after)) return true;
      from = idx + 1;
    }
  }
  function notifMatch(m, gid, rule) {
    if (!m) return false;
    if (m.kind === "system" || m.kind === "recall") return false;   // 系统胶囊不弹桌面通知
    const ownUid = Number((S.send || {}).own_uid || 0);
    const sid = Number(m.sender_id || 0);
    if (ownUid && sid === ownUid) return false;                     // 自己发的（多端同步）不提醒
    if (rule.mode === "all") return true;
    if (rule.follow && sid && rule.followed.some((x) => Number(x.id) === sid)) return true;
    if (rule.mention && notifMentionsMe(m)) return true;
    if (rule.admins && sid && nfRoleIds(gid).includes(sid)) return true;
    if (rule.guest && sid && nfGuestIds(gid).includes(sid)) return true;
    if (rule.keyword && rule.keywords.length) {
      const t = notifTextOf(m).toLowerCase();
      if (rule.keywords.some((k) => k && t.includes(k.toLowerCase()))) return true;
    }
    if (rule.redpacket && m.kind === "redpacket") return true;
    return false;
  }

  function notifyNew(items, gid) {
    if (!S.notif || typeof Notification === "undefined" || Notification.permission !== "granted") return;
    const rule = notifRuleFor(gid);
    const hits = (items || []).filter((m) => !blkDropped(m) && notifMatch(m, gid, rule));
    if (!hits.length) return;
    const g = groupById(gid);
    const m = hits[hits.length - 1];
    const extra = hits.length > 1 ? `（另有 ${hits.length - 1} 条）` : "";
    try {
      const n = new Notification(`${g ? g.name : "微博群聊"} · ${m.sender_name || ""}`, {
        body: (previewText(m) || "").slice(0, 110) + extra,
        tag: `${gid}:${m.mid}`,
        silent: false,
      });
      n.onclick = () => { window.focus(); notifyJumpTo(gid, m.mid); };
    } catch (e) {}
  }

  // 桌面通知点击：把那条消息滚进视口并闪一下。
  // 目标不在当前视图（未加载 / 被折叠前就找不到）→ false，由调用方决定要不要加载上下文。
  function revealNotifyTarget(mid) {
    releaseLineHold(false);                // 通知跳转优先：撤掉线居中锚
    const node = pillReveal(mid);          // 精简/防诈折叠的消息先就地展开
    if (!node) return false;
    // 黑名单里的人发的：点通知就是要看这条，胶囊/精简/折叠都就地展开
    if (node.classList.contains("prc-compact")) S.presentOpen.add("pf:compact:" + String(node.dataset.mid));
    if (node.classList.contains("prc-capsule")) S.presentOpen.add("pf:cap:" + String(node.dataset.mid));
    if (node.classList.contains("prc-fold") && node.dataset.pfKey) S.presentOpen.add(String(node.dataset.pfKey));
    if (node.classList.contains("prc-fold") || node.classList.contains("prc-capsule")) applyCompaction();
    pinUntil = 0;                          // 关掉“图片继续撑高就贴底”，否则会被拉回最新
    bootPinEnd();
    scrollToMsg(node, { top: true });      // 顶部对齐：剩下没读的还在下面，不会吊在屏幕中间
    node.classList.add("flash");
    setTimeout(() => node.classList.remove("flash"), 1900);
    pillRefresh();
    scheduleMarkRead();
    return true;
  }

  // 桌面通知点击的完整跳转：
  //   1. 已在该群实时视图 → 就地定位；
  //   2. 当前是合并时间线、且通知的群就在合并范围里 → 留在合并视图里定位（不切单群）；
  //   3. 其他情况 → 切到该群（切群路径里按 revealMid 定位，不走“第一条未读”）；
  //   4. 消息不在已加载窗口（老通知 / 刚启动）→ contextJump 加载上下文兜底。
  async function notifyJumpTo(gid, mid) {
    const g = Number(gid);
    const m = String(mid == null ? "" : mid);
    if (!g || !m) return;
    // 历史翻页等加载中：先等它结束，否则这次导航会被 takeOverJumpNav 静默丢弃；
    // 在途的引用跳转例外——用户点了通知就该抢占它。
    for (let i = 0; i < 12 && S.loading && !jumpPending; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    const inMergeScope = (S.mergeGids || []).some((x) => Number(x) === g);
    if (S.merge && S.mode === "live" && inMergeScope) {
      if (!revealNotifyTarget(m)) await contextJump(g, m, { reason: "user" });
      return;
    }
    if (!S.merge && S.mode === "live" && Number(S.current) === g) {
      if (!revealNotifyTarget(m)) await contextJump(g, m, { reason: "user" });
      return;
    }
    await selectGroup(g, { revealMid: m });
    // 缓存/首屏路径已经把定位排进 rAF 或 bootReveal；节点不在这一页才去加载上下文
    if (!pillNode(m)) await contextJump(g, m, { reason: "user" });
  }

  // ── 上下文 / 日期跳转 ──────────────────────────────────
  function showBanner(text) {
    $("context-text").textContent = text;
    $("context-banner").classList.remove("hidden");
  }
  function hideBanner() { $("context-banner").classList.add("hidden"); }
  $("context-exit").addEventListener("click", () => {
    // 主动「回到最新」：跳过阅读位置恢复，直接贴最新（下次保存会把位置更新到底部）
    if (S.merge) selectMerge({ force: true, toLatest: true });
    else selectGroup(S.current, { force: true, toLatest: true });
  });

  let stabRAF = null, stabWheelAbort = null;
  function scrollToMsg(el, opts = {}) {
    // jump-stabilize 是历史类名（早期用来临时关闭 content-visibility，现已移除该 CSS）；
    // 保留它是为了给 scrollToMsg 一个可识别的“跳转中”状态。真正保证落点稳定的是下面
    // 1.4s 的锚定循环：每帧把目标钉在固定视口位置，抵消上方图片/折叠引起的后期高度漂移。
    // opts.top=true：目标贴到视口顶部（吸顶区下面），用于“跳到第一条未读”；默认居中。
    listEl.classList.add("jump-stabilize");
    cancelScrollPin();               // 跳转接管滚动：旧的贴底收敛链立刻作废
    if (stabRAF) cancelAnimationFrame(stabRAF);
    if (stabWheelAbort) stabWheelAbort();
    try { el.scrollIntoView({ block: "center" }); } catch (e) {}
    const topAlign = !!opts.top;
    const gen = viewGen;          // 跳转期间的视图代次：返回/切群后立刻停止锚定，别把视口拽回去
    // 双栏顶部有吸顶区（8px padding + 群名条 32px + 每栏日期条），目标不能停在它们下面被盖住；
    // 高度实测而不是写死常量：字号/换行变了也能自己贴合。
    const topInset = () => {
      if (!S.merge) return 12;
      const hh = listEl.querySelector(".mg-head");
      const dd = listEl.querySelector(".mg-dsep");
      const pad = parseFloat(getComputedStyle(sc).paddingTop) || 0;
      return pad + (hh ? hh.offsetHeight : 32) + (dd ? dd.offsetHeight : 26) + 8;
    };
    const center = () => {
      // 用视口矩形计算（双栏等布局下 offsetTop 不可靠）
      const r = el.getBoundingClientRect(), sr = sc.getBoundingClientRect();
      const off = topAlign ? topInset() : Math.max(80, (sc.clientHeight - r.height) / 2);
      const top = sc.scrollTop + (r.top - sr.top) - off;
      sc.scrollTop = Math.max(0, Math.min(top, sc.scrollHeight - sc.clientHeight));
    };
    stabRAF = requestAnimationFrame(() => {
      if (gen !== viewGen || !el.isConnected) {
        listEl.classList.remove("jump-stabilize");
        stabWheelAbort = null;
        return;
      }
      center();
      const scTop = () => sc.getBoundingClientRect().top;
      let anchor = el.getBoundingClientRect().top - scTop();
      const t0 = performance.now();
      let aborted = false;
      const abort = () => { aborted = true; };
      sc.addEventListener("wheel", abort, { passive: true, once: true });
      sc.addEventListener("touchstart", abort, { passive: true, once: true });
      sc.addEventListener("keydown", abort, { once: true });
      stabWheelAbort = () => { aborted = true; };
      const tick = () => {
        if (aborted || gen !== viewGen) { listEl.classList.remove("jump-stabilize"); stabWheelAbort = null; return; }
        const cur = el.getBoundingClientRect().top - scTop();
        if (Math.abs(cur - anchor) > 1) sc.scrollTop += (cur - anchor);
        if (performance.now() - t0 < 1400) {
          stabRAF = requestAnimationFrame(tick);
        } else {
          listEl.classList.remove("jump-stabilize");
          stabWheelAbort = null;
        }
      };
      stabRAF = requestAnimationFrame(tick);
    });
  }

  // 加载提示胶囊：延迟 150ms 显示（快请求不闪），保留旧内容避免白屏
  let ctxLoadTimer = null;
  function showCtxLoading(text) {
    clearTimeout(ctxLoadTimer);
    ctxLoadTimer = setTimeout(() => {
      const el2 = $("ctx-loading");
      if (!el2) return;
      if (text) el2.textContent = text;
      el2.classList.remove("hidden");
    }, 150);
  }
  function hideCtxLoading() {
    clearTimeout(ctxLoadTimer);
    const el2 = $("ctx-loading");
    if (el2) el2.classList.add("hidden");
  }

  async function contextJump(gid, mid, opts = {}) {
    const reason = opts.reason || "user";
    if (!takeOverJumpNav(reason === "user")) return false;
    if (reason === "user") clearJumpStack();     // 用户主动跳转：作废旧返回链
    const gen = ++viewGen;
    const merge0 = !!S.merge;                    // 请求期间的视图范围以发起时为准
    saveViewState();
    clearSeenRead();                             // 手动跳上下文：不把「上次看到这里」带进别人的窗口
    bootPinEnd();
    S.loading = true;
    showCtxLoading("正在加载上下文…");
    try {
      const scope = merge0 ? `gids=${S.mergeGids.join(",")}` : `gid=${gid}`;
      const d = await api(`/api/around?${scope}&mid=${encodeURIComponent(mid)}&before=40&after=40`);
      if (gen !== viewGen) return false;                       // 期间用户切走了：整批丢弃
      if (!d.items.length) { toast("未找到该消息"); return false; }   // 失败不改视图状态
      S.current = Number(gid);
      S.mode = "context";
      S.merge = merge0;
      updateChatHeader();
      await preloadImageDims(d.items);     // 上下文窗口里也可能有图片
      if (gen !== viewGen) return false;
      d.items.forEach((m) => { if (String(m.mid) === String(mid)) m._target = true; });
      S.items = d.items; S.mids = new Set(d.items.map((m) => String(m.mid)));
      S.hasMore = true;
      S.remoteAtEnd = false;      // 日历跳转：新窗口重新允许向服务器上翻
      if (S.merge) mgUpReset(true);
      S.hasMoreDown = true;
      renderAll(d.items);
      updateLoadTop();
      updateLoadBottom();
      const target = listEl.querySelector(".msg.target, .msg-system.target");
      if (target && target.classList.contains("compact-hidden")) {
        // 目标在折叠组里：自动展开该组，保证能滚动定位
        let probe = target;
        while (probe.previousElementSibling
               && probe.previousElementSibling.classList
               && probe.previousElementSibling.classList.contains("msg")
               && probe.previousElementSibling.dataset.compact === "greet") {
          probe = probe.previousElementSibling;
        }
        S.compactOpen.add(String(probe.dataset.mid));
        applyCompaction();
      }
      if (target && target.classList.contains("notice-hidden")) {
        S.noticeReveal.add(String(target.dataset.mid));
        applyCompaction();
      }
      if (target && target.classList.contains("prc-collapsed") && target.dataset.pfKey) {
        S.presentOpen.add(String(target.dataset.pfKey));
        applyCompaction();
      }
      if (target && target.classList.contains("prc-compact")) {
        S.presentOpen.add("pf:compact:" + String(target.dataset.mid));
        applyCompaction();
      }
      if (target && target.classList.contains("prc-capsule")) {
        S.presentOpen.add("pf:cap:" + String(target.dataset.mid));
        applyCompaction();
      }
      if (target) scrollToMsg(target);
      showBanner("正在查看历史上下文");
      return true;
    } catch (e) { toast("跳转失败：" + e.message); return false; }
    finally {
      hideCtxLoading();
      if (gen === viewGen) S.loading = false;   // 被用户导航抢占时不要动新的加载标志
      flushPendingNav();                        // 跳转期间点了别的群：加载结束后再切
    }
  }

  // ── 引用原文定位 / 跳转 / 返回 ────────────────────────────
  //
  // 返回栈里的"帧"是来源视图的轻量快照（消息对象复用、数组复制一份），
  // 这样后续追加/重渲染不会改到原窗口。返回时按快照恢复，不借用切群逻辑——
  // 否则会被"打开群定位到第一条未读"的规则带离原位。

  const Q_RES_CACHE = boundedCache(2048);     // qid -> {v: origin|null, at: 时间戳}
  const Q_RES_PROMISES = new Map();  // qid -> Promise
  // qid -> 引用层对象（m.quote 里的一层）。解析到的作者写回对象，
  // 下次整表重建（切群/跳日期）首屏就能直接带上作者，不用等 300ms 再插一行。
  const Q_OBJ_BY_QID = new Map();
  const Q_OBJ_MAX = 4000;
  function rememberQuoteObj(qid, q) {
    if (!qid || !q) return;
    Q_OBJ_BY_QID.set(qid, q);
    if (Q_OBJ_BY_QID.size > Q_OBJ_MAX) {
      let n = Math.ceil(Q_OBJ_MAX / 4);
      for (const k of Q_OBJ_BY_QID.keys()) { if (n-- <= 0) break; Q_OBJ_BY_QID.delete(k); }
    }
  }
  const Q_NEG_TTL = 10 * 60 * 1000;  // "未找到"10 分钟后重试（覆盖外部回补）
  let qResTimer = null;
  let qResEpoch = 0;                 // 清缓存代次：迟到的解析结果不得写回新缓存

  // 用户主动导航 vs 在途引用跳转：导航优先。返回 true = 可以继续这次导航。
  function takeOverJumpNav(isUser) {
    if (!S.loading) return true;
    if (!isUser || !jumpPending) return false;
    jumpEpoch++; viewGen++;
    S.loading = false;       // 交接：在途跳转会在 gen 校验处丢弃结果，不再碰这个标志
    jumpPending = false;
    return true;
  }

  const JUMP_MAX = 8;                // 返回栈上限（帧）
  let jumpBusy = false;              // 解析/跳转进行中（双击去重）
  let jumpPending = false;           // 引用跳转整体进行中（用户导航可以优先中断它）
  let jumpEpoch = 0;                 // 用户主动导航时 +1：作废在途的跳转

  function qItemFromBtn(btn) {
    return {
      qid: btn.dataset.qid || "",
      text: btn.dataset.qtext || "",          // 已经按码点截到 300，别再 slice（UTF-16 会拆 emoji）
      ts: Number(btn.dataset.qts || 0),
      gid: Number(btn.dataset.qgid || 0),
      exclude_mid: btn.dataset.qsrc || "",
      qlen: Number(btn.dataset.qlen || 0),
      ell: btn.dataset.qell === "1" ? 1 : 0,
      full: btn.dataset.qfull || "",
    };
  }

  function qCacheGet(qid) {
    const e = Q_RES_CACHE.get(qid);
    if (!e) return undefined;
    if (!e.v && Date.now() - e.at > Q_NEG_TTL) { Q_RES_CACHE.delete(qid); return undefined; }
    return e.v;
  }
  function qCacheSet(qid, v) { Q_RES_CACHE.set(qid, { v: v, at: Date.now() }); }

  function clearQuoteCache() {
    // 数据版本变了（同步/补抓）：结果与在途请求一起作废，防止迟到结果写回旧缓存。
    Q_RES_CACHE.clear();
    Q_RES_PROMISES.clear();
    qResEpoch++;
  }

  function resolveQuoteBatch(items) {
    if (!items.length) return Promise.resolve({});
    return fetch("/api/quote_resolve", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gid: items[0].gid, items }),
    }).then((r) => r.json()).then((d) => d.results || {}).catch(() => null);
    // null = 请求失败（区别于服务端返回的空结果），失败时不写缓存
  }

  function resolveQuoteOne(btn) {
    const it = qItemFromBtn(btn);
    if (!it.qid || !it.text.trim()) return Promise.resolve(null);
    const cached = qCacheGet(it.qid);
    if (cached !== undefined) return Promise.resolve(cached);
    if (Q_RES_PROMISES.has(it.qid)) return Q_RES_PROMISES.get(it.qid);
    const ep = qResEpoch;
    const p = resolveQuoteBatch([it]).then((res) => {
      Q_RES_PROMISES.delete(it.qid);
      if (res === null) return null;
      const o = res[it.qid] || null;
      if (o && o.error) return null;          // 数据库异常 ≠ 未找到：不缓存，稍后重试
      if (ep === qResEpoch) { qCacheSet(it.qid, o); applyQuoteOrigin(it.qid, o); }
      return o;
    });
    Q_RES_PROMISES.set(it.qid, p);
    return p;
  }

  // 渲染后批量（分块）解析引用层级：补作者 + 标记跳转可达性。
  // 扫描 document 而不是 listEl —— 撤回存档气泡挂在 body 上，里面的引用也要解析。
  function scheduleQuoteResolve() {
    if (typeof presentOpt === "function" && presentOpt("quoteParse") !== "enhanced") return;
    if (qResTimer) clearTimeout(qResTimer);
    qResTimer = setTimeout(() => {
      qResTimer = null;
      const seen = new Set(); const cand = [];
      document.querySelectorAll(".q-jump").forEach((b) => {
        const pop = b.closest(".recall-pop");
        if (pop && pop.hidden) return;                        // 气泡关着：不必解析
        const it = qItemFromBtn(b);
        if (!it.qid || seen.has(it.qid)) return;
        seen.add(it.qid);
        if (Q_RES_PROMISES.has(it.qid)) return;               // 解析进行中 → 等待即可
        if (Q_RES_CACHE.has(it.qid)) {                        // 已有结果 → 重新套用到当前 DOM
          applyQuoteOrigin(it.qid, Q_RES_CACHE.get(it.qid).v);
          return;
        }
        cand.push(it);
      });
      if (!cand.length) return;
      // 视口中心附近的引用优先解析（用户先看到的先出结果）
      const cy = window.innerHeight / 2;
      cand.forEach((it) => {
        const blk = document.querySelector(`.quote-block[data-qid="${CSS.escape(it.qid)}"]`);
        const r = blk ? blk.getBoundingClientRect() : null;
        it._pri = r ? Math.abs((r.top + r.bottom) / 2 - cy) : 1e9;
      });
      cand.sort((a, b) => a._pri - b._pri);
      for (let i = 0; i < cand.length; i += 8) {
        const chunk = cand.slice(i, i + 8);
        const ep = qResEpoch;
        const p = resolveQuoteBatch(chunk);
        chunk.forEach((it) => {
          Q_RES_PROMISES.set(it.qid, p.then((res) => {
            Q_RES_PROMISES.delete(it.qid);
            if (res === null) return null;
            const o = res[it.qid] || null;
            if (o && o.error) return null;                    // 数据库异常：不缓存
            if (ep !== qResEpoch) return o;                   // 期间清过缓存：丢弃
            qCacheSet(it.qid, o);
            applyQuoteOrigin(it.qid, o);
            return o;
          }));
        });
      }
    }, 300);
  }

  function applyQuoteOrigin(qid, origin) {
    if (typeof presentOpt === "function" && presentOpt("quoteParse") !== "enhanced") return;
    // 解析结果写回引用层对象：下次 renderAll 直接渲染出作者，不再先空着再补。
    if (origin) {
      const qobj = Q_OBJ_BY_QID.get(qid);
      if (qobj && !qobj.author) {
        qobj.author = origin.sender_name || "未知";
        qobj.author_inferred = true;
      }
    }
    // 同一条消息可能同时出现在消息列表和撤回存档气泡里 → 两处都要套用
    let grew = false;
    document.querySelectorAll(`.quote-block[data-qid="${CSS.escape(qid)}"]`).forEach((block) => {
      const body = block.querySelector(":scope > .q-body");
      const btn = body ? body.querySelector(":scope > .q-jump") : null;
      if (btn) {
        btn.classList.toggle("q-jump-none", !origin);
        const peek = String(btn.dataset.qtext || "").replace(/\s+/g, " ").trim().slice(0, 16);
        if (!origin) btn.title = `未找到这一层的原消息：${peek}…`;
        else {
          const who = origin.sender_name ? origin.sender_name + " " : "";
          btn.title = `跳转到 ${who}的原消息：${peek}${(btn.dataset.qtext || "").length > 16 ? "…" : ""}`;
        }
      }
      if (!origin) return;
      block.classList.add("q-resolved");
      if (body && !body.querySelector(":scope > .q-author")) {
        const a = el("span", "q-author q-inferred");
        a.textContent = (origin.sender_name || "未知") + "：";
        a.title = "根据历史消息定位到的原消息作者";
        const t = body.querySelector(":scope > .q-text");
        body.insertBefore(a, t || body.firstChild);
        if (listEl.contains(block)) grew = true;
      }
    });
    // 作者行是异步补的：补上后消息可能多折一行，双栏账本已经按旧高度排好。
    // 不能只靠 ResizeObserver（页面在后台时它不回调，偏移会一直留着），这里显式重排。
    if (grew && S.merge && listEl.classList.contains("merged-cols")) scheduleMgSettle(160);
  }

  function applyCachedQuoteOrigins() {
    document.querySelectorAll(".q-jump").forEach((b) => {
      const qid = b.dataset.qid;
      if (!qid) return;
      const e = Q_RES_CACHE.get(qid);
      if (e) applyQuoteOrigin(qid, e.v);
    });
  }

  function flashNode(node) {
    if (!node) return;
    node.classList.add("flash");
    setTimeout(() => { if (node.isConnected) node.classList.remove("flash"); }, 1900);
  }

  // 来源视图快照：消息对象复用（不再变），数组复制一份（后续追加不影响原窗口）
  function captureView() {
    const scrollTop = sc.scrollTop;
    let anchorMid = null, anchorDelta = 0;
    // 与 restoreScroll 使用相同的视口坐标，双栏的 offsetParent 并非滚动容器。
    const box = sc.getBoundingClientRect();
    for (const col of scrollNodeColumns()) {
      const n = firstMessageBetween(col, box.top + 1, box.bottom, true);
      if (!n) continue;
      const r = n.getBoundingClientRect();
      if (r.height > 0 && r.bottom > box.top + 1 && r.top < box.bottom &&
          (!anchorMid || r.top - box.top < anchorDelta)) {
        anchorMid = n.dataset.mid;
        anchorDelta = r.top - box.top;
      }
    }
    return {
      items: S.items.slice(), mids: new Set(S.mids),
      hasMore: S.hasMore, hasMoreDown: S.hasMoreDown,
      scrollTop, anchorMid, anchorDelta, atBottom: nearBottom(),
      pending: pillCount, pendingMids: Array.from(pillPending),
    };
  }

  function captureSource(btn) {
    const v = captureView();
    const it = btn ? qItemFromBtn(btn) : { qid: "", exclude_mid: "" };
    const inPop = !!(btn && btn.closest && btn.closest(".recall-pop"));
    return Object.assign(v, {
      gid: Number(S.current) || 0, merge: !!S.merge, mode: S.mode,
      gen: viewGen, epoch: jumpEpoch,
      mid: String(it.exclude_mid || ""), qid: it.qid,
      // 从撤回存档气泡里点出去的：返回时要把气泡按原状态打开
      recall: (inPop && RCL.btn)
        ? { mids: String(RCL.btn.dataset.mids || ""), scrollTop: RCL.body ? RCL.body.scrollTop : 0 }
        : null,
    });
  }

  const JUMP_LOG = [];               // DEBUG: 返回栈操作轨迹（排查"返回没生效"）
  function jumpLog() {
    try {
      JUMP_LOG.push([Date.now() % 100000, ...arguments].join(" "));
      if (JUMP_LOG.length > 200) JUMP_LOG.shift();
    } catch (e) {}
  }

  function pushJumpFrame(src) {
    jumpLog("push", String(src && src.mid), "depth", S.jumpStack.length + 1);
    S.jumpStack.push(src);
    if (S.jumpStack.length > JUMP_MAX) S.jumpStack.splice(0, S.jumpStack.length - JUMP_MAX);
    updateJumpBack();
  }

  // 用户主动导航：作废返回链 + 在途跳转（jumpEpoch）
  function clearJumpStack() {
    jumpEpoch++;
    if (!S.jumpStack.length) { updateJumpBack(); return; }
    S.jumpStack.length = 0;
    updateJumpBack();
  }

  function updateJumpBack() {
    const el2 = $("jump-back");
    if (!el2) return;
    if (!S.jumpStack.length) { el2.classList.add("hidden"); return; }
    el2.classList.remove("hidden");
    const n = $("jump-back-n");
    if (n) n.textContent = S.jumpStack.length > 1 ? String(S.jumpStack.length) : "";
  }

  function focusQuoteBtn(qid) {
    if (!qid) return;
    setTimeout(() => {
      const b = document.querySelector(`.q-jump[data-qid="${CSS.escape(qid)}"]`);
      if (b) { try { b.focus({ preventScroll: true }); } catch (e) {} }
    }, 60);
  }

  async function reopenRecall(rec) {
    if (!rec || !rec.mids) return;
    const btn = document.querySelector(`.recall-btn[data-mids="${CSS.escape(rec.mids)}"]`);
    if (!btn) return;
    await openRecallPop(btn);
    if (RCL.body && rec.scrollTop) RCL.body.scrollTop = rec.scrollTop;
  }

  // 按快照恢复来源视图。成功返回 true。
  function restoreJumpFrame(j) {
    jumpLog("restore", String(j && j.mid), "items", j && j.items && j.items.length);
    if (!j || !j.items || !j.items.length) return false;
    viewGen++;
    bootPinEnd();
    hidePill();
    const key = j.merge ? "merge" : j.gid;
    const items = j.items.slice();
    const mids = new Set(j.mids);
    const fresh = [];
    if (j.mode === "live") {
      const mergeIn = (arr) => {
        if (!Array.isArray(arr)) return;
        arr.forEach((m) => {
          const mid = String(m.mid);
          if (!mid || mids.has(mid)) return;
          mids.add(mid); items.push(m); fresh.push(m);
        });
      };
      // ① 离开期间（在上下文里）到达的消息进了群缓存
      mergeIn(S.groupCache[key] && S.groupCache[key].items);
      // ② "就地跳转"期间视图一直是 live，新消息只进了当前 S.items（缓存没更新）。
      //    只并同一范围/同一群的，别把别的群/别的窗口塞进来。
      const sameScope = S.mode === "live" && !!S.merge === !!j.merge &&
                        (S.merge || Number(S.current) === Number(j.gid));
      if (sameScope) mergeIn(S.items);
    }
    S.merge = !!j.merge;
    if (!S.merge && j.gid) S.current = Number(j.gid);
    S.mode = j.mode === "context" ? "context" : "live";
    S.items = items;
    S.mids = mids;
    S.hasMore = j.hasMore !== false;
    if (S.merge) mgUpReset(S.hasMore); else S.mgMore = null;
    S.hasMoreDown = j.hasMoreDown !== false;
    S.userAwayBottom = !j.atBottom;
    S.restoring = false;
    updateChatHeader();
    renderGroups();
    if (S.mode === "live") hideBanner(); else showBanner("正在查看历史上下文");
    // 直接构建来源消息所在的窗口，避免先渲染列表开头再切到来源窗口。
    renderAll(items, j.anchorMid ? {mid:j.anchorMid, top:j.anchorDelta} : null);
    applyCachedQuoteOrigins();   // 作者行先补齐：否则 300ms 后插进来会把恢复好的视口顶走
    updateLoadTop();
    updateLoadBottom();
    restoreScroll({ scrollTop: j.scrollTop, anchorMid: j.anchorMid, anchorDelta: j.anchorDelta, quoteReturn:true });
    if (S.mode === "live") {
      // 浮标按"原来的待看 mid 集合"恢复（不能只按条数从末尾截，会漏掉更早的待看消息）
      const ps = new Set(j.pendingMids || []);
      if (ps.size) pillAdd(items.filter((m) => ps.has(String(m.mid))));
      else if (j.pending > 0 && items.length) pillAdd(items.slice(-j.pending));
      if (fresh.length) pillAdd(fresh);
      // 是否推进已读要看"恢复后是否真的在底部"，不能用跳转前的 atBottom：
      // 期间来的新消息会把列表撑高，视口其实停在它们上方。
      if (j.atBottom) setTimeout(() => { if (nearBottom()) scheduleMarkRead(); }, 80);
    }
    // 回到引处：闪一下来源消息，并尽量把焦点还给它的 ↩
    const srcNode = j.mid ? listEl.querySelector(`[data-mid="${CSS.escape(String(j.mid))}"]`) : null;
    flashNode(srcNode);
    focusQuoteBtn(j.qid);
    if (j.recall) setTimeout(() => { reopenRecall(j.recall); }, 80);
    return true;
  }

  async function jumpToQuote(btn) {
    if (S.loading || jumpBusy || jumpPending) return;
    jumpPending = true;
    try { await jumpToQuoteInner(btn); }
    finally { jumpPending = false; }
  }

  async function jumpToQuoteInner(btn) {
    const it = qItemFromBtn(btn);
    if (!it.text.trim()) { toast("引用内容为空，无法定位"); return; }
    // 来源信息必须在 await 之前固化：解析期间用户可能已经切群/清栈
    const src = captureSource(btn);
    let origin, ep0 = qResEpoch;
    for (let attempt = 0; attempt < 2; attempt++) {
      ep0 = qResEpoch;
      origin = qCacheGet(it.qid);
      if (origin === undefined) {
        jumpBusy = true;
        btn.classList.add("q-jump-loading");
        try { origin = await resolveQuoteOne(btn); }
        finally { jumpBusy = false; btn.classList.remove("q-jump-loading"); }
      }
      if (ep0 === qResEpoch) break;      // 期间没清缓存 → 结果可用
      origin = undefined;                // 清过（同步/补抓）：旧结果不可信，重新解析一次
    }
    if (ep0 !== qResEpoch) return;       // 仍未稳定：本次放弃，用户再点会重新解析
    if (src.gen !== viewGen || src.epoch !== jumpEpoch) return;   // 期间用户导航 → 作废
    if (!origin) { toast("未找到被引用的原消息（可能已撤回或不在本群）"); return; }

    // 原消息已经在本窗口：就地跳，保持当前实时/上下文模式，但照样压返回记录
    mountMid(origin.mid);
    let node = listEl.querySelector(`[data-mid="${CSS.escape(String(origin.mid))}"]`);
    if (node && !node.getClientRects().length) {
      node = pillReveal(String(origin.mid)) || node;   // 折叠/防诈隐藏 → 先展开再定位
    }
    if (node) {
      // 用户主动就地跳到历史消息（没有切 viewGen）：作废在途发送/上传完成后的
      // 自动贴底和「返回实时」，否则刚跳过去的阅读位置会被拉走。只动 readGen，
      // 不碰 viewGen/jumpEpoch，在途加载与引用返回栈不受影响。
      readGen++;
      const r = node.getBoundingClientRect(), sr = sc.getBoundingClientRect();
      const dy = (r.top + r.bottom) / 2 - (sr.top + sr.bottom) / 2;
      const visible = r.top >= sr.top + 8 && r.bottom <= sr.bottom - 8;
      if (!visible || Math.abs(dy) > 80 || src.recall) {
        pushJumpFrame(src);
        scrollToMsg(node);
      }
      flashNode(node);
      if (src.recall) closeRecallPop();
      scheduleQuoteResolve();
      return;
    }

    const ok = await contextJump(origin.gid || it.gid, origin.mid, { reason: "jump" });
    if (!ok) return;                    // 失败不压栈：视图保持原样
    if (src.recall) closeRecallPop();
    pushJumpFrame(src);                 // 成功加载并定位之后才提交返回记录
    updateJumpBack();
  }

  async function jumpBack() {
    jumpLog("back-enter", "depth", S.jumpStack.length, "loading", S.loading, "busy", jumpBusy, "pending", jumpPending);
    if (S.loading || jumpBusy) return;
    const j = S.jumpStack[S.jumpStack.length - 1];   // peek：失败时保留记录可重试
    if (!j) return;
    jumpBusy = true;
    try {
      let ok = restoreJumpFrame(j);
      if (!ok) {
        // 快照异常（极老帧/空快照）→ 退回加载路径；失败则不 pop
        ok = await contextJump(j.gid, j.mid, { reason: "jump" });
      }
      if (!ok) { jumpLog("back-fail"); toast("返回失败，可再点一次重试"); return; }
      S.jumpStack.pop();
      jumpLog("back-pop", "depth", S.jumpStack.length);
      updateJumpBack();
    } finally { jumpBusy = false; }
  }

  // 引用跳转按钮统一在 document 上委托：消息列表和撤回存档气泡共用一套逻辑，
  // 一次点击只触发一次导航（jumpBusy 兜住双击/连点）。
  document.addEventListener("click", (e) => {
    const jb = e.target.closest && e.target.closest(".q-jump");
    if (!jb) return;
    e.preventDefault(); e.stopPropagation();
    jumpToQuote(jb);
  });

  $("jump-back").addEventListener("click", () => { jumpBack(); });

  // 调试钩子（排查引用解析状态）
  window.__wcd = window.__wcd || {};
  window.__wcd.qres = Q_RES_CACHE;
  window.__wcd.qprm = Q_RES_PROMISES;
  window.__wcd.clearQuotes = clearQuoteCache;
  window.__wcd.jumpStack = () => S.jumpStack;
  window.__wcd.jumpBack = jumpBack;
  window.__wcd.jumpQuote = (qid) => {
    const b = document.querySelector(`.q-jump[data-qid="${CSS.escape(qid)}"]`);
    if (b) jumpToQuote(b);
    return !!b;
  };
  window.__wcd.jumpLog = JUMP_LOG;
  window.__wcd.navLog = NAV_LOG;
  window.__wcd.notifyJump = (gid, mid) => notifyJumpTo(gid, mid);   // DEBUG：模拟点击桌面通知
  window.__wcd.attitudePicker = (gid, mid) => attPickerOpen(null, gid, mid);  // DEBUG：打开表态面板
  window.__wcd.attitudeSend = attitudeSend;                                   // DEBUG：直接表态
  window.__wcd.mn = () => ({ open: MN.open, loaded: MN.loaded, busy: MN.busy,
    active: MN.active, start: MN.start, q: MN.q, items: MN.items.map((m) => m.name) });  // DEBUG：@ 联想状态
  window.__wcd.profileUid = weiboProfileUid;                                  // DEBUG：主页链接 → uid
  window.__wcd.blacklist = () => S.blacklist;                       // DEBUG：本群黑名单（本机）
  window.__wcd.blkRefresh = () => refreshBlockMasks();
  window.__wcd.jumpState = () => ({ depth: S.jumpStack.length, busy: jumpBusy, epoch: jumpEpoch,
    top: S.jumpStack.length ? { gid: S.jumpStack[S.jumpStack.length - 1].gid,
      mid: S.jumpStack[S.jumpStack.length - 1].mid,
      mode: S.jumpStack[S.jumpStack.length - 1].mode,
      merge: S.jumpStack[S.jumpStack.length - 1].merge,
      items: S.jumpStack[S.jumpStack.length - 1].items.length,
      recall: !!S.jumpStack[S.jumpStack.length - 1].recall } : null });
  window.__wcd.schedule = scheduleQuoteResolve;
  window.__wcd.gapSync = gapSync;
  window.__wcd.merge = () => selectMerge();
  window.__wcd.select = (g) => selectGroup(g, { force: true });
  window.__wcd.goto = (g) => selectGroup(g);              // DEBUG: 走缓存恢复路径切群（不强制重载）
  window.__wcd.state = () => S;
  // DEBUG: 视图级设置（左侧显示 / 合并选择）——浏览器回归测试用
  window.__wcd.view = {
    state: () => ({
      hidden: [...S.hiddenGids],
      merge: S.mergeGids.slice(),
      visible: visibleGroups().map((g) => Number(g.gid)),
    }),
    list: () => lgOpen(),
    merge: () => mgsOpen(),
  };
  window.__wcd.event = handleEvent;                          // DEBUG: 模拟 WS 事件（测试用）
  window.__wcd.ctx = (gid, mid) => contextJump(gid, mid);   // DEBUG: 跳到某条消息的上下文
  window.__wcd.lbgal = () => lbGal;                          // DEBUG: 灯箱图集状态
  window.__wcd.pillAdd = pillAdd;                            // DEBUG: 新消息浮标（模拟收到新消息）
  window.__wcd.follow = () => S.follow;                      // DEBUG: 自动跟读开关状态
  window.__wcd.bootPin = () => bootPin;                       // DEBUG: 首屏贴底标志
  window.__wcd.scrollLog = SCROLL_LOG;                        // DEBUG: scrollToBottom 调用记录
  window.__wcd.setFollow = (v) => { if (!!v !== !!S.follow) $("btn-follow").click(); return S.follow; };
  window.__wcd.pillRefresh = pillRefresh;                    // DEBUG: 浮标按阅读进度重算
  window.__wcd.latestBtnUpdate = latestBtnUpdate;            // DEBUG: 立即刷新「回到最新」按钮
  window.__wcd.pillDbg = () => ({ pending: pillPending.size, cached: pillNodes.size, passes: pillPassN,
                                  count: pillCount, hold: pillHold ? pillHold.n : null,
                                  remaining: pillHold ? pillHold.remaining : null,
                                  moved: pillHold ? pillHold.moved : null,
                                  passed: pillHold ? pillHold.passed.size : null,
                                  total: pillUnreadTotal() });  // DEBUG: 胶囊节点缓存状态
  window.__wcd.pillPending = pillPending;                    // DEBUG: 待读新消息集合
  window.__wcd.lineDbg = () => ({ hold: lineHold, guard: lineGuard, sendingRead: S.sendingRead, mode: S.mode });
  window.__wcd.pillJumpFirst = jumpToFirstUnread;            // DEBUG: 跳到第一条未读
  window.__wcd.pillOldest = pillOldest;                      // DEBUG: 当前最早的一条未读
  window.__wcd.emojiRefresh = refreshEmojiDom;               // DEBUG: 表情映射回填
  window.__wcd.emojiLoad = loadEmotions;                     // DEBUG: 拉取表情映射
  window.__wcd.aiSession = () => aiSession;                  // DEBUG: AI 解读会话状态
  window.__wcd.aiSel = () => aiSelInfo;                      // DEBUG: 当前划选信息
  window.__wcd.aiUpdate = updateAiTb;                        // DEBUG: 手动刷新选区按钮条
  window.__wcd.sticky = () => [...listEl.querySelectorAll(".msg-run")].map((r) => {   // DEBUG: 组内头像状态
    const a = runAvOf(r), b = a && a.getBoundingClientRect();
    const m = r.querySelector(".msg");
    return { on: !!(a && a.classList.contains("pinnable")), name: (m && m.dataset.sname) || "",
             mid: (m && m.dataset.mid) || "", x: b ? Math.round(b.left) : 0, y: b ? Math.round(b.top) : 0 };
  });
  window.__wcd.lbz = () => lbz;                              // DEBUG: 灯箱缩放状态
  window.__wcd.stickyUpdate = () => applyRunAv();            // DEBUG: 立即重算“哪些组要吸顶”
  window.__wcd.stickyRun = () => applyRunAv();               // DEBUG: 同上（同步）
  window.__wcd.renderMerge = () => { renderMergeCols(currentWindow()?.rows || S.items); return true; };   // DEBUG: 整表重渲染（验收对照）
  window.__wcd.regroup = () => mgRegroupAll();               // DEBUG: 按最终全局排序重算署名
  window.__wcd.mgFlags = () => Object.fromEntries(mgFirstFlags(S.items));        // DEBUG: 期望署名表
  window.__wcd.stickyPerf = () => ({ n: 0, p50: 0, p95: 0, max: 0 });   // DEBUG: 已无每帧成本
  window.__wcd.stickyGeo = () => ({ dirty: false,                // DEBUG: 需要吸顶的组
    cols: [listEl.querySelectorAll(".msg-run").length], pool: 0,
    mids: [[...listEl.querySelectorAll(".msg-run")].filter((r) => {
      const a = runAvOf(r); return a && a.classList.contains("pinnable");
    }).map((r) => { const m = r.querySelector(".msg"); return m ? (m.dataset.mid || "") : ""; })] });
  window.__wcd.mgStats = () => ({ settles: mgSettleN, promos: mgPromoN, relocates: mgRelocN, merged: S.merge });  // DEBUG
  window.__wcd.mgSettle = () => mgSettle();                    // DEBUG
  window.__wcd.mgSchedule = (ms) => scheduleMgSettle(ms);      // DEBUG
  window.__wcd.videoFsLock = lockVideoFsHost;                  // DEBUG：视频全屏占位回归（锁/还原承载容器高度）
  window.__wcd.videoFsUnlock = unlockVideoFsHost;              // DEBUG
  window.__wcd.videoFsLayoutLock = lockVideoFsLayout;          // DEBUG：全屏期间锁定消息列表宽度（防窗口变宽重排）
  window.__wcd.videoFsLayoutUnlock = unlockVideoFsLayout;      // DEBUG
  window.__wcd.syncRunHeads = syncRunHeads;                    // DEBUG: 头像/昵称挂到可见组首

  // ── 撤回存档：点击「查看被撤回的消息」弹出悬浮气泡 ─────────────
  // 旧实现把存档盒插进系统胶囊里，展开后整条消息变高、下方所有消息位置跟着跳。
  // 现在改成挂在 body 上的定位气泡：不进入消息流，不影响任何消息的高度/位置。
  const RCL = { el: null, card: null, body: null, btn: null, prevBtn: null, key: "", cache: new Map(), raf: 0 };

  function recallPopEnsure() {
    if (RCL.el && RCL.el.isConnected) return RCL.el;
    const pop = el("div", "recall-pop below");
    pop.hidden = true;
    pop.innerHTML = `<div class="rp-arrow"></div>` +
      `<div class="rp-card"><div class="rp-head"><span>被撤回的消息</span>` +
      `<button class="rp-x" type="button" title="关闭（Esc）">✕</button></div>` +
      `<div class="rp-body"></div></div>`;
    pop.addEventListener("click", (e) => { if (e.target.closest(".rp-x")) closeRecallPop(); });
    document.body.appendChild(pop);
    RCL.el = pop;
    RCL.card = pop.querySelector(".rp-card");
    RCL.body = pop.querySelector(".rp-body");
    return pop;
  }

  function recallPopPlace() {
    if (!RCL.el || RCL.el.hidden || !RCL.btn) return;
    const r = RCL.btn.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const cw = RCL.card.offsetWidth, ch = RCL.card.offsetHeight;
    let left = Math.min(Math.max(8, r.left - 12), Math.max(8, vw - cw - 8));
    let top = r.bottom + 10, above = false;
    if (top + ch > vh - 8 && r.top - ch - 10 >= 8) { top = r.top - ch - 10; above = true; }
    top = Math.min(Math.max(8, top), Math.max(8, vh - ch - 8));
    RCL.el.style.left = Math.round(left) + "px";
    RCL.el.style.top = Math.round(top) + "px";
    RCL.el.classList.toggle("above", above);
    RCL.el.classList.toggle("below", !above);
    const ax = Math.min(Math.max(16, r.left + r.width / 2 - left), Math.max(16, cw - 16));
    RCL.el.querySelector(".rp-arrow").style.left = Math.round(ax) + "px";
  }

  function recallPopOnScroll() {
    if (!RCL.el || RCL.el.hidden) return;
    cancelAnimationFrame(RCL.raf);
    RCL.raf = requestAnimationFrame(() => {
      if (!RCL.btn || !RCL.btn.isConnected) { closeRecallPop(); return; }
      const r = RCL.btn.getBoundingClientRect();
      const scR = sc.getBoundingClientRect();
      if (r.bottom < scR.top + 4 || r.top > scR.bottom - 4) { closeRecallPop(); return; }   // 锚点滚出视野
      recallPopPlace();
    });
  }

  function closeRecallPop() {
    if (!RCL.el || RCL.el.hidden) return;
    RCL.el.hidden = true;
    if (RCL.prevBtn) RCL.prevBtn.classList.remove("on");
    RCL.btn = null; RCL.prevBtn = null; RCL.key = "";
  }

  function renderRecallArchive(items) {
    const box = el("div", "recall-archive in-pop");   // 保留 .recall-archive：灯箱按它划"图集圈"
    if (!items.length) {
      box.textContent = "本地存档中没有找到这条消息（可能是归档开始前发出）";
      return box;
    }
    items.forEach((mm) => {
      const it = el("div", "ra-item");
      const hd = el("div", "ra-head");
      hd.innerHTML = `<b>${esc(mm.sender_name || "未知")}</b><span class="ra-time">${esc(fullTimeSec(mm.ts))}</span>`;
      it.appendChild(hd);
      const tx = String(mm.own_text != null && mm.own_text !== "" ? mm.own_text : (mm.text || "")).trim();
      if (mm.quote) {
        // 被撤原消息本身是引用消息：按引用结构渲染（引用块 + 正文）
        const bd = el("div", "ra-text");
        bd.innerHTML = quoteHtml(mm.quote, 0, mm) +
          (tx && String(mm.own_text || "").trim() ? `<div class="ra-own">${richText(String(mm.own_text).trim())}</div>` : "");
        it.appendChild(bd);
        scheduleQuoteResolve();
      } else if (tx) {
        const bd = el("div", "ra-text");
        bd.innerHTML = richText(tx);
        it.appendChild(bd);
      }
      if (mm.images && mm.images.length) {
        const g = el("div", "ra-imgs");
        mm.images.forEach((u) => {
          const img = el("img", "ra-img");
          img.src = u; img.loading = "lazy"; img.alt = "[图片]";
          img.addEventListener("click", () => openImageWithLoader(u, null, img));
          g.appendChild(img);
        });
        it.appendChild(g);
      }
      box.appendChild(it);
    });
    return box;
  }

  async function openRecallPop(btn) {
    const mids = String(btn.dataset.mids || "").split(",").filter(Boolean);
    if (!mids.length) return;
    const key = mids.join(",");
    if (RCL.btn === btn && RCL.el && !RCL.el.hidden) { closeRecallPop(); return; }   // 再点一次收起
    recallPopEnsure();
    if (RCL.prevBtn && RCL.prevBtn !== btn) RCL.prevBtn.classList.remove("on");
    RCL.btn = btn; RCL.prevBtn = btn; RCL.key = key;
    btn.classList.add("on");
    RCL.el.hidden = false;
    RCL.body.innerHTML = '<div class="rp-loading">正在读取存档…</div>';
    recallPopPlace();
    let items = RCL.cache.get(key);
    if (!items) {
      try {
        const d = await api(`/api/bymids?mids=${encodeURIComponent(key)}`);
        items = d.items || [];
        RCL.cache.set(key, items);
      } catch (err) {
        if (RCL.key === key) RCL.body.textContent = "读取失败：" + err.message;
        return;
      }
    }
    if (RCL.key !== key) return;      // 期间换了另一条 / 已关闭
    RCL.body.innerHTML = "";
    RCL.body.appendChild(renderRecallArchive(items));
    recallPopPlace();
  }

  listEl.addEventListener("click", (e) => {
    const rb = e.target.closest(".recall-btn");
    if (!rb) return;
    e.preventDefault(); e.stopPropagation();
    openRecallPop(rb);
  });

  // 悬停「引用」按钮：把被引用消息放进发送栏（分享挑选模式下按钮已隐藏）
  listEl.addEventListener("click", (e) => {
    const qb = e.target.closest && e.target.closest(".m-quote-btn");
    if (!qb) return;
    e.preventDefault(); e.stopPropagation();
    const node = qb.closest(".msg");
    const m = node ? msgOfNode(node) : null;
    if (m) startQuote(m); else toast("这条消息不在当前视图里");
  });

  // 悬停「同款」按钮：把这条表情原样再发一次（复用 pid，不收藏、不重新上传）
  listEl.addEventListener("click", (e) => {
    const sb = e.target.closest && e.target.closest(".m-sticker-btn");
    if (!sb) return;
    e.preventDefault(); e.stopPropagation();
    const node = sb.closest(".msg");
    const m = node ? msgOfNode(node) : null;
    if (m) cpStickerSendFromMessage(m); else toast("这条消息不在当前视图里");
  });

  // 悬停「撤回」按钮：撤自己发的消息（服务端按 mid 定位）。
  // 成功后先在本页乐观标记（不依赖 331 推送），推送到达时走同一套标记逻辑、幂等。
  listEl.addEventListener("click", (e) => {
    const rb = e.target.closest && e.target.closest(".m-recall-btn");
    if (!rb) return;
    e.preventDefault(); e.stopPropagation();
    const node = rb.closest(".msg");
    const m = node ? msgOfNode(node) : null;
    if (m) recallMessage(m, rb); else toast("这条消息不在当前视图里");
  });

  async function recallMessage(m, btn) {
    const gid = Number(m.gid) || Number(S.current) || 0;
    const mid = String(m.mid || "");
    if (!gid || !mid) return;
    if (!cpCanSendNow()) return;
    const own = String((S.send || {}).own_name || "").trim();
    const peek = String(m.own_text != null ? m.own_text : (m.text || ""))
      .trim().replace(/\s+/g, " ");
    // 微博网页版点了就撤、没有二次确认；这里加一道确认，避免误点
    if (!window.confirm(`撤回这条消息？\n${peek.slice(0, 40)}${peek.length > 40 ? "…" : ""}\n\n`
        + `群里会显示「${own ? own + " 撤回了一条消息" : "你撤回了一条消息"}」，本地仍保留原文。`)) return;
    if (btn) { btn.disabled = true; btn.classList.add("busy"); }
    try {
      const d = await api("/api/recall", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gid, mid, sess: String((S.send || {}).cred || "") }),
      });
      const who = String((d && d.recalled_by) || own);
      markRecalledData(mid, who);
      if (presentEnh("antiRecall")) markRecalledNode(mid, who);
      else if (typeof blkRerender === "function") blkRerender();
      // 标签打上后就别再留撤回入口（重渲染时 m.recalled=true 也不会再生成）
      const node = listEl.querySelector(`.msg[data-mid="${CSS.escape(mid)}"]`);
      if (node) node.querySelectorAll(".m-acts").forEach((x) => x.remove());
      toast("已撤回");
      scheduleSticky(0);
    } catch (e) {
      toast("撤回失败：" + (e.message || "未知错误"), 5200);
    } finally {
      if (btn) { btn.disabled = false; btn.classList.remove("busy"); }
    }
  }
  // ── 表态（取值固定：官方 attitude_config 的 25 项；点已有 chip = +1 / 取消）──
  // 官方网页版 Attitude 面板 = /webim/query_primary_info.json 的 attitude_config.attitudes
  // 过滤表情表；这里优先从 /api/attitudes 读，失败才用内置兜底（值一样）。
  const ATT_FALLBACK = [
    "太开心", "鼓掌", "嘻嘻", "哈哈", "抱一抱", "憧憬", "哇", "666", "求饶",
    "打call", "彩虹屁", "送花花", "爱慕", "期待", "点赞", "不愧是你", "yeah",
    "比耶", "努力", "来抱抱", "给你小心心", "心", "good", "干杯", "赞啊",
  ];
  const ATT = { gid: 0, mid: "", anchor: null, allow: [], loading: false, loaded: false };

  async function attLoadAllowed() {
    if (ATT.loaded || ATT.loading) return;
    ATT.loading = true;
    if (!ATT.allow.length) ATT.allow = ATT_FALLBACK.slice();   // 先立即可点，官方顺序回来再覆盖
    try {
      const d = await api("/api/attitudes");
      if (d && Array.isArray(d.items)) {
        const list = d.items.map((x) => String(x || "").trim()).filter(Boolean);
        if (list.length) ATT.allow = list;
      }
    } catch (e) { /* 旧后端/演示模式：走兜底 */ }
    ATT.loaded = true;
    ATT.loading = false;
  }

  function attPickerRender() {
    const grid = $("att-grid");
    if (!grid) return;
    if (!ATT.allow.length) {
      grid.innerHTML = '<div class="att-empty">正在读取表态表情…</div>';
      return;
    }
    grid.innerHTML = ATT.allow.map((n) => {
      const u = S.emoji["[" + n + "]"];
      if (!u) {
        return `<button type="button" class="att-item att-item-text" data-att="${esc(n)}"` +
          ` title="${esc(n)}">${esc(n)}</button>`;
      }
      return `<button type="button" class="att-item" data-att="${esc(n)}" title="${esc(n)}">` +
        `<img src="${esc("/api/proxy?u=" + encodeURIComponent(u))}" alt="${esc(n)}" loading="lazy"></button>`;
    }).join("");
  }
  function attPickerClose() {
    const p = $("att-picker");
    if (p) p.classList.add("hidden");
    ATT.gid = 0; ATT.mid = ""; ATT.anchor = null;
  }
  function attPickerOpen(anchor, gid, mid) {
    const p = $("att-picker");
    if (!p) return;
    ATT.gid = Number(gid) || 0;
    ATT.mid = String(mid || "");
    ATT.anchor = anchor || null;
    if (!ATT.allow.length) ATT.allow = ATT_FALLBACK.slice();
    attPickerRender();
    p.style.left = "0px"; p.style.top = "0px";
    p.classList.remove("hidden");
    const r = anchor ? anchor.getBoundingClientRect() : null;
    const w = p.offsetWidth || 240, ph = p.offsetHeight || 236;
    let left = r ? r.left : (window.innerWidth - w) / 2;
    let top = r ? r.bottom + 6 : (window.innerHeight - ph) / 2;
    if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
    if (top + ph > window.innerHeight - 8) {
      top = Math.max(8, (r ? r.top : window.innerHeight / 2) - ph - 6);
    }
    p.style.left = Math.round(left) + "px";
    p.style.top = Math.round(top) + "px";
    if (!ATT.loaded) {
      attLoadAllowed().then(() => {
        const box = $("att-picker");
        if (box && !box.classList.contains("hidden")) {
          attPickerRender();
        }
      });
    }
  }

  async function attitudeSend(gid, mid, name, type) {
    gid = Number(gid) || 0;
    mid = String(mid || "");
    name = String(name || "");
    if (!gid || !mid || !name) return;
    const typ = type === 2 ? 2 : 1;
    const key = attKey(gid, mid);
    // 发送前记基线：推送里的计数若已朝本次操作方向变化，就说明权威状态先到了。
    const m0 = (S.items || []).find((x) => x && Number(x.gid) === gid && String(x.mid) === mid);
    const baseArr = (m0 ? attitudeFor(m0) : (S.attOv.get(key) || []))
      .map((a) => ({ name: String(a.name || ""), count: Math.max(0, Number(a.count) || 0),
                     selected: Number(a.selected) === 1 ? 1 : 0 }));
    const baseHit = baseArr.find((a) => a.name === name);
    const wasSelected = !!((baseHit && baseHit.selected === 1) || attMineHas(gid, mid, name));
    if (!cpCanSendNow()) return;
    const op = { token: ++ATT_OP_SEQ, gid, mid, name, type: typ,
                 base: baseHit ? baseHit.count : 0, wasSelected, covered: false };
    let ops = ATT_OPS.get(key);
    if (!ops) { ops = []; ATT_OPS.set(key, ops); }
    ops.push(op);
    const dropOp = () => {
      const list = ATT_OPS.get(key);
      if (!list) return;
      const i = list.indexOf(op);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) ATT_OPS.delete(key);
    };
    try {
      await api("/api/attitude", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gid, mid, attitude: name, type: typ,
                               sess: String((S.send || {}).cred || "") }),
      });
    } catch (e) {
      dropOp();
      toast("表态失败：" + (e.message || "未知错误"), 4800);
      return;
    }
    dropOp();
    attMineSet(gid, mid, name, typ !== 2);
    // 权威推送已先到并反映了本次操作：保留推送计数，只补一下本会话选中态。
    if (op.covered) {
      updateAttitudeDom(gid, mid);
      return;
    }
    // HTTP 先返回：本地先 ±1；之后到达的 9999 权威推送会覆盖。
    const cur = (m0 ? attitudeFor(m0) : (S.attOv.get(key) || []))
      .map((a) => ({ name: String(a.name || ""), count: Number(a.count) || 0,
                     selected: Number(a.selected) || 0 }));
    const hit = cur.find((a) => a.name === name);
    if (typ === 2) {
      if (hit) {
        hit.count = Math.max(0, hit.count - 1);
        hit.selected = 0;
        if (!hit.count) cur.splice(cur.indexOf(hit), 1);
      }
    } else if (hit) {
      hit.count += 1;
      hit.selected = 1;
    } else {
      cur.push({ name, count: 1, selected: 1 });
    }
    applyAttitudeUpdate({ gid, mid, attitudes: cur }, { local: true });
  }

  // 点表态 chip：自己的那项 → 取消；其它 → +1。点悬停「表态」→ 打开表情选择面板。
  listEl.addEventListener("click", (e) => {
    const chip = e.target.closest && e.target.closest(".att-chip");
    if (chip) {
      e.preventDefault(); e.stopPropagation();
      attitudeSend(Number(chip.dataset.gid), String(chip.dataset.mid || ""),
                   String(chip.dataset.att || ""),
                   chip.classList.contains("sel") ? 2 : 1);
      return;
    }
    const ab = e.target.closest && e.target.closest(".m-att-btn");
    if (!ab) return;
    e.preventDefault(); e.stopPropagation();
    const node = ab.closest(".msg");
    const m = node ? msgOfNode(node) : null;
    if (!m) { toast("这条消息不在当前视图里"); return; }
    attPickerOpen(ab, m.gid, m.mid);
  });
  (function bindAttPicker() {
    const grid = $("att-grid");
    if (grid) {
      grid.addEventListener("click", (e) => {
        const b = e.target.closest && e.target.closest(".att-item");
        if (!b) return;
        e.preventDefault();
        const gid = ATT.gid, mid = ATT.mid;
        attPickerClose();
        attitudeSend(gid, mid, b.dataset.att, 1);
      });
    }
    document.addEventListener("mousedown", (e) => {
      const p = $("att-picker");
      if (!p || p.classList.contains("hidden")) return;
      if (p.contains(e.target) || (ATT.anchor && ATT.anchor.contains(e.target))) return;
      attPickerClose();
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      const p = $("att-picker");
      if (p && !p.classList.contains("hidden")) attPickerClose();
    }, true);
  })();

  // 关气泡：点外面 / Esc / 锚点滚出视野
  document.addEventListener("mousedown", (e) => {
    if (!RCL.el || RCL.el.hidden) return;
    if (RCL.el.contains(e.target) || (RCL.btn && RCL.btn.contains(e.target))) return;
    closeRecallPop();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !RCL.el || RCL.el.hidden) return;
    // 灯箱开着时 Esc 先关灯箱（灯箱 z-index 更高，视觉上在气泡上方）
    if (document.getElementById("lightbox") && !document.getElementById("lightbox").hidden) return;
    closeRecallPop();
  });
  sc.addEventListener("scroll", recallPopOnScroll, { passive: true });
  window.addEventListener("resize", () => { if (RCL.el && !RCL.el.hidden) recallPopPlace(); });

  async function jumpToDate(date) {
    if (!date || !S.current) return;
    if (!takeOverJumpNav(true)) { pendingNav = { date }; return; }
    clearJumpStack();                 // 用户主动跳日期：作废返回链
    viewGen++;
    saveViewState();
    clearSeenRead();                  // 日期跳转不是当前阅读位置：不画「上次看到这里」
    S.loading = true;
    showCtxLoading("正在加载该日期…");
    const merge0 = !!S.merge;
    try {
      const d = await api(`/api/day?${scopeQS()}&date=${date}&limit=500`);
      S.mode = "context"; S.merge = merge0;
      if (!d.items.length) {
        // 这一天没有消息：清空列表和双向分页状态，否则旧游标还会从原会话
        // 翻出更早的记录，和「这一天没有消息」同时出现。
        S.items = []; S.mids = new Set();
        S.hasMore = false; S.hasMoreDown = false;
        if (S.merge) mgUpReset(false);
        S.ctxRestore = false; S.mode = "context";
        renderAll([]);
        updateLoadTop();
        updateLoadBottom();
        showBanner(date + " · 无消息");
        return;
      }
      S.items = d.items; S.mids = new Set(d.items.map((m) => String(m.mid)));
      S.hasMore = true;
      S.remoteAtEnd = false;      // 日历跳转：新窗口重新允许向服务器上翻
      if (S.merge) mgUpReset(true);
      S.hasMoreDown = true;
      renderAll(d.items);
      updateLoadTop();
      updateLoadBottom();
      requestAnimationFrame(() => { sc.scrollTop = 0; });
      showBanner(`${date} · 共 ${d.total} 条（从当天开始显示）`);
    } catch (err) { toast("加载失败：" + err.message); }
    finally { hideCtxLoading(); S.loading = false; flushPendingNav(); }
  }

  $("date-jump").addEventListener("change", (e) => { jumpToDate(e.target.value); });

  // 切群 / 切合并范围：右侧面板立即换成新范围的数据（不能留着上一个群的成员/统计）
  function panelScopeChanged() {
    if (!S.panel) return;
    if (S.merge && (S.panel === "members" || S.panel === "stats")) {
      closePanel();
      toast("合并视图不支持成员/统计面板，已关闭；请进入单个群查看", 4200);
      return;
    }
    if (S.panel === "members") {
      const b = $("member-list");
      if (b) b.innerHTML = '<div class="muted" style="padding:12px">正在加载成员…</div>';
      loadMembers();
    } else if (S.panel === "stats") {
      const t = $("st-total");
      if (t) t.textContent = "…";
      loadStats();
    }
  }

  // ── 右侧面板 ───────────────────────────────────────────
  // 窄屏（≤860px）：右栏参与布局（CSS 里不再绝对定位），打开时**自动折叠左栏**，
  // 让「左栏 + 对话 + 右栏」在窄窗口里也放得下；关闭右栏后恢复用户原来的左栏状态。
  const NARROW_MQ = window.matchMedia("(max-width: 860px)");
  let sideAuto = false;      // 这次折叠是「窄屏 + 右栏」自动做的，不是用户点的
  let sideManual = false;    // 用户在窄屏里主动展开过左栏（本轮不再强行折叠）
  function syncNarrowSidebar() {
    if (!NARROW_MQ.matches || $("panel").classList.contains("hidden")) {
      if (sideAuto) { sideAuto = false; applySidebar(); }
      return;
    }
    if (sideManual || $("app").classList.contains("side-collapsed")) return;
    sideAuto = true;
    $("app").classList.add("side-collapsed");
    $("side-collapse").classList.add("hidden");
    $("side-expand").classList.remove("hidden");
    scheduleSticky(60);
  }
  if (NARROW_MQ.addEventListener) {
    NARROW_MQ.addEventListener("change", syncNarrowSidebar);
  } else if (NARROW_MQ.addListener) {
    NARROW_MQ.addListener(syncNarrowSidebar);     // 旧浏览器
  }
  function openPanel(name) {
    if (S.merge && (name === "members" || name === "stats")) {
      toast("合并模式下暂不支持成员/统计面板，请先进入单个群");
      return;
    }
    S.panel = name;
    $("panel").classList.remove("hidden");
    ["search", "members", "stats", "profiles", "ai"].forEach((n) => {
      $("panel-" + n).classList.toggle("hidden", n !== name);
    });
    $("panel-title").textContent = { search: "搜索消息", members: "群成员", stats: "群统计", profiles: "人物档案", ai: "AI 解读" }[name];
    $("btn-search").classList.toggle("active", name === "search");
    $("btn-members").classList.toggle("active", name === "members");
    $("btn-stats").classList.toggle("active", name === "stats");
    $("btn-profiles").classList.toggle("active", name === "profiles");
    $("btn-ai").classList.toggle("active", name === "ai");
    if (name === "search") {
      loadSenders(); loadFacets();
      setTimeout(() => $("s-q").focus(), 60);
    }
    if (name === "members") loadMembers();
    if (name === "stats") loadStats();
    if (name === "profiles") pfOpenList();
    if (name === "ai") { if (aiSession) renderAiPanel(); else renderAiEmpty(); }
    syncNarrowSidebar();
  }
  function closePanel() {
    S.panel = null;
    $("panel").classList.add("hidden");
    ["btn-search", "btn-members", "btn-stats", "btn-profiles", "btn-ai"].forEach((b) => $(b).classList.remove("active"));
    sideManual = false;
    syncNarrowSidebar();
  }
  $("panel-close").addEventListener("click", closePanel);

  // 右栏宽度：拖动左边缘调整，双击恢复默认；记住在 localStorage。
  (function bindPanelResize() {
    const panel = $("panel"), rz = $("panel-resizer");
    if (!panel || !rz) return;
    const KEY = "wcd.panelw", DEF = 340;
    const maxW = () => Math.max(320, Math.min(820, Math.round(window.innerWidth * 0.62)));
    const apply = (w, save) => {
      const v = Math.max(300, Math.min(maxW(), Math.round(w)));
      document.documentElement.style.setProperty("--panel-w", v + "px");
      if (save) localStorage.setItem(KEY, String(v));
      return v;
    };
    const saved = parseInt(localStorage.getItem(KEY) || "", 10);
    if (saved) apply(saved, false);
    let dragging = false;
    rz.addEventListener("pointerdown", (e) => {
      dragging = true;
      rz.classList.add("dragging");
      rz.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    rz.addEventListener("pointermove", (e) => {
      if (dragging) apply(window.innerWidth - e.clientX, false);
    });
    const end = () => {
      if (!dragging) return;
      dragging = false;
      rz.classList.remove("dragging");
      const cur = parseInt(getComputedStyle(document.documentElement).getPropertyValue("--panel-w")) || DEF;
      localStorage.setItem(KEY, String(cur));
    };
    rz.addEventListener("pointerup", end);
    rz.addEventListener("pointercancel", end);
    rz.addEventListener("dblclick", () => apply(DEF, true));
    window.addEventListener("resize", () => {
      const cur = parseInt(localStorage.getItem(KEY) || String(DEF), 10);
      apply(Math.min(cur, maxW()), false);
    });
  })();
  $("btn-search").addEventListener("click", () => S.panel === "search" ? closePanel() : openPanel("search"));
  $("btn-members").addEventListener("click", () => S.panel === "members" ? closePanel() : openPanel("members"));
  $("btn-stats").addEventListener("click", () => S.panel === "stats" ? closePanel() : openPanel("stats"));
  $("btn-profiles").addEventListener("click", () => S.panel === "profiles" ? closePanel() : openPanel("profiles"));

  // 搜索 · 成员选择器
  // 原来是个 <select>：只能从固定名单里挑、不能输入、也不显示 UID。
  // 现在改成可输入的 combobox：输入即过滤（名字片段或 UID 数字都行），
  // 每项右侧显示 UID；选中后才写入隐藏域 s-sender（值仍是 sender_id，搜索逻辑不变）。
  // 数据来自后端 group_senders 汇总表，全量几百到一千多人，毫秒级返回。
  const _sendersCache = {};          // gid -> [{sender_id, name, count}]

  function senderList() { return _sendersCache[String(S.current || "")] || []; }

  function renderSenderMenu(filterText) {
    const menu = $("s-sender-menu");
    if (!menu) return;
    const q = String(filterText || "").trim().toLowerCase();
    const items = senderList();
    const hit = (q
      ? items.filter((s) => String(s.name || "").toLowerCase().includes(q)
                        || String(s.sender_id).includes(q))
      : items).slice(0, 300);
    let html = `<div class="combo-item" data-v="" data-label="全部成员"><span>全部成员</span><i class="uid">不限</i></div>`;
    if (hit.length) {
      html += hit.map((s) =>
        `<div class="combo-item" data-v="${s.sender_id}" data-label="${esc(s.name || s.sender_id)}">` +
        `<span>${esc(s.name || "(无名字)")}</span><i class="uid">${s.sender_id}</i></div>`).join("");
    } else if (q) {
      html += `<div class="combo-item empty">没有匹配的成员</div>`;
    }
    menu.innerHTML = html;
    menu.hidden = false;
    menu.classList.remove("hidden");   // 初始 HTML 带 .hidden，只改属性不够（.hidden 是 !important）
  }

  function pickSender(value, label, opts) {
    $("s-sender").value = value || "";
    // 「全部成员」= 不限成员：可见值和隐藏值一起清空（旧实现留下 visible="全部成员"，
    // 回车后还会被当成昵称去查，提示「没有找到成员「全部成员」」）。
    $("s-sender-input").value = value ? (label || "") : "";
    $("s-sender-menu").hidden = true;
    $("s-sender-menu").classList.add("hidden");
    // 选了人但没输关键词时，直接按人筛选（保持原来的交互）
    if ((!opts || opts.search !== false) && value && !$("s-q").value.trim()) {
      S.searchCursor = null; runSearch(false);
    }
  }

  async function loadSenders() {
    const gid = String(S.current || "");
    if (!gid || gid === "merge") return;
    if (_sendersCache[gid]) return;
    const inp = $("s-sender-input");
    if (!inp) return;
    inp.placeholder = "正在加载成员…";
    inp.disabled = true;
    try {
      const d = await api(`/api/senders?gid=${S.current}`);
      _sendersCache[gid] = d.items || [];
      inp.placeholder = `全部成员（${_sendersCache[gid].length} 人，可输入名字或 UID）`;
    } catch (e) {
      inp.placeholder = "成员加载失败，可直接输入名字搜索";
    } finally {
      inp.disabled = false;
    }
  }

  (function bindSenderCombo() {
    const inp = $("s-sender-input");
    const menu = $("s-sender-menu");
    if (!inp || !menu) return;
    inp.addEventListener("focus", () => {
      loadSenders().then(() => {
        // 已经选定了某人时，聚焦仍然显示全量，方便改选
        renderSenderMenu("");
        inp.select();
      });
    });
    inp.addEventListener("input", () => {
      // 手打内容不再对应任何已选成员，先清掉隐藏值，避免拿旧 ID 搜索
      $("s-sender").value = "";
      renderSenderMenu(inp.value);
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { menu.hidden = true; inp.blur(); return; }
      if (e.key === "Enter") {
        const items = [...menu.querySelectorAll(".combo-item:not(.empty)")];
        const q = inp.value.trim();
        // 有输入时优先选命中的成员，不能默认选中第一项「全部成员」
        const hit = q ? items.find((it) => it.dataset.v) : items[0];
        if (hit && !menu.hidden) { e.preventDefault(); pickSender(hit.dataset.v, hit.dataset.label); }
      }
    });
    menu.addEventListener("mousedown", (e) => {
      const it = e.target.closest(".combo-item:not(.empty)");
      if (!it) return;
      e.preventDefault();               // 防止 input 失焦导致菜单先消失
      pickSender(it.dataset.v, it.dataset.label);
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#sender-combo")) menu.hidden = true;
    });
  })();

  // 切群后空闲时预热，用户点开搜索就是瞬开
  function prefetchSenders(gid) {
    const key = String(gid || "");
    if (!key || key === "null" || key === "merge" || _sendersCache[key]) return;
    const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 300));
    idle(() => {
      if (_sendersCache[key]) return;
      api(`/api/senders?gid=${key}`)
        .then((d) => { _sendersCache[key] = d.items || []; })
        .catch(() => {});
    });
  }
  // 日期范围控件：空值时显示统一的「年/月/日」占位（原生占位随浏览器语言变，见 style.css）
  (function bindDatePlaceholders() {
    document.querySelectorAll(".date-box").forEach((box) => {
      const inp = box.querySelector("input[type=date]");
      if (!inp) return;
      const sync = () => box.classList.toggle("is-empty", !inp.value);
      inp.addEventListener("input", sync);
      inp.addEventListener("change", sync);
      sync();
    });
  })();
  // ── 搜索 · 高级筛选 ─────────────────────────────────────
  // DOM 是唯一状态源：chip 的 .on 就是选中，拼参数时现扫一遍。
  const S_MORE_KEY = "wcd.searchmore";
  function sChipsOn(sel) {
    return [...document.querySelectorAll(sel + " .s-chip.on")]
      .map((b) => b.dataset.kind || b.dataset.flag || b.dataset.hour);
  }
  function searchFilterState() {
    return {
      kinds: sChipsOn("#s-kinds"),
      flags: sChipsOn("#s-flags"),
      hours: sChipsOn("#s-hours"),
      ext: $("s-ext").value,
      domain: $("s-domain").value,
      platform: $("s-platform").value,
      exclude: ($("s-exclude").value || "").trim(),
    };
  }
  function hasAnyCond() {
    const f = searchFilterState();
    return !!($("s-q").value.trim() || $("s-sender").value
      || $("s-sender-input").value.trim()
      || $("s-from").value || $("s-to").value
      || f.kinds.length || f.flags.length || f.hours.length
      || f.ext || f.domain || f.platform || f.exclude);
  }
  function updateFilterBadge() {
    const f = searchFilterState();
    const n = f.flags.length + f.hours.length + (f.ext ? 1 : 0)
      + (f.domain ? 1 : 0) + (f.platform ? 1 : 0) + (f.exclude ? 1 : 0);
    $("s-more-badge").textContent = n;
    $("s-more-badge").classList.toggle("hidden", !n);
  }
  let _quickTimer = null;
  function scheduleSearch() {
    clearTimeout(_quickTimer);
    _quickTimer = setTimeout(() => {
      // 条件被清空也要跑一次：runSearch 会清掉旧结果，而不是把上一次筛选留在面板里。
      S.searchCursor = null;
      runSearch(false);
    }, 260);
  }
  function setMoreOpen(open) {
    $("s-more").classList.toggle("hidden", !open);
    $("s-more-btn").classList.toggle("open", open);
    localStorage.setItem(S_MORE_KEY, open ? "1" : "0");
  }
  function clearSearchFilters(keepQ) {
    document.querySelectorAll("#s-kinds .s-chip.on, #s-flags .s-chip.on, #s-hours .s-chip.on")
      .forEach((b) => b.classList.remove("on"));
    document.querySelectorAll(".s-mini.on").forEach((b) => b.classList.remove("on"));
    $("s-exclude").value = "";
    $("s-ext").value = "";
    $("s-domain").value = "";
    $("s-platform").value = "";
    $("s-from").value = "";
    $("s-to").value = "";
    $("s-sender").value = "";
    $("s-sender-input").value = "";
    if (!keepQ) $("s-q").value = "";
    syncDateBoxes();
    updateFilterBadge();
  }
  document.getElementById("s-kinds").addEventListener("click", (e) => {
    const b = e.target.closest(".s-chip");
    if (!b) return;
    b.classList.toggle("on");
    updateFilterBadge();
    scheduleSearch();
  });
  document.getElementById("s-flags").addEventListener("click", (e) => {
    const b = e.target.closest(".s-chip");
    if (!b) return;
    b.classList.toggle("on");
    updateFilterBadge();
    scheduleSearch();
  });
  document.getElementById("s-hours").addEventListener("click", (e) => {
    const b = e.target.closest(".s-chip");
    if (!b) return;
    b.classList.toggle("on");
    updateFilterBadge();
    scheduleSearch();
  });
  $("s-more-btn").addEventListener("click", () => {
    setMoreOpen($("s-more").classList.contains("hidden"));
  });
  $("s-clear").addEventListener("click", () => {
    clearSearchFilters(false);
    searchCancel();
  });
  $("s-exclude").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { S.searchCursor = null; runSearch(false); }
  });
  $("s-exclude").addEventListener("change", () => { updateFilterBadge(); });
  // 文件类型 / 链接域名 / 链接平台统一在下面（bindSearchFacets）绑定一次：
  // 这里再绑一次会让一次 change 触发两次完全相同的首屏查询。

  // 快捷时间：今天 / 近 N 天 / 今年
  function fmtDateInput(d) {
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  function syncDateBoxes() {
    document.querySelectorAll(".date-box").forEach((box) => {
      const inp = box.querySelector("input[type=date]");
      if (inp) box.classList.toggle("is-empty", !inp.value);
    });
  }
  document.querySelector(".s-quick").addEventListener("click", (e) => {
    const b = e.target.closest(".s-mini");
    if (!b) return;
    const wasOn = b.classList.contains("on");
    document.querySelectorAll(".s-mini.on").forEach((x) => x.classList.remove("on"));
    if (wasOn) {
      $("s-from").value = ""; $("s-to").value = "";
    } else {
      b.classList.add("on");
      const now = new Date();
      let from = new Date(now);
      if (b.dataset.quick === "today") {
        from.setHours(0, 0, 0, 0);
      } else if (b.dataset.quick === "year") {
        from = new Date(now.getFullYear(), 0, 1);
      } else {
        from.setDate(now.getDate() - Number(b.dataset.quick));
        from.setHours(0, 0, 0, 0);
      }
      $("s-from").value = fmtDateInput(from);
      $("s-to").value = fmtDateInput(now);
    }
    syncDateBoxes();
    scheduleSearch();
  });
  ["s-from", "s-to"].forEach((id) => {
    $(id).addEventListener("change", () => {
      document.querySelectorAll(".s-mini.on").forEach((x) => x.classList.remove("on"));
      scheduleSearch();
    });
  });

  // 下拉候选：文件类型 / 链接域名（打开面板时异步拉，不挡搜索）
  let _facetsFor = "";          // 最近一次成功加载的范围
  let _facetsLoading = "";      // 正在请求的范围（同一范围不重复发）
  let _facetsSeq = 0;           // 响应代次：A→B→A 时只有最后一次能上屏
  async function loadFacets(force = false) {
    const key = searchScopeKey();
    if (!force && (key === _facetsLoading || key === _facetsFor)) return;
    if (force) _facetsFor = "";   // 旧范围即使成功加载过，也不能短路新请求
    const seq = ++_facetsSeq;
    _facetsLoading = key;
    try {
      const qs = S.merge ? "gids=" + (S.mergeGids || []).join(",") : "gid=" + S.current;
      const d = await api("/api/search/facets?" + qs);
      // 迟到的 A 群响应不能覆盖 B 群；快速 A→B→A 时只有最后一次 A 生效。
      if (seq !== _facetsSeq || key !== searchScopeKey()) return;
      fillFacetSelect("s-ext", (d.exts || []).map((x) => [x.ext, x.ext, x.count]));
      fillFacetSelect("s-platform", (d.platforms || []).map((x) => [x.key, x.label, x.count]));
      fillFacetSelect("s-domain", (d.domains || []).map((x) => [x.host, x.host, x.count]));
      _facetsFor = key;
    } catch (e) {
      if (seq === _facetsSeq && key === searchScopeKey()) _facetsFor = "";
    } finally {
      if (seq === _facetsSeq) _facetsLoading = "";
    }
  }
  function fillFacetSelect(id, items) {
    const sel = $(id);
    const cur = sel.value;
    sel.innerHTML = '<option value="">全部</option>' + items.map(([v, label, n]) =>
      `<option value="${esc(v)}">${esc(label == null ? v : label)}${n == null ? "" : " · " + Number(n).toLocaleString()}</option>`).join("");
    if ([...sel.options].some((o) => o.value === cur)) sel.value = cur;
  }

  function resetFacetSelects() {
    // 范围切换的等待期不能保留上一群的域名/平台/扩展名：一旦用户立刻点搜索，
    // 旧值会被当成新群的筛选条件。三个下拉一起清空，只留「全部」。
    ["s-ext", "s-platform", "s-domain"].forEach((id) => {
      const sel = $(id);
      if (!sel) return;
      sel.innerHTML = '<option value="">全部</option>';
      sel.value = "";
    });
    updateFilterBadge();
  }

  function refreshFacetsForScope() {
    if (S.panel !== "search") return;
    resetFacetSelects();
    loadFacets(true);
  }
  // 恢复「更多筛选」的展开状态（默认收起，避免一打开就把结果挤下去）
  setMoreOpen(localStorage.getItem(S_MORE_KEY) === "1");
  updateFilterBadge();

  async function resolveSenderInput(seq, scope) {
    // 用户常见的用法是「只打名字、不点下拉、关键词留空」。这里把输入框里的
    // 名字/UID 解析成 sender_id：唯一命中直接用；多个命中弹出候选；没有命中给提示。
    //
    // 这个函数有 await loadSenders()：期间用户可能点「清空」、切群或改输入。
    // 所有会改 UI / 回填隐藏字段的动作前都必须确认：
    //   搜索代次没变、群聊范围没变、输入框里的文字仍是本次解析的原文。
    const inp = $("s-sender-input");
    const raw = (inp.value || "").trim();
    const sender0 = $("s-sender").value;
    const token = seq == null ? (S._searchSeq || 0) : seq;
    const scopeKey = scope || searchScopeKey();
    const stillValid = () => token === (S._searchSeq || 0)
      && scopeKey === searchScopeKey()
      && (inp.value || "").trim() === raw
      && $("s-sender").value === sender0;
    if ($("s-sender").value || !raw) return true;
    if (S.merge) {
      if (stillValid()) toast("合并视图暂不支持按成员筛选，请先进入单个群");
      return false;
    }
    await loadSenders();
    if (!stillValid()) return false;
    const list = senderList();
    const low = raw.toLowerCase();
    const nameOf = (s) => String(s.name || "").toLowerCase();
    let hits = list.filter((s) => nameOf(s) === low || String(s.sender_id) === raw);
    if (!hits.length) {
      hits = list.filter((s) => nameOf(s).includes(low) || String(s.sender_id).includes(raw));
    }
    if (hits.length === 1) {
      if (!stillValid()) return false;
      const s = hits[0];
      pickSender(String(s.sender_id), s.name || String(s.sender_id), { search: false });
      return true;
    }
    if (!hits.length) {
      if (stillValid()) toast(`没有找到成员「${raw}」：可从下拉里选，或换个名字片段`);
      return false;
    }
    if (!stillValid()) return false;
    renderSenderMenu(raw);
    toast(`有 ${hits.length} 个成员匹配「${raw}」，请从下拉选择`);
    return false;
  }

  function searchScopeKey() {
    return S.merge ? "m:" + (S.mergeGids || []).join(",") : "g:" + (S.current || "");
  }
  function searchCancel() {
    // 让在途请求作废；旧请求的 finally 看到代次不一致，不再改当前结果。
    S._searchSeq = (S._searchSeq || 0) + 1;
    S._searchBusy = false;
    S.searchCursor = null;
    S._searchHasMore = false;
    S._searchCount = 0;
    const box = $("s-results");
    if (box) box.innerHTML = "";
    const meta = $("s-meta");
    if (meta) meta.textContent = "";
    const run = $("s-run");
    if (run) run.disabled = false;
  }
  async function runSearch(append) {
    if (!S.current) return;
    if (append && (S._searchBusy || !S.searchCursor)) return;
    // 新查询一发起就让旧请求作废；不再因为「正在请求」而直接忽略新条件。
    const seq = append ? (S._searchSeq || 0) : (S._searchSeq = (S._searchSeq || 0) + 1);
    const scope = searchScopeKey();   // 解析成员期间也可能切群，先固定本次范围
    if (!append) {
      S._searchBusy = false;
      S.searchCursor = null;       // 旧游标立刻失效，滚动事件不能再拿它续旧页
      S._searchHasMore = false;
      $("s-run").disabled = false;
    }
    if (!append && !(await resolveSenderInput(seq, scope))) return;
    if (!append && seq !== S._searchSeq) return;   // 解析成员期间又发起了更新的查询
    const q = $("s-q").value.trim();
    const sender = $("s-sender").value;
    const from = $("s-from").value, to = $("s-to").value;
    const f = searchFilterState();
    if (!q && !sender && !from && !to && !f.kinds.length && !f.flags.length
      && !f.hours.length && !f.ext && !f.domain && !f.platform && !f.exclude) {
      // 清空条件：把旧结果一起清掉，不能还留着上一次筛选的内容。
      searchCancel();
      const meta = $("s-meta");
      if (meta) meta.textContent = "输入关键词或选择筛选条件";
      return;
    }
    if (append && scope !== S._searchScope) return;
    // 翻页必须和「已提交的那次查询」用同一套条件。编辑框里的新关键词还没提交，
    // 不能混进下一页（实测 alpha 的游标配 beta 的关键词，结果首尾两批条件不同）。
    let cond;
    if (append) {
      cond = S._searchCond;
      if (!cond) return;
    } else {
      cond = { q, sender, from, to, f, order: ($("s-order") && $("s-order").value) || "desc",
               merge: !!S.merge, gids: (S.mergeGids || []).slice(), gid: Number(S.current) || 0,
               scope };
      S._searchCond = cond;
    }
    S._searchBusy = true;
    S._searchScope = scope;
    const params = new URLSearchParams();
    if (cond.merge) params.set("gids", cond.gids.join(","));
    else params.set("gid", cond.gid);
    if (cond.q) params.set("q", cond.q);
    if (cond.sender) params.set("sender_id", cond.sender);
    if (cond.from) params.set("from", new Date(cond.from + "T00:00:00+08:00").getTime());
    if (cond.to) params.set("to", new Date(cond.to + "T00:00:00+08:00").getTime() + 86400000);
    if (cond.f.kinds.length) params.set("kinds", cond.f.kinds.join(","));
    if (cond.f.flags.length) params.set("flags", cond.f.flags.join(","));
    if (cond.f.hours.length) params.set("hours", cond.f.hours.join(","));
    if (cond.f.ext) params.set("ext", cond.f.ext);
    if (cond.f.domain) params.set("domain", cond.f.domain);
    if (cond.f.platform) params.set("platform", cond.f.platform);
    if (cond.f.exclude) params.set("exclude", cond.f.exclude);
    params.set("order", cond.order);
    if (append && S.searchCursor) {
      params.set("cursor_ts", S.searchCursor.ts);
      if (S.searchCursor.id) params.set("cursor_id", S.searchCursor.id);
    }
    params.set("limit", "50");
    $("s-meta").textContent = "搜索中…";
    $("s-run").disabled = true;
    try {
      const d = await api("/api/search?" + params.toString());
      if (seq !== (S._searchSeq || 0)) return;           // 迟到响应：当前已是最新条件
      if (scope !== searchScopeKey()) return;            // 期间切群/切合并范围
      const box = $("s-results");
      if (!append) box.innerHTML = "";
      if (!append) S._searchCount = 0;
      S._searchCount += d.items.length;
      if (!d.items.length && !append) box.innerHTML = '<div class="empty-state">没有找到匹配消息</div>';
      d.items.forEach((m) => box.appendChild(searchResultEl(m, cond.q)));
      const lastItem = d.items[d.items.length - 1];
      S.searchCursor = lastItem ? { ts: lastItem.ts, id: lastItem.id } : null;
      S._searchHasMore = d.items.length >= 50;
      $("s-meta").textContent = `已显示 ${S._searchCount} 条`
        + (d.took_ms != null ? ` · ${d.took_ms} ms` : "")
        + (S._searchHasMore ? "（继续下滑自动加载）" : "（已到底）");
    } catch (e) {
      if (seq === (S._searchSeq || 0)) toast("搜索失败：" + e.message);
    } finally {
      if (seq === (S._searchSeq || 0)) {
        S._searchBusy = false;
        $("s-run").disabled = false;
      }
    }
  }

  // 结果列表滚到底部附近自动加载下一页（没有按钮，纯滚动）
  // 注意：真正滚动的是 .panel-body（#panel-search），#s-results 是撑开的普通容器，
  // 监听它的 scroll 永远不会触发。
  (function bindSearchInfiniteScroll() {
    const box = $("panel-search");
    if (!box) return;
    box.addEventListener("scroll", () => {
      if (S._searchBusy || !S._searchHasMore) return;
      if (box.scrollTop + box.clientHeight < box.scrollHeight - 140) return;
      runSearch(true);
    }, { passive: true });
  })();

  // 切换排序：已有结果时立刻按新顺序重查
  $("s-order").addEventListener("change", () => {
    if (!hasAnyCond()) return;
    S.searchCursor = null;
    runSearch(false);
  });
  // 文件类型 / 链接域名 / 链接平台：选了就自动重搜，不用再点按钮
  ["s-ext", "s-domain", "s-platform"].forEach((id) => {
    $(id).addEventListener("change", () => {
      updateFilterBadge();
      S.searchCursor = null;
      scheduleSearch();
    });
  });
  const SEARCH_KIND_LABEL = {
    image: "图片", video: "视频", voice: "语音", file: "文件",
    card: "链接", minicard: "动画表情", redpacket: "红包",
    recall: "撤回", system: "系统",
  };
  function isUrlOnly(s) { return /^\s*https?:\/\/\S+\s*$/i.test(s || ""); }

  // 搜索结果里的链接卡片：复用聊天消息列表的 .m-card 结构和样式，
  // 这样公众号/微博卡片在搜索结果里也是缩略图 + 标题 + 来源的样子。
  function searchCardEl(c, senderName) {
    const curl = c.url ? shareHttpsUrl(c.url) : "";
    const a = cardElFor(c, curl);
    let host = "";
    try { host = curl ? new URL(curl).hostname : ""; } catch (e) {}
    const bd = cardBadge(c, host);
    const isWb = bd.isWb, isWx = bd.isWx, isSearch = bd.isSearch;
    let byline = c.account || c.author || "";
    // 微博作者与群消息发送者是两个独立身份，即使同名也保留署名。
    if (!isWb && byline && senderName && byline === senderName) byline = "";
    const showTitle = !isWb && c.title && c.title !== byline;         // 与聊天卡片一致：微博卡片不重复标题；搜索卡片显示搜索词
    const pic = c.pic
      ? `<img class="c-pic" src="${esc(proxyPic(c.pic))}" loading="lazy" alt="" onerror="this.style.display='none'">`
      : "";
    a.innerHTML = `<div class="c-main">
        ${cardHeading(bd,c,byline ? `<span class="c-byline">${esc(byline)}</span>` : "",showTitle ? c.title : "")}
        ${c.desc ? `<div class="c-desc">${textRichHtml(c.desc, { noLinks: true, links: c.links, noMention: !isWb }, null)}</div>` : ""}
        ${rtHTML(c.rt)}
        ${host ? `<div class="c-url">${esc(host)}</div>` : ""}
      </div>${pic}`;
    // 搜索结果里的微博视频卡片：同样支持就地播放
    if (isWb) decorateWeiboLinks(a);
    if (c.rt) { bindThumbs(a); bindOriginalLink(a); }
    attachPostVideos(a, c, c, null);
    // 点卡片本身是开链接，不要顺带跳到上下文
    a.addEventListener("click", (e) => e.stopPropagation());
    // 缺标题/摘要时按聊天卡片的同一套逻辑补预览：只补首屏可见的，其余悬停时补，
    // 避免 50 条结果一次性打出 50 个联网预览请求。
    // 搜索结果里的微博卡片：brief 常常没有 truncated/has_video，可见时强制补一次预览（含视频）
    const forceVideo = isWb && !(c.video && c.video.play);
    if (!isSearch && (!c.title || !c.desc || !c.pic || forceVideo || c.rt)) {
      let enhDone = false;
      const enh = () => {
        if (enhDone) return;
        enhDone = true;
        enhanceCard(a, c, isWb, null, forceVideo);
        if (c.rt) probeRtVideos(a);
      };
      a.addEventListener("pointerenter", enh, { once: true });
      // 搜索结果在面板里，rAF 时可能还没布局完；用可见性观察，真正进入视口再补预览
      if (window.IntersectionObserver) {
        const io = new IntersectionObserver((ents) => {
          if (ents.some((e) => e.isIntersecting)) { io.disconnect(); enh(); }
        });
        io.observe(a);
      } else {
        setTimeout(() => {
          const r = a.getBoundingClientRect();
          if (r.top < window.innerHeight && r.bottom > 0) enh();
        }, 300);
      }
    }
    return a;
  }

  function searchResultEl(m, q) {
    const item = el("div", "result-item");
    let snippet = m.kind === "system" ? (m.system_text || m.text) : (m.own_text || m.text || "");
    if (m.quote) snippet = (snippet ? snippet + "  「引用：" : "「引用：") + (m.quote.text || "") + (snippet ? "」" : "」");
    if (!snippet && m.file) snippet = m.file.name || "";
    if (!snippet && m.cards && m.cards.length) {
      snippet = m.cards[0].title || m.cards[0].desc || m.cards[0].url || "";
    }
    if (!snippet && m.kind === "image") snippet = "[图片]";
    if (m.kind === "redpacket") snippet = m.sender_name ? "🧧 " + m.sender_name + " 的红包" : "🧧 红包消息";
    if (m.kind === "voice") snippet = "[语音]";
    snippet = snippet.replace(/\[\/ee[0-9A-Za-z]+\.png\]/g, "[表情]");  // 编号表情 token → 占位文本
    const card = (m.kind === "card" && m.cards && m.cards[0]) ? searchCardEl(m.cards[0], m.sender_name) : null;
    if (card && isUrlOnly(snippet)) snippet = "";        // 卡片已经展示了标题，不再重复 t.cn 短链
    let hl = esc(snippet.slice(0, 300));
    if (q) {
      const safeQ = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      hl = hl.replace(new RegExp(safeQ, "gi"), (x) => `<mark>${x}</mark>`);
    }
    const badge = SEARCH_KIND_LABEL[m.kind]
      ? `<span class="r-kind">${SEARCH_KIND_LABEL[m.kind]}</span>` : "";
    item.innerHTML = `<div class="result-head">
        <span class="r-sender">${badge}${esc(m.kind === "system" ? "系统通知" : m.sender_name)}</span>
        <span>${esc(fullTime(m.ts))}</span></div>
      ${hl ? `<div class="result-text">${hl}</div>` : ""}`;
    if (card) item.appendChild(card);
    item.addEventListener("click", () => contextJump(m.gid, m.mid));
    return item;
  }
  $("s-run").addEventListener("click", () => { S.searchCursor = null; runSearch(false); });
  $("s-q").addEventListener("keydown", (e) => { if (e.key === "Enter") { S.searchCursor = null; runSearch(false); } });
  // 成员选择器的 change 不再需要监听：选中动作由 pickSender 直接触发筛选

  function openMemberSearch(senderId, senderName) {
    openPanel("search");
    loadSenders().then(() => {
      clearSearchFilters(false);
      const hit = senderList().find((s) => String(s.sender_id) === String(senderId));
      pickSender(String(senderId), hit ? (hit.name || String(senderId)) : String(senderName || senderId));
      $("s-q").value = "";
      S.searchCursor = null;
      runSearch(false);
    });
  }

  // 成员
  async function loadMembers() {
    const gid = Number(S.current) || 0;
    try {
      const d = await api(`/api/members?gid=${gid}`);
      // 切群/进合并视图后迟到的响应不能把原群成员贴到新群面板上
      if (S.merge || gid !== (Number(S.current) || 0)) return;
      renderMembers(d.items);
    } catch (e) { toast("加载成员失败"); }
  }
  function renderMembers(items) {
    const box = $("member-list");
    const filter = ($("m-filter").value || "").trim();
    box.innerHTML = "";
    items.filter((m) => !filter || (m.sender_name || "").includes(filter)).forEach((m) => {
      const item = el("div", "member-item");
      item.innerHTML = `<div class="member-avatar" style="background:${colorFor(m.sender_id)}">${esc(initials(m.sender_name))}</div>
        <div class="member-name">${esc(m.sender_name || String(m.sender_id))}</div>
        <div class="member-count">${m.count.toLocaleString()} 条</div>`;
      item.addEventListener("click", () => openMemberSearch(m.sender_id, m.sender_name));
      box.appendChild(item);
    });
    if (!box.children.length) box.innerHTML = '<div class="empty-state">没有匹配的成员</div>';
  }
  $("m-filter").addEventListener("input", () => { loadMembers(); });

  // 统计
  async function loadStats() {
    const gid = Number(S.current) || 0;
    try {
      const d = await api(`/api/stats?gid=${gid}`);
      if (S.merge || gid !== (Number(S.current) || 0)) return;
      $("st-total").textContent = d.total.toLocaleString();
      const maxH = Math.max(...d.hours, 1);
      $("st-hours").innerHTML = d.hours.map((c, h) =>
        `<div class="hbar" title="${h}时：${c} 条"><div class="in" style="height:${Math.round(c / maxH * 100)}%"></div></div>`).join("");
      const maxD = Math.max(...d.days.map((x) => x.count), 1);
      $("st-days").innerHTML = d.days.map((x) =>
        `<div class="dbar" title="${x.date}：${x.count} 条" style="height:${Math.max(Math.round(x.count / maxD * 100), 2)}%"></div>`).join("");
      $("st-top").innerHTML = d.top.map((t, i) =>
        `<div class="top-item"><span class="t-rank">${i + 1}</span><span class="t-name">${esc(t.name)}</span><span class="t-count">${t.count.toLocaleString()}</span></div>`).join("");
    } catch (e) { toast("加载统计失败"); }
  }

  // ── 人物档案（profiles/<uid>.md 画像档案）──────────────
  let pfMap = null, pfPromise = null, pfFetchedAt = 0, pfInfo = null;
  const pfCard = $("pf-card");
  let pfCardUid = null, pfCardName = "", pfCardX = 0, pfCardY = 0;
  let pfShowTimer = null, pfHideTimer = null;
  let pfCardW = 0, pfCardH = 0, pfMoveRaf = 0;

  function loadProfiles(force) {
    if (pfMap && !force) return Promise.resolve(pfMap);
    if (pfPromise) return pfPromise;
    pfPromise = api("/api/profiles").then((d) => {
      pfInfo = { dir: d.dir || "", exists: !!d.exists, configured: !!d.configured };
      const m = new Map();
      (d.items || []).forEach((it) => m.set(String(it.uid), it));
      pfMap = m; pfFetchedAt = Date.now(); pfPromise = null;
      return m;
    }).catch((e) => { pfPromise = null; throw e; });
    return pfPromise;
  }

  function pfAvatar(it, sizeCls, name, uid) {
    if (it && it.avatar) {
      return `<img class="${sizeCls}" src="${esc(it.avatar)}" loading="lazy" alt="">`;
    }
    return `<div class="${sizeCls} init" style="background:${colorFor(uid)}">${esc(initials(name))}</div>`;
  }

  function pfOpenList() {
    $("pf-detail").classList.add("hidden");
    $("pf-list").classList.remove("hidden");
    renderProfileList();
  }

  async function renderProfileList() {
    const box = $("pf-list");
    if (!box.children.length) box.innerHTML = '<div class="empty-state">加载中…</div>';
    const stale = !pfFetchedAt || (Date.now() - pfFetchedAt > 10 * 60 * 1000);
    let map;
    try { map = await loadProfiles(stale); }
    catch (e) { box.innerHTML = '<div class="empty-state">画像加载失败</div>'; return; }
    const kw = ($("pf-filter").value || "").trim();
    const items = [...map.values()].filter((it) =>
      !kw || (it.name || "").includes(kw) || (it.intro || "").includes(kw)
      || (it.highlights || []).some((h) => h.includes(kw)));
    box.innerHTML = "";
    if (!items.length) {
      if (!map.size) {
        const dir = (pfInfo && pfInfo.dir) || "";
        const exists = pfInfo && pfInfo.exists;
        box.innerHTML = `
          <div class="pf-onboard">
            <div class="pf-onboard-t">还没有人物档案</div>
            <div>人物档案是按成员整理的小传：坐标、职业、口头禅、群内角色。
              本工具只负责展示，档案来自本地的 <code>&lt;uid&gt;.md</code> 文件。</div>
            <div class="pf-onboard-path">档案目录：<code>${esc(dir)}</code>${exists ? "" : "（目录还不存在）"}</div>
            <div>把文件放进这个目录后刷新页面即可；格式与生成方式见 <code>docs/PROFILES.md</code>。</div>
          </div>`;
      } else {
        box.innerHTML = '<div class="empty-state">没有匹配的人物</div>';
      }
      return;
    }
    items.forEach((it) => {
      const item = el("div", "pf-item");
      item.innerHTML = `${pfAvatar(it, "pf-avatar", it.name, it.uid)}
        <div class="pf-body">
          <div class="pf-name">${esc(it.name)}</div>
          <div class="pf-intro">${esc(it.intro || "")}</div>
          <div class="pf-meta">${it.last_update ? "更新 " + esc(it.last_update) : ""}${it.total ? " · 累计 " + it.total.toLocaleString() + " 条" : ""}</div>
        </div>`;
      item.addEventListener("click", () => openProfileDetail(it.uid));
      box.appendChild(item);
    });
  }
  $("pf-filter").addEventListener("input", () => { if (S.panel === "profiles") renderProfileList(); });

  async function openProfileDetail(uid) {
    pfCardHide();
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    if (S.panel !== "profiles") openPanel("profiles");
    $("pf-list").classList.add("hidden");
    const box = $("pf-detail");
    box.classList.remove("hidden");
    box.innerHTML = '<div class="empty-state">加载中…</div>';
    let d;
    try {
      d = await api(`/api/profile?uid=${encodeURIComponent(uid)}`);
    } catch (e) {
      box.innerHTML = '<div class="empty-state">这份档案不存在（可能已被移走）</div>';
      return;
    }
    renderProfileDetail(d);
  }

  function pfInline(s) {
    return esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  }

  // 浓度标签：近 30 天两个群的发言占比 → 小标签体现“偏哪边”
  function concShort(n) {
    return String(n || "").replace(/^赛博/, "").replace(/w$/i, "").replace(/建筑师协会$/, "");
  }
  function concChip(conc) {
    if (!conc || !conc.total || !(conc.items || []).length) {
      return '<span class="pf-conc none" title="最近 30 天（两群）没有发言记录">近30天未发言</span>';
    }
    const top = conc.items[0];
    const c = colorFor(top.gid);
    const full = conc.items.map((x) => `${x.name} ${x.count} 条（${x.pct}%）`).join("，");
    return `<span class="pf-conc" style="color:${c};border-color:${c};background:color-mix(in srgb, ${c} 13%, transparent)"` +
      ` title="近30天发言：${esc(full)}">${esc(concShort(top.name))} ${top.pct}%` +
      (conc.items.length > 1 ? `<i> / ${esc(concShort(conc.items[1].name))} ${conc.items[1].pct}%</i>` : "") +
      `</span>`;
  }

  function renderProfileDetail(d) {
    const box = $("pf-detail");
    const secs = (d.sections || []).map((sec) => {
      const lines = (sec.body || "").split("\n").map((x) => x.trim()).filter(Boolean);
      let inner;
      if (lines.length && lines.every((x) => x.startsWith("- "))) {
        inner = `<ul>${lines.map((x) => `<li>${pfInline(x.slice(2))}</li>`).join("")}</ul>`;
      } else {
        inner = lines.map((x) => x.startsWith("- ")
          ? `<div class="pf-li">• ${pfInline(x.slice(2))}</div>`
          : (x.startsWith("> ")
            ? `<div class="pf-quote">${pfInline(x.slice(2))}</div>`
            : `<p>${pfInline(x)}</p>`)).join("");
      }
      return `<div class="pf-sec"><div class="pf-sec-title">${esc(sec.title)}</div>${inner}</div>`;
    }).join("");
    box.innerHTML = `
      <div class="pf-detail-head">
        <button id="pf-back" class="mini-btn">← 返回档案列表</button>
        <button id="pf-search-msg" class="mini-btn">搜 TA 的消息</button>
        <button id="pf-ai-update" class="mini-btn" title="使用设置 → AI 与人物里的 AI 配置和提示词，根据聊天记录更新这份档案">AI 更新档案</button>
        <span id="pf-ai-status" class="pf-ai-status"></span>
      </div>
      <div class="pf-detail-top">
        ${pfAvatar(d, "pf-detail-avatar", d.name, d.uid)}
        <div class="pf-detail-main">
          <div class="pf-detail-name">${esc(d.name)}${concChip(d.conc)}</div>
          <div class="pf-meta">${d.last_update ? "更新 " + esc(d.last_update) : ""}${d.total ? " · 累计 " + d.total.toLocaleString() + " 条" : ""}${d.created ? " · 创建于 " + esc(d.created) : ""}</div>
        </div>
      </div>
      ${d.intro ? `<div class="pf-intro-block">${pfInline(d.intro)}</div>` : ""}
      ${secs || '<div class="empty-state">档案还没有内容</div>'}`;
    $("pf-back").addEventListener("click", () => {
      $("pf-detail").classList.add("hidden");
      $("pf-list").classList.remove("hidden");
    });
    $("pf-search-msg").addEventListener("click", () => openMemberSearch(Number(d.uid), d.name));
    const aiBtn = $("pf-ai-update");
    if (aiBtn) aiBtn.addEventListener("click", async () => {
      const stEl = $("pf-ai-status");
      const setSt = (m, c) => {
        if (!stEl) return;
        stEl.textContent = m || "";
        stEl.className = "pf-ai-status" + (c ? " " + c : "");
      };
      if (!(S.aiConf && S.aiConf.configured)) {
        const msg = "请先到 左下角「设置 → AI 与人物」配置 AI Key 并保存";
        setSt(msg, "err");
        toast(msg, 5000);
        return;
      }
      const res = await profileAiRun(String(d.uid), "", { onStatus: setSt, detailBtn: aiBtn });
      if (res && res.ok) {
        await openProfileDetail(String(d.uid));
      }
    });
  }

  // 指针悬浮简卡（跟随指针）——默认关闭，开关在「设置 → AI 与人物 → 人物档案」里
  // （localStorage: wcd.pfhover === "1" 才启用；点击头像进入完整档案不受影响）
  function pfHoverOn() {
    try { return localStorage.getItem("wcd.pfhover") === "1"; } catch (e) { return false; }
  }
  function pfCardHover(uid, name, e) {
    if (!pfHoverOn()) return;
    pfCardX = e.clientX; pfCardY = e.clientY;
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    if (pfShowTimer) clearTimeout(pfShowTimer);
    pfShowTimer = setTimeout(() => pfCardBuild(uid, name), 90);
  }
  // 悬浮卡底部行：主体动作提示 + 微博主页链接（新标签打开）
  function pfcFoot(main, uid) {
    const url = "https://weibo.com/u/" + encodeURIComponent(String(uid || ""));
    return `<div class="pfc-foot"><span class="pfc-main">${main}</span>` +
      `<a class="pfc-link" href="${esc(url)}" target="_blank" rel="noopener noreferrer" ` +
      `title="在微博打开 TA 的主页">微博主页 ↗</a></div>`;
  }

  function pfCardBuild(uid, name) {
    loadProfiles().then((map) => {
      const it = map.get(String(uid));
      pfCardUid = String(uid); pfCardName = name;
      if (it) {
        const hl = (it.highlights || []).slice(0, 3)
          .map((x) => `<div class="pfc-li" title="${esc(x)}">${esc(x)}</div>`).join("");
        pfCard.innerHTML = `
          <div class="pfc-head">${pfAvatar(it, "pfc-av", name, uid)}<div class="pfc-name" title="${esc(it.name)}">${esc(it.name)}</div>${concChip(it.conc)}</div>
          ${it.intro ? `<div class="pfc-intro">${esc(it.intro)}</div>` : ""}
          ${hl ? `<div class="pfc-facts">${hl}</div>` : ""}
          ${pfcFoot("点击查看完整档案 ›", uid)}`;
      } else {
        pfCard.innerHTML = `
          <div class="pfc-head"><div class="pfc-av init" style="background:${colorFor(uid)}">${esc(initials(name))}</div><div class="pfc-name">${esc(name)}</div></div>
          <div class="pfc-intro pfc-none">还没有 TA 的人物档案</div>
          ${pfcFoot("点击搜索 TA 的消息 ›", uid)}`;
      }
      pfCard.classList.remove("hidden");
      // 尺寸只在这里量一次：pfCardMove 每次读 offsetWidth/offsetHeight 会强制同步布局，
      // 挂在 mousemove 上等于鼠标一动就 reflow 一次，消息多时就是"卡片半天不出来"。
      pfCardW = pfCard.offsetWidth; pfCardH = pfCard.offsetHeight;
      pfCardMove();
    }).catch(() => {});
  }
  function pfCardMove() {
    if (pfCard.classList.contains("hidden")) return;
    const w = pfCardW || pfCard.offsetWidth, h = pfCardH || pfCard.offsetHeight;
    let x = pfCardX + 18, y = pfCardY + 16;
    if (x + w > window.innerWidth - 10) x = Math.max(8, pfCardX - w - 18);
    if (y + h > window.innerHeight - 10) y = Math.max(8, pfCardY - h - 14);
    pfCard.style.left = x + "px";
    pfCard.style.top = y + "px";
  }
  // mousemove 每帧最多算一次位置，别让几十次/秒的布局读写把主线程占住
  function pfCardMoveQueued() {
    if (pfMoveRaf) return;
    pfMoveRaf = requestAnimationFrame(() => { pfMoveRaf = 0; pfCardMove(); });
  }
  function pfCardLater() {
    if (pfShowTimer) { clearTimeout(pfShowTimer); pfShowTimer = null; }
    if (pfHideTimer) clearTimeout(pfHideTimer);
    pfHideTimer = setTimeout(pfCardHide, 200);
  }
  function pfCardHide() {
    if (pfShowTimer) { clearTimeout(pfShowTimer); pfShowTimer = null; }
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    pfCard.classList.add("hidden");
    pfCardUid = null;
  }
  pfCard.addEventListener("mouseenter", () => {
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
  });
  pfCard.addEventListener("mouseleave", () => pfCardLater());
  pfCard.addEventListener("click", (e) => {
    if (e.target && e.target.closest && e.target.closest(".pfc-link")) return;  // 微博主页链接：走默认新标签打开
    const uid = pfCardUid;
    pfCardHide();
    if (!uid) return;
    if (pfMap && pfMap.has(uid)) openProfileDetail(uid);
    else openMemberSearch(Number(uid), pfCardName);
  });
  $("msg-scroll").addEventListener("scroll", () => {
    if (!pfCard.classList.contains("hidden")) pfCardHide();
  }, { passive: true });

  async function onAvatarClick(senderId, senderName) {
    pfCardHide();
    if (pfHideTimer) { clearTimeout(pfHideTimer); pfHideTimer = null; }
    try { await loadProfiles(); } catch (e) {}
    if (pfMap && pfMap.has(String(senderId))) openProfileDetail(senderId);
    else openMemberSearch(senderId, senderName);
  }

  // ── AI 解读（选中部分文字 / 整条消息 + 上下文 → 流式解释）────
  const aiTb = $("ai-sel-tb");
  let aiSelTimer = null;
  let aiSelInfo = null;        // {text, mid, wholeable}
  let aiSession = null;        // {ctx, selection, mode, turns, busy, status}
  let aiAbort = null;
  let aiWebOn = false;         // 联网查证开关（记忆在 localStorage）

  try { aiWebOn = localStorage.getItem("wcd.aiweb") === "1"; } catch (e) {}
  function refreshAiWebBtn() {
    const b = $("ai-web");
    if (!b) return;
    b.classList.toggle("on", aiWebOn);
    b.title = aiWebOn
      ? "联网查证：已开启（点击关闭。每次回答前会先搜索一次网络资料）"
      : "联网查证：已关闭（点击开启。开启后 AI 会先搜索网络资料再回答）";
  }
  $("ai-web").addEventListener("click", () => {
    if (!aiWebOn && S.aiConf && !S.aiConf.tavily) {
      toast("未配置 Tavily API key，联网查证不可用（设置 → AI 与人物 里填写）", 5000);
      return;
    }
    aiWebOn = !aiWebOn;
    try { localStorage.setItem("wcd.aiweb", aiWebOn ? "1" : "0"); } catch (e) {}
    refreshAiWebBtn();
    toast(aiWebOn ? "联网查证：开" : "联网查证：关");
  });
  refreshAiWebBtn();

  function hideAiTb() { aiTb.classList.add("hidden"); }

  function updateAiTb() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { hideAiTb(); return; }
    const text = String(sel.toString() || "").trim();
    if (!text) { hideAiTb(); return; }
    const r = sel.getRangeAt(0);
    const sEl = r.startContainer.nodeType === 3 ? r.startContainer.parentElement : r.startContainer;
    const eEl = r.endContainer.nodeType === 3 ? r.endContainer.parentElement : r.endContainer;
    if (!sEl || !sEl.closest || !sEl.closest("#msg-list")) { hideAiTb(); return; }
    if (sEl.closest("input, textarea")) { hideAiTb(); return; }
    const sMsg = sEl.closest(".msg, .msg-system");
    aiSelInfo = {
      text: text.slice(0, 2000),
      mid: sMsg && sMsg.dataset.mid ? String(sMsg.dataset.mid) : "",
      wholeable: !!(sMsg && eEl && eEl.closest(".msg, .msg-system") === sMsg),
    };
    aiTb.querySelector('[data-ai-act="whole"]').classList.toggle("hidden", !aiSelInfo.wholeable);
    const rect = r.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { hideAiTb(); return; }
    aiTb.classList.remove("hidden");
    const tw = aiTb.offsetWidth, th = aiTb.offsetHeight;
    let x = rect.left + rect.width / 2 - tw / 2;
    let y = rect.top - th - 8;
    if (y < 8) y = rect.bottom + 10;
    if (y + th > window.innerHeight - 8) y = Math.max(8, window.innerHeight - th - 8);
    x = Math.max(8, Math.min(x, window.innerWidth - tw - 8));
    aiTb.style.left = Math.round(x) + "px";
    aiTb.style.top = Math.round(y) + "px";
  }
  document.addEventListener("selectionchange", () => {
    if (aiSelTimer) clearTimeout(aiSelTimer);
    aiSelTimer = setTimeout(updateAiTb, 120);
  });
  aiTb.addEventListener("mousedown", (e) => e.preventDefault());   // 保住选区，别让点击清空它
  aiTb.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || !aiSelInfo) return;
    const act = b.dataset.aiAct;
    if (act === "copy") {
      const t = aiSelInfo.text;
      try {
        navigator.clipboard.writeText(t).then(() => toast("已复制"), () => fallbackCopy(t));
      } catch (err) { fallbackCopy(t); }
      hideAiTb();
      return;
    }
    startAiSession(aiSelInfo.mid, act === "whole" ? "whole" : "explain", aiSelInfo.text);
    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    hideAiTb();
  });
  sc.addEventListener("scroll", hideAiTb, { passive: true });

  function fallbackCopy(t) {
    const ta = document.createElement("textarea");
    ta.value = t;
    ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); toast("已复制"); } catch (e) { toast("复制失败"); }
    ta.remove();
  }

  function aiGroupName(gid) {
    const g = groupById(gid);
    return S.merge && g ? (g.name || "") : "";
  }

  // 收集上下文：目标消息前后各若干条（同群/合并视图都按 S.items 的时间序）
  function buildAiContext(mid, mode) {
    const items = S.items || [];
    const idx = items.findIndex((m) => String(m.mid) === String(mid));
    const end = idx >= 0 ? Math.min(items.length, idx + 6) : items.length;
    const start = idx >= 0 ? Math.max(0, idx - 15) : Math.max(0, items.length - 24);
    const rows = [];
    let excluded = 0;
    for (let i = start; i < end; i++) {
      const m = items[i];
      if (!m) continue;
      const isTarget = String(m.mid) === String(mid);
      // 黑名单隐藏/完全不显示的消息不送进 AI 上下文（用户没点开看过）；
      // 目标消息本身是用户主动选的，不排除。
      if (!isTarget && (blkDropped(m) || blkIsHidden(m))) { excluded += 1; continue; }
      let t = String(isTarget ? (m.text || "") : (m.own_text || m.text || "")).trim();
      if (m.kind === "voice") t = "[语音]";
      if (!t) {
        if (m.kind === "redpacket") t = "[红包消息]";
        else if (m.kind === "recall") t = "[" + ((m.system_text || "某人撤回了一条消息")) + "]";
        else if (m.kind === "system") t = "[" + ((m.system_text || "系统通知")) + "]";
        else if (m.images && m.images.length) t = "[图片]";
        else if (m.cards && m.cards.length) t = "[" + ((m.cards[0] && m.cards[0].title) || "链接分享") + "]";
        else continue;
      }
      rows.push({
        sender: m.sender_name || "",
        ts: m.ts || 0,
        text: t.slice(0, 800),
        mark: isTarget,
        group: aiGroupName(m.gid),
      });
    }
    rows.excluded = excluded;
    return rows;
  }

  function defaultAiQuestion(mode, selection) {
    let q = mode === "whole"
      ? "请解读 ◆ 标记的这条完整消息：它是什么意思？有没有黑话、缩写或梗？"
      : "请解读 ◆ 标记的消息。";
    if (selection) q += `\n我划选关注的具体文字是：「${String(selection).slice(0, 300)}」——优先解释这部分。`;
    return q;
  }

  function startAiSession(mid, mode, selection) {
    const ctx = buildAiContext(mid, mode);
    if (!ctx.length) { toast("没有可用于解读的消息"); return; }
    aiSession = {
      ctx,
      selection: String(selection || "").slice(0, 2000),
      mode: mode || "explain",
      turns: [],
      busy: false,
      status: "",
    };
    openPanel("ai");
    runAiTurn(null);   // 首问自动生成（含上下文块）
  }

  function renderAiEmpty() {
    $("ai-meta").textContent = "";
    const warn = (S.aiConf && !S.aiConf.configured)
      ? '<div class="ai-empty ai-warn">未配置 AI 服务：请打开左下角「设置 → AI 与人物」填写 API Key、服务地址和模型并保存'
        + ' <button type="button" class="mini-btn" id="ai-open-ai-settings">打开设置</button></div>'
      : "";
    $("ai-chat").innerHTML = warn +
      '<div class="ai-empty">用法：在消息里<b>划选要解读的文字</b>（一段话、一个词都行），'
      + '点浮出的「✨ AI 解读」；想解读整条消息就点「解读整条」。<br><br>'
      + 'AI 会连同这条消息前后的讨论（约 15 条）一起看，再解释其中的黑话、缩写、梗和上下文里省略的东西；'
      + '解读完还可以直接追问。需要联网查证时，点输入框左侧的 🌐 开关（需在设置里填写 Tavily Key）。</div>';
    $("ai-composer").classList.add("hidden");
    $("ai-status").classList.add("hidden");
    const aiSetBtn = $("ai-open-ai-settings");
    if (aiSetBtn) aiSetBtn.addEventListener("click", () => openSettingsAt("ai"));
  }

  function aiMdInline(s) {
    return esc(String(s || ""))
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>");
  }

  function renderAiStatus() {
    const st = $("ai-status");
    const txt = aiSession && aiSession.busy ? (aiSession.status || "") : "";
    st.textContent = txt;
    st.classList.toggle("hidden", !txt);
  }

  function renderAiChatOnly() {
    const box = $("ai-chat");
    if (!box || !aiSession) return;
    const last = aiSession.turns[aiSession.turns.length - 1];
    const parts = [];
    aiSession.turns.forEach((t) => {
      if (t.q) {
        parts.push(`<div class="ai-msg user"><div class="ai-role">我</div>`
          + `<div class="ai-text">${aiMdInline(t.q)}</div></div>`);
      }
      if (t.a || t === last) {
        const cursor = (aiSession.busy && t === last) ? '<span class="ai-cursor">▍</span>' : "";
        let extra = "";
        if (t.searchQuery || (t.sources && t.sources.length) || t.searchError) {
          const links = (t.sources || []).map((r, i) => {
            let host = "";
            try { host = new URL(r.url).hostname.replace(/^www\./, ""); } catch (e) {}
            return `<a class="ai-src-a" href="${esc(r.url)}" target="_blank" rel="noopener noreferrer" title="${esc(r.title || r.url)}">[${i + 1}] ${esc(String(r.title || r.url || "").slice(0, 58))}<i>${esc(host)}</i></a>`;
          }).join("");
          const head = t.sources && t.sources.length
            ? `🌐 ${esc(t.searchQuery || "联网检索")} · ${t.sources.length} 条参考`
            : (t.searchQuery && /无需联网/.test(aiSession.status || "") ? "🌐 判断无需联网" : "");
          extra = head ? `<div class="ai-src"><div class="ai-src-h">${head}</div>${links}</div>` : "";
        }
        if (t.searchError) extra += `<div class="ai-src-err">⚠ ${esc(t.searchError)}</div>`;
        parts.push(`<div class="ai-msg assistant"><div class="ai-role">AI</div>`
          + `<div class="ai-text">${aiMdInline(t.a)}${cursor}</div>${extra}</div>`);
      }
    });
    box.innerHTML = parts.join("");
    box.scrollTop = box.scrollHeight;
  }

  function renderAiPanel() {
    if (!aiSession) { renderAiEmpty(); return; }
    const ctx = aiSession.ctx;
    const t0 = ctx[0] && ctx[0].ts ? fullTime(ctx[0].ts) : "";
    const t1 = ctx[ctx.length - 1] && ctx[ctx.length - 1].ts ? fullTime(ctx[ctx.length - 1].ts) : "";
    $("ai-meta").innerHTML = `上下文 ${ctx.length} 条消息` +
      (ctx.excluded ? `（已跳过 ${ctx.excluded} 条黑名单隐藏内容）` : "") +
      (t0 ? `（${esc(t0.slice(5, 16))} – ${esc(t1.slice(5, 16))}）` : "") +
      (aiSession.selection ? ` · 附选文 ${aiSession.selection.length} 字` : "");
    renderAiChatOnly();
    $("ai-composer").classList.remove("hidden");
    $("ai-send").disabled = !!aiSession.busy;
    renderAiStatus();
  }

  function runAiTurn(question) {
    const s = aiSession;
    if (!s || s.busy) return;
    s.busy = true;
    s.status = aiWebOn ? "正在联网检索…" : "正在生成…";
    s.turns.push({ q: String(question || defaultAiQuestion(s.mode, s.selection)), a: "", sources: null, searchQuery: "", searchError: "" });
    const cur = s.turns[s.turns.length - 1];
    renderAiPanel();
    const body = {
      context: s.ctx,
      selection: s.selection,
      mode: s.mode,
      web: aiWebOn,
      turns: s.turns.map((t) => ({ q: t.q, a: t.a })),
    };
    (async () => {
      try {
        if (aiAbort) { try { aiAbort.abort(); } catch (e) {} }
        aiAbort = new AbortController();
        const resp = await fetch("/api/explain", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: aiAbort.signal,
        });
        if (!resp.ok) {
          let msg = "请求失败（" + resp.status + "）";
          try {
            const d = await resp.json();
            if (d && d.error) msg = d.error;
          } catch (e) {}
          throw new Error(msg);
        }
        const reader = resp.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let got = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const parts = buf.split("\n\n");
          buf = parts.pop();
          for (const p of parts) {
            const line = p.split("\n").find((l) => l.startsWith("data:"));
            if (!line) continue;
            let ev = null;
            try { ev = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
            if (ev.delta) { cur.a += ev.delta; got = true; s.status = ""; renderAiChatOnly(); renderAiStatus(); }
            else if (ev.reasoning) { if (!got) { s.status = "模型思考中…"; renderAiStatus(); } }
            else if ("search" in ev) {
              if (ev.search) {
                cur.sources = ev.search.results || [];
                cur.searchQuery = ev.search.query || "";
                s.status = "已联网（" + cur.sources.length + " 条参考）· 正在生成…";
              } else {
                s.status = "无需联网 · 正在生成…";
              }
              renderAiChatOnly(); renderAiStatus();
            }
            else if (ev.search_error) {
              cur.searchError = ev.search_error;
              s.status = "正在生成…";
              renderAiChatOnly(); renderAiStatus();
            }
            else if (ev.error) { throw new Error(ev.error); }
          }
        }
        if (!got && !cur.a) cur.a = "（没有返回内容）";
      } catch (e) {
        if (e && e.name === "AbortError") { /* 被新请求取代 */ }
        else {
          cur.a += (cur.a ? "\n\n" : "") + "⚠ " + ((e && e.message) || String(e));
        }
      } finally {
        s.busy = false; s.status = "";
        renderAiPanel();
      }
    })();
  }

  function sendAiInput() {
    const ta = $("ai-input");
    const v = String(ta.value || "").trim();
    if (!v || !aiSession || aiSession.busy) return;
    ta.value = "";
    runAiTurn(v);
  }
  $("ai-send").addEventListener("click", sendAiInput);
  $("ai-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendAiInput(); }
  });
  $("btn-ai").addEventListener("click", () => {
    if (S.aiConf && !S.aiConf.configured) {
      toast("AI 未配置：请到左下角「设置 → AI 与人物」填写 API Key 并保存", 5000);
    }
    if (S.panel === "ai") { closePanel(); return; }
    const sel = window.getSelection();
    const txt = sel && !sel.isCollapsed ? String(sel.toString() || "").trim() : "";
    if (txt && aiSelInfo && aiSelInfo.text) {
      startAiSession(aiSelInfo.mid, "explain", aiSelInfo.text);
      return;
    }
    openPanel("ai");
  });

  // ── 同步 / 主题 / 通知 ─────────────────────────────────
  $("btn-sync").addEventListener("click", async () => {
    const btn = $("btn-sync");
    btn.disabled = true;
    try {
      const d = await api("/api/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      if (d && d.demo) {
        toast(d.message || "演示模式：不会连接微博或同步新消息。", 6000);
        btn.disabled = false;
        return;
      }
      const total = d.results.reduce((s, r) => s + (r.new || 0), 0);
      // 逐群看真实结果：失败 / 只补了一部分 都不能显示成「同步完成、新增 0 条」
      const errs = d.results.filter((r) => (r.status || (r.error ? "error" : "ok")) === "error");
      const partial = d.results.filter((r) => r.status === "partial");
      if (errs.length) {
        toast("同步失败：" + (errs[0].error || "未知错误") +
              (total ? `（已补 ${total} 条）` : ""), 6000);
      } else if (partial.length) {
        toast(`同步未完成：已补 ${total} 条，更早的消息还没补完` +
              (partial[0].error ? "（" + partial[0].error + "）" : "，可再点一次继续"), 6000);
      } else {
        toast(total ? `同步完成：新增 ${total} 条` : "同步完成：暂无新消息");
      }
      // 群列表里的总数要跟着涨，否则侧边栏一直显示旧数字
      d.results.forEach((r) => {
        const g = groupById(r.gid);
        if (g && r.new) g.total = (g.total || 0) + r.new;
      });
      // 同步只补归档，不代表「已读」：未读徽标只由已读水位决定，这里不再清零
      renderGroups();
      // 补抓只写库，不会像实时消息那样推过来：主动拉进当前视图
      // （否则界面只弹一句“新增 N 条”，列表纹丝不动）
      if (total && S.mode === "live") {
        clearQuoteCache();          // 手动同步可能补进更早的历史：引用反查结果作废
        if (!S.items.length) {
          if (S.merge) await selectMerge({ force: true, reason: "auto" });
          else await selectGroup(S.current, { force: true, reason: "auto" });
        } else {
          await gapSync({ silent: true });
          await resyncWindow();      // 同步可能把消息插进窗口内部（第 1、3 条之间补第 2 条）
        }
        setTimeout(scheduleQuoteResolve, 200);
      }
    } catch (e) { toast("同步失败：" + e.message); }
    btn.disabled = false;
  });

  function applyTheme(t) {
    S.theme = t;
    document.documentElement.dataset.theme = t;
    localStorage.setItem("wcd.theme", t);
  }
  // 主题色：用户自选 #rrggbb；空白表示默认橙色（浅色 #fa7d00 / 深色 #ff9a40 由 CSS 决定）。
  // 写到 <html> 的 inline --accent 只覆盖强调色；--accent-soft / 群主气泡 / 群主标签 / 搜索高亮
  // 由 style.css 的 :root[data-accent="custom"] 一起派生，保证“所有橙色都变”。
  function applyAccent(color) {
    const c = String(color || "").trim();
    const ok = /^#[0-9a-fA-F]{6}$/.test(c);
    S.accent = ok ? c.toLowerCase() : "";
    try {
      if (S.accent) localStorage.setItem("wcd.accent", S.accent);
      else localStorage.removeItem("wcd.accent");
    } catch (e) {}
    const root = document.documentElement;
    if (S.accent) {
      root.style.setProperty("--accent", S.accent);
      root.dataset.accent = "custom";
    } else {
      root.style.removeProperty("--accent");
      root.removeAttribute("data-accent");
    }
    if (typeof syncSettingsUi === "function") syncSettingsUi();
  }
  $("btn-theme").addEventListener("click", () => {
    applyTheme(S.theme === "light" ? "dark" : "light");
    if (typeof syncSettingsUi === "function") syncSettingsUi();
  });

  // 桌面版专用：切换微博账号（关闭聊天窗口返回账号选择页；网页版不显示这个入口）
  (function bindDesktopSwitchAccount() {
    const b = $("btn-switch-account");
    if (!b) return;
    if (!window.__WCD_DESKTOP__ || typeof window.__wcdDeskSwitchAccount !== "function") return;
    b.hidden = false;
    b.addEventListener("click", () => {
      if (!window.confirm("切换账号会关闭当前聊天窗口并返回账号选择页；本地聊天记录会保留。要继续吗？")) return;
      Promise.resolve(window.__wcdDeskSwitchAccount()).catch((e) => {
        toast("切换账号失败：" + ((e && e.message) || e || "未知错误"));
      });
    });
  })();

  function refreshNotifyBtn() {
    const b = $("btn-notify");
    if (b) b.classList.toggle("active", S.notif);
    refreshGroupNotifyBtn();
  }
  function refreshCompactBtn() {
    // 低信息量「精简」总开关已取消（各小类在自己的设置里直接选档位）；
    // 保留 S.compact 仅作旧测试夹具/兼容读取的派生值，不再参与实际渲染判断。
    S.compact = presentLowActive();
    const b = $("btn-compact");
    if (b) b.classList.toggle("active", S.compact);
    return S.compact;
  }
  // 兼容旧调试钩子与历史测试：把三个低信息量小类在「默认档位」与「全部正常显示」之间整体切换。
  // 注意：这只影响 greet / rp:thanks / night 的显式设置，渲染层已不看 S.compact。
  function setCompact(v) {
    const on = !!v;
    const keys = ["greet", "night", "rp:thanks"];
    if (on) {
      if ((S.present.reduce.greet || "raw") === "raw") S.present.reduce.greet = "fold";
      if ((S.present.reduce.night || "raw") === "raw") S.present.reduce.night = "fold";
      if ((S.present.reduce["rp:thanks"] || "raw") === "raw") S.present.reduce["rp:thanks"] = "compact";
    } else {
      keys.forEach((k) => { if (S.present.reduce[k] !== "hide") S.present.reduce[k] = "raw"; });
    }
    writePresent();
    S.compact = presentLowActive();
    try { localStorage.setItem("wcd.compact", S.compact ? "1" : "0"); } catch (e) {}
    refreshCompactBtn();
    if (S.items && S.items.length && typeof blkRerender === "function") blkRerender();
    else applyCompaction();
    if (typeof prSync === "function") prSync();
    return S.compact;
  }
  window.__wcd = window.__wcd || {};
  window.__wcd.compact = () => !!S.compact;
  window.__wcd.setCompact = (v) => setCompact(v);
  window.__wcd.toggleCompact = () => setCompact(!S.compact);
  // 自动跟读开关：关（默认）= 新消息只计入「N 条新消息」胶囊，视图停在原处等你自己滑
  function refreshFollowBtn() {
    const b = $("btn-follow");
    if (!b) return;
    b.classList.toggle("active", !!S.follow);
    b.title = S.follow
      ? "自动跟读：已开启（新消息自动滚到最新，点击改为手动滑动）"
      : "自动跟读：已关闭（新消息不自动上顶，点右下角「N 条新消息」或自己往下滑）";
  }
  $("btn-follow").addEventListener("click", () => {
    S.follow = !S.follow;
    localStorage.setItem("wcd.follow", S.follow ? "1" : "0");
    refreshFollowBtn();
    if (S.follow) {
      S.userAwayBottom = false;
      if (nearBottom()) scrollToBottom(false, true);   // 已经在底部：立刻贴到底，恢复跟读
      pillRefresh();
    }
    toast(S.follow ? "已开启自动跟读：新消息自动滚到最新" : "已关闭自动跟读：新消息不再自动上顶，需手动滑动");
  });
  function refreshNoticeBtn() {
    const b = $("btn-notice");
    if (!b) return;
    b.classList.toggle("active", S.hideFraud);
    b.title = S.hideFraud ? "防诈提醒已隐藏（点击显示）" : "防诈提醒显示中（点击隐藏）";
  }
  function refreshPtimeBtn() {
    $("btn-ptime").classList.toggle("active", S.ptime);
    listEl.classList.toggle("show-ptime", S.ptime);
  }
  $("btn-ptime").addEventListener("click", () => {
    S.ptime = !S.ptime;
    localStorage.setItem("wcd.ptime", S.ptime ? "1" : "0");
    refreshPtimeBtn();
    toast(S.ptime ? "已显示精确时间（右上角）" : "已隐藏精确时间");
  });
  function refreshBubbleBtn() {
    $("btn-bubble").classList.toggle("active", S.bubble);
    listEl.classList.toggle("show-bubble", S.bubble);
  }
  $("btn-bubble").addEventListener("click", () => {
    S.bubble = !S.bubble;
    localStorage.setItem("wcd.bubble", S.bubble ? "1" : "0");
    refreshBubbleBtn();
    toast(S.bubble ? "已开启消息气泡" : "已关闭消息气泡");
  });
  function refreshAttitudeBtn() {
    $("btn-attitude").classList.toggle("active", S.attitude);
    listEl.classList.toggle("show-attitude", S.attitude);
  }
  $("btn-attitude").addEventListener("click", () => {
    S.attitude = !S.attitude;
    localStorage.setItem("wcd.attitude", S.attitude ? "1" : "0");
    refreshAttitudeBtn();
    toast(S.attitude ? "已显示消息表态" : "已隐藏消息表态");
  });
  function refreshNameColorBtn() {
    const b = $("btn-namecolor");
    const on = S.nameColor === "color";
    b.classList.toggle("active", on);
    b.title = on ? "人名颜色：彩色（点击切换为深灰）" : "人名颜色：深灰（点击切换为彩色）";
  }
  function applyNameColor() {
    listEl.querySelectorAll(".msg .m-name[data-sid], .msg .m-regroup-tag[data-sid]").forEach((n) => {
      n.style.color = S.nameColor === "color" ? colorFor(n.dataset.sid) : "";
    });
  }
  $("btn-namecolor").addEventListener("click", () => {
    S.nameColor = S.nameColor === "color" ? "gray" : "color";
    localStorage.setItem("wcd.namecolor", S.nameColor);
    refreshNameColorBtn();
    applyNameColor();
    toast(S.nameColor === "color" ? "人名颜色：彩色" : "人名颜色：深灰");
  });
  // ── 左栏折叠 / 展开 ──────────────────────────────────
  function applySidebar() {
    const collapsed = localStorage.getItem("wcd.sidebar") === "collapsed";
    $("app").classList.toggle("side-collapsed", collapsed);
    $("side-collapse").classList.toggle("hidden", collapsed);
    $("side-expand").classList.toggle("hidden", !collapsed);
    scheduleSticky(60);   // 主区宽度变化后重算悬浮头像
  }
  $("side-collapse").addEventListener("click", () => {
    localStorage.setItem("wcd.sidebar", "collapsed");
    applySidebar();
    $("side-expand").title = "展开群列表";
  });
  $("side-expand").addEventListener("click", () => {
    localStorage.setItem("wcd.sidebar", "open");
    // 窄屏 + 右栏打开时用户仍要左栏：尊重这次选择，本轮不再自动折叠
    if (NARROW_MQ.matches && !$("panel").classList.contains("hidden")) sideManual = true;
    applySidebar();
  });
  // ── 本群提醒设置（按群细分过滤；只影响系统通知）────────────────
  const NF = {
    gid: 0, mode: "all", followed: new Map(), keywords: [],
    members: [], membersLoaded: false, membersBusy: false, membersToken: 0, membersSource: "",
  };

  function nfFollowSummary() {
    const names = [...NF.followed.values()];
    return names.length
      ? `已选 ${names.length} 人：${names.slice(0, 6).join("、")}${names.length > 6 ? " 等" : ""}`
      : "还没有选择关注的人";
  }
  function nfRenderKeywords() {
    const box = $("nf-kw-chips");
    if (!box) return;
    box.innerHTML = NF.keywords.map((k, i) =>
      `<span class="nf-chip">${esc(k)}<button type="button" data-kw-i="${i}" title="删除关键字" aria-label="删除关键字">✕</button></span>`
    ).join("");
    box.classList.toggle("hidden", !NF.keywords.length);
  }
  function nfEffectiveParts() {
    const parts = [];
    if ($("nf-follow").checked && NF.followed.size) parts.push("关注的人");
    if ($("nf-mention").checked) parts.push("@我");
    if ($("nf-admins").checked) parts.push("群主/管理员");
    if ($("nf-guest").checked) parts.push("特邀嘉宾");
    if ($("nf-keyword").checked && NF.keywords.length) parts.push("关键字");
    if ($("nf-redpacket").checked) parts.push("红包");
    return parts;
  }
  function nfSetEnabledNote() {
    const box = $("nf-enabled-note");
    if (!box) return;
    if (typeof Notification === "undefined") {
      box.textContent = "当前浏览器不支持系统通知，只能保存提醒规则。";
    } else if (S.notif) {
      box.textContent = "页面隐藏时，用系统通知提醒你；关闭后所有群都不弹通知。";
    } else {
      box.textContent = "桌面通知当前关闭：下面的规则会保存，但需要打开此开关才会生效。";
    }
  }
  function nfSync() {
    if (!NF.gid) return;
    const all = NF.mode === "all";
    $("nf-mode-all").checked = all;
    $("nf-mode-selected").checked = !all;
    $("nf-mode-all-card").classList.toggle("on", all);
    $("nf-mode-selected-card").classList.toggle("on", !all);
    $("nf-rules").classList.toggle("disabled", all);
    ["nf-follow", "nf-mention", "nf-admins", "nf-guest", "nf-keyword", "nf-redpacket"].forEach((id) => {
      $(id).disabled = all;
    });
    const followOn = !all && $("nf-follow").checked;
    const kwOn = !all && $("nf-keyword").checked;
    $("nf-follow-body").classList.toggle("hidden", !followOn);
    $("nf-keyword-body").classList.toggle("hidden", !kwOn);
    if (!followOn) $("nf-follow-panel").classList.add("hidden");
    $("nf-followed-summary").textContent = nfFollowSummary();

    const parts = nfEffectiveParts();
    const count = parts.length;
    const sel = $("nf-selection");
    const off = !S.notif;
    const badge = off ? ' <span class="nf-off">桌面通知未开启</span>' : "";
    if (all) sel.innerHTML = "全部消息" + badge;
    else if (!count) sel.innerHTML = "一个类型都没选：本群不提醒" + badge;
    else sel.innerHTML = `已选 ${count} 类` + badge;
    sel.classList.toggle("warn", !all && !count);
    $("nf-follow-pick").textContent = NF.followed.size ? "修改" : "选择";
    $("nf-scope-note").textContent = all ? "全部消息" : (count ? `${count} 类消息` : "不提醒");

    if (all) {
      $("nf-hint").textContent = "这个群的每条新消息都会提醒（自己发的除外）。";
    } else {
      const missing = [];
      if ($("nf-follow").checked && !NF.followed.size) missing.push("「关注的人」还没选具体成员");
      if ($("nf-keyword").checked && !NF.keywords.length) missing.push("「关键字」还没输入内容");
      if (!count) {
        $("nf-hint").textContent = `一个类型都没选${missing.length ? "（" + missing.join("；") + "）" : ""}：这个群不会弹通知，未读仍会照常累计。`;
      } else if (missing.length) {
        $("nf-hint").textContent = missing.join("；") + "，这些项暂时不会命中；其余已选类型照常生效。";
      } else {
        $("nf-hint").textContent = "";
      }
    }
  }

  function refreshGroupNotifyBtn() {
    const b = $("btn-group-notify");
    if (!b) return;
    const g = groupById(S.current);
    const show = !S.merge && !!g;
    b.hidden = !show;
    if (!show) return;
    const rule = notifRuleFor(S.current);
    const summary = nfRuleSummary(rule);
    b.classList.toggle("active", rule.mode === "selected");
    const dot = $("cg-notify-dot");
    if (dot) dot.classList.toggle("hidden", rule.mode !== "selected");
    b.title = `本群提醒：${summary}${S.notif ? "" : "（桌面通知未开启）"}；点击设置`;
  }

  function openNotifDialog(gid) {
    gid = Number(gid);
    const g = groupById(gid);
    if (!g) { toast("请先选择一个群，再设置本群提醒"); return; }
    const dlg = $("notif-dialog");
    if (!dlg) return;
    NF.gid = gid;
    const rule = notifRuleFor(gid);
    NF.mode = rule.mode;
    NF.followed = new Map(rule.followed.map((x) => [Number(x.id), x.name || String(x.id)]));
    NF.keywords = rule.keywords.slice();
    NF.members = [];
    NF.membersLoaded = false;
    NF.membersBusy = false;
    NF.membersSource = "";

    $("nf-title").textContent = "本群提醒";
    $("nf-desc").textContent = `只对「${g.name}」生效；页面隐藏时用系统通知提醒。`;
    const noNotify = typeof Notification === "undefined";
    $("nf-enabled").checked = !!S.notif;
    $("nf-enabled").disabled = noNotify;
    nfSetEnabledNote();

    $("nf-follow").checked = rule.follow;
    $("nf-mention").checked = rule.mention;
    $("nf-admins").checked = rule.admins;
    $("nf-guest").checked = rule.guest;
    $("nf-keyword").checked = rule.keyword;
    $("nf-redpacket").checked = rule.redpacket;
    const roles = nfRoleIds(gid);
    $("nf-admins-desc").textContent = roles.length
      ? `当前识别到 ${roles.length} 人（群主/管理员）`
      : "当前还没有识别到群主/管理员，这一项暂时不会命中";
    const guestIds = nfGuestIds(gid);
    $("nf-guest-desc").textContent = guestIds.length
      ? `当前识别到 ${guestIds.length} 位特邀嘉宾`
      : "当前没有特邀嘉宾";

    $("nf-follow-search").value = "";
    $("nf-follow-list").innerHTML = "";
    $("nf-follow-note").textContent = "";
    $("nf-follow-panel").classList.add("hidden");
    $("nf-kw-input").value = "";
    nfRenderKeywords();
    nfSync();
    try { dlg.showModal(); } catch (e) { dlg.setAttribute("open", ""); }
  }

  function closeNotifDialog() {
    const dlg = $("notif-dialog");
    if (!dlg) return;
    $("nf-follow-panel").classList.add("hidden");
    if (dlg.open) dlg.close(); else dlg.removeAttribute("open");
    stSubDialogClosed(dlg);
  }

  // 官方 query_group.json 全量成员（群主/管理员/嘉宾 + 全部成员，约 0.1s）；
  // 旧版后端没有 /api/group_members 时回落到本地发言人，保证弹窗不空。
  // 本群提醒 / 本群黑名单两个弹窗共用：只负责取数 + 归一化，角色映射顺手写回 S。
  async function fetchGroupMembers(gid) {
    let d;
    let source = "official";
    try {
      d = await api(`/api/group_members?gid=${encodeURIComponent(gid)}`);
    } catch (e) {
      source = "local";
      d = await api(`/api/members?gid=${encodeURIComponent(gid)}`);
    }
    if (d && typeof d.source === "string") source = d.source;
    const owner = Number(d.owner || (S.owners && S.owners[String(gid)]) || 0);
    if (d.owner) S.owners[String(gid)] = owner;
    if (Array.isArray(d.admins)) S.admins[String(gid)] = d.admins;
    if (Array.isArray(d.guests)) S.guests[String(gid)] = d.guests;
    const members = (Array.isArray(d.items) ? d.items : []).map((m) => {
      const id = Number(m.sender_id || m.uid || 0);
      const isOwner = !!m.owner || m.role === "owner" || (!!owner && id === owner);
      const isAdmin = !!m.admin || m.role === "admin";
      const isGuest = !!m.guest || m.role === "guest";
      return {
        id,
        name: String(m.sender_name || m.name || id),
        jp: String(m.jp || ""),
        owner: isOwner,
        admin: isAdmin,
        guest: isGuest,
        role: isOwner ? "owner" : isAdmin ? "admin" : isGuest ? "guest" : "member",
      };
    }).filter((m) => m.id);
    return { members, source };
  }

  async function nfLoadMembers() {
    if (NF.membersLoaded || NF.membersBusy) { nfRenderMembers(); return; }
    const gid = NF.gid;
    const token = ++NF.membersToken;
    NF.membersBusy = true;
    NF.membersSource = "";
    const box = $("nf-follow-list");
    box.innerHTML = '<div class="gs-loading">正在读取成员…</div>';
    try {
      const got = await fetchGroupMembers(gid);
      if (token !== NF.membersToken || NF.gid !== gid) return;   // 等待期间关了弹窗/换了群
      NF.members = got.members;
      NF.membersSource = got.source;
      NF.membersLoaded = true;
      NF.followed.forEach((name, id) => {
        const hit = NF.members.find((m) => Number(m.id) === Number(id));
        if (hit && hit.name) NF.followed.set(Number(id), hit.name);
      });
      nfRenderMembers();
      nfSync();
    } catch (e) {
      if (token !== NF.membersToken || NF.gid !== gid) return;
      box.innerHTML = '<div class="gs-error"><span>成员读取失败，请稍后重试。</span></div>';
    } finally {
      if (token === NF.membersToken) NF.membersBusy = false;
    }
  }

  function nfRenderMembers() {
    const box = $("nf-follow-list");
    if (!box) return;
    const q = ($("nf-follow-search").value || "").trim().toLowerCase();
    const rows = NF.members.filter((m) => {
      if (!q) return true;
      return String(m.name || "").toLowerCase().includes(q) || String(m.id || "").includes(q);
    });
    // 官方接口已按 sort_by_jp 返回：群主/管理员置顶、其余按名字拼音升序，直接沿用服务端顺序，
    // 不要再用 Intl.Collator 重排（numeric 会把 0123… 当成超大数字排到最后，破坏拼音顺序）。
    // 只有旧后端回落到本地发言人（按消息数）时，才在前端按名字补一次排序。
    if (NF.membersSource !== "official") {
      const rank = (m) => (m.owner ? 0 : m.admin ? 1 : 2);
      const coll = new Intl.Collator("zh-Hans-CN", { sensitivity: "base" });
      rows.sort((a, b) =>
        (rank(a) - rank(b)) ||
        coll.compare(String(a.name), String(b.name)) ||
        (a.id - b.id));
    }
    if (!rows.length) {
      box.innerHTML = `<div class="gs-empty">${NF.members.length ? "没有匹配的成员" : "暂时读取不到成员"}</div>`;
      return;
    }
    box.innerHTML = rows.map((m) => {
      const on = NF.followed.has(m.id);
      const tags = [];
      if (m.owner) tags.push('<span class="m-owner-tag">群主</span>');
      else {
        if (m.admin) tags.push('<span class="m-admin-tag">管理员</span>');
        if (m.guest) tags.push('<span class="m-guest-tag">特邀嘉宾</span>');
      }
      return `<label class="gs-item"><input type="checkbox" data-follow-id="${m.id}"${on ? " checked" : ""}>` +
        `<span class="gs-item-main"><span class="gs-item-name">${esc(m.name)}</span></span>` +
        `<span class="nf-member-tags">${tags.join("")}</span></label>`;
    }).join("");
    const src = NF.membersSource === "official" ? "群成员" : "本地发言人";
    $("nf-follow-note").textContent = `共 ${NF.members.length} 位${src}` +
      (NF.membersSource === "official" ? "；群主和管理员置顶，其余按名字排序" : "") +
      "；只提醒勾选的人。";
  }

  function nfAddKeyword() {
    const input = $("nf-kw-input");
    if (!input) return;
    const raw = String(input.value || "");
    let changed = false;
    raw.split(/[，,、;；\n]/).forEach((x) => {
      const k = x.trim().slice(0, 40);
      if (k && !NF.keywords.includes(k) && NF.keywords.length < 20) {
        NF.keywords.push(k);
        changed = true;
      }
    });
    if (raw.trim()) input.value = "";
    if (changed) { nfRenderKeywords(); nfSync(); }
  }

  async function nfToggleEnabled() {
    const box = $("nf-enabled");
    if (!box.checked) {
      S.notif = false;
      localStorage.setItem("wcd.notif", "0");
      refreshNotifyBtn();
      nfSetEnabledNote();
      nfSync();
      return;
    }
    if (typeof Notification === "undefined") { box.checked = false; toast("当前浏览器不支持通知"); return; }
    let p = Notification.permission;
    if (p !== "granted") {
      try { p = await Notification.requestPermission(); } catch (e) { p = "denied"; }
    }
    if (p === "granted") {
      S.notif = true;
      localStorage.setItem("wcd.notif", "1");
      refreshNotifyBtn();
      nfSetEnabledNote();
      nfSync();
    } else {
      box.checked = false;
      S.notif = false;
      localStorage.setItem("wcd.notif", "0");
      refreshNotifyBtn();
      nfSetEnabledNote();
      nfSync();
      toast("浏览器未授权通知权限");
    }
  }

  function nfSave() {
    if (!NF.gid) return;
    nfAddKeyword();
    const rule = {
      mode: NF.mode,
      follow: $("nf-follow").checked,
      followed: [...NF.followed.entries()].map(([id, name]) => ({ id: Number(id), name: String(name || "") })),
      mention: $("nf-mention").checked,
      admins: $("nf-admins").checked,
      guest: $("nf-guest").checked,
      keyword: $("nf-keyword").checked,
      keywords: NF.keywords.slice(),
      redpacket: $("nf-redpacket").checked,
    };
    S.notifRules[String(NF.gid)] = rule;
    writeNotifRules(S.notifRules);
    refreshGroupNotifyBtn();
    const summary = nfRuleSummary(rule);
    let msg = "已保存：全部消息";
    if (rule.mode !== "all") msg = summary === "本群不提醒" ? "已保存：本群不会弹通知" : `已保存：${summary}`;
    if (!S.notif) msg += "（桌面通知未开启，暂不生效）";
    toast(msg);
    closeNotifDialog();
  }

  (function bindNotifDialog() {
    const btn = $("btn-group-notify");
    if (btn) btn.addEventListener("click", () => openNotifDialog(S.current));
    const dlg = $("notif-dialog");
    if (!dlg) return;
    $("nf-close").addEventListener("click", closeNotifDialog);
    $("nf-cancel").addEventListener("click", closeNotifDialog);
    $("nf-save").addEventListener("click", nfSave);
    dlg.addEventListener("close", () => {
      $("nf-follow-panel").classList.add("hidden");
      NF.gid = 0;
    });
    $("nf-mode-all").addEventListener("change", () => {
      if ($("nf-mode-all").checked) { NF.mode = "all"; nfSync(); }
    });
    $("nf-mode-selected").addEventListener("change", () => {
      if ($("nf-mode-selected").checked) { NF.mode = "selected"; nfSync(); }
    });
    ["nf-follow", "nf-mention", "nf-admins", "nf-guest", "nf-keyword", "nf-redpacket"].forEach((id) => {
      $(id).addEventListener("change", nfSync);
    });
    $("nf-follow-pick").addEventListener("click", () => {
      const panel = $("nf-follow-panel");
      if (!panel.classList.contains("hidden")) { panel.classList.add("hidden"); return; }
      panel.classList.remove("hidden");
      nfLoadMembers();
      $("nf-follow-search").focus();
    });
    $("nf-follow-search").addEventListener("input", nfRenderMembers);
    $("nf-follow-list").addEventListener("change", (e) => {
      const cb = e.target.closest("input[data-follow-id]");
      if (!cb) return;
      const id = Number(cb.dataset.followId);
      const hit = NF.members.find((m) => Number(m.id) === id);
      if (cb.checked) NF.followed.set(id, (hit && hit.name) || String(id));
      else NF.followed.delete(id);
      nfSync();
    });
    $("nf-kw-input").addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Enter" || e.key === "，" || e.key === "," || e.key === "、" || e.key === ";" || e.key === "；") {
        e.preventDefault();
        nfAddKeyword();
      } else if (e.key === "Backspace" && !e.target.value && NF.keywords.length) {
        NF.keywords.pop();
        nfRenderKeywords();
        nfSync();
      }
    });
    $("nf-kw-chips").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-kw-i]");
      if (!b) return;
      NF.keywords.splice(Number(b.dataset.kwI), 1);
      nfRenderKeywords();
      nfSync();
    });
    $("nf-enabled").addEventListener("change", nfToggleEnabled);
  })();


  // ── 群聊消息黑名单（按群；只影响本机显示）─────────────────
  // 规则：gid -> {mode:"raw"|"capsule"|"compact"|"fold"|"hide", ids:[{id,name,mode?}]}，
  // 存 localStorage["wcd.blacklist"]。黑名单与「消息呈现」共用同一套五档，
  // 默认隐藏（hide）；成员可用自己的 mode 覆盖；旧 blur/hide/drop 兼容映射为 精简/折叠/隐藏。
  const BLK_TIERS = ["raw", "capsule", "compact", "fold", "hide"];
  const BLK = {
    gid: 0, mode: "hide", ids: new Map(), modes: new Map(),
    members: [], membersLoaded: false, membersBusy: false, membersToken: 0, membersSource: "",
  };
  let BLK_IDX = new Map();          // gid -> {mode, set, modes}：渲染时按消息查，避免每条都归一化

  function blkNormMode(m, def) {
    if (m === "blur") return "compact";
    if (m === "drop") return "hide";
    if (BLK_TIERS.indexOf(m) >= 0) return m;
    return def;
  }
  function blkNormalize(rule) {
    const src = rule && typeof rule === "object" ? rule : {};
    const mode = blkNormMode(src.mode, "hide");
    const list = Array.isArray(src.ids) ? src.ids : [];
    const seen = new Set();
    const ids = [];
    list.forEach((x) => {
      const raw = x && typeof x === "object" ? x.id : x;
      const id = Number(raw);
      if (!Number.isFinite(id) || id <= 0 || seen.has(id)) return;
      seen.add(id);
      const it = { id, name: String((x && typeof x === "object" && x.name) || "") };
      // 每位成员可单独覆盖本群默认方式（缺省 = 跟随默认）
      const rawM = x && typeof x === "object" ? x.mode : "";
      const m = rawM ? blkNormMode(rawM, "") : "";
      if (m) it.mode = m;
      ids.push(it);
    });
    return { mode, ids };
  }
  function blkRuleFor(gid) {
    return blkNormalize((S.blacklist || {})[String(gid)]);
  }
  function blkInvalidate() { BLK_IDX = new Map(); }
  function blkModeName(mode) {
    const m = blkNormMode(mode, "hide");
    return PRESENT_TREAT_LABEL[m] || "隐藏";
  }
  // 某条消息命中的黑名单档位（""=不在黑名单 / 系统胶囊、红包豁免）
  // 撤回通知（kind=recall，331/344）的 sender 就是撤回人 → 跟随黑名单，别再漏出来
  function blkEffectiveMode(m) {
    if (SC_STATIC || !m) return "";
    if (m.kind === "system" || m.kind === "redpacket") return "";
    const gid = Number(m.gid || 0);
    const idx = blkIndexFor(gid);
    if (!idx.set.size) return "";
    const sid = Number(m.sender_id);
    if (!idx.set.has(sid)) return "";
    return (idx.modes && idx.modes.get(sid)) || idx.mode || "hide";
  }
  // 「隐藏」：渲染阶段直接跳过这条消息（不是先渲染再藏），
  // 这样连发分组/头像/日期分隔都按“没有这条”重新算；系统胶囊（撤回/红包等）不套用。
  function blkDropped(m) {
    if (SC_STATIC || !m) return false;
    if (typeof presentDropped === "function" && presentDropped(m)) return true;
    return blkEffectiveMode(m) === "hide";
  }
  // 「精简/折叠/胶囊」且用户没有展开的那条：内容不该进分享图 / AI 上下文。
  function blkIsHidden(m) {
    if (SC_STATIC || !m) return false;
    const eff = blkEffectiveMode(m);
    if (!eff || eff === "raw" || eff === "hide") return false;
    if (S.blkOpen && (S.blkOpen.has(Number(m.gid) + ":" + String(m.mid)) || m._target)) return false;
    if (S.presentOpen && (S.presentOpen.has("pf:compact:" + String(m.mid)) || S.presentOpen.has("pf:cap:" + String(m.mid)))) return false;
    return true;
  }
  function blkIndexFor(gid) {
    const key = String(gid);
    let it = BLK_IDX.get(key);
    if (!it) {
      const rule = blkNormalize((S.blacklist || {})[key]);
      const modes = new Map();
      rule.ids.forEach((x) => { if (x.mode) modes.set(Number(x.id), x.mode); });
      it = { mode: rule.mode, set: new Set(rule.ids.map((x) => Number(x.id))), modes };
      BLK_IDX.set(key, it);
    }
    return it;
  }

  // 旧版本地遮罩实现已并入统一「消息呈现」五档引擎（渲染时按 pcat 套用）；
  // 保留同名入口给旧调试钩子/调用点，触发统一重刷即可。
  function blkApplyToNode(wrap, m) {
    if (!wrap || !m) return;
  }
  // 保存黑名单后把当前视图重刷（不丢滚动位置）
  function refreshBlockMasks() {
    if (typeof applyCompaction === "function") applyCompaction();
    if (S.merge && listEl.classList.contains("merged-cols")) scheduleMgSettle(60);
    scheduleSticky(60);
  }

  // 「完全不显示」会改变消息条数与连发分组，遮罩式刷新不够：整表重建，
  // 但先把当前浏览位置存下来（贴底就继续贴底，否则按顶部消息锚回去）。
  function blkRerender() {
    if (!S.items || !S.items.length) { refreshBlockMasks(); return; }
    let cache = null;
    if (S.mode === "live") {
      saveViewState();
      cache = S.groupCache[S.merge ? "merge" : S.current] || null;
    }
    renderAll(S.items);
    if (S.merge) scheduleMgSettle(80);
    if (cache) {
      if (cache.atBottom) scrollToBottom(false, true);
      else restoreScroll(cache);
    } else {
      scheduleSticky(60);
    }
  }

  function refreshGroupBlockBtn() {
    const b = $("btn-group-block");
    if (!b) return;
    const g = groupById(S.current);
    const show = !S.merge && !!g;
    b.hidden = !show;
    if (!show) return;
    const idx = blkIndexFor(S.current);
    const n = idx.set.size;
    b.classList.toggle("active", n > 0);
    const dot = $("cg-block-dot");
    if (dot) dot.classList.toggle("hidden", n === 0);
    b.title = n
      ? `本群黑名单：${n} 人，消息默认${blkModeName(idx.mode)}；点击设置`
      : "本群黑名单：还没有设置；点击选择不想看谁的消息";
  }

  function blkSync() {
    const n = BLK.ids.size;
    const mode = BLK.mode;
    $("blk-selection").textContent = n ? `已选 ${n} 人` : "未选择任何人（黑名单不生效）";
    $("blk-count").textContent = n ? `${n} 人在名单里` : "名单为空";
    BLK_TIERS.forEach((t) => {
      const r = $("blk-mode-" + t), c = $("blk-mode-" + t + "-card");
      if (r) r.checked = mode === t;
      if (c) c.classList.toggle("on", mode === t);
    });
    $("blk-mode-note").textContent = blkModeName(mode);
    const how = mode === "hide" ? "完全隐藏（不会留下「点开」入口）"
      : mode === "raw" ? "原文（直接显示原始正文）"
      : mode === "capsule" ? "胶囊（收成一条小胶囊，点一下展开）"
      : mode === "compact" ? "精简（保留头像和发言人，正文压缩成一行）" : "折叠（连续多条合并成汇总胶囊）";
    $("blk-hint").textContent = n
      ? `这个群里这 ${n} 人的消息默认${how}${mode === "hide" ? "。" : "，点一下即可看原文。"}`
      : "一个都没选：本群消息正常显示。";
  }

  function closeBlkDialog() {
    const dlg = $("blk-dialog");
    if (!dlg) return;
    if (dlg.open) dlg.close(); else dlg.removeAttribute("open");
    stSubDialogClosed(dlg);
  }

  function openBlkDialog(gid) {
    gid = Number(gid);
    const g = groupById(gid);
    if (!g) { toast("请先选择一个群，再设置本群黑名单"); return; }
    const dlg = $("blk-dialog");
    if (!dlg) return;
    BLK.gid = gid;
    const rule = blkRuleFor(gid);
    BLK.mode = rule.mode;
    BLK.ids = new Map(rule.ids.map((x) => [Number(x.id), x.name || String(x.id)]));
    BLK.modes = new Map(rule.ids.filter((x) => x.mode).map((x) => [Number(x.id), x.mode]));
    BLK.members = [];
    BLK.membersLoaded = false;
    BLK.membersBusy = false;
    BLK.membersSource = "";
    BLK.membersToken++;
    $("blk-title").textContent = "本群黑名单";
    $("blk-desc").textContent = `只对「${g.name}」生效；名单里的人发言默认${blkModeName(rule.mode)}，${rule.mode === "hide" ? "像没收到一样不显示。" : "点一下即可查看原文。"}`;
    $("blk-search").value = "";
    $("blk-list").innerHTML = '<div class="gs-loading">正在读取成员…</div>';
    $("blk-note").textContent = "";
    blkSync();
    try { dlg.showModal(); } catch (e) { dlg.setAttribute("open", ""); }
    blkLoadMembers();
  }

  async function blkLoadMembers() {
    if (BLK.membersLoaded || BLK.membersBusy) { blkRenderMembers(); return; }
    const gid = BLK.gid;
    const token = ++BLK.membersToken;
    BLK.membersBusy = true;
    BLK.membersSource = "";
    try {
      const got = await fetchGroupMembers(gid);
      if (token !== BLK.membersToken || BLK.gid !== gid) return;   // 等待期间换了群/关了弹窗
      BLK.members = got.members;
      BLK.membersSource = got.source;
      BLK.membersLoaded = true;
      BLK.ids.forEach((name, id) => {          // 名单里的旧名字用官方资料刷新
        const hit = BLK.members.find((m) => Number(m.id) === Number(id));
        if (hit && hit.name) BLK.ids.set(Number(id), hit.name);
      });
      blkRenderMembers();
      blkSync();
    } catch (e) {
      if (token !== BLK.membersToken || BLK.gid !== gid) return;
      $("blk-list").innerHTML = '<div class="gs-error"><span>成员读取失败，请稍后重试。</span></div>';
    } finally {
      if (token === BLK.membersToken) BLK.membersBusy = false;
    }
  }

  function blkRenderMembers() {
    const box = $("blk-list");
    if (!box) return;
    const q = ($("blk-search").value || "").trim().toLowerCase();
    const rows = BLK.members.filter((m) => {
      if (!q) return true;
      return String(m.name || "").toLowerCase().includes(q) || String(m.id || "").includes(q);
    });
    // 官方接口按 sort_by_jp 返回（群主/管理员置顶、其余按拼音），不要重排；
    // 只有回落到本地发言人（按消息数）时才在前端按名字补一次排序。
    if (BLK.membersSource !== "official") {
      const rank = (m) => (m.owner ? 0 : m.admin ? 1 : 2);
      const coll = new Intl.Collator("zh-Hans-CN", { sensitivity: "base" });
      rows.sort((a, b) =>
        (rank(a) - rank(b)) ||
        coll.compare(String(a.name), String(b.name)) ||
        (a.id - b.id));
    }
    if (!rows.length) {
      box.innerHTML = `<div class="gs-empty">${BLK.members.length ? "没有匹配的成员" : "暂时读取不到成员"}</div>`;
      return;
    }
    box.innerHTML = rows.map((m) => {
      const on = BLK.ids.has(m.id);
      const tags = [];
      if (m.owner) tags.push('<span class="m-owner-tag">群主</span>');
      else {
        if (m.admin) tags.push('<span class="m-admin-tag">管理员</span>');
        if (m.guest) tags.push('<span class="m-guest-tag">特邀嘉宾</span>');
      }
      return `<label class="gs-item"><input type="checkbox" data-blk-id="${m.id}"${on ? " checked" : ""}>` +
        `<span class="gs-item-main"><span class="gs-item-name">${esc(m.name)}</span></span>` +
        `<span class="nf-member-tags">${tags.join("")}</span></label>`;
    }).join("");
    const src = BLK.membersSource === "official" ? "群成员" : "本地发言人";
    $("blk-note").textContent = `共 ${BLK.members.length} 位${src}` +
      (BLK.membersSource === "official" ? "；群主和管理员置顶，其余按名字排序" : "") +
      "；勾选后保存即生效。";
  }

  function blkSave() {
    if (!BLK.gid) return;
    const gid = String(BLK.gid);
    const before = blkRuleFor(BLK.gid);
    const ids = [...BLK.ids.entries()].map(([id, name]) => {
      const it = { id: Number(id), name: String(name || "") };
      const m = BLK.modes.get(Number(id));
      if (BLK_TIERS.indexOf(m) >= 0) it.mode = m;
      return it;
    });
    if (ids.length) S.blacklist[gid] = { mode: BLK.mode, ids };
    else delete S.blacklist[gid];
    writeBlacklist(S.blacklist);
    blkInvalidate();
    refreshGroupBlockBtn();
    if (prBlkDropSig(before) !== prBlkDropSig(blkRuleFor(BLK.gid))) blkRerender();
    else applyCompaction();
    toast(ids.length
      ? `已保存：本群 ${ids.length} 人的消息默认${blkModeName(BLK.mode)}`
      : "已清空本群黑名单");
    closeBlkDialog();
  }

  (function bindBlkDialog() {
    const btn = $("btn-group-block");
    if (btn) btn.addEventListener("click", () => openBlkDialog(S.current));
    const dlg = $("blk-dialog");
    if (!dlg) return;
    $("blk-close").addEventListener("click", closeBlkDialog);
    $("blk-cancel").addEventListener("click", closeBlkDialog);
    $("blk-save").addEventListener("click", blkSave);
    dlg.addEventListener("close", () => { BLK.gid = 0; });
    BLK_TIERS.forEach((t) => {
      const r = $("blk-mode-" + t);
      if (r) r.addEventListener("change", () => {
        if (r.checked) { BLK.mode = t; blkSync(); }
      });
    });
    $("blk-search").addEventListener("input", blkRenderMembers);
    $("blk-list").addEventListener("change", (e) => {
      const cb = e.target.closest("input[data-blk-id]");
      if (!cb) return;
      const id = Number(cb.dataset.blkId);
      const hit = BLK.members.find((m) => Number(m.id) === id);
      if (cb.checked) BLK.ids.set(id, (hit && hit.name) || String(id));
      else { BLK.ids.delete(id); BLK.modes.delete(id); }
      blkSync();
    });
  })();

  // ── 统一「消息呈现」面板（减弱 / 加强各类消息）────────────────────
  let prBlkGid = 0;                 // 面板内黑名单当前正在编辑的群（合并视图可选）
  let prNotifGid = 0;               // 面板内提醒规则当前正在编辑的群
  let prTab = "reduce";             // 当前标签页：reduce=减弱 / enhance=加强
  function prTrackHtml(attr, cur, opts, aria) {
    const idx = Math.max(0, opts.findIndex((o) => o[0] === cur));
    let h = `<div class="pr-track" role="radiogroup" ${attr} data-t="${esc(cur || (opts[0] && opts[0][0]) || "")}" ` +
      `style="--n:${opts.length};--idx:${idx}" aria-label="${esc(aria || "")}">` +
      `<span class="pr-track-thumb" aria-hidden="true"></span>`;
    opts.forEach(([val, label]) => {
      const on = val === cur;
      h += `<button type="button" class="pr-track-btn${on ? " is-on" : ""}" role="radio" ` +
        `data-pr-val="${esc(val)}" aria-checked="${on ? "true" : "false"}" tabindex="${on ? "0" : "-1"}" ` +
        `title="${esc(label)}">${esc(label)}</button>`;
    });
    h += `</div>`;
    return h;
  }
  let prPreviewKey = "greet";
  const PR_PV_SAMPLES = {
    "greet": ["群友", "早安～", false],
    "night": ["群友", "晚安，好梦", false],
    "rp:thanks": ["群友", "1.88元，@群友 谢谢老板", false],
    "redpacket": ["群友", "🧧 群友 发了一个红包", false],
    "rp:lucky": ["群友", "群友 是本轮最佳手气", true],
    "rp:got": ["群友", "你领取了 群友 的红包", true],
    "sys:fraud": ["群友", "谨防诈骗：请勿向陌生人转账或泄露验证码", true],
    "sys:join": ["群友", "新成员 群友 加入了群", true],
    "sys:levelup": ["群友", "恭喜 群友 升级至 LV.10", true],
    "sys:title:early": ["群友", "恭喜 群友 获得「早鸟」标识", true],
    "sys:title:night": ["群友", "恭喜 群友 获得「夜猫」标识", true],
    "sys:title:lark": ["群友", "恭喜 群友 获得「百灵」标识", true],
    "sys:title:dragon": ["群友", "恭喜 群友 获得「龙王」标识", true],
    "sys:title:koi": ["群友", "恭喜 群友 获得「锦鲤」标识", true],
    "sys:title:other": ["群友", "恭喜 群友 获得称号标识", true],
    "sys:mute": ["群友", "群主 开启了全员禁言", true],
    "sys:checkin": ["群友", "群友 完成今日签到", true],
    "sys:weibo": ["群友", "群友 发布了新微博，快来围观吧！", true],
    "recall": ["群友", "群友 撤回了一条消息", true],
    "sys:other": ["群友", "群公告：本周活动安排已更新", true],
    "content:festival": ["群友", "🎉 中秋快乐，月圆人团圆，祝大家阖家幸福！", false],
    "content:keyword": ["群友", "这条消息里包含了你设置的关键词。", false],
  };
  const PR_PV_RAW = {
    "greet": "早",
    "night": "晚上好",
    "rp:thanks": "1.88元，@群友 谢谢老板",
    "redpacket": "收到红包消息，请在手机上查看",
    "sys:fraud": "涉及资金问题请务必提高警惕，谨防诈骗。{{cases.DATA}}",
    "sys:join": "{{nick.DATA}} 加入了群",
    "sys:levelup": "恭喜{{nick.DATA}}升级至{{level.DATA}}",
    "sys:title:early": "恭喜{{nick.DATA}}今日获得“{{title.DATA}}”标识",
  };
  const PR_OPT_SAMPLES = {
    linkCards: {
      raw: "分享微博：http://t.cn/A6xxxx 领导要求43秒无删减剪成30秒",
      official: '<div class="pr-pv-bubble">分享微博：<a href="#" onclick="return false">网页链接</a></div>',
      enhanced: '<div class="m-card pr-pv-card"><div class="c-main"><div class="c-top"><span class="c-badge weibo">微博</span><span class="c-byline">博主名</span><span class="c-time">12月1日 10:55</span></div><div class="c-desc">领导要求43秒无删减剪成30秒</div><div class="pr-pv-card-pic">▣ 附图 / ▶ 视频 / ↪ 原博</div><div class="c-url">weibo.com</div></div></div>',
    },
    quoteParse: {
      raw: "//@群友：被引用的原消息正文…\n我的回复",
      official: '<div class="pr-pv-bubble">//@群友：被引用的原消息正文…<br>我的回复</div>',
      enhanced: '<div class="pr-pv-quote"><div class="quote-block"><div class="q-body"><span class="q-jump pr-pv-qjump">↩</span><span class="q-author q-resolved">群友：</span><span class="q-text">被引用的原消息正文…</span></div></div><div class="pr-pv-bubble">我的回复</div></div>',
    },
    textEnhance: {
      raw: "早安[太阳] @群友",
      official: '<span class="pr-pv-bubble">早安 <span class="emoji pr-pv-emoji">[太阳]</span> @群友</span>',
      enhanced: '<span class="pr-pv-bubble">早安 <span class="emoji pr-pv-emoji">[太阳]</span> <span class="mention">@群友</span></span>',
    },
    systemTemplate: {
      raw: "恭喜{{nick.DATA}}今日获得“{{title.DATA}}”标识",
      official: '<div class="pr-pv-sys"><span class="pr-pv-pill">恭喜 <a href="#" onclick="return false">群友</a> 今日获得“<a href="#" onclick="return false">早鸟</a>”标识</span></div>',
      enhanced: '<div class="pr-pv-sys"><span class="pr-pv-pill">恭喜 <a href="#" onclick="return false"><b>群友</b></a> 今日获得“<a href="#" onclick="return false"><b>早鸟</b></a>”标识</span></div>',
    },
    mediaCards: {
      raw: "分享图片 · [图片]",
      official: '<div class="pr-pv-media"><div class="pr-pv-media-card basic">🖼 图片</div><div class="pr-pv-media-card basic">▶ 视频</div><div class="pr-pv-media-card basic">📄 文件</div></div>',
      enhanced: '<div class="pr-pv-media"><div class="pr-pv-media-card">🖼 图片（点击大图 / 实况）</div><div class="pr-pv-media-card">▶ 视频（封面 + 在线播放）</div><div class="pr-pv-media-card">📄 文件卡片（预览 / 下载）</div></div>',
    },
  };
  function prPvAvatar(name) {
    return `<span class="pr-pv-avatar" aria-hidden="true">${esc(String(name || "群").slice(0, 1))}</span>`;
  }
  function prPvMsgHtml(name, text, bubbleCls) {
    return `<div class="pr-pv-msg">${prPvAvatar(name)}<div class="pr-pv-body">` +
      `<div class="pr-pv-meta"><span class="pr-pv-name2">${esc(name || "群友")}</span>` +
      `<span class="pr-pv-time">14:54</span></div>` +
      `<div class="pr-pv-bubble${bubbleCls ? " " + bubbleCls : ""}">${esc(text)}</div></div></div>`;
  }
  function prPvHiddenHtml() {
    return `<div class="pr-pv-hidden">已隐藏 · 不占位置，也不留入口</div>`;
  }
  function prPvRawHtml(key) {
    if (String(key).indexOf("blk:") === 0) return prPvMsgHtml("群友", "这是被列入黑名单的成员的原始消息正文。", "");
    const row = PR_PV_SAMPLES[key] || PR_PV_SAMPLES.greet;
    const raw = PR_PV_RAW[key] || row[1];
    return prPvMsgHtml(row[0], raw, "");
  }
  function prPvReduceBody(key, mode) {
    const blk = String(key).indexOf("blk:") === 0;
    const key0 = blk ? "greet" : key;
    const row = PR_PV_SAMPLES[key0] || PR_PV_SAMPLES.greet;
    const name = blk ? "群友" : row[0];
    const text = blk ? "这是被列入黑名单的成员的原始消息正文。" : row[1];
    const sys = blk ? false : row[2];
    const label = blk ? "黑名单消息" : (PRESENT_LABEL[key0] || "消息");
    if (mode === "hide") return prPvHiddenHtml();
    if (mode === "raw") return prPvMsgHtml(name, blk ? text : (PR_PV_RAW[key0] || text), "");
    if (mode === "capsule") {
      return `<div class="pr-pv-sys"><span class="pr-pv-pill">${esc(sys ? text : (name + "：" + text))}</span></div>`;
    }
    if (mode === "compact") {
      if (key0 === "rp:thanks" && !blk) {
        return `<div class="pr-pv-msg">${prPvAvatar(name)}<div class="pr-pv-body">` +
          `<div class="pr-pv-meta"><span class="pr-pv-name2">${esc(name)}</span><span class="pr-pv-time">14:54</span></div>` +
          `<span class="rp-summary"><span class="rp-emoji">🧧</span>抢到了 群友 的 1.88 元红包</span></div></div>`;
      }
      return `<div class="pr-pv-msg">${prPvAvatar(name)}<div class="pr-pv-body">` +
        `<div class="pr-pv-meta"><span class="pr-pv-name2">${esc(name)}</span><span class="pr-pv-time">14:54</span></div>` +
        `<span class="prc-hint">${esc(name + "：" + shortTextExcerpt(text, 20))}</span><span class="prc-tag">精简</span></div></div>`;
    }
    const sum = key0 === "greet" && !blk
      ? "🙈 已折叠 3 条打招呼信息（点击展开）"
      : `🙈 已折叠 3 条${label}（点击展开）`;
    return `<div class="pr-pv-summary">${esc(sum)}</div>`;
  }
  function prPvPairHtml(key, mode) {
    return `<div class="pr-pv-compare">` +
      `<div class="pr-pv-col"><div class="pr-pv-cap">原文（接口原始内容）</div><div class="pr-pv-stage">${prPvRawHtml(key)}</div></div>` +
      `<div class="pr-pv-col"><div class="pr-pv-cap">当前效果 · ${esc(PRESENT_TREAT_LABEL[mode] || mode)}</div><div class="pr-pv-stage">${prPvReduceBody(key, mode)}</div></div>` +
      `</div>`;
  }
  function prOptPreviewHtml(k) {
    const sm = PR_OPT_SAMPLES[k] || PR_OPT_SAMPLES.linkCards;
    const cur = presentOpt(k);
    const col = (mode) => `<div class="pr-pv-col${cur === mode ? " is-cur" : ""}">` +
      `<div class="pr-pv-cap">${esc(PRESENT_OPT_LABEL[mode])}${cur === mode ? " · 当前" : ""}</div>` +
      `<div class="pr-pv-stage">${mode === "raw" ? `<div class="pr-pv-rawline">${esc(sm.raw)}</div>` : sm[mode]}</div></div>`;
    return `<div class="pr-pv-compare three">${col("raw")}${col("official")}${col("enhanced")}</div>`;
  }
  function prPreviewRender() {
    const box = $("pr-preview");
    if (!box) return;
    if (prTab === "enhance") {
      const own = presentEnh("ownerBubble");
      const anti = presentEnh("antiRecall");
      const ownerHtml = `<div><div class="pr-pv-cap">群主消息 · ${own ? "橙色气泡开启" : "按普通样式显示"}</div>` +
        `<div class="pr-pv-msg">${prPvAvatar("群主")}<div class="pr-pv-body">` +
        `<div class="pr-pv-meta"><span class="pr-pv-name2">群主</span><span class="pr-pv-tag">群主</span>` +
        `<span class="pr-pv-time">14:54</span></div>` +
        `<div class="pr-pv-bubble${own ? " owner" : ""}">今天的群公告已更新，大家留意一下。</div></div></div></div>`;
      const recallHtml = anti
        ? `<div><div class="pr-pv-cap">防撤回 · 开启（保留原文并标注已撤回）</div>` +
          `<div class="pr-pv-msg pr-pv-recalled">${prPvAvatar("群友")}<div class="pr-pv-body">` +
          `<div class="pr-pv-meta"><span class="pr-pv-name2">群友</span><span class="pr-pv-time">14:54</span>` +
          `<span class="pr-pv-recalltag">已被撤回</span></div>` +
          `<div class="pr-pv-bubble">这条被撤回的消息原文仍保留</div></div></div></div>`
        : `<div><div class="pr-pv-cap">防撤回 · 关闭（原消息原位变为系统提示）</div>` +
          `<div class="pr-pv-sys"><span class="pr-pv-pill">群友 撤回了一条消息</span></div></div>`;
      box.dataset.tab = "enhance";
      box.dataset.key = "enhance";
      box.dataset.mode = (own ? "owner" : "normal") + "|" + (anti ? "keep" : "replace");
      box.innerHTML = `<div class="pr-pv-top"><span class="pr-pv-title">效果预览</span>` +
        `<span class="pr-pv-sub">加强效果 · 群主气泡与防撤回</span>` +
        `<span class="pr-pv-tip">点选下方开关即时变化</span></div>` +
        `<div class="pr-pv-stage"><div class="pr-pv-two">${ownerHtml}${recallHtml}</div></div>`;
      return;
    }
    let key = prPreviewKey || "greet";
    if (key.indexOf("opt:") === 0) {
      const ok = key.slice(4);
      const def = PRESENT_OPT_DEFS.find((x) => x[0] === ok) || [ok, ok, ""];
      box.dataset.tab = "reduce";
      box.dataset.key = key;
      box.dataset.mode = presentOpt(ok);
      box.innerHTML = `<div class="pr-pv-top"><span class="pr-pv-title">效果预览</span>` +
        `<span class="pr-pv-sub">消息展示优化 · ${esc(def[1])} · 当前：${esc(PRESENT_OPT_LABEL[presentOpt(ok)] || presentOpt(ok))}</span>` +
        `<span class="pr-pv-tip">三档对比：原文 / 官方 / 优化</span></div>` +
        `<div class="pr-pv-stage">${prOptPreviewHtml(ok)}</div>`;
      return;
    }
    if (key.indexOf("blk:") === 0) {
      const m = key.slice(4) || "hide";
      const label = (typeof blkModeName === "function" ? blkModeName(m) : m);
      box.dataset.tab = "reduce";
      box.dataset.key = key;
      box.dataset.mode = m;
      box.innerHTML = `<div class="pr-pv-top"><span class="pr-pv-title">效果预览</span>` +
        `<span class="pr-pv-sub">按发言人黑名单 · ${esc(label)}</span>` +
        `<span class="pr-pv-tip">点选下方档位即时变化</span></div>` +
        prPvPairHtml(key, m);
      return;
    }
    if (!PRESENT_LABEL[key]) key = "greet";
    let mode = (S.present && S.present.reduce && S.present.reduce[key]) || "raw";
    if (typeof presentTreat === "function") mode = presentTreat(key) || mode;
    const label = PRESENT_LABEL[key] || "消息";
    const modeLabel = PRESENT_TREAT_LABEL[mode] || mode;
    box.dataset.tab = "reduce";
    box.dataset.key = key;
    box.dataset.mode = mode;
    box.innerHTML = `<div class="pr-pv-top"><span class="pr-pv-title">效果预览</span>` +
      `<span class="pr-pv-sub">${esc(label)} · ${esc(modeLabel)}</span>` +
      `<span class="pr-pv-tip">点选上方档位即时变化</span></div>` +
      prPvPairHtml(key, mode);
  }

  function prBuildSections() {
    const box = $("pr-sections");
    if (!box || box.dataset.built) return;
    let html = "";
    PRESENT_SECTIONS.forEach((sec) => {
      html += `<section class="gs-section pr-sec">`;
      html += `<h3 class="pr-sec-title">${esc(sec.title)}</h3><p class="pr-sec-note">${esc(sec.note)}</p>`;
      html += `<div class="pr-rows">`;
      sec.rows.forEach(([k, label, desc]) => {
        html += `<div class="pr-row"><div class="pr-row-main"><div class="pr-row-label">${esc(label)}</div>` +
          `<div class="pr-row-desc">${esc(desc)}</div></div><div class="pr-row-ctl">` +
          prTrackHtml(`data-pr-track="${esc(k)}"`, presentTreat(k),
            PRESENT_TREATS.map((o) => [o, PRESENT_TREAT_LABEL[o] || o]), `${label} 显示方式`) +
          `</div></div>`;
        if (k === "content:festival" || k === "content:keyword") {
          const ck = k === "content:festival" ? "festival" : "keyword";
          const ph = ck === "festival"
            ? "粘贴 APP 节日按钮发出的整条祝福语；每行一条，整条一致（忽略首尾空白 / 换行）才命中"
            : "输入关键词；换行 / 逗号 / 顿号 / 分号分隔，正文包含任一个即命中（英文不分大小写）";
          html += `<div class="pr-custom" data-pr-custom="${ck}">` +
            `<textarea id="pr-custom-${ck}" class="pr-custom-input" rows="2" spellcheck="false" ` +
            `placeholder="${esc(ph)}" aria-label="${esc(label)}列表"></textarea>` +
            `<div class="pr-custom-meta"><span id="pr-custom-${ck}-count" class="pr-custom-count"></span>` +
            `<button type="button" class="mini-btn pr-custom-clear" data-pr-custom-clear="${ck}">清空</button></div></div>`;
        }
      });
      html += `</div></section>`;
    });
    html += `<section class="gs-section pr-sec" id="pr-opt-sec"><h3 class="pr-sec-title">消息展示优化</h3>` +
      `<p class="pr-sec-note">每项三档，默认「优化」：原文=接口原始内容；官方=按微博网页版实际行为渲染（有时与原文相同）；优化=本工具额外增强。点任意一项可预览三档差别。</p>` +
      `<div class="pr-opt-list">`;
    PRESENT_OPT_DEFS.forEach(([k, label, desc]) => {
      html += `<div class="pr-opt-row"><span class="pr-opt-main"><span class="pr-opt-label">${esc(label)}</span>` +
        `<span class="pr-opt-desc">${esc(desc)}</span></span>` +
        `<span class="pr-opt-ctl">` +
        prTrackHtml(`data-pr-opt-track="${esc(k)}"`, presentOpt(k),
          PRESENT_OPT_MODES.map((o) => [o, PRESENT_OPT_LABEL[o] || o]), `${label} 展示优化档位`) +
        `</span></div>`;
    });
    html += `</div></section>`;
    box.innerHTML = html;
    box.dataset.built = "1";
    ["festival", "keyword"].forEach((key) => {
      const ta = $("pr-custom-" + key);
      if (ta) {
        let tmr = 0;
        const commit = () => { if (tmr) { clearTimeout(tmr); tmr = 0; } prSetCustom(key, ta.value); };
        ta.addEventListener("input", () => { if (tmr) clearTimeout(tmr); tmr = setTimeout(commit, 350); });
        ta.addEventListener("change", commit);
        ta.addEventListener("blur", commit);
      }
      const clr = box.querySelector(`.pr-custom-clear[data-pr-custom-clear="${key}"]`);
      if (clr) clr.addEventListener("click", () => {
        const ta2 = $("pr-custom-" + key);
        if (ta2) ta2.value = "";
        prSetCustom(key, "");
        if (ta2) ta2.focus();
      });
    });
    box.querySelectorAll(".pr-track[data-pr-track]").forEach((track) => {
      track.addEventListener("click", (e) => {
        const b = e.target.closest(".pr-track-btn");
        if (!b) return;
        prSetTreat(track.dataset.prTrack, b.dataset.prVal);
      });
    });
    box.querySelectorAll(".pr-track[data-pr-opt-track]").forEach((track) => {
      track.addEventListener("click", (e) => {
        const b = e.target.closest(".pr-track-btn");
        if (!b) return;
        prSetOpt(track.dataset.prOptTrack, b.dataset.prVal);
      });
    });
    box.querySelectorAll(".pr-opt-row").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest(".pr-track-btn")) return;
        const track = row.querySelector(".pr-track[data-pr-opt-track]");
        if (!track) return;
        prPreviewKey = "opt:" + track.dataset.prOptTrack;
        prSync();
      });
    });
  }

  function prSetOpt(k, mode) {
    if (!S.present.optimize) S.present.optimize = {};
    if (PRESENT_OPT_MODES.indexOf(mode) < 0) mode = "official";
    S.present.optimize[k] = mode;
    prPreviewKey = "opt:" + k;
    writePresent();
    if (S.items && S.items.length && typeof blkRerender === "function") blkRerender();
    else applyCompaction();
    prSync();
  }

  // 「按内容减弱」自定义列表：写入 S.present.custom、落盘、列表内容变了才重刷消息
  function prSetCustom(key, raw) {
    if (key !== "festival" && key !== "keyword") return;
    if (!S.present.custom || typeof S.present.custom !== "object") S.present.custom = { festival: [], keyword: [] };
    const next = presentCustomParse(key, raw);
    const prev = Array.isArray(S.present.custom[key]) ? S.present.custom[key] : [];
    if (prev.length === next.length && prev.every((x, i) => x === next[i])) { prSyncCustom(); return; }
    S.present.custom[key] = next;
    prPreviewKey = "content:" + key;
    writePresent();
    if (S.items && S.items.length && typeof blkRerender === "function") blkRerender();
    else applyCompaction();
    prSync();
  }

  function prSyncCustom() {
    ["festival", "keyword"].forEach((key) => {
      const ta = $("pr-custom-" + key);
      const ct = $("pr-custom-" + key + "-count");
      const list = ((S.present && S.present.custom) || {})[key] || [];
      if (ta && document.activeElement !== ta) {
        const v = list.join("\n");
        if (ta.value !== v) ta.value = v;
      }
      if (ct) {
        if (key === "festival") ct.textContent = list.length
          ? `已设置 ${list.length} 条祝福语（整条一致才命中）`
          : "未设置（不生效）";
        else ct.textContent = list.length
          ? `已设置 ${list.length} 个关键词（任一命中即生效）`
          : "未设置（不生效）";
      }
    });
  }

  function prSync() {
    const box = $("pr-sections");
    if (box) {
      PRESENT_SECTIONS.forEach((sec) => sec.rows.forEach(([k]) => {
        const track = box.querySelector(`.pr-track[data-pr-track="${k}"]`);
        if (!track) return;
        const v = (S.present.reduce || {})[k] || "raw";
        const idx = Math.max(0, PRESENT_TREATS.indexOf(v));
        track.dataset.t = v;
        track.style.setProperty("--n", PRESENT_TREATS.length);
        track.style.setProperty("--idx", idx);
        track.querySelectorAll(".pr-track-btn").forEach((b) => {
          const on = b.dataset.prVal === v;
          b.classList.toggle("is-on", on);
          b.setAttribute("aria-checked", on ? "true" : "false");
          b.tabIndex = on ? 0 : -1;
        });
      }));
    }
    PRESENT_OPT_DEFS.forEach(([k]) => {
      const track = box && box.querySelector(`.pr-track[data-pr-opt-track="${k}"]`);
      if (!track) return;
      const v = presentOpt(k);
      const idx = Math.max(0, PRESENT_OPT_MODES.indexOf(v));
      track.dataset.t = v;
      track.style.setProperty("--n", PRESENT_OPT_MODES.length);
      track.style.setProperty("--idx", idx);
      track.querySelectorAll(".pr-track-btn").forEach((b) => {
        const on = b.dataset.prVal === v;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-checked", on ? "true" : "false");
        b.tabIndex = on ? 0 : -1;
      });
    });
    const ob = $("pr-owner-bubble");
    if (ob) ob.checked = presentEnh("ownerBubble");
    const ar = $("pr-anti-recall");
    if (ar) ar.checked = presentEnh("antiRecall");
    const nb = $("pr-notify");
    if (nb) nb.checked = !!S.notif;
    const nd = $("pr-notify-desc");
    if (nd) {
      nd.textContent = S.notif
        ? "已开启：页面隐藏时按各群提醒规则弹系统通知。"
        : "当前关闭：不会弹任何桌面通知。开启后可到下面按群细分提醒范围。";
    }
    const nSel = $("pr-notif-group");
    if (nSel) {
      const opts = (S.groups || []).map((x) => `<option value="${esc(String(x.gid))}">${esc(String(x.name || ("群 " + x.gid)))}</option>`).join("");
      if (nSel.dataset.opts !== opts) { nSel.innerHTML = opts; nSel.dataset.opts = opts; }
      let ngid = Number(prNotifGid || 0);
      if (!ngid || !groupById(ngid)) {
        ngid = Number((!S.merge && S.current) || ((S.groups || [])[0] || {}).gid || 0);
      }
      prNotifGid = ngid;
      if (nSel.value !== String(ngid)) nSel.value = String(ngid);
    }
    const g = prNotifGid ? groupById(prNotifGid) : null;
    const nr = $("pr-notif-rule");
    if (nr) {
      if (g) nr.textContent = `当前对象「${g.name}」提醒范围：${nfRuleSummary(notifRuleFor(prNotifGid))}`;
      else nr.textContent = "还没有可设置的群";
    }
    const ne = $("pr-notif-edit");
    if (ne) ne.disabled = !g;
    prSyncCustom();
    prRenderBlacklist();
    prPreviewRender();
  }

  function prSetTreat(k, v) {
    const allow = presentAllowedMap();
    if (!allow[k] || allow[k].indexOf(v) < 0) return;
    S.present.reduce[k] = v;
    prPreviewKey = k;
    S.hideFraud = presentTreat("sys:fraud") === "hide";
    writePresent();
    refreshCompactBtn();
    if (typeof refreshNoticeBtn === "function") refreshNoticeBtn();
    // 五档涉及结构变化（原文/胶囊/精简/折叠/隐藏），整表重刷但保留滚动位置
    if (S.items && S.items.length && typeof blkRerender === "function") blkRerender();
    else applyCompaction();
    prSync();
  }

  function prBlkDropSig(rule) {
    return rule.mode + "|" + rule.ids.map((x) => String(x.id) + ":" + (x.mode || "")).sort().join(",");
  }
  function prSaveBlacklist(gid, rule) {
    const key = String(gid);
    const norm = blkNormalize(rule);
    const before = blkRuleFor(gid);
    if (norm.ids.length) S.blacklist[key] = norm; else delete S.blacklist[key];
    writeBlacklist(S.blacklist);
    blkInvalidate();
    if (typeof refreshGroupBlockBtn === "function") refreshGroupBlockBtn();
    if (prBlkDropSig(before) !== prBlkDropSig(norm)) { if (typeof blkRerender === "function") blkRerender(); }
    else applyCompaction();
  }
  function prBlkGidNow() { return Number(prBlkGid || S.current || 0); }
  function prSetBlkDefault(mode) {
    const gid = prBlkGidNow();
    if (!gid || BLK_TIERS.indexOf(mode) < 0) return;
    const r = blkRuleFor(gid);
    prSaveBlacklist(gid, { mode: mode, ids: r.ids });
    prPreviewKey = "blk:" + mode;
    prSync();
  }
  function prSetBlkMember(id, mode) {
    const gid = prBlkGidNow();
    if (!gid) return;
    const r = blkRuleFor(gid);
    const ids = r.ids.map((x) => {
      const it = { id: x.id, name: x.name };
      if (Number(x.id) === Number(id)) { if (mode && BLK_TIERS.indexOf(mode) >= 0) it.mode = mode; }
      else if (x.mode) it.mode = x.mode;
      return it;
    });
    prSaveBlacklist(gid, { mode: r.mode, ids: ids });
    prPreviewKey = "blk:" + (mode || r.mode);
    prSync();
  }
  function prRemoveBlkMember(id) {
    const gid = prBlkGidNow();
    if (!gid) return;
    const r = blkRuleFor(gid);
    prSaveBlacklist(gid, { mode: r.mode, ids: r.ids.filter((x) => Number(x.id) !== Number(id)) });
    prSync();
  }
  function prRenderBlacklist() {
    const body = $("pr-blk-body");
    const note = $("pr-blk-note");
    if (!body) return;
    const cand = (S.groups || []).map((x) => Number(x.gid)).filter((x) => groupById(x));
    let gid = Number(prBlkGid || 0);
    if (!cand.includes(gid)) {
      const cur = Number(S.current || 0);
      gid = (!S.merge && cand.includes(cur)) ? cur : Number(cand[0] || 0);
    }
    prBlkGid = gid;
    const g = gid ? groupById(gid) : null;
    if (!g) {
      if (note) note.textContent = "";
      body.innerHTML = '<div class="pr-blk-over">还没有可设置的群：请先选择一个群。</div>';
      return;
    }
    const rule = blkRuleFor(gid);
    const ids = rule.ids;
    if (note) note.textContent = `只对「${g.name}」生效 · 名单 ${ids.length} 人` + (cand.length > 1 ? " · 可在上方切换群" : " · 设置入口在下面的按钮");
    let html = "";
    if (cand.length > 1) {
      html += `<div class="pr-blk-groups" role="tablist" aria-label="选择要设置黑名单的群">` +
        cand.map((x) => {
          const gg = groupById(x);
          const on = x === gid;
          return `<button type="button" class="pr-chip${on ? " is-on" : ""}" role="tab" aria-selected="${on ? "true" : "false"}" ` +
            `data-pr-blkgid="${x}" title="切换到「${esc(gg ? gg.name : String(x))}」的黑名单">${esc(gg ? gg.name : String(x))}</button>`;
        }).join("") + `</div>`;
    }
    const modeOpts = PRESENT_TREATS.map((o) => [o, PRESENT_TREAT_LABEL[o]]);
    html += `<div class="pr-blk-mode"><span class="pr-blk-mode-lb">本群默认方式</span>` +
      prTrackHtml('data-blk-mode="1"', rule.mode, modeOpts, "本群黑名单默认方式") +
      `<span class="pr-row-desc">默认隐藏；每位成员可在下面单独覆盖为不同档位（与消息呈现同一套五档）</span></div>`;
    if (ids.length) {
      html += `<div class="pr-blk-list">`;
      ids.forEach((x) => {
        const eff = x.mode || rule.mode;
        const mopts = [["", "跟随默认"]].concat(PRESENT_TREATS.map((o) => [o, PRESENT_TREAT_LABEL[o]]));
        html += `<div class="pr-blk-item">` +
          `<span class="pr-blk-name">${esc(x.name || ("UID " + x.id))}<span class="pr-blk-uid">UID ${Number(x.id)}</span></span>` +
          prTrackHtml(`data-blk-uid="${Number(x.id)}"`, x.mode || "", mopts,
            `${x.name || String(x.id)} 的处理方式（当前生效：${blkModeName(eff)}）`) +
          `<button class="pr-blk-rm" type="button" data-pr-rm="${Number(x.id)}" title="移出黑名单" aria-label="移出黑名单">✕</button></div>`;
      });
      html += `</div>`;
    } else {
      html += `<div class="pr-blk-list"><div class="pr-blk-empty">本群还没有黑名单成员。点下面「添加 / 移除成员…」挑人。</div></div>`;
    }
    html += `<div class="pr-actions"><button id="pr-blk-manage" type="button" class="mini-btn">添加 / 移除成员…</button>` +
      `<span class="pr-row-desc">打开黑名单成员选择框（可搜索成员）</span></div>`;
    body.innerHTML = html;
    body.querySelectorAll("[data-pr-blkgid]").forEach((b) => {
      b.addEventListener("click", () => { prBlkGid = Number(b.dataset.prBlkgid); prRenderBlacklist(); });
    });
    const modeTrack = body.querySelector(".pr-track[data-blk-mode]");
    if (modeTrack) modeTrack.addEventListener("click", (e) => {
      const b = e.target.closest(".pr-track-btn");
      if (b) prSetBlkDefault(b.dataset.prVal);
    });
    body.querySelectorAll(".pr-track[data-blk-uid]").forEach((track) => {
      track.addEventListener("click", (e) => {
        const b = e.target.closest(".pr-track-btn");
        if (b) prSetBlkMember(Number(track.dataset.blkUid), b.dataset.prVal);
      });
    });
    body.querySelectorAll("button[data-pr-rm]").forEach((b) => {
      b.addEventListener("click", () => prRemoveBlkMember(Number(b.dataset.prRm)));
    });
    const mg = $("pr-blk-manage");
    if (mg) mg.addEventListener("click", () => {
      const target = gid;
      if (typeof openBlkDialog === "function") openBlkDialog(target);
    });
  }

  function prReset() {
    // 只复位档位 / 增强 / 展示优化；用户填写的节日祝福语与关键词保留（另有「清空」按钮）
    const keep = S.present && S.present.custom ? S.present.custom : null;
    S.present = presentDefaults();
    if (keep) {
      S.present.custom = {
        festival: Array.isArray(keep.festival) ? keep.festival.slice() : [],
        keyword: Array.isArray(keep.keyword) ? keep.keyword.slice() : [],
      };
    }
    prPreviewKey = "greet";
    writePresent();
    S.hideFraud = false;
    if (typeof refreshNoticeBtn === "function") refreshNoticeBtn();
    refreshCompactBtn();
    try { localStorage.setItem("wcd.compact", S.compact ? "1" : "0"); } catch (e) {}
    S.presentOpen.clear();
    if (S.items && S.items.length && typeof blkRerender === "function") blkRerender(); else applyCompaction();
    prSync();
    toast("已恢复默认的消息呈现设置（节日祝福语 / 关键词保留）");
  }

  function prSwitchTab(tab) {
    prTab = tab === "enhance" ? "enhance" : "reduce";
    const rt = $("pr-tab-reduce"), et = $("pr-tab-enhance");
    const rp = $("pr-pane-reduce"), ep = $("pr-pane-enhance");
    const enhance = prTab === "enhance";
    if (rt) { rt.classList.toggle("is-active", !enhance); rt.setAttribute("aria-selected", enhance ? "false" : "true"); rt.tabIndex = enhance ? -1 : 0; }
    if (et) { et.classList.toggle("is-active", enhance); et.setAttribute("aria-selected", enhance ? "true" : "false"); et.tabIndex = enhance ? 0 : -1; }
    if (rp) rp.hidden = enhance;
    if (ep) ep.hidden = !enhance;
    const tabs = document.querySelector(".pr-tabs");
    if (tabs) tabs.style.setProperty("--idx", enhance ? 1 : 0);
    prPreviewRender();
  }

  function openPresentDialog() {
    const dlg = $("present-dialog");
    if (!dlg) return;
    prBuildSections();
    prSync();
    prSwitchTab(prTab);
    try { dlg.showModal(); } catch (e) { dlg.setAttribute("open", ""); }
  }
  function closePresentDialog() {
    const dlg = $("present-dialog");
    if (!dlg) return;
    if (dlg.open) { try { dlg.close(); } catch (e) { dlg.removeAttribute("open"); } }
    else dlg.removeAttribute("open");
    stSubDialogClosed(dlg);
  }
  (function bindPresentDialog() {
    const btn = $("btn-present");
    if (btn) btn.addEventListener("click", openPresentDialog);
    const dlg = $("present-dialog");
    if (!dlg) return;
    const tabReduce = $("pr-tab-reduce"), tabEnhance = $("pr-tab-enhance");
    if (tabReduce) tabReduce.addEventListener("click", () => prSwitchTab("reduce"));
    if (tabEnhance) tabEnhance.addEventListener("click", () => prSwitchTab("enhance"));
    [tabReduce, tabEnhance].forEach((b) => {
      if (!b) return;
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = prTab === "enhance" ? "reduce" : "enhance";
        prSwitchTab(next);
        const n = $(next === "enhance" ? "pr-tab-enhance" : "pr-tab-reduce");
        if (n) n.focus();
      });
    });
    $("pr-close").addEventListener("click", closePresentDialog);
    $("pr-done").addEventListener("click", closePresentDialog);
    $("pr-reset").addEventListener("click", prReset);
    const ob = $("pr-owner-bubble");
    if (ob) ob.addEventListener("change", () => {
      S.present.enhance.ownerBubble = !!ob.checked;
      writePresent();
      applyPresentation();
      prPreviewRender();
      toast(S.present.enhance.ownerBubble ? "已开启群主消息橙色气泡" : "已关闭群主消息橙色气泡");
    });
    const ar = $("pr-anti-recall");
    if (ar) ar.addEventListener("change", () => {
      S.present.enhance.antiRecall = !!ar.checked;
      writePresent();
      if (S.items && S.items.length && typeof blkRerender === "function") blkRerender(); else applyCompaction();
      prSync();
      toast(ar.checked ? "已开启防撤回：保留被撤回消息原文" : "已关闭防撤回：被撤回消息将变为撤回提示");
    });
    const nb = $("pr-notify");
    if (nb) nb.addEventListener("change", async () => {
      if (!nb.checked) {
        S.notif = false;
        localStorage.setItem("wcd.notif", "0");
        toast("已关闭桌面通知");
      } else {
        if (typeof Notification === "undefined") { nb.checked = false; toast("当前浏览器不支持通知"); return; }
        let granted = Notification.permission === "granted";
        if (!granted) {
          try { granted = (await Notification.requestPermission()) === "granted"; } catch (e) { granted = false; }
        }
        if (!granted) { nb.checked = false; toast("浏览器未授权通知权限"); prSync(); return; }
        S.notif = true;
        localStorage.setItem("wcd.notif", "1");
        toast("已开启桌面通知（可按群设置提醒范围）");
      }
      if (typeof refreshNotifyBtn === "function") refreshNotifyBtn();
      prSync();
    });
    const ne = $("pr-notif-edit");
    if (ne) ne.addEventListener("click", () => {
      const gid = Number(prNotifGid || 0) || Number(S.current || 0);
      if (!gid || !groupById(gid)) { toast("请先选择一个群"); return; }
      // 第 3 级设置（本群提醒规则）叠在消息呈现之上打开；关闭后回到本面板。
      if (typeof openNotifDialog === "function") openNotifDialog(gid);
    });
    const nsel = $("pr-notif-group");
    if (nsel) nsel.addEventListener("change", () => {
      prNotifGid = Number(nsel.value) || 0;
      prSync();
    });
  })();

  // ── 原始消息查看：点优化消息旁的「原文」入口，查看原文文本 + 原始 JSON ──
  const RAW_VIEW = { m: null, tab: "text", rawText: "", rawJson: "", error: "", loading: false, token: 0 };
  function rawViewSub(m) {
    const who = String((m && m.sender_name) || "").trim();
    const ts = Number(m && m.ts) || 0;
    const t = ts ? new Date(ts) : null;
    const pad = (n) => String(n).padStart(2, "0");
    const time = t ? `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}:${pad(t.getSeconds())}` : "";
    return [who, time, m && m.mid ? ("mid " + m.mid) : ""].filter(Boolean).join(" · ");
  }
  function rawViewRender() {
    const body = $("raw-body"), note = $("raw-note");
    const tt = $("raw-tab-text"), tj = $("raw-tab-json");
    if (!body) return;
    const json = RAW_VIEW.tab === "json";
    if (tt) { tt.classList.toggle("is-active", !json); tt.setAttribute("aria-selected", !json ? "true" : "false"); }
    if (tj) { tj.classList.toggle("is-active", json); tj.setAttribute("aria-selected", json ? "true" : "false"); }
    body.classList.toggle("raw-json", json);
    if (!json) {
      body.textContent = RAW_VIEW.rawText || "（这条消息没有可读的原始正文）";
      if (note) note.textContent = "原文文本：直接来自接口原始报文 content，不做模板渲染、表情图、卡片或引用解析。";
      return;
    }
    if (RAW_VIEW.loading) {
      body.textContent = "正在读取原始 JSON…";
      if (note) note.textContent = "";
      return;
    }
    if (RAW_VIEW.error) {
      body.textContent = RAW_VIEW.error;
      if (note) note.textContent = "";
      return;
    }
    if (!RAW_VIEW.rawJson) {
      body.textContent = "（本地没有保存这条消息的原始 JSON）";
      if (note) note.textContent = "";
      return;
    }
    let out = RAW_VIEW.rawJson;
    try { out = JSON.stringify(JSON.parse(RAW_VIEW.rawJson), null, 2); } catch (e) {}
    body.textContent = out;
    if (note) note.textContent = "原始 JSON 报文：按接口返回原样保存，只读展示。";
  }
  async function rawViewLoadJson() {
    const m = RAW_VIEW.m;
    if (!m) return;
    if (RAW_VIEW.rawJson || RAW_VIEW.loading) return;
    RAW_VIEW.loading = true;
    RAW_VIEW.error = "";
    const token = RAW_VIEW.token;
    rawViewRender();
    try {
      const gid = Number(m.gid || 0);
      const mid = String(m.mid || "");
      const r = await fetch(`/api/raw?gid=${encodeURIComponent(gid)}&mid=${encodeURIComponent(mid)}`, { cache: "no-store" });
      if (!r.ok) throw new Error(r.status === 404 ? "本地没有这条消息的原始报文" : `读取失败（${r.status}）`);
      const d = await r.json();
      if (token !== RAW_VIEW.token) return;
      RAW_VIEW.rawText = String(d.raw_text || RAW_VIEW.rawText || "");
      RAW_VIEW.rawJson = String(d.raw_json || "");
    } catch (e) {
      if (token !== RAW_VIEW.token) return;
      RAW_VIEW.error = "读取原始 JSON 失败：" + (e && e.message ? e.message : String(e));
    } finally {
      if (token === RAW_VIEW.token) { RAW_VIEW.loading = false; rawViewRender(); }
    }
  }
  function openRawDialog(m) {
    const dlg = $("raw-dialog");
    if (!dlg || !m) return;
    RAW_VIEW.m = m;
    RAW_VIEW.tab = "text";
    RAW_VIEW.rawText = rawTextOf(m);
    RAW_VIEW.rawJson = "";
    RAW_VIEW.error = "";
    RAW_VIEW.loading = false;
    RAW_VIEW.token++;
    const sub = $("raw-sub");
    if (sub) sub.textContent = rawViewSub(m);
    rawViewRender();
    if (dlg.open) { rawViewLoadJson(); return; }
    try { dlg.showModal(); } catch (e) { dlg.setAttribute("open", ""); }
    rawViewLoadJson();
  }
  function closeRawDialog() {
    const dlg = $("raw-dialog");
    if (!dlg) return;
    if (dlg.open) { try { dlg.close(); } catch (e) { dlg.removeAttribute("open"); } }
    else dlg.removeAttribute("open");
    RAW_VIEW.token++;
  }
  (function bindRawDialog() {
    const dlg = $("raw-dialog");
    if (!dlg) return;
    const bt = $("raw-tab-text"), bj = $("raw-tab-json");
    if (bt) bt.addEventListener("click", () => { RAW_VIEW.tab = "text"; rawViewRender(); });
    if (bj) bj.addEventListener("click", () => { RAW_VIEW.tab = "json"; rawViewRender(); rawViewLoadJson(); });
    const cl = $("raw-close"), done = $("raw-done");
    if (cl) cl.addEventListener("click", closeRawDialog);
    if (done) done.addEventListener("click", closeRawDialog);
    const cp = $("raw-copy");
    if (cp) cp.addEventListener("click", async () => {
      const body = $("raw-body");
      const txt = body ? body.textContent || "" : "";
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(txt);
        else throw new Error("no clipboard");
        toast("已复制当前内容");
      } catch (e) { toast("复制失败，请手动选择文本复制"); }
    });
    dlg.addEventListener("close", () => { RAW_VIEW.token++; RAW_VIEW.m = null; });
  })();

  // ── 主题色 / 聊天背景 / 统一设置面板 ─────────────────────
  const CHATBG_KEY = "wcd.chatbg";
  const CHATBG_DEFAULT_COLOR = "#fdf2e3";

  function chatBgHex(v) {
    return /^#[0-9a-fA-F]{6}$/.test(String(v || "")) ? String(v).toLowerCase() : "";
  }
  function chatBgEmpty() {
    return { v: 1, global: { mode: "none", color: CHATBG_DEFAULT_COLOR, image: "" }, groups: {} };
  }
  function chatBgNormCfg(o, isGroup) {
    const raw = (o && typeof o === "object") ? o : {};
    const modes = isGroup ? ["inherit", "color", "image"] : ["none", "color", "image"];
    const mode = modes.indexOf(raw.mode) >= 0 ? raw.mode : (isGroup ? "inherit" : "none");
    return {
      mode,
      color: chatBgHex(raw.color) || CHATBG_DEFAULT_COLOR,
      image: (typeof raw.image === "string" && /^data:image\//.test(raw.image)) ? raw.image : "",
    };
  }
  function readChatBg() {
    try {
      const d = JSON.parse(localStorage.getItem(CHATBG_KEY) || "null");
      const out = chatBgEmpty();
      if (!d || typeof d !== "object") return out;
      out.global = chatBgNormCfg(d.global, false);
      if (d.groups && typeof d.groups === "object") {
        for (const gid of Object.keys(d.groups)) {
          if (/^\d+$/.test(gid)) out.groups[gid] = chatBgNormCfg(d.groups[gid], true);
        }
      }
      return out;
    } catch (e) { return chatBgEmpty(); }
  }
  function writeChatBg(next) {
    try { localStorage.setItem(CHATBG_KEY, JSON.stringify(next)); return true; }
    catch (e) { return false; }
  }
  function chatBgDefined(cfg) {
    return !!cfg && ((cfg.mode === "color" && !!chatBgHex(cfg.color))
      || (cfg.mode === "image" && typeof cfg.image === "string" && /^data:image\//.test(cfg.image)));
  }
  function effectiveChatBg(gid) {
    if (!S.chatBg) return null;
    const key = String(gid == null ? "" : gid);
    const g = key ? S.chatBg.groups[key] : null;
    if (g && g.mode !== "inherit" && chatBgDefined(g)) return g;
    const gl = S.chatBg.global;
    return chatBgDefined(gl) ? gl : null;
  }
  function paintChatBgEl(el, bg, isCol) {
    if (!el) return;
    for (const p of ["--chat-bg-color", "--chat-bg-image", "--chat-bar-bg"]) el.style.removeProperty(p);
    el.classList.remove("has-chat-bg", "has-chat-image", "has-col-bg");
    if (!chatBgDefined(bg)) return;
    el.classList.add(isCol ? "has-col-bg" : "has-chat-bg");
    if (bg.mode === "color") {
      el.style.setProperty("--chat-bg-color", bg.color);
      el.style.setProperty("--chat-bar-bg", bg.color);
    } else {
      el.style.setProperty("--chat-bg-image", 'url("' + bg.image + '")');
      el.classList.add("has-chat-image");
    }
  }
  function applyChatBackground() {
    const sc = $("msg-scroll");
    if (!sc) return;
    if (!S.chatBg) S.chatBg = readChatBg();
    const cols = Array.from(document.querySelectorAll("#msg-list .mg-col"));
    if (!S.merge) {
      paintChatBgEl(sc, effectiveChatBg(S.current), false);
      cols.forEach((c) => paintChatBgEl(c, null, true));
      return;
    }
    // 合并双栏：只要有一栏配置了自定义（非“跟随全局”），就逐栏画各自背景；
    // 否则和单群一样用全局背景铺满整个滚动区。
    let anyOverride = false;
    for (const c of cols) {
      const g = S.chatBg.groups[String(c.dataset.gid || "")];
      if (g && g.mode && g.mode !== "inherit") { anyOverride = true; break; }
    }
    if (!anyOverride) {
      paintChatBgEl(sc, effectiveChatBg(""), false);
      cols.forEach((c) => paintChatBgEl(c, null, true));
    } else {
      paintChatBgEl(sc, null, false);
      cols.forEach((c) => {
        const bg = effectiveChatBg(Number(c.dataset.gid));
        paintChatBgEl(c, bg, true);
      });
    }
  }
  let chatBgRaf = 0;
  function scheduleApplyChatBg() {
    if (chatBgRaf) return;
    chatBgRaf = requestAnimationFrame(() => { chatBgRaf = 0; applyChatBackground(); });
  }

  function compressBgImage(file) {
    return new Promise((resolve, reject) => {
      if (!file) { reject(new Error("未选择图片")); return; }
      const fr = new FileReader();
      fr.onerror = () => reject(new Error("文件读取失败"));
      fr.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error("图片解码失败"));
        img.onload = () => {
          try {
            const MAX = 1600;
            let w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
            if (!w || !h) { reject(new Error("图片尺寸无效")); return; }
            const scale = Math.min(1, MAX / Math.max(w, h));
            w = Math.max(1, Math.round(w * scale));
            h = Math.max(1, Math.round(h * scale));
            const c = document.createElement("canvas");
            c.width = w; c.height = h;
            const ctx = c.getContext("2d");
            ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, w, h);
            ctx.drawImage(img, 0, 0, w, h);
            resolve(c.toDataURL("image/jpeg", 0.82));
          } catch (e) { reject(e); }
        };
        img.src = String(fr.result || "");
      };
      fr.readAsDataURL(file);
    });
  }

  function stBgTargetValue() {
    const sel = $("st-bg-target");
    return (sel && sel.value) || S.stBgTarget || "__global__";
  }
  function stBgCfg(target) {
    const key = String(target || "__global__");
    if (!S.chatBg) S.chatBg = readChatBg();
    if (key === "__global__") return S.chatBg.global;
    return S.chatBg.groups[key] || { mode: "inherit", color: CHATBG_DEFAULT_COLOR, image: "" };
  }
  function stBgCommit(mutate, okMsg) {
    if (!S.chatBg) S.chatBg = readChatBg();
    const prev = JSON.parse(JSON.stringify(S.chatBg));
    const next = JSON.parse(JSON.stringify(S.chatBg));
    mutate(next);
    if (!writeChatBg(next)) {
      S.chatBg = prev;
      toast("保存失败：本机存储空间不足，请换一张更小的图片或改用纯色");
      syncSettingsUi();
      return false;
    }
    S.chatBg = next;
    applyChatBackground();
    syncSettingsUi();
    if (okMsg) toast(okMsg);
    return true;
  }
  function stEnsureGroupBg(next, gid) {
    if (!next.groups[gid]) next.groups[gid] = { mode: "inherit", color: CHATBG_DEFAULT_COLOR, image: "" };
    return next.groups[gid];
  }
  function stBuildBgTargets() {
    const sel = $("st-bg-target");
    if (!sel) return;
    const prev = S.stBgTarget || sel.value || "";
    const opts = ['<option value="__global__">全局默认</option>'];
    (S.groups || []).forEach((g) => {
      opts.push('<option value="' + esc(String(g.gid)) + '">' + esc(String(g.name || ("群 " + g.gid))) + '</option>');
    });
    sel.innerHTML = opts.join("");
    let want = prev;
    const has = (v) => Array.from(sel.options).some((o) => o.value === v);
    if (!want || !has(want)) want = (!S.merge && S.current && has(String(S.current))) ? String(S.current) : "__global__";
    sel.value = want;
    S.stBgTarget = want;
  }
  function stPaintBgPreview() {
    const box = $("st-bg-preview");
    if (!box) return;
    const target = stBgTargetValue();
    const isGlobal = target === "__global__";
    const cfg = stBgCfg(target);
    box.classList.remove("has-image");
    box.style.removeProperty("--st-preview-image");
    box.style.removeProperty("background-color");
    let note = "";
    if (cfg.mode === "color" && chatBgHex(cfg.color)) {
      box.style.backgroundColor = cfg.color;
      note = "纯色 " + cfg.color;
    } else if (cfg.mode === "image" && cfg.image) {
      box.style.setProperty("--st-preview-image", 'url("' + cfg.image + '")');
      box.classList.add("has-image");
      note = "图片背景";
    } else if (cfg.mode === "image") {
      note = "还没有选择图片…";
    } else if (!isGlobal && cfg.mode === "inherit") {
      const gl = effectiveChatBg("");
      if (gl && gl.mode === "color") {
        box.style.backgroundColor = gl.color;
        note = "跟随全局 · 纯色 " + gl.color;
      } else if (gl && gl.mode === "image") {
        box.style.setProperty("--st-preview-image", 'url("' + gl.image + '")');
        box.classList.add("has-image");
        note = "跟随全局 · 图片";
      } else {
        note = "跟随全局 · 无背景";
      }
    } else {
      note = isGlobal ? "默认（无背景）" : "未设置背景";
    }
    const n = $("st-bg-preview-note");
    if (n) n.textContent = note;
  }
  function stSyncBg() {
    if (!S.chatBg) return;
    const sel = $("st-bg-target");
    if (sel && sel.value !== S.stBgTarget) sel.value = S.stBgTarget || "__global__";
    const target = stBgTargetValue();
    const isGlobal = target === "__global__";
    const cfg = stBgCfg(target);
    const modeBtn = isGlobal ? (cfg.mode === "inherit" ? "none" : cfg.mode) : (cfg.mode || "inherit");
    const noneBtn = $("st-bg-mode-none");
    if (noneBtn) noneBtn.textContent = isGlobal ? "默认" : "跟随全局";
    document.querySelectorAll("#st-bg-modes [data-st-bg-mode]").forEach((b) => {
      const v = b.dataset.stBgMode === "none" ? (isGlobal ? "none" : "inherit") : b.dataset.stBgMode;
      b.classList.toggle("is-active", v === modeBtn);
    });
    const md = $("st-bg-mode-desc");
    if (md) md.textContent = isGlobal
      ? "给所有群设的默认背景；按群单独设置后会覆盖它。"
      : "按群设置优先于全局：选「跟随全局」则沿用全局默认，选纯色/图片则只覆盖这个群。";
    const colorRow = $("st-bg-color-row");
    const imageRow = $("st-bg-image-row");
    if (colorRow) colorRow.hidden = cfg.mode !== "color";
    if (imageRow) imageRow.hidden = cfg.mode !== "image";
    const ci = $("st-bg-color");
    if (ci && chatBgHex(cfg.color)) ci.value = chatBgHex(cfg.color);
    const cv = $("st-bg-color-val");
    if (cv) cv.textContent = chatBgHex(cfg.color) || CHATBG_DEFAULT_COLOR;
    document.querySelectorAll("#st-bg-swatches [data-st-bg-color]").forEach((b) => {
      b.classList.toggle("is-active", String(b.dataset.stBgColor || "").toLowerCase() === (chatBgHex(cfg.color) || ""));
    });
    const inote = $("st-bg-image-note");
    if (inote) inote.textContent = cfg.image ? "已选择图片（仅存本机）" : "还没有选择图片";
    const ic = $("st-bg-image-clear");
    if (ic) ic.disabled = !cfg.image;
    stPaintBgPreview();
  }
  function clampMsgFs(v) {
    let n = Math.round(Number(v));
    if (!Number.isFinite(n)) n = 100;
    return Math.max(80, Math.min(160, n));
  }
  function syncMsgFsControls() {
    const n = clampMsgFs(S.msgFs);
    const r = $("st-msgfs-range");
    if (r && String(r.value) !== String(n)) r.value = String(n);
    const num = $("st-msgfs-num");
    if (num && document.activeElement !== num && String(num.value) !== String(n)) num.value = String(n);
    const dec = $("st-msgfs-dec");
    if (dec) dec.disabled = n <= 80;
    const inc = $("st-msgfs-inc");
    if (inc) inc.disabled = n >= 160;
  }
  function applyMsgFontSize(pct, opts) {
    opts = opts || {};
    const n = clampMsgFs(pct);
    const changed = n !== S.msgFs;
    let a = null;
    if (changed && opts.anchor !== false && typeof captureViewAnchor === "function" && listEl && listEl.children.length) {
      try { a = captureViewAnchor(); } catch (e) { a = null; }
    }
    S.msgFs = n;
    const v = (n / 100).toFixed(2);
    if (v === "1.00") document.documentElement.style.removeProperty("--msg-fs");
    else document.documentElement.style.setProperty("--msg-fs", v);
    if (opts.save !== false) {
      try { localStorage.setItem("wcd.msgfs", String(n)); } catch (e) {}
    }
    if (a && typeof restoreViewAnchor === "function") {
      try { restoreViewAnchor(a); } catch (e) {}
    }
    if (changed) {
      // 字变高变矮后：重算吸顶头像；合并视图重新沉降；单群锚点重采样兜底
      if (typeof scheduleSticky === "function") scheduleSticky(40);
      if (S.merge && typeof scheduleMgSettle === "function") scheduleMgSettle(80);
      if (typeof anchorCapture === "function") { try { anchorCapture(); } catch (e) {} }
    }
    syncMsgFsControls();
    return n;
  }
  function stSyncReadPos() {
    const box = $("st-readpos-list");
    if (!box) return;
    if (!box.dataset.built) {
      box.innerHTML = POS_OPTIONS.map((o) =>
        `<label class="st-radio${S.posMode === o.v ? " sel" : ""}">`
        + `<input type="radio" name="st-rp-mode" value="${esc(o.v)}" ${S.posMode === o.v ? "checked" : ""}>`
        + `<span><b>${esc(o.t)}</b><small>${esc(o.d)}</small></span></label>`).join("");
      box.dataset.built = "1";
    } else {
      box.querySelectorAll('input[name="st-rp-mode"]').forEach((inp) => {
        const on = inp.value === S.posMode;
        inp.checked = on;
        const row = inp.closest(".st-radio");
        if (row) row.classList.toggle("sel", on);
      });
    }
  }
  function syncSettingsUi() {
    const dlg = $("settings-dialog");
    if (!dlg || !S.chatBg) return;
    document.querySelectorAll("#st-theme-seg [data-st-theme]").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.stTheme === S.theme);
    });
    const acc = String(S.accent || "").toLowerCase();
    document.querySelectorAll("#st-accent-swatches [data-st-accent]").forEach((b) => {
      const v = String(b.dataset.stAccent || "").toLowerCase();
      b.classList.toggle("is-active", v === acc);
    });
    const ac = $("st-accent-color");
    if (ac) ac.value = acc || (S.theme === "dark" ? "#ff9a40" : "#fa7d00");
    const av = $("st-accent-val");
    if (av) av.textContent = acc || "默认橙色";
    document.querySelectorAll("#st-namecolor-seg [data-st-namecolor]").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.stNamecolor === S.nameColor);
    });
    const setChk = (id, val) => { const el = $(id); if (el) el.checked = !!val; };
    setChk("st-bubble", S.bubble);
    setChk("st-ptime", S.ptime);
    setChk("st-follow", S.follow);
    setChk("st-attitude", S.attitude);
    setChk("st-pf-hover", typeof pfHoverOn === "function" ? pfHoverOn() : false);
    stSyncReadPos();
    stSyncBg();
    syncMsgFsControls();
    const sv = $("st-version");
    if (sv) sv.textContent = (S.versionInfo && S.versionInfo.version) ? ("v" + S.versionInfo.version) : "—";
    const ar = $("st-account-row");
    if (ar) ar.hidden = !(window.__WCD_DESKTOP__ && typeof window.__wcdDeskSwitchAccount === "function");
  }
  function stSwitchTab(tab) {
    S.stTab = (tab === "space" && !S.storageUsage) || (tab === "history" && !S.historyCap) ? "about" : (tab || "appearance");
    if ($("space-confirm")) $("space-confirm").hidden = true;
    if (S.stTab === "space") loadSpace();
    if (HIST.timer) { clearInterval(HIST.timer); HIST.timer = 0; }
    if (S.stTab === "history") {
      histRefreshPane();
      HIST.timer = setInterval(() => { const d = $("settings-dialog"); if (d && d.open && S.stTab === "history") histLoadTasks(); }, 2000);
    }
    document.querySelectorAll("#st-nav [data-st-tab]").forEach((b) => {
      const on = b.dataset.stTab === S.stTab;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    document.querySelectorAll("#settings-dialog [data-st-pane]").forEach((p) => {
      p.hidden = p.dataset.stPane !== S.stTab;
    });
  }
  // ── 聊天记录归档文件保存位置（查看 / 修改；重启后台服务或应用时迁移）──
  const STOR = { loaded: false, info: null, saving: false, picking: false };
  function storageStatus(msg, cls) {
    const el2 = $("storage-status");
    if (!el2) return;
    el2.textContent = msg || "";
    el2.className = "gs-status" + (cls ? " " + cls : "");
  }
  function storageRender() {
    const info = STOR.info || {};
    const pathEl = $("st-storage-path"), subEl = $("st-storage-sub"), btn = $("st-open-storage");
    const active = String(info.active_path || info.path || "").trim();
    if (pathEl) {
      pathEl.textContent = active || (info.demo ? "演示模式（不写归档文件）"
        : (STOR.loaded ? "—" : "读取中…"));
    }
    if (subEl) {
      let sub = "";
      if (info.pending_restart && info.path && info.path !== active) {
        sub = "已改为：" + info.path + "（重启应用/后台服务后自动迁移并生效）";
      } else if (info.message) {
        sub = info.message;
      }
      subEl.textContent = sub;
    }
    if (btn) {
      btn.disabled = !(info.can_edit && !info.demo);
      btn.title = info.message || (info.can_edit ? "修改聊天记录归档文件保存位置" : "");
    }
  }
  async function storageLoad(force) {
    if (STOR.loaded && !force) { storageRender(); return STOR.info; }
    try {
      STOR.info = await api("/api/storage");
    } catch (e) {
      const old = STOR.info || {};
      STOR.info = Object.assign({}, old, {
        can_edit: false,
        message: "读取归档位置失败：" + (e.message || "未知错误"),
      });
    }
    STOR.loaded = true;
    storageRender();
    return STOR.info;
  }
  function storageDialogOpen() {
    const dlg = $("storage-dialog");
    if (!dlg) return;
    const info = STOR.info || {};
    const input = $("storage-input"), cur = $("storage-current");
    const def = $("storage-default-name");
    if (def) def.textContent = info.default_filename || "messages.db";
    if (input) input.value = String(info.path || info.active_path || "");
    if (cur) {
      let t = "当前生效位置：" + (info.active_path || "—");
      if (info.pending_restart && info.path) {
        t += "\n已设置的新位置：" + info.path + "（重启应用/后台服务后生效）";
      }
      cur.textContent = t;
    }
    storageStatus("", "");
    const save = $("storage-save");
    if (save) save.disabled = !(info.can_edit && !info.demo);
    const pick = $("storage-pick");
    if (pick) pick.disabled = !(info.can_edit && !info.demo) || STOR.picking;
    try {
      if (typeof dlg.showModal === "function") dlg.showModal();
      else dlg.setAttribute("open", "");
    } catch (e) { dlg.setAttribute("open", ""); }
    if (input) { try { input.focus(); input.select(); } catch (e) {} }
  }
  function storageDialogClose() {
    const dlg = $("storage-dialog");
    if (!dlg) return;
    if (dlg.open) { try { dlg.close(); } catch (e) { dlg.removeAttribute("open"); } }
    else dlg.removeAttribute("open");
    stSubDialogClosed(dlg);
  }
  async function storageSave() {
    if (STOR.saving) return;
    const input = $("storage-input"), save = $("storage-save");
    const path = input ? input.value.trim() : "";
    if (!path) { storageStatus("请输入归档文件的完整保存路径。", "err"); if (input) input.focus(); return; }
    STOR.saving = true;
    if (save) save.disabled = true;
    storageStatus("正在保存…", "");
    try {
      const d = await api("/api/storage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
      STOR.info = Object.assign({}, STOR.info || {}, d || {});
      STOR.loaded = true;
      storageRender();
      storageDialogClose();
      if (d && d.pending_restart) {
        toast(d.message || "保存位置已更新；重启应用/后台服务后自动迁移并生效", 6500);
      } else {
        toast((d && d.message) || "归档保存位置已保存", 4200);
      }
    } catch (e) {
      storageStatus("保存失败：" + (e.message || "未知错误"), "err");
    } finally {
      STOR.saving = false;
      if (save) save.disabled = !((STOR.info || {}).can_edit && !(STOR.info || {}).demo);
      const pick = $("storage-pick");
      if (pick) pick.disabled = !((STOR.info || {}).can_edit && !(STOR.info || {}).demo) || STOR.picking;
    }
  }
  async function storagePick() {
    if (STOR.picking || STOR.saving) return;
    const info = STOR.info || {};
    if (!info.can_edit || info.demo) return;
    const btn = $("storage-pick"), input = $("storage-input");
    STOR.picking = true;
    if (btn) btn.disabled = true;
    storageStatus("正在打开文件夹选择窗口…", "");
    try {
      const d = await api("/api/storage/pick", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ current: input ? input.value.trim() : "" }),
      });
      if (!d || d.canceled) {
        storageStatus("", "");
        return;
      }
      if (d.path) {
        if (input) {
          input.value = d.path;
          try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch (e) {}
        }
        storageStatus("已选择文件夹：" + (d.dir || "") + "，完整保存路径已自动填入。", "ok");
      }
    } catch (e) {
      storageStatus("选择文件夹失败：" + (e.message || "未知错误"), "err");
    } finally {
      STOR.picking = false;
      if (btn) btn.disabled = !((STOR.info || {}).can_edit && !(STOR.info || {}).demo);
    }
  }
  function bindStorageDialog() {
    const dlg = $("storage-dialog");
    if (!dlg) return;
    const closeBtn = $("storage-close"), cancelBtn = $("storage-cancel"), saveBtn = $("storage-save");
    const pickBtn = $("storage-pick");
    if (closeBtn) closeBtn.addEventListener("click", storageDialogClose);
    if (cancelBtn) cancelBtn.addEventListener("click", storageDialogClose);
    if (saveBtn) saveBtn.addEventListener("click", storageSave);
    if (pickBtn) pickBtn.addEventListener("click", storagePick);
    const input = $("storage-input");
    if (input) input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); storageSave(); }
    });
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); storageDialogClose(); });
    dlg.addEventListener("click", (e) => { if (e.target === dlg) storageDialogClose(); });
  }

  // ── AI 配置与人物档案（设置 → AI 与人物）───────────────
  const AISET = {
    loaded: false, info: null, revision: "", saving: false,
    promptSaving: false, promptFilled: false,
    candidates: null, candUid: "", updating: false,
  };
  function aiSetLine(id, msg, cls) {
    const el2 = $(id);
    if (!el2) return;
    el2.textContent = msg || "";
    el2.className = "gs-status" + (id === "st-ai-save-status" || id === "st-pf-update-status" || id === "st-pf-prompt-status"
      ? " st-inline-status" : "") + (cls ? " " + cls : "");
  }
  function aiConfSummary(info) {
    info = info || {};
    return { configured: !!info.configured, model: info.model || "", tavily: !!info.tavily_configured };
  }
  function aiOriginsEqual(a, b) {
    return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase();
  }
  // 服务来源（scheme + host + 有效端口）；仅用于前端提示，最终以后端解析校验为准。
  function aiBaseOrigin(value) {
    try {
      const u = new URL(String(value || "").trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return "";
      if (!u.hostname) return "";
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      return (u.protocol + "//" + u.hostname.toLowerCase() + ":" + port);
    } catch (e) { return ""; }
  }
  function aiOriginHint() {
    const note = $("st-ai-origin-note");
    const baseEl = $("st-ai-base");
    const wrap = $("st-ai-rebind-wrap");
    const cb = $("st-ai-rebind-key");
    if (!note) return;
    const info = AISET.info || {};
    const canEdit = !!(info.can_edit && !info.demo);
    const savedOrigin = info.base_origin || aiBaseOrigin(info.base_url);
    const typedOrigin = aiBaseOrigin(baseEl ? baseEl.value : "");
    const changed = !!savedOrigin && !aiOriginsEqual(savedOrigin, typedOrigin);
    const blocked = !!info.key_blocked;
    note.classList.toggle("warn", changed || blocked);
    if (blocked && info.key_blocked_reason === "insecure_http") {
      note.textContent = "出于安全考虑，禁止向非本机的明文 HTTP 地址发送 API Key，请改用 HTTPS 或 localhost / 127.0.0.1 / [::1]。";
    } else if (blocked) {
      note.textContent = "服务来源已变更，原 API Key 已停用，不会发送到新地址。请重新填写 API Key 后保存；确需沿用原密钥，请勾选下方「重新绑定」。";
    } else if (changed) {
      note.textContent = "服务来源（协议 / 主机 / 端口）已变更：原 API Key 不会发送到新地址，请填写新 Key；确需沿用请勾选下方「重新绑定」。";
    } else {
      note.textContent = "只改模型或 API 路径会沿用当前来源的 Key；改协议 / 主机 / 端口后原 Key 会自动停用，需要重新填写或勾选重新绑定。";
    }
    const showRebind = !!(changed || (blocked && info.key_blocked_reason !== "insecure_http"));
    if (wrap) wrap.hidden = !showRebind;
    if (cb) {
      cb.disabled = !canEdit || !showRebind;
      if (!showRebind) cb.checked = false;
    }
  }
  function aiSettingsRender() {
    const info = AISET.info || {};
    const canEdit = !!(info.can_edit && !info.demo);
    const state = $("st-ai-state");
    if (state) {
      state.className = "st-ai-state";
      if (!AISET.loaded) state.textContent = "读取中…";
      else if (info.demo) { state.textContent = "演示模式只使用示例数据，不修改 AI 配置。"; state.classList.add("warn"); }
      else if (info.message && !canEdit) { state.textContent = "无法编辑 AI 配置：" + info.message; state.classList.add("err"); }
      else if (info.key_blocked) {
        state.textContent = info.key_blocked_reason === "insecure_http"
          ? "未配置：当前服务地址是不安全的明文 HTTP，已禁止发送 API Key。"
          : "需要重新配置 API Key：服务来源已变更，原 API Key 已停用。";
        state.classList.add("warn");
      }
      else if (info.configured) {
        state.textContent = "已配置：" + (info.model || "未填模型") + " · " + (info.base_url || "未填服务地址");
        state.classList.add("ok");
      } else {
        state.textContent = "未配置：填写 API Key（以及服务地址 / 模型）后点击保存即可使用。";
        state.classList.add("warn");
      }
    }
    const base = $("st-ai-base"), model = $("st-ai-model"), proxy = $("st-ai-proxy");
    if (base && AISET.loaded) base.value = info.base_url || "";
    if (model && AISET.loaded) model.value = info.model || "";
    if (proxy && AISET.loaded) proxy.value = info.http_proxy || "";
    const key = $("st-ai-key"), keyClear = $("st-ai-key-clear"), keyHint = $("st-ai-key-hint");
    if (key) {
      key.value = "";
      key.placeholder = info.api_key_configured
        ? "已配置，留空保持不变（" + (info.api_key_hint || "") + "）" : "输入 API Key";
      key.disabled = !canEdit;
    }
    if (keyClear) {
      keyClear.checked = false;
      keyClear.disabled = !canEdit || info.api_key_source !== "config";
    }
    if (keyHint) {
      if (!AISET.loaded) keyHint.textContent = "读取中…";
      else if (info.key_blocked) {
        keyHint.textContent = info.key_blocked_reason === "insecure_http"
          ? "出于安全考虑，禁止向非本机的明文 HTTP 地址发送 API Key；请改用 HTTPS 或本机地址。"
          : "原 API Key 已停用（服务来源已变更），不会发送到新地址；请重新填写 Key 保存，或勾选「重新绑定」。";
      }
      else if (!info.api_key_configured) keyHint.textContent = "未配置。保存后只存在本机 config.json，界面不会回显明文。";
      else if (info.api_key_source === "env") keyHint.textContent = "当前从环境变量读取（" + (info.api_key_hint || "") + "）；在上方填写新的 Key 会以这里为准。";
      else if (info.api_key_source === "file") keyHint.textContent = "当前从密钥文件读取（" + (info.api_key_hint || "") + "）；在上方填写新的 Key 会以这里为准。";
      else keyHint.textContent = "已保存（" + (info.api_key_hint || "") + "）。留空表示不修改已保存的 Key。";
    }
    const tav = $("st-ai-tavily"), tavClear = $("st-ai-tavily-clear"), tavHint = $("st-ai-tavily-hint");
    if (tav) {
      tav.value = "";
      tav.placeholder = info.tavily_configured
        ? "已配置，留空保持不变（" + (info.tavily_hint || "") + "）" : "不填则关闭联网查证";
      tav.disabled = !canEdit;
    }
    if (tavClear) { tavClear.checked = false; tavClear.disabled = !canEdit || info.tavily_source !== "config"; }
    if (tavHint) {
      if (!AISET.loaded) tavHint.textContent = "读取中…";
      else if (!info.tavily_configured) tavHint.textContent = "未配置（可选）。不填则 AI 解读的「联网查证」开关不可用。";
      else if (info.tavily_source === "env") tavHint.textContent = "当前从环境变量 TAVILY_API_KEY 读取（" + (info.tavily_hint || "") + "）。";
      else if (info.tavily_source === "file") tavHint.textContent = "当前从密钥文件读取（" + (info.tavily_hint || "") + "）。";
      else tavHint.textContent = "已保存（" + (info.tavily_hint || "") + "）。留空表示不修改。";
    }
    const save = $("st-ai-save");
    if (save) save.disabled = !canEdit || AISET.saving;
    const pt = $("st-pf-prompt");
    if (pt) {
      if (!AISET.promptFilled && AISET.loaded) { pt.value = info.profile_prompt || ""; AISET.promptFilled = true; }
      pt.disabled = !canEdit;
    }
    const ps = $("st-pf-prompt-save"), pr = $("st-pf-prompt-reset");
    if (ps) ps.disabled = !canEdit || AISET.promptSaving;
    if (pr) pr.disabled = !canEdit || AISET.promptSaving;
    const dirEl = $("st-pf-dir"), dirMeta = $("st-pf-dir-meta");
    if (dirEl) dirEl.textContent = info.profiles_dir || "—";
    if (dirMeta) {
      dirMeta.textContent = !AISET.loaded ? "" : (info.profiles_dir_exists
        ? "（已有 " + (Number(info.profiles_count) || 0) + " 份档案）" : "（目录还不存在，首次更新时会自动创建）");
    }
    aiOriginHint();
    aiTargetInfoRender();
  }
  async function aiSettingsLoad(force) {
    if (AISET.loaded && !force) return AISET.info;
    try {
      const d = await api("/api/ai/settings");
      AISET.info = d || {};
      AISET.revision = String(d.revision || "");
      AISET.promptFilled = !AISET.loaded ? false : AISET.promptFilled;
      if (force) AISET.promptFilled = false;
      AISET.loaded = true;
      S.aiConf = aiConfSummary(d);
    } catch (e) {
      AISET.loaded = true;
      AISET.info = Object.assign({}, AISET.info || {}, {
        can_edit: false, demo: true, message: "读取 AI 配置失败：" + (e.message || "未知错误"),
      });
    }
    aiSettingsRender();
    if (force || !AISET.candidates) aiCandidatesLoad().catch(() => {});
    return AISET.info;
  }
  async function aiCandidatesLoad() {
    try {
      const d = await api("/api/profile-ai/candidates");
      AISET.candidates = d || { items: [] };
      const items = AISET.candidates.items || [];
      if (!AISET.candUid && items.length) {
        const first = items.find((it) => it.has_profile) || items[0];
        AISET.candUid = String(first.uid);
      }
      aiCandidatesRender();
    } catch (e) {
      AISET.candidates = { items: [] };
      const info = $("st-pf-target-info");
      if (info) info.textContent = "读取成员列表失败：" + (e.message || "未知错误");
      aiTargetInfoRender();
    }
  }
  function aiCandidatesRender() {
    const sel = $("st-pf-target");
    if (!sel) return;
    const kw = String(($("st-pf-target-filter") || {}).value || "").trim().toLowerCase();
    const all = (AISET.candidates && AISET.candidates.items) || [];
    const items = all.filter((it) => {
      if (!kw) return true;
      return String(it.name || "").toLowerCase().includes(kw) || String(it.uid || "").includes(kw);
    });
    if (AISET.candUid && !items.some((it) => String(it.uid) === String(AISET.candUid))) {
      AISET.candUid = "";
    }
    const opts = ['<option value="">— 选择成员 —</option>'];
    items.slice(0, 500).forEach((it) => {
      const label = `${it.name || it.uid}（${it.uid}）· ${Number(it.total || 0).toLocaleString()} 条 · ${it.has_profile ? "已有档案" : "未建档"}`;
      opts.push(`<option value="${esc(String(it.uid))}"${String(it.uid) === String(AISET.candUid) ? " selected" : ""}>${esc(label)}</option>`);
    });
    sel.innerHTML = opts.join("");
    sel.value = AISET.candUid || "";
    aiTargetInfoRender();
  }
  function aiTargetInfoRender() {
    const sel = $("st-pf-target");
    if (sel && String(sel.value) !== String(AISET.candUid || "")) sel.value = AISET.candUid || "";
    const box = $("st-pf-target-info");
    const all = (AISET.candidates && AISET.candidates.items) || [];
    const it = all.find((x) => String(x.uid) === String(AISET.candUid || ""));
    if (box) {
      if (!it) box.textContent = AISET.candidates ? "请选择一个成员（可按昵称或 UID 筛选）。" : "读取成员列表…";
      else {
        const grp = (it.groups || []).map((g) => `${g.name} ${Number(g.count || 0).toLocaleString()} 条`).join("、");
        box.textContent = `已选：${it.name}（UID ${it.uid}）· 归档发言 ${Number(it.total || 0).toLocaleString()} 条`
          + (grp ? `（${grp}）` : "")
          + (it.has_profile ? ` · 已有档案${it.profile_last_update ? "（更新于 " + it.profile_last_update + "）" : ""}` : " · 尚无档案，将新建");
      }
    }
    const view = $("st-pf-view");
    if (view) view.hidden = !(it && it.has_profile);
    const btn = $("st-pf-update");
    if (btn) {
      const canEdit = !!(AISET.info && AISET.info.can_edit && !AISET.info.demo);
      btn.disabled = !it || AISET.updating || !canEdit;
      btn.textContent = AISET.updating ? "AI 正在整理档案…" : "用 AI 更新 TA 的人物档案";
    }
  }
  async function aiSettingsSave() {
    if (AISET.saving) return;
    const info = AISET.info || {};
    if (!(info.can_edit && !info.demo)) { aiSetLine("st-ai-save-status", "当前不能修改 AI 配置。", "err"); return; }
    const keyEl = $("st-ai-key"), clearKeyEl = $("st-ai-key-clear");
    const tavEl = $("st-ai-tavily"), clearTavEl = $("st-ai-tavily-clear");
    const key = keyEl ? keyEl.value.trim() : "";
    const clearKey = !!(clearKeyEl && clearKeyEl.checked);
    const rebindEl = $("st-ai-rebind-key");
    const rebindKey = !!(rebindEl && !rebindEl.disabled && rebindEl.checked);
    const tav = tavEl ? tavEl.value.trim() : "";
    const clearTav = !!(clearTavEl && clearTavEl.checked);
    if (key && clearKey) { aiSetLine("st-ai-save-status", "不能同时填写新 API Key 并勾选清除。", "err"); return; }
    if (tav && clearTav) { aiSetLine("st-ai-save-status", "不能同时填写新 Tavily Key 并勾选清除。", "err"); return; }
    const body = {
      base_url: String(($("st-ai-base") || {}).value || "").trim(),
      model: String(($("st-ai-model") || {}).value || "").trim(),
      http_proxy: String(($("st-ai-proxy") || {}).value || "").trim(),
      base_revision: AISET.revision || "",
    };
    if (key) body.api_key = key;
    if (clearKey) body.clear_api_key = true;
    if (rebindKey) body.rebind_key = true;
    if (tav) body.tavily_api_key = tav;
    if (clearTav) body.clear_tavily_key = true;
    AISET.saving = true;
    const btn = $("st-ai-save");
    if (btn) btn.disabled = true;
    aiSetLine("st-ai-save-status", "保存中…", "");
    try {
      const res = await api("/api/ai/settings", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      AISET.info = res || {};
      AISET.revision = String((res && res.revision) || AISET.revision || "");
      AISET.loaded = true;
      S.aiConf = aiConfSummary(res);
      aiSettingsRender();
      if (res && res.key_blocked) {
        aiSetLine("st-ai-save-status", res.key_blocked_reason === "insecure_http"
          ? "已保存，但当前明文 HTTP 地址被禁止发送 API Key；请改用 HTTPS 或本机地址并重新填写 Key。"
          : "已保存，但服务来源已变更，原 API Key 已停用；请重新填写 API Key，或勾选「重新绑定」后再保存。", "warn");
      } else if (res && !res.configured) {
        aiSetLine("st-ai-save-status", "已保存，但还需要填写可用的 API Key 才能使用 AI 功能。", "warn");
      } else {
        aiSetLine("st-ai-save-status", "已保存并立即生效。", "ok");
      }
      try { toast("AI 配置已保存"); } catch (e) {}
      if (S.panel === "ai" && !aiSession) renderAiEmpty();
    } catch (e) {
      aiSetLine("st-ai-save-status", "保存失败：" + (e.message || "未知错误"), "err");
    } finally {
      AISET.saving = false;
      const b = $("st-ai-save");
      if (b) b.disabled = !(AISET.info && AISET.info.can_edit && !AISET.info.demo);
    }
  }
  async function aiPromptSave(reset) {
    if (AISET.promptSaving) return;
    const info = AISET.info || {};
    if (!(info.can_edit && !info.demo)) { aiSetLine("st-pf-prompt-status", "当前不能修改提示词。", "err"); return; }
    const ta = $("st-pf-prompt");
    const text = ta ? String(ta.value || "").trim() : "";
    if (!reset && !text) { aiSetLine("st-pf-prompt-status", "提示词不能为空；想恢复默认请点「恢复默认提示词」。", "err"); return; }
    AISET.promptSaving = true;
    const sb = $("st-pf-prompt-save"), rb = $("st-pf-prompt-reset");
    if (sb) sb.disabled = true;
    if (rb) rb.disabled = true;
    aiSetLine("st-pf-prompt-status", "保存中…", "");
    try {
      const body = { base_revision: AISET.revision || "" };
      if (reset) body.reset_profile_prompt = true; else body.profile_prompt = text;
      const res = await api("/api/ai/settings", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      AISET.info = res || AISET.info || {};
      AISET.revision = String((res && res.revision) || AISET.revision || "");
      if (ta) ta.value = (res && res.profile_prompt) || "";
      AISET.promptFilled = true;
      aiSetLine("st-pf-prompt-status", reset ? "已恢复默认提示词。" : "提示词已保存。", "ok");
    } catch (e) {
      aiSetLine("st-pf-prompt-status", "保存失败：" + (e.message || "未知错误"), "err");
    } finally {
      AISET.promptSaving = false;
      const a = $("st-pf-prompt-save"), b = $("st-pf-prompt-reset");
      const canEdit = !!(AISET.info && AISET.info.can_edit && !AISET.info.demo);
      if (a) a.disabled = !canEdit;
      if (b) b.disabled = !canEdit;
    }
  }
  // 用 AI 更新某人的档案：设置页入口与人物档案详情页共用。
  // 返回 {ok:true,...} 或 {ok:false,error}（不抛出，状态通过 onStatus 回调/设置页状态行显示）
  async function profileAiRun(uid, prompt, opts) {
    opts = opts || {};
    const onStatus = typeof opts.onStatus === "function" ? opts.onStatus : ((m, c) => aiSetLine("st-pf-update-status", m, c));
    if (AISET.updating) { onStatus("已有档案更新任务正在进行，请稍候。", "warn"); return { ok: false, error: "busy" }; }
    const uidS = String(uid || "").trim();
    if (!uidS) { onStatus("请先选择要更新的人物。", "err"); return { ok: false, error: "请先选择要更新的人物。" }; }
    if (!(S.aiConf && S.aiConf.configured)) {
      const msg = "还没有配置 AI 服务：请先到 设置 → AI 与人物 填写 API Key、服务地址和模型并保存。";
      onStatus(msg, "err");
      try { toast(msg, 5000); } catch (e) {}
      return { ok: false, error: msg };
    }
    const promptS = String(prompt || "").trim();
    AISET.updating = true;
    const btn = $("st-pf-update"), detailBtn = opts.detailBtn || null;
    if (btn) btn.disabled = true;
    if (detailBtn) { detailBtn.disabled = true; detailBtn.textContent = "AI 更新中…"; }
    aiTargetInfoRender();
    onStatus("AI 正在整理人物档案，请稍候（可能需要几十秒）…", "warn");
    try {
      const body = { uid: uidS };
      if (promptS) {
        body.prompt = promptS;
        if (AISET.revision) body.base_revision = AISET.revision;
      }
      const res = await api("/api/profile-ai/update", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (res && res.ai_revision) AISET.revision = String(res.ai_revision);
      if (AISET.info && promptS) {
        AISET.info.profile_prompt = promptS;
        AISET.info.profile_prompt_is_default = false;
      }
      pfMap = null; pfFetchedAt = 0; pfPromise = null;
      const all = (AISET.candidates && AISET.candidates.items) || [];
      const ci = all.find((x) => String(x.uid) === uidS);
      if (ci) {
        ci.has_profile = true;
        if (res && res.profile) {
          ci.profile_last_update = res.profile.last_update || ci.profile_last_update || "";
          ci.profile_intro = res.profile.intro || "";
          ci.name = res.profile.name || ci.name;
        }
      }
      if (AISET.candidates) aiCandidatesRender();
      const msg = (res && res.message) || "人物档案已更新";
      onStatus(msg, "ok");
      try { toast(msg); } catch (e) {}
      return res || { ok: true };
    } catch (e) {
      const msg = (e && e.message) || "未知错误";
      onStatus("更新失败：" + msg, "err");
      try { toast("AI 更新人物档案失败：" + msg, 6000); } catch (e2) {}
      return { ok: false, error: msg };
    } finally {
      AISET.updating = false;
      if (detailBtn) { detailBtn.disabled = false; detailBtn.textContent = "AI 更新档案"; }
      aiTargetInfoRender();
    }
  }
  function openSettingsAt(tab) {
    S.stTab = tab || "ai";
    openSettingsDialog();
  }
  function bindAiSettingsUi() {
    const bind = (id, ev, fn) => { const el2 = $(id); if (el2) el2.addEventListener(ev, fn); };
    bind("st-ai-save", "click", aiSettingsSave);
    bind("st-pf-hover", "change", () => {
      const el2 = $("st-pf-hover");
      const on = !!(el2 && el2.checked);
      try { localStorage.setItem("wcd.pfhover", on ? "1" : "0"); } catch (e) {}
      if (!on) pfCardHide();
      toast(on ? "悬停头像显示人物档案卡：开" : "悬停头像显示人物档案卡：关");
    });
    bind("st-ai-base", "input", aiOriginHint);
    bind("st-ai-key-toggle", "click", () => {
      const k = $("st-ai-key"), b = $("st-ai-key-toggle");
      if (!k || !b) return;
      const show = k.type === "password";
      k.type = show ? "text" : "password";
      b.textContent = show ? "隐藏" : "显示";
    });
    bind("st-pf-prompt-save", "click", () => aiPromptSave(false));
    bind("st-pf-prompt-reset", "click", () => aiPromptSave(true));
    bind("st-pf-target-filter", "input", aiCandidatesRender);
    bind("st-pf-target", "change", () => {
      const sel = $("st-pf-target");
      AISET.candUid = sel ? String(sel.value || "") : "";
      aiTargetInfoRender();
    });
    bind("st-pf-update", "click", () => {
      const ta = $("st-pf-prompt");
      profileAiRun(AISET.candUid, ta ? String(ta.value || "").trim() : "", {});
    });
    bind("st-pf-view", "click", () => {
      const uid = AISET.candUid;
      if (!uid) return;
      closeSettingsDialog();
      openPanel("profiles");
      openProfileDetail(uid);
    });
  }

  function openSettingsDialog() {
    const dlg = $("settings-dialog");
    if (!dlg || dlg.open) return;
    if (!S.chatBg) S.chatBg = readChatBg();
    if (!S.stBgTarget) S.stBgTarget = (!S.merge && S.current) ? String(S.current) : "__global__";
    stBuildBgTargets();
    syncSettingsUi();
    stSwitchTab(S.stTab || "appearance");
    storageLoad(true).catch(() => {});
    aiSettingsLoad(true).catch(() => {});
    try {
      if (typeof dlg.showModal === "function") dlg.showModal();
      else dlg.setAttribute("open", "");
    } catch (e) { dlg.setAttribute("open", ""); }
  }
  function closeSettingsDialog() {
    const dlg = $("settings-dialog");
    if (!dlg) return;
    if (dlg.open) { try { dlg.close(); } catch (e) { dlg.removeAttribute("open"); } }
    else dlg.removeAttribute("open");
  }
  // 从设置进入的二级设置页（消息呈现 / 本群提醒 / 黑名单 / 监控群 / 合并 / 关于…）：
  // 关闭后回到一级「设置」面板，并保留进入前的分类页。
  let stSubReturn = null;
  const ST_SUB_DIALOGS = ["present-dialog", "notif-dialog", "blk-dialog", "group-settings-dialog",
    "list-groups-dialog", "merge-groups-dialog", "about-dialog", "storage-dialog"];
  function stSubDialogClosed(ev) {
    if (!stSubReturn) return;
    // 兼容两种调用：原生 close 事件（event.currentTarget）与关闭按钮的显式调用（dialog 元素）。
    // close 事件派发时，正在关闭的这个 dialog 可能仍带 open 属性；必须把它排除，
    // 否则任何二级/三级设置页关闭都会误判为“还有别的 dialog 开着”，永远回不到上一级。
    const closing = ev && (ev.currentTarget || (ev.nodeType === 1 ? ev : ev.target));
    const stillOpen = [...document.querySelectorAll("dialog[open]:not(#settings-dialog)")]
      .some((d) => d !== closing);
    // 只有还有更上层的设置页（如消息呈现 → 第 3 级提醒/黑名单）开着时先不返回；
    // 最上层关闭后仍回到最初的设置分类。
    if (stillOpen) return;
    const tab = stSubReturn.tab;
    stSubReturn = null;
    S.stTab = tab || S.stTab || "reading";
    openSettingsDialog();
  }
  function stOpenSubDialog(openFn, dialogId) {
    const tab = S.stTab || "reading";
    closeSettingsDialog();
    stSubReturn = { tab };
    try {
      openFn();
    } catch (e) {
      stSubReturn = null;
      S.stTab = tab;
      openSettingsDialog();
      throw e;
    }
    const d = dialogId ? $(dialogId) : null;
    if (!d || !d.open) {
      // 二级页没打开（例如接口失败/前置条件不满足）：不要停在聊天页，直接回设置
      stSubReturn = null;
      S.stTab = tab;
      openSettingsDialog();
    }
  }
  ST_SUB_DIALOGS.forEach((id) => {
    const d = $(id);
    if (d) d.addEventListener("close", stSubDialogClosed);
  });
  function applyFileSettings(value) {
    S.fileSettings = value || null;
    const section = $("st-files");
    if (!section) return;
    section.hidden = !value;
    if (!value) return;
    $("st-files-auto").checked = value.auto;
    $("st-files-limit").value = value.limit;
    $("st-files-limit").disabled = !value.auto;
    $("st-files-click").value = value.click;
  }
  async function saveFileSettings() {
    const previous = S.fileSettings;
    if (!previous) return;
    const auto = $("st-files-auto"), limit = $("st-files-limit"), click = $("st-files-click");
    if (!limit.checkValidity()) {
      applyFileSettings(previous);
      toast("自动下载上限请输入 1 到 100 的整数");
      return;
    }
    const next = {auto:auto.checked,limit:Number(limit.value),click:click.value};
    auto.disabled = limit.disabled = click.disabled = true;
    try {
      const saved = await api("/api/files/settings",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(next)});
      if (S.fileSettings !== previous) return;
      applyFileSettings(saved);
      for (const m of S.items) if (m.file?.file_mid && !m.file.local) {
        updateFileCard(m);
      }
    } catch (e) {
      if (S.fileSettings === previous) applyFileSettings(previous);
      toast("文件设置保存失败：" + e.message);
    } finally {
      auto.disabled = click.disabled = false;
      limit.disabled = !S.fileSettings?.auto;
    }
  }
  const SPACE = { busy: false, cred: "", generation: 0, planId: "" };
  function applySpace(boot) {
    S.storageUsage = !!boot.storage_usage;
    S.storagePlan = !!boot.storage_plan;
    S.historyCap = !!(boot.history && boot.history.enabled);
    S.remotePage = !!boot.history_page;
    S.remoteAtEnd = false;
    if ($("st-space-tab")) $("st-space-tab").hidden = !S.storageUsage;
    if ($("st-history-tab")) $("st-history-tab").hidden = !S.historyCap;
    if ($("btn-history")) $("btn-history").hidden = !S.historyCap;
    try { if (typeof layoutTools === "function") layoutTools(); } catch (e) {}
    const cred = String(boot.send?.cred || "");
    if (cred !== SPACE.cred || !S.storageUsage) {
      SPACE.generation++;
      SPACE.busy = false;
      SPACE.cred = cred;
      SPACE.planId = "";
      if ($("space-data")) $("space-data").hidden = true;
      if ($("space-confirm")) $("space-confirm").hidden = true;
      if ($("space-status")) $("space-status").textContent = "";
    }
  }
  // 新版存储页（storage_plan）：分类 + 计划 + 确认。
  function renderSpacePlan(data, sess, size) {
    const c = data.categories || {};
    SPACE.planId = String(data.plan_id || "");
    S.lastSpaceUsage = data;
    const rowsDef = [
      ["program", "桌面程序", "#9573cb"], ["database", "消息数据库", "#538ad8"],
      ["images", "图片与表情", "#219983"], ["video", "视频与动态照片", "#1f7e6b"],
      ["voice", "语音", "#4aa3c0"], ["files", "文件", "#538ad8"],
      ["favorites", "收藏及其他", "#7a8ff0"],
      ["other", "其他本地数据（界面缓存等）", "#b0aab8"],
      ["unknown", "待确认数据", "#df9c3a"],
      ["cache", "可再生缓存", "#88949f"],
    ];
    let total = 0;
    for (const [k] of rowsDef) total += Number(c[k] || 0);
    $("space-total").textContent = size(total);
    const rows = $("space-rows"), bar = $("space-bar");
    rows.replaceChildren(); bar.replaceChildren();
    for (const [k, label, color] of rowsDef) {
      const v = Number(c[k] || 0);
      const segment = el("span"), dot = el("i"), row = el("div", "st-row");
      segment.style.backgroundColor = dot.style.backgroundColor = color;
      segment.style.width = (total ? v / total * 100 : 0) + "%";
      bar.append(segment);
      const title = el("span", "st-row-main");
      title.textContent = label;
      row.append(dot, title, size(v));
      rows.append(row);
    }
    $("space-shared").textContent = "共享文件已避免重复计入 " + size(data.shared) + "。大小按文件内容估算，可能与系统显示略有差异。";
    $("space-reclaim").textContent = "可清理 " + size(data.reclaim) + "（" + (data.plan_items || 0) + " 个文件）";
    $("space-reclaim-desc").textContent = data.reclaim
      ? "只清理本机可以重新生成的副本和无用临时文件，保留聊天记录、图片、视频、语音、文件及收藏。"
      : "暂无可安全清理的内容（可清理 0 B）。";
    $("space-confirm-text").textContent = "预计释放 " + size(data.reclaim) +
      "。只清理本机可以重新生成的副本和无用临时文件，保留聊天记录、图片、视频、语音、文件及收藏。";
    $("space-data").hidden = false;
    const can = Number(data.reclaim || 0) > 0 && !!SPACE.planId && !!sess && sess === SPACE.cred;
    $("space-clear").disabled = !can;
    $("space-clear").title = can ? "" : (data.reclaim ? "请先重新统计" : "没有可安全清理的缓存");
  }
  async function loadSpace(doClean = false) {
    if (!S.storageUsage || SPACE.busy) return;
    const sess = String(S.send?.cred || "");
    if (doClean && (!sess || sess !== SPACE.cred || $("space-confirm").hidden)) return;
    const generation = SPACE.generation;
    const status = $("space-status"), button = $("space-clear");
    const size = n => fmtBytes(n) || "0 B";
    SPACE.busy = true;
    $("space-confirm").hidden = true;
    button.disabled = $("space-refresh").disabled = true;
    status.textContent = doClean ? "正在清理…" : "正在统计…";
    let note = "";
    try {
      if (S.storagePlan) {
        if (doClean) {
          const res = await api("/api/storage/clean", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ confirm: true, sess, plan_id: SPACE.planId || "" }),
          });
          if (generation !== SPACE.generation) return;
          note = "已清理 " + res.removed + " 个文件，释放 " + size(res.freed) +
            (res.skipped ? "，跳过 " + res.skipped + " 个" : "") +
            (res.failed ? "，失败 " + res.failed + " 个" : "") + "。";
        }
        const data = await api("/api/storage/usage");
        if (generation !== SPACE.generation) return;
        renderSpacePlan(data, sess, size);
        status.textContent = note;
      } else {
        const data = doClean ? await api("/api/storage/clear-cache", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirm: true, sess })
        }) : await api("/api/storage/usage");
        if (generation !== SPACE.generation) return;
        const groups = [
          ["media", "已归档图片与附件", "#219983"], ["database", "聊天数据库", "#538ad8"],
          ["cache", "缓存", "#df9c3a"], ["program", "桌面程序", "#9573cb"], ["other", "其他本地数据", "#88949f"]
        ];
        const total = groups.reduce((sum, [k]) => sum + data[k], 0);
        $("space-total").textContent = size(total);
        const rows = $("space-rows"), bar = $("space-bar");
        rows.replaceChildren(); bar.replaceChildren();
        for (const [k, label, color] of groups) {
          const segment = el("span"), dot = el("i"), row = el("div", "st-row");
          segment.style.backgroundColor = dot.style.backgroundColor = color;
          segment.style.width = (data[k] / (total || 1) * 100) + "%";
          bar.append(segment);
          const title = el("span", "st-row-main");
          title.textContent = label;
          row.append(dot, title, size(data[k])); rows.append(row);
        }
        $("space-shared").textContent = "共享文件已避免重复计入 " + size(data.shared) + "。大小按文件内容估算，可能与系统显示略有差异。";
        $("space-reclaim").textContent = "预计可释放 " + size(data.reclaim);
        $("space-data").hidden = false;
        button.disabled = !data.reclaim || !sess || sess !== SPACE.cred;
        status.textContent = (doClean ? "已清理 " + data.removed + " 个文件，预计释放 " + size(data.freed) + "。" : "") +
          (data.skipped ? "已跳过 " + data.skipped + " 个正在使用或无法访问的文件。" : "");
      }
    } catch (e) {
      if (generation === SPACE.generation) {
        status.textContent = (doClean ? "清理失败：" : "统计失败，") + (e && e.message ? e.message : "请重新统计。");
      }
    } finally {
      if (generation === SPACE.generation) {
        SPACE.busy = false;
        $("space-refresh").disabled = false;
      }
    }
  }
  // ── 聊天记录：获取全部历史消息（任务中心）────────────────────
  const HIST = { sel: new Set(), est: null, tasks: [], tasksSig: "", dialogGids: [], timer: 0, busy: false };
  const HIST_STATE = {
    queued: "排队中", running: "正在获取历史消息", paused: "已暂停", stopped: "已停止",
    waiting_net: "等待网络", waiting_rate: "等待限流", waiting_login: "等待登录",
    no_space: "磁盘空间不足", error: "异常待处理",
    done: "已到可确认边界（连续两次空页 · 待复查）",
  };
  function histCap() { return !!S.historyCap; }
  function histDt(ts) {
    if (!ts) return "—";
    const d = new Date(Number(ts));
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function histEstLabel(item) {
    if (!item) return "—";
    return histDt(item.expected_from) + (item.basis === "joined" ? "（按入群时间）" : "（按近两年估算，入群时间未知）");
  }
  // 按北京时间取 YYYY-MM-DD（截止日期用；本地时区不同也不会偏一天）
  function histCstDate(ms) {
    const d = new Date(Number(ms) + 8 * 3600 * 1000);
    return d.getUTCFullYear() + "-" + pad(d.getUTCMonth() + 1) + "-" + pad(d.getUTCDate());
  }
  function histScopeDefaults() {
    const u = $("hist-until"), dy = $("hist-days"), mx = $("hist-max");
    if (u && !u.value) u.value = histCstDate(Date.now() - 30 * 86400 * 1000);
    if (dy && !dy.value) dy.value = "30";
    if (mx && !mx.value) mx.value = "500";
  }
  // 读取「获取范围」→ { body: {until_ts|max_msgs}, text }（非法输入抛错，不静默按全部提交）
  function histScopeBody() {
    const scope = (document.querySelector('input[name="hist-scope"]:checked') || {}).value || "all";
    if (scope === "until") {
      const v = String(($("hist-until") && $("hist-until").value) || "").trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("请选择截止日期（如 2026-12-20）");
      const t = Date.parse(v + "T00:00:00+08:00");
      if (!isFinite(t)) throw new Error("截止日期无效");
      if (t > Date.now()) throw new Error("截止日期不能晚于现在");
      return { body: { until_ts: t }, text: "只取到 " + v + "（含当天）" };
    }
    if (scope === "days") {
      const n = parseInt(String(($("hist-days") && $("hist-days").value) || ""), 10);
      if (!(n >= 1 && n <= 3650)) throw new Error("「最近多少天」请填 1–3650");
      return { body: { until_ts: Date.now() - n * 86400 * 1000 }, text: "最近 " + n + " 天" };
    }
    if (scope === "max") {
      const n = parseInt(String(($("hist-max") && $("hist-max").value) || ""), 10);
      if (!(n >= 1 && n <= 1000000)) throw new Error("「每群最多条数」请填 1–1000000");
      return { body: { max_msgs: n }, text: "每群最多 " + n + " 条" };
    }
    return { body: {}, text: "全部可访问历史" };
  }
  function histError(code) {
    return ({
      interrupted: "上次运行中断，可点继续", network: "网络异常，稍后自动重试",
      rate_limited: "请求过快被服务端限流，稍后自动重试",
      no_space: "磁盘剩余空间不足（仅同步消息仍可继续），清理空间后会自动重试",
      rejected: "服务端拒绝，稍后重试或点继续", login: "登录已过期，请重新登录后点继续",
      no_progress: "分页没有前进，已暂停重试", bad_message: "返回的数据无法解析",
      foreign_message: "返回了不属于该群的消息", conflict: "消息编号与其它群冲突",
      missing_cursor: "返回缺少可分页的消息编号",
      reached_until: "已到设定的截止日期，任务完成（更早的消息未获取）",
      reached_max: "已达到设定的条数上限，任务完成",
    })[code] || code;
  }
  // 只合并已经打开的时间窗口。窗口之前的记录仍留在数据库，由上翻按页加载。
  const historyPages = new Map();
  let historyPageTimer = 0, historyRunning = false, historyQuoteTimer = 0;
  function queueHistoryPage(task) {
    const gid = Number(task?.gid);
    if (!gid || !Array.isArray(task.inserted) || !task.inserted.length) return;
    // 大批补录时只重查未命中的引用，避免每页都重查全部可见卡片。
    if (!historyQuoteTimer && (Q_RES_CACHE.size || Q_RES_PROMISES.size)) {
      historyQuoteTimer = setTimeout(() => {
        historyQuoteTimer = 0;
        for (const [key, entry] of Q_RES_CACHE) if (!entry.v) Q_RES_CACHE.delete(key);
        Q_RES_PROMISES.clear();
        qResEpoch++;
        scheduleQuoteResolve();
      }, 2500);
    }
    let page = historyPages.get(gid);
    if (!page) historyPages.set(gid, page = new Map());
    for (const row of task.inserted) page.set(String(row.mid), Number(row.ts));
    if (!historyPageTimer && !historyRunning) historyPageTimer = setTimeout(flushHistoryPages, 550);
  }
  function historyViews(gid) {
    const merged = S.mergeGids.some(g => Number(g) === gid);
    const views = [];
    if (S.merge ? merged : Number(S.current) === gid) views.push(S);
    if (S.merge || Number(S.current) !== gid) views.push(S.groupCache[gid]);
    if (!S.merge && merged) views.push(S.groupCache.merge);
    return views.filter(v => Array.isArray(v?.items));
  }
  function historyFits(view, ts) {
    const rows = view.items;
    if (!rows.length) return true;
    if (ts < Number(rows[0].ts)) return false;
    const context = view === S ? S.mode === "context" : view.ctxRestore;
    return !context || ts <= Number(rows[rows.length - 1].ts);
  }
  function historyBusy() {
    return S.loading || S.loadingNewer || S.restoring || SHARE.on || bootPin ||
      [...listEl.querySelectorAll("video")].some(v => !v.paused);
  }
  async function flushHistoryPages() {
    historyPageTimer = 0;
    if (historyRunning || !historyPages.size) return;
    const pages = new Map(historyPages);
    historyPages.clear();
    historyRunning = true;
    const cred = S.send?.cred, instance = S.instance;
    const sameAccount = () => cred === S.send?.cred && instance === S.instance;
    const retry = (gid, page) => {
      if (!sameAccount()) return;
      const pending = historyPages.get(gid) || new Map();
      for (const [mid, ts] of page) pending.set(mid, ts);
      historyPages.set(gid, pending);
    };
    const updates = [];
    const gen = viewGen;
    let redraw = false;
    try {
      for (const [gid, page] of pages) {
        if (!sameAccount()) break;
        const views = historyViews(gid);
        if (!views.length) continue;
        if (S.loading && views.includes(S)) { retry(gid, page); continue; }
        const needed = [];
        for (const [mid, ts] of page) {
          if (views.some(v => !v.mids.has(mid) && historyFits(v, ts))) needed.push(mid);
        }
        for (const v of views) {
          if (!v.items.length || [...page.values()].some(ts => ts < Number(v.items[0].ts))) {
            v.hasMore = true;
            if (v === S && S.merge) {
              if (!S.mgMore) mgUpReset(true);
              S.mgMore[gid] = true;
            }
            if (v === S) updateLoadTop();
          }
        }
        if (!needed.length) continue;
        if (views.includes(S) && historyBusy()) { retry(gid, page); continue; }
        const fresh = [];
        // bymids 每次最多返回 30 条。首个空窗口只取最近一屏。
        if (views.every(v => !v.items.length)) {
          needed.sort((a,b) => page.get(b) - page.get(a));
          needed.splice(80);
        }
        try {
          for (let i = 0; i < needed.length; i += 30) {
            const mids = encodeURIComponent(needed.slice(i, i + 30).join(","));
            const data = await api("/api/bymids?gid=" + gid + "&mids=" + mids);
            fresh.push(...(data.items || []).filter(m => Number(m.gid) === gid && m.history_only));
            if (viewGen !== gen || !sameAccount()) break;
          }
        } catch (_) {
          // 临时网络错误最多重试两次，避免服务不可达时无限请求。
          if ((page.retries || 0) < 2 && sameAccount()) {
            retry(gid, page);
            historyPages.get(gid).retries = (page.retries || 0) + 1;
          }
          continue;
        }
        updates.push({gid, page, fresh});
      }
      // 请求全部返回后一次性更新，期间切换视图则按新窗口重算。
      for (const {gid, page, fresh} of updates) {
        const views = historyViews(gid);
        if (gen !== viewGen || !sameAccount() || (views.includes(S) && historyBusy())) {
          retry(gid, page); continue;
        }
        for (const v of views) {
          const add = fresh.filter(m => !v.mids.has(String(m.mid)) && historyFits(v, Number(m.ts)));
          if (!add.length) continue;
          v.items = v.items.concat(add).sort(cmpTsId);
          v.mids = new Set(v.items.map(m => String(m.mid)));
          if (v === S) redraw = true;
        }
      }
    } finally {
      historyRunning = false;
      if (historyPages.size) historyPageTimer = setTimeout(flushHistoryPages, 900);
      if (sameAccount() && redraw) renderKeepPosition(true);
    }
  }

  function histSyncAll() {
    const all = $("hist-all");
    if (!all) return;
    const gids = S.groups.map(g => Number(g.gid));
    all.checked = gids.length > 0 && gids.every(g => HIST.sel.has(g));
    all.indeterminate = !all.checked && gids.some(g => HIST.sel.has(g));
  }
  async function histLoadGroups() {
    const box = $("hist-groups");
    if (!box || !histCap()) return;
    const gids = S.groups.map(g => Number(g.gid)).join(",");
    try {
      HIST.est = await api("/api/history/estimate?gids=" + encodeURIComponent(gids));
    } catch (e) { HIST.est = { items: [] }; }
    const items = new Map((HIST.est.items || []).map(i => [Number(i.gid), i]));
    box.replaceChildren();
    for (const g of S.groups) {
      const gid = Number(g.gid);
      const it = items.get(gid) || {};
      const row = el("div", "st-row hist-group-row");
      const label = el("label", "hist-group-main");
      const cb = el("input");
      cb.type = "checkbox";
      cb.value = String(gid);
      cb.checked = HIST.sel.has(gid);
      cb.addEventListener("change", () => { if (cb.checked) HIST.sel.add(gid); else HIST.sel.delete(gid); histSyncAll(); });
      const name = el("span", "st-row-main");
      name.textContent = g.name || ("群 " + gid);
      label.append(cb, name);
      const desc = el("span", "st-row-desc hist-group-desc");
      desc.textContent = "预计可追溯到 " + histEstLabel(it) + " · 本地 " + (it.local_count || 0) + " 条" +
        (it.local_earliest ? "（最早 " + histDt(it.local_earliest) + "）" : "");
      row.append(label, desc);
      box.append(row);
    }
    histSyncAll();
  }
  async function histLoadTasks() {
    if (!histCap()) return;
    let data;
    try { data = await api("/api/history/tasks"); } catch (e) { return; }
    const sig = JSON.stringify(data.items || []);
    if (sig === HIST.tasksSig) return;
    HIST.tasksSig = sig;
    HIST.tasks = data.items || [];
    histRenderTasks();
  }
  function histRenderTasks() {
    const box = $("hist-tasks");
    if (!box) return;
    box.replaceChildren();
    if (!HIST.tasks.length) {
      const p = el("p", "st-sec-note");
      p.textContent = "还没有历史任务。";
      box.append(p);
      return;
    }
    for (const t of HIST.tasks) {
      const card = el("div", "hist-task");
      const head = el("div", "hist-task-head");
      const name = el("strong", "hist-task-name");
      const scopeDone = t.state === "done" && (t.error === "reached_until" || t.error === "reached_max");
      const stateLabel = scopeDone
        ? (t.error === "reached_until" ? "已到设定日期（完成）" : "已达设定条数（完成）")
        : (HIST_STATE[t.state] || t.state);
      name.textContent = (t.name || ("群 " + t.gid)) + " · " + stateLabel;
      head.append(name);
      const btns = el("div", "hist-task-btns");
      const st = String(t.state || "");
      const addBtn = (label, action) => {
        const b = el("button", "mini-btn");
        b.type = "button";
        b.textContent = label;
        b.addEventListener("click", () => histAct(t.id, action));
        btns.append(b);
      };
      if (st === "queued" || st === "running" || st === "waiting_net" || st === "waiting_rate" || st === "no_space") { addBtn("暂停", "pause"); addBtn("停止", "stop"); }
      if (st === "paused" || st === "error" || st === "waiting_login") { addBtn("继续", "resume"); addBtn("停止", "stop"); }
      if (st === "stopped") addBtn("继续", "resume");
      if (st === "done") addBtn("重新检查缺口", "rescan");
      if (Number(t.media_pending || 0) > 0 && st !== "running" && st !== "queued") addBtn("补齐媒体", "media");
      head.append(btns);
      card.append(head);
      const lines = [];
      if (t.oldest_ts && t.newest_ts) lines.push("已从 " + histDt(t.newest_ts) + " 翻到 " + histDt(t.oldest_ts));
      lines.push("预计可追溯到 " + histDt(t.expected_from));
      const scopeBits = [];
      if (Number(t.until_ts) > 0) scopeBits.push("只取到 " + histCstDate(t.until_ts) + "（含当天）");
      if (Number(t.max_msgs) > 0) scopeBits.push("每群最多 " + t.max_msgs + " 条");
      if (scopeBits.length) lines.push("范围：" + scopeBits.join("；"));
      if (t.state === "done" && !t.error) lines.push("连续两次空页确认到这里；不能确认平台是否还有更早的（可点「重新检查缺口」复查）");
      lines.push("已提交 " + (t.pages || 0) + " 页 · 已核对 " + (t.seen || 0) + " 条 · 新增 " + (t.added || 0) + " 条 · 已有 " + (t.existing || 0) + " 条");
      lines.push("媒体已保存 " + (t.media_saved || 0) + " 项 · 待处理 " + (t.media_pending || 0) + " 项");
      if (t.error) lines.push("原因：" + histError(t.error));
      if (t.retry_at && Number(t.retry_at) > Date.now()) lines.push("下次重试约 " + histDt(t.retry_at));
      lines.push("最后保存 " + fmtTimeSec(t.updated_at || t.created_at || 0));
      for (const ln of lines) {
        const p = el("div", "hist-task-line");
        p.textContent = ln;
        card.append(p);
      }
      box.append(card);
    }
  }
  async function histAct(id, action) {
    const sess = String(S.send?.cred || "");
    if (!sess || HIST.busy) return;
    HIST.busy = true;
    try {
      const res = await api("/api/history/task", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sess, id, action }) });
      if (action === "media") toast("已重新排队 " + ((res && res.requeued) || 0) + " 项媒体");
      await histLoadTasks();
    } catch (e) { toast("操作失败：" + (e.message || "")); }
    finally { HIST.busy = false; }
  }
  async function histOpenDialog(gids) {
    if (!histCap()) return;
    const dlg = $("hist-dialog");
    if (!dlg) return;
    HIST.dialogGids = Array.from(new Set(gids.map(Number))).filter(n => S.groups.some(g => Number(g.gid) === n));
    if (!HIST.dialogGids.length) { toast("请先选择要获取历史消息的群"); return; }
    const body = $("hist-confirm-body"), st = $("hist-dialog-status");
    if (st) st.textContent = "";
    body.replaceChildren();
    const line = (cls, text) => { const d = el("div", "hist-confirm-line" + (cls ? " " + cls : "")); d.textContent = text; body.append(d); return d; };
    histScopeDefaults();
    // 每次打开都回到「全部可访问历史」，避免上次选的日期/条数被无意沿用
    const allScope = document.querySelector('input[name="hist-scope"][value="all"]');
    if (allScope) allScope.checked = true;
    line("", "账号：" + (S.send?.own_name || "—"));
    line("", "目标群：" + HIST.dialogGids.map(g => (groupById(g)?.name || ("群 " + g))).join("、"));
    try { line("", "范围：" + histScopeBody().text + "（可在下方修改）"); } catch (e) { /* 输入未填好时忽略 */ }
    if ($("hist-sub")) $("hist-sub").textContent = "确认前不会读取任何历史消息。";
    try {
      const est = await api("/api/history/estimate?gids=" + encodeURIComponent(HIST.dialogGids.join(",")));
      for (const it of est.items || []) {
        line("hist-confirm-g", (it.name || ("群 " + it.gid)) + "：预计可追溯到 " + histEstLabel(it) +
          " · 本地 " + (it.local_count || 0) + " 条" + (it.local_earliest ? "（最早 " + histDt(it.local_earliest) + "）" : ""));
      }
    } catch (e) { /* 估算失败不阻断确认 */ }
    if (S.lastSpaceUsage && typeof S.lastSpaceUsage.reclaim === "number") {
      line("", "存储：可清理 " + (fmtBytes(S.lastSpaceUsage.reclaim) || "0 B") + "（历史消息只新增，不会自动清理任何归档）");
    }
    try { if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", ""); } catch (e) {}
  }
  async function histConfirmStart() {
    const sess = String(S.send?.cred || "");
    if (!sess || HIST.busy) return;
    const dlg = $("hist-dialog"), st = $("hist-dialog-status");
    const mode = (document.querySelector('input[name="hist-mode"]:checked') || {}).value || "default";
    let scope;
    try { scope = histScopeBody(); } catch (e) { if (st) st.textContent = e.message; return; }
    HIST.busy = true;
    if (st) st.textContent = "正在创建任务…";
    try {
      const payload = Object.assign({ sess, gids: HIST.dialogGids, mode }, scope.body);
      await api("/api/history/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      HIST.busy = false;
      try { if (dlg && dlg.close) dlg.close(); else if (dlg) dlg.removeAttribute("open"); } catch (e) {}
      toast("已开始获取历史消息，可在「设置 → 聊天记录」查看进度");
      S.stTab = "history";
      openSettingsDialog();
      histRefreshPane();
    } catch (e) {
      HIST.busy = false;
      if (st) st.textContent = "无法开始：" + (e.message || "请稍后重试");
    }
  }
  function histRefreshPane() {
    if (!histCap()) return;
    histLoadGroups().then(histLoadTasks).catch(() => {});
  }
  function histBindUi() {
    // 绑定不依赖能力位（bindSettingsDialog 在 bootstrap 之前就跑）：入口按钮的显隐由 applySpace 控制
    $("hist-refresh")?.addEventListener("click", histRefreshPane);
    $("hist-all")?.addEventListener("change", (e) => {
      HIST.sel.clear();
      if (e.target.checked) S.groups.forEach(g => HIST.sel.add(Number(g.gid)));
      $("hist-groups")?.querySelectorAll('input[type="checkbox"]').forEach((cb) => { cb.checked = !!e.target.checked; });
    });
    $("hist-start")?.addEventListener("click", () => {
      const gids = Array.from(HIST.sel);
      if (!gids.length) { toast("请先勾选要获取历史消息的群"); return; }
      histOpenDialog(gids);
    });
    $("btn-history")?.addEventListener("click", () => histOpenDialog([Number(S.current)]));
    const close = () => { const d = $("hist-dialog"); try { if (d && d.close) d.close(); else if (d) d.removeAttribute("open"); } catch (e) {} };
    $("hist-cancel")?.addEventListener("click", close);
    $("hist-x")?.addEventListener("click", close);
    $("hist-go")?.addEventListener("click", histConfirmStart);
  }
  function bindSettingsDialog() {
    $("space-refresh")?.addEventListener("click", () => loadSpace());
    $("space-clear")?.addEventListener("click", () => { $("space-confirm").hidden = false; $("space-cancel").focus(); });
    $("space-cancel")?.addEventListener("click", () => { $("space-confirm").hidden = true; $("space-clear").focus(); });
    $("space-yes")?.addEventListener("click", () => loadSpace(true));
    $("st-files")?.addEventListener("change", saveFileSettings);
    histBindUi();
    const openBtn = $("btn-open-settings");
    if (openBtn) openBtn.addEventListener("click", openSettingsDialog);
    const dlg = $("settings-dialog");
    if (!dlg) return;
    const close = $("st-close"), done = $("st-done");
    if (close) close.addEventListener("click", closeSettingsDialog);
    if (done) done.addEventListener("click", closeSettingsDialog);
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); closeSettingsDialog(); });
    dlg.addEventListener("click", (e) => { if (e.target === dlg) closeSettingsDialog(); });
    document.querySelectorAll("#st-nav [data-st-tab]").forEach((b) => {
      b.addEventListener("click", () => stSwitchTab(b.dataset.stTab));
    });
    // 外观
    document.querySelectorAll("#st-theme-seg [data-st-theme]").forEach((b) => {
      b.addEventListener("click", () => { applyTheme(b.dataset.stTheme === "dark" ? "dark" : "light"); syncSettingsUi(); });
    });
    document.querySelectorAll("#st-accent-swatches [data-st-accent]").forEach((b) => {
      b.addEventListener("click", () => { applyAccent(b.dataset.stAccent || ""); syncSettingsUi(); });
    });
    const ac = $("st-accent-color");
    if (ac) ac.addEventListener("input", () => { applyAccent(ac.value || ""); });
    const ar = $("st-accent-reset");
    if (ar) ar.addEventListener("click", () => { applyAccent(""); syncSettingsUi(); toast("已恢复默认橙色主题"); });
    document.querySelectorAll("#st-namecolor-seg [data-st-namecolor]").forEach((b) => {
      b.addEventListener("click", () => {
        const v = b.dataset.stNamecolor === "color" ? "color" : "gray";
        if (S.nameColor !== v) $("btn-namecolor").click();
        syncSettingsUi();
      });
    });
    const bindToggle = (id, key, btnId) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener("change", () => {
        if (!!el.checked !== !!S[key]) $(btnId).click();
        syncSettingsUi();
      });
    };
    bindToggle("st-bubble", "bubble", "btn-bubble");
    bindToggle("st-ptime", "ptime", "btn-ptime");
    bindToggle("st-follow", "follow", "btn-follow");
    bindToggle("st-attitude", "attitude", "btn-attitude");
    // 聊天背景
    const bgTarget = $("st-bg-target");
    if (bgTarget) bgTarget.addEventListener("change", () => { S.stBgTarget = bgTarget.value; stSyncBg(); });
    document.querySelectorAll("#st-bg-modes [data-st-bg-mode]").forEach((b) => {
      b.addEventListener("click", () => {
        const target = stBgTargetValue();
        const isGlobal = target === "__global__";
        const mode = b.dataset.stBgMode;
        stBgCommit((next) => {
          const key = String(target);
          if (isGlobal) {
            const cfg = next.global;
            cfg.mode = mode === "color" ? "color" : (mode === "image" ? "image" : "none");
            if (cfg.mode === "color" && !chatBgHex(cfg.color)) cfg.color = CHATBG_DEFAULT_COLOR;
          } else {
            const cfg = stEnsureGroupBg(next, key);
            if (mode === "color" || mode === "image") {
              cfg.mode = mode;
              if (cfg.mode === "color" && !chatBgHex(cfg.color)) cfg.color = CHATBG_DEFAULT_COLOR;
            } else {
              cfg.mode = "inherit";
            }
          }
        });
      });
    });
    const setBgColor = (value) => {
      const c = chatBgHex(value);
      if (!c) return;
      const target = stBgTargetValue();
      const isGlobal = target === "__global__";
      stBgCommit((next) => {
        const cfg = isGlobal ? next.global : stEnsureGroupBg(next, String(target));
        cfg.mode = "color"; cfg.color = c;
      });
    };
    const bgColor = $("st-bg-color");
    if (bgColor) bgColor.addEventListener("input", () => setBgColor(bgColor.value));
    document.querySelectorAll("#st-bg-swatches [data-st-bg-color]").forEach((b) => {
      b.addEventListener("click", () => setBgColor(b.dataset.stBgColor));
    });
    const bgChoose = $("st-bg-choose"), bgFile = $("st-bg-file");
    if (bgChoose && bgFile) bgChoose.addEventListener("click", () => bgFile.click());
    if (bgFile) bgFile.addEventListener("change", async () => {
      const file = bgFile.files && bgFile.files[0];
      bgFile.value = "";
      if (!file) return;
      if (!/^image\//i.test(file.type || "") && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name || "")) {
        toast("请选择图片文件（PNG / JPG / WebP / GIF / BMP）"); return;
      }
      if (file.size > 25 * 1024 * 1024) { toast("图片过大（超过 25MB），请换一张小一点的图片"); return; }
      let dataUrl = "";
      try { dataUrl = await compressBgImage(file); }
      catch (e) { toast("图片读取失败：" + ((e && e.message) || e || "未知错误")); return; }
      if (!dataUrl || dataUrl.length > 2200000) {
        toast("图片压缩后仍然太大，请换一张尺寸更小的图片，或改用纯色背景"); return;
      }
      const target = stBgTargetValue();
      const isGlobal = target === "__global__";
      stBgCommit((next) => {
        const cfg = isGlobal ? next.global : stEnsureGroupBg(next, String(target));
        cfg.mode = "image"; cfg.image = dataUrl;
      }, "聊天背景图片已更新");
    });
    const bgClear = $("st-bg-image-clear");
    if (bgClear) bgClear.addEventListener("click", () => {
      const target = stBgTargetValue();
      const isGlobal = target === "__global__";
      stBgCommit((next) => {
        const cfg = isGlobal ? next.global : next.groups[String(target)];
        if (!cfg) return;
        cfg.image = "";
        if (cfg.mode === "image") cfg.mode = isGlobal ? "none" : "inherit";
      }, "已清除背景图片");
    });
    const bgReset = $("st-bg-reset");
    if (bgReset) bgReset.addEventListener("click", () => {
      const target = stBgTargetValue();
      stBgCommit((next) => {
        if (target === "__global__") next.global = { mode: "none", color: CHATBG_DEFAULT_COLOR, image: "" };
        else delete next.groups[String(target)];
      }, target === "__global__" ? "已恢复全局默认背景" : "已恢复为跟随全局背景");
    });
    // 阅读位置
    const rpList = $("st-readpos-list");
    if (rpList) rpList.addEventListener("change", (e) => {
      if (e.target && e.target.name === "st-rp-mode") {
        setPosMode(e.target.value);
        stSyncReadPos();
      }
    });
    const op = $("st-open-present");
    if (op) op.addEventListener("click", () => {
      stOpenSubDialog(() => openPresentDialog(), "present-dialog");
    });
    const opn = $("st-open-present-notify");
    if (opn) opn.addEventListener("click", () => {
      stOpenSubDialog(() => openPresentDialog(), "present-dialog");
    });
    // 消息文字大小：滑杆 live 预览（rAF 合并）、change 定稿；±1% 按钮；数字输入框
    const fsRange = $("st-msgfs-range"), fsNum = $("st-msgfs-num");
    let fsPending = null, fsRaf = 0;
    const applyFsNow = (v) => {
      if (fsRaf) { cancelAnimationFrame(fsRaf); fsRaf = 0; }
      fsPending = null;
      applyMsgFontSize(v);
    };
    const queueFs = (v) => {
      fsPending = clampMsgFs(v);
      if (fsRaf) return;
      fsRaf = requestAnimationFrame(() => {
        fsRaf = 0;
        if (fsPending == null) return;
        const n = fsPending; fsPending = null;
        applyMsgFontSize(n);
      });
    };
    if (fsRange) {
      fsRange.addEventListener("input", () => queueFs(fsRange.value));
      fsRange.addEventListener("change", () => applyFsNow(fsRange.value));
    }
    if (fsNum) {
      fsNum.addEventListener("input", () => {
        const v = Number(fsNum.value);
        if (fsNum.value !== "" && Number.isFinite(v) && v >= 80 && v <= 160) queueFs(v);
      });
      fsNum.addEventListener("change", () => {
        const raw = String(fsNum.value || "").trim();
        const v = raw === "" ? 100 : Number(raw);
        applyFsNow(Number.isFinite(v) ? v : 100);
      });
      fsNum.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); fsNum.blur(); }
      });
    }
    const fsDec = $("st-msgfs-dec"), fsInc = $("st-msgfs-inc"), fsReset = $("st-msgfs-reset");
    if (fsDec) fsDec.addEventListener("click", () => applyFsNow(S.msgFs - 1));
    if (fsInc) fsInc.addEventListener("click", () => applyFsNow(S.msgFs + 1));
    if (fsReset) fsReset.addEventListener("click", () => {
      applyFsNow(100);
      toast("消息文字大小已恢复 100%");
    });
    const og = $("st-open-groups");
    if (og) og.addEventListener("click", () => {
      stOpenSubDialog(() => gsOpen(), "group-settings-dialog");
    });
    const ol = $("st-open-listfilter");
    if (ol) ol.addEventListener("click", () => {
      stOpenSubDialog(() => lgOpen(), "list-groups-dialog");
    });
    const om = $("st-open-merge");
    if (om) om.addEventListener("click", () => {
      if ((S.groups || []).length < 2) { toast("至少需要两个监控群才能配置合并时间线"); return; }
      stOpenSubDialog(() => mgsOpen(), "merge-groups-dialog");
    });
    const oa = $("st-open-about");
    if (oa) oa.addEventListener("click", () => {
      stOpenSubDialog(() => upOpen(), "about-dialog");
    });
    const osb = $("st-open-storage");
    if (osb) osb.addEventListener("click", async () => {
      const info = await storageLoad(true);
      if (!info || info.demo || !info.can_edit) {
        toast((info && info.message) || "当前不能修改归档保存位置", 5000);
        return;
      }
      stOpenSubDialog(() => storageDialogOpen(), "storage-dialog");
    });
    const sa = $("st-switch-account");
    if (sa) sa.addEventListener("click", () => { closeSettingsDialog(); const b = $("btn-switch-account"); if (b) b.click(); });
  }
  bindSettingsDialog();
  bindStorageDialog();
  bindAiSettingsUi();
  // 合并双栏每次重建列时重算每栏背景
  (function watchChatBgColumns() {
    if (!window.MutationObserver) return;
    const ml = $("msg-list");
    if (!ml) return;
    const mo = new MutationObserver((muts) => {
      for (const m of muts) {
        if (m.addedNodes && m.addedNodes.length) { scheduleApplyChatBg(); break; }
      }
    });
    mo.observe(ml, { childList: true });
  })();

  // ── 搜索入口 / 快捷键 ──────────────────────────────────
  $("btn-load-top").addEventListener("click", loadOlder);
  $("global-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      openPanel("search");
      $("s-q").value = e.target.value;
      S.searchCursor = null;
      runSearch(false);
    }
  });
  document.addEventListener("keydown", (e) => {
    const lbOpen = !$("lightbox").classList.contains("hidden");
    if (lbOpen) {
      const act = document.activeElement;
      const tag = (act && act.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || !!(act && act.isContentEditable);
      const zoomOn = lbzActive();
      const inLong = zoomOn && lbz.long;
      if (!typing && inLong && (e.key === "ArrowUp" || e.key === "ArrowDown"
          || e.key === "PageUp" || e.key === "PageDown" || e.key === "Home" || e.key === "End")) {
        // 长图：上下方向键 / 翻页键直接滚图（原生滚动容器，滚轮也是它）
        const st = $("lb-stage");
        e.preventDefault();
        if (st) {
          if (e.key === "Home") st.scrollTop = 0;
          else if (e.key === "End") st.scrollTop = st.scrollHeight;
          else {
            const page = e.key === "PageUp" || e.key === "PageDown";
            const step = page ? st.clientHeight * 0.9 : 90;
            const up = e.key === "ArrowUp" || e.key === "PageUp";
            st.scrollTop += up ? -step : step;
          }
        }
      } else if (!typing && zoomOn && lbzZoomed() && String(e.key).indexOf("Arrow") === 0) {
        // 放大状态：方向键平移图片（Shift 加速）
        const step = e.shiftKey ? 240 : 90;
        const dx = e.key === "ArrowLeft" ? step : (e.key === "ArrowRight" ? -step : 0);
        const dy = e.key === "ArrowUp" ? step : (e.key === "ArrowDown" ? -step : 0);
        e.preventDefault();
        lbz.tx += dx; lbz.ty += dy;
        lbzClamp(); lbzPaint(false);
      } else if (!typing && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        lbNav(e.key === "ArrowLeft" ? -1 : 1);
      }
      if (!typing && zoomOn && (e.key === "+" || e.key === "=" || e.key === "-" || e.key === "_" || e.key === "0")) {
        e.preventDefault();
        if (e.key === "0") lbzReset(true);
        else if (e.key === "+" || e.key === "=") lbzZoomTo(lbz.s * 1.35, window.innerWidth / 2, window.innerHeight / 2, true);
        else lbzZoomTo(lbz.s / 1.35, window.innerWidth / 2, window.innerHeight / 2, true);
      }
    }
    if (e.key === "Escape") {
      if (pdfViewOpen()) return;          // PDF 弹窗在捕获阶段自己处理 Esc
      // 大图还在预加载（灯箱没开）：Esc 直接取消，别等它加载完再弹出来
      if (lbPreCtl || lbPreOverlay) { lbPreloadCancel(); return; }
      if (lbOpen) return closeLightbox();
      pfCardHide();
      if (S.panel) closePanel();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      S.panel === "search" ? $("s-q").focus() : openPanel("search");
    }
  });

  // ── 灯箱 ───────────────────────────────────────────────
  let lbToken = 0, lbCtl = null, lbObjURL = "";
  let lbOpenFrom = null;    // 打开灯箱时点击的缩略图矩形（FLIP 起点，只用一次）
  let lbClosing = false;    // 退出动画进行中：屏蔽重复关闭
  let lbFlightId = 0;       // 当前动画代号：新的进入/退出让旧的收尾回调失效
  // 灯箱图集：消息图片 / 微博链接附图 / 撤回存档各自成圈，左右翻页互不串联
  const lbGal = { items: [], idx: -1 };
  function lbBuildGallery(el) {
    let pool;
    if (el.classList.contains("c-thumb")) {
      pool = [...listEl.querySelectorAll(".c-thumb")];          // 微博链接附图圈
    } else if (el.classList.contains("ra-img")) {
      const box = el.closest(".recall-archive");                // 撤回存档圈（限于同一存档盒内）
      pool = box ? [...box.querySelectorAll(".ra-img")] : [el];
    } else {
      // 消息图片圈：实况照片也在这里；额外带上 img[data-live]，即使某天
      // 实况缩略图的 class 改了也不会漏出灯箱序列。
      pool = [...listEl.querySelectorAll(".m-image, img[data-live]")];
    }
    pool = pool.filter((n) => n.getClientRects().length);       // 跳过被折叠/隐藏的
    // 按消息时间排序（合并双栏的 DOM 顺序是按栏分组的，需还原为时间顺序）
    const gts = (n) => {
      const m = n.closest(".msg, .msg-system");
      return m && m.dataset.ts ? Number(m.dataset.ts) : 0;
    };
    pool.sort((a, b) => gts(a) - gts(b));
    if (!pool.includes(el)) pool.push(el);
    lbGal.items = pool.map((n) => ({
      el: n,
      url: n.classList.contains("c-thumb") ? (n.dataset.large || n.src) : n.src,
      live: n.dataset.live || null,
    }));
    // 离屏媒体只保留地址和消息 ID，翻到图片时再加载，不为图集创建整页节点。
    const v=currentWindow();
    if (v && !el.classList.contains("ra-img")) {
      const thumbs=el.classList.contains("c-thumb");
      const media=presentOpt("mediaCards");
      const entries=[];
      for (let j=0; j<v.items.length; j++) {
        if (j>=v.start && j<v.end) continue;
        const m=v.items[j];
        if (!(thumbs ? m.cards?.length : m.images?.length) || !windowSelectable(m)) continue;
        const mid=String(m.mid);
        if (thumbs && presentOpt("linkCards")==="enhanced") {
          for (const card of m.cards.slice(0,8)) {
            for (let c=card; c; c=c.rt) for (const p of c.pics || []) {
              if (p?.thumb) entries.push({mid,url:proxyPic(p.large||p.thumb),live: picLiveUrl(p) || null});
            }
          }
        } else if (!thumbs && media!=="raw") {
          const live=media==="enhanced" && m.images.length===1 ? m.live?.video : null;
          for (const url of m.images) entries.push({mid,url,live});
        }
      }
      for (const it of lbGal.items) it.mid = it.el.closest(".msg,.msg-system")?.dataset.mid;
      lbGal.items=lbGal.items.concat(entries).sort((a,b)=>v.index.get(a.mid)-v.index.get(b.mid));
    }
    const i = lbGal.items.findIndex((x) => x.el === el);
    lbGal.idx = i >= 0 ? i : 0;
  }
  function lbUpdateChrome() {
    const n = lbGal.items.length, i = lbGal.idx;
    const multi = n > 1;
    $("lb-prev").classList.toggle("hidden", !multi);
    $("lb-next").classList.toggle("hidden", !multi);
    $("lb-prev").classList.toggle("disabled", i <= 0);
    $("lb-next").classList.toggle("disabled", i >= n - 1);
    const cnt = $("lb-count");
    cnt.classList.toggle("hidden", !multi);
    cnt.textContent = multi ? (i + 1) + " / " + n : "";
    const it = lbGal.items[i];
    $("lb-jump").classList.toggle("hidden", !(it && (it.mid || it.el?.closest(".msg, .msg-system"))));
  }
  function lbNav(d) {
    const i2 = lbGal.idx + d;
    if (i2 < 0 || i2 >= lbGal.items.length) return;
    lbGal.idx = i2;
    lbUpdateChrome();
    const it = lbGal.items[i2];
    if (it) lbLoad(it.url, it.live, it.el);
  }
  function lbJumpToMsg() {
    const it = lbGal.items[lbGal.idx];
    if (!it) return;
    const msg = it.mid ? pillReveal(it.mid) : it.el?.closest(".msg, .msg-system");
    if (!msg) return;
    closeLightbox({ instant: true });   // 马上跳，别让收起动画和滚动抢位置
    scrollToMsg(msg);
    msg.classList.add("flash");
    setTimeout(() => msg.classList.remove("flash"), 1900);
  }
  // ── 实况照片（live photo）：悬停预览 + 灯箱播放 ──────────────
  // 视频与徽标必须严格贴在**图片实际 border-box**上，不能按 grid 量：
  // `.m-images.has-live` 是 width:fit-content，但图片的 `max-width:min(300px,100%)`
  // 在固有尺寸计算时百分比退化成 auto，列够宽时 grid 会比图片宽出一截
  // （实测 360px 的正文容器里 grid=360、img=300），旧实现按 grid 铺视频右侧就多出 60px。
  // 是否需要给实况视频补 90°（兜底用）：
  //   ① 照片本身明显不是方形（|ln cr| ≥ 0.20，约 aspect ∉ [0.82, 1.22]）；
  //   ② 视频宽高比与照片**互逆**（|ln vr + ln cr| ≤ 0.10，即 vr ≈ 1/cr）。
  // 近方形素材两条都不满足，直接返回 false——宁可不动，也不要把正的转歪。
  function liveNeedsRotate(vw, vh, nw, nh) {
    if (!vw || !vh || !nw || !nh) return false;
    const cr = nw / nh, vr = vw / vh;
    if (!isFinite(cr) || !isFinite(vr) || cr <= 0 || vr <= 0) return false;
    const mismatch = Math.abs(Math.log(cr));
    const reciprocal = Math.abs(Math.log(vr) + Math.log(cr));
    return mismatch >= 0.20 && reciprocal <= 0.10;
  }
  function attachLive(grid, url) {
    grid.classList.add("has-live");
    const img = grid.querySelector("img.m-image") || grid.querySelector("img");
    const badge = el("span", "live-badge", "◉ 实况");
    grid.appendChild(badge);
    let vid = null, errs = 0, active = false, ro = null, gen = 0;
    let promoted = false;        // 已被"提升"进灯箱：同一个 <video> 正在灯箱里播
    let lastRot = false;         // place() 判定的旋转纠正，提升时交给灯箱样式
    if (!img) return;

    // 图片 border-box 相对 grid 内边（绝对定位的包含块原点）的偏移与尺寸
    const geom = () => {
      if (!img.isConnected) return null;
      const gr = grid.getBoundingClientRect(), ir = img.getBoundingClientRect();
      if (!ir.width || !ir.height) return null;
      return {
        x: ir.left - (gr.left + (grid.clientLeft || 0)),
        y: ir.top - (gr.top + (grid.clientTop || 0)),
        w: ir.width, h: ir.height,
        gh: grid.clientHeight,
      };
    };
    // 徽标同样贴图片左下角（测量口径一致）：没视频/没悬停时也要摆对，所以与 place 解耦
    const placeBadge = () => {
      const g = geom();
      if (!g) return;
      badge.style.left = (g.x + 8) + "px";
      badge.style.bottom = Math.max(0, g.gh - (g.y + g.h) + 8) + "px";
    };
    // 幂等、可重复调用：尺寸/旋转/偏移每次都按当前实测值整份写入（resize、图片加载、
    // 悬停中途换栏宽都会重新校准）。旋转判据用「照片自身」宽高比而不是容器比例。
    const place = () => {
      if (!vid || !active || promoted) return;
      const g = geom();
      if (!g) return;
      placeBadge();
      const vw = vid.videoWidth, vh = vid.videoHeight;
      const nw = img.naturalWidth, nh = img.naturalHeight;
      const cr = (nw && nh) ? nw / nh : g.w / g.h;   // 照片自身宽高比
      // 服务端已经把旋转烘进像素（backend/videofix.py），这里的 CSS 纠正只是
      // 「没有 ffmpeg / 旧缓存」时的兜底。判据必须严格，否则会误伤：
      // 近方形照片（如 1222×1280）的 cr≈0.955，视频若也是正的（0.955），
      // 旧判据 |vr×cr−1|=0.09 ≤ 0.12 会把**正确**的视频再转 90°。
      const rot = liveNeedsRotate(vw, vh, nw, nh);
      lastRot = rot;
      if (rot) {
        // 旋转 90°：元素自身宽高互换、绕图片中心摆放，旋转后的外接矩形正好等于图片矩形
        vid.style.width = g.h + "px";
        vid.style.height = g.w + "px";
        vid.style.left = (g.x + (g.w - g.h) / 2) + "px";
        vid.style.top = (g.y + (g.h - g.w) / 2) + "px";
        vid.style.transform = "rotate(90deg)";
      } else {
        vid.style.width = g.w + "px";
        vid.style.height = g.h + "px";
        vid.style.left = g.x + "px";
        vid.style.top = g.y + "px";
        vid.style.transform = "none";
      }
      vid.style.transformOrigin = "center center";
    };
    // 观察器只在「有效悬停」期间挂着：退出/出错立刻断开，不留监听泄漏
    const arm = () => {
      window.addEventListener("resize", sync);
      img.addEventListener("load", sync);
      if (typeof ResizeObserver === "function") {
        ro = new ResizeObserver(sync);
        ro.observe(img);
        ro.observe(grid);
      }
    };
    const disarm = () => {
      window.removeEventListener("resize", sync);
      img.removeEventListener("load", sync);
      if (ro) { ro.disconnect(); ro = null; }
    };
    // 播放失败/节点被切群移除时释放当前覆盖层（只动这一个视频，不影响下一轮）
    const release = () => {
      disarm();
      const v = vid;
      const wasPromoted = promoted;
      vid = null;
      promoted = false;
      if (!v) return;
      try { v.pause(); } catch (e) {}
      try { v.remove(); } catch (e) {}
      if (wasPromoted) lbLiveLost(url);   // 提升中出错：灯箱退回静态照片
    };
    // 切群/重渲染会把 img/grid 从 DOM 摘掉，且不会触发 mouseleave：
    // resize / RO 回调里一旦发现节点已断开，就收起并释放，避免后台继续播放。
    const sync = () => {
      if (!img.isConnected || !grid.isConnected) { hide(); return; }
      place();
    };
    if (img.complete) placeBadge();
    else img.addEventListener("load", placeBadge, { once: true });
    // 微博的实况视频是「照片 + 拍摄后的 1.5 秒」：照片本身对应第 0 帧。
    // 之前从 50% 处起播，那时镜头已经移动，画面会相对照片明显偏移。
    const show = () => {
      if (errs >= 2 || active || promoted) return; // 防重入：一次悬停只起播一次
      if (!img.isConnected || !grid.isConnected) return;
      active = true;
      const my = ++gen;                            // 本轮播放的代号
      if (!vid) {
        vid = document.createElement("video");
        const v = vid;
        v.className = "live-overlay";
        v.muted = true; v.loop = true; v.playsInline = true; v.preload = "none";
        v.src = url;
        v.addEventListener("error", () => {
          errs++;
          if (v !== vid) { try { v.remove(); } catch (e) {} return; }  // 旧视频的迟到事件
          active = false;
          gen++;
          release();
        });
        v.addEventListener("loadedmetadata", place);
        grid.appendChild(v);
      }
      vid.style.display = "";
      place();
      if (vid.paused) {   // 每次（重新）开始播放：先回到照片对应时刻，保证首帧与图片完全重合
        try { vid.currentTime = 0; } catch (e) {}
      }
      let p = null;
      try { p = vid.play(); } catch (e) { p = null; }
      // play() 被拒绝（自动播放策略/解码失败）且没有 media error 事件时，
      // 旧实现会留下静止的覆盖层。只处理「本轮仍然是 active」的拒绝：
      // 若用户已移出、或已经开始了新一轮播放，就不能误伤新视频。
      if (p && p.catch) {
        p.catch(() => {
          if (my !== gen || !active) return;
          active = false;
          release();
        });
      }
      arm();
    };
    const hide = () => {
      if (promoted) return;   // 已搬进灯箱：覆盖层盖住图片会触发 mouseleave，不能停播
      active = false;
      gen++;                                       // 使上一轮 play() 的迟到拒绝失效
      disarm();
      if (!vid) return;
      try { vid.pause(); } catch (e) {}
      vid.style.display = "none";
    };
    // ── 提升进灯箱：搬同一个 <video>，不重新加载 ──────────────────────
    // 灯箱若另建 <video> 打开同一地址，等于重新请求 + 重新解首帧，点开要先黑一段。
    // Chromium 移动 <video> 节点不重置媒体状态（缓冲、解码器、播放位置都跟着走），
    // 所以点开时把悬停里正在播的这个直接搬进灯箱：画面连续，没有空白帧。
    const promote = () => {
      if (!vid || promoted || !active || !img.isConnected) return false;
      const v = vid;
      promoted = true;
      active = false;
      gen++;
      disarm();
      v.removeAttribute("style");        // 清掉 place() 写的绝对定位/宽高/行内旋转
      v.classList.add("lb-live");
      v.classList.toggle("rot", lastRot); // 旋转纠正交给灯箱样式（宽高约束对调）
      v.controls = true;
      v.muted = false;                   // 点击是用户手势，可以直接出声
      v.volume = 1;
      v.loop = true;
      const lvid = $("lightbox-video");
      if (lvid && lvid.parentNode) lvid.parentNode.insertBefore(v, lvid);
      else $("lightbox").appendChild(v);
      if (v.paused) {
        try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      }
      return true;
    };
    const reclaim = () => {
      if (!promoted) return;
      promoted = false;
      const v = vid;
      if (!v) return;
      v.classList.remove("lb-live", "rot");
      v.controls = false;
      v.muted = true;
      try { v.pause(); } catch (e) {}
      if (!img.isConnected || !grid.isConnected) {   // 切群把消息整块摘掉：不再挂回去
        vid = null;
        try { v.remove(); } catch (e) {}
        return;
      }
      v.removeAttribute("style");
      v.style.display = "none";
      grid.appendChild(v);
    };
    img._liveCtl = { url, promote, reclaim, promoted: () => promoted };
    // 只认图片本身：grid 比图片宽时（见上）右侧空白不该触发播放
    img.addEventListener("mouseenter", show);
    img.addEventListener("mouseleave", hide);
  }
  // ── 实况视频"提升"：悬停那个 <video> 直接搬进灯箱 ─────────────
  // 见 attachLive 里的 promote/reclaim：另建 <video> 打开同一地址仍要重新请求、
  // 重新解首帧，点开就会先黑一段。这里只负责接管/归还，播放本身不中断。
  let lbLiveCtl = null;
  let lbLiveMode = "video";      // video | still：实况照片在灯箱里的当前呈现
  function lbLiveReclaim() {
    const c = lbLiveCtl;
    lbLiveCtl = null;
    if (c && c.reclaim) { try { c.reclaim(); } catch (e) {} }
  }
  function lbLivePromote(el, liveUrl) {
    if (!liveUrl || !el || !el._liveCtl) return false;
    const c = el._liveCtl;
    if (c.url !== liveUrl || (c.promoted && c.promoted())) return false;
    let ok = false;
    try { ok = c.promote() === true; } catch (e) { ok = false; }
    if (ok) lbLiveCtl = c;
    return ok;
  }
  // 提升中的视频出错/被切走：灯箱退回静态照片，别留一块黑
  function lbLiveLost(liveUrl) {
    if (lbLiveCtl && lbLiveCtl.url === liveUrl) lbLiveCtl = null;
    const box = $("lightbox"), img = $("lightbox-img");
    if (!box || box.classList.contains("hidden") || !img) return;
    const it = lbGal.items[lbGal.idx];
    if (!it || it.live !== liveUrl) return;    // 已经翻到别的图了，不要抢
    lbLiveMode = "still";
    img.classList.remove("hidden");
    if (it.url) { try { img.src = it.url; } catch (e) {} }
    $("lightbox-progress").classList.add("hidden");
    lbLiveToggleUpdate();
  }
  function lbVideoStop() {
    const v = $("lightbox-video");
    if (!v) return;
    try { v.pause(); } catch (e) {}
    try { v.onloadedmetadata = null; } catch (e) {}
    try { v.removeAttribute("src"); } catch (e) {}
    try { v.load(); } catch (e) {}
  }

  // ── 实况照片：灯箱内静图 / 视频切换 ─────────────────────────
  function lbLiveItem() {
    return lbGal.items[lbGal.idx] || null;
  }
  function lbLiveNode() {
    const box = $("lightbox");
    const promoted = box ? box.querySelector("video.lb-live") : null;
    return promoted || $("lightbox-video") || null;
  }
  function lbLiveToggleUpdate() {
    const btn = $("lb-live-toggle");
    if (!btn) return;
    const it = lbLiveItem();
    const has = !!(it && it.live);
    btn.classList.toggle("hidden", !has);
    if (!has) return;
    const video = lbLiveMode !== "still";
    btn.textContent = video ? "◉ 静图" : "▶ 播放";
    btn.title = video ? "显示静图" : "播放实况视频";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-pressed", video ? "true" : "false");
  }
  function lbLiveShowStill() {
    const it = lbLiveItem();
    if (!it || !it.live) return;
    lbLiveMode = "still";
    const img = $("lightbox-img");
    const v = lbLiveNode();
    if (v) {
      try { v.pause(); } catch (e) {}
      if (v.id === "lightbox-video") v.classList.add("hidden");
      else v.style.display = "none";
    }
    if (!img) return;
    img.classList.remove("hidden");
    img.style.opacity = "";
    const ready = () => {
      if (lbLiveMode !== "still" || lbLiveItem() !== it) return;
      lbzSetup();
      lbzShow(true);
    };
    if (it.url && img.getAttribute("src") !== it.url) {
      img.onload = ready;
      img.src = it.url;
    } else if (img.complete && img.naturalWidth) {
      ready();
    } else {
      img.onload = ready;
    }
    $("lightbox-progress").classList.add("hidden");
    const open = $("lightbox-open");
    if (open) open.href = it.url || it.live;
    lbLiveToggleUpdate();
  }
  function lbLiveShowVideo() {
    const it = lbLiveItem();
    if (!it || !it.live) return;
    lbLiveMode = "video";
    if (lbz.long) {
      lbz.long = false;
      const box = $("lightbox");
      if (box) box.classList.remove("lb-long");
      const zi = $("lightbox-img");
      if (zi) { zi.style.width = ""; zi.style.maxWidth = ""; }
    }
    const img = $("lightbox-img");
    if (img) img.classList.add("hidden");
    $("lightbox-progress").classList.add("hidden");
    lbzShow(false);
    const v = lbLiveNode();
    if (!v || (v.id === "lightbox-video" && !v.getAttribute("src"))) {
      lbLoad(it.url, it.live, it.el);
      return;
    }
    if (v.id === "lightbox-video") {
      v.classList.remove("hidden");
      if (!v.getAttribute("src")) v.src = it.live;
    } else {
      v.style.display = "";
    }
    try { const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
    const open = $("lightbox-open");
    if (open) open.href = it.live || it.url;
    lbLiveToggleUpdate();
  }
  function showLightbox(url, liveUrl, el, opts) {
    lbPreloadCancel();
    lbOpenFrom = (opts && opts.origin) || lbSnap(el);      // FLIP 起点：优先用加载完成时的新位置
    if (el) lbBuildGallery(el);
    else { lbGal.items = [{ el: null, url, live: liveUrl || null }]; lbGal.idx = 0; }
    if (!lbGal.items.length) { lbGal.items = [{ el: el || null, url, live: liveUrl || null }]; lbGal.idx = 0; }
    lbUpdateChrome();
    const it = lbGal.items[lbGal.idx];
    lbLoad(it.url, it.live, it.el, opts && opts.preloaded);
  }
  // ── 灯箱大图解码缓存 ─────────────────────────────────────
  // 旧实现关灯箱时 revoke 掉 Blob URL，再点开同一张又要 fetch → 切块 → 建 Blob → 整张重新解码，
  // 48MP / 30MB 的图能明显“卡一下”（实测点开后 120–240ms 才有画面，中间是空白 + “加载中…”）。
  // 现在按 URL 缓存 Blob URL（LRU + 总字节封顶），关灯箱时保留 src 与 blob：
  // 同一张再点开直接命中，连 <img src> 都不用重设 —— 等于零传输、零解码、无空白帧。
  const LB_BLOBS = new Map();      // url -> {objUrl, bytes}
  let lbBlobBytes = 0;
  const LB_BLOB_MAX_BYTES = 96 * 1024 * 1024;   // 约 3 张 30MB 原图 / 十几张普通照片
  const LB_BLOB_MAX_N = 12;

  function lbBlobPick(url) {
    const hit = LB_BLOBS.get(url);
    if (!hit) return "";
    LB_BLOBS.delete(url);      // 命中即刷新 LRU 顺序（Map 保持插入序）
    LB_BLOBS.set(url, hit);
    return hit.objUrl;
  }

  function lbBlobKeep(url, objUrl, bytes) {
    if (!url || !objUrl) return;
    const old = LB_BLOBS.get(url);
    if (old) {
      if (old.objUrl === objUrl) return;
      try { URL.revokeObjectURL(old.objUrl); } catch (e) {}
      lbBlobBytes -= old.bytes;
      LB_BLOBS.delete(url);
    }
    LB_BLOBS.set(url, { objUrl, bytes: bytes || 0 });
    lbBlobBytes += bytes || 0;
    const shown = lbzImg ? lbzImg.getAttribute("src") : "";
    for (const [k, v] of LB_BLOBS) {
      if ((lbBlobBytes <= LB_BLOB_MAX_BYTES && LB_BLOBS.size <= LB_BLOB_MAX_N) || LB_BLOBS.size <= 1) break;
      if (v.objUrl === shown) continue;          // 正在显示的那张不回收
      try { URL.revokeObjectURL(v.objUrl); } catch (e) {}
      lbBlobBytes -= v.bytes;
      LB_BLOBS.delete(k);
    }
  }

  // ── 点开大图前：在小图上显示进度，加载完成再从当前位置弹出 ──
  // 旧流程是先把灯箱打开、在灯箱里跑进度条，进度条结束后再 FLIP 一次；
  // 两段动画不连贯。现在把等待放在缩略图上，完成时才打开灯箱，并在完成那一刻
  // 重新量缩略图位置（消息可能已经滚动），从小图当前位置放大。
  let lbPreCtl = null, lbPreToken = 0, lbPreOverlay = null;
  function lbPreloadCancel() {
    if (lbPreCtl) { try { lbPreCtl.abort(); } catch (e) {} lbPreCtl = null; }
    if (lbPreOverlay) { try { lbPreOverlay.close(); } catch (e) {} lbPreOverlay = null; }
    lbPreToken++;
  }
  function lbPreloadBadge(el) {
    // 不再用 fixed 全图半透明遮罩 + 定时 getBoundingClientRect 跟随（滚动会明显滞后）。
    // 改成挂在缩略图同一个定位宿主里的「底部细进度线 + 右下角小胶囊」：
    // 随消息一起滚动，无 backdrop-filter、无滚动轮询，只在挂载/尺寸变化时定位。
    const host = el ? (el.closest(".m-img-item") || el.parentElement || el) : null;
    if (!el || !host) return { update() {}, close() {} };
    const box = document.createElement("span");
    box.className = "img-load-badge";
    box.innerHTML = '<span class="img-load-pill"><span class="img-load-spin" aria-hidden="true"></span>' +
      '<span class="img-load-pct">加载中</span></span><span class="img-load-line"></span>';
    const pill = box.querySelector(".img-load-pill");
    const spin = box.querySelector(".img-load-spin");
    const pct = box.querySelector(".img-load-pct");
    const line = box.querySelector(".img-load-line");
    let stopped = false;
    const place = () => {
      if (stopped || !el.isConnected) return;
      try {
        const w = el.offsetWidth || el.clientWidth || 0;
        const h = el.offsetHeight || el.clientHeight || 0;
        if (!w || !h) { box.style.display = "none"; return; }
        box.style.display = "";
        box.style.left = (el.offsetLeft || 0) + "px";
        box.style.top = (el.offsetTop || 0) + "px";
        box.style.width = w + "px";
        box.style.height = h + "px";
        let radius = "";
        try { radius = getComputedStyle(el).borderRadius || ""; } catch (e) {}
        box.style.borderRadius = radius || "8px";
      } catch (e) {}
    };
    host.classList.add("img-load-host");
    host.appendChild(box);
    place();
    let ro = null;
    if (typeof ResizeObserver !== "undefined") {
      try { ro = new ResizeObserver(place); ro.observe(el); } catch (e) { ro = null; }
    }
    let raf = 0;
    raf = requestAnimationFrame(() => { raf = 0; place(); });
    return {
      update(n) {
        if (stopped) return;
        if (!Number.isFinite(n) || n < 0) {
          box.classList.add("indet");
          spin.style.display = "";
          pill.classList.add("indet");
          pct.textContent = "加载中";
          line.style.width = "";
        } else {
          box.classList.remove("indet");
          spin.style.display = "none";
          pct.textContent = Math.round(n) + "%";
          line.style.width = Math.max(2, Math.min(100, n)) + "%";
        }
      },
      close() {
        stopped = true;
        if (raf) cancelAnimationFrame(raf);
        if (ro) { try { ro.disconnect(); } catch (e) {} }
        try { box.remove(); } catch (e) {}
        try { if (!host.querySelector(".img-load-badge")) host.classList.remove("img-load-host"); } catch (e) {}
      },
    };
  }
  async function lbFetchImage(url, onProgress, signal) {
    const resp = await fetch(url, { signal });
    if (!resp.ok) throw new Error("HTTP " + resp.status);
    const total = parseInt(resp.headers.get("Content-Length") || "0", 10) || 0;
    const ctype = resp.headers.get("Content-Type") || "image/jpeg";
    if (!resp.body || !resp.body.getReader || !total) {
      if (onProgress) onProgress(-1);
      const blob = await resp.blob();
      if (onProgress) onProgress(100);
      return blob;
    }
    const reader = resp.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (onProgress) onProgress(Math.min(99, Math.round((got / total) * 100)));
    }
    if (onProgress) onProgress(100);
    return new Blob(chunks, { type: ctype });
  }
  async function openImageWithLoader(url, liveUrl, el) {
    // 记下点击时所属的视图：加载期间切群 / 退出上下文后，迟到的成功或失败
    // 都不能再把原群的图弹到新群上（实测切到 333 后 111-5 的灯箱还是弹出来）。
    const scope0 = { gen: viewGen, gid: Number(S.current) || 0, merge: !!S.merge };
    const sameScope = () => scope0.gen === viewGen
      && scope0.gid === (Number(S.current) || 0)
      && scope0.merge === !!S.merge;
    // 实况照片是视频层，直接打开；已解码缓存的图也不显示加载遮罩。
    if (liveUrl || !url || (el && lbBlobPick(url))) {
      lbPreloadCancel();
      showLightbox(url, liveUrl, el);
      return;
    }
    lbPreloadCancel();
    const token = ++lbPreToken;
    const ctl = (lbPreCtl = new AbortController());
    const ov = (lbPreOverlay = el ? lbPreloadBadge(el) : null);
    try {
      const blob = await lbFetchImage(url, (n) => {
        if (token !== lbPreToken) return;
        if (!el || !el.isConnected) { try { ctl.abort(); } catch (e) {} return; }
        if (ov) ov.update(n);
      }, ctl.signal);
      if (token !== lbPreToken) return;
      if (!sameScope() || (el && !el.isConnected)) {
        // 视图已经变了：关掉遮罩，不打开灯箱
        if (ov) ov.close();
        if (lbPreOverlay === ov) lbPreOverlay = null;
        if (lbPreCtl === ctl) lbPreCtl = null;
        return;
      }
      const obj = URL.createObjectURL(blob);
      lbBlobKeep(url, obj, blob.size);
      if (ov) ov.close();
      if (lbPreOverlay === ov) lbPreOverlay = null;
      lbPreCtl = null;
      // 关键：完成这一刻再取缩略图矩形，滚动/重排后仍从当前位置飞出
      showLightbox(url, null, el, { preloaded: obj, origin: lbSnap(el) });
    } catch (e) {
      if (ov) ov.close();
      if (lbPreOverlay === ov) lbPreOverlay = null;
      if (lbPreCtl === ctl) lbPreCtl = null;
      if (token !== lbPreToken || (e && e.name === "AbortError")) return;
      if (!sameScope()) return;      // 切群后不再弹「加载失败」的灯箱
      // 预取失败：退回原灯箱直载（灯箱内仍有自己的进度兜底）
      showLightbox(url, null, el);
    }
  }

  async function lbLoad(url, liveUrl, el, preloaded) {
    const box = $("lightbox"), img = $("lightbox-img");
    const prog = $("lightbox-progress"), pct = $("lightbox-pct"), bar = $("lightbox-bar");
    const my = ++lbToken;
    if (lbCtl) { try { lbCtl.abort(); } catch (e) {} }
    const ctl = (lbCtl = new AbortController());
    clearTimeout(lbCloseTimer);
    lbLiveReclaim();   // 换目标：先把上一张提升进灯箱的悬停视频收回消息列表
    lbLiveMode = "video";   // 实况默认播视频；切到别张时重置
    if (lbz.long) {         // 上一张是长图：实况/普通图都不能带着长图滚动模式
      lbz.long = false;
      box.classList.remove("lb-long");
      img.style.width = ""; img.style.maxWidth = "";
    }
    // 命中解码缓存：不 fetch、不重建 Blob、不重新解码；同一张连 src 都不重设（无空白帧）
    const hitBlob = liveUrl ? "" : (preloaded || lbBlobPick(url));
    if (hitBlob) {
      lbObjURL = hitBlob;
      hideSticky();
      if (lbz.long) {
        lbz.long = false;
        box.classList.remove("lb-long");
        img.style.width = ""; img.style.maxWidth = "";
      }
      $("lightbox-open").href = url;
      lbShowBox();
      prog.classList.add("hidden");
      lbLiveToggleUpdate();
      // 上一张可能是实况照片（视频层盖在图片上）：命中缓存这条早退路径也必须收掉视频、恢复图片可见
      const lvid2 = $("lightbox-video");
      if (lvid2) lvid2.classList.add("hidden");
      lbVideoStop();
      img.classList.remove("hidden");
      if (lbzImg && lbzImg.getAttribute("src") === hitBlob && lbzImg.naturalWidth > 0) {
        lbzSetup();                       // 已经解码好，直接摆位
        lbPlayIn();
      } else {
        img.style.opacity = "0";            // 同下：加载期间先透明，避免先画一帧全尺寸
        img.onload = () => { if (my !== lbToken) return; prog.classList.add("hidden"); lbzSetup(); lbPlayIn(); };
        img.onerror = () => { img.style.opacity = ""; };
        img.src = hitBlob;
      }
      return;
    }
    if (lbObjURL) lbObjURL = "";          // 只丢指针，Blob URL 由 LB_BLOBS 统一回收
    img.removeAttribute("src");
    hideSticky();   // 灯箱打开时不显示列表的悬浮头像
    // 上一张可能是长图：先退回普通布局，否则新图会按长图样式闪一下
    if (lbz.long) {
      lbz.long = false;
      box.classList.remove("lb-long");
      img.style.width = ""; img.style.maxWidth = "";
    }
    lbzReset(false);
    lbzShow(false);
    $("lightbox-open").href = liveUrl || url;
    lbShowBox();
    const lvid = $("lightbox-video");
    if (liveUrl) {
      // 实况照片：灯箱直接播放短视频（点击图片是用户手势，允许带声自动播放）
      img.classList.add("hidden");
      prog.classList.add("hidden");
      lbVideoStop();                 // 兜底播放器先清空（提升失败时下面会重新赋值）
      if (lvid) lvid.classList.add("hidden");   // 上一次没悬停时用过它，可能还留着可见空壳
      // 悬停里已经在播的那个 <video> 直接搬进来：同一元素、同一缓冲区，
      // 不重新请求、不重新解码，点开即续播（用户报「点开要先加载一段」）
      if (lbLivePromote(el, liveUrl)) { lbLiveToggleUpdate(); lbPlayIn(); return; }
      // 没悬停过（触摸/键盘）：退回独立播放器，从头（照片对应时刻）开始
      if (lvid) {
        lvid.classList.remove("hidden");
        lvid.src = liveUrl;
        lvid.onloadedmetadata = () => {
          try { lvid.currentTime = 0; } catch (e) {}   // 照片 = 第 0 帧，从头播才与静图对齐
        };
        try { const p = lvid.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
      }
      lbLiveToggleUpdate();
      return;
    }
    if (lvid) lvid.classList.add("hidden");
    lbVideoStop();
    img.classList.remove("hidden");
    lbLiveToggleUpdate();
    // 先在加载期间透明：img 可能先于 onload 被画出来（全尺寸闪一帧），
    // 起飞前不显形；lbPlayIn 里设好 FLIP 起始 transform 后再恢复。
    img.style.opacity = "0";
    // 工具条/提示条等图load完由 lbzSetup() 再显示：长图不该先闪一下缩放条
    prog.classList.remove("hidden");
    prog.classList.add("indet");
    bar.style.width = "";
    pct.textContent = "加载中…";
    let lastPct = -1;
    const showPct = (n) => {
      if (n === lastPct) return;
      lastPct = n;
      prog.classList.remove("indet");
      bar.style.width = n + "%";
      pct.textContent = n + "%";
    };
    img.onload = () => {
      if (my !== lbToken) return;
      prog.classList.add("hidden");
      lbzSetup();          // 定模式（长图走滚动，普通图走缩放）+ 复位
      lbPlayIn();          // 从缩略图位置飞进来（长图/无起点时自动跳过）
    };
    img.onerror = () => {
      if (my !== lbToken) return;
      img.style.opacity = "";
      prog.classList.add("hidden");
    };
    try {
      const blob = await lbFetchImage(url, (n) => {
        if (my !== lbToken) return;
        if (n < 0) {
          prog.classList.add("indet");
          pct.textContent = "加载中…";
          bar.style.width = "";
        } else {
          showPct(n);
        }
      }, ctl.signal);
      if (my !== lbToken) return;
      lbObjURL = URL.createObjectURL(blob);
      lbBlobKeep(url, lbObjURL, blob.size);
      img.src = lbObjURL;
    } catch (e) {
      if (my !== lbToken || (e && e.name === "AbortError")) return;
      // 回退：交给 img 直载（可能命中缓存），保持不确定进度
      prog.classList.add("indet");
      pct.textContent = "加载中…";
      bar.style.width = "";
      img.src = url;
    }
  }
  // ── 灯箱缩放 / 平移 ─────────────────────────────────────
  // 交互按业界常规：滚轮以光标为中心缩放、放大后拖动平移、双击切换 1:1、
  // 右下角 − / % / + 按钮，键盘 +/-、0、方向键（放大时平移，未放大时翻页）。
  // 缩放口径：lbz.s = 布局放大倍率（图像像素 / CSS 像素，transform 直接用它）。
  // 「百分比」= 图像像素 / 屏幕物理像素 = s × devicePixelRatio（lbzPct）：100% 表示
  // 1 个原图像素正好对应 1 个屏幕物理像素 —— 和本地看图器的 1:1 是同一回事。
  // 系统缩放 150% 时 1 CSS px = 1.5 物理 px，所以 100% 的 s 是 1/1.5（lbz.one），
  // 不能再用 s=1 当 100%（那样在 150% 屏上实际是 1.5 倍物理像素，比本地看图器大 50%）。
  // 打开时 s = lbz.fit（"适应窗口"的比例，上限同样是 1:1 物理像素 lbz.one）——
  // 长图这里会是个位百分比，这才是实话：旧实现把"适应窗口"当 100%，一张 1179×14288
  // 的长截图显示 66px 宽也写 100%，且放大上限按 fit 算 8 倍 → 永远到不了原图像素。
  const LBZ_MAX_ABS = 4;       // 普通图最大放到原图 400%（屏幕物理像素口径）
  const LBZ_MAX_FIT = 8;       // 但要保证相对"适应窗口"至少能放 8 倍（小图放得更大）
  const LB_LONG_RATIO = 2.5;   // 高/宽 ≥ 2.5 且高过一屏 → 当长图：适应宽度 + 原生滚动
  const lbz = { s: 1, fit: 1, zoomMax: 8, one: 1, long: false, tx: 0, ty: 0,
                baseW: 0, baseH: 0, natW: 0, natH: 0, drag: null, moved: 0, movedAtEnd: 0 };
  const lbzImg = $("lightbox-img");
  let lbCloseTimer = 0;   // 单击关闭延迟（用于区分双击）
  // will-change 只在动画/手势期间短暂挂着（见 style.css 里 .lb-wc 的注释）：
  // 常驻会让放大后的画面一直是“小位图拉伸”。手势停下后摘掉，强制浏览器按当前
  // 缩放重新栅格化 —— 这是 100% 下字变清楚的关键；摘得太早动画会掉帧，所以留个尾巴。
  let lbzWcTimer = 0;
  function lbzWcHold(ms) {
    if (!lbzImg) return;
    lbzImg.classList.add("lb-wc");
    clearTimeout(lbzWcTimer);
    lbzWcTimer = setTimeout(() => {
      if (lbz.drag) return;                     // 还在拖：等松手再收
      lbzImg.classList.remove("lb-wc", "lb-anim");
    }, ms);
  }
  function lbzWcDrop() {
    clearTimeout(lbzWcTimer);
    if (lbzImg) lbzImg.classList.remove("lb-wc", "lb-anim");
  }

  // ── 灯箱进入 / 退出动画（FLIP：从消息缩略图放大，关闭再缩回原位）──
  // 只动 transform 和背景 opacity：都在合成层上跑，不触发布局/重绘循环；
  // 真正贵的原图解码本来就要做（见 lbLoad 的 Blob 缓存），与动画无关。
  // ── 动效参数 ────────────────────────────────────────────────
  // 进出是一对曲线，不是同一条：进入要"看得清"，退出要"够果断"。
  //   进入 easeOutExpo：前 1/3 时间走掉 80% 位移，后面长收尾把速度吃掉，
  //   读起来是"长出来然后停稳"。旧值 220ms + (.2,.7,.3,1) 把 90% 位移压在
  //   80ms 内，人眼只捕到一下"弹开"，看不到放大过程。
  //   退出 easeInOutQuad：两端收力。旧值 (.4,0,.8,.4) 是加速曲线、末速最快，
  //   缩到缩略图上等于硬撞一下；换成两端收力后起步不抢、落点不撞。
  const LB_IN_MS = 300;
  const LB_IN_EASE = "cubic-bezier(.16,1,.3,1)";     // easeOutExpo
  const LB_OUT_MS = 240;
  const LB_OUT_EASE = "cubic-bezier(.4,0,.2,1)";     // easeInOutQuad
  const LB_REST = "translate3d(0px,0px,0) scale(1,1)";
  function lbReduced() {
    try { return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches); }
    catch (e) { return false; }
  }
  function lbSnap(el) {
    if (!el || !el.isConnected || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1
      ? { left: r.left, top: r.top, width: r.width, height: r.height } : null;
  }
  // 元素"未变换"时的矩形：灯箱里的图片/提升视频都由 flex 居中在视口正中
  function lbBaseOf(node, rot) {
    // 长图不走 flex 居中变换：它按原生滚动布局铺在舞台里，实际中心由当前布局矩形决定。
    // 用真实矩形（含滚动偏移）算基准，起飞/降落才能和缩略图准确对齐。
    if (!rot && typeof lbzImg !== "undefined" && node === lbzImg
        && typeof lbz !== "undefined" && lbz.long) {
      let r = null;
      try { r = node.getBoundingClientRect(); } catch (e) {}
      if (r && r.width > 1 && r.height > 1) {
        return { w: r.width, h: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }
    }
    const w = rot ? node.offsetHeight : node.offsetWidth;
    const h = rot ? node.offsetWidth : node.offsetHeight;
    if (!w || !h) return null;
    return { w, h, cx: window.innerWidth / 2, cy: window.innerHeight / 2 };
  }
  function lbBackdrop(on, ms, ease, delay) {
    const b = $("lb-backdrop");
    if (!b) return;
    const d = Math.max(0, delay || 0);
    b.style.transition = ms > 0
      ? "opacity " + ms + "ms " + (ease || "ease") + (d ? " " + d + "ms" : "")
      : "none";
    b.style.opacity = on ? "1" : "0";
  }
  function lbShowBox() {
    const box = $("lightbox");
    const wasHidden = box.classList.contains("hidden");
    box.classList.remove("hidden");
    const b = $("lb-backdrop");
    if (!b) return;
    if (!wasHidden) return;          // 翻页/换图不要把背景重新淡一遍
    if (lbReduced()) { lbBackdrop(true, 0); return; }
    b.style.transition = "none";
    b.style.opacity = "0";
    void b.offsetWidth;              // 先落一帧，后面的 opacity 才有的可过渡
    // 压暗比图片先到位：160ms 就够了。拖到和图片一样长，前半程画面是"半透明黑"，
    // 图片在黑幕里飞，对比度一直变，反而看不清。
    lbBackdrop(true, 160, LB_IN_EASE);
  }
  // 从缩略图矩形飞进灯箱位置
  // 位移按"两个中心重合"算，缩放两个轴分开算：缩略图是 object-fit:cover 裁过的，
  // 宽高比常常和大图不同。只按宽度缩（旧做法）时第一帧就比缩略图高一截/矮一截，
  // 眼睛读到的是"图对不上"，而不是"图从小长到大"。分开缩之后第一帧和缩略图矩形
  // 完全重合，途中再把比例还原成大图自己的。
  // rotate 写在 scale 左边（先缩后转）：局部 X 轴转到视觉 Y 轴上，两个轴要互换。
  function lbFlight(node, from, rot) {
    const base = lbBaseOf(node, rot);
    if (!base || !from) return null;
    const cl = (k) => Math.max(0.02, Math.min(1.6, k));
    let kx = cl(from.width / base.w);
    let ky = cl(from.height / base.h);
    if (rot) { const t = kx; kx = ky; ky = t; }
    return {
      kx, ky,
      dx: (from.left + from.width / 2) - base.cx,
      dy: (from.top + from.height / 2) - base.cy,
      rz: rot ? " rotate(90deg)" : "",
    };
  }
  function lbFlightT(f) {
    return "translate3d(" + f.dx.toFixed(2) + "px," + f.dy.toFixed(2) + "px,0)" + f.rz
      + " scale(" + f.kx.toFixed(4) + "," + f.ky.toFixed(4) + ")";
  }
  // 静止态：图片的基座是原图像素，静止时不是 scale(1) 而是 scale(fit)；视频是 scale(1)。
  // 函数顺序必须和飞行态一致（translate → rotate → scale）：顺序不同浏览器会退化成
  // 矩阵分解插值，缩放过程中图会轻微变形。
  function lbRestT(node, rot) {
    const rz = rot ? " rotate(90deg)" : "";
    if (node === lbzImg) {
      // 长图布局宽度已经按适应宽度/缩放算好，静止态无 transform（scale(1)）；
      // 不能拿 lbz.s 再缩一次，否则落点会比实际窄。
      if (typeof lbz !== "undefined" && lbz.long) return "translate3d(0px,0px,0) scale(1,1)";
      const s = (lbz.s || 1).toFixed(4);
      return "translate3d(" + lbz.tx.toFixed(2) + "px," + lbz.ty.toFixed(2) + "px,0)" + rz
        + " scale(" + s + "," + s + ")";
    }
    return "translate3d(0px,0px,0)" + rz + " scale(1,1)";
  }
  function lbFlyIn(node, from, rot) {
    const f = lbFlight(node, from, rot);
    if (!f) return false;
    const rest = lbRestT(node, rot);
    const fid = ++lbFlightId;
    node.style.transformOrigin = "center center";
    // 只给视频挂 will-change：图片挂上会让 Chromium 按"起飞时的小尺寸"栅格化，
    // 一路拉伸到 fit/100% 都是那张小位图（见 style.css 里 .lb-wc 的注释）。
    if (node !== lbzImg) node.style.willChange = "transform";
    node.style.transition = "none";
    node.style.transform = lbFlightT(f);
    void node.offsetWidth;                 // 先把起始帧落下去，再起飞
    // 起飞必须"必然发生"：只靠 requestAnimationFrame 时，窗口被遮挡/最小化、后台标签页或
    // 无头虚拟时间下 rAF 可能迟迟不回调，节点会永远停在起始 transform + transition:none
    // 的卡死状态（图片缩在缩略图位置不动）。这里 rAF 与 80ms 定时器谁先到谁起飞，且只起飞一次；
    // 条件不满足时最迟 80ms 后照常播放，动画结束后交还缩放逻辑。
    let started = false;
    const start = () => {
      if (started || fid !== lbFlightId) return;
      started = true;
      node.style.transition = "transform " + LB_IN_MS + "ms " + LB_IN_EASE;
      node.style.transform = rest;
      let done = false;
      const end = () => {
        node.removeEventListener("transitionend", end);
        if (done || fid !== lbFlightId) return;
        done = true;
        node.style.transition = "";
        node.style.willChange = "";
        node.style.transformOrigin = "";
        if (node === lbzImg) lbzPaint(false);   // 交回缩放逻辑的标准 transform
        else node.style.transform = "";         // 视频：交回 CSS（.rot 的 rotate 仍在）
      };
      node.addEventListener("transitionend", end);
      setTimeout(end, LB_IN_MS + 120);        // 兜底：过渡被打断也要收尾
    };
    requestAnimationFrame(start);
    setTimeout(start, 80);
    return true;
  }
  // 没有可用的缩略图起点（滚走/节点被移除）时：从画面正中央淡入 + 轻微放大，
  // 不再突然整张出现。只有预取完成时才会走这条分支。
  function lbFadeIn(node, rot) {
    if (!node || lbReduced()) return;
    const rest = node === lbzImg ? lbRestT(node, false) : LB_REST;
    const rz = rot ? " rotate(90deg)" : "";
    try {
      node.style.opacity = "";
      const longImg = node === lbzImg && typeof lbz !== "undefined" && lbz.long;
      node.animate(longImg ? [
        { opacity: 0 },
        { opacity: 1 },
      ] : [
        { opacity: 0, transform: rest + rz + " scale(.97)" },
        { opacity: 1, transform: rest + rz },
      ], { duration: LB_IN_MS, easing: LB_IN_EASE });
      if (node === lbzImg) setTimeout(() => { if (!lbClosing) lbzPaint(false); }, LB_IN_MS + 20);
    } catch (e) {
      node.style.opacity = "";
    }
  }
  // 打开动画：用灯箱里当前的媒体节点（提升的视频 / 图片）；长图与普通图同样从缩略图飞入
  function lbPlayIn() {
    const from = lbOpenFrom;
    lbOpenFrom = null;
    if (lbzImg) lbzImg.style.opacity = "";   // 加载期间先透明，起飞这一帧才显形（防全尺寸闪一帧）
    if (!from || lbReduced()) {
      if (!from && !lbReduced()) {
        const v = $("lightbox").querySelector("video.lb-live");
        if (v) lbFadeIn(v, v.classList.contains("rot"));
        else if (!lbzImg.classList.contains("hidden") && lbzImg.naturalWidth) {
          lbFadeIn(lbzImg, false);
        }
      }
      return;
    }
    const v = $("lightbox").querySelector("video.lb-live");
    if (v) { lbFlyIn(v, from, v.classList.contains("rot")); return; }
    if (lbzImg.classList.contains("hidden") || !lbzImg.naturalWidth) return;
    lbFlyIn(lbzImg, from, false);
  }
  // 没有落点（缩略图滚走/切群了）：别让大图凭空消失，就地淡出 + 微缩
  function lbFadeOutNode(node, rot) {
    if (!node || lbReduced()) return 0;
    if (node === lbzImg && typeof lbz !== "undefined" && lbz.long) {
      // 长图的中心在滚动内容深处，不做中心缩放（会横移几百像素），只做淡出。
      node.style.transition = "opacity 200ms " + LB_OUT_EASE;
      node.style.opacity = "0";
      return 200;
    }
    const rz = rot ? " rotate(90deg)" : "";
    const rest = node.style.transform || ("translate3d(0px,0px,0)" + rz);
    node.style.transformOrigin = "center center";
    node.style.transition = "transform 200ms " + LB_OUT_EASE + ", opacity 200ms " + LB_OUT_EASE;
    node.style.transform = rest + " scale(.97)";
    node.style.opacity = "0";
    return 200;
  }
  // 关闭动画：缩回消息里的缩略图；缩略图已滚走/不存在就淡出
  function lbFlyOut(done) {
    const it = lbGal.items[lbGal.idx];
    const to = it && lbSnap(it.el);
    const v = lbLiveMode === "still" ? null : $("lightbox").querySelector("video.lb-live");
    const node = v || (!lbzImg.classList.contains("hidden") && lbzImg.naturalWidth ? lbzImg : null);
    const rot = !!v && v.classList.contains("rot");
    const f = node && to ? lbFlight(node, to, rot) : null;
    if (!f) {
      const ms = lbFadeOutNode(node, rot) || 140;
      lbBackdrop(false, 170, LB_OUT_EASE, 60);
      setTimeout(done, ms + 30);
      return;
    }
    ++lbFlightId;                  // 使进行中的进入动画收尾失效
    node.style.transformOrigin = "center center";
    if (node !== lbzImg) node.style.willChange = "transform";   // 同上：图片不挂
    node.style.transition = "transform " + LB_OUT_MS + "ms " + LB_OUT_EASE;
    node.style.transform = lbFlightT(f);
    // 背景晚 70ms 再变亮、在图片落地前收完：先看到图"动"，再看到房间"亮"。
    // 反过来的话黑幕先撤，图片还在半空，像两件事各做各的。
    lbBackdrop(false, LB_OUT_MS - 70, LB_OUT_EASE, 70);
    let fin = false;
    const end = () => {
      node.removeEventListener("transitionend", end);
      if (fin) return;
      fin = true;
      node.style.transition = "";
      node.style.willChange = "";
      node.style.transformOrigin = "";
      done();
    };
    node.addEventListener("transitionend", end);
    setTimeout(end, LB_OUT_MS + 90);
  }

  function lbzActive() {
    return !!lbzImg && !lbzImg.classList.contains("hidden")
      && !$("lightbox").classList.contains("hidden")
      && !lbClosing;   // 退出动画期间不再响应缩放/拖动，别把回缩的 transform 抢走
  }
  // 屏幕物理像素比（Windows 150% 缩放 / 浏览器缩放都体现在这里）
  function lbzDpr() { return window.devicePixelRatio || 1; }
  // 「100%」对应的 s：1 个原图像素 = 1 个屏幕物理像素（本地看图器的 1:1 口径）
  function lbzOne() { return 1 / lbzDpr(); }
  function lbzPct() { return Math.round(lbz.s / (lbz.one || 1) * 100); }
  function lbzSyncBase() {
    if (!lbzImg) return;
    lbz.natW = lbzImg.naturalWidth || 0;
    lbz.natH = lbzImg.naturalHeight || 0;
    // 布局尺寸 = 原图像素（lbzSetup 里把 width 写成 natW），缩放全靠 transform。
    // 以前基座是"适应窗口"的尺寸，s=1 时要把 300px 的布局盒放大 6～12 倍，
    // Chromium 只会把那块小位图拉伸（raster scale 还有 4 倍上限），所以 100% 也发虚。
    lbz.baseW = lbz.natW;
    lbz.baseH = lbz.natH;
    lbz.one = lbzOne();
    lbz.fit = lbzFitRatio();
    lbz.zoomMax = lbz.long ? 2 * lbz.one : Math.max(LBZ_MAX_ABS * lbz.one, LBZ_MAX_FIT * lbz.fit);
  }
  // “适应窗口”比例：92vw × 88vh 里能放下多大（小图不放大；上限是 1:1 物理像素）
  function lbzFitRatio() {
    if (!lbz.natW || !lbz.natH) return lbz.one || 1;
    return Math.min(lbz.one || 1, (window.innerWidth * 0.92) / lbz.natW,
                    (window.innerHeight * 0.88) / lbz.natH);
  }
  // 长图的 fit：舞台宽度（扣掉左右留白）能放下多宽，最多到原图像素
  function lbzLongFit() {
    const st = $("lb-stage");
    const w = Math.max(120, (st ? st.clientWidth : window.innerWidth) - 24);
    return lbz.natW ? Math.min(lbz.one || 1, w / lbz.natW) : (lbz.one || 1);
  }
  // 长图不走 transform：直接把宽度写成"原图像素 × s"，剩下的交给浏览器原生滚动
  function lbzLongApply() {
    if (!lbzImg || !lbz.long) return;
    const st = $("lb-stage");
    const keep = st && st.scrollHeight > st.clientHeight
      ? st.scrollTop / (st.scrollHeight - st.clientHeight) : 0;
    lbzImg.style.width = Math.max(1, Math.round(lbz.natW * lbz.s * 100) / 100) + "px";
    lbzImg.style.maxWidth = "none";
    if (st) {
      const max = st.scrollHeight - st.clientHeight;
      st.scrollTop = Math.max(0, Math.round(keep * max));
    }
  }
  function lbzZoomed() {
    return !lbz.long && lbz.s > (lbz.fit || 1) * 1.005;
  }
  function lbzClamp() {
    // 放大后允许拖动；图片比视口小的轴也允许在视口内挪动（否则以光标为中心缩放会被强行拉回正中）。
    // 任何轴上都不允许把图片拖出视口。
    if (lbz.long || lbz.s <= (lbz.fit || 1) * 1.005) { lbz.tx = 0; lbz.ty = 0; return; }
    const t = lbz.s;   // 基座就是原图像素：s 即 transform 倍率
    const mx = Math.abs(lbz.baseW * t - window.innerWidth) / 2;
    const my = Math.abs(lbz.baseH * t - window.innerHeight) / 2;
    lbz.tx = Math.min(mx, Math.max(-mx, lbz.tx));
    lbz.ty = Math.min(my, Math.max(-my, lbz.ty));
  }
  function lbzPaint(anim) {
    if (!lbzImg) return;
    if (lbz.long) {
      lbzImg.classList.remove("lb-anim", "zoomed", "dragging");
      lbzImg.style.transform = "";
    } else {
      const t = lbz.s.toFixed(4);   // 基座就是原图像素：s 即 transform 倍率
      lbzImg.classList.toggle("lb-anim", !!anim);
      // 两轴分开写（scale(t,t) 而不是 scale(t)）：灯箱进出动画是从非等比缩放
      // scale(kx,ky) 起飞/降落的，函数参数个数一致才会按 scale 插值（否则退化成矩阵分解）
      lbzImg.style.transform = "translate3d(" + lbz.tx.toFixed(2) + "px," + lbz.ty.toFixed(2)
        + "px,0) scale(" + t + "," + t + ")";
      lbzImg.classList.toggle("zoomed", lbzZoomed());
      lbzWcHold(anim ? 260 : 200);
    }
    const out = $("lb-zoom-out"), inn = $("lb-zoom-in"), lab = $("lb-zoom-reset");
    if (out) out.disabled = lbz.s <= (lbz.fit || 1) + 0.0001;
    if (inn) inn.disabled = lbz.s >= (lbz.zoomMax || 1) - 0.0001;
    if (lab) lab.textContent = lbzPct() + "%";
  }
  function lbzHint() {
    const h = $("lb-hint");
    if (!h) return;
    h.textContent = lbz.long
      ? "长图 " + lbz.natW + "×" + lbz.natH + " · 滚轮滚动 · Ctrl+滚轮缩放 · 双击 1:1（屏幕像素）/ 2× · 单击关闭"
      : "滚轮缩放 · 拖动平移 · 双击 1:1（1 图片像素 = 1 屏幕像素）";
  }
  function lbzReset(anim) {
    lbz.s = lbz.fit || 1; lbz.tx = 0; lbz.ty = 0;
    if (lbz.long) {
      lbzLongApply();
      const st = $("lb-stage");
      if (st) st.scrollTop = 0;
    }
    lbzPaint(anim);
  }
  function lbzZoomTo(s1, cx, cy, anim) {
    const lo = lbz.fit || 1, hi = lbz.zoomMax || 1;
    s1 = Math.min(hi, Math.max(lo, s1));
    const s0 = lbz.s;
    if (Math.abs(s1 - s0) < 0.0005) return;
    if (lbz.long) {
      // 以光标在图片上的位置为锚点缩放（和普通图片一致）；光标不在图片上时保持原滚动比例
      const st = $("lb-stage");
      let ax = null, ay = null;
      if (st && lbzImg) {
        const r0 = lbzImg.getBoundingClientRect();
        if (r0.width > 0 && r0.height > 0
            && cx >= r0.left && cx <= r0.right && cy >= r0.top && cy <= r0.bottom) {
          ax = (cx - r0.left) / r0.width;
          ay = (cy - r0.top) / r0.height;
        }
      }
      lbz.s = s1;
      lbzLongApply();
      if (st && ax != null) {
        const r1 = lbzImg.getBoundingClientRect();
        st.scrollLeft += (r1.left + ax * r1.width) - cx;
        st.scrollTop += (r1.top + ay * r1.height) - cy;
      }
      lbzPaint(anim);
      return;
    }
    // transform-origin 是图片中心（= 视口中心）：让光标下的内容点缩放后仍在光标下
    const t0 = s0, t1 = s1;
    const dx = cx - window.innerWidth / 2;
    const dy = cy - window.innerHeight / 2;
    const ix = (dx - lbz.tx) / t0;
    const iy = (dy - lbz.ty) / t0;
    lbz.s = s1;
    lbz.tx = dx - ix * t1;
    lbz.ty = dy - iy * t1;
    lbzClamp();
    lbzPaint(anim);
  }
  // 图片加载完成后定模式：长图 → 适应宽度 + 原生滚动；普通图 → transform 缩放
  function lbzSetup() {
    if (!lbzImg) return;
    const lb = $("lightbox"), st = $("lb-stage");
    lb.classList.remove("lb-long");
    lbzImg.style.width = ""; lbzImg.style.maxWidth = ""; lbzImg.style.maxHeight = "";
    lbzImg.style.transform = "";
    lbz.natW = lbzImg.naturalWidth || 0;
    lbz.natH = lbzImg.naturalHeight || 0;
    lbz.long = !!lbz.natW && (lbz.natH / lbz.natW) >= LB_LONG_RATIO
      && lbz.natH > window.innerHeight * 1.1;
    if (lbz.long) {
      lb.classList.add("lb-long");
      lbz.one = lbzOne();
      lbz.fit = lbzLongFit();
      lbz.zoomMax = 2 * lbz.one;    // 原生宽度已满时双击放大到 2 倍（与普通小图一致）
      lbz.s = lbz.fit; lbz.tx = 0; lbz.ty = 0;
      lbzLongApply();
      if (st) st.scrollTop = 0;
      lbzPaint(false);
    } else {
      // 布局盒按原图像素铺开，缩放交给 transform：s=lbz.one 时正好 1:1（物理像素），
      // Chromium 按原图重新栅格化，不会再把“适应窗口”那块小位图拉大（放大发虚的根因）。
      if (lbz.natW) {
        lbzImg.style.width = lbz.natW + "px";
        lbzImg.style.maxWidth = "none";
        lbzImg.style.maxHeight = "none";
      }
      lbzSyncBase();
      lbzReset(false);
    }
    lbzHint();
    lbzShow(true);
  }
  function lbzToggle100() {
    if (!lbzActive()) return;
    // 「1:1」= 1 图片像素对 1 屏幕物理像素（s = lbz.one），与本地看图器一致。
    const one = lbz.one || 1;
    // 长图：在「适应宽度 / 1:1 / 2 倍」之间切；fit 已经贴到 1:1 时双击给 2 倍
    if (lbz.long) {
      const target = lbz.s > lbz.fit + 0.0001 ? lbz.fit
        : (lbz.fit >= one * 0.99 ? 2 * one : one);
      lbzZoomTo(target, window.innerWidth / 2, window.innerHeight / 2, true);
      return;
    }
    if (lbz.s > lbz.fit * 1.005) { lbzReset(true); return; }
    // 已经贴在 1:1 上（小图）时给 2 倍，保持"点一下就看细节"的手感
    const target = lbz.fit >= one * 0.99 ? Math.min(lbz.zoomMax, 2 * one) : one;
    lbzZoomTo(target, window.innerWidth / 2, window.innerHeight / 2, true);
  }
  function lbzShow(on) {
    const z = $("lb-zoom"), h = $("lb-hint");
    if (z) z.classList.toggle("hidden", !on);        // 长图也显示 ＋ / － / 百分比工具条
    if (h) h.classList.toggle("hidden", !on);
    const rz = $("lb-zoom-reset");
    if (rz) rz.title = lbz.long ? "适应宽度 / 1:1 / 2 倍（双击图片切换）"
      : "适应窗口 / 原始尺寸（双击图片切换）";
    if (lbzImg && !on) {
      lbzImg.classList.remove("zoomed", "dragging");
      lbzImg.style.transform = "";
      lbzWcDrop();
    }
  }

  $("lightbox").addEventListener("wheel", (e) => {
    if (!lbzActive()) return;
    // 长图：普通滚轮上下滚动；按住 Ctrl（或 ⌘）滚轮才缩放
    if (lbz.long && !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
    lbzZoomTo(lbz.s * Math.exp(-dy * 0.0015), e.clientX, e.clientY, false);
  }, { passive: false });
  $("lb-zoom-in").addEventListener("click", (e) => {
    e.stopPropagation();
    if (lbzActive()) lbzZoomTo(lbz.s * 1.5, window.innerWidth / 2, window.innerHeight / 2, true);
  });
  $("lb-zoom-out").addEventListener("click", (e) => {
    e.stopPropagation();
    if (lbzActive()) lbzZoomTo(lbz.s / 1.5, window.innerWidth / 2, window.innerHeight / 2, true);
  });
  $("lb-zoom-reset").addEventListener("click", (e) => { e.stopPropagation(); lbzToggle100(); });
  window.addEventListener("resize", () => {
    if (!lbzActive()) return;
    if (lbz.long) {
      const wasFit = Math.abs(lbz.s - lbz.fit) < 0.0015;   // 原本就是"适应宽度"→ 跟着窗口重算
      lbz.one = lbzOne();                                  // 拖到别的缩放比例的显示器时 dpr 会变
      lbz.zoomMax = 2 * lbz.one;
      lbz.fit = lbzLongFit();
      lbz.s = wasFit ? lbz.fit : Math.min(lbz.zoomMax, Math.max(lbz.fit, lbz.s));
      lbzLongApply(); lbzPaint(false); lbzHint();
      return;
    }
    lbzSyncBase(); lbzClamp(); lbzPaint(false);
  });

  if (lbzImg) {
    lbzImg.addEventListener("pointerdown", (e) => {
      lbz.movedAtEnd = 0;
      if (e.button !== 0 || !lbzActive() || !lbzZoomed()) return;   // 长图/未放大：不接管拖动
      lbz.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, tx: lbz.tx, ty: lbz.ty };
      lbz.moved = 0;
      try { lbzImg.setPointerCapture(e.pointerId); } catch (err) {}
      lbzImg.classList.add("dragging");
      lbzImg.classList.remove("lb-anim");
      e.preventDefault();
    });
    lbzImg.addEventListener("pointermove", (e) => {
      const d = lbz.drag;
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      lbz.moved = Math.max(lbz.moved, Math.abs(dx) + Math.abs(dy));
      lbz.tx = d.tx + dx;
      lbz.ty = d.ty + dy;
      lbzClamp();
      lbzPaint(false);
    });
    const lbzEndDrag = (e) => {
      const d = lbz.drag;
      if (!d || (e && e.pointerId !== d.id)) return;
      lbz.drag = null;
      lbz.movedAtEnd = lbz.moved;
      lbzImg.classList.remove("dragging");
      lbzWcHold(120);          // 松手后收起 will-change，按当前缩放重新栅格化
    };
    lbzImg.addEventListener("pointerup", lbzEndDrag);
    lbzImg.addEventListener("pointercancel", lbzEndDrag);
    lbzImg.addEventListener("dblclick", (e) => {
      if (!lbzActive()) return;
      e.preventDefault();
      clearTimeout(lbCloseTimer);   // 双击＝缩放，取消"单击关闭"
      if (lbz.long) { lbzToggle100(); return; }
      if (lbz.s > lbz.fit * 1.005) { lbzReset(true); return; }
      const one = lbz.one || 1;
      const target = lbz.fit >= one * 0.99 ? 2 * one : one;   // 小图放大 2 倍，普通大图给 1:1
      lbzZoomTo(target, e.clientX, e.clientY, true);
    });
  }

  function closeLightbox(opts) {
    if (lbClosing) return;                 // 退出动画进行中：不重复关
    lbToken++;
    clearTimeout(lbCloseTimer);
    if (lbCtl) { try { lbCtl.abort(); } catch (e) {} lbCtl = null; }
    const finish = () => {
      $("lightbox").classList.add("hidden");
      lbz.long = false;
      $("lightbox").classList.remove("lb-long");
      lbzImg.style.width = ""; lbzImg.style.maxWidth = ""; lbzImg.style.maxHeight = ""; lbzImg.style.transform = ""; lbzImg.style.opacity = "";
      // 没有落点的淡出（lbFadeOutNode）会在视频上留 opacity/transition，下次打开前清掉
      const lvs = [$("lightbox-video"), $("lightbox").querySelector("video.lb-live")];
      lvs.forEach((n) => {
        if (!n) return;
        n.style.opacity = ""; n.style.transition = "";
        n.style.willChange = ""; n.style.transformOrigin = "";
      });
      lbzReset(false);
      lbzShow(false);
      // 不清 <img src>、不 revokeObjectURL：同一张图再点开直接命中 LB_BLOBS（回收交给 LRU）
      $("lightbox-progress").classList.add("hidden");
      lbLiveReclaim();   // 提升进灯箱的悬停视频收回消息列表（暂停、静音）
      lbVideoStop();
      lbObjURL = "";
      lbGal.items = []; lbGal.idx = -1;
      lbOpenFrom = null;
      lbLiveMode = "video";
      lbLiveToggleUpdate();
      lbClosing = false;
      lbBackdrop(false, 0);
      scheduleSticky(30);   // 关闭灯箱后恢复列表悬浮头像
    };
    if ((opts && opts.instant) || lbReduced()) { finish(); return; }
    lbClosing = true;
    // 只收缩放条/提示；不动 transform（放大状态下要从当前画面缩回去）
    const z = $("lb-zoom"), h = $("lb-hint");
    if (z) z.classList.add("hidden");
    if (h) h.classList.add("hidden");
    lbFlyOut(finish);      // 缩回缩略图（找不到缩略图就只淡背景）
  }
  $("lightbox").addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest("#lb-zoom")) return;   // 缩放工具条不触发关闭
    if (e.target.id === "lightbox" || e.target.id === "lb-stage" || e.target.id === "lb-backdrop") { closeLightbox(); return; }
    if (e.target.id === "lightbox-img") {
      if (lbz.movedAtEnd > 6) { lbz.movedAtEnd = 0; return; }       // 拖动结束的 click，不当作关闭
      // 单击图片关闭灯箱（放大状态也关闭）；延迟 230ms 以区分双击（双击＝放大/还原，不关闭）
      clearTimeout(lbCloseTimer);
      lbCloseTimer = setTimeout(closeLightbox, 230);
    }
  });
  $("lightbox-close").addEventListener("click", closeLightbox);
  $("lb-prev").addEventListener("click", () => lbNav(-1));
  $("lb-next").addEventListener("click", () => lbNav(1));
  $("lb-jump").addEventListener("click", lbJumpToMsg);
  const lbLiveToggleBtn = $("lb-live-toggle");
  if (lbLiveToggleBtn) {
    const toggle = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      if (lbLiveMode === "still") lbLiveShowVideo();
      else lbLiveShowStill();
    };
    lbLiveToggleBtn.addEventListener("click", toggle);
    lbLiveToggleBtn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") toggle(e);
    });
  }

  // ── 启动 ───────────────────────────────────────────────
  // 表情映射本地兜底：后端临时不可用/响应慢时也能立刻出图标（下一次拉取后自动更新）
  function emojiSeedFromLS() {
    try {
      const ls = JSON.parse(localStorage.getItem("wcd.emoji") || "null");
      if (!Array.isArray(ls)) return;
      const items = [];
      ls.forEach((x) => {
        if (!x || !x.p || !x.u) return;
        S.emoji[x.p] = x.u;
        items.push({ p: x.p, u: x.u, c: String(x.c || ""), hot: !!x.hot });
      });
      S.emojiItems = items;
    } catch (e) {}
  }

  // 表情映射晚于首屏渲染到达（boot 3.5s 竞速超时/后端慢）：回填已渲染 DOM
  function refreshEmojiDom() {
    if (!listEl.children.length) return;
    // ① 表态 chips：按 mid 重新取表态数据、重新套映射
    listEl.querySelectorAll(".msg[data-mid] .m-atts").forEach((d) => {
      const node = d.closest(".msg");
      const mid = String((node && node.dataset.mid) || "");
      const gid = Number((node && node.dataset.gid) || 0);
      const m = (S.items || []).find((x) => String(x.mid) === mid && Number(x.gid) === gid);
      const key = attKey(gid, mid);
      if (!m && !S.attOv.has(key)) return;
      const atts = m ? attitudeFor(m) : (S.attOv.get(key) || []);
      if (atts.length) d.innerHTML = atts.slice(0, 12).map(attChipHtml).join("");
      else d.remove();
    });
    // ② 正文里残留的 [短语] / :code 文本 → 表情图（仅处理含可映射 token 的文本节点）
    const hasTok = (v) => {
      const ms = v.match(/\[[^\[\]\n]{1,24}\]/g);
      if (ms && ms.some((x) => S.emoji[x])) return true;
      const cm = v.match(/:([a-zA-Z_][a-zA-Z0-9_]{0,24})(?![a-zA-Z0-9_])/);
      return !!(cm && S.emoji["[" + cm[1] + "]"]);
    };
    const walker = document.createTreeWalker(listEl, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (hasTok(n.nodeValue || "") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    const nodes = [];
    let nd;
    while ((nd = walker.nextNode())) nodes.push(nd);
    nodes.forEach((t) => {
      const p = t.parentElement;
      if (!p || !p.closest || !p.closest(".m-text, .ra-text, .ra-own")) return;
      if (p.closest("a, .mention")) return;
      const html = richText(t.nodeValue || "");
      if (html === esc(t.nodeValue || "")) return;
      const span = document.createElement("span");
      span.innerHTML = html;
      t.replaceWith(...span.childNodes);
    });
  }

  async function loadEmotions() {
    try {
      const d = await api("/api/emotions");
      const items = (d.items || []).filter((x) => x && x.p && x.u)
        .map((x) => ({ p: x.p, u: x.u, c: String(x.c || ""), hot: !!x.hot }));
      if (!items.length) return;
      S.emojiItems = items;
      items.forEach((x) => { S.emoji[x.p] = x.u; });
      try { localStorage.setItem("wcd.emoji", JSON.stringify(items)); } catch (e) {}
      // 面板开着时同步换成新数据（分类页签可能刚到达）
      if ($("cp-emoji-panel") && !$("cp-emoji-panel").classList.contains("hidden")) {
        cpEmojiTab(CP.emojiTab || "hot");
      }
      refreshEmojiDom();
    } catch (e) {}
  }

  // ── 工具栏自适应折叠 ────────────────────────────────────
  // 15 个按钮在窄窗口放不下：按可用宽度从末尾往前收进「更多」菜单；
  // 另有手动收起/展开按钮，收起后只留一个 » ，状态记忆在 localStorage。
  const TOOLS_LS = "wcd.toolscollapsed";
  let toolsCollapsed = false;
  try { toolsCollapsed = localStorage.getItem(TOOLS_LS) === "1"; } catch (e) {}

  function toolBtns() {
    return Array.from(document.querySelectorAll(".chat-actions .tool-btn:not(.tools-ctrl)"))
      .filter((b) => b.id !== "btn-history" || S.historyCap);
  }

  function closeToolsMenu() {
    const m = $("tools-menu");
    if (m) m.hidden = true;
    const b = $("btn-tools-more");
    if (b) { b.setAttribute("aria-expanded", "false"); b.classList.remove("active"); }
  }

  // 菜单项按当前被隐藏的按钮动态生成；点击转发到原按钮，active 状态实时读取
  function renderToolsMenu() {
    const menu = $("tools-menu");
    const more = $("btn-tools-more");
    if (!menu || !more) return;
    const hiddenBtns = toolBtns().filter((b) => b.hidden);
    menu.innerHTML = "";
    if (!hiddenBtns.length) { menu.hidden = true; return; }
    hiddenBtns.forEach((src) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tool-btn" + (src.classList.contains("active") ? " active" : "");
      btn.title = src.title || "";
      btn.innerHTML = src.innerHTML;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (src.tagName === "LABEL") {
          const inp = src.querySelector("input");
          if (inp) { try { inp.showPicker ? inp.showPicker() : inp.click(); } catch (e) { inp.click(); } }
        } else {
          src.click();
        }
        closeToolsMenu();
      });
      menu.appendChild(btn);
    });
  }

  // 面板用 fixed 定位，跟随「更多」按钮的位置（header 外，不会被工具栏裁切）
  function positionToolsMenu() {
    const m = $("tools-menu");
    const more = $("btn-tools-more");
    if (!m || !more || m.hidden) return;
    const r = more.getBoundingClientRect();
    m.style.top = Math.round(r.bottom + 10) + "px";
    m.style.right = Math.round(window.innerWidth - r.right) + "px";
  }

  function layoutTools() {
    const bar = document.querySelector(".chat-actions");
    const more = $("btn-tools-more");
    const coll = $("btn-tools-collapse");
    if (!bar || !more || !coll) return;
    const btns = toolBtns();
    const GAP = 6;

    // 先全部显示，否则 offsetWidth 为 0，测不出真实宽度
    btns.forEach((b) => { b.hidden = false; });
    coll.hidden = false;
    more.hidden = false;

    if (toolsCollapsed) {
      btns.forEach((b) => { b.hidden = true; });
      more.hidden = true;
      coll.classList.add("collapsed");
      coll.title = "展开工具栏";
      coll.setAttribute("aria-expanded", "false");
      closeToolsMenu();
      return;
    }

    coll.classList.remove("collapsed");
    coll.title = "收起工具栏";
    coll.setAttribute("aria-expanded", "true");

    // justify-content:flex-end 让溢出发生在左侧，scrollWidth 量不到——
    // 改为按元素实测宽度累加（含 gap），与容器可用宽度比较。
    const widthOf = (els) =>
      els.reduce((s, e) => s + e.offsetWidth, 0) + Math.max(0, els.length - 1) * GAP;
    const avail = bar.clientWidth + 1;   // 1px 容差吸收亚像素误差

    // 情况 A：全部按钮 + 收起按钮即可放下，不需要「更多」
    if (widthOf([...btns, coll]) <= avail) {
      more.hidden = true;
      const menu = $("tools-menu");
      if (menu) menu.innerHTML = "";
      closeToolsMenu();
      return;
    }

    // 情况 B：需要「更多」占位，从末尾往前收，直到放得下
    let vis = btns.slice();
    let guard = 0;
    while (vis.length && widthOf([...vis, more, coll]) > avail && guard++ < 80) {
      vis[vis.length - 1].hidden = true;
      vis = vis.slice(0, -1);
    }
    more.hidden = false;
    renderToolsMenu();
    positionToolsMenu();
  }

  function bindTools() {
    const more = $("btn-tools-more");
    const coll = $("btn-tools-collapse");
    if (!more || !coll) return;
    more.addEventListener("click", (e) => {
      e.stopPropagation();
      const m = $("tools-menu");
      const willOpen = m.hidden;
      if (willOpen) {
        renderToolsMenu();
        m.hidden = false;
        more.classList.add("active");
        positionToolsMenu();
      } else {
        m.hidden = true;
        more.classList.remove("active");
      }
      more.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    coll.addEventListener("click", (e) => {
      e.stopPropagation();
      toolsCollapsed = !toolsCollapsed;
      try { localStorage.setItem(TOOLS_LS, toolsCollapsed ? "1" : "0"); } catch (err) {}
      layoutTools();
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest("#tools-menu") && !e.target.closest("#btn-tools-more")) closeToolsMenu();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeToolsMenu();
    });
    if (window.ResizeObserver) {
      const ro = new ResizeObserver(() => {
        if (ro._raf) cancelAnimationFrame(ro._raf);
        ro._raf = requestAnimationFrame(layoutTools);
      });
      const bar = document.querySelector(".chat-actions");
      if (bar) ro.observe(bar);
    }
    window.addEventListener("resize", layoutTools);
    layoutTools();
  }

  // ── 发送消息（对齐网页版聊天）────────────────────────────
  // 网页版的行为照搬：Enter 发送 / Ctrl+Enter 换行；表情是 [短语] 文本；
  // 图片 25MB、文件 100MB、视频 100MB / 5 分钟；发完立刻上屏。
  // 本工具的差异只有两处：合并视图要先选发到哪个群；上下文视图里也能发。
  const CP = {
    enabled: false,
    gid: 0,                 // 合并视图下的目标群（localStorage 记忆）
    busy: false,            // 正在发送文字
    pumping: false,         // 上传队列正在跑
    queue: [],              // [{file, kind}]
    quote: null,            // 引用回复：{gid, mid, author, self, media, source, preview}
    favorite: null,         // 已选中、待确认发送的本地收藏（不会自动发送）
    favBusy: false,         // 正在读取待发送的收藏图片（防双击重复入队）
    stickerBusy: false,     // 正在发送表情（防双击重复发送）
    drafts: {},             // "凭证|gid" -> {text, quote}：按账号 + 发送目标隔离草稿
    cred: "",               // 当前输入/草稿所属的账号凭证（/api/send/info 的 cred）
    lastTarget: 0,          // 上一次的发送目标（用于判断何时切草稿）
    lastCred: "",           // 上一次的账号凭证（换号时冻结旧草稿）
    skipSaveOnce: false,    // 换号后第一次 refreshComposer 不要把空输入存回旧账号
    identityPending: false, // 正在切换账号（换实例 hello → 重拉 bootstrap）
    unconfirmed: null,      // {gid, text}：结果未确认的那条，重发要二次确认
    confirmResend: false,
    batch: [],              // 最近一批附件的逐项结果（可回看）
  };
  try { CP.gid = Number(localStorage.getItem("wcd.sendgid") || 0) || 0; } catch (e) {}

  function cpTargetGid() {
    if (S.merge) {
      const ids = S.mergeGids.map(Number);
      const saved = Number(CP.gid);
      return ids.includes(saved) ? saved : (ids[0] || 0);
    }
    return Number(S.current) || 0;
  }
  function cpSetTarget(value) {
    const gid = Number(value) || 0;
    // 合并视图里换发送目标 = 用户的新操作：此前入队的附件完成时不应再抢导航
    // （自动贴底/返回实时）。job.gid 仍在入队时固化，换目标只影响之后的批次。
    if (gid !== (Number(CP.gid) || 0)) readGen++;
    CP.gid = gid;
    try { localStorage.setItem("wcd.sendgid", String(CP.gid)); } catch (e) {}
    refreshComposer();
  }
  function cpVisible() {
    const box = $("composer");
    if (!box || box.classList.contains("hidden")) return false;
    // 分享挑选模式：发送栏是被 CSS（body.pick-mode）隐藏的，元素自身类名没变。
    // 只看类名会让拖放/粘贴/表情这些入口继续「真的发送」（实测分享时拖文件会发出去）。
    if (document.body.classList.contains("pick-mode")) return false;
    try {
      const cs = getComputedStyle(box);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    } catch (e) {}
    return true;
  }
  function cpKindOf(file) {
    const name = String((file && file.name) || "").toLowerCase();
    const type = String((file && file.type) || "");
    if (/\.(mp4|m4v|mov)$/.test(name) || type.startsWith("video/")) return "video";
    if (/\.(jpe?g|png|gif|bmp|tiff?|heic|heif|webp)$/.test(name) || type.startsWith("image/")) return "image";
    return "file";
  }
  function cpKindName(kind) {
    return { image: "图片", file: "文件", video: "视频" }[kind] || "文件";
  }
  function cpSetStatus(msg, cls) {
    const el2 = $("cp-status");
    if (!el2) return;
    el2.textContent = msg || "";
    // 浮层 toast：cp-toast 基础类不能丢（旧实现 className=cls 会把基础样式整个清掉）
    el2.className = "cp-toast" + (cls ? " " + cls : "");
  }
  function cpSyncSendBtn() {
    const btn = $("cp-send"), ta = $("cp-text");
    if (btn && ta) btn.disabled = CP.busy || !ta.value.trim();
  }
  function cpResize() {
    const ta = $("cp-text"), box = $("composer"), main = $("main");
    if (!ta || !box) return;
    const cs = getComputedStyle(ta);
    // scrollHeight 含 padding 但不含 border；box-sizing:border-box 下 height 含 border。
    // 少算这 2px 会让内容区永远矮 2px（差值吃掉底部 padding，看着放得下却出滚动条）。
    const border = (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
    const max = parseFloat(cs.maxHeight) || 168;
    ta.style.height = "auto";
    const full = (ta.scrollHeight || 38) + border;
    ta.style.height = Math.min(full, max) + "px";
    if (main && cpVisible()) {
      main.style.setProperty("--cp-h", Math.round(box.getBoundingClientRect().height) + "px");
    }
  }
  function cpFillTargets(sel) {
    const sig = S.mergeGids.join(",");
    if (sel.dataset.sig === sig && sel.options.length) {
      sel.value = String(cpTargetGid());
      return;
    }
    sel.innerHTML = S.mergeGids.map((gid) => {
      const g = groupById(gid);
      return `<option value="${esc(gid)}">${esc(g ? g.name : String(gid))}</option>`;
    }).join("");
    sel.dataset.sig = sig;
    sel.value = String(cpTargetGid());
  }

  // ── 选群菜单（发送键右侧的目标段）──────────────────────
  // 原生的 select 只作为状态容器，可见 UI 是自定义菜单：群头像 + 名称 + 选中勾。
  // 菜单只改「发送目标」，不动当前阅读视图（合并视图里的合并上下文）。
  const CP_CHK_SVG = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">' +
    '<path d="M3.4 8.5 6.4 11.5 12.6 5.2" fill="none" stroke="currentColor" stroke-width="1.8" ' +
    'stroke-linecap="round" stroke-linejoin="round"/></svg>';

  function cpTargetMenuOpen() {
    const m = $("cp-target-menu");
    return !!(m && m.classList.contains("open"));
  }
  function cpCloseTargetMenu(focusBtn) {
    const m = $("cp-target-menu"), b = $("cp-target-btn");
    if (m) m.classList.remove("open");
    if (b) {
      b.classList.remove("on");
      b.setAttribute("aria-expanded", "false");
    }
    if (focusBtn && b) b.focus();
  }
  function cpOpenTargetMenu() {
    const m = $("cp-target-menu"), b = $("cp-target-btn");
    if (!m || !b || b.hidden) return;
    cpCloseEmoji();
    const first = m.querySelector(".cpt-item.sel") || m.querySelector(".cpt-item");
    m.classList.add("open");
    b.classList.add("on");
    b.setAttribute("aria-expanded", "true");
    if (first) {
      // 同步聚焦：后台标签页里 rAF 会被节流，焦点会丢在触发按钮上
      try { first.focus({ preventScroll: true }); } catch (e) { first.focus(); }
    }
  }
  function cpRenderTargetMenu(sel) {
    const menu = $("cp-target-menu");
    if (!menu || !sel) return;
    const sig = sel.dataset.sig || "";
    if (menu.dataset.sig !== sig) {
      const rows = Array.from(sel.options).map((o) => {
        const gid = Number(o.value);
        const g = groupById(gid);
        const name = g ? g.name : String(o.textContent || "");
        const bg = colorFor(gid);
        const av = (g && g.avatar)
          ? `<img class="cpt-av" src="${esc(proxyPic(g.avatar))}" alt="" loading="lazy" data-bg="${bg}" data-ini="${esc(initials(name))}">`
          : `<span class="cpt-av cpt-av-init" style="background:${bg}">${esc(initials(name))}</span>`;
        return `<button type="button" class="cpt-item" role="option" data-gid="${esc(gid)}" aria-selected="false">` +
          av + `<span class="cpt-nm">${esc(name)}</span><span class="cpt-ck">${CP_CHK_SVG}</span></button>`;
      }).join("");
      menu.innerHTML = `<div class="cp-target-list">${rows}</div>` +
        `<div class="cp-target-foot">只切换发送目标，不改变当前视图</div>`;
      menu.dataset.sig = sig;
      menu.querySelectorAll("img.cpt-av").forEach((img) => {
        img.addEventListener("error", () => {
          const sp = document.createElement("span");
          sp.className = "cpt-av cpt-av-init";
          sp.style.background = img.dataset.bg || colorFor(0);
          sp.textContent = img.dataset.ini || "?";
          img.replaceWith(sp);
        }, { once: true });
      });
    }
    const val = String(sel.value);
    menu.querySelectorAll(".cpt-item").forEach((el) => {
      const on = el.dataset.gid === val;
      el.classList.toggle("sel", on);
      el.setAttribute("aria-selected", String(on));
    });
  }
  function cpSyncTargetBtn() {
    const btn = $("cp-target-btn"), name = $("cp-target-name"), grp = $("cp-send-group"), sel = $("cp-target");
    if (!btn || !grp) return;
    const use = !!(S.merge && sel && sel.options.length);
    btn.hidden = !use;
    grp.classList.toggle("solo", !use);
    if (!use) { cpCloseTargetMenu(); return; }
    const g = groupById(cpTargetGid());
    const text = g ? g.name : "选择群";
    if (name) { name.textContent = text; name.title = text; }
    btn.title = g ? `发送到「${text}」· 点击更换` : "选择发送到哪个群";
  }
  // ── 引用回复（发送栏里的引用条）──────────────────────────
  // 平台报文里没有独立的 reply 字段：引用关系就是纯文本
  // 「原文」+ 分隔行 + @作者 发言。后端按库内全文拼装，这里只保存 mid + 预览，
  // 并给用户一个可见、可取消的引用条（同微信 / Telegram 的回复条）。
  function cpQuoteAuthorText(q) {
    if (!q) return "";
    if (q.self) return "我";
    const who = q.author || "群友";
    return q.mention === false ? who : ("@" + who);
  }
  function refreshQuoteBar() {
    const bar = $("cp-quote");
    if (!bar) return;
    const q = CP.quote;
    bar.classList.toggle("hidden", !q);
    if (q) {
      const who = $("cpq-author");
      if (who) who.textContent = cpQuoteAuthorText(q);
      const txt = $("cpq-text");
      if (txt) {
        txt.textContent = "";
        if (q.media) {
          const ic = document.createElement("span");
          ic.className = "cpq-ico";
          ic.setAttribute("aria-hidden", "true");
          ic.textContent = q.media;
          txt.appendChild(ic);
        }
        txt.appendChild(document.createTextNode(q.preview || ""));
      }
      bar.title = `引用${q.self ? "自己" : " " + (q.author || "群友")}的消息：${(q.preview || "").slice(0, 80)}`;
      // 「发送时 @TA」开关：引自己的消息本来就不 @，直接藏起来
      const atWrap = $("cpq-at-wrap"), atBox = $("cpq-at");
      if (atWrap) atWrap.classList.toggle("hidden", !!q.self);
      if (atBox) atBox.checked = q.mention !== false;
    }
    // 快捷键提示只留在占位符里（一处），不再单独占一行；
    // 引用回复时把「只能发文字 / Esc 取消」放进 title 和占位符。
    const ta = $("cp-text");
    if (ta) {
      if (q) {
        const who = q.author || "群友";
        ta.placeholder = q.self
          ? "回复自己的消息…（Enter 发送）"
          : `回复${q.mention === false ? " " : " @"}${who}…（Enter 发送）`;
        ta.title = "引用回复：只能发送文字 · Enter 发送 · Esc 取消引用";
      } else {
        ta.placeholder = "发消息…（Enter 发送，Ctrl+Enter 换行）";
        ta.title = "Enter 发送 · Ctrl+Enter 换行 · 可粘贴或拖入图片/文件";
      }
    }
  }
  function startQuote(m) {
    if (!m || !m.gid) return;
    if (!cpVisible()) { toast("当前没有可发送的目标群，无法引用"); return; }
    if (m.recalled || m.kind === "system" || m.kind === "recall" || m.kind === "redpacket") {
      toast("这条消息不能引用");
      return;
    }
    const src = msgQuoteSource(m);
    const preview = msgQuotePreviewOf(m) || msgQuotePreview(src);
    if (!msgQuotePreview(src)) { toast("这条消息没有可引用的内容"); return; }
    const gid = Number(m.gid) || 0;
    // 合并视图里引用哪条就发到哪个群：不留「引的是 A 群、发到 B 群」的错配
    if (S.merge && gid && cpTargetGid() !== gid) {
      CP.gid = gid;
      try { localStorage.setItem("wcd.sendgid", String(gid)); } catch (e) {}
    }
    const ownId = Number((S.send || {}).own_uid || 0);
    CP.quote = {
      gid,
      mid: String(m.mid),
      author: String(m.sender_name || ""),
      self: !!ownId && Number(m.sender_id) === ownId,
      mention: true,          // 默认按平台行为 @ 原作者；引用条上可取消
      media: Q_MEDIA_ICON[String(src).trim()] || "",
      source: String(src),
      preview: preview.slice(0, 300),
    };
    refreshComposer();          // 目标群可能刚换：占位/下拉/发送按钮一起刷新
    const ta = $("cp-text");
    if (ta) {
      ta.focus();
      try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch (e) {}
    }
  }
  function closeQuote(opts) {
    if (!CP.quote) return;
    CP.quote = null;
    refreshQuoteBar();
    cpResize();
    if (!opts || opts.focus !== false) {
      const ta = $("cp-text");
      if (ta) ta.focus();
    }
  }

  // ── 草稿：按账号 + 实际发送目标群隔离 ─────────────────────
  // 发送目标可能是单群，也可能是合并视图里选的那个群；草稿按「凭证|gid」存。
  // 换号后旧账号的草稿留在它自己的键下（切回旧账号还能恢复），新账号看不到、
  // 也不会被当成新账号的内容发出去——只按 gid 存会让 A 的私人草稿被 B 发出。
  function cpDraftKey(gid, cred) {
    const c = String(cred === undefined ? CP.cred : (cred || "")).trim();
    return c + "|" + String(Number(gid) || 0);
  }
  function cpDraftSaveTo(gid, cred) {
    const ta = $("cp-text");
    if (!ta || !gid) return;
    CP.drafts[cpDraftKey(gid, cred)] = {
      text: ta.value,
      quote: (CP.quote && Number(CP.quote.gid) === Number(gid)) ? CP.quote : null,
    };
  }
  function cpDraftLoad(gid, cred) {
    const ta = $("cp-text");
    if (!ta) return;
    const d = CP.drafts[cpDraftKey(gid, cred)] || null;
    const text = d ? String(d.text || "") : "";
    if (ta.value !== text) ta.value = text;
    CP.quote = (d && d.quote) ? d.quote : null;
    // 换了草稿，「待核对重发」的确认状态作废
    CP.unconfirmed = null; CP.confirmResend = false;
    cpResize(); cpSyncSendBtn(); refreshQuoteBar();
  }
  // 发送前统一身份闸门：按钮 disabled 只是提示，真正的拦截在这里。
  // 「身份未确认」或「页面凭证与草稿所属账号不一致」时一律不发（后端还有 sess 校验兜底）。
  function cpCanSendNow() {
    const raw = (S.send || {}).cred;
    const cred = String(raw == null ? "" : raw);
    if (CP.identityPending) {
      cpSetStatus("正在切换账号，已暂停发送…", "err");
      return false;
    }
    // 旧后端/夹具可能根本没下发 cred 字段：不在这里拦，交给服务端 sess 校验兜底
    if (raw == null) return true;
    if (!cred) {
      cpSetStatus("没有读到登录凭证：请先完成 setup 或重启服务", "err");
      toast("没有读到登录凭证，暂时不能发送", 6000);
      return false;
    }
    if (cred !== String(CP.cred || "")) {
      cpSetStatus("登录账号已变更：本页已停止发送，请刷新页面确认当前身份", "err");
      toast("登录账号已变更：本页已停止发送，请刷新页面确认当前身份", 8000);
      return false;
    }
    return true;
  }
  function cpDraftSync() {
    const gid = cpTargetGid();
    if (gid) cpDraftSaveTo(gid);
  }

  function refreshComposer() {
    const box = $("composer");
    if (!box) return;
    const info = S.send || {};
    const target = cpTargetGid();
    const cred = String(info.cred || "");
    // 切群 / 切发送目标 / 换账号：先把当前输入存回「旧目标」的旧账号，再恢复新目标的草稿。
    // 旧实现只清理跨群引用，正文会原样带到下一个群（实测「仅给A」直接发到 B 群）；
    // 只按 gid 做键时，换号后 A 的草稿还会原样留给 B 发出去。
    if ((CP.lastTarget && Number(CP.lastTarget) !== Number(target))
        || String(CP.lastCred || "") !== cred) {
      if (!CP.skipSaveOnce && CP.lastTarget) cpDraftSaveTo(CP.lastTarget, CP.lastCred);
      CP.skipSaveOnce = false;
      cpDraftLoad(target, cred);
    }
    CP.lastTarget = target;
    CP.lastCred = cred;
    if (cred) CP.cred = cred;
    const on = !!(info.enabled && target && S.groups.length && !info.identity_stale);
    box.classList.toggle("hidden", !on);
    document.body.classList.toggle("can-send", on);   // 悬停「引用」按钮只在能发送时出现
    const main = $("main");
    if (main) main.classList.toggle("has-composer", on);
    if (!on) {
      CP.quote = null; refreshQuoteBar(); cpCloseEmoji(); cpCloseTargetMenu();
      if (info.identity_stale) {
        cpSetStatus("登录账号/Cookie 已变更，本页已停止发送：请刷新页面或重启服务", "err");
      }
      return;
    }
    // 切群 / 换发送目标后，旧引用不再属于当前会话：直接清掉，避免发错群
    if (CP.quote && Number(CP.quote.gid) !== Number(target)) CP.quote = null;
    const sel = $("cp-target");
    if (S.merge && sel) cpFillTargets(sel);   // 合并视图：目标群清单（菜单也从它渲染）
    cpRenderTargetMenu(sel);
    cpSyncTargetBtn();
    cpResize();
    cpSyncSendBtn();
    refreshQuoteBar();
  }

  // ── 发送的视图快照 ─────────────────────────────────────
  // 发送/上传都是异步的：发起时把「视图代次 + 布局身份」固定下来，完成后只有视图
  // 仍是发起时那一个，才允许自动贴底/从上下文返回实时。切群、搜索、跳转都会
  // viewGen++，迟到的结果就只能落数据（并进对应群缓存），不能动当前阅读视图。
  function cpViewSnap(gid) {
    return {
      gen: viewGen,
      read: readGen,          // 同一视图里的主动阅读导航（就地跳转/换目标）也要作废自动贴底
      mode: S.mode,
      merge: !!S.merge,
      current: Number(S.current) || 0,
      gids: (S.mergeGids || []).map(Number).join(","),
      gid: Number(gid) || 0,
    };
  }
  function cpViewSame(snap) {
    if (!snap) return false;
    return snap.gen === viewGen
      && snap.read === readGen
      && snap.mode === S.mode
      && snap.merge === !!S.merge
      && snap.current === (Number(S.current) || 0)
      && snap.gids === (S.mergeGids || []).map(Number).join(",");
  }
  // 发送结果不在当前视图：并入对应群缓存（与 handleEvent 的「非当前群」分支同一口径），
  // 切回去消息就在；按 mid 去重，实时通道再推同一条也不会重复上屏。
  function cpCacheAdd(items, gid) {
    const push = (cache) => {
      if (!cache || !cache.mids || !Array.isArray(cache.items)) return;
      const fresh = (items || []).filter((m) => m && m.mid != null && !cache.mids.has(String(m.mid)));
      if (!fresh.length) return;
      fresh.forEach((m) => cache.mids.add(String(m.mid)));
      cache.items.push(...fresh);
      cache.pending = (cache.pending || 0) + fresh.length;
    };
    push(S.groupCache[Number(gid)]);
    if (S.merge && (S.mergeGids || []).some((x) => Number(x) === Number(gid))) {
      push(S.groupCache.merge);
    }
  }

  // 发完的消息立刻上屏（实时通道也会推同一条，靠 S.mids 去重）。
  // snap/allowStick：只有仍是发起时的视图（且用户没在写新草稿）才自动贴底；
  // 视图变了就只并缓存，不能让迟到的发送结果把当前阅读位置拽走。
  function cpReceive(items, gid, snap, allowStick) {
    const fresh = (items || []).filter((m) => m && m.mid && !S.mids.has(String(m.mid)));
    if (!fresh.length) return;
    const g = groupById(gid);
    if (g) { g.preview = previewText(fresh[fresh.length - 1]); g.last_ts = fresh[fresh.length - 1].ts; }
    const inView = S.merge ? S.mergeGids.includes(Number(gid)) : (Number(gid) === Number(S.current));
    if (inView && S.mode === "live" && !S.loading) {
      fresh.forEach((m) => S.mids.add(String(m.mid)));
      S.items.push(...fresh);
      const stick = allowStick !== false && cpViewSame(snap);
      appendLive(fresh, stick);
      if (stick) { scrollToBottom(false); scheduleMarkRead(); }
    } else {
      cpCacheAdd(fresh, gid);
    }
    renderGroups();
  }

  // 上下文视图里发完消息：回到最新（网页版发完也是滚到底）。
  // 但只在视图没变时执行：期间切群/搜索/跳转后，旧请求完成不能把视图拉回发送群。
  function cpReturnLive(gid, snap) {
    if (S.mode !== "context") return;
    if (snap && !cpViewSame(snap)) return;
    if (S.merge) selectMerge({ reason: "send", force: true });
    else selectGroup(Number(gid) || Number(S.current), { reason: "send", force: true });
  }

  async function cpSendText() {
    const ta = $("cp-text");
    if (!ta) return;
    const raw = ta.value;                 // 发出去的那一版草稿（用于判断期间有没有写新内容）
    const text = raw.trim();
    if (!text || CP.busy) return;
    if (!cpCanSendNow()) return;
    const gid = cpTargetGid();
    if (!gid) return;
    // 上一次结果「未确认」：同一段文字再按发送，先明确提醒核对；第二次才算确认重发。
    if (CP.unconfirmed && Number(CP.unconfirmed.gid) === Number(gid)
        && CP.unconfirmed.text === text && !CP.confirmResend) {
      CP.confirmResend = true;
      cpSetStatus("上次结果未确认：再按一次发送即重发", "err");
      toast("上次发送结果未确认：请先到群里核对是否已经发出。确认没有发出后，再按一次 Enter / 发送键重发。", 9000);
      return;
    }
    CP.confirmResend = false;
    const snap = cpViewSnap(gid);         // 发起时的视图：迟到的结果只能落回这里
    // 引用关系只传 quote_mid：正文由后端按库内全文拼装（见 backend/quoting.py）
    const quote = (CP.quote && Number(CP.quote.gid) === Number(gid)) ? CP.quote : null;
    cpCloseEmoji();
    cpCloseTargetMenu();
    CP.busy = true; cpSyncSendBtn();
    cpSetStatus("发送中…", "busy");
    try {
      const payload = { gid, text };
      // 页面所属凭证：后端据此拒绝「旧页面拿新账号发」的请求（换号后 409）
      payload.sess = String((S.send || {}).cred || "");
      if (quote) {
        payload.quote_mid = quote.mid;
        payload.quote_mention = quote.mention !== false;   // 引用条上的「发送时 @TA」
      }
      const d = await api("/api/send", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (d && d.ok === false) throw new Error(d.error || "发送失败");
      // 等待期间用户可能已经在写下一句：只清「发出去的那一版」草稿。
      // 旧实现无条件 ta.value=""，会把等待期间输入的新草稿一起清掉。
      const sameDraft = ta.value === raw;
      if (sameDraft) {
        ta.value = "";
        CP.unconfirmed = null;
      }
      cpDraftSaveTo(gid);      // 草稿存档同步：发出去的那版不再恢复
      // 引用条只在「这次引用的还是它」时清掉：等待期间用户可能又点了别的消息
      if (quote && CP.quote && CP.quote.mid === quote.mid) CP.quote = null;
      cpResize(); cpSyncSendBtn(); refreshQuoteBar();
      const archivePending = !!d.archive_pending;
      const notWatched = !!d.not_watched;
      cpSetStatus(notWatched ? "已发送（该群不在监控范围，未归档）"
                  : archivePending ? "已发送（本地归档待补）" : "已发送",
                  (archivePending || notWatched) ? "busy" : "ok");
      if (notWatched) {
        toast("消息已发出，但这个群已不在监控范围（配置变更后），本地不会归档。请刷新页面确认群列表。", 8000);
        reloadBootstrap({ soft: true }).catch(() => {});
      } else if (archivePending) {
        toast("消息已发出，但本地归档暂时失败，稍后同步会自动补齐；请勿重复发送", 8000);
      }
      if (d.item) cpReceive([d.item], gid, snap, sameDraft);
      if (sameDraft) cpReturnLive(gid, snap);   // 内部再校验视图没变
      setTimeout(() => { if (!CP.busy && !CP.pumping) cpSetStatus(""); }, 2600);
    } catch (e) {
      if (e.code === "send_unconfirmed") {
        // 上游可能已经收下了：不清草稿、不自动重发，先让用户去群里核对。
        CP.unconfirmed = { gid, text };
        CP.confirmResend = false;
        cpSetStatus("发送结果待核对", "err");
        toast(e.message || "发送结果未确认，请到群里核对后再决定是否重发", 9000);
      } else if (e.code === "identity_changed" || e.code === "gid_not_watched") {
        cpSetStatus(e.message || "发送被拒绝", "err");
        toast(e.message || "发送被拒绝：页面状态已过期，请刷新", 9000);
        refreshComposer();
        if (e.code === "gid_not_watched") reloadBootstrap({ soft: true }).catch(() => {});
      } else {
        cpSetStatus(e.message || "发送失败", "err");
        toast("发送失败：" + (e.message || "未知错误"), 6000);
      }
    } finally {
      CP.busy = false; cpSyncSendBtn();
    }
  }

  function cpUploadOne(job) {
    return new Promise((resolve, reject) => {
      const f = job.file;
      const gid = Number(job.gid) || 0;      // 目标群在入队时已固化（见 cpQueueFiles）
      if (!gid) { reject(new Error("没有可发送的目标群")); return; }
      const url = `/api/send/upload?gid=${gid}&name=${encodeURIComponent(f.name || "file")}` +
                  `&kind=${encodeURIComponent(job.kind || "auto")}` +
                  `&sess=${encodeURIComponent(String(job.cred || CP.cred || ""))}`;
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url);
      xhr.upload.onprogress = (ev) => {
        if (!ev.lengthComputable) return;
        const pct = Math.round((ev.loaded / ev.total) * 100);
        cpSetStatus(`${cpKindName(job.kind)} ${f.name} · 上传 ${pct}%`, "busy");
      };
      xhr.upload.onload = () => cpSetStatus(`${cpKindName(job.kind)} ${f.name} · 发送中…`, "busy");
      xhr.onload = () => {
        let d = {};
        try { d = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300 && d.ok) {
          const pending = !!d.archive_pending;
          const notWatched = !!d.not_watched;
          cpSetStatus(`已发送${cpKindName(job.kind)}：${d.name || f.name}` +
                      (notWatched ? "（该群不在监控范围，未归档）" : pending ? "（本地归档待补）" : ""),
                      (pending || notWatched) ? "busy" : "ok");
          if (notWatched) {
            toast(`${f.name} 已发出，但这个群已不在监控范围，本地不会归档；请刷新页面确认群列表`, 8000);
          } else if (pending) {
            toast(`${f.name} 已发出，但本地归档暂时失败，稍后同步会自动补齐；请勿重复发送`, 8000);
          }
          if (d.item) cpReceive([d.item], gid, job.view);
          resolve(d);
        } else {
          const err = new Error(d.error || `上传失败（HTTP ${xhr.status}）`);
          err.code = d.code;
          reject(err);
        }
      };
      xhr.onerror = () => reject(new Error("网络错误，上传失败"));
      xhr.ontimeout = () => reject(new Error("上传超时"));
      xhr.send(f);
    });
  }

  // 一批附件的逐项结果：以前只显示最后一项，前面「待核对 / 失败」的项被覆盖。
  // CP.batch 保留到下一批开始，点状态条可以重看。
  function cpBatchReport(again) {
    const rows = CP.batch || [];
    if (!rows.length) return;
    const nOk = rows.filter((r) => r.status === "ok").length;
    const nFail = rows.filter((r) => r.status === "fail").length;
    const nPend = rows.filter((r) => r.status === "pending").length;
    const icon = { ok: "✓", fail: "✗", pending: "?" };
    const txt = rows.map((r) => `${icon[r.status] || "·"} ${r.name} ` +
      (r.status === "ok" ? "已发送" : r.status === "pending" ? "待核对" : "失败" +
        (r.error ? "：" + r.error : ""))).join("  |  ");
    cpSetStatus(`本批 ${rows.length} 个：${nOk} 成功 / ${nFail} 失败 / ${nPend} 待核对` +
                (nFail || nPend ? "（点状态条重看）" : ""), (nFail || nPend) ? "err" : "ok");
    if (nFail || nPend || again) toast(txt, again ? 9000 : 12000);
  }

  async function cpPump() {
    if (CP.pumping) return;
    CP.pumping = true;
    CP.batch = [];
    let lastJob = null, ok = 0;
    try {
      while (CP.queue.length) {
        const job = CP.queue.shift();
        // 逐项发送只用 job.gid（入队时固化）。队列是异步逐条跑的，发送过程中
        // 切群/切合并目标只影响之后的批次，不能让已在排队的附件改发到别的群。
        if (!job || !job.gid) continue;
        const fname = String((job.file && job.file.name) || "文件");
        // 换号后：旧账号排队的附件一律作废，绝不以新身份上传
        if (!cpCanSendNow() || (job.cred && job.cred !== String(CP.cred || ""))) {
          CP.batch.push({ name: fname, status: "fail", error: "登录账号已变更，未发送" });
          continue;
        }
        try {
          await cpUploadOne(job);
          ok++;
          lastJob = job;
          CP.batch.push({ name: fname, status: "ok" });
        } catch (e) {
          if (e.code === "send_unconfirmed") {
            CP.batch.push({ name: fname, status: "pending", error: e.message });
            cpSetStatus("发送结果待核对", "err");
            toast(`${fname}：${e.message}`, 9000);
            continue;
          }
          CP.batch.push({ name: fname, status: "fail", error: e.message });
          cpSetStatus(e.message || "发送失败", "err");
          toast("发送失败：" + (e.message || "未知错误"), 6000);
        }
      }
    } finally {
      CP.pumping = false;
    }
    if (CP.batch.length > 1 || CP.batch.some((r) => r.status !== "ok")) cpBatchReport();
    // 队列跑完是否「返回实时」也按该批次发起时的视图判断：用户已经切到别的群/别的
    // 上下文时，后台上传完成不能把他拉回来（原来只认当前的 S.mode 就会拽走）。
    if (ok && lastJob && cpViewSame(lastJob.view)) cpReturnLive(lastJob.gid, lastJob.view);
    setTimeout(() => { if (!CP.busy && !CP.pumping) cpSetStatus(""); }, 6000);
  }

  function cpQueueFiles(files, kindHint) {
    // 统一入口守卫：发送栏不可用（分享挑选、未配置、账号已变更）时一律不入队，
    // 拖放 / 粘贴 / 文件选择器 / 快捷键都走这里。
    if (!cpVisible()) {
      if (SHARE && SHARE.on) toast("分享挑选模式下不会发送任何文件；先退出分享选择再拖入", 5200);
      else toast("当前不能发送文件（发送栏不可用）", 4200);
      return;
    }
    // 引用回复在平台上是纯文本（正文=引用+分隔行+发言），附件走另一条接口，
    // 两者不能同一条消息发出去：先明确拦住，别让用户以为附件带上了引用。
    if (CP.quote) {
      toast("引用回复只能发送文字：先点引用条右侧的 ✕ 取消引用，再发图片/文件", 5600);
      return;
    }
    const list = Array.from(files || []);
    if (!list.length) return;
    // 入队即固化目标群：队列是后台逐条异步发送的，发送过程中切群/切合并目标
    // 只影响之后的批次；如果每次取队列项都重新 cpTargetGid()，同一批附件会漂到
    // 不同群（实测 A.txt→111、切群后 B.txt→222）。没有有效目标就不入队。
    const gid = cpTargetGid();
    if (!gid) { toast("没有可发送的目标群，附件未发送"); return; }
    const view = cpViewSnap(gid);      // 这一批的发起视图：完成时据此判断能不能返回实时
    const info = S.send || {};
    const jobs = [];
    for (const f of list) {
      const kind = kindHint || cpKindOf(f);
      const lim = kind === "image" ? (info.max_image || 25 * 1048576)
        : kind === "video" ? (info.max_video || 100 * 1048576)
        : (info.max_file || 100 * 1048576);
      if (f.size > lim) {
        toast(`${f.name} 超过 ${Math.round(lim / 1048576)}MB 限制，已跳过`, 5200);
        continue;
      }
      if (!f.size) { toast(`${f.name} 是空文件，已跳过`); continue; }
      // 凭证也入队固化：换号后这批还没开始的附件不能以新身份上传
      jobs.push({ file: f, kind, gid, view, cred: String(info.cred || "") });
    }
    if (!jobs.length) return;
    CP.queue.push(...jobs);
    cpSetStatus(`排队 ${CP.queue.length} 个…`, "busy");
    cpPump();
  }

  // 我的收藏：本机图片收藏（data/favorites）+ 本机表情包库（data/stickers）合并展示，
  // 都不与微博 APP 的官方收藏同步；每个条目按各自原类型发送（图片 / 动画表情）。
  CP.favoritesLoaded = false;
  CP.favoritesBusy = false;
  CP.emojiTab = "hot";

  function cpFavStatus(msg, cls) {
    const el2 = $("cp-fav-status");
    if (!el2) return;
    el2.textContent = msg || "";
    el2.className = "cp-fav-status" + (cls ? " " + cls : "");
  }
  function cpFavRender() {
    const grid = $("cp-fav-grid"), empty = $("cp-fav-empty");
    if (!grid || !empty) return;
    const rows = [];
    (S.favorites || []).forEach((it) => {
      const fid = String(it.id || "");
      if (!/^[0-9a-f]{64}$/.test(fid)) return;
      const name = it.name || (it.animated ? "动画表情" : "表情");
      const u = "/api/favorites/" + encodeURIComponent(fid) + "/raw";
      rows.push({ kind: "fav", ts: Number(it.created_at) || 0,
        html: `<div class="cp-fav-item" data-fid="${fid}">` +
          `<button type="button" class="cp-fav-pick" data-fid="${fid}" title="${esc(name)}（点击直接发送）">` +
          `<img src="${esc(u)}" alt="${esc(name)}" loading="lazy"></button>` +
          (it.animated ? `<span class="cp-fav-anim">动图</span>` : "") +
          `<button type="button" class="cp-fav-del" data-fid="${fid}" title="从「我的收藏」删除" aria-label="从「我的收藏」删除">✕</button>` +
          `</div>` });
    });
    (S.stickers || []).forEach((it) => {
      const sid = String(it.id || "");
      if (!/^[0-9A-Za-z]{16,80}$/.test(sid)) return;
      const name = it.name || "表情";
      const u = String(it.preview || "");
      if (!u) return;
      const anim = it.animated || String(it.format || "").toUpperCase() === "GIF";
      rows.push({ kind: "sticker", ts: Number(it.created_at) || 0,
        html: `<div class="cp-sticker-item" data-sid="${sid}">` +
          `<button type="button" class="cp-sticker-pick" data-sid="${sid}" title="${esc(name)}（点击直接发送）">` +
          `<img src="${esc(u)}" alt="${esc(name)}" loading="lazy"></button>` +
          (anim ? `<span class="cp-sticker-anim">动图</span>` : "") +
          `<button type="button" class="cp-sticker-del" data-sid="${sid}" title="从「我的收藏」删除" aria-label="从「我的收藏」删除">✕</button>` +
          `</div>` });
    });
    rows.sort((a, b) => (b.ts - a.ts) || (a.kind === "fav" ? -1 : 1));
    grid.innerHTML = rows.map((r) => r.html).join("");
    empty.classList.toggle("hidden", !!rows.length);
  }
  async function cpFavRefresh() {
    // 核心加载：不碰 favoritesBusy。上传流程自己已经占着 busy，完成后必须能
    // 直接刷新列表，不能因为 cpLoadFavorites 的并发守卫而静默跳过。
    // 合并页签同时拉取本地图片收藏和本机表情库（两边各自去重，互不影响）。
    const [df, ds] = await Promise.all([api("/api/favorites"), api("/api/stickers")]);
    S.favorites = Array.isArray(df.items) ? df.items : [];
    S.stickers = Array.isArray(ds.items) ? ds.items : [];
    CP.favoritesLoaded = true;
    CP.stickersLoaded = true;
    cpFavRender();
  }
  async function cpLoadFavorites(force) {
    if (CP.favoritesBusy) return;
    if (!force && CP.favoritesLoaded) { cpFavRender(); return; }
    CP.favoritesBusy = true;
    cpFavStatus("加载我的收藏…", "");
    try {
      await cpFavRefresh();
      cpFavStatus("");
    } catch (e) {
      cpFavStatus("读取我的收藏失败：" + (e.message || "未知错误"), "err");
    } finally {
      CP.favoritesBusy = false;
    }
  }
  // 本地收藏 = 点一下直接发（不再有「待发送」预览条 / 二次确认）。
  // 需要二次确认的只有「从剪贴板 Ctrl+V 粘贴」的附件，见 cpConfirmPaste。
  function cpFavPick(fid) {
    const f = (S.favorites || []).find((x) => String(x.id) === String(fid));
    if (!f) { toast("这个收藏已经不存在，请刷新收藏列表"); return; }
    if (CP.quote) {
      toast("引用回复只能发送文字：先发送或取消引用，再选择收藏图片", 5600);
      return;
    }
    return cpFavSend(f);
  }
  async function cpFavSend(f) {
    if (!f || CP.busy || CP.favBusy) return;
    if (CP.quote) { toast("引用回复只能发送文字：先取消引用再发送图片"); return; }
    // 读图是异步的：发起时固化目标群、视图，期间切群/换目标都不能让这张图落进别的群。
    const gid = cpTargetGid();
    if (!gid) { toast("没有可发送的目标群，收藏图片未发送"); return; }
    const snap = cpViewSnap(gid);
    CP.favBusy = true;
    cpCloseEmoji();
    try {
      const u = "/api/favorites/" + encodeURIComponent(f.id) + "/raw";
      const r = await fetch(u, { credentials: "same-origin" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const blob = await r.blob();
      if (CP.quote) {
        toast("期间开始了引用回复，收藏图片没有发送；请先取消引用再重试", 6000);
        return;
      }
      if (cpTargetGid() !== gid || !cpViewSame(snap)) {
        toast("目标群或当前视图已变化，收藏图片没有发送（请重新选择后再发送）", 6000);
        return;
      }
      // 保留原始字节；现有图片发送流程会原样上传 GIF，WebP 可能转换为 JPEG。
      const file = new File([blob], f.name || "favorite.gif",
                            { type: f.mime || blob.type || "application/octet-stream" });
      cpQueueFiles([file], "image");
    } catch (e) {
      toast("读取本地收藏图片失败：" + (e.message || "未知错误") + "（没有发送）", 6000);
    } finally {
      CP.favBusy = false;
    }
  }
  async function cpFavDelete(fid) {
    const f = (S.favorites || []).find((x) => String(x.id) === String(fid));
    const name = (f && f.name) || "这个收藏";
    if (!window.confirm(`从「我的收藏」删除「${name}」？删除后不能恢复。`)) return;
    try {
      await api("/api/favorites/" + encodeURIComponent(fid), { method: "DELETE" });
      S.favorites = (S.favorites || []).filter((x) => String(x.id) !== String(fid));
      cpFavRender();
      cpFavStatus("已从「我的收藏」删除", "ok");
    } catch (e) {
      cpFavStatus("删除失败：" + (e.message || "未知错误"), "err");
    }
  }
  async function cpFavAddFiles(files) {
    const list = Array.from(files || []);
    if (!list.length || CP.favoritesBusy) return;
    CP.favoritesBusy = true;
    const limit = Number((S.send || {}).max_image) || 25 * 1048576;
    let added = 0, dup = 0, failed = 0, refreshErr = "";
    try {
      for (const f of list) {
        if (!f.size) { failed++; cpFavStatus(`${f.name} 是空文件，已跳过`, "err"); continue; }
        if (f.size > limit) {
          failed++;
          cpFavStatus(`${f.name} 超过 ${Math.round(limit / 1048576)}MB，已跳过`, "err");
          continue;
        }
        cpFavStatus(`正在添加 ${f.name}…`, "");
        try {
          const d = await api("/api/favorites/upload?name=" + encodeURIComponent(f.name || "表情"), {
            method: "POST", body: f,
          });
          if (d && d.duplicate) dup++; else added++;
        } catch (e) {
          failed++;
          cpFavStatus(`添加 ${f.name} 失败：${e.message || "未知错误"}`, "err");
        }
      }
      CP.favoritesLoaded = false;
      try {
        await cpFavRefresh();         // 上传期间一直占着 busy，直接走核心刷新
      } catch (e) {
        refreshErr = e.message || "未知错误";
      }
      const bits = [];
      if (added) bits.push(`已添加 ${added} 个`);
      if (dup) bits.push(`${dup} 个已在收藏中（按内容去重）`);
      if (failed) bits.push(`${failed} 个失败`);
      if (refreshErr) bits.push("列表刷新失败：" + refreshErr);
      if (bits.length) {
        cpFavStatus(bits.join(" · "), (failed || refreshErr) ? "err" : "ok");
      }
    } finally {
      CP.favoritesBusy = false;
    }
  }
  // 合并后的「我的收藏」统一入口：图片 → 本机图片收藏（按图片发送）；
  // GIF / WebP → 本机表情库（保留动画，按动画表情发送）。
  async function cpLocalAddFiles(files) {
    const list = Array.from(files || []);
    if (!list.length || CP.favoritesBusy || CP.stickersBusy) return;
    CP.favoritesBusy = true;
    CP.stickersBusy = true;
    const imgLimit = Number((S.send || {}).max_image) || 25 * 1048576;
    const stkLimit = Number((S.send || {}).max_sticker) || 10 * 1048576;
    let added = 0, dup = 0, failed = 0, refreshErr = "";
    try {
      for (const f of list) {
        const isStk = /\.(gif|webp)$/i.test(f.name || "")
          || /^image\/(gif|webp)$/i.test(f.type || "");
        const limit = isStk ? stkLimit : imgLimit;
        if (!f.size) { failed++; cpFavStatus(`${f.name} 是空文件，已跳过`, "err"); continue; }
        if (f.size > limit) {
          failed++;
          cpFavStatus(`${f.name} 超过 ${Math.round(limit / 1048576)}MB，已跳过`, "err");
          continue;
        }
        cpFavStatus(`正在添加 ${f.name}…`, "");
        try {
          const base = isStk ? "/api/stickers/upload?name=" : "/api/favorites/upload?name=";
          const d = await api(base + encodeURIComponent(f.name || "表情"), {
            method: "POST", body: f,
          });
          if (d && d.duplicate) dup++; else added++;
        } catch (e) {
          failed++;
          cpFavStatus(`添加 ${f.name} 失败：${e.message || "未知错误"}`, "err");
        }
      }
      CP.favoritesLoaded = false;
      CP.stickersLoaded = false;
      try {
        await cpFavRefresh();
      } catch (e) {
        refreshErr = e.message || "未知错误";
      }
      const bits = [];
      if (added) bits.push(`已添加 ${added} 个`);
      if (dup) bits.push(`${dup} 个已在「我的收藏」中（按内容去重）`);
      if (failed) bits.push(`${failed} 个失败`);
      if (refreshErr) bits.push("列表刷新失败：" + refreshErr);
      if (bits.length) {
        cpFavStatus(bits.join(" · "), (failed || refreshErr) ? "err" : "ok");
      }
    } finally {
      CP.favoritesBusy = false;
      CP.stickersBusy = false;
    }
  }
  async function cpFavFromMessage(m, index, btn) {
    if (!m || m.mid == null || btn.classList.contains("busy")) return;
    btn.classList.add("busy");
    btn.textContent = "…";
    try {
      const d = await api("/api/favorites/from-message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mid: String(m.mid), gid: Number(m.gid) || 0, index }),
      });
      CP.favoritesLoaded = false;       // 下次打开收藏分页时刷新
      toast(d && d.duplicate ? "这张图片已经在「我的收藏」里了" : "已收藏到「我的收藏」（仅本机）", 3600);
      btn.textContent = "★";
      if (CP.emojiTab === "fav") cpFavRefresh().catch(() => {});
    } catch (e) {
      toast("收藏失败：" + (e.message || "未知错误"), 6000);
      btn.textContent = "☆";
    } finally {
      btn.classList.remove("busy");
    }
  }

  // ── 本机表情库（合并进「我的收藏」展示）：远端 pid 表情 + 本机自定义 ──
  // 远端条目只存 pid + 预览 URL；本机条目首次发送时自动上传换 pid，
  // 之后同一张图就只复用它，不会重复上传。
  CP.stickersLoaded = false;
  CP.stickersBusy = false;

  function cpStickerStatus(msg, cls) {
    cpFavStatus(msg, cls);
  }
  function cpStickerRender() {
    cpFavRender();
  }
  async function cpStickerRefresh() {
    const d = await api("/api/stickers");
    S.stickers = Array.isArray(d.items) ? d.items : [];
    CP.stickersLoaded = true;
    cpFavRender();
  }
  async function cpLoadStickers(force) {
    return cpLoadFavorites(force);
  }
  function cpStickerPick(sid) {
    const s = (S.stickers || []).find((x) => String(x.id) === String(sid));
    if (!s) { toast("这个表情已经不存在，请刷新「我的收藏」"); return; }
    if (CP.quote) {
      toast("引用回复只能发送文字：先发送或取消引用，再选择表情", 5600);
      return;
    }
    return cpStickerSend(s);
  }
  async function cpStickerSend(s) {
    if (!s || CP.busy || CP.stickerBusy) return;
    if (CP.quote) { toast("引用回复只能发送文字：先取消引用再发送表情"); return; }
    const gid = cpTargetGid();
    if (!gid) { toast("没有可发送的目标群，表情未发送"); return; }
    if (!cpCanSendNow()) return;
    CP.stickerBusy = true;
    cpCloseEmoji();
    try {
      const d = await api("/api/send/sticker", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gid, sid: String(s.id), sess: String((S.send || {}).cred || "") }),
      });
      if (d && d.item) cpReceive([d.item], gid, cpViewSnap(gid), true);   // 不依赖推送也立刻上屏
      if (d && d.not_watched) toast("表情已发出，但这个群不在监控范围，本地不会归档", 7000);
      else if (d && d.archive_pending) toast("表情已发送；本地归档待补", 4200);
      else toast("表情已发送", 2600);
      // 本机表情首次发送后服务端会写回 pid / 预览地址：刷新一次列表。
      if (!s.pid && d && d.sticker && d.sticker.pid) cpFavRefresh().catch(() => {});
    } catch (e) {
      if (e.code === "send_unconfirmed") toast(e.message, 9000);
      else toast("表情发送失败：" + (e.message || "未知错误"), 6000);
    } finally {
      CP.stickerBusy = false;
    }
  }
  // 悬停消息上的「同款」：直接把这条消息里的 pid 原样再发一次，不收藏、不上传。
  async function cpStickerSendFromMessage(m) {
    if (!m || m.mid == null || CP.busy || CP.stickerBusy) return;
    if (CP.quote) { toast("引用回复只能发送文字：先发送或取消引用，再发同款表情", 5600); return; }
    const gid = cpTargetGid();
    if (!gid) { toast("没有可发送的目标群，表情未发送"); return; }
    if (!cpCanSendNow()) return;
    CP.stickerBusy = true;
    try {
      const d = await api("/api/send/sticker", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gid, mid: String(m.mid), source_gid: Number(m.gid) || 0,
                               sess: String((S.send || {}).cred || "") }),
      });
      if (d && d.item) cpReceive([d.item], gid, cpViewSnap(gid), true);
      if (d && d.archive_pending) toast("表情已发送；本地归档待补", 4200);
      else toast("同款表情已发送", 2600);
    } catch (e) {
      if (e.code === "send_unconfirmed") toast(e.message, 9000);
      else toast("发送同款表情失败：" + (e.message || "未知错误"), 6000);
    } finally {
      CP.stickerBusy = false;
    }
  }
  async function cpStickerDelete(sid) {
    const s = (S.stickers || []).find((x) => String(x.id) === String(sid));
    const name = (s && s.name) || "这个表情";
    if (!window.confirm(`从「我的收藏」删除「${name}」？删除后不能恢复。`)) return;
    try {
      await api("/api/stickers/" + encodeURIComponent(sid), { method: "DELETE" });
      S.stickers = (S.stickers || []).filter((x) => String(x.id) !== String(sid));
      cpFavRender();
      cpFavStatus("已从「我的收藏」删除", "ok");
    } catch (e) {
      cpFavStatus("删除失败：" + (e.message || "未知错误"), "err");
    }
  }
  async function cpStickerAddFiles(files) {
    return cpLocalAddFiles(files);
  }
  async function cpStickerFromMessage(m, index, btn) {
    if (!m || m.mid == null || btn.classList.contains("busy")) return;
    btn.classList.add("busy");
    btn.textContent = "…";
    try {
      const d = await api("/api/stickers/from-message", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mid: String(m.mid), gid: Number(m.gid) || 0, index }),
      });
      CP.stickersLoaded = false;
      toast(d && d.duplicate ? "这个表情已经在「我的收藏」里了" : "已收藏到「我的收藏」（仅本机）", 3600);
      btn.textContent = "★";
      if (CP.emojiTab === "fav") cpFavRefresh().catch(() => {});
    } catch (e) {
      toast("收藏表情失败：" + (e.message || "未知错误"), 6000);
      btn.textContent = "☆";
    } finally {
      btn.classList.remove("busy");
    }
  }

  // ── 官方自定义表情收藏：与手机 App 账号级同步 ─────────────
  // 接口没有独立的只读列表：刷新时用「加入当前第一条」换回完整列表；
  // 删除必须把删除后的完整列表发回去覆盖（act=0）。
  CP.officialLoaded = false;
  CP.officialBusy = false;
  CP.officialHidden = 0;
  CP.officialConfigured = null;   // null=未知（还没读），false=没有会话
  CP.officialUid = "";            // 列表所属账号：写操作要带着它，换号后拒绝过期页面

  function cpOfficialStatus(msg, cls) {
    const el2 = $("cp-official-status");
    if (!el2) return;
    el2.textContent = msg || "";
    el2.className = "cp-official-status" + (cls ? " " + cls : "");
  }
  // 写操作带上「加载列表时的账号」：服务端换号后会返回 409，页面重新加载。
  // 没有 uid（未配置会话）时不加参数，交给后端返回 session_missing。
  function cpOfficialUidQS(url) {
    const uid = String(CP.officialUid || "");
    if (!uid) return url;
    return url + (url.indexOf("?") >= 0 ? "&" : "?")
      + "expect_uid=" + encodeURIComponent(uid);
  }
  async function cpOfficialStale() {
    cpOfficialStatus("官方收藏账号已切换，正在重新加载列表…", "err");
    try { await cpOfficialRefresh(); } catch (e) { /* 下次打开面板会再试 */ }
  }
  // 没有会话时禁用「上传」：图片会先传到微博图床，再因为缺会话失败，
  // 用户看到的是「失败」但文件其实已经上传了。宁可先不让点。
  function cpOfficialButtons() {
    const add = $("cp-official-add");
    if (!add) return;
    const ok = CP.officialConfigured !== false;
    add.disabled = !ok;
    add.title = ok ? "上传本机图片/GIF 到官方收藏"
                   : "先配置官方收藏会话（data/official_session.json）才能上传";
  }
  function cpOfficialRender() {
    const grid = $("cp-official-grid"), empty = $("cp-official-empty");
    if (!grid || !empty) return;
    const items = S.officialStickers || [];
    grid.innerHTML = items.map((it) => {
      const pid = String(it.pid || it.id || "");
      if (!/^[0-9A-Za-z]{16,80}$/.test(pid)) return "";
      const u = String(it.preview || "");
      if (!u) return "";
      const anim = it.animated || String(it.format || "").toUpperCase() === "GIF";
      return `<div class="cp-official-item" data-pid="${pid}">` +
        `<button type="button" class="cp-official-pick" data-pid="${pid}" title="官方表情（点击直接发送）">` +
        `<img src="${esc(u)}" alt="官方表情" loading="lazy"></button>` +
        (anim ? `<span class="cp-official-anim">动图</span>` : "") +
        `<button type="button" class="cp-official-del" data-pid="${pid}" title="从官方收藏删除" aria-label="从官方收藏删除">✕</button>` +
        `</div>`;
    }).join("");
    // 空态提示必须和「当前能不能操作」一致：未配置时上传是禁用的，
    // 已配置但没有本地图片时「同步」也拿不到列表（接口必须用一个已有表情换）。
    if (CP.officialConfigured === false) {
      empty.textContent = "未配置官方收藏会话：把手机 App 的 gsid / s / uid 写入 data/official_session.json 后重启服务，再回到这里。";
    } else if (!items.length) {
      empty.textContent = "还没有官方收藏：先点「＋ 上传到官方收藏」发一个表情作为同步探针，之后才能从手机 App 拉取列表。";
    } else {
      empty.textContent = "还没有官方收藏。上传图片/GIF，或在手机 App 里添加后点「同步」。";
    }
    empty.classList.toggle("hidden", !!items.length);
  }
  async function cpOfficialRefresh() {
    const d = await api("/api/official-stickers");
    S.officialStickers = Array.isArray(d.items) ? d.items : [];
    CP.officialHidden = Number(d.hidden) || 0;
    CP.officialConfigured = d.configured !== false;
    CP.officialUid = d.configured === false ? "" : String(d.uid || "");
    CP.officialLoaded = true;
    cpOfficialRender();
    cpOfficialButtons();
    if (d && d.configured === false) {
      cpOfficialStatus("未配置官方收藏会话：把 App 的 gsid/s/uid 写入 data/official_session.json 后重启", "err");
    } else if (CP.officialHidden > 0) {
      cpOfficialStatus(`另有 ${CP.officialHidden} 个 t.cn 表情包已保留（不在本页发送）`, "");
    }
  }
  async function cpLoadOfficial(force) {
    if (CP.officialBusy) return;
    if (!force && CP.officialLoaded) { cpOfficialRender(); return; }
    CP.officialBusy = true;
    cpOfficialStatus("加载官方收藏…", "");
    try {
      await cpOfficialRefresh();
      if (!CP.officialHidden) cpOfficialStatus("", "");
    } catch (e) {
      cpOfficialStatus("读取官方收藏失败：" + (e.message || "未知错误"), "err");
    } finally {
      CP.officialBusy = false;
    }
  }
  function cpOfficialPick(pid) {
    const s = (S.officialStickers || []).find((x) =>
      String(x.pid || x.id) === String(pid));
    if (!s) { toast("这个官方表情已经不在列表里，请同步"); return; }
    if (CP.quote) {
      toast("引用回复只能发送文字：先发送或取消引用，再选择表情", 5600);
      return;
    }
    return cpOfficialSend(s);
  }
  async function cpOfficialSend(s) {
    if (!s || CP.busy || CP.officialBusy) return;
    if (CP.quote) { toast("引用回复只能发送文字：先取消引用再发送表情"); return; }
    const gid = cpTargetGid();
    if (!gid) { toast("没有可发送的目标群，表情未发送"); return; }
    if (!cpCanSendNow()) return;
    const pid = String(s.pid || s.id || "");
    if (!/^[0-9A-Za-z]{16,80}$/.test(pid)) {
      toast("这个官方表情没有有效的图片 ID"); return;
    }
    CP.officialBusy = true;
    cpCloseEmoji();
    try {
      const d = await api("/api/send/sticker", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gid, pid, sess: String((S.send || {}).cred || "") }),
      });
      if (d && d.item) cpReceive([d.item], gid, cpViewSnap(gid), true);
      if (d && d.archive_pending) toast("官方表情已发送；本地归档待补", 4200);
      else toast("官方表情已发送", 2600);
    } catch (e) {
      if (e.code === "send_unconfirmed") toast(e.message, 9000);
      else toast("发送官方表情失败：" + (e.message || "未知错误"), 6000);
    } finally {
      CP.officialBusy = false;
    }
  }
  async function cpOfficialDelete(pid) {
    if (!window.confirm("从官方收藏删除这个表情？手机 App 里也会消失。\n\n"
      + "删除期间请勿在手机上同时修改收藏：官方接口是整表替换，手机上的改动可能丢失；"
      + "失败时也请先到 App 里核对，不要直接重复删除。")) return;
    CP.officialBusy = true;
    try {
      await api(cpOfficialUidQS("/api/official-stickers/" + encodeURIComponent(pid)),
                { method: "DELETE" });
      S.officialStickers = (S.officialStickers || []).filter((x) =>
        String(x.pid || x.id) !== String(pid));
      cpOfficialRender();
      cpOfficialStatus("已从官方收藏删除（App 同步）", "ok");
    } catch (e) {
      if (e && e.code === "official_session_changed") {
        await cpOfficialStale();
        return;
      }
      cpOfficialStatus("删除失败：" + (e.message || "未知错误"), "err");
    } finally {
      CP.officialBusy = false;
    }
  }
  async function cpOfficialUpload(files) {
    const list = Array.from(files || []);
    if (!list.length || CP.officialBusy) return;
    if (CP.officialConfigured === false) {
      cpOfficialStatus("未配置官方收藏会话：把 App 的 gsid/s/uid 写入 "
        + "data/official_session.json 后重启，再上传（现在上传会白传图床）", "err");
      cpOfficialButtons();
      return;
    }
    CP.officialBusy = true;
    const limit = Number((S.send || {}).max_sticker) || 10 * 1048576;
    let added = 0, failed = 0, refreshErr = "", lastErr = "";
    try {
      for (const f of list) {
        if (!f.size) { failed++; cpOfficialStatus(`${f.name} 是空文件，已跳过`, "err"); continue; }
        if (f.size > limit) {
          failed++;
          cpOfficialStatus(`${f.name} 超过 ${Math.round(limit / 1048576)}MB，已跳过`, "err");
          continue;
        }
        cpOfficialStatus(`正在上传 ${f.name} 到官方收藏…`, "");
        try {
          await api(cpOfficialUidQS("/api/official-stickers/upload?name="
            + encodeURIComponent(f.name || "表情")), {
            method: "POST", body: f,
          });
          added++;
        } catch (e) {
          failed++;
          const code = e && e.code;
          const msg = (e && e.message) || "未知错误";
          if (code === "official_session_changed") {
            // 页面还停在旧账号：后端在传图床之前就拦下了，这里只刷新列表
            failed--;
            await cpOfficialStale();
            return;
          }
          if (code === "official_session_missing") {
            // 后端在上传前就拦下了：图片没有传到图床。此时不要再刷新/汇总覆盖这条提示
            CP.officialConfigured = false;
            cpOfficialButtons();
            cpOfficialStatus("未配置官方收藏会话，图片没有上传。先把 App 的 gsid/s/uid "
              + "写入 data/official_session.json 后重启", "err");
            return;
          }
          // uploaded=true：图片已经在微博图床上了，只是加入收藏失败 —— 分开说清楚
          lastErr = (e && e.uploaded)
            ? `${f.name} 已上传到微博图床，但加入官方收藏失败：${msg}`
            : `${f.name} 上传失败：${msg}`;
          cpOfficialStatus(lastErr, "err");
        }
      }
      try {
        await cpOfficialRefresh();
      } catch (e) {
        refreshErr = e.message || "未知错误";
      }
      const bits = [];
      if (added) bits.push(`已加入官方收藏 ${added} 个`);
      if (failed) bits.push(`${failed} 个失败` + (lastErr ? `：${lastErr}` : ""));
      if (refreshErr) bits.push("列表刷新失败：" + refreshErr);
      if (bits.length) cpOfficialStatus(bits.join(" · "), failed ? "err" : "ok");
    } finally {
      CP.officialBusy = false;
    }
  }
  async function cpOfficialSync() {
    if (CP.officialBusy) return;
    // 接口没有只读列表：「同步」必须用一条已收藏的表情去换完整列表。
    // 用作探针的那条如果已经在手机上删掉，会被这次“加入”操作加回来 —— 明确告知，不静默执行。
    if ((S.officialStickers || []).length && !window.confirm(
        "「同步」需要用本地列表里的第一个表情向微博换取完整收藏列表" +
        "（接口没有只读查询）。\n\n如果这个表情已经在手机 App 里删除，会被重新加回收藏。\n\n继续？")) {
      return;
    }
    CP.officialBusy = true;
    cpOfficialStatus("正在同步官方收藏…", "");
    try {
      const d = await api(cpOfficialUidQS("/api/official-stickers/refresh"),
                          { method: "POST" });
      S.officialStickers = Array.isArray(d.items) ? d.items : [];
      CP.officialHidden = Number(d.hidden) || 0;
      CP.officialConfigured = d.configured !== false;
      CP.officialUid = d.configured === false ? "" : String(d.uid || "");
      CP.officialLoaded = true;
      cpOfficialRender();
      cpOfficialButtons();
      cpOfficialStatus(`已同步 ${S.officialStickers.length} 个官方收藏` +
        (CP.officialHidden ? `（另有 ${CP.officialHidden} 个 t.cn 表情包保留）` : "") +
        (d.probe ? "· 用第一个表情换取列表" : ""), "ok");
    } catch (e) {
      if (e.code === "official_sync_needs_item") {
        cpOfficialStatus("本地还没有任何官方收藏可用作同步探针：先点「＋ 上传到官方收藏」发一个表情——"
                         + "这个接口没有只读列表，必须用一个已有表情换取完整列表（手机端单独新增的收藏也一样）。", "err");
      } else if (e.code === "official_session_missing") {
        CP.officialConfigured = false;
        cpOfficialButtons();
        cpOfficialStatus("未配置官方会话：把 App 的 gsid/s/uid 写入 data/official_session.json 后重启", "err");
      } else if (e.code === "official_session_changed") {
        await cpOfficialStale();
      } else {
        cpOfficialStatus("同步失败：" + (e.message || "未知错误"), "err");
      }
    } finally {
      CP.officialBusy = false;
    }
  }

  // 微博表情：与网页版相同，插入 [短语]（发送时就是普通文字）。
  // 官方接口自带 category / hot：按「热门 / 其他 / 各系列」分页签，收藏单独一页。
  function cpEmojiGroups() {
    const items = S.emojiItems || [];
    if (!items.length) return [{ key: "hot", name: "热门" },
                               { key: "official", name: "官方收藏" },
                               { key: "fav", name: "我的收藏" }];
    const counts = new Map();
    items.forEach((x) => {
      const k = x.hot ? "hot" : (String(x.c || "").trim() || "其他");
      counts.set(k, (counts.get(k) || 0) + 1);
    });
    const groups = [];
    if (counts.get("hot")) groups.push({ key: "hot", name: "热门" });
    [...counts.keys()].filter((k) => k !== "hot")
      .sort((a, b) => (counts.get(b) - counts.get(a)) || a.localeCompare(b, "zh"))
      .forEach((c) => groups.push({ key: "cat:" + c, name: c }));
    groups.push({ key: "official", name: "官方收藏" });
    groups.push({ key: "fav", name: "我的收藏" });
    return groups;
  }
  function cpBuildEmojiTabs() {
    const tabs = document.querySelector("#cp-emoji-panel .cp-emoji-tabs");
    if (!tabs) return cpEmojiGroups();
    const groups = cpEmojiGroups();
    tabs.innerHTML = groups.map((g) =>
      `<button type="button" class="cp-emoji-tab" data-emoji-tab="${esc(g.key)}" role="tab"` +
      ` aria-selected="false" title="${esc(g.name)}">${esc(g.name)}</button>`).join("");
    return groups;
  }
  function cpEmojiItems(key) {
    const items = S.emojiItems || [];
    if (key === "all") return items;
    if (key === "hot") return items.filter((x) => x.hot);
    if (String(key).startsWith("cat:")) {
      const c = String(key).slice(4);
      if (c === "其他") return items.filter((x) => !x.hot && (!x.c || x.c === "其他"));
      return items.filter((x) => x.c === c);
    }
    return [];
  }
  function cpRenderEmojiGrid(key) {
    const grid = $("cp-emoji-grid");
    if (!grid) return false;
    const items = cpEmojiItems(key);
    if (!items.length) {
      grid.innerHTML = '<div class="cp-emoji-empty">这个系列暂时没有表情</div>';
      return false;
    }
    grid.innerHTML = items.map((x) => {
      const u = "/api/proxy?u=" + encodeURIComponent(x.u);
      return `<button type="button" class="cp-face" data-ph="${esc(x.p)}" title="${esc(x.p)}">` +
             `<img src="${esc(u)}" alt="${esc(x.p)}" loading="lazy"></button>`;
    }).join("");
    grid.scrollTop = 0;
    return true;
  }
  function cpBuildEmoji() {
    const groups = cpBuildEmojiTabs();
    let key = CP.emojiTab;
    if (key === "fav" || !groups.some((g) => g.key === key)) {
      key = (groups.find((g) => g.key !== "fav") || groups[0] || {}).key || "hot";
    }
    CP.emojiTab = key;
    return cpRenderEmojiGrid(key);
  }
  function cpEmojiTab(name) {
    const groups = cpBuildEmojiTabs();
    if (!groups.some((g) => g.key === name)) {
      name = (groups.find((g) => g.key !== "fav")
              || groups[0] || {}).key || "hot";
    }
    const fav = name === "fav";
    const official = name === "official";
    CP.emojiTab = name;
    const grid = $("cp-emoji-grid"), pane = $("cp-fav-pane"),
          opane = $("cp-official-pane");
    if (grid) grid.classList.toggle("hidden", fav || official);
    if (pane) pane.classList.toggle("hidden", !fav);
    if (opane) opane.classList.toggle("hidden", !official);
    if (!fav && !official) cpRenderEmojiGrid(name);
    document.querySelectorAll("#cp-emoji-panel .cp-emoji-tab").forEach((b) => {
      const on = b.dataset.emojiTab === name;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    if (fav) cpLoadFavorites(false);
    if (official) cpLoadOfficial(false);
  }
  function cpCloseEmoji() {
    const p = $("cp-emoji-panel"), b = $("cp-emoji");
    if (p) p.classList.add("hidden");
    if (b) { b.classList.remove("active"); b.setAttribute("aria-expanded", "false"); }
  }
  function cpToggleEmoji() {
    const p = $("cp-emoji-panel"), b = $("cp-emoji");
    if (!p || !b) return;
    if (!p.classList.contains("hidden")) { cpCloseEmoji(); return; }
    cpCloseTargetMenu();
    // 首屏那条「新消息不会自动滚动」的黑色小提示会压住面板第二行页签，打开表情时先收掉。
    const tip = $("toast");
    if (tip && /^小提示/.test(tip.textContent || "")) tip.classList.add("hidden");
    p.classList.remove("hidden");
    b.classList.add("active");
    b.setAttribute("aria-expanded", "true");
    if (CP.emojiTab === "fav" || CP.emojiTab === "official") {
      cpEmojiTab(CP.emojiTab);
      return;
    }
    cpEmojiTab(CP.emojiTab || "hot");
    if (!S.emojiItems.length) {
      // 表情表迟到只填充官方表情网格，不抢走用户已经切到的收藏页。
      loadEmotions().then(() => {
        if (!p.classList.contains("hidden") && CP.emojiTab !== "fav"
            && CP.emojiTab !== "official") cpEmojiTab(CP.emojiTab);
      }).catch(() => {});
    }
  }
  function cpInsert(text) {
    const ta = $("cp-text");
    if (!ta) return;
    const s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const e = ta.selectionEnd == null ? s : ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
    const pos = s + text.length;
    ta.selectionStart = ta.selectionEnd = pos;
    ta.focus();
    cpResize(); cpSyncSendBtn();
  }

  // ── @ 群成员联想（输入框打 @ + 名字片段，按名字/拼音/UID 模糊过滤）──
  const MN = { open: false, gid: 0, members: [], loaded: false, busy: false, token: 0,
               start: -1, q: "", items: [], active: -1 };

  function mnClose() {
    const box = $("cp-mention-menu");
    if (box) box.classList.add("hidden");
    MN.open = false; MN.start = -1; MN.items = []; MN.active = -1;
  }
  function mnFilter() {
    const q = String(MN.q || "").toLowerCase();
    MN.items = MN.members.filter((m) => {
      if (!q) return true;
      return String(m.name || "").toLowerCase().includes(q)
        || String(m.jp || "").toLowerCase().includes(q)
        || String(m.id || "").includes(q);
    }).slice(0, 8);
    // 首次打开时成员还没加载，active 会被夹到 -1；加载完过滤后要回到第一项，
    // 否则直接按 Enter 选不到人（mnPick(-1) 是空操作）。
    if (MN.active < 0 && MN.items.length) MN.active = 0;
    if (MN.active >= MN.items.length) MN.active = MN.items.length - 1;
  }
  function mnRender() {
    const box = $("cp-mention-menu");
    if (!box) return;
    if (!MN.loaded) { box.innerHTML = '<div class="mn-empty">正在读取群成员…</div>'; return; }
    if (!MN.items.length) { box.innerHTML = '<div class="mn-empty">没有匹配的成员</div>'; return; }
    box.innerHTML = MN.items.map((m, i) => {
      const role = m.owner ? '<span class="mn-role owner">群主</span>'
        : m.admin ? '<span class="mn-role admin">管理员</span>' : "";
      return `<button type="button" class="mn-item${i === MN.active ? " active" : ""}" data-i="${i}">` +
        `<span class="mn-name">${esc(m.name)}</span>${role}<span class="mn-id">${m.id}</span></button>`;
    }).join("");
  }
  function mnPlace() {
    const box = $("cp-mention-menu"), ta = $("cp-text");
    if (!box || !ta) return;
    const r = ta.getBoundingClientRect();
    const w = 268;
    let left = r.left;
    if (left + w > window.innerWidth - 8) left = Math.max(8, window.innerWidth - w - 8);
    box.style.left = Math.round(left) + "px";
    box.style.top = Math.max(8, Math.round(r.top - 242)) + "px";
  }
  function mnOpen(d) {
    const box = $("cp-mention-menu");
    if (!box) return;
    const gid = cpTargetGid();
    if (gid !== MN.gid) { MN.gid = gid; MN.loaded = false; MN.members = []; MN.busy = false; }
    MN.open = true;
    MN.start = d.start;
    MN.q = d.q;
    MN.active = 0;
    mnFilter();
    mnRender();
    box.classList.remove("hidden");
    mnPlace();
    if (!MN.loaded && !MN.busy) mnLoad(gid);
  }
  async function mnLoad(gid) {
    const token = ++MN.token;
    MN.busy = true;
    try {
      const got = await fetchGroupMembers(gid);
      if (token !== MN.token || MN.gid !== gid) return;
      MN.members = got.members;
      MN.loaded = true;
      if (MN.open) { mnFilter(); mnRender(); }
    } catch (e) {
      if (token !== MN.token) return;
      const box = $("cp-mention-menu");
      if (box && MN.open) box.innerHTML = '<div class="mn-empty">成员读取失败</div>';
    } finally {
      if (token === MN.token) MN.busy = false;
    }
  }
  function mnTokenAt(value, pos) {
    const v = String(value == null ? "" : value);
    const end = pos == null ? v.length : Math.max(0, Math.min(Number(pos) || 0, v.length));
    const before = v.slice(0, end);
    const m = /(^|[\s\u3000])@([^\s@]{0,24})$/.exec(before);
    if (!m) return null;
    return { start: before.length - m[2].length - 1, q: m[2] };
  }
  function mnDetect() {
    const ta = $("cp-text");
    if (!ta) return null;
    return mnTokenAt(ta.value, ta.selectionStart == null ? ta.value.length : ta.selectionStart);
  }
  function mnSync() {
    if (!$("cp-mention-menu")) return;
    const d = mnDetect();
    if (!d) { if (MN.open) mnClose(); return; }
    if (!MN.open) { mnOpen(d); return; }
    MN.start = d.start;
    if (d.q !== MN.q) {
      MN.q = d.q;
      MN.active = 0;
      mnFilter();
      mnRender();
    }
    mnPlace();
  }
  function mnPick(i) {
    const ta = $("cp-text");
    const item = MN.items[i];
    if (!ta || !item) return;
    // 候选是异步出现的：确认时重新按「当前光标」识别 @ 片段。光标已经移出
    // 原来的位置就只关菜单、保留原文——旧实现用旧的 MN.start 配新光标，
    // 会把中间的正文整段替换掉（实测「请查收附件」变成「@Tom 」）。
    const pos = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const d = mnTokenAt(ta.value, pos);
    // 光标移动后 @ 片段会变成「@ + 整段正文」，查询词必须和菜单打开时一致：
    // 否则（如把光标移到行尾再按 Enter）只关菜单、保留原文，不能整段替换。
    if (!d || d.start !== MN.start || d.q !== MN.q || pos < d.start) { mnClose(); return; }
    const start = d.start, end = pos;
    if (start < 0 || end > ta.value.length || start > end) { mnClose(); return; }
    ta.setRangeText("@" + item.name + " ", start, end, "end");
    mnClose();
    ta.focus();
    cpResize(); cpSyncSendBtn(); cpDraftSync();
  }

  // Ctrl/Cmd+Enter 插换行：浏览器默认不会在 textarea 里插换行。
  // 关键：换了行，旧的 @ 联想候选已经不在当前光标位置，必须关掉，
  // 否则紧接着按普通 Enter 会选中旧候选、把刚插入的换行覆盖掉。
  function cpInsertNewline(ta) {
    const s = ta.selectionStart == null ? ta.value.length : ta.selectionStart;
    const en = ta.selectionEnd == null ? s : ta.selectionEnd;
    ta.setRangeText("\n", s, en, "end");
    mnClose();
    cpResize(); cpSyncSendBtn();
  }

  // 发送框按键决策：把「输入法 / @联想 / 引用 / 换行 / 发送」的优先级集中在一处，
  // 真实 keydown 处理器只负责副作用，回归测试可以直接跑这个函数。
  function cpKeyAction(e, st) {
    const composing = !!(e && (e.isComposing || e.keyCode === 229));
    if (composing) return "ime";                 // 组字期间方向键/Enter/Esc 都交给输入法
    const key = e && e.key;
    const open = !!(st && st.open);
    const items = (st && st.items) || [];
    // 长按 Enter 产生的自动重复事件不是新的用户操作：放行给浏览器但不发送。
    if (e && e.repeat && key === "Enter") return "repeat";
    if (open) {
      if (key === "ArrowDown" || key === "ArrowUp") return "mn-move";
      if (key === "Escape") return "mn-close";
      if (key === "Enter" || key === "Tab") {
        // Ctrl/Cmd+Enter 是换行，不能拿来选人；Shift/Alt+Enter 保持原生换行。
        if (key === "Enter" && (e.ctrlKey || e.metaKey)) return "newline";
        if (key === "Enter" && (e.shiftKey || e.altKey)) return "pass";
        if (items.length) return "mn-pick";
        if (key === "Enter") return "mn-wait";   // 成员还在加载/无结果：别把半截 @ 发出去
        return "pass";
      }
    }
    if (key === "Escape" && st && st.quote) return "quote-close";
    if (key !== "Enter") return "pass";
    if (e.ctrlKey || e.metaKey) return "newline";
    if (e.shiftKey || e.altKey) return "pass";
    return "send";
  }

  function bindComposer() {
    const box = $("composer");
    if (!box) return;           // 旧版 index.html + 新版 app.js：绑定全部跳过，别炸初始化
    const ta = $("cp-text"), send = $("cp-send");

    send.addEventListener("click", () => { mnClose(); cpSendText(); });
    const qcancel = $("cp-quote-cancel");
    if (qcancel) qcancel.addEventListener("click", (e) => { e.preventDefault(); closeQuote(); });
    const qat = $("cpq-at");
    if (qat) qat.addEventListener("change", () => {
      if (!CP.quote) return;
      CP.quote.mention = !!qat.checked;
      refreshQuoteBar();
    });
    ta.addEventListener("input", () => { cpResize(); cpSyncSendBtn(); mnSync(); cpDraftSync(); });
    ta.addEventListener("keydown", (e) => {
      const act = cpKeyAction(e, { open: MN.open, items: MN.items, quote: !!CP.quote });
      if (act === "ime" || act === "pass") {
        // Shift+Enter 是原生换行，不 preventDefault；但光标已经换行，旧联想同样作废。
        if (act === "pass" && e.key === "Enter" && e.shiftKey) mnClose();
        return;
      }
      if (act === "mn-move") {
        e.preventDefault();
        const n = MN.items.length;
        if (n) MN.active = (MN.active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
        mnRender();
        return;
      }
      if (act === "mn-close") { e.preventDefault(); mnClose(); return; }
      if (act === "repeat") { e.preventDefault(); return; }   // 长按 Enter：只算一次发送
      if (act === "mn-pick") { e.preventDefault(); mnPick(MN.active); return; }
      if (act === "mn-wait") { e.preventDefault(); return; }
      if (act === "quote-close") {
        e.preventDefault(); e.stopPropagation();
        closeQuote();
        return;
      }
      if (act === "newline") {
        // Ctrl/Cmd+Enter 换行；Shift+Enter 是浏览器原生换行，上面直接放行。
        e.preventDefault();
        cpInsertNewline(ta);
        return;
      }
      if (act === "send") {
        e.preventDefault();
        mnClose();
        cpSendText();
      }
    });
    ta.addEventListener("paste", async (e) => {
      const items = Array.from((e.clipboardData && e.clipboardData.items) || []);
      const files = items.filter((it) => it.kind === "file")
        .map((it) => it.getAsFile()).filter(Boolean);
      if (!files.length) return;
      e.preventDefault();                     // 别把位图/文件名当文字插进输入框
      const target = cpPasteTarget();         // 粘贴这一刻就固化目标群 + 视图
      if (!target) { toast("没有可发送的目标群，粘贴的附件未发送"); return; }
      try { await cpPasteRun(files, target); } // 只有 Ctrl+V 粘贴才二次确认
      catch (err) { toast("粘贴发送失败：" + (err.message || "未知错误"), 5000); }
    });

    // 粘贴目标：确认框打开期间可能点通知/切群，必须记住发起时是哪个群、哪个视图。
    // 这里不比较 viewGen/readGen：同群跳到旧消息/上下文本不该让粘贴失效，只认发送目标。
    function cpPasteTarget() {
      const gid = cpTargetGid();
      if (!gid) return null;
      const g = groupById(gid);
      const merge = !!S.merge;
      const gids = (S.mergeGids || []).map(Number).join(",");
      return { gid, name: (g && g.name) || ("群 " + gid), snap: { gid, merge, gids } };
    }
    function cpPasteCheck(t) {
      return !!t && cpTargetGid() === Number(t.gid)
        && !!S.merge === !!t.snap.merge
        && (S.mergeGids || []).map(Number).join(",") === t.snap.gids;
    }
    async function cpPasteRun(files, target) {
      const ok = await cpConfirmPaste(files, target);
      if (!ok) return false;
      if (!cpPasteCheck(target)) {           // 通知跳转/换合并目标：宁可取消，不能误发
        toast("发送目标已变化，请重新粘贴", 6000);
        return false;
      }
      cpQueueFiles(files, "");
      return true;
    }

    // 剪贴板粘贴的确认框：列出文件名/大小（图片带缩略图），确认后才发送。
    // 文件选择器（cp-image-input / cp-file-input）和拖拽不走这里，保持直接发送。
    function cpConfirmPaste(files, target) {
      return new Promise((resolve) => {
        const dlg = $("cp-paste-confirm");
        if (!dlg) { resolve(true); return; }
        if (dlg.open) { resolve(false); return; }   // 上一个确认框还没处理完，别叠着开
        if ($("cpc-target")) {
          $("cpc-target").textContent = target ? `将发送到「${target.name}」` : "";
        }
        const urls = [];
        const list = $("cpc-list");
        if (list) {
          let imgN = 0;
          list.innerHTML = files.map((f) => {
            const isImg = /^image\//.test(String(f.type || ""));
            let thumb = '<span class="cpc-ico">📄</span>';
            if (isImg) {
              imgN++;
              try {
                const u = URL.createObjectURL(f);
                urls.push(u);
                thumb = `<img src="${u}" alt="" title="点击切换 1:1 原尺寸">`;
              } catch (err) {}
            }
            return `<div class="cpc-item${isImg ? " is-img" : ""}">${thumb}` +
              `<span class="cpc-meta"><span class="cpc-name">${esc(f.name || "粘贴的图片")}</span>` +
              `<span class="cpc-size">${esc(fmtBytes(f.size))}</span></span></div>`;
          }).join("");
          // 多于一张图 → 两列网格，每张固定高度，不必一张张往下翻
          list.classList.toggle("multi", imgN > 1);
          // 点图片切 1:1（原图像素）核对细节，再点回到适应宽度
          list.querySelectorAll(".cpc-item img").forEach((im) => {
            im.addEventListener("click", () => im.classList.toggle("nat"));
          });
        }
        if ($("cpc-count")) $("cpc-count").textContent = `共 ${files.length} 个文件`;
        let done = false;
        const finish = (ok) => {
          if (done) return;
          done = true;
          urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (err) {} });
          $("cpc-ok").removeEventListener("click", onOk);
          $("cpc-cancel").removeEventListener("click", onNo);
          $("cpc-x").removeEventListener("click", onNo);
          dlg.removeEventListener("cancel", onNo);
          try { if (dlg.open) dlg.close(); else dlg.removeAttribute("open"); } catch (err) {}
          resolve(ok);
        };
        const onOk = (ev) => { if (ev) ev.preventDefault(); finish(true); };
        const onNo = (ev) => { if (ev) ev.preventDefault(); finish(false); };
        $("cpc-ok").addEventListener("click", onOk);
        $("cpc-cancel").addEventListener("click", onNo);
        $("cpc-x").addEventListener("click", onNo);
        dlg.addEventListener("cancel", onNo);
        try {
          if (typeof dlg.showModal === "function") dlg.showModal();
          else dlg.setAttribute("open", "");
        } catch (err) { dlg.setAttribute("open", ""); }
      });
    }

    const mbox = $("cp-mention-menu");
    if (mbox) {
      mbox.addEventListener("mousedown", (e) => {
        const it = e.target.closest && e.target.closest(".mn-item");
        if (!it) return;
        e.preventDefault();
        mnPick(Number(it.dataset.i));
      });
    }
    ta.addEventListener("click", () => mnSync());
    document.addEventListener("mousedown", (e) => {
      if (!MN.open) return;
      const b = $("cp-mention-menu"), t = $("cp-text");
      if ((b && b.contains(e.target)) || (t && t.contains(e.target))) return;
      mnClose();
    }, true);

    $("cp-emoji").addEventListener("click", (e) => { e.stopPropagation(); cpToggleEmoji(); });
    const cpStatusEl = $("cp-status");
    if (cpStatusEl) cpStatusEl.addEventListener("click", () => {
      if (CP.batch && CP.batch.length) cpBatchReport(true);
    });
    $("cp-image").addEventListener("click", () => $("cp-image-input").click());
    $("cp-file").addEventListener("click", () => $("cp-file-input").click());
    $("cp-image-input").addEventListener("change", (e) => {
      cpQueueFiles(e.target.files, "image");
      e.target.value = "";
    });
    $("cp-file-input").addEventListener("change", (e) => {
      cpQueueFiles(e.target.files, "");      // 按扩展名判图片/视频/文件
      e.target.value = "";
    });

    const sel = $("cp-target");
    if (sel) sel.addEventListener("change", () => cpSetTarget(sel.value));

    // 发送键右侧的选群段 + 自定义菜单
    const tbtn = $("cp-target-btn"), tmenu = $("cp-target-menu");
    if (tbtn && tmenu) {
      tbtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (cpTargetMenuOpen()) cpCloseTargetMenu(); else cpOpenTargetMenu();
      });
      tmenu.addEventListener("click", (e) => {
        const item = e.target.closest(".cpt-item");
        if (!item) return;
        cpSetTarget(item.dataset.gid);
        mnClose();
        cpCloseTargetMenu();
        ta.focus();
      });
      tmenu.addEventListener("keydown", (e) => {
        const items = Array.from(tmenu.querySelectorAll(".cpt-item"));
        if (!items.length) return;
        const idx = items.indexOf(document.activeElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const next = e.key === "ArrowDown"
            ? Math.min(items.length - 1, idx + 1)
            : Math.max(0, idx - 1);
          items[next].focus();
        } else if (e.key === "Enter" || e.key === " ") {
          const cur = document.activeElement && document.activeElement.closest(".cpt-item");
          if (!cur) return;
          e.preventDefault();
          cur.click();
        } else if (e.key === "Tab") {
          // Tab 不把焦点留在菜单里（菜单关闭后 visibility 延迟 140ms，容易丢焦点）
          e.preventDefault();
          cpCloseTargetMenu();
          ta.focus();
        }
      });
      document.addEventListener("mousedown", (e) => {
        if (!cpTargetMenuOpen()) return;
        if (tmenu.contains(e.target) || (e.target.closest && e.target.closest("#cp-target-btn"))) return;
        cpCloseTargetMenu();
      });
    }

    const panel = $("cp-emoji-panel");
    if (panel) panel.addEventListener("click", (e) => {
      const tab = e.target.closest(".cp-emoji-tab");
      if (tab && tab.dataset.emojiTab) { cpEmojiTab(tab.dataset.emojiTab); return; }
      const pick = e.target.closest(".cp-fav-pick");
      if (pick && pick.dataset.fid) { cpFavPick(pick.dataset.fid); return; }
      const del = e.target.closest(".cp-fav-del");
      if (del && del.dataset.fid) { cpFavDelete(del.dataset.fid); return; }
      const spick = e.target.closest(".cp-sticker-pick");
      if (spick && spick.dataset.sid) { cpStickerPick(spick.dataset.sid); return; }
      const sdel = e.target.closest(".cp-sticker-del");
      if (sdel && sdel.dataset.sid) { cpStickerDelete(sdel.dataset.sid); return; }
      const opick = e.target.closest(".cp-official-pick");
      if (opick && opick.dataset.pid) { cpOfficialPick(opick.dataset.pid); return; }
      const odel = e.target.closest(".cp-official-del");
      if (odel && odel.dataset.pid) { cpOfficialDelete(odel.dataset.pid); return; }
      const b = e.target.closest(".cp-face");
      if (b && b.dataset.ph) cpInsert(b.dataset.ph);
    });
    const favAdd = $("cp-fav-add"), favInput = $("cp-fav-input");
    if (favAdd && favInput) favAdd.addEventListener("click", () => favInput.click());
    if (favInput) favInput.addEventListener("change", (e) => {
      cpLocalAddFiles(e.target.files);
      e.target.value = "";
    });
    const officialAdd = $("cp-official-add"), officialInput = $("cp-official-input");
    if (officialAdd && officialInput) officialAdd.addEventListener("click", () => officialInput.click());
    if (officialInput) officialInput.addEventListener("change", (e) => {
      cpOfficialUpload(e.target.files);
      e.target.value = "";
    });
    const officialSync = $("cp-official-sync");
    if (officialSync) officialSync.addEventListener("click", () => cpOfficialSync());
    document.addEventListener("mousedown", (e) => {
      if (!cpVisible()) return;
      const p = $("cp-emoji-panel");
      if (!p || p.classList.contains("hidden")) return;
      if (p.contains(e.target) || (e.target.closest && e.target.closest("#cp-emoji"))) return;
      cpCloseEmoji();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (cpTargetMenuOpen()) { cpCloseTargetMenu(true); return; }
      cpCloseEmoji();
    });

    // 拖文件进窗口 = 发送（拖拽期间只高亮，不拦截输入框自身的拖放）
    const main = $("main");
    let dragDepth = 0;
    main.addEventListener("dragenter", (e) => {
      if (!cpVisible() || !e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes("Files")) return;
      e.preventDefault(); dragDepth++; main.classList.add("cp-drag");
    });
    main.addEventListener("dragover", (e) => {
      if (!cpVisible() || !main.classList.contains("cp-drag")) return;
      e.preventDefault();
    });
    main.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (!dragDepth) main.classList.remove("cp-drag");
    });
    main.addEventListener("drop", (e) => {
      const on = main.classList.contains("cp-drag");
      dragDepth = 0; main.classList.remove("cp-drag");
      if (!on || !cpVisible()) return;
      e.preventDefault();
      const files = Array.from((e.dataTransfer && e.dataTransfer.files) || []);
      if (files.length) cpQueueFiles(files, "");    // 图片/视频/文件按扩展名分流
    });

    try {
      const ro = new ResizeObserver(() => cpResize());
      ro.observe(box);
    } catch (e) {}
    cpResize();
  }

  // ── 消息分享：勾选消息 → 生成一张图片 ───────────────────────────
  // 纯前端实现、无第三方库：图片/头像/表情都走 /api/proxy（同源）→ 转 data URL
  // → 拼一张独立 DOM 卡片 → 序列化成 SVG <foreignObject> → canvas → PNG。
  // 卡片自带一份 CSS（SHARE_CSS）并随卡片一起序列化，保证「量高度」和「光栅化」
  // 用的是同一套样式（页面上另有一份全局样式，SVG 里没有，必须自带）。
  const SC_W = 720;
  const SHARE = { on: false, sel: new Map(), anchor: null, busy: false, blob: null, fname: "", url: "" };
  const SC_DATA = new Map();      // url -> Promise<dataURL>（同一次生成内复用）

  const SHARE_CSS = `
.sc{width:720px;padding:26px 28px 18px;background:#fff;box-sizing:border-box;font-family:var(--font);color:var(--text)}
.sc *{box-sizing:border-box}
.sc-head{padding-bottom:13px;border-bottom:1px solid #ecedf1}
.sc-title{font-size:19px;font-weight:700;color:#14181d;line-height:1.42}
.sc-sub{margin-top:3px;font-size:12px;color:#8b929c}
/* 卡片用的是真正的 #msg-list：去掉限宽/左右内边距，并铺上聊天区底色——
   白色气泡靠这层灰底才看得出来（列表里它来自 #main 的 --bg） */
#msg-list.sc-list{max-width:none;margin:2px 0 0;padding:10px 6px 12px;position:relative;
  background:var(--bg);border-radius:10px}
.sc-foot{display:flex;justify-content:space-between;margin-top:16px;padding-top:11px;border-top:1px solid #ecedf1;font-size:11px;color:#b3b9c2}
/* 静态态：只在悬停/交互时才出现的东西，图片里要么常显、要么去掉 */
.sc-list .m-time{visibility:visible}
.sc-list .msg:hover{background:transparent}
.sc-list .msg,.sc-list .m-name,.sc-list .m-avatar,.sc-list .m-text .mention{cursor:default}
.sc-list .m-name:hover{text-decoration:none}
.sc-list .msg.target{background:transparent;animation:none}
/* 打码头像：数字灰圆点 */
.sc-avmask{background:#c3c9d1;color:#fff;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700}
/* 分享图是静态快照：收藏按钮不参与渲染（renderMsg 也用 SC_STATIC 跳过） */
.sc-list .m-fav-btn{display:none}
`;

  // 同源图片 → data URL（跨域/404 时抛错，由调用方降级）
  function scDataUrl(src) {
    if (!src) return Promise.reject(new Error("empty"));
    if (/^data:/i.test(src)) return Promise.resolve(src);
    if (SC_DATA.has(src)) return SC_DATA.get(src);
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), 12000) : 0;
    const p = fetch(src, { credentials: "same-origin", signal: ac ? ac.signal : undefined })
      .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.blob(); })
      .then((b) => new Promise((res, rej) => {
        const fr = new FileReader();
        fr.onload = () => res(String(fr.result));
        fr.onerror = () => rej(new Error("read fail"));
        fr.readAsDataURL(b);
      }))
      .finally(() => { if (timer) clearTimeout(timer); });
    SC_DATA.set(src, p);
    p.catch(() => SC_DATA.delete(src));
    return p;
  }

  // ── 挑选模式 ───────────────────────────────────────────────
  function windowSelectable(m) {
    if (blkDropped(m) || blkIsHidden(m)) return false;
    const cat = presentCategory(m);
    if (!cat) return true;
    const mode = presentTreat(cat);
    if (mode === "hide") return S.noticeReveal.has(String(m.mid));
    return mode !== "fold" || S.presentOpen.has("pf:"+cat+":"+String(m.mid));
  }
  function shareSelectableNodes() {
    return Array.from(listEl.querySelectorAll(".msg, .msg-system"))
      .filter((n) => n.dataset && n.dataset.mid)
      // 折叠 / 防诈隐藏 / 黑名单隐藏的消息默认不进分享选择：用户还没看过内容，
      // 「全选本屏」不能把它们打进图片里（实测隐藏正文 HIDDEN_BODY 会出现在 PNG 里）。
      .filter((n) => !n.classList.contains("compact-hidden")
                  && !n.classList.contains("notice-hidden")
                  && !n.classList.contains("blk-drop")
                  && !n.classList.contains("prc-collapsed")
                  && !(n.classList.contains("prc-fold") && !n.classList.contains("prc-open"))
                  && !(n.classList.contains("blk-hide") && !n.classList.contains("blk-open")));
  }
  function shareItemOf(mid) {
    const v = currentWindow();
    if (v) return v.items[v.index.get(String(mid))] || null;
    return S.items.find((m) => String(m.mid) === String(mid)) || null;
  }
  function updateShareBar() {
    const n = SHARE.sel.size;
    $("sb-count").textContent = n ? `已选 ${n} 条` : "点消息勾选（Shift 连选）";
    $("sb-go").disabled = !n || SHARE.busy;
    $("sb-go").textContent = SHARE.busy ? "正在生成…" : "生成图片";
    $("sb-clear").disabled = !n;
    $("sb-all").disabled = !shareSelectableNodes().length;
  }
  function enterSharePick() {
    if (SHARE.on) { exitSharePick(); return; }        // 再点一次 = 退出
    if (!$("share-modal").classList.contains("hidden")) return;
    if (!S.current && !S.merge) { toast("先打开一个群聊"); return; }
    if (!shareSelectableNodes().length) { toast("当前视图没有可分享的消息"); return; }
    SHARE.on = true;
    SHARE.sel.clear();
    SHARE.anchor = null;
    document.body.classList.add("pick-mode");
    $("share-bar").classList.remove("hidden");
    $("btn-share").classList.add("active");
    try { $("share-mask").checked = localStorage.getItem("wcd.sharem") === "1"; } catch (e) {}
    updateShareBar();
  }
  function exitSharePick() {
    if (!SHARE.on) return;
    SHARE.on = false;
    SHARE.sel.clear();
    SHARE.anchor = null;
    document.body.classList.remove("pick-mode");
    const bar = $("share-bar");
    if (bar) bar.classList.add("hidden");
    $("btn-share").classList.remove("active");
    listEl.querySelectorAll(".picked").forEach((n) => n.classList.remove("picked"));
  }
  function pickOne(mid) {
    const item = shareItemOf(mid);
    const node = listEl.querySelector(`[data-mid="${CSS.escape(String(mid))}"]`);
    if (!item || (!node && !currentWindow())) return false;
    SHARE.sel.set(String(mid), item);
    if (node) node.classList.add("picked");
    return true;
  }
  function unpickOne(mid) {
    const node = listEl.querySelector(`[data-mid="${CSS.escape(String(mid))}"]`);
    SHARE.sel.delete(String(mid));
    if (node) node.classList.remove("picked");
  }
  function togglePickNode(node, range) {
    const mid = String(node.dataset.mid || "");
    if (!mid || !shareItemOf(mid)) { toast("这条消息不在当前视图里"); return; }
    if (range && SHARE.anchor && SHARE.anchor !== mid) {
      const v = currentWindow();
      if (v && v.index.has(SHARE.anchor) && v.index.has(mid)) {
        const a=v.index.get(SHARE.anchor), b=v.index.get(mid);
        const want=!SHARE.sel.has(mid);
        const visible = new Set(shareSelectableNodes().map(n => n.dataset.mid));
        for (let i=Math.min(a,b); i<=Math.max(a,b); i++) {
          const m=v.items[i], key=String(m.mid);
          if (!want) SHARE.sel.delete(key);
          else if (i>=v.start && i<v.end ? visible.has(key) : windowSelectable(m)) SHARE.sel.set(key,m);
        }
        for (const n of shareSelectableNodes()) n.classList.toggle("picked",SHARE.sel.has(n.dataset.mid));
        SHARE.anchor=mid;
        updateShareBar();
        return;
      }
      const nodes = shareSelectableNodes();
      const a = nodes.findIndex((n) => String(n.dataset.mid) === SHARE.anchor);
      const b = nodes.indexOf(node);
      if (a >= 0 && b >= 0) {
        const want = !SHARE.sel.has(mid);            // 以点中的这条为准：它没选 → 整段选中
        const lo = Math.min(a, b), hi = Math.max(a, b);
        for (let i = lo; i <= hi; i++) {
          const id = String(nodes[i].dataset.mid || "");
          if (!id) continue;
          if (want) pickOne(id); else unpickOne(id);
        }
        SHARE.anchor = mid;
        updateShareBar();
        return;
      }
    }
    if (SHARE.sel.has(mid)) unpickOne(mid); else pickOne(mid);
    SHARE.anchor = mid;
    updateShareBar();
  }
  function pickVisible() {
    const box = sc.getBoundingClientRect();
    shareSelectableNodes().forEach((n) => {
      const r = n.getBoundingClientRect();
      if (r.bottom > box.top + 2 && r.top < box.bottom - 2) {
        const id = String(n.dataset.mid || "");
        if (id) pickOne(id);
      }
    });
    updateShareBar();
  }

  // ── 卡片构建（复用消息列表的渲染逻辑） ─────────────────────────
  // 做法：平行造一张「只装着选中消息」的列表 —— 同一个 #msg-list 样式作用域、
  // 直接调 renderMsg / runEl / daySepEl，然后把这棵树序列化进 SVG 出图。
  // 这样气泡、引用、图片宫格、文件卡、群主样式都由 style.css 决定：
  // 以后界面改样式，卡片自动跟上，不用再手抄一份 CSS。
  let SC_PAGE_CSS = null;
  let SC_STATIC = false;        // 渲染卡片期间关掉链接预览 / 视频探测这类异步增强

  // 打码序号：按首次出现顺序 1、2、3…
  // key 一律用 sender_id（拿不到才退回名字），这样「头像数字 / 昵称 / 正文里的 @昵称」
  // 说的是同一个人时拿到同一个号。
  function scMaskForKey(key, ctx) {
    if (!ctx.names.has(key)) ctx.names.set(key, ctx.names.size + 1);
    return ctx.names.get(key);
  }
  function scKeyOf(m) {
    return String(m.sender_id || String(m.sender_name || "").trim() || "?");
  }
  function scMaskIdx(m, ctx) { return scMaskForKey(scKeyOf(m), ctx); }

  // 页面样式表：先拉一次缓存起来（SVG 里没有页面 CSS，必须整份内联进卡片）
  function scPageCss() {
    if (!SC_PAGE_CSS) {
      SC_PAGE_CSS = fetch("/assets/style.css", { credentials: "same-origin" })
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "");
    }
    return SC_PAGE_CSS;
  }
  function scStyleTag(text) {
    const st = document.createElement("style");
    st.textContent = text || "";
    return st;
  }

  // 列表里「只在悬停/交互时才出现」的东西：改成图片里该有的样子
  function scStaticTweaks(body) {
    body.querySelectorAll(".m-ptime, .q-jump, .recall-btn, .m-atts").forEach((n) => n.remove());
    body.querySelectorAll(".day-sep > span").forEach((sp) => {
      sp.textContent = String(sp.textContent || "").replace(/^(今天|昨天) · /, "");
    });
  }
  // 时间：统一显示在名字后面（列表里那是 hover 才出现的），按设置决定是否到秒
  function scStaticTimes(body, ptime) {
    body.querySelectorAll(".msg, .msg-system").forEach((node) => {
      const ts = Number(node.dataset.ts || 0);
      if (!ts) return;
      const t = node.querySelector(".m-time");
      if (t) {
        t.textContent = ptime ? fmtTimeSec(ts) : fmtTime(ts);
        t.style.visibility = "visible";
      }
    });
  }

  // ── 打码：在真实渲染出来的节点上改名字 ──
  function scMaskNameNode(node, m, ctx) {
    const label = "群友" + scMaskIdx(m, ctx);
    node.querySelectorAll(".m-name").forEach((n) => {
      n.textContent = label;
      n.style.color = "#4b5563";
    });
    // 正文/引用里的 @昵称
    node.querySelectorAll(".mention").forEach((n) => {
      const raw = String(n.textContent || "").replace(/^@/, "").trim();
      if (raw) n.textContent = "@" + ctx.mention(raw);
    });
    // 引用块的作者
    node.querySelectorAll(".q-author").forEach((n) => {
      const raw = String(n.textContent || "").replace(/[：:]\s*$/, "").trim();
      if (raw) n.textContent = ctx.mention(raw) + "：";
    });
  }
  // 系统/撤回/红包这类纯文本行：把已知人名整体换成群友N（长名字优先）
  function scMaskLooseText(root, ctx, extra) {
    const names = new Set([...(ctx.nameMap ? ctx.nameMap.keys() : []), ...(extra || [])]);
    // 别截断：成员表最多几百个名字，一次 indexOf 过滤的量级可以忽略；
    // 之前 slice(0,300) 会把短名字（4 字的）挤出去，导致「花小生鱼 撤回了一条消息」漏打码
    const list = [...names].filter((n) => n && String(n).trim()).map((n) => String(n).trim())
      .sort((a, b) => b.length - a.length);
    if (!list.length) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    texts.forEach((tn) => {
      let v = tn.nodeValue;
      let hit = false;
      list.forEach((n) => {
        if (n.length >= 2) {
          if (v.indexOf(n) >= 0) { v = v.split(n).join(ctx.mention(n)); hit = true; }
          return;
        }
        // 单字昵称：只在独立出现时替换（前后不是中英文/数字），
        // 既覆盖「柠 发了一个红包」，又不会把普通词语拆坏。
        const re = new RegExp("(^|[^\\u4e00-\\u9fa5A-Za-z0-9])" + escRe(n) +
                              "(?![\\u4e00-\\u9fa5A-Za-z0-9])", "g");
        if (re.test(v)) { v = v.replace(re, (m0, pre) => pre + ctx.mention(n)); hit = true; }
      });
      if (hit) tn.nodeValue = v;
    });
  }
  function scMaskAvatars(body, byMid, ctx) {
    body.querySelectorAll(".msg-run").forEach((run) => {
      const first = run.querySelector(".msg");
      const av = run.querySelector(".run-av .m-avatar");
      if (!first || !av) return;
      const m = byMid.get(String(first.dataset.mid));
      const label = m ? String(scMaskIdx(m, ctx)) : "?";
      const d = el("div", "m-avatar sc-avmask", esc(label));
      av.replaceWith(d);
    });
    // 双栏用的重组头像：卡片是单栏，直接去掉
    body.querySelectorAll(".msg .m-avatar").forEach((av) => av.remove());
  }

  async function buildShareCard(items, mask) {
    // 兜底排序：界面上 shareGenerate() 已经排过，调试钩子/其它调用可能没排
    items = items.slice().sort((a, b) => ((a.ts || 0) - (b.ts || 0))
      || (String(a.mid) < String(b.mid) ? -1 : 1));
    const ctx = {
      mask: !!mask,
      names: new Map(),
      nameMap: null,
      // 打码时把任意昵称换成「群友N」；解析不到的也给个号（宁可号码不完美，也不露真名）
      mention(name) {
        const raw = String(name || "").trim();
        if (!mask) return raw;
        const sid = ctx.nameMap ? ctx.nameMap.get(raw) : null;
        const n = sid != null ? scMaskForKey(String(sid), ctx) : scMaskForKey("mention:" + raw, ctx);
        return "群友" + n;
      },
    };

    if (mask) {
      const map = new Map();
      const add = (n, id) => {
        const nm = String(n || "").trim();
        if (!nm || id == null || String(id) === "0") return;
        if (!map.has(nm)) map.set(nm, String(id));
      };
      (S.items || []).forEach((m) => add(m.sender_name, m.sender_id));
      const gids = Array.from(new Set(items.map((m) => String(m.gid))));
      await Promise.all(gids.map(async (g) => {
        try {
          const d = await api(`/api/members?gid=${encodeURIComponent(g)}`);
          (d.items || []).forEach((u) => add(u.sender_name, u.sender_id));
        } catch (e) { /* 成员表拿不到就不解析，退回按名字分配号码 */ }
      }));
      ctx.nameMap = map;
      // 先按出场顺序给「真人消息」的发言人编号：卡片里从群友1 开始连续，
      // 之后正文里 @ 到的人再往后接（解析不到就按名字单独占号）
      items.forEach((m) => {
        const k = String(m.kind || "normal");
        if (k === "system" || k === "recall" || k === "redpacket") return;
        if (!m.sender_id) return;
        scMaskForKey(scKeyOf(m), ctx);
      });
    }

    const pageCss = await scPageCss();
    const card = el("div", "sc");
    // 主题变量：直接取 style.css 里默认（浅色）的 :root 块，写进卡片内联样式，
    // 这样 SVG 里（:root 变成 <svg>）变量照样能解析
    const rootBlock = /:root\s*\{([\s\S]*?)\}/.exec(pageCss || "");
    if (rootBlock) card.style.cssText = rootBlock[1].replace(/\s+/g, " ").trim();
    card.appendChild(scStyleTag(pageCss));      // 真·列表样式
    card.appendChild(scStyleTag(SHARE_CSS));    // 卡片外壳 + 静态覆盖

    const head = el("div", "sc-head");
    const multiGid = new Set(items.map((m) => String(m.gid))).size > 1;
    const gname = (gid) => {
      const g = (S.groups || []).find((x) => String(x.gid) === String(gid));
      return (g && (g.name || g.title)) || "";
    };
    head.appendChild(el("div", "sc-title", esc(multiGid ? "微博群聊" : (gname(items[0].gid) || "群聊"))));
    const dayTxt = (ts) => { const d = new Date(ts); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`; };
    const t0 = items[0].ts, t1 = items[items.length - 1].ts;
    const range = (dayKey(t0) === dayKey(t1))
      ? `${dayTxt(t0)} ${fmtTime(t0)} – ${fmtTime(t1)}`
      : `${dayTxt(t0)} ${fmtTime(t0)} – ${dayTxt(t1)} ${fmtTime(t1)}`;
    head.appendChild(el("div", "sc-sub", esc(`${range} · 共 ${items.length} 条`)));
    card.appendChild(head);

    // 平行列表：同一个 id + 同样的 show-* class，样式完全走 style.css
    const body = el("div", "sc-list");
    body.id = "msg-list";
    if (S.bubble !== false) body.classList.add("show-bubble");

    const byMid = new Map(items.map((m) => [String(m.mid), m]));
    SC_STATIC = true;
    try {
      let prevDay = null, curRun = null, lastReal = null, sysSince = false;
      const multiDay = new Set(items.map((m) => dayKey(m.ts))).size > 1;
      items.forEach((m) => {
        const k = dayKey(m.ts);
        if (multiDay && k !== prevDay) body.appendChild(daySepEl(m.ts));
        prevDay = k;
        if (isSysKind(m)) {
          body.appendChild(renderMsg(m, true, false));
          curRun = null; sysSince = true;
          return;
        }
        const first = !lastReal || !sameGroup(lastReal, m);
        if (first) { curRun = runEl(m); body.appendChild(curRun); }
        else if (sysSince || !curRun) { curRun = runEl(m, true); body.appendChild(curRun); }
        curRun.appendChild(renderMsg(m, first, false));
        lastReal = m; sysSince = false;
      });
    } finally {
      SC_STATIC = false;
    }

    scStaticTweaks(body);
    scStaticTimes(body, !!S.ptime);
    if (mask) {
      scMaskAvatars(body, byMid, ctx);
      body.querySelectorAll(".msg").forEach((node) => {
        const m = byMid.get(String(node.dataset.mid));
        if (m) scMaskNameNode(node, m, ctx);
        // 红包 / 撤回这类行把名字写在正文里（「柠 发了一个红包」），
        // 只处理 .m-name 会漏掉，整行再过一遍已知人名。
        if (m && (m.kind === "redpacket" || m.kind === "recall" || m.kind === "system")) {
          scMaskLooseText(node, ctx, [m.sender_name, m.recall_by]);
        }
      });
      body.querySelectorAll(".msg-system .sys-inner").forEach((node) => {
        scMaskLooseText(node, ctx, items.map((m) => m.sender_name));
      });
    }
    card.appendChild(body);

    const foot = el("div", "sc-foot");
    foot.appendChild(el("span", null, esc("微博群聊 · " + dayTxt(Date.now()) + " " + fmtTime(Date.now()))));
    foot.appendChild(el("span", null, esc(items.length + " 条消息")));
    card.appendChild(foot);
    return card;
  }

  // 所有 <img> 内联成 data URL：SVG 里没有 base URL，任何相对路径都会加载失败
  async function inlineShareImgs(card) {
    const imgs = Array.from(card.querySelectorAll("img"));
    await Promise.all(imgs.map(async (im) => {
      im.removeAttribute("loading");
      im.removeAttribute("srcset");
      const src = im.getAttribute("src") || "";
      if (!src) { im.remove(); return; }
      try {
        im.setAttribute("src", await scDataUrl(src));
        // 代理偶尔会回一段解不出来的字节：头像降级成首字母圆点，别留个空白圆
        if (im.classList.contains("sc-av")) await im.decode();
      } catch (e) {
        if (im.classList.contains("sc-av")) {          // 头像挂了 → 首字母圆点
          const d = el("div", "sc-av sc-av-init", esc(im.dataset.fb || "群"));
          if (im.dataset.fbc) d.style.background = im.dataset.fbc;
          im.replaceWith(d);
        } else {
          im.remove();
        }
      }
    }));
  }

  async function renderShareImage(items, mask) {
    const card = await buildShareCard(items, mask);
    let host = document.getElementById("sc-host");
    if (!host) {
      host = el("div", null);
      host.id = "sc-host";
      document.body.appendChild(host);
    }
    host.appendChild(card);
    try {
      await inlineShareImgs(card);
      // 等图片解码：加 8s 上限，任何一张图挂住都不能把出图卡死
      await Promise.race([
        Promise.all(Array.from(card.querySelectorAll("img"))
          .map((im) => (im.decode ? im.decode().catch(() => {}) : Promise.resolve()))),
        new Promise((r) => setTimeout(r, 8000)),
      ]);
      try { await document.fonts.ready; } catch (e) {}

      const W = SC_W;
      const H = Math.ceil(card.getBoundingClientRect().height);
      if (!H || H < 60) throw new Error("卡片高度异常");
      const scale = H <= 6000 ? 2 : (H <= 12000 ? 1.5 : 1);
      if (H * scale > 32700) throw new Error("选中的消息太多，长图超过浏览器上限，请分批分享");

      card.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");
      const xhtml = new XMLSerializer().serializeToString(card);
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`
        + `<foreignObject x="0" y="0" width="${W}" height="${H}">${xhtml}</foreignObject></svg>`;
      // 必须用 data: URL —— 实测这个 Edge 版本里 blob: URL 的 SVG 一律被当跨域，
      // drawImage 后 canvas 被污染、toBlob 直接抛 SecurityError（probe_taint.py 有对照）。
      const svgUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
      const im = new Image();
      im.src = svgUrl;
      await im.decode();
      const cv = document.createElement("canvas");
      cv.width = Math.round(W * scale);
      cv.height = Math.round(H * scale);
      const g = cv.getContext("2d");
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, cv.width, cv.height);
      g.setTransform(scale, 0, 0, scale, 0, 0);
      g.drawImage(im, 0, 0, W, H);
      const blob = await new Promise((res, rej) => cv.toBlob((b) => (b ? res(b) : rej(new Error("canvas 导出失败"))), "image/png"));
      return { blob, w: cv.width, h: cv.height };
    } finally {
      card.remove();
      if (host && !host.childNodes.length) host.remove();
    }
  }

  // ── 预览 / 下载 / 复制 ─────────────────────────────────────
  function shareFname() {
    const d = new Date();
    const p = (n) => (n < 10 ? "0" + n : "" + n);
    return `微博聊天_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}.png`;
  }
  function openShareModal(res, items) {
    if (SHARE.url) URL.revokeObjectURL(SHARE.url);
    SHARE.blob = res.blob;
    SHARE.fname = shareFname();
    SHARE.url = URL.createObjectURL(res.blob);
    const im = $("shm-img");
    im.src = SHARE.url;
    $("shm-title").textContent = `分享图片 · ${items.length} 条消息`;
    $("shm-info").textContent = `${res.w} × ${res.h} px · ${Math.max(1, Math.round(res.blob.size / 1024))} KB`;
    $("share-modal").classList.remove("hidden");
    $("shm-img").scrollIntoView({ block: "start" });
    $("share-modal").querySelector(".shm-stage").scrollTop = 0;
  }
  function closeShareModal() {
    $("share-modal").classList.add("hidden");
  }
  function shareDownload() {
    if (!SHARE.blob) return;
    const u = URL.createObjectURL(SHARE.blob);
    const a = document.createElement("a");
    a.href = u;
    a.download = SHARE.fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(u), 6000);
    toast("已保存：" + SHARE.fname);
  }
  async function shareCopy() {
    if (!SHARE.blob) return;
    try {
      if (!navigator.clipboard || !window.ClipboardItem) throw new Error("no clipboard");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": SHARE.blob })]);
      toast("已复制，可直接粘贴到聊天窗口");
    } catch (e) {
      toast("复制失败：请在图片上右键「复制图片」", 4200);
    }
  }
  async function shareGenerate() {
    if (SHARE.busy) return;
    const items = Array.from(SHARE.sel.values())
      .sort((a, b) => (a.ts - b.ts) || (String(a.mid) < String(b.mid) ? -1 : 1));
    if (!items.length) { toast("先勾选要分享的消息"); return; }
    // 生成是异步的（图片解码/字体/光栅化）：期间切群或退出选择后，预览不能再弹出来。
    const scope0 = (S.merge ? "m:" + (S.mergeGids || []).join(",") : "g:" + (S.current || ""));
    const gen0 = viewGen;
    SHARE.busy = true;
    updateShareBar();
    try {
      const res = await renderShareImage(items, $("share-mask").checked);
      const scope1 = (S.merge ? "m:" + (S.mergeGids || []).join(",") : "g:" + (S.current || ""));
      if (scope0 !== scope1 || gen0 !== viewGen || !SHARE.on) {
        toast("已切换群聊/视图，分享图没有弹出；需要的话请重新生成", 5200);
        return;
      }
      openShareModal(res, items);
    } catch (e) {
      console.error("[share]", e);
      toast("生成失败：" + (e && e.message ? e.message : e), 4600);
    } finally {
      SHARE.busy = false;
      updateShareBar();
    }
  }

  function bindShare() {
    const btn = $("btn-share");
    if (btn) btn.addEventListener("click", enterSharePick);
    const bar = $("share-bar");
    if (!bar) return;
    $("sb-all").addEventListener("click", pickVisible);
    $("sb-clear").addEventListener("click", () => {
      SHARE.sel.clear();
      listEl.querySelectorAll(".picked").forEach((n) => n.classList.remove("picked"));
      SHARE.anchor = null;
      updateShareBar();
    });
    $("sb-go").addEventListener("click", shareGenerate);
    $("sb-exit").addEventListener("click", () => exitSharePick());
    $("share-mask").addEventListener("change", (e) => {
      try { localStorage.setItem("wcd.sharem", e.target.checked ? "1" : "0"); } catch (err) {}
    });
    $("shm-close").addEventListener("click", closeShareModal);
    $("shm-back").addEventListener("click", closeShareModal);
    $("shm-dl").addEventListener("click", shareDownload);
    $("shm-copy").addEventListener("click", shareCopy);
    $("share-modal").addEventListener("click", (e) => {
      if (e.target === $("share-modal")) closeShareModal();   // 点遮罩关闭
    });

    // 挑选模式下，点消息只做勾选：捕获阶段截断，图片/链接/视频的点击一律不触发
    listEl.addEventListener("click", (e) => {
      if (!SHARE.on) return;
      const node = e.target.closest && e.target.closest(".msg, .msg-system");
      if (!node || !listEl.contains(node)) return;
      e.preventDefault();
      e.stopPropagation();
      togglePickNode(node, e.shiftKey);
    }, true);

    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (!$("share-modal").classList.contains("hidden")) {
        closeShareModal();
        e.stopPropagation();
        return;
      }
      if (SHARE.on) {
        exitSharePick();
        e.stopPropagation();
      }
    }, true);
  }

  // 调试钩子（沿用 __wcd 惯例）：直接渲染给定消息数组，方便验各种消息形态
  window.__wcd = window.__wcd || {};
  window.__wcd.share = {
    state: () => SHARE,
    card: (items, mask) => buildShareCard(items, mask),
    render: (items, mask) => renderShareImage(items, mask),
  };

  // 卡片/正文里的用户名、@提及：统一用 capture 点击（在卡片外层 <a> 和 .m-card 的 click 之前
  // 截住），打开微博个人主页。用 span + data 属性而非嵌套 <a>，避免卡片外层本身是 <a> 的非法嵌套。
  function bindUserLinkEvents() {
    const pick = (target) => target && target.closest
      ? target.closest(".c-user-link[data-profile-url], .mention[data-user]") : null;
    const open = (t) => {
      if (!t) return false;
      let u = String(t.dataset.profileUrl || "").trim();
      if (!u) {
        const name = String(t.dataset.user || "").trim();
        if (name) u = "https://weibo.com/n/" + encodeURIComponent(name);
      }
      if (!u) return false;
      try { window.open(shareHttpsUrl(u), "_blank", "noopener"); } catch (e) {}
      return true;
    };
    document.addEventListener("click", (e) => {
      if (typeof SHARE !== "undefined" && SHARE.on) return;   // 分享勾选模式优先
      const t = pick(e.target);
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      open(t);
    }, true);
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      if (typeof SHARE !== "undefined" && SHARE.on) return;
      const t = pick(e.target);
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      open(t);
    }, true);
  }
  bindUserLinkEvents();

  bindShare();

  bindGroupSettings();
  bindAbout();

  bindViewSettings();
  bindReadPos();

  bindComposer();

  // 重新拉一次 bootstrap（服务重启 / 监控群被别处改过）：保留当前阅读视图和草稿，
  // 只更新群表、已读水位和发送能力。旧标签页不能继续往已移除的群发消息。
  async function reloadBootstrap(opts) {
    let boot;
    try { boot = await api("/api/bootstrap"); } catch (e) { return false; }
    if (!boot || !Array.isArray(boot.groups)) return false;
    const prevInstance = S.instance || "";
    S.instance = boot.instance || S.instance || "";
    const prevGids = S.groups.map((g) => Number(g.gid)).join(",");
    applyFileSettings(boot.file_settings);
    applySpace(boot);
    S.groups = boot.groups;
    S.read = boot.read || S.read || {};
    S.owners = boot.owners || S.owners || {};
    S.admins = boot.admins || S.admins || {};
    S.guests = boot.guests || S.guests || {};
    S.aiConf = boot.ai || S.aiConf;
    // 换号（凭证变了）：先把当前输入冻结到旧账号名下，再替换发送身份。
    // 不冻结、只换 S.send 的话，下一页刷新会把 A 的私人草稿当作 B 的内容发出去。
    const prevCred = String((S.send || {}).cred || "");
    const nextCred = String((boot.send || {}).cred || "");
    const accountChanged = !!(prevCred && nextCred && prevCred !== nextCred);
    if (accountChanged) {
      historyPages.clear();
      clearTimeout(historyQuoteTimer); historyQuoteTimer = 0;
      CP.identityPending = true;
      cpDraftSaveTo(cpTargetGid(), prevCred);
      CP.skipSaveOnce = true;
    }
    S.send = boot.send || S.send;
    S.versionInfo = boot.version || S.versionInfo;
    if (boot.live !== undefined) { S.live = boot.live; setLive(boot.live); }
    const allGids = S.groups.map((g) => Number(g.gid));
    S.hiddenGids = new Set([...S.hiddenGids].filter((g) => allGids.includes(g)));
    // 合并范围跟着群表收缩；不足两个群时退出合并视图
    S.mergeGids = (S.mergeGids || []).filter((g) => allGids.includes(Number(g)));
    if (S.merge && S.mergeGids.length < 2) {
      S.merge = false;
      if (allGids.length) selectGroup(allGids[0], { reason: "config", force: true });
    }
    // 当前群被移除：切到第一个仍存在的群（保留草稿，不清输入）
    if (!S.merge && S.current && !allGids.includes(Number(S.current))) {
      if (allGids.length) selectGroup(allGids[0], { reason: "config" });
      else { S.current = null; listEl.innerHTML = '<div class="empty-state">当前账号没有可显示的监控群了</div>'; }
    }
    if (accountChanged) cpResetForIdentityChange();
    renderGroups(); updateChatHeader(); refreshComposer();
    CP.identityPending = false;
    if (accountChanged) {
      cpSetStatus("登录账号已变更：上一账号的草稿已保留，本页已清空输入并停止发送", "err");
      toast("登录账号已变更：旧账号的草稿已冻结（切回原账号可恢复），请确认当前身份后再发送", 9000);
    } else if ((prevInstance && boot.instance && prevInstance !== boot.instance)
        || (prevGids && prevGids !== allGids.join(","))) {
      toast("服务已重启，监控群/发送设置已更新（未发送的草稿已保留）", 7000);
    }
    return true;
  }

  // 换号时清掉属于旧账号的输入、引用、待核对状态与未开始的附件队列。
  // 草稿本身已经存进旧账号的键，不是"清空全部草稿"，切回旧账号还能恢复。
  function cpResetForIdentityChange() {
    const ta = $("cp-text");
    if (ta) { ta.value = ""; }
    CP.quote = null;
    CP.unconfirmed = null;
    CP.confirmResend = false;
    CP.favorite = null;
    if (CP.queue && CP.queue.length) {
      CP.queue.forEach((j) => {
        CP.batch.push({ name: String((j.file && j.file.name) || "文件"),
                        status: "fail", error: "登录账号已变更，未发送" });
      });
      CP.queue.length = 0;
    }
    cpCloseEmoji(); cpCloseTargetMenu();
    refreshQuoteBar(); cpResize(); cpSyncSendBtn();
  }

  async function boot() {
    try { S.accent = localStorage.getItem("wcd.accent") || ""; } catch (e) { S.accent = ""; }
    if (!/^#[0-9a-fA-F]{6}$/.test(S.accent)) S.accent = "";
    S.chatBg = readChatBg();
    try {
      const fv = parseInt(localStorage.getItem("wcd.msgfs") || "100", 10);
      S.msgFs = (Number.isFinite(fv) && fv >= 80 && fv <= 160) ? fv : 100;
    } catch (e) { S.msgFs = 100; }
    applyMsgFontSize(S.msgFs, { save: false, anchor: false });
    applyAccent(S.accent);
    applyTheme(S.theme);
    applyChatBackground();
    refreshNotifyBtn();
    refreshCompactBtn();
    refreshFollowBtn();
    refreshNoticeBtn();
    refreshPtimeBtn();
    refreshBubbleBtn();
    refreshAttitudeBtn();
    refreshNameColorBtn();
    applySidebar();
    bindTools();
    emojiSeedFromLS();                    // 先用本地缓存的映射兜底（秒出图标）
    await Promise.race([loadEmotions(), new Promise((r) => setTimeout(r, 3500))]);
    let boot;
    try { boot = await api("/api/bootstrap"); }
    catch (e) { document.body.innerHTML = '<div class="empty-state">后端未启动或数据库不可用</div>'; return; }
    applyFileSettings(boot.file_settings);
    applySpace(boot);
    S.groups = boot.groups || [];
    S.read = boot.read || {};
    S.owners = boot.owners || {};
    S.admins = boot.admins || {};
    S.guests = boot.guests || {};
    S.aiConf = boot.ai || null;
    S.send = boot.send || null;
    S.instance = boot.instance || "";
    S.versionInfo = boot.version || null;
    UP.data = updatePayload(boot.update) || null;
    S.live = boot.live;
    // 服务端阅读位置（数据目录 view_state.json）与 localStorage 合并：同一 key 取 ts 较新的。
    // 当前视图（wcd.gid）也以服务端 last_ts 较新者为准：桌面版被强杀时 localStorage 可能没落盘。
    const vs = (boot.view_state && typeof boot.view_state === "object" && !Array.isArray(boot.view_state))
      ? boot.view_state : null;
    if (vs) {
      S.viewStateRemote = true;
      const remotePos = (vs.posmap && typeof vs.posmap === "object" && !Array.isArray(vs.posmap))
        ? vs.posmap : vs;
      const localPos = readPosMap();
      const mergedPos = { ...localPos };
      for (const [k, v] of Object.entries(remotePos)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const old = mergedPos[k];
        if (!old || (Number(v.ts) || 0) >= (Number(old.ts) || 0)) mergedPos[k] = v;
      }
      writePosMap(mergedPos);
      bootPosMap = mergedPos;
      if (typeof vs.last === "string" && vs.last) {
        try {
          const rTs = Number(vs.last_ts) || 0;
          const lTs = Number(localStorage.getItem("wcd.gid_ts")) || 0;
          const curLast = localStorage.getItem("wcd.gid") || "";
          if (vs.last !== curLast && rTs > lTs) {
            localStorage.setItem("wcd.gid", vs.last);
            localStorage.setItem("wcd.gid_ts", String(rTs));
          }
        } catch (e) {}
      }
    } else {
      S.viewStateRemote = false;
    }
    // 合并视图：按群顺序分配配色（蓝 / 绿 / 紫 / 橙 / 粉 / 青）
    const MG_COLORS = ["#4f8cff", "#2fb37e", "#c17cf2", "#e8a33d", "#e0576f", "#2fb7c8"];
    S.mgc = {};
    S.groups.forEach((g, i) => { S.mgc[String(g.gid)] = MG_COLORS[i % MG_COLORS.length]; });
    // 视图级偏好校验：只保留仍被监控的群。
    //   • 左侧隐藏：新加的群默认显示（存的是隐藏集合，不是白名单）；
    //   • 合并选择：保留勾选顺序，去重、最多 4 个；不足 2 个时回落到全部群。
    const allGids = S.groups.map((g) => Number(g.gid));
    S.hiddenGids = new Set([...S.hiddenGids].filter((g) => allGids.includes(g)));
    if (!visibleGroups().length && S.groups.length) S.hiddenGids = new Set();
    const mgSeen = new Set();
    const mgSel = [];
    S.mergeGids.forEach((g) => {
      const gid = Number(g);
      if (allGids.includes(gid) && !mgSeen.has(gid) && mgSel.length < 4) {
        mgSeen.add(gid); mgSel.push(gid);
      }
    });
    S.mergeGids = mgSel.length >= 2 ? mgSel : allGids.slice(0, 4);
    loadGroupMetaFor(S.groups.map((g) => g.gid));
    renderGroups(); setLive(S.live);
    refreshComposer();
    connectWS();
    // 兜底校准：页面一直开着不动时，后台补抓可能把「水位之后」的空洞消息补进库，
    // 前端增量看不到；每分钟向服务端 COUNT 一次（只回数字，很便宜）
    setInterval(() => { if (!document.hidden) scheduleUnreadSync(0); }, 60000);
    // 群昵称/头衔：每 30s 重新过滤到期头衔并按 TTL 拉最新数据（服务端 30s/10min 缓存）
    loadGroupMetaFor(S.groups.map((g) => g.gid));
    setInterval(() => {
      if (!document.hidden) loadGroupMetaFor(S.merge ? S.mergeGids : [S.current]);
    }, 30000);
    // 静默读一次更新状态（后端 24 小时节流；失败静默，不影响本地功能）
    api("/api/update/check").then((r) => { if (r) upApply(r); }).catch(() => {});
    storageLoad().catch(() => {});
    // 空闲时预热画像列表：悬浮头像要立刻出卡片，不能让第一次 hover 去等接口往返
    const idlePf = window.requestIdleCallback || ((fn) => setTimeout(fn, 1200));
    idlePf(() => { loadProfiles().catch(() => {}); });
    const saved = localStorage.getItem("wcd.gid");
    const visGroups = visibleGroups();
    if (saved === "merge" && S.mergeGids.length >= 2) {
      selectMerge({ reason: "boot" });
    } else {
      // 上次看的群被隐藏了：回落到第一个仍显示的群
      const g = visGroups.find((x) => String(x.gid) === saved) || visGroups[0];
      if (g) selectGroup(g.gid);
      else {
        listEl.innerHTML = '<div class="empty-state empty-guide">'
          + '<b>还没有配置要展示的群</b>'
          + '<div class="empty-guide-steps">'
          + '1. 点左下角「监控群设置」，从已加入的群里勾选要监控的群并保存<br>'
          + '2. 重启 start.bat（Windows）或 start.command（macOS）（保存只改配置，不会自动重启服务）<br>'
          + '3. 如果还没有 Cookie：先双击项目里的 setup.bat（Windows）或 setup.command（macOS）完成首次配置<br>'
          + '4. 只想先看看界面：双击 demo.bat（Windows）或 demo.command（macOS），查看示例数据，不需要账号'
          + '</div>'
          + '<div class="empty-guide-actions">'
          + '<button type="button" class="primary-btn" data-open-settings>打开监控群设置</button>'
          + '</div>'
          + '<div class="empty-guide-tip">也可以手动把群号填进 config.json 的 watched_gids，然后停止原服务，重新运行 start.bat（Windows）或 start.command（macOS）。</div>'
          + '</div>';
      }
    }
    // 第一次打开：说明「新消息不自动滚动」这个不常见的默认设置，
    // 否则新用户会以为实时消息没到（右下角胶囊才是入口）。
    try {
      if (S.groups.length && !localStorage.getItem("wcd.seen")) {
        localStorage.setItem("wcd.seen", "1");
        setTimeout(() => toast("小提示：新消息不会自动滚动，右下角会出现「N 条新消息」，点它即可查看；右上角工具栏可调整显示方式。", 9000), 1500);
      }
    } catch (e) { /* 隐私模式下 localStorage 可能不可用 */ }
  }

  boot();
})();
