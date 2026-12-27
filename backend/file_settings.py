# -*- coding: utf-8 -*-
"""文件消息（media_type=5）的自动下载 / 打开设置（与 Rust 桌面版同一套口径）。

设置存在库里的 config 表，key=desktop_file_settings（与桌面版共用同一份库时两边一致）：

    {"auto": true, "limit": 100, "click": "save"}

  auto  —— 文件消息是否自动下载（以文件消息发送的图片 / 视频类附件不受影响）
  limit —— 自动下载上限（MiB，1–100）；超过上限的文件先不自动下载（deferred），
           之后把上限调高 / 重新开启自动下载会重新排进待下载队列
  click —— 点击「尚未下载」的文件时：save=另存为 / open=下载后打开

网页版没有多账号概念：这一份设置就作用于当前库。
"""
from __future__ import annotations

import json
import logging
import re
import sqlite3
import time
from pathlib import Path
from urllib.parse import quote as _urlquote

log = logging.getLogger("weibochatdesk.file_settings")

KEY = "desktop_file_settings"
MIB = 1024 * 1024
DEFAULT = {"auto": True, "limit": 100, "click": "save"}

# 以「文件消息」发送、但本身是图片 / 视频的附件：与桌面版一样当普通媒体处理
# （auto / 上限不影响它，固定 100 MiB 上限）。
EXCLUDED_EXTS = frozenset((
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif", "heic", "heif",
    "tif", "tiff", "mp4", "webm", "m4v", "mov", "avi", "mkv", "flv", "wmv", "mpg",
    "mpeg", "3gp", "m2ts",
))

# 这些扩展名「打开」= 执行 / 安装，只能另存为（与 main._BLOCKED_OPEN_EXTS 同口径，不含点）。
BLOCKED_EXTS = frozenset((
    "exe", "bat", "cmd", "com", "scr", "pif", "msi", "msp", "ps1", "psm1", "vbs", "vbe",
    "js", "jse", "wsf", "wsh", "hta", "lnk", "reg", "cpl", "jar", "inf", "scf", "url",
))

_EXT_RE = re.compile(r"^[a-z0-9]{1,8}$")


def file_ext(name: str) -> str:
    """取文件名的小写扩展名（不带点）；不像扩展名返回空串。与桌面版 file_ext 同口径。"""
    s = str(name or "").strip()
    if "." not in s:
        return ""
    ext = s.rsplit(".", 1)[1].strip().lower()
    return ext if _EXT_RE.match(ext) else ""


def _valid(v) -> bool:
    if not isinstance(v, dict):
        return False
    auto = v.get("auto")
    limit = v.get("limit")
    return (isinstance(auto, bool)
            and isinstance(limit, int) and not isinstance(limit, bool)
            and 1 <= limit <= 100
            and v.get("click") in ("save", "open"))


def _normalize(v: dict) -> dict:
    return {"auto": bool(v["auto"]), "limit": int(v["limit"]), "click": str(v["click"])}


def limit_bytes(policy: dict | None, ext: str) -> int | None:
    """该扩展名当前允许自动下载的字节上限；None = 本次不自动下载（deferred）。

    与桌面版 limit() 同口径：
      * policy is None（手动下载）→ 不设上限
      * 图片 / 视频类附件（EXCLUDED_EXTS）→ 固定 100 MiB，不看 auto
      * auto=true → limit MiB；auto=false → None
    """
    if policy is None:
        return 1 << 62
    if ext and ext in EXCLUDED_EXTS:
        return 100 * MIB
    if policy.get("auto"):
        try:
            return int(policy.get("limit") or 100) * MIB
        except (TypeError, ValueError):
            return 100 * MIB
    return None


def _db_path() -> str:
    from . import settings
    return str(settings.get().get("db_path") or "")


def _connect(ro: bool = True) -> sqlite3.Connection:
    path = Path(_db_path()).as_posix()
    conn = sqlite3.connect(f"file:{_urlquote(path)}?mode={'ro' if ro else 'rw'}", uri=True,
                           timeout=20 if ro else 60)
    conn.row_factory = sqlite3.Row
    return conn


def read(conn: sqlite3.Connection | None = None) -> dict:
    """读文件设置；没写过 / 写坏了都回落默认值（auto=true, limit=100, click=save）。"""
    own = conn is None
    if own:
        try:
            conn = _connect(ro=True)
        except Exception:
            return dict(DEFAULT)
    try:
        row = conn.execute("SELECT value FROM config WHERE key=?", (KEY,)).fetchone()
        if row:
            try:
                v = json.loads(row[0] if not isinstance(row, sqlite3.Row) else row["value"])
                if _valid(v):
                    return _normalize(v)
            except Exception:
                pass
        return dict(DEFAULT)
    except Exception:
        return dict(DEFAULT)
    finally:
        if own:
            conn.close()


def save(v) -> dict:
    """校验并保存。重新开启自动下载或调高上限时，把 deferred 的文件消息重新排回 pending。"""
    if not _valid(v):
        raise ValueError("文件设置无效")
    nxt = _normalize(v)
    conn = _connect(ro=False)
    try:
        conn.execute("PRAGMA busy_timeout=15000")
        old = read(conn)
        conn.execute(
            "INSERT OR REPLACE INTO config(key,value,updated_at) VALUES(?,?,?)",
            (KEY, json.dumps(nxt, ensure_ascii=False, separators=(",", ":")),
             int(time.time() * 1000)))
        if nxt["auto"] and (not old["auto"] or nxt["limit"] > old["limit"]):
            conn.execute("UPDATE media_files SET status='pending' "
                         "WHERE media_type=5 AND status='deferred'")
        conn.commit()
    finally:
        conn.close()
    return nxt


def download_policy(conn: sqlite3.Connection) -> dict:
    """后台任务读取实际队列所属库。读库出错时中止本轮，不能按默认放行。"""
    row = conn.execute("SELECT value FROM config WHERE key=?", (KEY,)).fetchone()
    if row is None:
        return dict(DEFAULT)
    value = json.loads(row[0])
    if not _valid(value):
        raise ValueError("文件设置无效，已暂停自动下载")
    return _normalize(value)


def defer(conn: sqlite3.Connection, fid: str, policy: dict) -> None:
    """下载流关闭后才开启短事务。若期间改过设置，留在队列中按新策略重试。"""
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        if download_policy(conn) == policy:
            conn.execute("UPDATE media_files SET status='deferred' WHERE fid=? "
                         "AND media_type=5 AND status='pending'", (fid,))


def newly_ready(since_ms: int) -> list[tuple[int, str]]:
    """自 since_ms 起下载完成的文件消息 → [(gid, mid)]，供前端推 file_ready 刷新卡片。"""
    conn = _connect(ro=True)
    try:
        rows = conn.execute(
            "SELECT DISTINCT m.gid AS gid, m.mid AS mid FROM media_files f "
            "JOIN messages m ON m.fid=f.fid AND m.gid=f.gid "
            "WHERE f.media_type=5 AND f.status='done' AND COALESCE(f.downloaded_at,0)>=? "
            "AND COALESCE(m.media_local_path,'')<>''",
            (int(since_ms),)).fetchall()
        return [(int(r["gid"]), str(r["mid"])) for r in rows]
    except Exception:
        return []
    finally:
        conn.close()
