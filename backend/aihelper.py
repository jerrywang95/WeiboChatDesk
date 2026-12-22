# -*- coding: utf-8 -*-
"""AI 解读：把选中的群聊文本 + 上下文交给大模型解释（OpenAI 兼容接口，流式）。

设计：
- 无状态：前端每次提交完整的会话材料（context / selection / mode / turns），
  后端负责拼 prompt 并转发流式响应（SSE，每行一个 JSON：{"delta"} / {"reasoning"} / {"error"} / {"done"}）。
- key 解析顺序：config.ai.api_key → 环境变量 ai.api_key_env → ai.api_key_file（.env 风格文件）。
- 上下文与追问都做长度裁剪，防止把账单打爆。
"""
from __future__ import annotations

import ipaddress
import json
import logging
import os
import time
from pathlib import Path
from urllib.parse import urlsplit

from . import settings

log = logging.getLogger("weibochatdesk.ai")

SYSTEM_PROMPT = """你是微博群聊记录的解读者。用户会给你一段群聊的上下文，其中标有 ◆ 的是需要解读的消息。

要求：
- 面向"没跟上这段讨论"的读者：先用一句话说清这段在聊什么；然后把其中不容易懂的东西逐个解释——网络黑话、缩写、行话、专业名词、梗、隐晦的指代、反讽语气；最后说明发这句话的人想表达什么（如能从上下文判断）。
- 只依据给出的上下文和常识推断。上下文不足以确定时，直接说"仅从上下文看不出来"，绝不编造人名、数字、事实、出处。
- 简洁中文、直给答案，不要客套话，不要复述原文。默认 400 字以内；用户追问时按问题展开。
- 如果被解读内容涉及多轮讨论，先理清这几个人各自的观点和关系，再解释具体词句。"""


def url_origin(value: str) -> str:
    """服务来源：scheme + 小写 host + 有效端口；路径 / 查询参数不影响来源。"""
    try:
        u = urlsplit(str(value or "").strip())
        scheme = (u.scheme or "").lower()
        host = (u.hostname or "").lower()
        if scheme not in ("http", "https") or not host:
            return ""
        port = u.port or (443 if scheme == "https" else 80)
        return f"{scheme}://{host}:{int(port)}"
    except Exception:
        return ""


def host_is_local(host: str) -> bool:
    h = str(host or "").strip().lower().strip("[]")
    if not h:
        return False
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def validate_base_url(raw) -> str:
    s = str(raw or "").strip()
    if not s:
        raise ValueError("服务地址（Base URL）不能为空。")
    if len(s) > 500:
        raise ValueError("服务地址（Base URL）过长（最多 500 个字符）。")
    if any(ch.isspace() or ord(ch) < 32 for ch in s):
        raise ValueError("服务地址（Base URL）不能包含空白或换行。")
    try:
        u = urlsplit(s)
    except Exception as e:
        raise ValueError("服务地址（Base URL）格式无效。") from e
    if (u.scheme or "").lower() not in ("http", "https") or not u.hostname:
        raise ValueError("服务地址（Base URL）必须以 http:// 或 https:// 开头并包含主机名。")
    if u.username or u.password:
        raise ValueError("服务地址（Base URL）不能包含用户名或密码。")
    if u.query or u.fragment:
        raise ValueError("服务地址（Base URL）不能包含查询参数或 # 片段。")
    try:
        _ = u.port
    except ValueError as e:
        raise ValueError("服务地址（Base URL）端口无效。") from e
    if u.scheme.lower() == "http" and not host_is_local(u.hostname):
        raise ValueError("出于安全考虑，禁止使用非本机的明文 HTTP 服务地址；请改用 https:// 或 localhost / 127.0.0.1 / [::1]。")
    return s.rstrip("/")


def _raw_key_info(ai: dict, field: str, env_name: str) -> tuple[str, str]:
    literal = str(ai.get(field) or "").strip()
    if literal:
        return literal, "config"
    env = (os.environ.get(env_name) or "").strip() if env_name else ""
    if env:
        return env, "env"
    fkey = ""
    path = str(ai.get("api_key_file") or "").strip()
    if path and env_name:
        try:
            for line in Path(path).read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, _, v = line.partition("=")
                if k.strip() == env_name:
                    fkey = v.strip().strip('"').strip("'")
                    if fkey:
                        break
        except Exception as e:
            log.debug("api_key_file read: %s", e)
    if fkey:
        return fkey, "file"
    return "", "none"


def ai_config() -> dict:
    """合并默认值 + config.json 的 ai 段，解析出可用的 api_key（并按服务来源隔离）。"""
    cfg = settings.get()
    raw = cfg.get("ai")
    got = dict(raw) if isinstance(raw, dict) else {}
    ai = dict((settings.DEFAULTS.get("ai") or {}))
    ai.update({k: v for k, v in got.items() if v is not None})
    base = str(ai.get("base_url") or "").strip().rstrip("/")
    origin = url_origin(base)
    insecure = False
    try:
        u = urlsplit(base)
        insecure = u.scheme.lower() == "http" and not host_is_local(u.hostname or "")
    except Exception:
        insecure = True
    env_name = str(ai.get("api_key_env") or "").strip()
    raw_key, raw_source = _raw_key_info(ai, "api_key", env_name)
    bound_present = "api_key_origin" in got
    bound = got.get("api_key_origin") if bound_present else None
    if bound_present:
        origin_ok = isinstance(bound, str) and bool(bound) and bound == origin
    else:
        # 旧配置没有绑定字段：把旧密钥视为绑定在当前 base_url 的来源上。
        origin_ok = bool(origin)
    allowed = bool(origin_ok and origin and not insecure)
    if allowed:
        key, key_source = raw_key, raw_source
        key_blocked = False
        blocked_reason = ""
    else:
        key, key_source = "", "none"
        explicit_empty = bound_present and bound == ""
        key_blocked = bool(raw_key or explicit_empty)
        if insecure and key_blocked:
            blocked_reason = "insecure_http"
        elif explicit_empty:
            blocked_reason = "key_reentry_required"
        elif raw_key:
            blocked_reason = "origin_changed"
        else:
            blocked_reason = ""
    ai["base_url"] = base
    ai["api_key"] = key
    ai["api_key_source"] = key_source
    ai["key_blocked"] = key_blocked
    ai["key_blocked_reason"] = blocked_reason
    ai["base_origin"] = origin
    ai["key_origin"] = str(bound or "") if bound_present else ""
    ai["configured"] = bool(ai.get("enabled", True) and key and base and ai.get("model"))
    # Tavily（联网查证）：ai.tavily_api_key → 环境变量 TAVILY_API_KEY → 同 api_key_file 里找
    tkey, tsource = _raw_key_info(ai, "tavily_api_key", "TAVILY_API_KEY")
    ai["tavily_key"] = tkey
    ai["tavily_source"] = tsource
    return ai


# ── prompt 组装 ──────────────────────────────────────────────

def _clip(s, n: int) -> str:
    s = str(s or "").strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def _context_block(payload: dict) -> str:
    ctx = payload.get("context") if isinstance(payload.get("context"), list) else []
    entries: list[tuple[bool, str]] = []
    for m in ctx[:48]:
        if not isinstance(m, dict):
            continue
        text = _clip(m.get("text"), 800)
        if not text and not m.get("mark"):
            continue
        mark = "◆ " if m.get("mark") else "  "
        sender = _clip(m.get("sender") or "?", 24)
        group = _clip(m.get("group"), 20)
        prefix = f"[{group}] " if group else ""
        entries.append((bool(m.get("mark")), f"{mark}{prefix}{sender}：{text}"))
    # 超长时从「最早的普通消息」开始丢，但 ◆ 标记的目标消息和最新消息必须保留。
    # 旧实现一旦超限就 lines=[] 全部清空，长上下文里目标消息直接消失。
    total = sum(len(line) + 1 for _mk, line in entries)
    limit = 11000
    kept: list[str] = []
    for mk, line in entries:
        if total > limit and not mk:
            total -= len(line) + 1
            continue
        kept.append(line)
    return "【群聊上下文】（◆ 为需要解读的消息，按时间先后排列）\n" + "\n".join(kept)


def _first_question(payload: dict) -> str:
    sel = _clip(payload.get("selection"), 2000)
    mode = str(payload.get("mode") or "explain")
    if mode == "whole":
        ask = "请解读 ◆ 标记的这条消息（含其中引用/转述的内容）：它是什么意思、有没有黑话或梗。"
    else:
        ask = "请解读 ◆ 标记的消息。"
    if sel:
        ask += f"\n我划选关注的具体文字是：「{sel}」——优先解释这部分。"
    return ask


def build_messages(payload: dict, search_block: str = "") -> list[dict]:
    """payload → OpenAI messages。turns=[{q,a}]，最后一个 q 是本次新问题。

    search_block：联网检索到的参考资料块（可选），拼进首条用户消息。
    """
    msgs = [{"role": "system", "content": SYSTEM_PROMPT}]
    turns = payload.get("turns")
    turns = turns if isinstance(turns, list) else []
    cmark = _context_block(payload)
    first = True
    sent = 0
    turns = [t for t in turns if isinstance(t, dict)]
    # 取「最近」十轮：旧实现 turns[:10] 在超过 10 轮后把最新一轮（也就是这次
    # 真正要问的问题）丢掉，第 11 问根本没有送进模型。
    for t in turns[-10:]:
        q = _clip(t.get("q"), 1500)
        if not q and not first:
            continue
        if first:
            q = (cmark + ("\n\n" + search_block if search_block else "") + "\n\n" + (q or _first_question(payload)))
            first = False
        else:
            q = "追问：" + q if q else ""
        if q:
            msgs.append({"role": "user", "content": q})
            sent += 1
        a = _clip(t.get("a"), 6000)
        if a:
            msgs.append({"role": "assistant", "content": a})
    if not sent:
        msgs.append({"role": "user", "content": cmark + "\n\n" + _first_question(payload)})
    return msgs


# ── 联网检索（Tavily，可选：payload.web=true 时启用）────────────

SEARCH_SYSTEM_HINT = ("【联网检索参考】以下是刚检索到的网络资料（可能包含较新的信息）。"
                      "回答时优先利用它们补充上下文之外的事实；引用资料时在句末标注 [1] [2] 对应序号。")

_QUERY_PROMPT = """你是检索助手。根据下面这段群聊解读请求，写出**一条**最值得联网检索的搜索词。

规则：
- 只输出搜索词本身（中文不超过 30 字，或英文不超过 12 个词），不要引号、不要解释。
- 搜这个词是为了帮用户看懂：新出现的名词/产品/事件、可能过时的信息、需要事实核对的点。
- 如果问题完全不需要外部信息（纯黑话梗解释、纯上下文推断），只输出 NONE。
"""


def _fallback_query(payload: dict) -> str:
    sel = _clip(payload.get("selection"), 60)
    if sel:
        return sel.replace("\n", " ").strip()
    for m in (payload.get("context") or []):
        if isinstance(m, dict) and m.get("mark"):
            t = _clip(m.get("text"), 80).replace("\n", " ")
            if t:
                return t.strip()
    turns = payload.get("turns") or []
    if turns and isinstance(turns[-1], dict):
        q = _clip(turns[-1].get("q"), 80)
        if q and "请解读" not in q:
            return q.replace("\n", " ").strip()
    return ""


# ── 通用：AI 相关 POST + 网络级自动重试 ──────────────────────

NET_RETRY_ATTEMPTS = 3
TAVILY_SEARCH_URL = "https://api.tavily.com/search"


def _ai_proxies(ai: dict):
    px = str(ai.get("http_proxy") or "").strip()
    return {"http": px, "https": px} if px else None


def _post_ai(url, json_body, headers, timeout, stream=False,
             attempts=NET_RETRY_ATTEMPTS, proxies=None):
    """POST 请求 + 网络级重试（SSL EOF / 连接重置 / 超时 / 5xx / 429）。

    代理/线路抖动偶发（实测 FlClash 节点偶掐 TLS），单次失败就暴露给用户很难看，
    这里统一退避重试 0.8s/1.6s。stream=True 时只保证"拿到响应头"（含重试），
    响应体在调用方迭代时不重试。
    """
    import requests

    last = None
    for i in range(max(1, attempts)):
        try:
            r = requests.post(url, json=json_body, headers=headers, timeout=timeout,
                              verify=settings.tls_verify(), stream=stream, proxies=proxies,
                              allow_redirects=False)
            if 300 <= r.status_code < 400:
                # 不跟随重定向：Authorization: Bearer 是同域换路径也会带上的头，
                # 一旦被转给第三方就等于把 key 送出去。
                try:
                    r.close()
                except Exception:
                    pass
                raise requests.exceptions.HTTPError(
                    f"HTTP {r.status_code} (redirect refused)", response=r)
            if r.status_code >= 500 or r.status_code == 429:
                try:
                    r.close()
                except Exception:
                    pass
                raise requests.exceptions.HTTPError(f"HTTP {r.status_code}", response=r)
            if not stream:
                r.raise_for_status()
            return r
        except Exception as e:
            last = e
            if isinstance(e, requests.exceptions.HTTPError) and e.response is not None \
                    and e.response.status_code < 500 and e.response.status_code != 429:
                raise                      # 4xx（key 错等）不重试
            if i < attempts - 1:
                log.debug("post retry %d/%d: %s", i + 1, attempts, str(e)[:120])
                time.sleep(0.8 * (2 ** i))
                continue
            raise
    raise last


def _net_err_msg(e, action: str = "联网检索") -> str:
    import requests

    net = isinstance(e, (requests.exceptions.SSLError, requests.exceptions.ConnectionError,
                         requests.exceptions.Timeout))
    if not net and isinstance(e, requests.exceptions.HTTPError) and e.response is not None:
        st = e.response.status_code
        if st >= 500 or st == 429:
            return (f"{action}失败：服务端暂时不可用（HTTP {st}，已自动重试 {NET_RETRY_ATTEMPTS} 次）。"
                    f"稍后重试即可；持续失败可检查代理节点。")
    if net:
        return (f"{action}失败：网络连接异常（已自动重试 {NET_RETRY_ATTEMPTS} 次）。"
                f"请确认代理/网络正常（FlClash 是否在运行），或在 config.json 的 ai.http_proxy 指定代理。"
                f"原始错误：{str(e)[:110]}")
    return f"{action}失败：{str(e)[:160]}"


def plan_search_query(payload: dict) -> str:
    """让模型给出一个搜索词。返回 '__NONE__'=不需要联网；''=规划失败；其余=查询词。"""
    import requests

    ai = ai_config()
    marked = ""
    for m in (payload.get("context") or []):
        if isinstance(m, dict) and m.get("mark"):
            marked = _clip(m.get("text"), 300)
            break
    turns = payload.get("turns") or []
    q0 = ""
    if turns and isinstance(turns[-1], dict):
        q0 = _clip(turns[-1].get("q"), 400)
    user = (_QUERY_PROMPT +
            "\n【用户问题】" + (q0 or "(无，按下面被解读内容自行判断)") +
            "\n【被解读消息】" + (marked or "(无)") +
            "\n【用户划选的文字】" + (_clip(payload.get("selection"), 200) or "(无)"))
    try:
        r = _post_ai(str(ai["base_url"]).rstrip("/") + "/chat/completions",
                     {"model": ai["model"],
                      "messages": [{"role": "user", "content": user}],
                      "max_tokens": 60, "temperature": 0, "stream": False},
                     {"Authorization": "Bearer " + ai["api_key"],
                      "Content-Type": "application/json"},
                     timeout=30, attempts=2, proxies=_ai_proxies(ai))
        txt = ((r.json().get("choices") or [{}])[0].get("message") or {}).get("content") or ""
        txt = txt.strip().strip('"').strip("“”").splitlines()[0].strip() if txt.strip() else ""
        if not txt:
            return ""
        if "NONE" in txt.upper() and len(txt) <= 12:
            return "__NONE__"
        return txt[:80]
    except Exception as e:
        log.debug("plan_search_query: %s", e)
        return ""


def tavily_search(query: str, max_results: int = 5) -> dict:
    """调用 Tavily 搜索，返回 {query, results:[{title,url,snippet}]}。"""
    import requests

    ai = ai_config()
    key = ai.get("tavily_key") or ""
    if not key:
        raise RuntimeError("未配置 Tavily API key")
    r = _post_ai(TAVILY_SEARCH_URL,
                 {"query": query, "max_results": max_results,
                  "search_depth": "basic", "include_answer": False},
                 {"Authorization": "Bearer " + key,
                  "Content-Type": "application/json"},
                 timeout=25, proxies=_ai_proxies(ai))
    d = r.json()
    out = []
    for it in (d.get("results") or [])[:max_results]:
        out.append({"title": _clip(it.get("title"), 150),
                    "url": str(it.get("url") or "")[:300],
                    "snippet": _clip(it.get("content"), 300)})
    return {"query": query, "results": out}


def _search_block(sr: dict) -> str:
    lines = [SEARCH_SYSTEM_HINT, f"检索词：{sr.get('query')}"]
    for i, it in enumerate(sr.get("results") or [], 1):
        lines.append(f"[{i}] {it.get('title')} — {it.get('url')}\n    {it.get('snippet')}")
    return "\n".join(lines)


def stream_explain(payload: dict):
    """同步生成器（Starlette 会在线程池里迭代）：产出 SSE 文本行。"""
    import requests  # 延迟导入，便于测试

    def _sse(obj) -> str:
        return "data: " + json.dumps(obj, ensure_ascii=False) + "\n\n"

    ai = ai_config()
    if not ai.get("configured"):
        msg = ("AI 服务地址是不安全的明文 HTTP，已禁止发送 API Key；请改用 HTTPS 或本机地址（localhost / 127.0.0.1 / [::1]）。"
               if ai.get("key_blocked_reason") == "insecure_http" else
               ("AI 服务地址已变更，原 API Key 已停用；请在 设置 → AI 与人物 重新填写 API Key 或勾选重新绑定后再试。"
                if ai.get("key_blocked") else
                "未配置 AI 服务：请在 config.json 的 ai 段填写 api_key（或设置对应环境变量）"))
        yield _sse({"error": msg})
        return
    # 联网查证（payload.web=true 且配置了 Tavily）：先规划检索词 → 搜索 → 参考资料拼进上下文
    msgs = None
    if payload.get("web"):
        if not ai.get("tavily_key"):
            yield _sse({"search_error": "未配置 Tavily API key（config.ai.tavily_api_key / 环境变量 TAVILY_API_KEY）"})
        else:
            q = ""
            try:
                q = plan_search_query(payload)
            except Exception as e:
                log.debug("plan search: %s", e)
            if q == "__NONE__":
                msgs = build_messages(payload)          # 模型判断纯上下文可解，无需联网
                yield _sse({"search": None})
            else:
                if not q:
                    q = _fallback_query(payload)
                if q:
                    try:
                        sr = tavily_search(q)
                        yield _sse({"search": sr})
                        msgs = build_messages(payload, _search_block(sr))
                    except Exception as e:
                        log.warning("tavily search: %s", e)
                        yield _sse({"search_error": _net_err_msg(e)})
                        msgs = build_messages(payload)
                else:
                    msgs = build_messages(payload)
    if msgs is None:
        msgs = build_messages(payload)
    url = str(ai["base_url"]).rstrip("/") + "/chat/completions"
    body = {
        "model": ai["model"],
        "messages": msgs,
        "stream": True,
        "max_tokens": int(ai.get("max_tokens") or 2000),
        "temperature": 0.6,
    }
    try:
        r = _post_ai(url, body,
                     {"Authorization": "Bearer " + ai["api_key"],
                      "Content-Type": "application/json"},
                     timeout=(15, 180), stream=True, proxies=_ai_proxies(ai))
        if r.status_code != 200:
            detail = ""
            try:
                detail = r.text[:300]
            except Exception:
                pass
            yield _sse({"error": f"上游接口 {r.status_code}：{detail}"})
            return
        reason_pinged = False
        for raw in r.iter_lines(decode_unicode=False):
            if not raw:
                continue
            line = raw.decode("utf-8", "ignore").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                d = json.loads(data)
            except Exception:
                continue
            ch = (d.get("choices") or [{}])[0]
            delta = ch.get("delta") or {}
            if delta.get("reasoning_content") and not reason_pinged:
                reason_pinged = True
                yield _sse({"reasoning": True})
            if delta.get("content"):
                yield _sse({"delta": delta["content"]})
        yield _sse({"done": True})
    except Exception as e:
        log.warning("explain stream: %s", e)
        yield _sse({"error": _net_err_msg(e, "AI 请求")})
