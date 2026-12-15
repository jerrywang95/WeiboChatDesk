"use strict";
const $ = id => document.getElementById(id);
const call = (action, ids) => window.__TAURI__.core.invoke("desk", {action, ids});
let generation = 0, groups = [], selected = new Set();
function view(id, message = "") {
  for (const section of document.querySelectorAll("section")) section.hidden = section.id !== id;
  $("error").textContent = message;
  $("forget").disabled = id !== "welcome";
}
async function cancel(message = "") {
  ++generation;
  view("busy");
  await call("cancel").catch(() => {});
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
async function login() {
  const seq = ++generation;
  view("waiting");
  try {
    await call("login");
    for (let n = 0; n < 180 && generation === seq; n++) {
      await new Promise(resolve => setTimeout(resolve, 1200));
      if (generation !== seq) return;
      const result = await call("poll");
      if (generation !== seq) return;
      if (result.closed) return cancel();
      if (result.waiting) continue;
      groups = result.groups;
      selected = new Set(groups.filter(g => g.selected).map(g => g.id));
      $("account").textContent = result.name + " · " + groups.length + " 个群聊";
      $("query").value = "";
      render();
      view("groups");
      return;
    }
    if (generation === seq) await cancel("登录等待超时，请重新扫码。");
  } catch (e) { if (generation === seq) await cancel(String(e)); }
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
$("back").onclick = $("cancel").onclick = () => cancel();
$("query").oninput = render;
$("forget").onclick = async () => {
  if (!confirm("仅清除桌面版的微博登录状态，保留本地聊天记录。确定继续？")) return;
  $("forget").disabled = true;
  try { await call("forget"); $("info").textContent = "已清除，请重新扫码"; }
  catch(e) { $("error").textContent = String(e); }
  finally { $("forget").disabled = false; }
};
if (window.DESK_OFFLINE) {
  $("login").hidden = true;
  $("forget").hidden = true;
  start("demo");
}
