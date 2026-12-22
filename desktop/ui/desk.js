"use strict";
const $ = id => document.getElementById(id);
const call = (action, ids, account) => window.__TAURI__.core.invoke("desk", {action, ids, account});
let generation = 0, groups = [], selected = new Set(), accounts = [];
function view(id, message = "") {
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id;
  $("error").textContent = message;
  $("forget").disabled = id !== "welcome";
}
function setAccounts(list) {
  accounts = Array.isArray(list) ? list.filter(a => a && a.uid) : [];
  renderAccounts();
}
function renderAccounts() {
  const box = $("accounts"), list = $("accounts-list");
  if (!box || !list) return;
  list.replaceChildren();
  if (!accounts.length) {
    box.hidden = true;
    $("login").textContent = "微博扫码登录";
    return;
  }
  box.hidden = false;
  for (const a of accounts) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "acct-row";
    row.title = "切换到这个账号（" + (a.name || a.uid) + " · UID " + a.uid + "）";
    row.onclick = () => useAccount(a.uid);
    const name = document.createElement("span");
    name.textContent = a.name || ("UID " + a.uid);
    const meta = document.createElement("small");
    meta.textContent = "UID " + a.uid + (a.last ? " · 上次使用" : "");
    row.append(name, meta);
    list.append(row);
  }
  $("login").textContent = "添加账号（扫码登录）";
}
async function cancel(message = "") {
  ++generation;
  $("skip").hidden = true;
  groups = [];
  selected.clear();
  $("list").replaceChildren();
  $("account").textContent = "";
  view("busy");
  const r = await call("cancel").catch(() => ({}));
  if (r && Array.isArray(r.accounts)) setAccounts(r.accounts);
  renderAccounts();
  view("welcome", message);
}
function count() {
  $("enter").disabled = !selected.size;
  $("enter").textContent = selected.size ? "进入聊天 · 已选 " + selected.size + " 个群" : "请至少选择一个群";
}
function render() {
  const q = $("query").value.trim().toLowerCase();
  $("list").replaceChildren();
  for (const g of groups) {
    if (!(g.name + g.id).toLowerCase().includes(q)) continue;
    const row = document.createElement("label"), check = document.createElement("input");
    check.type = "checkbox";
    check.checked = selected.has(g.id);
    check.onchange = () => { if (check.checked) selected.add(g.id); else selected.delete(g.id); count(); };
    const title = document.createElement("span"), meta = document.createElement("small");
    title.textContent = g.name;
    meta.textContent = g.count ? g.count + " 人" : "";
    row.title = g.name + " · " + g.id;
    row.append(check, title, meta);
    $("list").append(row);
  }
  if (!$("list").childElementCount) $("list").textContent = groups.length ? "没有匹配的群聊" : "此账号暂未加入群聊。";
  count();
}
function choose(result, restoring) {
  groups = result.groups;
  const allowed = new Set(groups.map(g => g.id));
  const saved = result.saved || [];
  selected = new Set(saved.filter(id => allowed.has(id)));
  if (restoring && selected.size && selected.size === saved.length) return start("enter");
  $("account").textContent = result.name + " · " + groups.length + " 个群聊";
  $("query").value = "";
  render();
  const notice = result.notice || "";
  view("groups", [saved.length > selected.size ? "部分群聊已不可用，请确认要关注的群聊。" : "", notice].filter(Boolean).join(" "));
}
async function restore() {
  const seq = ++generation;
  view("busy");
  $("skip").hidden = false;
  try {
    const result = await call("restore");
    if (seq !== generation) return;
    $("skip").hidden = true;
    if (result && Array.isArray(result.accounts)) setAccounts(result.accounts);
    if (result.closed) { renderAccounts(); return view("welcome", result.message || result.notice || ""); }
    if (result.waiting) return cancel(result.notice || "");
    return choose(result, true);
  } catch (e) {
    if (seq === generation) await cancel(String(e));
  }
}
async function login() {
  const seq = ++generation;
  view("waiting");
  try {
    await call("login", null, accounts.length ? "new" : null);
    for (let n = 0; n < 180 && generation === seq; n++) {
      await new Promise(resolve => setTimeout(resolve, 1200));
      if (generation !== seq) return;
      const result = await call("poll");
      if (generation !== seq) return;
      if (result && Array.isArray(result.accounts)) setAccounts(result.accounts);
      if (result.closed) return cancel(result.message || result.notice || "");
      if (result.waiting) continue;
      return choose(result, false);
    }
    if (generation === seq) await cancel("登录等待超时，请重新扫码。");
  } catch (e) { if (generation === seq) await cancel(String(e)); }
}
async function useAccount(uid) {
  const seq = ++generation;
  $("progress").textContent = "正在切换账号";
  view("busy");
  $("skip").hidden = true;
  try {
    const result = await call("use", null, uid);
    if (seq !== generation) return;
    if (result && Array.isArray(result.accounts)) setAccounts(result.accounts);
    if (result.closed) { renderAccounts(); return view("welcome", result.message || result.notice || ""); }
    return choose(result, true);
  } catch (e) {
    if (seq === generation) { renderAccounts(); view("welcome", String(e)); }
  }
}
async function start(action) {
  $("progress").textContent = action === "demo" ? "正在准备示例群聊" : "正在打开聊天";
  view("busy");
  try { await call(action, [...selected]); }
  catch(e) { await cancel(String(e)); }
}
$("login").onclick = login;
$("raise").onclick = () => call("login").catch(e => cancel(String(e)));
$("demo").onclick = () => start("demo");
$("enter").onclick = () => start("enter");
$("skip").onclick = $("back").onclick = $("cancel").onclick = () => cancel();
$("query").oninput = render;
$("forget").onclick = async () => {
  if (!confirm("仅清除桌面版保存的微博登录状态（各账号的本地聊天记录保留）。确定继续？")) return;
  $("forget").disabled = true;
  $("info").textContent = "";
  try {
    const r = await call("forget");
    if (!r || !Array.isArray(r.accounts) || r.accounts.length) throw new Error("清除登录状态未完成，请重试。");
    setAccounts(r.accounts);
    renderAccounts();
    $("info").textContent = "已清除，请重新扫码";
  } catch(e) {
    // 后端可能已清空账号清单但部分被占用目录没删掉：重新读取真实账号列表，绝不显示虚假的「已清除」。
    try {
      const r = await call("cancel");
      if (r && Array.isArray(r.accounts)) { setAccounts(r.accounts); renderAccounts(); }
    } catch (_) {}
    $("error").textContent = String(e);
  }
  finally { $("forget").disabled = false; }
};
if (window.DESK_OFFLINE) {
  $("login").hidden = true;
  $("forget").hidden = true;
  start("demo");
} else restore();
