# -*- coding: utf-8 -*-
"""微博群聊「引用回复」文本解析。

格式：
    「被引用消息」- - - - -（分隔行）实际发言
    多级嵌套：外层 「 包裹整个被引用消息（其内部再含自己的「」+分隔行结构）。
    作者前缀：@某人的屏幕名:<他当时说的话>  —— 出现在某层的开头时，表示该层
    消息的作者是某人（展示时剥离前缀并作为作者标签）。

解析原则（与既有项目文档一致）：
    从外到内逐层解析，每层“分隔行之后”是该层发送者的话。
    最外层（本消息）的 own 即当前发送者的实际发言——这部分必须准确。
"""
from __future__ import annotations

import re
import json
from urllib.parse import urlparse

# 分隔行：整行由 >=3 个连字符（可含空格）组成
_SEP_LINE = re.compile(r"^\s*[-–—](\s*[-–—]){2,}\s*$")
# 作者前缀：@名字:  或  @名字：
_AUTHOR_PREFIX = re.compile(r"^@([^\s:：@]{1,30})[:：]\s*")
# 匹配开头到第一个分隔行（含其后换行）
_TOP_SEP = re.compile(r"\r?\n?\s*[-–—](\s*[-–—]){2,}\s*\r?\n?", re.M)

_native = None
MAX_DEPTH = 8


def _match_bracket(text: str) -> int:
    """若 text 以「开头，返回与之匹配的」的位置；否则 -1。"""
    if not text.startswith("「"):
        return -1
    depth = 0
    for i, ch in enumerate(text):
        if ch == "「":
            depth += 1
        elif ch == "」":
            depth -= 1
            if depth == 0:
                return i
    return -1


def _split_first_sep(text: str):
    """把 text 在第一个分隔行处切为 (前段, 后段)。找不到返回 (text, None)。"""
    m = _TOP_SEP.search(text)
    if not m:
        return text, None
    return text[: m.start()], text[m.end():]


def _strip_author(text: str):
    """剥离 @某人: 作者前缀。返回 (author, rest)。"""
    m = _AUTHOR_PREFIX.match(text)
    if m:
        return m.group(1), text[m.end():]
    return "", text


def _parse_level(text: str, depth: int):
    """解析“一层被引用的消息”。返回 {text, author, quote} 或 None。

    一层消息的文本 = [@作者:]「更内层」\n分隔\n该层发言
                     或 [@作者:]该层发言（无内层）
    """
    if depth > MAX_DEPTH:
        return {"text": text.strip(), "author": "", "quote": None}

    text = text.strip("\r\n")
    author, body = _strip_author(text.strip())
    body = body.lstrip()

    if body.startswith("「"):
        close = _match_bracket(body)
        if close >= 0:
            inner = body[1:close]
            rest = body[close + 1:]
            head, tail = _split_first_sep(rest)
            if tail is not None:
                own = tail.strip("\r\n").strip()
                nested = _parse_level(inner, depth + 1)
                if own:
                    # 该层自己又有发言：显示为 text=own + 内层引用
                    return {"text": own, "author": author, "quote": nested}
                # 无自己发言，纯转载内层
                return nested
            # 「」之后无分隔行
            rest_clean = rest.strip()
            if not rest_clean:
                # 纯引用（无回复）
                return _parse_level(inner, depth + 1)
            # 「」后跟普通文字（少见）：文本 = inner + 后文
            nested = _parse_level(inner, depth + 1)
            return {"text": rest_clean, "author": author, "quote": nested}
    # 无内层
    return {"text": body.strip(), "author": author, "quote": None}


def parse_message_text(text: str) -> dict:
    """解析一条消息文本。

    返回:
        {"own": 当前发送者的实际发言, "quote": 被引用消息链 | None}
        quote 结构: {"text": 被引用者的话, "author": 作者名或"", "quote": 更内层...}
    """
    if not text or not text.lstrip().startswith("「"):
        return {"own": text or "", "quote": None}

    if _native is not None:
        return json.loads(_native.parse_quote(text))
    t = text.lstrip()
    close = _match_bracket(t)
    if close < 0:
        # 括号不闭合（可能被截断）——按分隔行退化解析
        head, tail = _split_first_sep(t)
        if tail is not None and tail.strip():
            return {"own": tail.strip("\r\n").strip(),
                    "quote": _parse_level(head, 1)}
        return {"own": text, "quote": None}

    inner = t[1:close]
    rest = t[close + 1:]
    head, tail = _split_first_sep(rest)
    if tail is None:
        rest_clean = rest.strip()
        if not rest_clean:
            # 本消息整条都是引用（无自己的发言）
            return {"own": "", "quote": _parse_level(inner, 1)}
        # 「」之后紧跟文字且无分隔行 → 视为“引用 + 紧跟发言”
        return {"own": rest_clean, "quote": _parse_level(inner, 1)}

    own = tail.strip("\r\n").strip()
    return {"own": own, "quote": _parse_level(inner, 1)}


# ── 便捷渲染辅助（给未来导出/摘要用）────────────────────────


def flatten_quote(quote: dict | None) -> list[dict]:
    """把引用链摊平成列表 [最内层...最外层]，供导出用途。"""
    out = []
    while quote:
        out.append({"text": quote.get("text", ""), "author": quote.get("author", "")})
        quote = quote.get("quote")
    return out


# ── 反向：生成「引用回复」文本（parse_message_text 的逆向）────────────
# 网页版聊天的引用回复是**纯文本**，没有独立的 mid / reply 字段：
#     「被引用消息」\n- - - - - - - - - - - - - - -\n@原作者 实际发言
# 被引用消息本身如果也是引用消息，就把它的整段原文（含自己的「」+ 分隔行）
# 原样放进这一层的「」里 —— 天然形成嵌套。
#
# 实测口径（真实群聊 3 万条引用）：
#   * 分隔行固定 15 个连字符、每个之间一个空格，共 29 字符；平台只认这种形态。
#   * 被引用的媒体消息只复制类型名：图片 / 视频 / 语音 / 文件 / 动画表情 / 红包；
#     分享卡片复制「微博」或「链接」。
#   * 回复别人的消息时客户端会自动在正文前加「@原作者 」（引自己的消息不加）。
QUOTE_SEP = "- " * 14 + "-"

# 媒体类型 → 引用里的类型名（与前端 Q_MEDIA_ICON 同一套词）
_QUOTE_MEDIA_KIND = {
    "image": "图片",
    "voice": "语音",
    "file": "文件",
    "video": "视频",
    "redpacket": "红包",
}


def _card_is_weibo(card: dict) -> bool:
    """分享卡片是不是微博卡片（引用里显示「微博」而不是「链接」）。"""
    if str(card.get("kind") or "") == "weibo":
        return True
    try:
        host = (urlparse(str(card.get("url") or "")).hostname or "").lower()
    except Exception:
        return False
    return host in ("weibo.com", "weibo.cn") or host.endswith(".weibo.com") \
        or host.endswith(".weibo.cn")


def quote_source(message: dict) -> str:
    """一条消息「被引用时」应该呈现的文本。

    普通文字消息取原始全文（含它自己的引用结构 → 嵌套引用）。
    媒体/卡片只取类型名（平台不复制媒体本体，见模块头的实测口径）。
    系统消息、撤回通知不能引用（抛 ValueError）。
    """
    kind = str(message.get("kind") or "normal")
    if kind in ("system", "recall"):
        raise ValueError("系统消息或撤回通知不能引用")
    if kind == "redpacket":
        return "红包"
    # 动画表情在 store 里可能被归成 minicard（media_type=15），要先按媒体类型判断
    try:
        mtype = int(message.get("media_type") or 0)
    except Exception:
        mtype = 0
    if mtype == 15:
        return "动画表情"
    placeholder = _QUOTE_MEDIA_KIND.get(kind)
    if placeholder:
        return placeholder
    if kind in ("card", "minicard"):
        cards = message.get("cards") or []
        card = cards[0] if cards and isinstance(cards[0], dict) else {}
        return "微博" if _card_is_weibo(card) else "链接"
    text = str(message.get("text") or "")
    if not text.strip() and message.get("images"):
        return "图片"
    return text


def build_quote_text(quoted: str, own: str, author: str = "") -> str:
    """把 (被引用消息, 本次发言, 原作者) 拼成平台的引用回复文本。

    author 非空时会在发言前加「@author 」（平台客户端的默认行为）；
    发言本身已经以同一个 @ 开头时不重复添加。
    """
    q = str(quoted or "").strip()
    body = str(own or "").strip()
    if _native is not None:
        return _native.compose_quote(q, body, str(author or ""))
    if not q:
        raise ValueError("被引用的消息没有可复制的正文")
    if not body:
        raise ValueError("回复内容不能为空")
    author = str(author or "").strip()
    if author and not body.startswith("@" + author):
        body = f"@{author} {body}"
    return f"「{q}」\n{QUOTE_SEP}\n{body}"


def compose_reply(target: dict, own: str, own_uid: int = 0,
                  mention: bool = True) -> str:
    """一条回复消息的完整发送文本（target = 被引用消息的富化对象）。

    mention=False 时不加「@原作者 」（前端引用条上的开关）；引自己的消息本来就不加。
    """
    author = str(target.get("sender_name") or "").strip()
    try:
        sid = int(target.get("sender_id") or 0)
    except Exception:
        sid = 0
    # 引自己的消息不加 @（与平台客户端一致；实测 8/8 条自引用都没有 @）
    if not mention or (own_uid and sid == int(own_uid)):
        author = ""
    return build_quote_text(quote_source(target), own, author=author)
