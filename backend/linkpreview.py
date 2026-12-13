# -*- coding: utf-8 -*-
"""链接正文预览：微博博文正文（ajax + longtext 补全）、通用网页 og/正文提取。

用于本地工具的链接卡片增强；磁盘缓存（30 天）由 main.py 的 /api/linkpreview 负责。
失败一律返回 {"ok": False}，不抛异常给调用方。
"""
from __future__ import annotations

import html as html_mod
import json
import re
import time
from urllib.parse import parse_qs, quote, unquote, urlparse

import requests

from . import settings
from .shareurls import share_https_url

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

_WB_BID = (
    re.compile(r"weibo\.(?:com|cn)/(?:status/|detail/)?\d+/([A-Za-z0-9]{5,12})(?![A-Za-z0-9])"),
    re.compile(r"weibo\.(?:com|cn)/(?:status|detail)/([A-Za-z0-9]{5,12})(?![A-Za-z0-9])"),
)

# 微博「个人主页」链接（必须是单个数字 uid；/uid/<bid> 这种是博文，不算）
_UID_URL = (
    re.compile(r"^https?://(?:(?:www|m)\.)?weibo\.com/(?:u/)?(\d{5,20})/?(?:[?#].*)?$", re.I),
    re.compile(r"^https?://(?:(?:www|m)\.)?weibo\.cn/u/(\d{5,20})/?(?:[?#].*)?$", re.I),
)


def weibo_profile_uid(url: str) -> str:
    """从主页链接里取 uid；不是个人主页返回空串。"""
    u = str(url or "").strip()
    for rx in _UID_URL:
        m = rx.match(u)
        if m:
            return m.group(1)
    return ""


def weibo_profile(uid: str) -> dict:
    """微博用户基本资料（网页版 profile/info 接口，只读）。

    返回 {ok, uid, name, avatar, desc, followers, friends, statuses, verified,
          verified_reason, location, gender, profile_url}；失败 ok=False。
    """
    uid = str(uid or "").strip()
    if not uid.isdigit():
        return {"ok": False, "error": "bad uid"}
    try:
        r = requests.get("https://weibo.com/ajax/profile/info", params={"uid": uid},
                         headers=_headers(), timeout=15, verify=settings.tls_verify())
        d = r.json()
    except Exception as e:
        return {"ok": False, "error": type(e).__name__}
    data = d.get("data") if isinstance(d, dict) else None
    user = data.get("user") if isinstance(data, dict) else None
    if not isinstance(user, dict) or not user.get("id"):
        return {"ok": False}

    def num(key: str) -> int:
        try:
            return int(user.get(key) or 0)
        except (TypeError, ValueError):
            return 0

    return {
        "ok": True,
        "uid": uid,
        "name": str(user.get("screen_name") or ""),
        "avatar": str(user.get("avatar_large") or user.get("profile_image_url") or ""),
        "desc": str(user.get("description") or "")[:300],
        "followers": num("followers_count"),
        "friends": num("friends_count"),
        "statuses": num("statuses_count"),
        "verified": bool(user.get("verified")),
        "verified_reason": str(user.get("verified_reason") or "")[:120],
        "location": str(user.get("location") or ""),
        "gender": str(user.get("gender") or ""),
        "profile_url": "https://weibo.com/u/%s" % uid,
    }


_PRIVATE_HOST = re.compile(
    r"^(localhost$|127\.|0\.|10\.|169\.254\.|192\.168\.|"
    r"172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$)", re.I)


def _clean_html(s) -> str:
    """微博 HTML 文本 → 纯文本。"""
    t = re.sub(r"(?i)<br\s*/?>", "\n", str(s or ""))
    t = re.sub(r"(?is)<span class=\"expand\">.*?</span>", "", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = html_mod.unescape(t)
    t = re.sub(r"[\u200b\u200c\u200d]+", "", t)
    t = re.sub(r"[ \t]+", " ", t)
    return "\n".join(ln.strip() for ln in t.splitlines()).strip()


def _headers() -> dict:
    cookie, _src = settings.read_cookie()
    h = {"User-Agent": UA, "Referer": "https://weibo.com/"}
    if cookie:
        h["Cookie"] = cookie
    return h


def _weibo_bid(u: str) -> str:
    for rx in _WB_BID:
        m = rx.search(u)
        if m:
            return m.group(1)
    return ""


def _expand_short(url: str, headers: dict, fallback: str) -> str:
    """t.cn 短链 → 目标 URL。可能经 passport visitor 跳转，从 url= 参数中取真实目标。"""
    cur = url
    for _ in range(4):
        try:
            r = requests.get(cur, headers=headers, timeout=12,
                             allow_redirects=False, verify=settings.tls_verify())
            loc = r.headers.get("Location") or ""
        except Exception:
            return fallback
        if not loc:
            return cur
        if loc.startswith("/"):
            p = urlparse(cur)
            loc = "%s://%s%s" % (p.scheme, p.netloc, loc)
        if "passport.weibo.com/visitor" in loc or "/visitor/visitor" in loc:
            m = re.search(r"[?&]url=([^&]+)", loc)
            if m:
                tgt = unquote(m.group(1))
                if tgt.startswith("http"):
                    return tgt
        if re.search(r"https?://t\.cn/", loc):
            cur = loc
            continue
        return loc
    return fallback


def _weibo_ajax(bid: str, headers: dict) -> dict:
    """weibo.com/ajax/statuses/show → 博文数据。"""
    r = requests.get("https://weibo.com/ajax/statuses/show", params={"id": bid},
                     headers=headers, timeout=15, verify=settings.tls_verify())
    d = r.json()
    if not isinstance(d, dict):
        return {}
    raw = str(d.get("text") or "")
    user = d.get("user") if isinstance(d.get("user"), dict) else {}
    if not raw and not user:
        return {}
    pics = []
    pi = d.get("pic_infos")
    if isinstance(pi, dict):
        for pid, pv in pi.items():
            thumb = large = ""
            if isinstance(pv, dict):
                th = pv.get("thumbnail")
                if isinstance(th, dict) and th.get("url"):
                    thumb = str(th["url"])
                for key in ("largest", "large", "bmiddle"):
                    v = pv.get(key)
                    if isinstance(v, dict) and v.get("url"):
                        large = str(v["url"])
                        break
            if not thumb and pid:
                thumb = "https://wx1.sinaimg.cn/thumbnail/%s.jpg" % pid
            if not large and pid:
                large = "https://wx1.sinaimg.cn/large/%s.jpg" % pid
            if thumb or large:
                pics.append({"thumb": thumb or large, "large": large or thumb})
    from .store import weibo_page_video      # 懒导入：避免循环依赖
    return {
        "ok": True, "kind": "weibo", "v": 2,
        "author": str(user.get("screen_name") or ""),
        "text": _clean_html(raw),
        "pics": pics,
        "video": weibo_page_video(d.get("page_info")),
        "created": str(d.get("created_at") or ""),
        "truncated": 'class="expand"' in raw or bool(d.get("isLongText")) and "..." in raw,
    }


def _weibo_longtext(bid: str, headers: dict) -> str:
    """长微博全文接口。"""
    try:
        r = requests.get("https://weibo.com/ajax/statuses/longtext", params={"id": bid},
                         headers=headers, timeout=15, verify=settings.tls_verify())
        d = r.json()
        data = d.get("data") if isinstance(d, dict) else None
        if isinstance(data, dict):
            return _clean_html(data.get("longTextContent") or "")
    except Exception:
        pass
    return ""


def _meta(h: str, key: str) -> str:
    for m in re.finditer(r"(?is)<meta\s+[^>]*>", h[:250000]):
        tag = m.group(0)
        if key.lower() not in tag.lower():
            continue
        c = re.search(r"(?is)content=[\"'](.*?)[\"']", tag)
        if c:
            v = html_mod.unescape(c.group(1)).strip()
            if v:
                return v
    return ""


def _body_text(h: str) -> str:
    h2 = re.sub(r"(?is)<(script|style|noscript|svg|head|nav|footer)[^>]*>.*?</\1>", " ", h)
    ps = re.findall(r"(?is)<p[^>]*>(.*?)</p>", h2)
    txt = " ".join(ps) if ps else h2
    return _clean_html(txt)[:700]


def _wx_field(h: str, *pats) -> str:
    """微信公众号页面里的 JS 变量/内联标签取值（去标签、压空白）。"""
    for p in pats:
        m = re.search(p, h, re.I | re.S)
        if m:
            v = re.sub(r"<[^>]+>", "", html_mod.unescape(m.group(1)))
            v = re.sub(r"\s+", " ", v).strip()
            if v:
                return v
    return ""


def _wechat(h: str, url: str) -> dict:
    """微信公众号文章：标题 / 公众号名 / 开头正文 / 封面。

    微信正文在 `<div id="js_content">` 里（用 div/section 排版，几乎没有 <p>），
    通用 _body_text 抓不到；`og:description` 多半是空的。所以单独解析。
    """
    title = _meta(h, "og:title") or _wx_field(
        h, r'var msg_title = ["\'](.*?)["\']',
        r'id="activity-name"[^>]*>(.*?)</h1>',
        r'class="rich_media_title"[^>]*>(.*?)</h1>')
    account = _wx_field(h, r'id="js_name"[^>]*>(.*?)<', r'var nickname = ["\'](.*?)["\']',
                        r'rich_media_meta_nickname"[^>]*>(.*?)<')
    cover = _meta(h, "og:image") or _wx_field(h, r'var msg_cdn_url = "(.*?)"')
    body = ""
    i = h.find('id="js_content"')
    if i > 0:
        start = h.rfind("<", 0, i)          # 从容器标签起点截，避免把 id="..." 当正文
        seg = h[start:start + 60000]
        seg = re.sub(r"(?is)<(script|style|noscript)[^>]*>.*?</\1>", " ", seg)
        body = _clean_html(seg)
    desc = _meta(h, "og:description") or _meta(h, "description") or body[:200]
    return {
        "ok": True, "kind": "wechat",
        "title": title[:200], "desc": desc[:400], "text": body[:600],
        "site": "微信公众号", "account": account[:60],
        "image": cover,
        "created": _wx_field(h, r'var ct = "(\d+)"'),
        "url": url,
    }


# ── YouTube：播放器数据（标题/频道/播放量/时长/简介/封面） ──────────
# 普通的 og:description 对没写简介的视频是 YouTube 的通用文案，正文抓 <p> 只会
# 抓到页脚（About/Press/...）。watch 页里的 ytInitialPlayerResponse 才有真数据。
_YT_HOSTS = ("youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com",
             "youtube-nocookie.com", "www.youtube-nocookie.com")


def _yt_id(url: str) -> str:
    """YouTube 链接 → 视频 id；不是单个视频（频道/播放列表）返回空串。"""
    try:
        p = urlparse(str(url or "").strip())
    except Exception:
        return ""
    host = (p.hostname or "").lower()
    vid = ""
    if host == "youtu.be":
        vid = p.path.strip("/").split("/")[0]
    elif host in _YT_HOSTS:
        if p.path == "/watch":
            vid = (parse_qs(p.query).get("v") or [""])[0]
        else:
            m = re.match(r"^/(?:shorts|live|embed|v)/([A-Za-z0-9_-]{6,})", p.path)
            vid = m.group(1) if m else ""
    return vid if re.fullmatch(r"[A-Za-z0-9_-]{6,}", vid or "") else ""


def is_youtube_url(url: str) -> bool:
    return bool(_yt_id(url))


def _json_end(s: str, start: int) -> int:
    """从 { 开始按 JSON 字符串/转义规则找配对的 }；找不到返回 -1。"""
    depth = 0
    instr = esc = False
    for i in range(start, len(s)):
        c = s[i]
        if instr:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                instr = False
            continue
        if c == '"':
            instr = True
        elif c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i
    return -1


def _yt_player(h: str) -> dict:
    """watch 页 HTML → ytInitialPlayerResponse（取第一个带 videoDetails 的）。"""
    for m in re.finditer(r"ytInitialPlayerResponse\s*=\s*", h):
        i = h.find("{", m.end())
        if i < 0:
            continue
        j = _json_end(h, i)
        if j < 0:
            continue
        try:
            p = json.loads(h[i:j + 1])
        except Exception:
            continue
        if isinstance(p, dict) and isinstance(p.get("videoDetails"), dict):
            return p
    return {}


def _fmt_count(n) -> str:
    """播放量：2482162 → '248.2万'（中文习惯，万/亿）。"""
    try:
        n = int(n)
    except (TypeError, ValueError):
        return ""
    if n >= 100_000_000:
        s = "%.1f亿" % (n / 100_000_000.0)
    elif n >= 10_000:
        s = "%.1f万" % (n / 10_000.0)
    else:
        return "{:,}".format(n)
    return s.replace(".0万", "万").replace(".0亿", "亿")


def _fmt_duration(sec) -> str:
    try:
        sec = int(float(sec))
    except (TypeError, ValueError):
        return ""
    if sec <= 0:
        return ""
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    return ("%d:%02d:%02d" % (h, m, s)) if h else ("%d:%02d" % (m, s))


def _youtube_meta(h: str) -> dict:
    """watch 页 HTML → 视频元数据（不联网，方便单测）。"""
    p = _yt_player(h)
    vd = p.get("videoDetails") if isinstance(p.get("videoDetails"), dict) else {}
    mf = p.get("microformat") if isinstance(p.get("microformat"), dict) else {}
    pm = mf.get("playerMicroformatRenderer") if isinstance(mf.get("playerMicroformatRenderer"), dict) else {}
    title = re.sub(r"\s*-\s*YouTube\s*$", "", str(vd.get("title") or "")).strip()
    author = str(vd.get("author") or "").strip()
    try:
        views = int(vd.get("viewCount") or 0)
    except (TypeError, ValueError):
        views = 0
    try:
        dur = int(vd.get("lengthSeconds") or 0)
    except (TypeError, ValueError):
        dur = 0
    desc = str(vd.get("shortDescription") or "").strip()
    # 没写简介时 YouTube 会塞一段全站通用文案，不能当视频简介
    if desc.startswith("Enjoy the videos and music you love"):
        desc = ""
    # 简介里的原始链接会挤占卡片前几行，先摘掉（频道/商品链接对预览没帮助）
    desc = re.sub(r"https?://\S+", "", desc)
    # 很多 UP 主用「------」分隔简介和推广/链接区：只保留分隔线前的正文
    desc = re.split(r"\s*[-—–_=]{6,}\s*", desc, maxsplit=1)[0]
    desc = re.sub(r"\s+", " ", desc).strip()[:400]
    pub = str(pm.get("publishDate") or pm.get("uploadDate") or "").strip()[:10]
    th = (vd.get("thumbnail") or {}).get("thumbnails") if isinstance(vd.get("thumbnail"), dict) else []
    image = ""
    if isinstance(th, list) and th and isinstance(th[-1], dict):
        image = str(th[-1].get("url") or "")
    meta = " · ".join(x for x in (
        (("%s次观看" % _fmt_count(views)) if views else ""),
        _fmt_duration(dur),
        pub,
    ) if x)
    return {"title": title[:200], "author": author[:80], "views": views,
            "duration": dur, "desc": desc, "published": pub, "image": image, "meta": meta}


def _youtube(url: str) -> dict:
    """YouTube 单视频 → 卡片数据；页面失败时用官方 oEmbed 至少补标题/频道。"""
    vid = _yt_id(url)
    if not vid:
        return {"ok": False, "error": "bad youtube url"}
    page_url = "https://www.youtube.com/watch?v=" + vid
    h = ""
    try:
        r = requests.get(page_url, headers={"User-Agent": UA,
                                            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"},
                         timeout=15, verify=settings.tls_verify())
        if r.status_code == 200:
            h = r.text or ""
    except Exception:
        pass
    m = _youtube_meta(h)
    if not m.get("title") or not m.get("author"):
        try:
            r2 = requests.get("https://www.youtube.com/oembed",
                              params={"url": page_url, "format": "json"},
                              headers={"User-Agent": UA}, timeout=12,
                              verify=settings.tls_verify())
            d2 = r2.json() if r2.status_code == 200 else {}
            if isinstance(d2, dict):
                if not m.get("title"):
                    m["title"] = re.sub(r"\s*-\s*YouTube\s*$", "", str(d2.get("title") or ""))[:200]
                if not m.get("author"):
                    m["author"] = str(d2.get("author_name") or "")[:80]
                if not m.get("image"):
                    m["image"] = str(d2.get("thumbnail_url") or "")
        except Exception:
            pass
    if not m.get("title"):
        return {"ok": False, "error": "youtube fetch failed"}
    m.update({"ok": True, "kind": "youtube", "platform": "youtube",
              "text": (m.get("desc") or m.get("meta") or "")[:600],
              "site": "YouTube", "url": page_url, "vid": vid})
    return m


def _generic(url: str) -> dict:
    """普通网页：og/meta 标题描述 + <p> 正文聚合；微信公众号走专用解析。"""
    host = (urlparse(url).hostname or "").lower()
    if not host or _PRIVATE_HOST.match(host):
        return {"ok": False, "error": "host not allowed"}
    r = requests.get(url, headers={"User-Agent": UA}, timeout=12, verify=settings.tls_verify(), stream=True)
    chunks, size = [], 0
    for ch in r.iter_content(65536):
        chunks.append(ch)
        size += len(ch)
        if size > 1_500_000:
            break
    raw = b"".join(chunks)
    ctype = (r.headers.get("Content-Type") or "").lower()
    if "html" not in ctype and "text" not in ctype:
        return {"ok": False, "error": "not html"}
    enc = r.encoding or ""
    if not enc or enc.lower() == "iso-8859-1":
        m = re.search(rb"charset\s*=\s*[\"']?([\w-]+)", raw[:4096], re.I)
        enc = m.group(1).decode("ascii", "ignore") if m else "utf-8"
        if enc.lower() in ("gb2312", "gbk"):
            enc = "gb18030"
    h = raw.decode(enc, errors="replace")
    if (urlparse(r.url).hostname or "").lower() == "mp.weixin.qq.com":
        return _wechat(h, r.url)
    mt = re.search(r"(?is)<title[^>]*>(.*?)</title>", h)
    title = _meta(h, "og:title") or (_clean_html(mt.group(1)) if mt else "")
    desc = _meta(h, "og:description") or _meta(h, "description") or _meta(h, "twitter:description")
    site = _meta(h, "og:site_name") or host
    image = _meta(h, "og:image")
    body = _body_text(h)
    return {"ok": True, "kind": "web", "title": title[:200],
            "desc": desc[:400], "text": (desc or body)[:600],
            "site": site[:60], "image": image, "url": r.url}


def fetch_video_info(url: str) -> dict:
    """原博链接（weibo.com/<uid>/<bid> 或 t.cn）→ 视频播放信息。

    返回 {ok, video, play, cover, duration, orientation, page_url}；
    非视频/失败返回 {ok: False, video: False, ...}。
    """
    try:
        host = (urlparse(url).hostname or "").lower()
        if not any(host == d or host.endswith("." + d) or host.endswith(d)
                   for d in ("weibo.com", "weibo.cn", "t.cn")):
            return {"ok": False, "video": False, "error": "host not allowed"}
        headers = _headers()
        final = url
        if re.search(r"https?://t\.cn/", url):
            final = _expand_short(url, headers, url)
        bid = _weibo_bid(final)
        if not bid:
            return {"ok": False, "video": False, "error": "no bid",
                    "page_url": share_https_url(final)}
        r = requests.get("https://weibo.com/ajax/statuses/show", params={"id": bid},
                         headers=headers, timeout=15, verify=settings.tls_verify())
        d = r.json()
        pi = d.get("page_info") if isinstance(d.get("page_info"), dict) else {}
        mi = pi.get("media_info") if isinstance(pi.get("media_info"), dict) else {}
        mp4 = str(mi.get("stream_url") or mi.get("mp4_hd_url") or mi.get("mp4_sd_url") or "")
        page_url = _safe_page_url(pi.get("page_url"), final)
        if not mp4:
            return {"ok": False, "video": False, "page_url": page_url}
        cover = pi.get("page_pic") if isinstance(pi.get("page_pic"), str) else ""
        if not cover:
            bpi = mi.get("big_pic_info") if isinstance(mi.get("big_pic_info"), dict) else {}
            pb = bpi.get("pic_big") if isinstance(bpi.get("pic_big"), dict) else {}
            cover = str(pb.get("url") or "")
        dur_s = float(mi.get("duration") or 0)
        return {
            "ok": True, "video": True,
            # dur= 让 /api/video 判断「超过 10 分钟不落盘」（这里只有直接 mp4，没有 oid）
            "play": "/api/video?u=" + quote(mp4, safe="") + ("&dur=%d" % dur_s if dur_s else ""),
            "cover": ("/api/proxy?u=" + quote(cover, safe="")) if cover else "",
            "duration": mi.get("duration") or 0,
            "orientation": mi.get("video_orientation") or "",
            "page_url": page_url,
        }
    except Exception as e:
        return {"ok": False, "video": False, "error": str(e)[:200]}


_M_WEIBO_MID = re.compile(r"https?://m\.weibo\.cn/(?:detail|status)/(\d{10,20})")


# ── 分享的微博视频：oid → 可播放地址 ─────────────────────────────
_VID_OID = re.compile(r"^\d{1,6}:\d{6,25}$")
_VID_QUALITY = ("720p", "480p", "1080p")     # 默认 720p：15 分钟的视频 1080P 要 120MB+，够看又不占盘
_VID_TTL_OK = 1500                            # 上游签名 Expires 约 1 小时，留 5 分钟余量
_VID_TTL_FAIL = 120
_vid_cache: dict[str, tuple[float, float, dict]] = {}


def _vid_secs(v) -> float:
    """'15:00' / '1:05:12' / 900.075 → 秒。"""
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v or "").strip()
    if not s:
        return 0.0
    try:
        sec = 0.0
        for part in s.split(":"):
            sec = sec * 60 + float(part)
        return sec
    except Exception:
        return 0.0


def resolve_video_oid(oid: str) -> dict:
    """微博视频 oid（"9000:0000000000000001"，示例占位）→ 新鲜可播的 mp4 地址。

    库里的 `url_objects[].object.object.share_video_url` 是**发送当时**的地址，
    ssig 一两天就过期（实测直连 403 text/html）。这里按 oid 走
    h5.video.weibo.com 的 Playinfo 接口重新签名（免登录，返回 1080P/720P/480P
    三档 + 封面 + 时长），结果缓存到签名过期前。
    返回 {ok, url, quality, urls, cover, duration, orientation, title, text, author, page_url}。
    """
    oid = (oid or "").strip()
    if not _VID_OID.match(oid):
        return {"ok": False, "oid": oid, "error": "bad oid"}
    now = time.time()
    hit = _vid_cache.get(oid)
    if hit and now < hit[1]:
        return hit[2]
    try:
        h = _headers()
        h["Referer"] = "https://h5.video.weibo.com/"
        h["Accept"] = "application/json, text/plain, */*"
        r = requests.get(
            "https://h5.video.weibo.com/api/component",
            params={"page": "/show/" + oid,
                    "data": json.dumps({"Component_Play_Playinfo": {"oid": oid}},
                                       separators=(",", ":"))},
            headers=h, timeout=15, verify=settings.tls_verify())
        j = r.json() if r.status_code == 200 else {}
        if not isinstance(j, dict) or str(j.get("code")) != "100000":
            raise ValueError("api %s %s" % (r.status_code, str(j.get("msg") if isinstance(j, dict) else "")[:60]))
        pi = ((j.get("data") or {}).get("Component_Play_Playinfo") or {})
        urls: dict[str, str] = {}
        raw_urls = pi.get("urls") if isinstance(pi.get("urls"), dict) else {}
        for u in raw_urls.values():                 # 按 label 归一成 1080p/720p/480p
            u = str(u or "")
            if u.startswith("//"):
                u = "https:" + u
            if not u.startswith("http"):
                continue
            m = re.search(r"[?&]label=(\w+)", u)
            q = {"mp4_1080p": "1080p", "mp4_720p": "720p", "mp4_hd": "480p"}.get(
                m.group(1) if m else "", "")
            urls[q or ("q%d" % len(urls))] = u
        pick = next((q for q in _VID_QUALITY if urls.get(q)), "") or (next(iter(urls)) if urls else "")
        if not urls.get(pick):
            raise ValueError("no playable url")
        cover = str(pi.get("cover_image") or "")
        if cover.startswith("//"):
            cover = "https:" + cover
        res = {
            "ok": True, "oid": oid, "url": urls[pick], "quality": pick, "urls": urls,
            "cover": cover,
            "duration": _vid_secs(pi.get("duration")),
            "orientation": str(pi.get("video_orientation") or ""),
            "title": str(pi.get("title") or "")[:200],
            "text": str(pi.get("text") or "")[:300],
            "author": str(pi.get("author") or ""),
            "page_url": "https://video.weibo.com/show?fid=" + oid,
        }
        _vid_cache[oid] = (now, now + _VID_TTL_OK, res)
        return res
    except Exception as e:
        res = {"ok": False, "oid": oid, "error": str(e)[:200]}
        _vid_cache[oid] = (now, now + _VID_TTL_FAIL, res)
        return res


def _weibo_preview(bid: str, headers: dict, url: str) -> dict:
    """bid → 博文预览（长文补全）。"""
    data = _weibo_ajax(bid, headers)
    if not data.get("ok"):
        return {"ok": False, "error": "weibo fetch failed"}
    if data.get("truncated"):
        full = _weibo_longtext(bid, headers)
        if full and len(full) > len(data.get("text") or ""):
            data["text"] = full
            data["truncated"] = False
    data["url"] = url
    return data


def _safe_page_url(v, fallback: str) -> str:
    """page_url 归一化：微博偶尔返回 "browser" 这类占位值，只认真正的 http(s) 链接。"""
    s = str(v or "").strip()
    if s.startswith(("http://", "https://")):
        return share_https_url(s)
    return share_https_url(fallback)


def fetch_preview(url: str) -> dict:
    """url → {ok, kind: weibo|wechat|web, ...}；任何失败返回 {'ok': False}。"""
    try:
        headers = _headers()
        final = url
        # t.cn 等短链展开
        if re.search(r"https?://t\.cn/", url):
            final = _expand_short(url, headers, url)
        # m.weibo.cn/detail/<数字mid>：移动端详情页要登录 → 转 base62 bid 走 PC 端接口
        #（必须先判：上面的 _WB_BID 会把纯数字 mid 截成 12 位当 bid，直接失败）
        m = _M_WEIBO_MID.search(final)
        if m:
            try:
                from .store import _mid_to_bid      # 懒导入：store 体积大，且避免循环依赖
                bid2 = _mid_to_bid(m.group(1))
            except Exception:
                bid2 = ""
            if bid2:
                return _weibo_preview(bid2, headers, final)
        bid = _weibo_bid(final)
        if bid:
            return _weibo_preview(bid, headers, final)
        if _yt_id(final):
            yt = _youtube(final)
            if yt.get("ok"):
                return yt
        return _generic(final)
    except Exception as e:
        return {"ok": False, "error": str(e)[:150]}
