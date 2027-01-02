# -*- coding: utf-8 -*-
"""数据读取层：历史库（只读）查询、消息富化、媒体路径解析。"""
from __future__ import annotations

import json
import html as html_mod
import logging
import re
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qs, quote as _urlquote, urlparse

from . import settings
from .quoting import parse_message_text
from .shareurls import share_https_url

log = logging.getLogger("weibochatdesk.store")

_native = None
TZ = timezone(timedelta(hours=8))

# 微博官方「粉丝群」助手 (sid=5394206608)：其消息本质是系统通知
# （防诈提醒 / 成员升级 / 签到 / 红包手气等，实测 34670 条全部如此）。
# 统一按系统消息样式展示（与撤回一致），并从成员列表与统计榜单中排除。
SYSTEM_SENDER_IDS = {5394206608}
_SYS_SENDER_SQL = ",".join(str(x) for x in sorted(SYSTEM_SENDER_IDS))

_MEDIA_EXTS_IMAGE = {".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".heic"}

# 微博 mid ↔ bid 的 base62 字母表（数字、小写、大写）
_B62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"


# ── 连接 ─────────────────────────────────────────────────────


def _regexp(pattern: str, value) -> int:
    """SQLite REGEXP 实现（仅用于「与我相关」的完整 @昵称边界）。"""
    try:
        return 1 if re.search(pattern, value or "") else 0
    except re.error:
        return 0


def connect_ro() -> sqlite3.Connection:
    cfg = settings.get()
    path = Path(cfg["db_path"]).as_posix()
    conn = sqlite3.connect(f"file:{_urlquote(path)}?mode=ro", uri=True, timeout=20)
    conn.row_factory = sqlite3.Row
    conn.create_function("regexp", 2, _regexp, deterministic=True)
    return conn


def _q(conn, sql: str, params=()):
    """执行查询；带索引提示的语句在索引不存在时自动去掉提示重试。"""
    try:
        return conn.execute(sql, params)
    except sqlite3.OperationalError as e:
        if "no such index" in str(e) and "INDEXED BY" in sql:
            return conn.execute(re.sub(r"\s+INDEXED BY\s+\w+", "", sql), params)
        raise


# ── 搜索覆盖索引 ────────────────────────────────────────────
# 子串搜索是 LIKE '%词%'，索引没法直接命中；但把 text 放进 (gid, created_at, id, text)
# 索引后，扫描只读索引页，不必回主表取每行的 raw_json —— 冷热都能差一个数量级。
# 新建库在 weibo_im/db.py 建表时就带上；老库启动时后台补建（见 ensure_search_index）。
SEARCH_INDEX = "idx_msg_search"
_SEARCH_INDEX_SQL = ("CREATE INDEX IF NOT EXISTS idx_msg_search "
                     "ON messages(gid, created_at, id, text, sender_id)")


def ensure_search_index() -> bool:
    """老库补建搜索覆盖索引；已存在/建不了都返回 False，搜索照常可用（只是慢）。"""
    conn = None
    try:
        cfg = settings.get()
        path = Path(cfg["db_path"]).as_posix()
        conn = sqlite3.connect(f"file:{_urlquote(path)}?mode=rw", uri=True, timeout=60)
        conn.execute("PRAGMA busy_timeout=60000")
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?",
                        (SEARCH_INDEX,)).fetchone():
            return False
        t = time.time()
        conn.execute(_SEARCH_INDEX_SQL)
        conn.commit()
        log.info("搜索覆盖索引 %s 已建立（%.1fs）", SEARCH_INDEX, time.time() - t)
        return True
    except Exception as e:
        log.warning("搜索覆盖索引检查/建立失败（搜索仍可用，只是更慢）: %s", e)
        return False
    finally:
        if conn is not None:
            conn.close()


_COLS = ("id, mid, gid, msg_type, msg_type_name, media_type, sender_id, sender_name, "
         "text, fid, media_orig_url, media_local_path, url_objects, pic_infos, "
         "template, template_data, recall_mids, recall_by, attitude_data, created_at, raw_json")


def _message_query(conn, sql: str, params=()):
    """旧外部爬虫库如果缺 attitude_data 列，继续按原始报文读取历史消息。"""
    try:
        return conn.execute(sql, params)
    except sqlite3.OperationalError as e:
        if "no such column: attitude_data" not in str(e):
            raise
        return conn.execute(sql.replace(_COLS, _COLS.replace(
            "attitude_data", "'{}' AS attitude_data", 1), 1), params)


# ── 富化：DB 行 → 前端消息对象 ────────────────────────────────


def _jload(s, default):
    try:
        v = json.loads(s) if s else default
        return v if v is not None else default
    except Exception:
        return default


_AVATAR_KEYS = ("profile_image_url", "avatar_large", "profile_image_url_large", "avatar")


def _avatar_from_raw(raw_json: str) -> str:
    raw = _jload(raw_json, None)
    if not isinstance(raw, (dict, list)):
        return ""
    stack = [raw]
    seen = 0
    while stack and seen < 50:
        seen += 1
        cur = stack.pop()
        if isinstance(cur, dict):
            fu = cur.get("from_user")
            if isinstance(fu, dict):
                for k in _AVATAR_KEYS:
                    u = fu.get(k)
                    if isinstance(u, str) and u.startswith("http"):
                        return u
                stack.append(fu)
            for v in cur.values():
                if isinstance(v, (dict, list)):
                    stack.append(v)
        elif isinstance(cur, list):
            stack.extend(x for x in cur if isinstance(x, (dict, list)))
    return ""


def _object_types(url_objects: str) -> set:
    """收集 url_objects 里出现过的 object_type（video/webpage/…）。

    media_type=13 是混合类型：视频和网页卡片共用，只能看对象类型区分。
    """
    types = set()

    def walk(x, depth=0):
        if depth > 8:
            return
        if isinstance(x, dict):
            v = x.get("object_type")
            if isinstance(v, str):
                types.add(v)
            for vv in x.values():
                walk(vv, depth + 1)
        elif isinstance(x, list):
            for vv in x:
                walk(vv, depth + 1)

    walk(_jload(url_objects, []) or [])
    return types


def _clean_avatar_url(u: str) -> str:
    """去掉会过期的签名参数，保留稳定路径部分。"""
    if not u:
        return ""
    return u.split("?", 1)[0]


def _media_abs_to_url(cfg: dict, abs_path: str) -> str:
    """把媒体的绝对路径转成 /media/<相对路径>；不在 media_root 下返回 ''。"""
    if not abs_path:
        return ""
    try:
        root = Path(cfg["media_root"]).resolve()
        p = Path(abs_path).resolve()
        rel = p.relative_to(root)
        return "/media/" + "/".join(rel.parts)
    except Exception:
        return ""


# 文件消息的 text 有时候只是占位词，真实文件名在落盘路径里（下载时按
# Content-Disposition 命名）。不处理的话卡片和下载名会显示成「分享文件」
# 或一串 fid，用户看不出这是什么。
_FILE_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,8}$")
# 以文件消息（media_type=5）发送、但本身是图片的附件：官方客户端直接按图片消息展示。
_IMAGE_FILE_RE = re.compile(r"\.(png|jpe?g|gif|webp|bmp)$", re.I)
_FID_SUFFIX_RE = re.compile(r"\.\d{10,}(?=\.[^.]+$)")
_GENERIC_FILE_NAMES = {"分享文件", "文件消息", "文件", "群文件", "下载文件", "未命名文件"}


def _clean_file_basename(p: str) -> str:
    """落盘文件名 → 可展示的名字。

    下载器保留了上游 Content-Disposition 里 URL 编码的空格（`+`），同名文件
    冲突时还会加 `.<fid>` 尾巴，这两样都不该出现在卡片和下载名里。
    """
    # Archives may contain paths written on Windows even when viewed on macOS.
    name = Path(str(p or "").replace("\\", "/")).name.replace("+", " ")
    name = re.sub(r"\s+", " ", name).strip()
    name = _FID_SUFFIX_RE.sub("", name)
    return name


def _file_display_name(text: str, local_path: str = "", orig_url: str = "") -> str:
    """给文件消息挑一个「像文件名」的名字：优先带扩展名的消息文本，
    其次落盘名（占位文本时），最后才是未命名。"""
    title = (text or "").strip()
    if title.startswith("[文件]"):
        title = title[4:].strip()
    title = Path(title.replace("\\", "/")).name
    base = _clean_file_basename(local_path)
    if base.lower().endswith(".bin"):
        base = ""                       # fid.bin：只有扩展名，没有可读信息
    base_ok = bool(_FILE_EXT_RE.search(base))
    if base_ok and (not _FILE_EXT_RE.search(title) or title in _GENERIC_FILE_NAMES):
        title = base
    if not title or title in _GENERIC_FILE_NAMES:
        cand = Path(str(orig_url or "").split("?", 1)[0]).name
        title = cand if _FILE_EXT_RE.search(cand) else ""
    return title or "未命名文件"


_FILE_SIZE_CACHE: dict[str, tuple[float, int]] = {}
_FILE_SIZE_LOCK = threading.Lock()


def _file_size_for_fid(fid: str) -> int:
    """media_files.file_size（下载完成后才有）；只缓存非 0，避免下载前把 0 缓存住。"""
    fid = str(fid or "").strip()
    if not fid:
        return 0
    now = time.time()
    with _FILE_SIZE_LOCK:
        hit = _FILE_SIZE_CACHE.get(fid)
        if hit and now - hit[0] < 3600:
            return hit[1]
    size = 0
    try:
        conn = connect_ro()
        try:
            row = conn.execute(
                "SELECT file_size FROM media_files WHERE fid=? LIMIT 1", (fid,)).fetchone()
            size = int(row[0] or 0) if row else 0
        finally:
            conn.close()
    except Exception:
        size = 0
    if size > 0:
        with _FILE_SIZE_LOCK:
            if len(_FILE_SIZE_CACHE) > 1024:
                _FILE_SIZE_CACHE.clear()
            _FILE_SIZE_CACHE[fid] = (now, size)
    return size


def _file_size(fid: str, local_path: str = "") -> int:
    """本地已落盘直接 stat（连没有 media_files 记录的老文件也能显示体积），
    未落盘再查 media_files.file_size（下载完成后写入）。"""
    if local_path:
        try:
            return Path(local_path).stat().st_size
        except OSError:
            pass
    return _file_size_for_fid(fid)


def _parse_attitude_list(alist) -> list[dict]:
    out = []
    if not isinstance(alist, list):
        return out
    for it in alist:
        if isinstance(it, dict) and it.get("name"):
            try:
                count = int(it.get("count") or 0)
            except (TypeError, ValueError):
                count = 0
            row = {"name": str(it["name"]), "count": max(0, count)}
            # 官方表态数据里 selected=1 表示「自己已经表过这一项」；有就透传，
            # 没有（历史库多数没有）就不加这个键，保持老数据形状不变。
            sel = it.get("selected")
            if sel in (0, 1, True, False, "0", "1", "true", "false", "True", "False"):
                row["selected"] = 1 if str(sel).lower() in ("1", "true") else 0
            out.append(row)
        elif isinstance(it, str) and it.strip():
            out.append({"name": it.strip(), "count": 0})
    return out


def extract_attitudes(d: dict) -> list[dict]:
    """提取消息表态（[{'name','count'}]）。兼容 raw_json 多种承载位置 + attitude_data 列。

    历史接口（query_messages.json）的 raw 里带顶层 attitude_info（parser 只读 CometD
    包装层导致该列长期为空），故在展示层直接从 raw_json 重新提取。

    实时表态更新只写 attitude_data（保留 raw_json 原始归档）。因此：
      * 本地实时更新有 _wcd_live_attitude 标记，以该列显式的列表为准
        （空列表 = 明确清除，不能回退到 raw_json 的旧数据）；
      * 旧库或普通消息保留原有 raw_json 优先、attitude_data 兜底的顺序。
    """
    if _native is not None:
        return json.loads(_native.attitudes(d.get("raw_json") or "", d.get("attitude_data") or ""))
    ad = {}
    # 1) 本地实时更新写入的权威列优先（显式空列表也要压过 raw_json 旧值）
    try:
        ad = _jload(d.get("attitude_data") or "", {})
        if (isinstance(ad, dict) and ad.get("_wcd_live_attitude") is True
                and isinstance(ad.get("attitudes"), list)):
            return _parse_attitude_list(ad["attitudes"])
    except Exception:
        pass

    # 2) 旧数据/普通消息：raw_json 里的多种承载位置
    holders = []
    try:
        raw = _jload(d.get("raw_json") or "", {})
        if isinstance(raw, dict):
            holders.append(raw)
            info = raw.get("info")
            if isinstance(info, dict):
                holders.append(info)
                if isinstance(info.get("data"), dict):
                    holders.append(info["data"])
            if isinstance(raw.get("data"), dict):
                holders.append(raw["data"])
            for src in (raw, raw.get("info")):
                if isinstance(src, dict):
                    ann = src.get("annotations")
                    if isinstance(ann, dict) and isinstance(ann.get("push_proc_ext"), dict):
                        holders.append(ann["push_proc_ext"])
    except Exception:
        pass
    if isinstance(ad, dict) and ad:
        holders.append(ad)
    for h in holders:
        if not isinstance(h, dict):
            continue
        att = h.get("attitude_info")
        if isinstance(att, dict):
            rows = _parse_attitude_list(att.get("attitudes"))
            if rows:
                return rows
        rows2 = _parse_attitude_list(h.get("attitudes"))
        if rows2:
            return rows2
    return []


def _own_part(text: str) -> str:
    """候选消息的"正文"部分（引用分隔行之后的内容；无引用时即整文）。

    App 端引用只复制原消息的最新正文（不带原消息自己的引用标记），
    PC 端引用则整段复制——匹配时两种形态都要支持，故需单独取出正文参与比对。
    """
    try:
        from .quoting import parse_message_text
        own = parse_message_text(text or "")["own"]
        return own if isinstance(own, str) else (text or "")
    except Exception:
        return text or ""


# ── 引用反查的数据版本（缓存失效用）──────────────────────────
# 每有新消息入库（实时推送 / 补抓 / 手动同步）就把该群的版本 +1，
# main.QUOTE_CACHE 用「版本 + 结果类型 TTL」判断是否还能用。
# 外部进程（backfill.py 等）直接写库时服务端看不到，由 TTL 兜底。
_QUOTE_VER: dict = {}


def quote_version(gid) -> int:
    try:
        return int(_QUOTE_VER.get(int(gid), 0))
    except Exception:
        return 0


def bump_quote_version(gid) -> None:
    """该群有新消息入库：引用反查结果（尤其"未找到"）作废。"""
    try:
        g = int(gid)
    except Exception:
        return
    _QUOTE_VER[g] = _QUOTE_VER.get(g, 0) + 1



# ── 被撤回消息映射 ────────────────────────────────────────────

_RECALL_CACHE: dict = {}   # gid -> (fetched_at, {被撤mid: 撤回人}, {被撤mid: 原作者})
_RECALL_TTL = 15.0


def _recall_text_of(raw_json) -> str:
    """331 推送里的撤回文案 recall_text（"XX 撤回了一条消息"）。

    两种包装：REST 扁平 / CometD 推送（info 下，可能再套一层 data）。为空表示这条
    推送**没说撤回人**——部分 op_type=0 的推送连 from_uid 都会被填成收件人自己，
    所以缺 recall_text 时绝不能拿 sender_name 当撤回人。
    """
    try:
        raw = _jload(raw_json or "", {})
        if not isinstance(raw, dict):
            return ""
        src = raw.get("info") if isinstance(raw.get("info"), dict) else raw
        if isinstance(src.get("data"), dict):
            src = src["data"]
        return str((src or {}).get("recall_text") or "").strip()
    except Exception:
        return ""


def _recall_index(gid) -> tuple[dict, dict]:
    """(被撤 mid -> 撤回人, 被撤 mid -> 原作者)，进程内 15s 缓存。"""
    now = time.time()
    ent = _RECALL_CACHE.get(gid)
    if ent and now - ent[0] < _RECALL_TTL:
        return ent[1], ent[2]
    by: dict = {}
    author: dict = {}
    mids: list[str] = []
    try:
        conn = connect_ro()
        try:
            for r in conn.execute(
                    "SELECT recall_mids, sender_name, raw_json FROM messages "
                    "WHERE gid=? AND msg_type=331", (gid,)):
                try:
                    ids = [str(m) for m in _jload(r["recall_mids"] or "[]", [])]
                except Exception:
                    continue
                # 没写撤回人的推送（op_type=0）不署名：前端只显示「已被撤回」，
                # 通知胶囊则改用被撤消息的作者描述（见 _recall_note_text）。
                who = (r["sender_name"] or "") if _recall_text_of(r["raw_json"]) else ""
                for m in ids:
                    by[m] = who
                    mids.append(m)
            for i in range(0, len(mids), 400):   # 分批：SQLite 变量数有上限
                chunk = mids[i:i + 400]
                qs = ",".join("?" * len(chunk))
                for r in conn.execute(
                        "SELECT mid, sender_name FROM messages WHERE mid IN (%s)" % qs, chunk):
                    author[str(r["mid"])] = r["sender_name"] or ""
        finally:
            conn.close()
    except Exception:
        pass
    _RECALL_CACHE[gid] = (now, by, author)
    return by, author


def recall_map(gid) -> dict:
    """gid -> {被撤回消息mid: 撤回人}（撤回人未知时为空串）。

    来源：331 撤回通知（实时推送）的 recall_mids 列。注意 344 历史通知不带原消息 id，
    recall_status=1 是红包状态而非撤回标记，均不可用于关联。
    """
    return _recall_index(gid)[0]


def recall_authors(gid) -> dict:
    """gid -> {被撤回消息mid: 原作者}。

    撤回推送没写撤回人时用它描述「谁的消息被撤回」，避免把收件人自己署成撤回人。
    """
    return _recall_index(gid)[1]


def _recall_note_text(d: dict) -> str:
    """缺 recall_text 的撤回通知文案：「XX 的一条消息被撤回」。

    只陈述事实（被撤的是谁的消息），不猜撤回人；作者查不到时退化为通用文案。
    """
    mids = [str(x) for x in _jload(d.get("recall_mids") or "[]", [])]
    names = set()
    if mids:
        amap = recall_authors(d.get("gid"))
        names = {(amap.get(m) or "").strip() for m in mids}
    if len(names) == 1:
        who = next(iter(names))
        if who:
            return who + " 的一条消息被撤回"
    return "一条消息被撤回"


def invalidate_recall(gid=None):
    """撤回通知到达后清缓存，让映射尽快生效。"""
    try:
        if gid is None:
            _RECALL_CACHE.clear()
        else:
            _RECALL_CACHE.pop(gid, None)
    except Exception:
        pass


def _like_esc(s: str) -> str:
    return (s or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _quote_payload(r, gid: int, exact: bool, **extra) -> dict:
    out = {"gid": gid, "mid": str(r["mid"]),
           "sender_id": r["sender_id"], "sender_name": r["sender_name"] or "",
           "ts": r["created_at"], "exact": bool(exact)}
    out.update(extra)
    return out


def _rank_candidate(t: str, own: str, frag: str, piece: str) -> int:
    """0=整文/正文精确，1=前缀，2=包含，3=疑似引用副本（只命中引用部分）。"""
    if t == frag or own.strip() == frag:
        return 0
    if t.lstrip().startswith(piece) or own.lstrip().startswith(piece):
        return 1
    if t.lstrip().startswith("「") or "\n-" in t or "\n—" in t or "\n–" in t:
        return 3
    return 2


def _query_piece(conn, gid: int, piece: str, before_ts: int, days: int):
    sql = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
           "INDEXED BY idx_msg_ctime "
           "WHERE gid=? AND created_at<? AND created_at>=? AND text LIKE ? ESCAPE '\\' "
           "ORDER BY created_at DESC, id DESC LIMIT 40")
    params = (gid, before_ts, before_ts - days * 86400 * 1000, f"%{_like_esc(piece)}%")
    try:
        return conn.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(sql.replace(" INDEXED BY idx_msg_ctime ", " "), params).fetchall()


def _query_exact(conn, gid: int, frag: str, before_ts: int, days: int):
    """只看「整文/正文完全等于 frag」的候选。

    不能复用前缀 LIKE + LIMIT 40：近期大量"同开头"的消息会把更早的精确原文挤出候选。
    这里直接按 text=frag 或"以 frag 结尾"（App 引用只复制正文）查，候选集很小。
    """
    sql = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
           "INDEXED BY idx_msg_ctime "
           "WHERE gid=? AND created_at<? AND created_at>=? "
           "AND (text=? OR text LIKE ? ESCAPE '\\') "
           "ORDER BY created_at DESC, id DESC LIMIT 40")
    params = (gid, before_ts, before_ts - days * 86400 * 1000, frag, f"%{_like_esc(frag)}")
    try:
        return conn.execute(sql, params).fetchall()
    except sqlite3.OperationalError:
        return conn.execute(sql.replace(" INDEXED BY idx_msg_ctime ", " "), params).fetchall()


def _pick_best(rows, frag: str, piece: str, exclude_mid: str | None):
    """返回 (row, rank)。行按时间倒序，同 rank 取最近的一条。"""
    best, best_rank = None, 9
    for r in rows:
        if exclude_mid and str(r["mid"]) == exclude_mid:
            continue
        t = r["text"] or ""
        rk = _rank_candidate(t, _own_part(t), frag, piece)
        if rk < best_rank:
            best, best_rank = r, rk
            if rk == 0:
                break
    return best, best_rank


def _same_second_exact(conn, gid: int, frag: str, ts: int,
                       exclude_mid: str, clipped: bool):
    """同一秒内的保守匹配：只认正文完全一致（截断片段才放宽到前缀）。

    为什么不能用 id / mid 定先后（实测于 90 天真实数据）：
      * created_at 只有秒精度；同一秒多条消息很常见（218 个这样的秒）。
      * id 是本地入库顺序：原消息若是后来回补的，id 会大于回复本身。
      * mid 不带全局时序：218 个同秒组里，id 顺序与 mid 顺序有 98 个不一致。
    所以同一秒只能"保守匹配"：正文完全一致就认，并标 same_second 让上层知道有歧义。
    """
    sql = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
           "WHERE gid=? AND created_at=? AND mid<>? AND text LIKE ? ESCAPE '\\' "
           "ORDER BY id DESC LIMIT 50")
    rows = conn.execute(sql, (gid, ts, exclude_mid, f"%{_like_esc(frag)}%")).fetchall()
    for r in rows:
        t = r["text"] or ""
        own = _own_part(t)
        if t == frag or own.strip() == frag:
            return r
        if clipped and (t.lstrip().startswith(frag) or own.lstrip().startswith(frag)):
            return r
    return None


def resolve_quote_origin(gid: int, text: str, before_ts: int,
                         exclude_mid: str | None = None,
                         clipped: bool = False) -> dict | None:
    """在库内反查引用文本对应的原消息（同群、早于 before_ts、排除引用者本身）。

    仅回溯 90 天内（引用几乎都发生在当天~数天内）。
    择优：整文精确 > 前缀匹配 > 包含匹配；同类取最新（最接近引用时刻）。
    疑似"引用副本"（文本本身以引言/分隔行开头）降级为最后手段。

    clipped=True 表示 text 只是引用原文的前缀（微博截断 / 前端 300 字 / 接口 200 字）：
    此时不可能存在"整文精确"，前缀命中就该接受；clipped=False 则先在所有时间窗里
    找整文精确，找不到才退回最近的前缀/包含命中——否则"1 天内同开头、结尾不同"的
    近处消息会抢在"几天前的真正原文"前面。

    媒体占位引用（「图片」「文件」等）原始消息里没有精确 mid：不做任何时间邻近推测，
    直接返回 None（前端不会显示跳转/作者）。
    """
    frag = (text or "").strip()
    if len(frag) < 4:
        return None
    exclude_mid = str(exclude_mid) if exclude_mid else None
    if _native is not None:
        return json.loads(_native.resolve_quote(settings.get()["db_path"], int(gid), frag,
                                                int(before_ts), exclude_mid or "", bool(clipped)))
    # 长片段从近到远逐窗扫描；较短片段仅作降级兜底、只扫大窗。
    pieces: list = []
    for n in (64, 24, 12):
        piece = frag[:n] if len(frag) > n else frag
        if len(piece) < 4 or piece in pieces:
            continue
        pieces.append(piece)
    conn = connect_ro()
    try:
        # ① 同一秒（0 秒差）：保守匹配。必须在 created_at < 之前查——
        #    同秒的原消息会被 `<` 直接排除掉，正是"回复先入库、原消息后回补"的场景。
        if exclude_mid:
            row = _same_second_exact(conn, gid, frag, before_ts, exclude_mid, clipped)
            if row is not None:
                return _quote_payload(row, gid, exact=True, same_second=True)

        # ② 第一段（最长片段）：从 1 天逐步放大到 90 天。
        #    未截断时不在"前缀命中"上提前收工，继续找更早的整文精确匹配。
        first = pieces[0] if pieces else frag
        fast = None
        for days in (1, 7, 30, 90):
            rows = _query_piece(conn, gid, first, before_ts, days)
            best, rank = _pick_best(rows, frag, first, exclude_mid)
            if best is None:
                continue
            if rank == 0:
                return _quote_payload(best, gid, exact=True)
            if fast is None:
                fast = (best, rank)
            if clipped:
                break          # 片段：不可能有整文精确，最近的前缀命中即可
        # ③ 精确补查（完整引用才做）：直接按整文/正文相等查，不受前缀候选数量限制。
        if not clipped:
            for _r in _query_exact(conn, gid, frag, before_ts, 90):
                if exclude_mid and str(_r["mid"]) == exclude_mid:
                    continue
                _t = _r["text"] or ""
                if _t == frag or _own_part(_t).strip() == frag:
                    return _quote_payload(_r, gid, exact=True)
        if fast is not None:
            return _quote_payload(fast[0], gid, exact=False)

        # ④ 更短片段的兜底（只在第一段完全没命中时用）
        for idx, piece in enumerate(pieces[1:], start=1):
            days = 90 if idx == 1 else 30
            rows = _query_piece(conn, gid, piece, before_ts, days)
            best, rank = _pick_best(rows, frag, piece, exclude_mid)
            if best is not None and rank <= 2:
                return _quote_payload(best, gid, exact=(rank == 0))

        # ④ 兜底：忽略空格的匹配（引用常出现空格/全角空格差异），限定 90 天窗口控制成本
        clean = frag[:24].replace(" ", "").replace("\u3000", "").replace("\u00a0", "")
        if len(clean) >= 6 and clean != frag[:24]:
            sql2 = ("SELECT mid, sender_id, sender_name, created_at, text FROM messages "
                    "INDEXED BY idx_msg_ctime "
                    "WHERE gid=? AND created_at<? AND created_at>=? "
                    "AND REPLACE(REPLACE(REPLACE(text,' ',''),'\u3000',''),CHAR(160),'') LIKE ? ESCAPE '\\' "
                    "ORDER BY created_at DESC, id DESC LIMIT 40")
            params2 = (gid, before_ts, before_ts - 90 * 86400 * 1000, f"%{_like_esc(clean)}%")
            try:
                rows = conn.execute(sql2, params2).fetchall()
            except sqlite3.OperationalError:
                rows = conn.execute(sql2.replace(" INDEXED BY idx_msg_ctime ", " "), params2).fetchall()
            for r in rows:
                if exclude_mid and str(r["mid"]) == exclude_mid:
                    continue
                t = (r["text"] or "")
                own = _own_part(t)

                def _c(x):
                    return (x or "").replace(" ", "").replace("\u3000", "").replace("\u00a0", "")

                ct, co = _c(t), _c(own)
                if co.strip() == clean or ct == clean or co.lstrip().startswith(clean) or ct.lstrip().startswith(clean):
                    return _quote_payload(r, gid, exact=False, loose=True)
                if t.lstrip().startswith("「") or "\n-" in t or "\n—" in t or "\n–" in t:
                    continue  # 只命中引用部分的副本 → 跳过
                return _quote_payload(r, gid, exact=False, loose=True)
        return None
    finally:
        conn.close()


def _clean_post_text(s) -> str:
    """微博博文 HTML → 纯文本（去标签/实体/零宽字符，保留换行）。"""
    t = re.sub(r"(?i)<br\s*/?>", "\n", str(s or ""))
    t = re.sub(r'(?is)<span class="expand">.*?</span>', "", t)
    t = re.sub(r"<[^>]+>", "", t)
    t = html_mod.unescape(t)
    t = re.sub(r"[\u200b\u200c\u200d]+", "", t)
    t = re.sub(r"[ \t]+", " ", t)
    return "\n".join(line.strip() for line in t.splitlines()).strip()


_ANCHOR_RE = re.compile(r"(?is)<a\b([^>]*)>(.*?)</a>")
_HREF_RE = re.compile(r"""(?i)\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))""")


def inline_links(html) -> list:
    """博文 HTML 里可点的内联链接 → [{"text", "url"}]。

    `_clean_post_text` 会把 <a> 标签剥掉，正文里只剩「Steed的围脖的微博视频」这种死文字；
    官方网页版这里是蓝色可点链接。把（文字，目标）结构化带出，前端按文字匹配后渲染。
    只收 http/https 绝对地址（站内 /n/ 提及由前端 @mention 处理；javascript: 丢弃）。
    """
    out = []
    for m in _ANCHOR_RE.finditer(str(html or "")):
        if len(out) >= 8:
            break
        hm = _HREF_RE.search(m.group(1))
        href = next((g for g in hm.groups() if g), "") if hm else ""
        href = html_mod.unescape(href).strip()
        if not href.startswith(("http://", "https://")):
            continue
        text = " ".join(_clean_post_text(m.group(2)).split())
        if not text or len(text) > 160:
            continue
        href = share_https_url(href)
        if any(x["text"] == text and x["url"] == href for x in out):
            continue
        out.append({"text": text, "url": href})
    return out


def _flag_one(value) -> bool:
    """红包标记归一化：兼容数字 1、字符串 "1"/"true"、布尔 true。"""
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return int(value) == 1
    return str(value or "").strip().lower() in ("1", "true", "yes")


def _is_redenvelope(raw_json) -> bool:
    """media_type=13 的消息可能是红包（raw 带 is_redenvelope=1，兼容两种 raw 格式）。

    这是聊天渲染的权威判定：紧凑 JSON、info/data 嵌套、字符串和布尔值都算。
    SQL 搜索/下拉计数不能再只匹配固定格式的 `"is_redenvelope": 1`。
    """
    try:
        r = _jload(raw_json or "", {})
        if not isinstance(r, dict):
            return False
        for holder in (r, r.get("info"), r.get("data")):
            if isinstance(holder, dict) and _flag_one(holder.get("is_redenvelope")):
                return True
    except Exception:
        pass
    return False


def _is_redpacket(media_type, raw_json) -> bool:
    """与 enrich_row 一致：媒体类型 16 一律是红包；13 型再看 raw 标记。"""
    try:
        mt = int(media_type or 0)
    except (TypeError, ValueError):
        mt = 0
    return mt == 16 or (mt == 13 and _is_redenvelope(raw_json))


def _raw_find(obj, key, depth=0):
    """在嵌套 raw 结构里递归查找某个键（兼容 REST 扁平 / CometD 两种格式）。"""
    if depth > 8:
        return None
    if isinstance(obj, dict):
        if key in obj:
            return obj[key]
        for v in obj.values():
            x = _raw_find(v, key, depth + 1)
            if x is not None:
                return x
    elif isinstance(obj, list):
        for v in obj:
            x = _raw_find(v, key, depth + 1)
            if x is not None:
                return x
    return None


def _video_cover_url(v) -> str:
    """page_info / media_info 里各种封面写法 → 可直连的图片 URL。"""
    if isinstance(v, str):
        s = v.strip()
        if s.startswith(("http://", "https://")):
            return s
        if re.fullmatch(r"[0-9a-zA-Z]{10,}", s):          # 有时 page_pic 只给 pid
            return "https://wx1.sinaimg.cn/large/%s.jpg" % s
        return ""
    if isinstance(v, dict):
        u = str(v.get("url") or "").strip()
        if u.startswith(("http://", "https://")):
            return u
    return ""


def weibo_page_video(page_info) -> dict | None:
    """微博 status.page_info 里的视频（PC 接口、群分享的 status 都可能带）。

    page_info 形如：
      {"object_type":"video","object_id":"1034:5374853092671503",
       "big_pic_info":{"pic_middle":{"url":...}, ...},
       "media_info":{"duration":222,"video_orientation":"horizontal",
                     "h5_url":"https://video.weibo.com/show?fid=1034:...",
                     "video_title":"..."}}
    只传 oid，播放时由 /api/video?oid= 重新签名（CDN 直链会过期）。
    """
    if not isinstance(page_info, dict):
        return None
    if str(page_info.get("object_type") or "").lower() != "video":
        return None
    mi = page_info.get("media_info") if isinstance(page_info.get("media_info"), dict) else {}
    oid = str(page_info.get("object_id") or "").strip()
    if not re.fullmatch(r"\d{1,6}:\d{6,25}", oid):
        mid = str(mi.get("media_id") or page_info.get("page_id") or "").strip()
        oid = ("1034:" + mid) if re.fullmatch(r"\d{6,25}", mid) else ""
    if not oid:
        h5 = str(mi.get("h5_url") or page_info.get("page_url") or "")
        m = re.search(r"[?&]fid=(\d{1,6}:\d{6,25})", h5)
        if m:
            oid = m.group(1)
    if not oid:
        return None
    cover = ""
    for bp in (page_info.get("big_pic_info"), mi.get("big_pic_info")):
        if cover:
            break
        if isinstance(bp, dict):
            for k in ("pic_middle", "pic_big", "pic_small"):
                cover = _video_cover_url(bp.get(k))
                if cover:
                    break
    if not cover:
        cover = _video_cover_url(page_info.get("page_pic"))
    try:
        dur = float(mi.get("duration") or page_info.get("duration") or 0)
    except Exception:
        dur = 0.0
    title = str(mi.get("video_title") or mi.get("kol_title")
                or page_info.get("content1") or mi.get("name") or "").strip()[:160]
    href = share_https_url(str(mi.get("h5_url") or page_info.get("page_url") or "").strip())
    if not href:
        href = "https://video.weibo.com/show?fid=" + oid
    return {
        "oid": oid,
        "play": "/api/video?oid=" + _urlquote(oid, safe=":"),
        "cover": cover,
        "duration": dur,
        "orientation": str(mi.get("video_orientation")
                           or page_info.get("video_orientation") or ""),
        "title": title,
        "href": href,
    }


def video_summary_payload(st) -> dict | None:
    """status.extend_info.video_summary.video_oid：视频博文离线也能拿到的 oid。

    微博博文链接（media_type=14）的 status 通常不带 page_info（只有 PC statuses/show 里才有），
    但 status 里 biz_ids 含 230444、extend_info.video_summary.video_oid 就是视频 oid
    （形如 1034:5382265249923157）。有 oid 就能播（/api/video?oid= 现签），
    封面/时长/标题缺省，由播放器探测或 /api/videoinfo 补。
    """
    if not isinstance(st, dict):
        return None
    ei = st.get("extend_info")
    vs = ei.get("video_summary") if isinstance(ei, dict) else None
    oid = str(vs.get("video_oid") or "").strip() if isinstance(vs, dict) else ""
    if not re.fullmatch(r"\d{1,6}:\d{6,25}", oid):
        return None
    return {
        "oid": oid,
        "play": "/api/video?oid=" + _urlquote(oid, safe=":"),
        "cover": "",
        "duration": 0.0,
        "orientation": "",
        "title": "",
        "href": "https://video.weibo.com/show?fid=" + oid,
    }


def status_video(st) -> dict | None:
    """status 里的视频：优先 page_info（带封面 / 时长 / 标题），没有就退回 extend_info.video_summary 的 oid。"""
    if not isinstance(st, dict):
        return None
    return weibo_page_video(st.get("page_info")) or video_summary_payload(st)


def _video_link_payload(uo_json: str) -> dict | None:
    """链接分享里的**微博视频**：从 url_objects 离线取 oid / 封面 / 时长。

    分享视频走 media_type=13（也会是 11），库里 text 只有一个 t.cn；
    url_objects[].object.object_type == "video" 时才值得做成播放卡片
    （话题/AI摘要/文章等同为 13，但点开是网页，别误判成视频）。
    """
    try:
        for o in _jload(uo_json or "[]", []) or []:
            if not isinstance(o, dict):
                continue
            ob = o.get("object") if isinstance(o.get("object"), dict) else {}
            if str(ob.get("object_type") or "").lower() != "video":
                continue
            inner = ob.get("object") if isinstance(ob.get("object"), dict) else {}
            oid = str(inner.get("id") or ob.get("object_id") or o.get("object_id") or "").strip()
            if not re.fullmatch(r"\d{1,6}:\d{6,25}", oid):
                continue
            info = o.get("info") if isinstance(o.get("info"), dict) else {}
            links = inner.get("links") if isinstance(inner.get("links"), dict) else {}
            page_url = share_https_url(str(inner.get("target_url") or links.get("url")
                                           or info.get("url_long") or o.get("url_ori") or "").strip())
            cover = ""
            img = inner.get("image") if isinstance(inner.get("image"), dict) else {}
            if img.get("url"):
                # orj480 是小图（480 宽）；卡片按封面撑满，换 large 更清晰
                cover = re.sub(r"(sinaimg\.cn/)(orj\d+|thumbnail|bmiddle|small)",
                               r"\1large", str(img["url"]))
            elif inner.get("video_cover"):
                cover = "https://wx1.sinaimg.cn/large/%s.jpg" % inner["video_cover"]
            try:
                dur = float(inner.get("duration") or 0)
            except Exception:
                dur = 0.0
            return {
                "oid": oid, "page_url": page_url, "cover": cover,
                "title": str(inner.get("display_name") or info.get("title") or "").strip()[:160],
                "duration": dur,
                "orientation": str(inner.get("video_orientation") or ""),
            }
    except Exception:
        return None
    return None


def _video_payload(d: dict) -> dict:
    """视频/链接分享消息的载荷。

    media_type=10：原生视频（team 上传），media_orig_url 即 msget 流地址，
    封面 = video_pic_fid（同 source 参数）→ 点击后在页面内在线播放。
    media_type=13：t.cn 短链分享（话题/AI摘要/文章等），url_objects 里已带
    解析后的 url_long → 以链接卡片呈现，点击在浏览器打开。
    """
    mtype = int(d.get("media_type") or 0)
    raw = _jload(d.get("raw_json") or "", {})
    if not isinstance(raw, dict):
        raw = {}
    if mtype == 10:
        orig = str(d.get("media_orig_url") or "").strip()
        if not (orig.startswith("https://upload.api.weibo.com/") and "fid=" in orig):
            return {"play": "", "cover": "", "href": "", "title": "", "note": "视频未保存到本地"}
        out = {"play": "/api/video?u=" + _urlquote(orig, safe=""), "cover": "", "href": "", "title": ""}
        fid = _raw_find(raw, "video_pic_fid")
        if fid:
            m = re.search(r"[?&]source=(\d+)", orig)
            source = m.group(1) if m else "209678993"
            cover_u = "https://upload.api.weibo.com/2/mss/msget?fid=%s&source=%s" % (fid, source)
            out["cover"] = "/api/proxy?u=" + _urlquote(cover_u, safe="")
        return out
    # mtype == 13：链接分享。若分享的是微博视频 → 直接给播放地址，前端渲染成
    # 可点播的视频卡片（库里的 share_video_url 是发送当时的签名，早过期 403，
    # 所以只传 oid，播放时由 /api/video?oid= 重新解析）。
    vid = _video_link_payload(d.get("url_objects") or "[]")
    if vid and vid.get("oid"):
        return {
            "play": "/api/video?oid=" + _urlquote(vid["oid"], safe=":"),
            "cover": ("/api/proxy?u=" + _urlquote(vid["cover"], safe="")) if vid["cover"] else "",
            "href": vid["page_url"], "title": vid["title"],
            "duration": vid["duration"], "orientation": vid["orientation"], "note": "",
            "oid": vid["oid"],          # 播放器角标据此拉 /api/videoinfo 换清晰度
        }
    href, title = "", ""
    try:
        for o in _jload(d.get("url_objects") or "[]", []) or []:
            if not isinstance(o, dict):
                continue
            info = o.get("info") if isinstance(o.get("info"), dict) else {}
            u = share_https_url(str(info.get("url_long") or "").strip())
            if u.startswith(("http://", "https://")):
                href = u
                break
    except Exception:
        pass
    t = str(d.get("text") or "").strip()
    if not href and re.fullmatch(r"https?://\S+", t):
        href = share_https_url(t)
    push = _raw_find(raw, "push_content")
    if isinstance(push, str) and push.strip():
        title = push.strip()
    if not title:
        title = t
    title = re.sub(r"^\[链接\]\s*", "", title).strip()
    return {"play": "", "cover": "", "href": href, "title": title[:160], "note": "" if href else "视频未保存到本地"}


def _live_photo_payload(d: dict) -> dict | None:
    """iPhone 实况照片（live photo）：图片消息附一段短视频（live_photo_video_fid）。

    raw 里 annotations.live_photo_video_fid（或顶层同名字段）指向视频；
    与图片同样走 msget 下载（source 与图片 URL 保持一致）→ 前端在图片上
    叠"实况"标记，悬停预览 / 点开灯箱播放。
    """
    try:
        raw = _jload(d.get("raw_json") or "", {})
        if not isinstance(raw, dict):
            return None
        vfid = _raw_find(raw, "live_photo_video_fid")
        if vfid is None:
            return None
        vfid = str(vfid).strip()
        if not vfid.isdigit():
            return None
        src = "209678993"
        m = re.search(r"[?&]source=(\d+)", str(d.get("media_orig_url") or ""))
        if m:
            src = m.group(1)
        u = "https://upload.api.weibo.com/2/mss/msget?fid=%s&source=%s" % (vfid, src)
        # rv：实况视频的「转正」逻辑版本。服务端会把旋转烘进像素，但浏览器对同一个 URL
        # 有 24h 的 HTTP 缓存；换实现时必须换 URL，否则用户还会看到旧的（转错方向的）缓存。
        return {"video": "/api/video?u=" + _urlquote(u, safe="") + "&rv=2"}
    except Exception:
        return None


def _voice_payload(d: dict) -> dict:
    """语音消息（media_type=4）：源文件是 AMR（audio/amr），Chromium 无法直接解码。

    → 统一走 /api/audio?mid=… （服务端转码 MP3，带磁盘缓存）；raw=1 提供原始 AMR 下载。
    """
    mid = str(d.get("mid") or "").strip()
    if not mid:
        return {"play": "", "raw": "", "note": "语音消息"}
    q = _urlquote(mid, safe="")
    return {"play": "/api/audio?mid=" + q, "raw": "/api/audio?mid=" + q + "&raw=1", "note": ""}


def voice_row(mid: str) -> dict | None:
    """按 mid 取语音消息的媒体信息（仅 media_type=4）。"""
    conn = connect_ro()
    try:
        r = conn.execute(
            "SELECT mid, gid, sender_id, media_type, fid, media_local_path, media_orig_url "
            "FROM messages WHERE mid=? AND media_type=4 LIMIT 1", (str(mid),)).fetchone()
        return dict(r) if r else None
    finally:
        conn.close()


def _livephoto_play_url(usid) -> str:
    """微博实况照片（博文配图）的短视频入口：usid → video.weibo.com 的 livephoto 播放地址。

    usid = status.live_photo_video_data[pid].usid（联网时 pic_infos[pid].fid 是同一个值）。
    该入口免登录，302 到 livephoto.us.sinaimg.cn/<usid>.mov?Expires=…&ssig=…（链接里
    的签名是 302 时现给的，不需要我们存）；内容实测 video/mp4（H.264 isom/avc1），
    浏览器可直接播。
    """
    usid = str(usid or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9]{10,80}", usid):
        return ""
    return ("https://video.weibo.com/media/play?livephoto="
            + _urlquote("https://us.sinaimg.cn/%s.mov" % usid, safe=""))


def _status_pics(st: dict) -> list[dict]:
    """博文配图：pic_ids → 缩略图/大图 URL（浏览时直连 CDN 惰性加载，不落本地）。

    status.live_photo_video_data[pid].usid 存在时是 Live Photo（实况照片）：
    额外带 live.video（/api/video 的实况短视频，点开灯箱直接播）。
    """
    pics = []
    live_map = st.get("live_photo_video_data")
    if not isinstance(live_map, dict):
        live_map = {}
    pids = st.get("pic_ids")
    if isinstance(pids, list):
        for pid in pids:
            pid = str(pid or "").strip()
            if pid:
                item = {
                    "thumb": "https://wx1.sinaimg.cn/thumbnail/%s.jpg" % pid,
                    "large": "https://wx1.sinaimg.cn/large/%s.jpg" % pid,
                }
                lv = live_map.get(pid)
                if isinstance(lv, dict):
                    play = _livephoto_play_url(lv.get("usid_hd") or lv.get("usid"))
                    if play:
                        item["live"] = {"video": "/api/video?u=" + _urlquote(play, safe="")}
                pics.append(item)
    if not pics:
        for p in (st.get("pics") or []):
            if isinstance(p, dict):
                lg = p.get("large") if isinstance(p.get("large"), dict) else {}
                u2 = str(lg.get("url") or p.get("url") or "")
                if u2:
                    pics.append({"thumb": u2, "large": u2})
    return pics


def _mid_to_bid(mid: str) -> str:
    """数字 mid → 微博 base62 bid（weibo.com/<uid>/<bid> 里那一段）。

    按 7 位十进制一段（62^4 > 10^7）从右往左转 4 位 base62，最高段不补零。
    例：5355743272502213 → Rno8vauWh
    """
    s = str(mid or "")
    if not s.isdigit():
        return ""
    out = ""
    while s:
        chunk, s = s[-7:], s[:-7]
        n, part = int(chunk), ""
        while n:
            part = _B62[n % 62] + part
            n //= 62
        if s:
            part = part.rjust(4, "0")
        out = part + out
    return out


def _status_url(st: dict) -> str:
    """博文可点击链接：优先生成 weibo.com/<uid>/<bid>（浏览器已登录可直接打开），
    无法构造时退回 m.weibo.cn/status/<mid>。"""
    smid = str(st.get("mid") or st.get("idstr") or "")
    user = st.get("user") if isinstance(st.get("user"), dict) else {}
    uid = str(user.get("id") or "")
    bid = _mid_to_bid(smid)
    if uid.isdigit() and bid:
        return "https://weibo.com/%s/%s" % (uid, bid)
    return ("https://m.weibo.cn/status/" + smid) if smid.isdigit() else ""


def _status_brief(st: dict, depth: int = 0) -> dict:
    """博文摘要：作者 / 正文 / 配图 / 视频 / 时间 / 原文链接 / 是否截断 / 正文内联链接。"""
    raw_html = st.get("longTextContent") or st.get("text") or ""
    stext = _clean_post_text(raw_html)
    links = inline_links(raw_html)
    user = st.get("user") if isinstance(st.get("user"), dict) else {}
    uid = str(user.get("id") or user.get("idstr") or "").strip()
    author_url = ("https://weibo.com/u/%s" % uid) if uid.isdigit() else ""
    vid = status_video(st)
    try:
        biz_ids = st.get("biz_ids") if isinstance(st.get("biz_ids"), list) else []
        page_type = int(st.get("page_type") or 0)
    except Exception:
        biz_ids, page_type = [], 0
    out = {
        "author": str(user.get("screen_name") or ""),
        "author_uid": uid if uid.isdigit() else "",
        "author_url": author_url,
        "text": stext[:600],
        "pics": _status_pics(st),
        "video": vid,
        "has_video": bool(vid) or page_type == 96 or 230444 in (biz_ids or []),
        "created": str(st.get("created_at") or ""),
        "url": _status_url(st),
        "truncated": (bool(st.get("isLongText"))
                      or bool(st.get("truncated"))
                      or stext.endswith("...")),
    }
    if links:
        out["links"] = links
    # 转发链：把被转发原博逐层带上（每层带作者 uid/url），前端才能把每个用户名渲染成主页链接
    if depth < 4:
        rt = st.get("retweeted_status")
        if isinstance(rt, dict):
            rb = _status_brief(rt, depth + 1)
            if rb["text"] or rb["author"]:
                out["rt"] = rb
    return out


def _search_card_from_url_object(obj: dict, info: dict) -> dict | None:
    """微博「搜索」类分享（media_type=13 的 url_object）：把搜索词与摘要展示出来。

    两种对象共用这张卡：
    ① 普通「搜索」分享：info.url_long 是旧的 weibo.com/p/230958type=1&q=... 形式，
       title/description 为空，真正可读的信息在 object.object.display_name（搜索词）、
       object.object.summary（如「1000+条最新讨论」）和 target_url（s.weibo.com/weibo?q=...）。
    ② 「微博智搜」分享（object_type=ai_summary）：display_name / title_main 是搜索词，
       summary 是 AI 摘要，链接只有 sinaweibo://searchall 的 applink（没有 s.weibo.com
       链接）。不认它就会掉进后面的通用网页分支 —— title/description 都是空的，卡片上
       只有摘要正文、没有搜索词（也不能拿摘要当搜索词）。
    """
    outer = obj.get("object") if isinstance(obj.get("object"), dict) else {}
    inner = outer.get("object") if isinstance(outer.get("object"), dict) else {}
    links = inner.get("links") if isinstance(inner.get("links"), dict) else {}
    actions = inner.get("action") if isinstance(inner.get("action"), list) else []
    outer_actions = outer.get("actions") if isinstance(outer.get("actions"), list) else []
    def _is_search_url(u: str) -> bool:
        try:
            pu = urlparse(u)
        except Exception:
            return False
        host = (pu.hostname or "").lower()
        return host == "s.weibo.com" and bool(parse_qs(pu.query).get("q"))
    def _query_of_url(u: str) -> str:
        """链接里的搜索词：?q=…；applink 包装（?url=sinaweibo://searchall?…&q=…）往里再解一层。"""
        try:
            qv = (parse_qs(urlparse(u).query).get("q") or [""])[0].strip()
            if qv:
                return qv
            for nest in parse_qs(urlparse(u).query).get("url") or []:
                qv = (parse_qs(urlparse(nest).query).get("q") or [""])[0].strip()
                if qv:
                    return qv
        except Exception:
            pass
        return ""
    is_ai_summary = (
        str(outer.get("object_type") or "").strip().lower() == "ai_summary"
        or str(inner.get("object_type") or "").strip().lower() == "ai_summary"
    )
    is_search = is_ai_summary or any(str(a).lower() == "search" for a in actions)
    if not is_search:
        for a in outer_actions:
            if not isinstance(a, dict):
                continue
            params = a.get("params") if isinstance(a.get("params"), dict) else {}
            scheme = str(params.get("scheme") or "")
            if str(a.get("name") or "") == "搜索" or "searchall" in scheme or "s.weibo.com" in scheme:
                is_search = True
                break
    raw_targets = [
        inner.get("target_url"), links.get("url"), inner.get("url"),
        info.get("url_long") if isinstance(info, dict) else None,
        obj.get("url_ori"),
    ]
    targets = [str(u).strip() for u in raw_targets
               if isinstance(u, str) and u.strip().startswith(("http://", "https://"))]
    if not is_search and not any(_is_search_url(u) for u in targets):
        return None
    search_url = next((u for u in targets if _is_search_url(u)), "")
    query = ""
    for v in (inner.get("display_name"), links.get("display_name"),
              inner.get("title_main"), outer.get("display_name")):
        if isinstance(v, str) and v.strip():
            query = v.strip()
            break
    if not query:
        for u in ([search_url] if search_url else []) + targets:
            query = _query_of_url(u)
            if query:
                break
    if not query:
        return None
    if not search_url:
        # 智搜的链接只带 sinaweibo:// 的 applink；给一个浏览器能打开的智搜搜索页
        base = ("https://s.weibo.com/aisearch?q=" if is_ai_summary
                else "https://s.weibo.com/weibo?q=")
        search_url = base + _urlquote(query, safe="")
    summary = inner.get("summary")
    if not isinstance(summary, str) or not summary.strip():
        summary = outer.get("summary") if isinstance(outer.get("summary"), str) else ""
    summary = summary.strip()
    if summary == query:
        summary = ""
    return {
        "url": share_https_url(search_url),
        "title": query[:200],
        "desc": summary[:300],
        "pic": "",
        "kind": "search",
        "query": query[:200],
    }


def _article_card_from_url_object(obj: dict, info: dict) -> dict | None:
    """微博头条文章分享（url_objects.object.object_type == "article"）。

    raw 的 object.object 里带 display_name（标题）、create_at（发布时间）、author（作者）、
    summary / article_summary（摘要正文，有时为空）、image（封面）、url；
    老的新浪博客文章也走这个结构（summary 通常有摘要正文）。离线提取，无需联网。
    """
    outer = obj.get("object") if isinstance(obj.get("object"), dict) else {}
    inner = outer.get("object") if isinstance(outer.get("object"), dict) else {}
    is_article = (str(outer.get("object_type") or "").strip().lower() == "article"
                  or str(inner.get("object_type") or "").strip().lower() == "article")
    if not is_article:
        return None
    title = str(inner.get("display_name") or inner.get("title") or "").strip()
    if not title:
        return None
    desc = ""
    for k in ("summary", "article_summary"):
        v = inner.get(k)
        if isinstance(v, str) and v.strip():
            desc = v.strip()
            break
    author = inner.get("author") if isinstance(inner.get("author"), dict) else {}
    author_name = str(author.get("display_name") or author.get("screen_name") or "").strip()
    author_uid = str(author.get("id") or "").strip()
    if not author_uid.isdigit():
        author_uid = ""
    img = inner.get("image") if isinstance(inner.get("image"), dict) else {}
    pic = str(img.get("url") or "").strip()
    if not pic:
        fi = inner.get("full_image") if isinstance(inner.get("full_image"), dict) else {}
        pic = str(fi.get("url") or "").strip()
    url = str(inner.get("url") or "").strip()
    if not url.lower().startswith(("http://", "https://")):
        url = str(info.get("url_long") or obj.get("url_ori") or "").strip()
    return {
        "url": share_https_url(url),
        "title": title[:200],
        "desc": desc[:500],
        "pic": pic,
        "kind": "article",
        "author": author_name,
        "author_uid": author_uid,
        "author_url": ("https://weibo.com/u/%s" % author_uid) if author_uid else "",
        "created": str(inner.get("create_at") or "").strip(),
    }


def _cards_from_url_objects(uo_json: str) -> list[dict]:
    cards = []
    for obj in _jload(uo_json, []) or []:
        if not isinstance(obj, dict):
            continue
        url = share_https_url(str(obj.get("url_ori") or ""))
        info = obj.get("info")
        if isinstance(info, dict):
            long_url = share_https_url(str(info.get("url_long") or ""))
            # 短链（t.cn）优先换成展开后的长链：点击直达原站，预览缓存也稳定
            if long_url.lower().startswith(("http://", "https://")) and (
                    not url or re.match(r"^https?://t\.cn/", url, re.IGNORECASE)):
                url = long_url
            url = share_https_url(url or str(info.get("url_short") or ""))

        # 微博博文分享：url_objects.status 内已带正文（离线提取，无需联网）
        status = obj.get("status")
        if isinstance(status, dict):
            brief = _status_brief(status)
            if brief["text"] or brief["author"]:
                pics = brief["pics"]
                card = {
                    "url": url, "title": brief["author"], "desc": brief["text"],
                    "pic": pics[0]["large"] if pics else "",
                    "pics": pics,
                    "video": brief.get("video"),
                    "has_video": bool(brief.get("has_video")),
                    "kind": "weibo", "author": brief["author"],
                    "author_uid": brief.get("author_uid", ""),
                    "author_url": brief.get("author_url", ""),
                    "created": brief["created"],
                    "truncated": brief["truncated"],
                }
                # 转发微博：status.retweeted_status 里带原博（作者/正文/配图/更内层转发链），一并下发
                rb = brief.get("rt")
                if isinstance(rb, dict) and (rb.get("text") or rb.get("author")):
                    card["rt"] = rb
                cards.append(card)
                continue

        # 微博搜索分享：从 object.object 的 display_name / summary / target_url 提取搜索词
        sc = _search_card_from_url_object(obj, info if isinstance(info, dict) else {})
        if sc:
            cards.append(sc)
            continue

        # 微博头条文章：标题 / 发布时间 / 作者 / 摘要（summary 或 article_summary）/ 封面
        art = _article_card_from_url_object(obj, info if isinstance(info, dict) else {})
        if art:
            cards.append(art)
            continue

        # 其他链接：info 字段 + 浅层 walk 兜底

        title = desc = pic = ""
        if isinstance(info, dict):
            title = str(info.get("title") or info.get("content_title") or "")
            desc = str(info.get("description") or info.get("desc") or info.get("content") or "")

        outer = obj.get("object")
        inner = outer.get("object") if isinstance(outer, dict) else None
        if isinstance(inner, dict):
            name = next((inner[k].strip() for k in ("title", "display_name", "title_main")
                         if isinstance(inner.get(k), str) and inner[k].strip()), "")
            summary = inner["summary"].strip() if isinstance(inner.get("summary"), str) else ""
            if name and (not title.strip() or title.strip() == summary):
                title = name
            if not desc.strip() and summary:
                desc = summary

        def walk(d, depth=0):
            nonlocal title, desc, pic, url
            if not isinstance(d, dict) or depth > 5:
                return
            for k, v in d.items():
                if isinstance(v, str):
                    if not title and k in ("title", "content_title", "page_title", "name"):
                        title = v
                    elif not desc and k in ("description", "desc", "summary"):
                        desc = v
                    elif not pic and k in ("thumbnail_pic", "pic", "thumbnail", "original_pic",
                                           "image_url", "cover_image"):
                        pic = v
                    elif not url and k in ("url", "stream_url", "page_url", "link"):
                        if v.startswith("http"):
                            url = v
                elif isinstance(v, (dict, list)):
                    walk(v, depth + 1)

        walk(obj)
        url = share_https_url(url)
        # 没有标题就不要拿 URL 顶替（卡片底部已有域名一行；裸 URL 当标题很丑）
        cards.append({"url": url, "title": title[:200], "desc": desc[:300], "pic": pic,
                      "kind": "web"})
    for c in cards:
        # 平台 key（bilibili/xiaohongshu/…）：前端据此把「哔哩哔哩」「小红书」这类
        # 换成品牌色徽标，而不是显示裸域名。空串表示普通外链。
        c["platform"] = platform_key(_host_of(c.get("url") or ""))
    return [c for c in cards if c["url"] or c["title"]]


def _links_from_url_objects(uo_json: str) -> list[dict]:
    """url_objects → 正文里的链接清单 [{u: 原文链接, l: 展开长链, p: 平台 key}]。

    消息正文里是 `http://t.cn/xxx` 短链，看不出是哪个平台；展开后的域名才是
    b23.tv / xhslink.com 这类可判断的 host。只收能认出平台的，前端据此把裸链接
    换成品牌色标签（B 站 / 小红书）。
    """
    out = []
    for obj in _jload(uo_json, []) or []:
        if not isinstance(obj, dict):
            continue
        info = obj.get("info") if isinstance(obj.get("info"), dict) else {}
        u = str(obj.get("url_ori") or info.get("url_short") or "").strip()
        l = str(info.get("url_long") or "").strip()
        plat = platform_key(_host_of(l)) or platform_key(_host_of(u))
        if not plat or not (u or l):
            continue
        out.append({"u": u, "l": l, "p": plat})
    return out


def raw_text_of(d) -> str:
    """接口原始报文里的消息正文（不加工：保留 [表情] 码 / 原始 @ / URL / 引用拼接文本 /
    模板占位符）。优先取 raw_json 中的原始 content，其次 recall_text / template，最后退回库内 text。
    供「消息呈现 · 原文」档位与「查看原文」弹窗使用；Python fallback 与 Rust message::raw_text 同口径。
    """
    raw = _jload((d.get("raw_json") if isinstance(d, dict) else "") or "", None)
    def pick(obj):
        if not isinstance(obj, dict):
            return ""
        v = obj.get("content")
        if isinstance(v, str) and v.strip():
            return v
        info = obj.get("info")
        if isinstance(info, dict):
            v = info.get("content")
            if isinstance(v, str) and v.strip():
                return v
            for k in ("recall_text", "template"):
                v = info.get(k)
                if isinstance(v, str) and v.strip():
                    return v
        for k in ("recall_text", "template"):
            v = obj.get(k)
            if isinstance(v, str) and v.strip():
                return v
        return ""
    txt = pick(raw) if isinstance(raw, dict) else ""
    if not txt:
        txt = str((d.get("text") if isinstance(d, dict) else "") or "")
    return txt.strip()


def enrich_row(row: sqlite3.Row, cfg: dict | None = None) -> dict:
    """DB 行 → 前端消息对象。任何异常都退化为最基础字段。"""
    cfg = cfg or settings.get()
    d = dict(row)
    text = d.get("text") or ""
    mtype = int(d.get("media_type") or 0)
    mstype = int(d.get("msg_type") or 321)

    if _native is not None:
        path = d.get("media_local_path") or ""
        local = _media_abs_to_url(cfg, path) if mtype in (1, 5) else ""
        size = _file_size(d.get("fid") or "", path) if mtype == 5 else 0
        note = _recall_note_text(d) if mstype in (331, 344) else ""
        by = recall_map(d.get("gid")).get(str(d.get("mid")))
        result = _native.display_message(json.dumps(d, ensure_ascii=False), local, size, note, by)
        if result is not None:
            return json.loads(result)

    try:
        q = parse_message_text(text)
    except Exception:
        q = {"own": text, "quote": None}

    out = {
        "id": d.get("id"),
        "mid": str(d.get("mid") or ""),
        "gid": d.get("gid"),
        "ts": int(d.get("created_at") or 0),
        "sender_id": d.get("sender_id") or 0,
        "sender_name": d.get("sender_name") or "",
        "avatar": "",
        "msg_type": mstype,
        "msg_type_name": d.get("msg_type_name") or "",
        "media_type": mtype,
        "text": text,
        "raw_text": raw_text_of(d),
        "own_text": q.get("own") if q.get("quote") else text,
        "quote": q.get("quote"),
        "kind": "normal",
        "images": [],
        "file": None,
        "cards": [],
        "links": [],
        "video": None,
        "recall_mids": [],
        "recall_by": d.get("recall_by") or "",
        "system_text": "",
    }

    # 正文里的链接 → 平台（B 站 / 小红书等）：前端把裸 t.cn 短链换成品牌色标签
    try:
        out["links"] = _links_from_url_objects(d.get("url_objects") or "")
    except Exception:
        out["links"] = []

    try:
        avatar = _clean_avatar_url(_avatar_from_raw(d.get("raw_json") or ""))
        if avatar:
            avatar = "/api/proxy?u=" + _urlquote(avatar, safe="")
        out["avatar"] = avatar
    except Exception:
        pass

    # 微博分享（「我发布了新微博，快来围观吧！」）：官方网页版/客户端按**系统消息**显示——
    # 居中胶囊、不发头像，不是本人发言。msg_type=100 全库 2918 条、文本只有这一句，
    # 且 url_objects 全为空（没有可点的原博链接），所以只用「发送者名 + 原文」拼system_text。
    if mstype == 100:
        out["kind"] = "system"
        who = (d.get("sender_name") or "").strip()
        body = (text or "").strip() or "发布了新微博"
        if body.startswith("我"):
            body = body[1:]      # 原文是第一人称「我发布了新微博…」；系统消息里换成发送者名
        out["system_text"] = (who + " " + body) if who else body
        return out

    # 官方「粉丝群」助手：本质是系统通知 → 与撤回同款系统样式
    if int(d.get("sender_id") or 0) in SYSTEM_SENDER_IDS:
        out["kind"] = "system"
        out["system_text"] = text.strip() or "系统通知"
        try:
            raw = _jload(d.get("raw_json") or "", {})
            if not isinstance(raw, dict):
                raw = {}
            # 兼容两种 raw 格式：REST 扁平（data 在顶层）与 CometD 推送（data 在 info 下）
            dat = raw.get("data")
            if not isinstance(dat, dict):
                info = raw.get("info")
                dat = info.get("data") if isinstance(info, dict) else None
            if isinstance(dat, dict):
                for v in dat.values():
                    if isinstance(v, dict):
                        val, sch = v.get("value"), v.get("scheme")
                        if val and isinstance(sch, str) and sch.startswith("http") \
                                and str(val) in text:
                            out["system_link"] = {"text": str(val), "url": sch}
                            break
        except Exception:
            pass
        tmpl, tdat = _raw_template(d)
        if tmpl:
            out["system_template"] = tmpl
            out["system_data"] = tdat if isinstance(tdat, dict) else {}
        return out

    # 模板消息（管理操作 / 成就 / 解除禁言 …）：raw 里带非空 `template` 字段就是微博
    # 服务端下发的**模板通知**，不是用户日常发言（大量普通消息抽样中带 template 的
    # 只有粉丝群助手与本类，普通聊天零命中）。官方客户端一律居中显示、不带头像：
    #   群主 张三 开启了全员禁言 / 李四 被管理员禁言1小时 /
    #   恭喜 XX 首位解锁“…”成就
    # 这种消息的 sender_id 是**当事人**（被禁言的人），按普通发言渲染会出现
    # 「李四：李四 被管理员禁言1小时」这种重复署名的假消息。
    tmpl, tdat = _raw_template(d)
    if tmpl:
        out["kind"] = "system"
        st = text.strip()
        if not st or "{{" in st:      # 原文未渲染（模板占位符还在）时按 raw.data 渲染
            st = _render_template(tmpl, tdat) or st
        out["system_text"] = st or tmpl
        out["system_template"] = tmpl
        out["system_data"] = tdat if isinstance(tdat, dict) else {}
        return out

    # 媒体
    local_url = _media_abs_to_url(cfg, d.get("media_local_path") or "")
    proxy_url = ""
    if d.get("media_orig_url"):
        proxy_url = "/api/proxy?u=" + _urlquote(d["media_orig_url"], safe="")
    pic_urls = []
    for p in _jload(d.get("pic_infos") or "[]", []) or []:
        if isinstance(p, dict):
            u = p.get("original_pic") or p.get("bmiddle_pic") or p.get("thumbnail_pic")
            if isinstance(u, str) and u.startswith("http"):
                pic_urls.append("/api/proxy?u=" + _urlquote(u, safe=""))

    if mstype == 321:
        if mtype == 1:
            out["kind"] = "image"
            if local_url:
                out["images"] = [local_url]
            elif proxy_url:
                out["images"] = [proxy_url]
            lv = _live_photo_payload(d)   # iPhone 实况照片附带的短视频
            if lv:
                out["live"] = lv
        elif mtype == 4:
            out["kind"] = "voice"
            out["voice"] = _voice_payload(d)
        elif mtype == 5:
            name = _file_display_name(text, d.get("media_local_path") or "",
                                      d.get("media_orig_url") or "")
            url = local_url or proxy_url
            if url and _IMAGE_FILE_RE.search(name):
                # 图片附件（.png/.jpg/...）：官方客户端显示为图片消息，这里保持同样口径。
                out["kind"] = "image"
                out["images"] = [url]
            else:
                out["kind"] = "file"
                if url:
                    # name 让服务端回 Content-Disposition（原名、正确的下载/内联方式），
                    # 否则浏览器会拿 /media 下的落盘名或代理 URL 当文件名。
                    url += ("&" if "?" in url else "?") + "name=" + _urlquote(name, safe="")
                out["file"] = {"name": name, "url": url, "local": bool(local_url),
                               # 附件消息编号：前端的「文件设置」点击行为（下载后打开 / 打开本地文件）
                               # 靠它调 /api/files/open；与桌面版同字段
                               "file_mid": str(d.get("mid") or ""),
                               "size": _file_size(d.get("fid") or "",
                                                  d.get("media_local_path") or "")}
        elif mtype == 14:
            out["kind"] = "card"
            out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
            if not out["cards"] and pic_urls:
                out["images"] = pic_urls[:1]
        elif mtype == 15:
            out["kind"] = "minicard"
            out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
            out["images"] = pic_urls[:3]
        elif mtype == 9:
            # 表情包/图片分享（t.cn 链接）：url_objects.object.object.pic_ids 即图片本体（多为 GIF 动图），直接按图片渲染
            pid_list = []
            try:
                for o in _jload(d.get("url_objects") or "[]", []) or []:
                    obj2 = o.get("object") if isinstance(o.get("object"), dict) else {}
                    inner = obj2.get("object") if isinstance(obj2.get("object"), dict) else {}
                    for p in (inner.get("pic_ids") or []):
                        p = str(p or "").strip()
                        if p:
                            pid_list.append(p)
            except Exception:
                pass
            if pid_list:
                out["kind"] = "image"
                out["images"] = [
                    "/api/proxy?u=" + _urlquote("https://wx1.sinaimg.cn/large/%s.gif" % p, safe="")
                    for p in pid_list[:9]
                ]
            else:
                out["kind"] = "normal"
                if pic_urls and not text.strip():
                    out["images"] = pic_urls[:1]
        elif mtype in (10, 13):
            if mtype == 13 and _is_redenvelope(d.get("raw_json")):
                out["kind"] = "redpacket"  # media_type=13 也可能是红包（is_redenvelope=1）
            elif mtype == 13 and "video" not in _object_types(d.get("url_objects") or "[]") \
                    and (d.get("url_objects") or "").strip() not in ("", "[]", "{}"):
                # media_type=13 是「分享卡片」混合类型：公众号文章等网页卡片也走这里。
                # 一律当视频的话，公众号文章会混进「视频」筛选（用户报过）。
                out["kind"] = "card"
                out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
                if not out["cards"] and pic_urls:
                    out["images"] = pic_urls[:1]
            else:
                out["kind"] = "video"
                out["video"] = _video_payload(d)
        elif mtype == 16:
            out["kind"] = "redpacket"
        elif mtype == 11:
            # 外链分享（mt=11）：微博只给短链 + url_long，标题/开头正文靠 /api/linkpreview 补
            #（微信公众号另有专用解析，见 linkpreview._wechat）
            out["kind"] = "card"
            out["cards"] = _cards_from_url_objects(d.get("url_objects") or "[]")
        else:
            out["kind"] = "normal"
            if pic_urls and not text.strip():
                out["images"] = pic_urls[:1]
    else:
        # 非普通消息：系统类
        if mstype in (331, 344):  # 331=实时撤回通知, 344=历史撤回通知
            out["kind"] = "recall"
            # 两种撤回是不同场景：
            #   331 = 实时推来的通知，raw.info.ids 里带原消息 mid → 给那条消息打「已撤回」；
            #   344 = 抓取历史时原文就已经被撤回，服务端把它替换成这条通知（不带原消息 id）。
            #         所以这条通知**就是**那条被撤回的消息本身，没有别的消息可以关联。
            if mstype == 344:
                out["recall_self"] = True
        else:
            # 100（微博分享）在上面的分支已按系统消息提前返回；入群/管理员变更/未知类型同样归系统
            out["kind"] = "system"
        # 系统消息文本：优先模板渲染素材
        tmpl = d.get("template") or ""
        tdata = _jload(d.get("template_data") or "{}", {})
        if tmpl:
            out["system_text"] = _render_template(tmpl, tdata)
        else:
            out["system_text"] = text.strip()
        # 撤回通知（331）：库内 text 列为空，撤回人名称在 raw 的 recall_text
        #（"XX 撤回了一条消息"；管理员撤回为"管理员 XX 撤回了一条成员消息"）。
        # 缺 recall_text 的推送不署名（op_type=0 时 from_uid 实测会被填成收件人自己，
        # 拿 sender_name 兜底会把“别人被撤的图”写成“你自己撤回”），改按原消息作者描述。
        if out["kind"] == "recall" and not out["system_text"]:
            rt = _recall_text_of(d.get("raw_json"))
            if rt:
                # 文案自带撤回人（"XX 撤回" / "管理员 XX 撤回了一条成员消息"）
                out["recall_by"] = (d.get("sender_name") or "").strip()
            else:
                # 推送没写撤回人（op_type=0 时 from_uid 实测会被填成收件人自己）：
                # 不署名，文案改用被撤消息的作者描述。
                rt = _recall_note_text(d)
            out["system_text"] = rt
        out["template"] = tmpl
        out["template_data"] = tdata

    try:
        out["recall_mids"] = [str(x) for x in _jload(d.get("recall_mids") or "[]", [])]
    except Exception:
        pass

    # 被撤回标记：mid 命中某条撤回通知（331）的 recall_mids
    try:
        rm = recall_map(d.get("gid"))
        if rm:
            mid_s = str(d.get("mid"))
            if mid_s in rm:
                out["recalled"] = True
                out["recalled_by"] = rm[mid_s]
    except Exception:
        pass

    # 表态（态度/点赞）
    try:
        out["attitudes"] = extract_attitudes(d)
    except Exception:
        out["attitudes"] = []

    return out


_TMPL_VAR = re.compile(r"\{\{([A-Za-z0-9_]+)\.DATA\}\}")


def _raw_template(d: dict) -> tuple[str, dict]:
    """raw 里的「模板消息」标记 → (template, data)；普通发言返回 ("", {})。

    微博服务端下发的模板通知（管理操作 / 成就 / 等级 / 红包 …）带 `template` 字段，
    两种格式：REST 扁平（template/data 在顶层）与实时 CometD 推送（包在 info 下）。
    普通聊天消息没有这个字段（全库实测 100 万+ 条零命中）。
    """
    raw = _jload(d.get("raw_json") or "", {})
    if not isinstance(raw, dict):
        return "", {}
    for src in (raw, raw.get("info")):
        if isinstance(src, dict):
            t = src.get("template")
            if isinstance(t, str) and t.strip():
                dat = src.get("data")
                return t.strip(), dat if isinstance(dat, dict) else {}
    return "", {}


def _render_template(tmpl: str, tdata: dict) -> str:
    def sub(m):
        key = m.group(1)
        v = tdata.get(key)
        if isinstance(v, dict):
            return str(v.get("value") or "")
        return str(v if v is not None else "")
    try:
        return _TMPL_VAR.sub(sub, tmpl).strip()
    except Exception:
        return tmpl


# ── 查询 ─────────────────────────────────────────────────────

_cache_lock = threading.Lock()
_stats_cache: dict = {}
_members_cache: dict = {}
_senders_cache: dict = {}    # (gid, limit) -> (ts, items)


def _gids_clause(gids) -> tuple[str, list]:
    """构造 gid 过滤片段：单个 gid → ('gid=?', [g])；列表 → ('gid IN (?,?)', [..])。"""
    if isinstance(gids, (list, tuple, set)):
        lst = [int(g) for g in gids if int(g)]
        if not lst:
            return "gid IS NULL", []
        if len(lst) == 1:
            return "gid=?", [lst[0]]
        marks = ",".join("?" * len(lst))
        return f"gid IN ({marks})", lst
    return "gid=?", [int(gids)]


def _time_hint(gids) -> str:
    """按时间序取消息时的索引提示（单群钉 (gid, created_at)，多群交给规划器）。

    单群必须钉住 gid 索引：只钉 idx_msg_ctime 时 `WHERE gid=?` 退化成按时间
    全表倒扫再逐行丢行 —— 消息密集的群很快凑够一页，稀疏群却要扫穿整库。
    使用 idx_msg_gid_ctime 可直接定位到本群的时间范围，减少稀疏群的扫描。
    多群（合并时间线）不能钉 gid 索引再强排序，交给规划器做 IN 归并。
    """
    g = gids if isinstance(gids, (list, tuple, set)) else [gids]
    try:
        n = len([x for x in g if int(x)])
    except Exception:
        n = 0
    return " INDEXED BY idx_msg_gid_ctime" if n == 1 else ""


def _fetch_rows(gids, ids: list[int]) -> list[dict]:
    if not ids:
        return []
    cfg = settings.get()
    gsql, gparam = _gids_clause(gids)
    if _native is not None:
        return [enrich_row(r, cfg) for r in _native.fetch(cfg["db_path"], gparam, ids)]
    conn = connect_ro()
    try:
        marks = ",".join("?" * len(ids))
        rows = _message_query(conn,
            f"SELECT {_COLS} FROM messages WHERE id IN ({marks}) AND {gsql}",
            (*ids, *gparam)).fetchall()
    finally:
        conn.close()
    by_id = {r["id"]: r for r in rows}
    ordered = [by_id[i] for i in ids if i in by_id]
    return [enrich_row(r, cfg) for r in ordered]


def unread_counts(gids, read_map: dict | None = None) -> dict[int, int]:
    """各群「晚于本地已读水位」的消息条数（前端角标/胶囊的校准值）。

    口径与 `group_overview()` 完全一致：`COUNT(*) WHERE gid=? AND created_at>水位`。
    只 COUNT、不取消息，给前端在切群/回到窗口/读完一批之后校准用。

    ``gids`` 允许单个群号或任何可迭代对象：调用方（HTTP 层）做严格校验，
    这里再归一一次，避免把 int 直接丢进 `for` 循环抛 TypeError。
    """
    read_map = read_map or {}
    if isinstance(gids, (int, str)) or not hasattr(gids, "__iter__"):
        gids = [gids]
    wanted: list[int] = []
    for gid in gids:
        try:
            g = int(gid)
        except (TypeError, ValueError):
            raise ValueError(f"群号无效：{gid!r}")
        if g not in wanted:
            wanted.append(g)
    if _native is not None:
        return _native.unread(settings.get()["db_path"], {g: int(read_map.get(g) or 0) for g in wanted})
    conn = connect_ro()
    try:
        out: dict[int, int] = {}
        for g in wanted:
            ts = int(read_map.get(g) or 0)
            out[g] = _q(conn,
                """SELECT COUNT(*) FROM messages INDEXED BY idx_msg_gid_ctime
                   WHERE gid=? AND created_at>?""", (g, ts)).fetchone()[0]
        return out
    finally:
        conn.close()


def page(gids, before_ts: int | None = None, before_id: int | None = None,
         limit: int = 60) -> list[dict]:
    """按时间倒序翻页取更早消息；返回按时间正序的结果。gids 可为单群或列表（合并视图）。"""
    gsql, gparam = _gids_clause(gids)
    if _native is not None:
        cfg = settings.get()
        cursor = None if before_ts is None else (int(before_ts), int(before_id or 0))
        rows = _native.page(cfg["db_path"], gparam, False, limit, cursor)
        return [enrich_row(r, cfg) for r in rows]
    hint = _time_hint(gids)
    conn = connect_ro()
    try:
        if before_ts is not None:
            rows = _q(conn,
                f"""SELECT id FROM messages{hint} WHERE {gsql}
                   AND (created_at < ? OR (created_at = ? AND id < ?))
                   ORDER BY created_at DESC, id DESC LIMIT ?""",
                (*gparam, before_ts, before_ts, before_id or (1 << 62), limit)).fetchall()
        else:
            rows = _q(conn,
                f"""SELECT id FROM messages{hint} WHERE {gsql}
                   ORDER BY created_at DESC, id DESC LIMIT ?""",
                (*gparam, limit)).fetchall()
        ids = [r["id"] for r in rows][::-1]
    finally:
        conn.close()
    return _fetch_rows(gids, ids)


def newer_than(gids, after_ts: int, limit: int = 200,
               after_id: int | None = None) -> list[dict]:
    """取 after_ts 之后的消息（升序），游标 = (created_at, id)。

    只用 created_at 卡边界时，若页末有 N 条同一毫秒的消息，下一次请求会把
    同一批原样再返回一遍 —— 前端去重后判定「没有更多」，积压超过一页就永远
    补不上。
    after_id 与 page() 的向前翻页用同一套复合游标。
    """
    gsql, gparam = _gids_clause(gids)
    if _native is not None:
        cfg = settings.get()
        cursor = None if after_ts is None else (int(after_ts), int(after_id or 0))
        rows = _native.page(cfg["db_path"], gparam, True, limit, cursor)
        return [enrich_row(r, cfg) for r in rows]
    hint = _time_hint(gids)
    conn = connect_ro()
    try:
        if after_id:
            rows = _q(conn,
                f"""SELECT id FROM messages{hint} WHERE {gsql}
                   AND (created_at > ? OR (created_at = ? AND id > ?))
                   ORDER BY created_at ASC, id ASC LIMIT ?""",
                (*gparam, int(after_ts), int(after_ts), int(after_id), limit)).fetchall()
        else:
            rows = _q(conn,
                f"""SELECT id FROM messages{hint} WHERE {gsql} AND created_at >= ?
                   ORDER BY created_at ASC, id ASC LIMIT ?""",
                (*gparam, after_ts, limit)).fetchall()
        ids = [r["id"] for r in rows]
    finally:
        conn.close()
    return _fetch_rows(gids, ids)


def around(gids, mid: str, before: int = 30, after: int = 30) -> dict:
    gsql, gparam = _gids_clause(gids)
    if _native is not None:
        cfg = settings.get()
        rows = _native.around(cfg["db_path"], gparam, str(mid), before, after)
        return {"items": [enrich_row(r, cfg) for r in rows], "mid": str(mid)}
    hint = _time_hint(gids)
    conn = connect_ro()
    try:
        row = conn.execute(
            f"SELECT id, created_at FROM messages WHERE {gsql} AND mid=?",
            (*gparam, str(mid))).fetchone()
        if not row:
            return {"items": [], "mid": str(mid)}
        ts, rid = row["created_at"], row["id"]
        older = _q(conn,
            f"""SELECT id FROM messages{hint} WHERE {gsql}
               AND (created_at < ? OR (created_at = ? AND id < ?))
               ORDER BY created_at DESC, id DESC LIMIT ?""",
            (*gparam, ts, ts, rid, before)).fetchall()
        newer = _q(conn,
            f"""SELECT id FROM messages{hint} WHERE {gsql}
               AND (created_at > ? OR (created_at = ? AND id > ?))
               ORDER BY created_at ASC, id ASC LIMIT ?""",
            (*gparam, ts, ts, rid, after)).fetchall()
        ids = [r["id"] for r in older][::-1] + [rid] + [r["id"] for r in newer]
    finally:
        conn.close()
    return {"items": _fetch_rows(gids, ids), "mid": str(mid)}


def day(gids, date_str: str, limit: int = 500) -> dict:
    """取指定日期（北京时间）的消息，从当天开始顺序加载。gids 可为单群或列表。"""
    dt = datetime.strptime(date_str, "%Y-%m-%d").replace(tzinfo=TZ)
    ts0 = int(dt.timestamp() * 1000)
    ts1 = ts0 + 86400000
    gsql, gparam = _gids_clause(gids)
    if _native is not None:
        cfg = settings.get()
        rows, total = _native.day(cfg["db_path"], gparam, ts0, limit)
        return {"items": [enrich_row(r, cfg) for r in rows], "total": total, "date": date_str,
                "day_ts": ts0}
    hint = _time_hint(gids)
    conn = connect_ro()
    try:
        total = _q(conn,
            f"SELECT COUNT(*) FROM messages{hint} WHERE {gsql} AND created_at>=? AND created_at<?",
            (*gparam, ts0, ts1)).fetchone()[0]
        rows = _q(conn,
            f"""SELECT id FROM messages{hint}
               WHERE {gsql} AND created_at>=? AND created_at<? 
               ORDER BY created_at ASC, id ASC LIMIT ?""",
            (*gparam, ts0, ts1, limit)).fetchall()
        ids = [r["id"] for r in rows]
    finally:
        conn.close()
    return {"items": _fetch_rows(gids, ids), "total": total, "date": date_str,
            "day_ts": ts0}


def latest_ts(gid: int) -> int:
    """该群库内最新消息时间戳（毫秒）；无数据返回 0。"""
    if _native is not None:
        try:
            return _native.latest(settings.get()["db_path"], int(gid))
        except RuntimeError:
            return 0
    conn = connect_ro()
    try:
        row = _q(conn,
            "SELECT created_at FROM messages INDEXED BY idx_msg_gid_ctime WHERE gid=? "
            "ORDER BY created_at DESC, id DESC LIMIT 1", (gid,)).fetchone()
        return int(row["created_at"]) if row else 0
    except Exception:
        return 0
    finally:
        conn.close()


def by_mids(mids: list) -> list[dict]:
    """按 mid 列表批量取消息（撤回存档查看等）。"""
    mids = [str(m).strip() for m in (mids or []) if str(m).strip()][:30]
    if not mids:
        return []
    marks = ",".join("?" * len(mids))
    if _native is not None:
        rows = _native.by_mids(settings.get()["db_path"], [str(m) for m in mids], None)
    else:
        conn = connect_ro()
        try:
            rows = _message_query(conn,
                f"SELECT {_COLS} FROM messages WHERE mid IN ({marks})", mids).fetchall()
        finally:
            conn.close()
    out = []
    for d in rows:
        try:
            out.append(enrich_row(d))
        except Exception:
            pass
    return out


# ── 高级筛选口径 ────────────────────────────────────────────
# 必须与 enrich_row 的 kind 判定一致，否则「筛图片」会出现视频、筛红包混进视频。
# 红包的两种存法：media_type=16 直接是红包；media_type=13 要再看 raw 的
# is_redenvelope。平台/域名分页和 facets 的权威判定是 Python `_is_redpacket`
# （兼容紧凑 JSON、info/data 嵌套、字符串和布尔值）；下面这个 LIKE 只留给类型
# 筛选做 SQL 快速预筛，不能用来判断平台/域名候选。
_RP_RAW = '%"is_redenvelope": 1%'
_RP_SQL = f"(media_type IN (13,16) AND (media_type=16 OR raw_json LIKE '{_RP_RAW}'))"
KIND_SQL = {
    "text":      f"(media_type=0 AND msg_type=321 AND sender_id NOT IN ({_SYS_SENDER_SQL}))",
    "image":     "(media_type=1)",
    "video":     f"(media_type IN (10,13) AND (media_type=10 OR url_objects LIKE '%\"object_type\": \"video\"%' OR TRIM(url_objects) IN ('','[]','{{}}')) AND raw_json NOT LIKE '{_RP_RAW}')",
    "voice":     "(media_type=4)",
    "file":      "(media_type=5)",
    "link":      f"(media_type IN (11,13,14) AND (media_type IN (11,14) OR (url_objects NOT LIKE '%\"object_type\": \"video\"%' AND TRIM(url_objects) NOT IN ('','[]','{{}}') AND raw_json NOT LIKE '{_RP_RAW}')) AND msg_type=321)",
    "mini":      "(media_type=15)",
    "emoji":     "(media_type=9)",
    "redpacket": f"(media_type IN (13,16) AND (media_type=16 OR raw_json LIKE '{_RP_RAW}'))",
    "weibo":     "(msg_type=100)",
    "recall":    "(msg_type IN (331,344))",
    "system":    "(msg_type IN (320,322,323,324,325,327,333,335,337,421,429,499))",
    "assistant": f"(sender_id IN ({_SYS_SENDER_SQL}))",
}

# 「更多条件」：可叠加（AND）。引用的存储格式是「被引用」+ 一行 - - - 分隔；
# 表情 token 形如 [/ee8c92.png]；表态是官方点赞/态度数据。
FLAG_SQL = {
    "quote":    "(text LIKE '%「%' AND (text LIKE '%- - -%' OR text LIKE '%---%'))",
    "mention":  "(text LIKE '%@%')",
    "link":     "(url_objects NOT IN ('','[]','{}') OR text LIKE '%http%')",
    "emoji":    "(text LIKE '%[/ee%')",
    "attitude": ("((attitude_data LIKE '%_wcd_live_attitude%'"
                 " AND attitude_data NOT LIKE '%\"attitudes\": []%')"
                 " OR (attitude_data NOT LIKE '%_wcd_live_attitude%'"
                 " AND (attitude_data NOT IN ('','{}')"
                 " OR raw_json LIKE '%\"attitudes\": [{%')))"),
    "long":     "(length(text) >= 100)",
    "media":    "(fid != '')",
}

# 时段筛选（东八区本地小时）
HOUR_TOKENS = {
    "night": tuple(range(0, 6)),       # 凌晨 00-06
    "morning": tuple(range(6, 12)),    # 上午 06-12
    "afternoon": tuple(range(12, 18)),  # 下午 12-18
    "evening": tuple(range(18, 24)),   # 晚上 18-24
}


_MEDIA_KINDS = {"image", "video", "voice", "file", "link", "mini", "emoji", "redpacket"}
_STYPE_KINDS = {"weibo", "recall", "system", "assistant"}


def _search_hint(q: str, filters: dict | None, sender_id: int | None = None) -> str:
    """选索引提示：让每个组合都走「候选最少」的那个索引。

    历史上这里只看 q：有关键词就钉搜索覆盖索引。但 q + 稀有类型（视频/文件）会让
    搜索索引可能要扫描大量行才能凑齐一页。这里按候选规模估算：
    平台 / 类型 / 扩展名 / 表态各自有更小的索引时，先走小索引再逐行比 q
    没有较小的候选集时使用搜索覆盖索引。
    """
    f = filters or {}
    kinds = set(f.get("kinds") or [])
    flags = set(f.get("flags") or [])
    platform = (f.get("platform") or "").strip().lower()
    domain = (f.get("domain") or "").strip().lower()
    ext = (f.get("ext") or "").strip().lower().lstrip(".")
    cands: list[tuple[int, str]] = []

    def add_kind_hint(k: str):
        if k in _KIND_COVER:
            cands.append((KIND_EST.get(k, 50000), _KIND_COVER[k]))
        elif k in ("image", "video", "voice", "file", "link", "mini", "emoji", "redpacket"):
            cands.append((KIND_EST.get(k, 50000), "idx_msg_gid_mtype_ctime"))
        elif k in ("weibo", "recall", "system"):
            cands.append((KIND_EST.get(k, 5000), "idx_msg_gid_stype_ctime"))
        elif k == "assistant":
            cands.append((KIND_EST[k], "idx_msg_gid_sender_ctime"))

    if q:
        if platform in PLATFORMS:
            cands.append((PLATFORM_EST.get(platform, 5000), "idx_msg_link_host"))
        if domain:
            cands.append((3000, "idx_msg_link_host"))
        if len(kinds) == 1:
            add_kind_hint(next(iter(kinds)))
        if ext:
            cands.append((KIND_EST["file"], "idx_msg_gid_mtype_ctime"))
        if "attitude" in flags:
            cands.append((6606, "idx_msg_attitude"))
        if cands:
            cands.sort()
            return " INDEXED BY " + cands[0][1]
        return f" INDEXED BY {SEARCH_INDEX}"

    # 无关键词：优先让低命中条件走类型/平台索引；高频条件仍用时间索引（扫几十行就够）
    if platform in PLATFORMS or domain:
        return " INDEXED BY idx_msg_link_host"
    if len(kinds) == 1:
        k = next(iter(kinds))
        # 单类型 + 另一个低命中条件（例如 图片+含引用）：类型索引先把候选压到几万行
        if flags and k in _KIND_COVER:
            return " INDEXED BY " + _KIND_COVER[k]
        if flags and k in ("image", "video", "voice", "file", "link", "mini", "emoji", "redpacket"):
            return " INDEXED BY idx_msg_gid_mtype_ctime"
        if flags and k in ("weibo", "recall", "system"):
            return " INDEXED BY idx_msg_gid_stype_ctime"
    if "attitude" in flags and not kinds:
        return " INDEXED BY idx_msg_attitude"
    if kinds == {"assistant"} or (sender_id and not kinds):
        return " INDEXED BY idx_msg_gid_sender_ctime"
    if kinds and kinds <= {"system", "recall"}:
        return " INDEXED BY idx_msg_gid_stype_ctime"
    # 视频/红包的判定含 raw_json LIKE，时间索引无法提前停
    if len(kinds) == 1 and kinds <= {"video", "redpacket"}:
        return " INDEXED BY idx_msg_gid_mtype_ctime"
    return ""


def _search_sql(gid: int | None, q: str, sender_id: int | None = None,
                ts_from: int | None = None, ts_to: int | None = None,
                limit: int = 50, order: str = "desc",
                cursor_ts: int | None = None, cursor_id: int | None = None,
                filters: dict | None = None):
    """构造搜索 SQL（独立出来便于用 EXPLAIN QUERY PLAN 测量真实查询）。"""
    q = (q or "").strip()
    asc = str(order or "desc").lower() == "asc"
    # 有关键词时钉住覆盖索引：LIKE 仍要逐行比，但只在 (gid, created_at, id, text)
    # 索引里比，不读主表；排序也顺着索引走（索引不存在时 _q 会自动去掉提示）。
    hint = _search_hint(q, filters, sender_id)
    sql = f"SELECT id FROM messages{hint} WHERE 1=1"
    params: list = []
    if q:
        sql += " AND text LIKE ? ESCAPE '\\'"
        params.append(f"%{_like_esc(q)}%")
    if gid:
        gsql, gparam = _gids_clause(gid)
        sql += f" AND {gsql}"
        params.extend(gparam)
    if sender_id:
        sql += " AND sender_id=?"
        params.append(int(sender_id))
    if ts_from:
        sql += " AND created_at>=?"
        params.append(int(ts_from))
    if ts_to:
        sql += " AND created_at<?"
        params.append(int(ts_to))
    f = filters or {}
    kinds = [k for k in (f.get("kinds") or []) if k in KIND_SQL]
    if kinds:
        sql += " AND (" + " OR ".join(KIND_SQL[k] for k in kinds) + ")"
    for fl in (f.get("flags") or []):
        if fl == "at_me":
            nm = (f.get("at_name") or "").strip()
            if nm:
                # 完整提及：@测试员 不能命中 @测试员二号；句末、空格、标点都算边界。
                # 中文昵称里的 \w 在 Python re 里包含汉字，正好用来挡“二号”这种后缀。
                pat = (r"(?<![0-9A-Za-z_])" + re.escape("@" + nm) + r"(?!\w)")
                sql += " AND text REGEXP ?"
                params.append(pat)
                own = int(f.get("own_uid") or 0)
                if own:                      # 「@我」不含自己发的消息
                    sql += " AND sender_id != ?"
                    params.append(own)
            continue
        cond = FLAG_SQL.get(fl)
        if cond:
            sql += " AND " + cond
    ext = (f.get("ext") or "").strip().lower().lstrip(".")
    if ext:
        sql += " AND media_type=5 AND lower(text) LIKE ? ESCAPE '\\'"
        params.append("%." + _like_esc(ext))
    domain = (f.get("domain") or "").strip().lower()
    platform = (f.get("platform") or "").strip().lower()
    if platform in PLATFORMS:
        pcond, pparams = _platform_clause(platform)
        sql += " AND " + pcond
        params.extend(pparams)
    if domain:
        if domain.startswith("www."):
            domain = domain[4:]
        sql += " AND link_host != '' AND link_host=?"
        params.append(domain)
    hours = sorted({h for tok in (f.get("hours") or [])
                    for h in HOUR_TOKENS.get(tok, ())})
    if hours:
        marks = ",".join("?" * len(hours))
        sql += (" AND CAST(((created_at/1000 + 28800) % 86400) / 3600 AS INTEGER)"
                f" IN ({marks})")
        params.extend(hours)
    for word in (f.get("exclude") or [])[:5]:
        sql += " AND text NOT LIKE ? ESCAPE '\\'"
        params.append("%" + _like_esc(word) + "%")
    if cursor_ts:
        if cursor_id:
            op = ">" if asc else "<"
            # 行值比较：让 SQLite 直接把游标变成索引范围（gid=? AND created_at<?），
            # 而不是「OR 条件 + 从头扫」。有关键词时这是第二页以后快慢的关键：
            # 避免深页继续扫描已经翻过的范围。
            sql += f" AND (created_at, id) {op} (?, ?)"
            params.extend([int(cursor_ts), int(cursor_id)])
        else:
            sql += " AND created_at " + (">" if asc else "<") + " ?"
            params.append(int(cursor_ts))
    sql += " ORDER BY created_at " + ("ASC, id ASC" if asc else "DESC, id DESC") + " LIMIT ?"
    params.append(int(limit))
    return sql, params, asc


def _like_esc(s: str) -> str:
    """LIKE 参数转义（配合 ESCAPE '\\\\'）。"""
    return str(s).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def search(gid: int | None, q: str, sender_id: int | None = None,
           ts_from: int | None = None, ts_to: int | None = None,
           limit: int = 50, order: str = "desc",
           cursor_ts: int | None = None, cursor_id: int | None = None,
           filters: dict | None = None) -> list[dict]:
    """子串（LIKE '%关键词%'）检索 + 高级筛选。q 为空也能只按筛选条件浏览。

    order：desc=最新在前（默认），asc=最早在前。
    cursor_ts/cursor_id 是「继续往下翻」的游标，用 (created_at, id) 复合比较，
    同一毫秒里有多条也不会重复或漏掉；比较方向随 order 翻转。

    filters 支持：
      kinds   内容类型（text/image/video/voice/file/link/mini/emoji/redpacket/weibo/recall/system）
      flags   更多条件（quote/mention/link/emoji/attitude/long/media）
      ext     文件扩展名（pdf/epub/zip…）
      domain  链接域名（bilibili.com…）
      hours   时段（night/morning/afternoon/evening）
      exclude 排除词列表（任一命中即排除）

    为什么不用 FTS5：FTS 是分词匹配，"关键词" 搜不到 "关键词们"、也搜不到
    处于词中间的片段；本工具的搜索语义是**子串包含**（用户习惯搜片段）。
    代价是全表扫描，但扫描走 idx_msg_search 覆盖索引（只读 text，不回主表读
    raw_json）；有命中的查询提前停，零命中需扫完索引。
    详见 docs/SEARCH-PERFORMANCE.md。
    """
    q = (q or "").strip()
    f = filters or {}
    active = any(f.get(k) for k in
                 ("kinds", "flags", "ext", "domain", "platform", "hours", "exclude"))
    if not q and not sender_id and not ts_from and not ts_to and not active:
        return []
    if _native is not None and gid:
        cfg = settings.get()
        options = dict(q=q, sender_id=sender_id, ts_from=ts_from, ts_to=ts_to,
                       order=order, cursor_ts=cursor_ts, cursor_id=cursor_id,
                       limit=limit, filters=f)
        rows = _native.search(cfg["db_path"], _gids_clause(gid)[1], json.dumps(options))
        out = [enrich_row(r, cfg) for r in rows]
        if f.get("platform") or f.get("domain"):
            out = [m for m in out if m.get("kind") != "redpacket"]
        return out
    # 「平台 / 域名」筛选先用 link_host 索引取候选。红包
    # （mt=13/16 + raw_json.is_redenvelope=1）也带微博域名链接，SQL 里排除它得逐行读
    # raw_json，需要对候选回表读取。先按 rowid 取出当前一批
    # 再判定是否为红包，剔除后补齐到 limit，最后统一富化。
    drop_rp = bool(f.get("platform") or f.get("domain"))
    want = max(1, int(limit))
    # 平台/域名要先在 SQL 里走 link_host 索引取出候选，再按 rowid 剔红包。
    # 如果最新一批全是红包，必须继续沿 (created_at,id) 往前补，直到凑够一页或
    # 候选真正耗尽；固定补 6 批会在「300 条红包 + 3 条普通链接」时直接返回空。
    batch = max(want, 200) if drop_rp else want
    picked: list[int] = []
    seen: set[int] = set()
    gids, ts_of = {}, {}          # 可能跨轮补取，映射要累积
    cur_ts, cur_id = cursor_ts, cursor_id
    while True:
        sql, params, asc = _search_sql(gid, q, sender_id, ts_from, ts_to,
                                       batch, order, cur_ts, cur_id, filters)
        conn = connect_ro()
        try:
            rows = _q(conn, sql, params).fetchall()
            ids = [r["id"] for r in rows]
            rp = set()
            if ids:
                marks = ",".join("?" * len(ids))
                # 普通搜索不必读 raw_json；只有平台/域名需要按红包判定补页。
                cols = "id,gid,created_at,media_type,raw_json" if drop_rp else "id,gid,created_at"
                for r in conn.execute(
                        f"SELECT {cols} FROM messages WHERE id IN ({marks})", ids):
                    gids[r["id"]] = r["gid"]
                    ts_of[r["id"]] = r["created_at"]
                    # 与聊天渲染同一个判定；在截取 want 条之前剔除，不能先截页再补判。
                    if drop_rp and _is_redpacket(r["media_type"], r["raw_json"]):
                        rp.add(r["id"])
        finally:
            conn.close()
        # 游标理论上不会重复；保险起见仍按 id 去重，并据此判断本轮是否还有进展。
        fresh = [i for i in ids if i not in seen]
        seen.update(fresh)
        picked.extend(i for i in fresh if not (drop_rp and i in rp))
        if len(picked) >= want or len(rows) < batch:
            break
        if not fresh:
            break
        last = rows[-1]["id"]
        next_ts = ts_of.get(last)
        if next_ts is None:
            break
        if cur_ts == next_ts and cur_id == last:
            break
        cur_ts, cur_id = next_ts, last
    picked = picked[:want]
    # 按分组取行
    out: list[dict] = []
    by_gid: dict[int, list[int]] = {}
    for i in picked:
        by_gid.setdefault(gids.get(i, gid or 0), []).append(i)
    for g, idlist in by_gid.items():
        out.extend(_fetch_rows(g, idlist))
    if drop_rp:      # 兜底：判定口径以 enrich_row 的 kind 为准
        out = [m for m in out if m.get("kind") != "redpacket"]
    out.sort(key=lambda m: (m["ts"], m["id"] or 0), reverse=not asc)
    return out[:want]


def _file_ext(name: str) -> str:
    """从附件文件名取扩展名（小写、1~8 位字母数字）；取不到返回空串。"""
    s = (name or "").strip()
    if "." not in s:
        return ""
    ext = s.rsplit(".", 1)[-1].strip().lower()
    if 1 <= len(ext) <= 8 and ext.isalnum():
        return ext
    return ""


def _host_of(url) -> str:
    """URL → 域名（小写、去掉 www.）。仅供测试/调试，正式口径在 weibo_im.db 的触发器。"""
    if not isinstance(url, str) or not url.startswith("http"):
        return ""
    try:
        host = (urlparse(url).hostname or "").lower()
    except Exception:
        return ""
    return host[4:] if host.startswith("www.") else host


_facet_cache: dict = {}
_FACET_TTL = 1800.0


# 链接平台：把常见站点归成一层「平台」筛选（域名下拉仍保留，用于更细的长尾）。
# 这里列的是常见站点域名和子域，平台筛选用 `link_host IN (...)` 精确匹配，
# 才能使用 (gid, link_host, created_at) 索引。
PLATFORMS = {
    "weibo": ("微博", ("weibo.com", "weibo.cn", "m.weibo.cn", "photo.weibo.com",
                      "s.weibo.com", "video.weibo.com", "service.account.weibo.com",
                      "vipclub.weibo.com", "new.vip.weibo.cn", "mapp.api.weibo.cn",
                      "stock.weibo.cn", "huodong.weibo.cn")),
    "wechat": ("微信公众号", ("mp.weixin.qq.com",)),
    "bilibili": ("哔哩哔哩", ("bilibili.com", "m.bilibili.com", "space.bilibili.com",
                            "live.bilibili.com", "b23.tv", "bilibili.tv")),
    "zhihu": ("知乎", ("zhihu.com", "zhuanlan.zhihu.com", "s.zhihu.com", "link.zhihu.com")),
    "xiaohongshu": ("小红书", ("xiaohongshu.com", "www.xiaohongshu.com", "xhslink.com")),
    "douyin": ("抖音", ("douyin.com", "v.douyin.com", "www.douyin.com", "live.douyin.com",
                       "iesdouyin.com", "www.iesdouyin.com")),
    "github": ("GitHub", ("github.com", "gist.github.com", "raw.githubusercontent.com")),
    "youtube": ("YouTube", ("youtube.com", "m.youtube.com", "www.youtube.com", "youtu.be")),
    "twitter": ("X / Twitter", ("x.com", "twitter.com", "help.x.com")),
}

# 估算候选规模，用于在多个筛选条件里选择索引。
KIND_EST = {
    "image": 70000, "video": 4100, "voice": 200, "file": 1100, "link": 45000,
    "mini": 11500, "emoji": 800, "redpacket": 2800, "weibo": 100, "recall": 16500,
    "system": 2000, "assistant": 31000, "text": 920000,
}
PLATFORM_EST = {
    "weibo": 45000, "wechat": 1400, "bilibili": 1400, "zhihu": 200, "xiaohongshu": 110,
    "douyin": 60, "github": 130, "youtube": 60, "twitter": 20,
}

# 带 text 的类型覆盖索引：q + 类型时只扫这个类型（几万行）并在索引里做 LIKE，
# 不必逐行回主表取 text（图片/链接原先 200+ ms）。
_KIND_COVER = {
    "image": "idx_msg_kind_image_text",
    "link": "idx_msg_kind_link_text",
    "file": "idx_msg_kind_file_text",
}


def platform_key(host: str) -> str:
    """域名 → 平台 key；不在白名单里返回空串（与筛选口径一致）。"""
    h = (host or "").strip().lower()
    for key, (_label, hosts) in PLATFORMS.items():
        if h in hosts:
            return key
    return ""


def _platform_clause(key: str) -> tuple[str, list]:
    hosts = PLATFORMS[key][1]
    marks = ",".join("?" * len(hosts))
    # link_host != '' 是部分索引 idx_msg_link_host 的谓词；显式写上规划器才会用该索引
    # 注意：这里刻意不排除红包——判定红包要逐行读 raw_json，会让覆盖索引扫描退化成
    # 回表读。红包在 search() 取出候选后剔除。
    return f"link_host != '' AND link_host IN ({marks})", list(hosts)


def search_facets(gids) -> dict:
    """搜索面板的下拉候选：文件扩展名 + 链接域名（带出现次数）。

    - 扩展名来自 media_type=5 的 text（附件原名）；域名来自链接类消息的
      url_objects（只取第一条可解析 URL）。两者都按群范围统计。
    - 域名要逐行读 link_host/raw_json，并用 `_is_redpacket` 剔除红包（与聊天
      渲染同口径）；结果进程内缓存 30 分钟，前端打开面板时异步拉取，不阻塞搜索。
    """
    key = (tuple(sorted(int(g) for g in gids)),) if isinstance(gids, (list, tuple, set)) \
        else ((int(gids),) if gids else ())
    now = time.time()
    with _cache_lock:
        hit = _facet_cache.get(key)
        if hit and now - hit[0] < _FACET_TTL:
            return hit[1]
    if _native is not None and gids:
        out = json.loads(_native.facets(settings.get()["db_path"], _gids_clause(gids)[1]))
    else:
        out = _web_facets(gids)
    with _cache_lock:
        _facet_cache[key] = (now, out)
        if len(_facet_cache) > 32:
            _facet_cache.clear()
    return out


def _web_facets(gids):
    exts: dict[str, int] = {}
    domains: dict[str, int] = {}
    conn = connect_ro()
    try:
        gsql, gparam = _gids_clause(gids) if gids else ("1=1", [])
        for r in conn.execute(
                f"SELECT text FROM messages WHERE {gsql} AND media_type=5", gparam):
            ext = _file_ext(r["text"])
            if ext:
                exts[ext] = exts.get(ext, 0) + 1
        # 和搜索结果/聊天渲染同口径：红包（mt=13/16 带 is_redenvelope）不算链接。
        # 不能再用固定格式的 SQL LIKE 聚合计数——紧凑 JSON、info/data 嵌套、
        # 字符串和布尔的 is_redenvelope 都要由 Python 的 _is_redpacket 统一判断。
        try:
            # 非 13/16 型不可能是红包，直接 SQL 聚合；只有 13/16 需要读 raw_json
            # 交给 Python 判定，避免把几万条链接的 raw 全读出来。
            for r in conn.execute(
                    f"""SELECT link_host, COUNT(*) n FROM messages
                        WHERE {gsql} AND link_host != '' AND media_type NOT IN (13,16)
                        GROUP BY link_host""", gparam):
                host = (r["link_host"] or "").strip().lower()
                if host:
                    domains[host] = domains.get(host, 0) + r["n"]
            for r in conn.execute(
                    f"""SELECT link_host, media_type, raw_json FROM messages
                        WHERE {gsql} AND link_host != '' AND media_type IN (13,16)""", gparam):
                if _is_redpacket(r["media_type"], r["raw_json"]):
                    continue
                host = (r["link_host"] or "").strip().lower()
                if host:
                    domains[host] = domains.get(host, 0) + 1
        except sqlite3.OperationalError:
            pass
    finally:
        conn.close()
    plat_count: dict[str, int] = {}
    for host, n in domains.items():
        k = platform_key(host)
        if k:
            plat_count[k] = plat_count.get(k, 0) + n
    out = {
        "exts": [{"ext": k, "count": v}
                 for k, v in sorted(exts.items(), key=lambda x: -x[1])[:40]],
        "domains": [{"host": k, "count": v}
                    for k, v in sorted(domains.items(), key=lambda x: -x[1])[:40]],
        "platforms": [{"key": k, "label": PLATFORMS[k][0], "count": v}
                      for k, v in sorted(plat_count.items(), key=lambda x: -x[1])],
    }
    return out


def fetch_by_mids(gid: int, mids: list[str]) -> list[dict]:
    """按 mid 列表取富化消息（供实时推送用）。"""
    if not mids:
        return []
    cfg = settings.get()
    if _native is not None:
        rows = _native.by_mids(settings.get()["db_path"], [str(m) for m in mids], int(gid))
    else:
        conn = connect_ro()
        try:
            marks = ",".join("?" * len(mids))
            rows = _message_query(conn,
                f"SELECT {_COLS} FROM messages WHERE gid=? AND mid IN ({marks})",
                (gid, *[str(m) for m in mids])).fetchall()
        finally:
            conn.close()
    out = [enrich_row(r, cfg) for r in rows]
    out.sort(key=lambda m: (m["ts"], m["id"] or 0))
    return out


def raw_by_mids(gid: int, mids: list[str]) -> list[dict]:
    """按 mid 取**未富化**的库内行（含 pic_infos / url_objects / raw_json）。

    表情收藏要从原始报文里取 pid：富化后的消息只保留代理 URL，拿不到图片 ID。
    gid 必须一起传，避免同 mid 跨群串数据。
    """
    mids = [str(m).strip() for m in (mids or []) if str(m).strip()][:30]
    if not mids:
        return []
    if _native is not None:
        rows = _native.by_mids(settings.get()["db_path"], [str(m) for m in mids], int(gid))
    else:
        conn = connect_ro()
        try:
            marks = ",".join("?" * len(mids))
            rows = _message_query(conn,
                f"SELECT {_COLS} FROM messages WHERE gid=? AND mid IN ({marks})",
                (int(gid), *mids)).fetchall()
        finally:
            conn.close()
    return [dict(r) for r in rows]


_ov_cache: dict = {}


def group_overview(gid: int, read_ts: int = 0) -> dict:
    now = time.time()
    with _cache_lock:
        hit = _ov_cache.get(gid)
        static = dict(hit[1]) if hit and now - hit[0] < 120 else None
    if static is None:
        conn = connect_ro()
        try:
            g = conn.execute("SELECT * FROM groups WHERE gid=?", (gid,)).fetchone()
            last = _message_query(conn,
                f"SELECT {_COLS} FROM messages INDEXED BY idx_msg_gid_ctime WHERE gid=? "
                "ORDER BY created_at DESC, id DESC LIMIT 1",
                (gid,)).fetchone()
            total = conn.execute(
                "SELECT COUNT(*) FROM messages WHERE gid=?", (gid,)).fetchone()[0]
        except sqlite3.OperationalError:
            conn.close()
            conn = connect_ro()
            g = conn.execute("SELECT * FROM groups WHERE gid=?", (gid,)).fetchone()
            last = _message_query(conn,
                f"SELECT {_COLS} FROM messages WHERE gid=? ORDER BY created_at DESC, id DESC LIMIT 1",
                (gid,)).fetchone()
            total = conn.execute(
                "SELECT COUNT(*) FROM messages WHERE gid=?", (gid,)).fetchone()[0]
        finally:
            conn.close()
        cfg = settings.get()
        try:
            admins = json.loads(g["admins"] or "[]") if g else []
            if not isinstance(admins, list):
                admins = []
        except Exception:
            admins = []
        static = {
            "gid": gid,
            "name": (g["name"] if g else str(gid)),
            "avatar": ((g["round_avatar"] or g["avatar"]) if g else "") or "",
            "member_count": (g["member_count"] if g else 0) or 0,
            "owner_id": (g["owner_id"] if g else 0) or 0,
            "admins": admins,
            "total": total,
            "last_ts": int(last["created_at"]) if last else 0,
            "preview": "",
        }
        if last:
            static["preview"] = _preview_of(enrich_row(last, cfg))
        with _cache_lock:
            _ov_cache[gid] = (now, dict(static))
    info = dict(static)
    conn = connect_ro()
    try:
        info["unread"] = _q(conn,
            """SELECT COUNT(*) FROM messages INDEXED BY idx_msg_gid_ctime
               WHERE gid=? AND created_at>?""",
            (gid, read_ts or 0)).fetchone()[0]
    except sqlite3.OperationalError:
        info["unread"] = _q(conn,
            "SELECT COUNT(*) FROM messages WHERE gid=? AND created_at>?",
            (gid, read_ts or 0)).fetchone()[0]
    finally:
        conn.close()
    return info


def _preview_of_raw(m: dict) -> str:
    if m["kind"] == "image":
        return "[图片]"
    if m["kind"] == "redpacket":
        who = (m.get("sender_name") or "").strip()
        return ("🧧 " + who + " 的红包") if who else "🧧 红包消息"
    if m["kind"] == "file":
        return "[文件] " + (m["file"] or {}).get("name", "")
    if m["kind"] == "video":
        return "[视频]"
    if m["kind"] == "voice":
        return "[语音]"
    if m["kind"] in ("card", "minicard"):
        c = (m["cards"] or [{}])[0]
        base = (c.get("desc") or c.get("title") or "").replace("\n", " ")
        if not base:
            # 无卡片内容（如动画表情 minicard）：退回自身文本占位，避免出现空的「[链接]」
            base = (m.get("own_text") or m.get("text") or "").strip()
            return base[:60] or "[消息]"
        return "[链接] " + base[:60]
    if m["kind"] == "system":
        st = (m.get("system_text") or "").strip()
        if m.get("msg_type_name") in ("", "普通消息"):
            return st[:60]
        return "[" + (m["msg_type_name"] or "系统") + "] " + st[:40]
    if m["kind"] == "recall":
        return "[撤回] " + (m["system_text"] or m["text"] or "")[:40]
    base = m["own_text"] or m["text"] or ""
    if m.get("quote") and not base:
        base = "「引用」" + (m["quote"].get("text") or "")[:40]
    return base.replace("\n", " ")[:80]


_EE_TOK_RE = re.compile(r"\[/ee[0-9A-Za-z]+\.png\]")


def _preview_of(m: dict) -> str:
    """预览文本：编号表情 token → [表情]（用于群列表/搜索结果署名）。"""
    return _EE_TOK_RE.sub("[表情]", _preview_of_raw(m))


# 粉丝群头衔：获得通知是系统消息（data.title.value + icon）。
# 佩戴时长：普通头衔 1 天，龙王 1 周（用户口径，按获得通知时间起算）。
TITLE_ICON_FALLBACK = {
    "早鸟": "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpQAjIpj1608878595.png",
    "夜猫": "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpGR7ezR1618913781.png",
    "锦鲤": "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpdjS3lm1640852290.png",
    "百灵": "https://mu1.sinaimg.cn/original/weiyinyue.music.sina.com.cn/weibo_media_admin/admin/phpGgkggI1641885451.png",
    "龙王": "https://d.sinaimg.cn/prd/100/2062/2026/12/04/45_45.png",
}
TITLE_DAY_MS = 86400 * 1000
_TITLE_UID_RE = re.compile(r"[?&]uid=(\d+)")


def active_titles(gid: int, now_ms: int | None = None, history: bool = False) -> dict:
    """当前仍在佩戴期内的头衔：uid(str) -> [{name, icon, since, until}, ...]。

    从本地系统通知「恭喜 X 获得/蝉联/本期获得 “Y” 标识」推算：
    - 每层只按获得时间起算：普通 1 天、龙王 7 天；
    - 默认仅返回最近有效通知，history 模式保留与指定日期相交的每次授予。
    """
    now_ms = int(now_ms if now_ms is not None else time.time() * 1000)
    cutoff = now_ms - 8 * TITLE_DAY_MS
    conn = None
    try:
        conn = connect_ro()
        rows = conn.execute(
            "SELECT created_at, raw_json FROM messages "
            "WHERE gid=? AND created_at>=? AND created_at<? AND raw_json LIKE '%identifierList%' "
            "ORDER BY created_at DESC",
            (int(gid), cutoff, now_ms + (TITLE_DAY_MS if history else 60001)),
        ).fetchall()
    except Exception as e:
        log.debug("active_titles %s: %s", gid, e)
        return {}
    finally:
        try:
            conn and conn.close()
        except Exception:
            pass
    out: dict[str, list[dict]] = {}
    seen: set[tuple[str, str]] = set()
    for r in rows:
        try:
            raw = json.loads(r["raw_json"] or "{}")
        except Exception:
            continue
        info = raw.get("info") if isinstance(raw.get("info"), dict) else {}
        data = raw.get("data") if isinstance(raw.get("data"), dict) else info.get("data")
        data = data if isinstance(data, dict) else {}
        nick = data.get("nick") if isinstance(data.get("nick"), dict) else {}
        title = data.get("title") if isinstance(data.get("title"), dict) else {}
        name = str(title.get("value") or "").strip()
        scheme = str(nick.get("scheme") or "")
        m = _TITLE_UID_RE.search(scheme)
        if not name or not m:
            continue
        uid = m.group(1)
        if not history and (uid, name) in seen:
            continue
        seen.add((uid, name))
        created = int(r["created_at"] or 0)
        dur = (7 * TITLE_DAY_MS) if name == "龙王" else TITLE_DAY_MS
        if created <= 0 or now_ms - created >= dur:
            continue
        icon = str(raw.get("icon") or info.get("icon") or "").strip()
        if not icon.startswith("https://"):
            icon = TITLE_ICON_FALLBACK.get(name, "")
        out.setdefault(uid, []).append({
            "name": name, "icon": icon, "since": created, "until": created + dur,
        })
    return out


def members(gid: int, limit: int = 400) -> list[dict]:
    """发言成员（按条数倒序）：来自 group_senders 汇总表，毫秒级。

    原来对 messages 全表 GROUP BY sender_id，百万行的群冷启动要 5~13 秒。
    汇总表由 weibo_im/db.py 的插入触发器维护，口径与旧聚合一致
    （cnt / last_ts / 最新名字），老库首次启动会自动回填。
    """
    key = (gid, limit)
    now = time.time()
    with _cache_lock:
        hit = _members_cache.get(key)
        if hit and now - hit[0] < 600:
            return hit[1]
    if _native is not None:
        out = json.loads(_native.senders(settings.get()["db_path"], gid, limit, False))
    else:
        conn = connect_ro()
        try:
            try:
                rows = conn.execute(
                    f"""SELECT sender_id, name, cnt, last_ts FROM group_senders
                       WHERE gid=? AND sender_id != 0
                       AND sender_id NOT IN ({_SYS_SENDER_SQL})
                       ORDER BY cnt DESC, last_ts DESC LIMIT ?""",
                    (gid, limit)).fetchall()
                out = [{"sender_id": r["sender_id"], "sender_name": r["name"] or "",
                        "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
                if not out:
                    raise sqlite3.OperationalError("group_senders empty")
            except sqlite3.OperationalError:
                # 汇总表还没建/还没回填（老库、全新库）→ 临时退回旧写法
                rows = conn.execute(
                    f"""SELECT sender_id, MAX(sender_name) name, COUNT(*) cnt, MAX(created_at) last_ts
                       FROM messages WHERE gid=? AND sender_id != 0
                       AND sender_id NOT IN ({_SYS_SENDER_SQL})
                       GROUP BY sender_id
                       ORDER BY cnt DESC LIMIT ?""",
                    (gid, limit)).fetchall()
                out = [{"sender_id": r["sender_id"], "sender_name": r["name"],
                        "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
        finally:
            conn.close()
    with _cache_lock:
        _members_cache[key] = (now, out)
    return out


_AVATAR_CACHE: dict = {}      # uid(str) -> (ts, url 或 "" 表示窗口内无头像)
_AVATAR_TTL = 600.0

_GROUP_NAMES_CACHE: dict = {"t": 0.0, "data": None}
_CONC_CACHE: dict = {}
_CONC_TTL = 300.0


def invalidate_group_names() -> None:
    """群资料更新后让群名缓存立即失效（否则保存完仍显示旧名/群号）。"""
    _GROUP_NAMES_CACHE["data"] = None
    _GROUP_NAMES_CACHE["t"] = 0.0


def group_names() -> dict:
    """gid -> 群名（10 分钟缓存）。"""
    now = time.time()
    if _GROUP_NAMES_CACHE["data"] is not None and now - _GROUP_NAMES_CACHE["t"] < 600:
        return _GROUP_NAMES_CACHE["data"]
    out: dict = {}
    conn = connect_ro()
    try:
        for r in conn.execute("SELECT gid, name FROM groups"):
            if r["gid"]:
                out[int(r["gid"])] = (r["name"] or str(r["gid"]))
    except Exception:
        pass
    finally:
        conn.close()
    _GROUP_NAMES_CACHE.update({"t": now, "data": out})
    return out


def concentration_for(uids, days: int = 30) -> dict:
    """近 N 天每人在各群的发言数（用于「浓度」标签）。

    返回 {uid: {gid: count}}（只含 >0 项）。走 idx_msg_ctime 窗口扫描，
    结果进程内缓存 5 分钟。
    """
    ids = []
    for u in uids or []:
        s = str(u)
        if s.isdigit() and s not in ids:
            ids.append(s)
    if not ids:
        return {}
    key = (tuple(ids), days)
    now = time.time()
    hit = _CONC_CACHE.get(key)
    if hit and now - hit[0] < _CONC_TTL:
        return hit[1]
    cutoff = int(time.time() * 1000) - days * 86400000
    out: dict = {}
    conn = connect_ro()
    try:
        for i in range(0, len(ids), 200):
            chunk = ids[i:i + 200]
            qs = ",".join("?" * len(chunk))
            try:
                rows = conn.execute(
                    f"""SELECT sender_id, gid, COUNT(*) c FROM messages
                        INDEXED BY idx_msg_ctime
                        WHERE created_at > ? AND sender_id IN ({qs})
                        GROUP BY sender_id, gid""",
                    (cutoff, *chunk)).fetchall()
            except sqlite3.OperationalError:
                # 索引不存在时回退（无 hint 时优化器可能误选 idx_msg_gid 全扫，2s vs 0.05s）
                try:
                    rows = conn.execute(
                        f"""SELECT sender_id, gid, COUNT(*) c FROM messages
                            WHERE created_at > ? AND sender_id IN ({qs})
                            GROUP BY sender_id, gid""",
                        (cutoff, *chunk)).fetchall()
                except sqlite3.OperationalError:
                    rows = []
            for r in rows:
                out.setdefault(int(r["sender_id"]), {})[int(r["gid"])] = r["c"]
    finally:
        conn.close()
    if len(_CONC_CACHE) > 400:
        _CONC_CACHE.clear()
    _CONC_CACHE[key] = (now, out)
    return out


def avatars_for(uids, window_days: int = 240) -> dict:
    """给一组 sender_id 取各自最新的头像（转为 /api/proxy 地址）。

    messages 表没有 sender_id 索引，全表扫要 10s+；改为先在最近
    window_days 天窗口内查（走 idx_msg_ctime，亚秒级）。窗口外从未
    近期发言者取不到头像，前端回退为文字首字母头像即可。
    """
    ids = []
    for u in uids or []:
        s = str(u)
        if s.isdigit() and s not in ids:
            ids.append(s)
    out: dict = {}
    if not ids:
        return out
    now = time.time()
    missing = []
    for s in ids:
        hit = _AVATAR_CACHE.get(s)
        if hit and now - hit[0] < _AVATAR_TTL:
            if hit[1]:
                out[int(s)] = hit[1]
        else:
            missing.append(s)
    if not missing:
        return out
    if len(_AVATAR_CACHE) > 5000:
        _AVATAR_CACHE.clear()
    cutoff = int(time.time() * 1000) - window_days * 86400000
    conn = connect_ro()
    try:
        for i in range(0, len(missing), 200):
            chunk = missing[i:i + 200]
            qs = ",".join("?" * len(chunk))
            try:
                rows = conn.execute(
                    f"""SELECT m.sender_id AS sid, m.raw_json AS raw FROM messages m
                        JOIN (SELECT sender_id, MAX(id) AS mid FROM messages
                              WHERE created_at > ? AND sender_id IN ({qs})
                              GROUP BY sender_id) t
                          ON m.id = t.mid""",
                    (cutoff, *chunk)).fetchall()
            except sqlite3.OperationalError:
                rows = []
            for r in rows:
                a = _clean_avatar_url(_avatar_from_raw(r["raw"] or ""))
                if a:
                    url = "/api/proxy?u=" + _urlquote(a, safe="")
                    out[int(r["sid"])] = url
                    _AVATAR_CACHE[str(r["sid"])] = (now, url)
    finally:
        conn.close()
    for s in missing:                      # 负缓存：窗口内无头像的短期记住，避免每次重扫
        if int(s) not in out:
            _AVATAR_CACHE[s] = (now, "")
    return out


def stats(gid: int) -> dict:
    """统计面板：总量 / 24 小时分布 / 近 30 天 / Top 发言者。

    全部来自两张汇总表（group_activity、group_senders，由插入触发器维护）：
    百万行的群冷启动原来是 5.5 秒（三处全表聚合），现在几毫秒。
    老库还没回填时退回旧的全表聚合，保证数字不缺失。
    """
    now = time.time()
    with _cache_lock:
        hit = _stats_cache.get(gid)
        if hit and now - hit[0] < 900:
            return hit[1]
    if _native is not None:
        out = json.loads(_native.stats(settings.get()["db_path"], gid))
    else:
        conn = connect_ro()
        try:
            out = _stats_from_activity(conn, gid)
            if out is None:
                out = _stats_from_messages(conn, gid)
        finally:
            conn.close()
    with _cache_lock:
        _stats_cache[gid] = (now, out)
    return out


def _stats_from_activity(conn, gid: int) -> dict | None:
    """走汇总表；group_activity 还没回填/还没建表时返回 None。"""
    try:
        total = conn.execute(
            "SELECT COALESCE(SUM(cnt), 0) FROM group_activity WHERE gid=?",
            (gid,)).fetchone()[0]
        if not total:
            return None
        hours = [0] * 24
        for r in conn.execute(
                "SELECT hour, SUM(cnt) c FROM group_activity WHERE gid=? GROUP BY hour",
                (gid,)):
            if 0 <= r["hour"] < 24:
                hours[r["hour"]] = r["c"]
        days = []
        for r in conn.execute(
                "SELECT day, SUM(cnt) c FROM group_activity WHERE gid=?"
                " GROUP BY day ORDER BY day DESC LIMIT 30", (gid,)):
            days.append({
                "date": datetime.fromtimestamp(r["day"] * 86400, TZ).strftime("%m-%d"),
                "count": r["c"]})
        days.reverse()
        top = [{"name": r["name"], "count": r["cnt"]} for r in conn.execute(
            f"""SELECT name, cnt FROM group_senders
               WHERE gid=? AND sender_id NOT IN (0, {_SYS_SENDER_SQL})
               ORDER BY cnt DESC, sender_id LIMIT 12""", (gid,))]
    except sqlite3.OperationalError:
        return None
    return {"total": total, "hours": hours, "days": days, "top": top}


def _stats_from_messages(conn, gid: int) -> dict:
    """旧口径的全表聚合（兜底）：汇总表不可用时的正确性基线。"""
    total = conn.execute("SELECT COUNT(*) FROM messages WHERE gid=?", (gid,)).fetchone()[0]
    hours = [0] * 24
    for r in conn.execute(
            """SELECT CAST(((created_at/1000 + 28800) % 86400) / 3600 AS INTEGER) h, COUNT(*) c
               FROM messages WHERE gid=? GROUP BY h""", (gid,)):
        if 0 <= r["h"] < 24:
            hours[r["h"]] = r["c"]
    days = []
    for r in conn.execute(
            """SELECT CAST((created_at/1000 + 28800) / 86400 AS INTEGER) d, COUNT(*) c
               FROM messages WHERE gid=? GROUP BY d ORDER BY d DESC LIMIT 30""", (gid,)):
        days.append({
            "date": datetime.fromtimestamp(r["d"] * 86400, TZ).strftime("%m-%d"),
            "count": r["c"]})
    days.reverse()
    top = [{"name": r["name"], "count": r["c"]} for r in conn.execute(
        f"""SELECT MAX(sender_name) name, COUNT(*) c FROM messages
           WHERE gid=? AND sender_id NOT IN (0, {_SYS_SENDER_SQL}) GROUP BY sender_id
           ORDER BY c DESC, sender_id LIMIT 12""", (gid,))]
    return {"total": total, "hours": hours, "days": days, "top": top}


def media_abs_path(fid: str) -> str | None:
    """按 fid 找本地媒体文件绝对路径。"""
    if _native is not None:
        return _native.media_path(settings.get()["db_path"], str(fid))
    conn = connect_ro()
    try:
        r = conn.execute(
            "SELECT local_path FROM media_files WHERE fid=? AND status='done' AND local_path!=''",
            (str(fid),)).fetchone()
        if r and r["local_path"]:
            return r["local_path"]
        r = conn.execute(
            "SELECT media_local_path FROM messages WHERE fid=? AND media_local_path!=''",
            (str(fid),)).fetchone()
        if r and r["media_local_path"]:
            return r["media_local_path"]
    finally:
        conn.close()
    return None


def recent_senders(gid: int, limit: int = 0) -> list[dict]:
    """某个群的全部发送者（含 UID），供搜索面板的成员选择器用。

    数据来自 group_senders 汇总表（weibo_im/db.py 建表 + 插入触发器自动维护），
    查它是毫秒级；原来对 messages 全表 GROUP BY，大群要数秒。
    limit=0 表示不限条数（返回全量，通常几百到一千多人）。
    """
    key = (gid, limit)
    now = time.time()
    with _cache_lock:
        hit = _senders_cache.get(key)
        if hit and now - hit[0] < 300:
            return hit[1]
    if _native is not None:
        out = json.loads(_native.senders(settings.get()["db_path"], gid, limit, True))
    else:
        conn = connect_ro()
        try:
            sql = f"""SELECT sender_id, name, cnt, last_ts FROM group_senders
                      WHERE gid=? AND sender_id NOT IN ({_SYS_SENDER_SQL})
                      ORDER BY last_ts DESC"""
            rows = conn.execute(sql if not limit else sql + f" LIMIT {int(limit)}",
                                (gid,)).fetchall()
            out = [{"sender_id": r["sender_id"], "name": r["name"] or "",
                    "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
        except Exception:
            # 汇总表还没建（老库/首次运行）→ 临时退回旧写法，不至于让下拉空着
            try:
                rows = conn.execute(
                    f"""SELECT sender_id, MAX(sender_name) name, COUNT(*) cnt, MAX(created_at) last_ts
                       FROM messages WHERE gid=? AND sender_id != 0
                       AND sender_id NOT IN ({_SYS_SENDER_SQL})
                       GROUP BY sender_id ORDER BY last_ts DESC LIMIT 1000""", (gid,)).fetchall()
                out = [{"sender_id": r["sender_id"], "name": r["name"] or "",
                        "count": r["cnt"], "last_ts": r["last_ts"]} for r in rows]
            except Exception:
                out = []
        finally:
            conn.close()
    with _cache_lock:
        _senders_cache[key] = (now, out)
    return out
