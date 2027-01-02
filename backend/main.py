# -*- coding: utf-8 -*-
"""WeiboChatDesk 本地服务：REST API + 浏览器 WebSocket 推送。

启动：python -m backend.main   （或双击 start.bat / start.command）
"""
from __future__ import annotations

import asyncio
import errno
import hashlib
import hmac
import json
import logging
import mimetypes
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import parse_qs, quote as urlquote, unquote, unquote_plus, urljoin, urlparse

import requests
from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import MutableHeaders
from starlette.middleware import Middleware
from starlette.responses import FileResponse, JSONResponse, Response, StreamingResponse
from starlette.routing import Mount, Route, WebSocketRoute
from starlette.staticfiles import StaticFiles
from starlette.websockets import WebSocket, WebSocketDisconnect

from . import (aihelper, ai_settings, config_store, favorites, file_settings, group_settings, linkpreview,
               official_stickers, profile_ai, profiles, quoting, readstate, send, settings,
               stickers, store, update, version, videofix, weibo_groups)
from . import storage as storage_mod
from .imaging import heic_to_jpeg, is_heif
from weibo_im import crawler as bundled_crawler
from .live import LiveClient
from .pipeline import CookieExpiredError, Pipeline

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    datefmt="%H:%M:%S")
log = logging.getLogger("weibochatdesk")

# 上次在设置里修改了归档位置：在打开任何数据库连接之前完成迁移
storage_mod.migrate_pending()

CFG = settings.get()
DEMO = bool(CFG.get("demo_mode"))
FRONTEND_DIR = settings.FRONTEND_DIR
# 缓存/临时目录跟随配置（演示模式独立在 data/demo/cache，不碰真实缓存）
CACHE_DIR = Path(CFG.get("cache_root") or (settings.DATA_DIR / "cache"))
DATA_BASE = CACHE_DIR.parent
PROXY_CACHE = CACHE_DIR / "proxy"
VIDEO_CACHE = CACHE_DIR / "video"
# 超过这个时长的视频只流播、不落盘：15 分钟的片子 720P 就有 64MB，
# 一部 105 分钟的直接几百 MB，缓存目录会失控（本地工具没必要为此吃盘）。
VIDEO_CACHE_MAX_SECS = 600
AUDIO_CACHE = CACHE_DIR / "audio"
FFMPEG_BIN = shutil.which("ffmpeg") or ""
if not FFMPEG_BIN:
    # 分享包环境常没有系统 ffmpeg → 回落到 pip 包内置的静态二进制（AMR→MP3 语音转码用）
    try:
        import imageio_ffmpeg
        FFMPEG_BIN = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        FFMPEG_BIN = ""
QUOTE_CACHE: dict = {}
# 引用反查缓存：正/负结果分别设有效期。
#   * 负结果（未找到）10 分钟内会重试 —— 覆盖"外部进程回补了历史消息"的场景；
#   * 正结果 1 小时，且按群数据版本（store.quote_version）判失效 —— 覆盖实时/补抓/手动同步。
QUOTE_NEG_TTL = 600
QUOTE_POS_TTL = 3600
LINK_CACHE = CACHE_DIR / "links"
PROFILE_CARD_CACHE = CACHE_DIR / "profile_cards"   # 微博主页卡片（uid → 基本资料，7 天）
EMOTIONS_CACHE = CACHE_DIR / "emotions.json"
# 官方 /webim/emotions.json 只收录一部分表情（2026-12 实测 339 条）：2023 年以后新增的
# [吃馕]、[好运连连] 这类短语不在表里，官方网页版同样只渲染成 [文字]（图其实在 CDN 上）。
# 本地补一份「短语 → CDN 路径」的补充表，只在官方表缺失时追加，官方条目永远优先。
EMOJI_EXTRA_FILE = Path(__file__).with_name("emoji_extra.json")
EMOJI_CATEGORY_FILE = Path(__file__).with_name("emoji_categories.json")
EMOJI_FACE_BASE = "https://face.t.sinajs.cn/t4/appstyle/expression/ext/normal"
# 本地表情收藏：跟数据目录走（演示模式在 data/demo/favorites，正式模式在
# data/favorites），不进 Git，也不与微博 APP 的收藏互通。
FAVORITES_ROOT = DATA_BASE / "favorites"
FAVORITES = favorites.FavoritesStore(FAVORITES_ROOT)
FAVORITE_MAX_BYTES = send.MAX_IMAGE
# 表情包库：远端 pid 表情 + 本机自定义（发送时首次上传换 pid）。
# 与图片收藏分开存：表情按 media_type=15 发送，不落图片副本，也不与 APP 表情库同步。
STICKERS_ROOT = DATA_BASE / "stickers"
STICKERS = stickers.StickerStore(STICKERS_ROOT)
STICKER_MAX_BYTES = send.MAX_STICKER
# 官方自定义表情收藏：会话与 App 账号级同步，只存 pid/预览；
# 会话保存在 data/official_session.json（不入库、不进分享包）。
OFFICIAL_STICKERS_ROOT = DATA_BASE / "official_stickers"
OFFICIAL_SESSION_PATH = DATA_BASE / "official_session.json"
OFFICIAL = official_stickers.OfficialStickerStore(OFFICIAL_STICKERS_ROOT)
OFFICIAL_SESSION = official_stickers.SessionStore(OFFICIAL_SESSION_PATH)
OFFICIAL_CLIENT = official_stickers.OfficialStickerClient(
    OFFICIAL_SESSION, OFFICIAL, tls_verify=settings.tls_verify())


def quote_cache_key(gid: int, text: str, ts: int, excl: str | None, clipped: bool,
                    full_len: int = 0):
    """缓存标识必须覆盖完整引用内容：只取前 64 字会让"前 64 字相同、结尾不同"的
    两层引用复用同一个跳转目标（实测嵌套引用里出现过这种前缀碰撞）。
    这里用「收到的全文 + 真实长度」做 hash——前端最多给 300 字，长度用来区分
    「300 字处被我们截断」与「原文本就只有这么长」。"""
    raw = "%d\x00%s\x00%s" % (int(full_len or 0), "1" if clipped else "0", text or "")
    h = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:20]
    return (int(gid), h, int(ts), excl or "")


def quote_cache_get(key, gid: int):
    """返回 (hit, value)。负结果过期 / 该群数据版本变了 → 视为未命中。"""
    ent = QUOTE_CACHE.get(key)
    if not ent:
        return False, None
    ttl = QUOTE_NEG_TTL if ent.get("neg") else QUOTE_POS_TTL
    if ent.get("ver") != store.quote_version(gid) or (time.time() - ent.get("at", 0)) > ttl:
        QUOTE_CACHE.pop(key, None)
        return False, None
    return True, ent.get("val")

EVENTS: asyncio.Queue | None = None
LOOP: asyncio.AbstractEventLoop | None = None
WS_CLIENTS: set[WebSocket] = set()
PIPELINE: Pipeline | None = None
LIVE: LiveClient | None = None
_STARTED_AT = int(time.time() * 1000)
# 本次服务进程的身份：重启后变化，前端据此发现「监控群/配置已经变了」，
# 重新拉 bootstrap 并保留草稿（旧页面不能继续向已移除的群发送）。
INSTANCE_ID = "%d-%s" % (_STARTED_AT, hashlib.sha1(
    ("%s:%s" % (_STARTED_AT, os.getpid())).encode("utf-8")).hexdigest()[:8])
_LAST_CONNECTED_MS = 0   # WS 上次在线时间（判断断线时长，决定是否需要历史接口补齐）
_WS_HOLD_UNTIL = 0.0     # 维护窗口：此前拒绝页面实时连接（见 /api/ws_kick）

# 后台控制器专用：启动器把一次性 token 放进子进程环境，停止时用它请求「正常退出」。
# 前台模式（start.bat）不会设置，接口直接 404，不暴露任何新的控制面。
CONTROL_TOKEN = os.environ.get("WEIBOCHATDESK_CONTROL_TOKEN", "").strip()
_UVICORN_SERVER = None   # main() 里的 uvicorn.Server；收到停止请求时置 should_exit
_LOOPBACK_PEERS = ("127.0.0.1", "::1", "::ffff:127.0.0.1", "localhost")


# ── 事件桥 ───────────────────────────────────────────────────


def _emit_threadsafe(event: dict):
    loop = LOOP
    if loop and loop.is_running():
        loop.call_soon_threadsafe(_put_event, event)


def _put_event(event: dict):
    if EVENTS is not None:
        try:
            EVENTS.put_nowait(event)
        except Exception:
            pass


def _on_new_messages(pms: list[dict]):
    """Pipeline 回调（任意线程）：新消息入库 → 让主循环取富化对象广播。"""
    by: dict[int, list[str]] = {}
    for pm in pms:
        by.setdefault(pm["gid"], []).append(pm["mid"])
    for gid, mids in by.items():
        _emit_threadsafe({"type": "_fetch_new", "gid": gid, "mids": mids})


def _catchup_mode() -> str:
    """补抓策略。

    on_anomaly（默认）：只有「实时链路断过」才调用历史接口——
        启动时按心跳判断上次是否覆盖到最后一刻；WS 一断线重连就补；
        连续运行期间完全不碰历史接口，因此不会反复清空官方未读。
    always：启动、重连、每 sanity_poll_seconds 都补（消息完整优先，未读必清）。
    on_reconnect：旧策略，启动按心跳判断，重连只在断线≥60 秒时补。
    off：从不自动补，只能手动同步。
    """
    return (CFG.get("catchup_mode") or "on_anomaly").lower()


def _on_live_events(events: list[dict]):
    global _LAST_CONNECTED_MS
    for ev in events:
        if ev.get("type") == "attitude":
            # 已在 LiveClient 里校验并写入本地库；这里只负责转进事件队列广播
            _emit_threadsafe(ev)
            continue
        if ev.get("type") == "live_status":
            st = ev.get("status") or {}
            _emit_threadsafe({"type": "status", "status": {**st,
                              "just_connected": ev.get("just_connected", False)}})
            c_at = int(st.get("connected_at") or 0)
            if ev.get("just_connected"):
                # 断线期间 WebSocket 不会把消息补回来，只能靠历史接口；
                # 历史接口会清空官方客户端的未读标识，所以只在「断过」时调用。
                mode = _catchup_mode()
                prev = _LAST_CONNECTED_MS
                gap_ms = (c_at - prev) if (prev and c_at) else 0
                _LAST_CONNECTED_MS = c_at or _LAST_CONNECTED_MS
                if mode == "off":
                    log.info("live 重连（catchup_mode=off，不补齐）")
                    continue
                if not prev:
                    # 本进程第一次连上：启动补抓已经处理过（或按心跳判定无需补）。
                    # 只有连上得太晚，才说明启动后有一段时间实时通道没在覆盖。
                    delay = (c_at - _STARTED_AT) if c_at else 0
                    if delay < 90 * 1000:
                        log.info("live 首次连接（启动后 %.1f 秒，不额外调用历史接口）",
                                 max(delay, 0) / 1000)
                        continue
                    why = f"首次连接晚于启动 {delay / 60000:.1f} 分钟"
                elif mode in ("always", "on_anomaly"):
                    why = f"断线重连（距上次连接 {gap_ms / 60000:.1f} 分钟）"
                elif gap_ms >= 60 * 1000:
                    why = f"断线重连（距上次连接 {gap_ms / 60000:.1f} 分钟，on_reconnect）"
                else:
                    log.info("live 重连成功（断线 %.0f 秒，未达补齐阈值，跳过历史接口）",
                             gap_ms / 1000)
                    continue
                log.info("live 需要补齐（%s，策略 %s）→ 后台执行", why, mode)
                for gid in CFG["watched_gids"]:
                    threading.Thread(target=_catchup_bg, args=(gid,),
                                     daemon=True, name=f"catchup-{gid}").start()
            elif st.get("connected") and c_at:
                _LAST_CONNECTED_MS = c_at


def _catchup_bg(gid: int, pages: int = 20):
    try:
        res = PIPELINE.catch_up(gid, pages)
        st = res.get("status") or "ok"
        if res.get("new"):
            log.info("catch-up gid=%s new=%d status=%s", gid, res["new"], st)
            _emit_threadsafe({"type": "sync", "gid": gid, "new": res["new"],
                              "status": st, "auto": True})
        elif st == "error":
            log.warning("catch-up gid=%s 失败: %s", gid, res.get("error"))
        elif st == "partial":
            log.warning("catch-up gid=%s 未补完: %s", gid, res.get("error"))
    except CookieExpiredError as e:
        log.warning("catch-up cookie expired: %s", e)
    except Exception as e:
        log.warning("catch-up error: %s", e)


# ── 后台任务 ─────────────────────────────────────────────────


async def _send_all(obj: dict):
    if not WS_CLIENTS:
        return
    data = json.dumps(obj, ensure_ascii=False)
    dead = []
    for ws in list(WS_CLIENTS):
        try:
            await ws.send_text(data)
        except Exception:
            dead.append(ws)
    for ws in dead:
        WS_CLIENTS.discard(ws)


async def _broadcaster():
    assert EVENTS is not None
    while True:
        ev = await EVENTS.get()
        typ = ev.get("type")
        if typ == "_fetch_new":
            # 撤回映射可能随本批推送变化（331 通知）：先失效缓存再取数据（查询廉价）
            store.invalidate_recall(ev["gid"])
            try:
                items = await run_in_threadpool(store.fetch_by_mids, ev["gid"], ev["mids"])
            except Exception as e:
                log.debug("fetch_by_mids: %s", e)
                items = []
            if items:
                log.info("push %d new msg(s) gid=%s", len(items), ev["gid"])
                await _send_all({"type": "messages", "gid": ev["gid"], "items": items,
                                 "live": True})
        elif typ in ("messages", "status", "read", "sync_pending", "sync", "notice", "attitude", "file_ready"):
            await _send_all(ev)


async def _sanity_tick():
    """一次定时对账（仅 catchup_mode=always 真正执行）。

    on_anomaly / on_reconnect 下刻意不调用历史接口：fetch_messages 会清空
    官方客户端的未读标识，而连续运行的实时通道已经覆盖了这段时间。
    """
    if _catchup_mode() != "always":
        return
    for gid in CFG["watched_gids"]:
        try:
            res = await run_in_threadpool(PIPELINE.catch_up, gid, 5)
            if res.get("new"):
                log.info("sanity poll gid=%s new=%d", gid, res["new"])
        except Exception as e:
            log.debug("sanity poll gid=%s: %s", gid, e)


async def _sanity_poll():
    """定时对账循环（默认空转：只有 catchup_mode=always 才真跑）。"""
    interval = max(60, int(CFG.get("sanity_poll_seconds") or 300))
    while True:
        try:
            await asyncio.sleep(interval)
            await _sanity_tick()
        except asyncio.CancelledError:
            return


_MEDIA_WARNED = False


def _download_tick():
    global _MEDIA_WARNED
    cookie, _src = settings.read_cookie()
    media = getattr(PIPELINE, "wmedia", None)
    if media is None or not hasattr(media, "download_pending"):
        # 外部爬虫模块里没有下载实现：说清一次，别再静默
        if not _MEDIA_WARNED:
            _MEDIA_WARNED = True
            log.warning("媒体下载不可用：weibo_im.media 没有 download_pending（内部下载队列未启动）")
        return 0
    try:
        # 下载实现在 weibo_im/media.py（db 模块里没有 download_pending，
        # 旧代码调 PIPELINE.wdb.download_pending 每次都 AttributeError，
        # 被下面的 except 静默吞掉 → 内置队列从来没被消费过）。
        started = int(time.time() * 1000)
        n = media.download_pending(limit=6, cookie=cookie or "")
        try:
            # 刚下载完成的文件消息 → 推 file_ready，页面卡片即时变「已下载」
            for gid, mid in file_settings.newly_ready(started):
                _emit_threadsafe({"type": "file_ready", "gid": gid, "mid": mid})
        except Exception as e:
            log.debug("file_ready: %s", e)
        return n
    except Exception as e:
        log.debug("download tick: %s", e)
        return 0


async def _media_worker():
    while True:
        try:
            await asyncio.sleep(20)
            if not CFG.get("download_media", True):
                continue
            await run_in_threadpool(_download_tick)
        except asyncio.CancelledError:
            return


async def _status_heartbeat():
    while True:
        try:
            await asyncio.sleep(25)
            if LIVE:
                await _send_all({"type": "status", "status": LIVE.snapshot()})
        except asyncio.CancelledError:
            return


COVERAGE_FILE = DATA_BASE / "live_coverage.json"


def _last_coverage_ms() -> int:
    """上次"实时覆盖"心跳时间（工具运行中每 60 秒落一次盘）。"""
    try:
        d = json.loads(COVERAGE_FILE.read_text(encoding="utf-8"))
        return int(d.get("ts") or 0)
    except Exception:
        return 0


async def _coverage_ticker():
    """运行期心跳：记录"刚刚还在实时覆盖"的时间点，供重启后判断是否需要历史接口补齐。"""
    while True:
        try:
            await asyncio.sleep(60)
            st = LIVE.snapshot() if LIVE else None
            if st and st.get("connected"):
                COVERAGE_FILE.write_text(
                    json.dumps({"ts": int(time.time() * 1000)}), encoding="utf-8")
        except asyncio.CancelledError:
            return
        except Exception:
            pass


# 启动前的一次性快照：心跳、各群库内最新时间、冻结边界。
# 必须在本进程开始写实时消息之前拍下来，否则「启动补抓」会拿刚推来的消息
# 当成库内最新（误判成「重启太快、没有缺口」），把真正的停机缺口永久跳过。
STARTUP_SNAP: dict = {}
_STARTUP_PENDING: set[int] = set()


def _snapshot_startup() -> dict:
    snap = {"at": int(time.time() * 1000), "cov": _last_coverage_ms(),
            "freshest": {}, "boundary": {}}
    for gid in list(CFG.get("watched_gids") or []):
        g = int(gid)
        try:
            snap["freshest"][g] = int(store.latest_ts(g) or 0)
        except Exception:
            snap["freshest"][g] = 0
        try:
            snap["boundary"][g] = PIPELINE.boundary(g) if PIPELINE else None
        except Exception:
            snap["boundary"][g] = None
    return snap


def _startup_decision(gid: int, mode: str, now_ms: int, cov: int,
                      freshest: int, stale_ms: int) -> tuple[bool, str]:
    """启动时是否补抓。返回 (补不补, 原因文案)。

    优先级（高 → 低）：
      1. catchup_mode=always：总是补
      2. 库里有未完成的断点：必须续补（不能被「重启太快」吞掉）
      3. 库里没有任何已归档消息（边界=0，首次使用）：必须补。绝不能因为
         「刚收到一条实时推送，库内数据很新鲜」就跳过 —— 那正是空库第一次启动的
         典型场景，跳过会把边界清掉，之后手动同步只补最后一页（实测 206 条漏 156 条）
      4. 有运行期心跳：心跳新鲜=重启太快不补，否则补
      5. 无心跳（首次运行/旧版本）：退回用库内最新消息时间做保守判断
    """
    if mode == "always":
        return True, "catchup_mode=always"
    if PIPELINE is None:
        return True, "PIPELINE 未就绪"
    cursor = PIPELINE.cursor(gid)
    if PIPELINE.pending(gid):
        # 只要「补抓已开始但没补完」就必须续补，哪怕还没有翻页断点
        #（典型：第一页就写库失败 → 边界还在、断点没生成 → 快速重启不能跳过）
        if cursor is not None:
            return True, "上次补抓未完成，从断点 %s 继续" % cursor
        return True, "上次补抓未完成（边界 %s），按原边界重试" % PIPELINE.boundary(gid)
    if PIPELINE.boundary(gid) == 0:
        return True, "库里还没有任何已归档消息（首次补抓）"
    if cov:
        if cov > now_ms + 5000:
            # 系统时间被往回调过：心跳「在未来」不能当成刚刚覆盖，按有缺口处理
            return True, "上次覆盖心跳时间晚于当前时间（系统时间被调整），按有停机缺口处理"
        if now_ms - cov < stale_ms:
            return False, "工具 %d 秒前仍在实时覆盖，重启太快无缺口" % ((now_ms - cov) // 1000)
        return True, "上次覆盖在 %d 秒前，存在停机缺口" % ((now_ms - cov) // 1000)
    if freshest and now_ms - freshest < stale_ms:
        return False, "无心跳，库内数据 %d 秒前" % ((now_ms - freshest) // 1000)
    return True, "无心跳且库内数据较旧" if freshest else "无心跳（首次运行）"


async def _startup_catchup():
    await asyncio.sleep(2)
    mode = _catchup_mode()
    if mode == "off":
        # 不做补抓：启动时冻结的边界没有意义，解除它，免得以后手动同步
        # 还按旧边界一路往回翻（多打一批历史接口、多清一次未读）。
        for gid in CFG["watched_gids"]:
            try:
                # 有未完成的补抓（pending/断点）时保留进度：之后手动同步还能接着补；
                # 空库（边界=0）也保留：否则手动同步只能补最后一页
                if not PIPELINE.pending(gid) and PIPELINE.boundary(gid) != 0:
                    PIPELINE.release_boundary(gid)
            except Exception:
                pass
        log.info("startup catch-up 跳过（catchup_mode=off）")
        return
    now_ms = int(time.time() * 1000)
    snap = STARTUP_SNAP or {}
    todo: list[int] = []
    for gid in CFG["watched_gids"]:
        try:
            stale_ms = int(CFG.get("catchup_stale_seconds") or 30) * 1000
            # 用启动前拍下的心跳/库内位置判断，且整轮（可能多个群顺序补抓、
            # 耗时超过 60 秒）都用同一份快照：本进程运行期心跳写入不能反过来
            # 把后面几个群判成「刚刚覆盖」。
            # 没有快照（直接调用/测试）时只信任磁盘心跳，不信任「库内最新」——
            # 那可能正是本进程刚推来的实时消息（会把真正的停机缺口判成没有缺口）。
            cov = int(snap.get("cov") or 0) if snap else _last_coverage_ms()
            freshest = int((snap.get("freshest") or {}).get(int(gid)) or 0)
            go, why = _startup_decision(gid, mode, now_ms, cov, freshest, stale_ms)
            if not go:
                # 认定「重启太快、缺口可忽略」→ 一并解除冻结，避免以后
                # 每次补抓都按这个旧边界多翻页
                PIPELINE.release_boundary(gid)
                log.info("startup catch-up 跳过 gid=%s（%s）", gid, why)
                continue
            log.info("startup catch-up gid=%s（%s）", gid, why)
            todo.append(int(gid))
        except Exception as e:
            log.warning("startup catch-up gid=%s: %s", gid, e)
    if not todo:
        return
    _STARTUP_PENDING.update(todo)
    _put_event({"type": "sync_pending", "gids": sorted(_STARTUP_PENDING)})
    try:
        await _fill_startup_groups(todo)
    finally:
        _STARTUP_PENDING.clear()
        _emit_threadsafe({"type": "sync_pending", "gids": []})


async def _fill_startup_groups(todo: list[int]):
    # 多群：先把每个群最新一页都入库/推送（`on_new` 会广播 messages），
    # 再逐群翻旧历史；否则合并视图的第 2 个群最新消息要等第 1 个群翻完才出现。
    prefetched: dict[int, int] = {}
    if len(todo) > 1:
        try:
            fn = getattr(PIPELINE, "prefetch_newest", None)
            if fn:
                prefetched = await run_in_threadpool(fn, todo) or {}
        except Exception as e:
            log.debug("startup prefetch_newest: %s", e)
    for gid in todo:
        try:
            # 「新开箱」默认：每群只取最近 100 条（最多 2 页），不再一轮 20 页往回补。
            # 更早的历史：上翻按需（/api/history/page）或「获取全部历史消息」显式同步。
            fresh = False
            try:
                fresh = (PIPELINE.boundary(int(gid)) in (0, None)
                         and not PIPELINE.pending(int(gid))
                         and PIPELINE.cursor(int(gid)) is None)
            except Exception:
                fresh = False
            if fresh:
                res = await run_in_threadpool(PIPELINE.initial_fill, gid, 100)
            else:
                res = await run_in_threadpool(PIPELINE.catch_up, gid, 20)
            extra = int(prefetched.get(int(gid)) or 0)
            total_new = int(res.get("new") or 0) + extra
            log.info("startup catch-up gid=%s new=%s status=%s",
                     gid, total_new, res.get("status"))
            # 补抓写库会经 on_new 增量推送 messages；sync 事件仍按原逻辑广播给页面做校准/提示
            if total_new:
                _emit_threadsafe({"type": "sync", "gid": gid, "new": total_new,
                                  "status": res.get("status") or "ok",
                                  "auto": True, "boot": True})
        except Exception as e:
            log.warning("startup catch-up gid=%s: %s", gid, e)
        finally:
            _STARTUP_PENDING.discard(gid)
            if _STARTUP_PENDING:
                _emit_threadsafe({"type": "sync_pending", "gids": sorted(_STARTUP_PENDING)})


@asynccontextmanager
async def lifespan(app):
    global EVENTS, LOOP, PIPELINE, LIVE
    # 线程池扩容：图片流 / 外链预览等同步任务较多，默认 40 上限会把 quote_resolve 等
    # 短任务排到队尾（表现为"解析迟迟不出结果"）。读多写少的 sqlite 并发无碍。
    # 注意：必须在事件循环内设置（模块导入时无循环会抛错）。
    try:
        from anyio import to_thread as _anyio_to_thread
        _anyio_to_thread.current_default_thread_limiter().total_tokens = 160
        log.info("thread limiter 扩容至 160")
    except Exception as e:
        log.warning("thread limiter 扩容失败: %s", e)
    LOOP = asyncio.get_running_loop()
    EVENTS = asyncio.Queue()
    readstate.init()
    settings.import_weibo()
    # 老库补建搜索覆盖索引：大库上可能需要数秒，放后台线程，不挡启动；
    # 索引缺失时搜索照常可用（只是回主表扫描，慢一个数量级）。
    threading.Thread(target=store.ensure_search_index,
                     name="search-index", daemon=True).start()
    PIPELINE = Pipeline(CFG, on_new=_on_new_messages)
    # 启动快照必须在实时连接建立之前拍：任何一条实时推送写库之后，
    # 「库内最新时间」就不再能代表停机前的进度（见 _snapshot_startup）。
    global STARTUP_SNAP
    try:
        STARTUP_SNAP = _snapshot_startup()
    except Exception as e:
        log.warning("启动快照失败：%s", e)
        STARTUP_SNAP = {}
    if CFG.get("live_enabled", True) and not DEMO:
        LIVE = LiveClient(CFG, PIPELINE, on_events=_on_live_events)
        LIVE.start()
    else:
        log.info("实时连接已禁用（%s）", "演示模式" if DEMO else "live_enabled=false")
    tasks = [
        asyncio.create_task(_broadcaster(), name="broadcaster"),
        asyncio.create_task(_sanity_poll(), name="sanity"),
        asyncio.create_task(_media_worker(), name="media"),
        asyncio.create_task(_status_heartbeat(), name="status"),
    ]
    if not DEMO:
        tasks.append(asyncio.create_task(_startup_catchup(), name="startup-catchup"))
        tasks.append(asyncio.create_task(_coverage_ticker(), name="coverage"))
    log.info("WeiboChatDesk ready → %s",
             settings.access_url(CFG.get("host"), CFG.get("port") or 8766))
    log.info("catchup 策略：%s（on_anomaly=只有启动/断线才碰历史接口，不清未读）", _catchup_mode())
    yield
    if LIVE:
        LIVE.stop_flag.set()
    for t in tasks:
        t.cancel()


# ── HTTP API ─────────────────────────────────────────────────


def _int(params, key, default=None):
    v = params.get(key)
    if v in (None, "", "null"):
        return default
    try:
        return int(v)
    except (TypeError, ValueError):
        return default


_MAX_GID = (1 << 63) - 1
_MAX_INT64 = (1 << 63) - 1


def _strict_int(value):
    """严格整数解析：接受 int 与 ASCII 十进制字符串；bool / float / 小数一律视为非法。

    只用 ``isdigit()`` 不够：``"²".isdigit()`` 是 True，但 ``int("²")`` 会抛 ValueError
    （上标、全角等 Unicode 数字都这样），接口会从 400 变成 500。这里要求纯 ASCII 十进制，
    并限制长度，避免拿超长数字串做无意义的转换。
    """
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        s = value.strip()
        if s.isascii() and s.isdigit() and len(s) <= 19:
            return int(s)
    return None


def _gid_or_none(value):
    """群号：正整数且在 SQLite 的 64 位范围内，否则 None。"""
    g = _strict_int(value)
    return g if g and 0 < g <= _MAX_GID else None


def _parse_gid_list(raw):
    """``gids=1,2`` → ([1, 2], "")；任何一段不是正整数都返回 (None, 原因)。"""
    out: list[int] = []
    for part in str(raw or "").split(","):
        part = part.strip()
        if not part:
            continue
        g = _gid_or_none(part)
        if not g:
            return None, f"群号无效：{part[:24]}"
        if g not in out:
            out.append(g)
    if not out:
        return None, "gids 里没有有效的群号"
    return out, ""


def _gids_param(params):
    """解析查询作用域：gids=1,2（合并视图）优先，退回单群 gid。返回 int 或 list。"""
    raw = params.get("gids")
    if raw:
        try:
            lst = [int(x) for x in raw.split(",") if x.strip()]
        except (TypeError, ValueError):
            return 0
        return lst
    return _int(params, "gid")


async def idx(request):
    return FileResponse(FRONTEND_DIR / "index.html")


async def favicon(request):
    p = FRONTEND_DIR / "favicon.ico"
    if p.is_file():
        return FileResponse(p)
    return Response(status_code=204)


# 群主映射的兜底表：形如 {"<群 gid>": <群主 uid>}。
# 留空即可——正常情况下会通过 contacts.json 动态获取；
# 这里只是给「拉取失败也想显示群主标识」的用户一个手动补充的位置。
OWNERS_FALLBACK: dict = {}
_ROLES = {"ts": 0.0, "owners": {}, "admins": {}}


def _fetch_roles() -> tuple[dict, dict]:
    """contacts.json → ({gid: owner_id}, {gid: [admin_uids]})。"""
    cookie, _src = settings.read_cookie()
    if not cookie:
        return {}, {}
    # 与群成员接口一致：用随包内置 crawler，不依赖可能旧版的外部 crawler 项目
    session = bundled_crawler.make_session(cookie)
    rows = bundled_crawler.fetch_contacts(session)
    owners, admins = {}, {}
    for r in rows or []:
        gid = r.get("gid") or r.get("id")
        if not gid:
            continue
        oid = r.get("owner_id")
        if oid:
            owners[str(gid)] = int(oid)
        ids = []
        for x in (r.get("admins") or []):
            try:
                n = int(x)
            except (TypeError, ValueError):
                continue
            if n:
                ids.append(n)
        if ids:
            admins[str(gid)] = ids
    return owners, admins


def _roles_get() -> tuple[dict, dict]:
    """群主 + 管理员映射（6 小时缓存；失败回落静态表）。"""
    if DEMO:
        # 演示模式只读本地示例库：不请求 contacts.json（否则首屏会带 Cookie 出网）
        return {}, {}
    if _ROLES["owners"] and time.time() - _ROLES["ts"] < 6 * 3600:
        return _ROLES["owners"], _ROLES["admins"]
    try:
        owners, admins = _fetch_roles()
        if owners:
            _ROLES.update(ts=time.time(), owners=owners, admins=admins)
    except Exception as e:
        log.debug("roles fetch: %s", e)
    # 兜底仅在监控列表中时生效（分享包/新用户不会带上他人的群主映射）
    fb = {g: o for g, o in OWNERS_FALLBACK.items() if int(g) in CFG["watched_gids"]}
    return (_ROLES["owners"] or fb), _ROLES["admins"]


# ── 群成员 / 角色（官方 query_group.json）────────────────────
# 角色：owner（群主）/ admins（管理员）/ guests（特邀嘉宾）。
# 轻量请求（all_members=False）只取 20 条 member_infos，但角色字段照常返回，
# 用于启动时给所有群拿角色；成员选择器走全量请求（query_all_member=1）。
_GROUP_ROLES: dict = {}          # gid -> (ts, {owner, admins, guests})
_GROUP_ROLES_TTL = 6 * 3600
_GROUP_MEMBERS: dict = {}        # gid -> (ts, 全量成员)
_GROUP_MEMBERS_TTL = 600
_GROUP_NICKS: dict = {}          # gid -> (ts, {uid: 群昵称})
_GROUP_NICKS_TTL = 600
_GROUP_TITLES: dict = {}         # gid -> (ts, {uid: [头衔]})
_GROUP_TITLES_TTL = 30
_GROUP_LOCK = threading.Lock()


def _id_list(v) -> list[int]:
    out = []
    for x in (v or []):
        try:
            n = int(x)
        except (TypeError, ValueError):
            continue
        if n and n not in out:
            out.append(n)
    return out


def _parse_group_roles(d: dict) -> dict:
    if group_settings._native is not None:
        return json.loads(group_settings._native.directory(json.dumps(d, ensure_ascii=False), "roles"))
    return {
        "owner": int(d.get("owner") or 0),
        "admins": _id_list(d.get("admins")),
        "guests": _id_list(d.get("guests")),
    }


def _parse_group_members(d: dict) -> dict:
    if group_settings._native is not None:
        return json.loads(group_settings._native.directory(json.dumps(d, ensure_ascii=False), "members"))
    roles = _parse_group_roles(d)
    owner = roles["owner"]
    admins = set(roles["admins"])
    guests = set(roles["guests"])
    items = []
    for m in (d.get("member_infos") or []):
        try:
            uid = int(m.get("uid") or 0)
        except (TypeError, ValueError):
            continue
        if not uid:
            continue
        role = "owner" if uid == owner else "admin" if uid in admins else "guest" if uid in guests else "member"
        items.append({
            "sender_id": uid,
            "sender_name": str(m.get("screen_name") or uid),
            "jp": str(m.get("jp") or m.get("qp") or "").strip(),
            "role": role,
            "owner": uid == owner,
            "admin": uid in admins,
            "guest": uid in guests,
        })

    def _key(it):
        rank = 0 if it["role"] == "owner" else 1 if it["role"] == "admin" else 2
        # jp 是服务端按 sort_by_jp=1 返回的拼音；没有就退回名字
        return (rank, (it["jp"] or it["sender_name"]).lower(), it["sender_name"], it["sender_id"])

    items.sort(key=_key)
    return {
        "items": items,
        "owner": owner,
        "admins": roles["admins"],
        "guests": roles["guests"],
        "member_count": int(d.get("member_count") or 0),
        "source": "official",
    }


def _fetch_group_roles(gid: int) -> dict:
    cookie, _src = settings.read_cookie()
    if not cookie:
        raise RuntimeError("cookie missing")
    # 用随包内置的 crawler：用户 config 的 crawler_project_dir 可能是旧版外部包，
    # 不一定有 query_group.json 的新方法；这里不依赖外部爬虫。
    session = bundled_crawler.make_session(cookie)
    raw = bundled_crawler.fetch_group_members(session, gid, all_members=False)
    return _parse_group_roles(raw)


def _fetch_group_members(gid: int) -> dict:
    cookie, _src = settings.read_cookie()
    if not cookie:
        raise RuntimeError("cookie missing")
    session = bundled_crawler.make_session(cookie)
    raw = bundled_crawler.fetch_group_members(session, gid, all_members=True)
    data = _parse_group_members(raw)
    with _GROUP_LOCK:
        _GROUP_ROLES[str(gid)] = (time.time(), {
            "owner": data["owner"], "admins": data["admins"], "guests": data["guests"],
        })
    return data


def _group_roles_get() -> tuple[dict, dict, dict]:
    """所有监控群的群主/管理员/嘉宾映射（6h 缓存，并行取）。"""
    if DEMO:
        return {}, {}, {}
    gids = [int(g) for g in CFG["watched_gids"]]
    if not gids:
        return {}, {}, {}
    now = time.time()

    def one(gid):
        key = str(gid)
        with _GROUP_LOCK:
            hit = _GROUP_ROLES.get(key)
            if hit and now - hit[0] < _GROUP_ROLES_TTL:
                return gid, hit[1]
        try:
            roles = _fetch_group_roles(gid)
        except Exception as e:
            log.debug("group roles %s: %s", gid, e)
            return gid, None
        with _GROUP_LOCK:
            _GROUP_ROLES[key] = (time.time(), roles)
        return gid, roles

    fetched = {}
    with ThreadPoolExecutor(max_workers=min(4, len(gids))) as ex:
        for gid, roles in ex.map(one, gids):
            if roles:
                fetched[str(gid)] = roles

    owners = {g: r["owner"] for g, r in fetched.items() if r.get("owner")}
    admins = {g: r["admins"] for g, r in fetched.items() if r.get("admins")}
    guests = {g: r["guests"] for g, r in fetched.items() if r.get("guests")}
    missing = [g for g in gids if str(g) not in owners]
    if missing:
        try:
            fo, fa = _roles_get()
        except Exception:
            fo, fa = {}, {}
        for g, o in (fo or {}).items():
            if int(g) in CFG["watched_gids"] and str(g) not in owners:
                owners[str(g)] = int(o)
        for g, a in (fa or {}).items():
            if int(g) in CFG["watched_gids"] and str(g) not in admins:
                admins[str(g)] = _id_list(a)
    return owners, admins, guests


def _fetch_group_nicks(gid: int) -> dict:
    cookie, _src = settings.read_cookie()
    if not cookie:
        raise RuntimeError("cookie missing")
    session = bundled_crawler.make_session(cookie)
    raw = bundled_crawler.fetch_group_nicks(session, gid)
    out = {}
    for x in (raw.get("nick_infos") or []):
        try:
            uid = int(x.get("uid") or 0)
        except (TypeError, ValueError):
            continue
        nick = str(x.get("nick") or "").strip()
        if uid and nick:
            out[str(uid)] = nick[:40]
    return out


def _group_meta_get(gid: int) -> dict:
    """群昵称 + 当前佩戴中的头衔（供消息署名旁显示）。"""
    key = str(gid)
    now = time.time()
    with _GROUP_LOCK:
        hit = _GROUP_NICKS.get(key)
        nicks = hit[1] if hit and now - hit[0] < _GROUP_NICKS_TTL else None
    if nicks is None:
        try:
            nicks = _fetch_group_nicks(gid)
            with _GROUP_LOCK:
                _GROUP_NICKS[key] = (time.time(), nicks)
        except Exception as e:
            log.debug("group nicks %s: %s", gid, e)
            nicks = (hit[1] if hit else {}) or {}
    with _GROUP_LOCK:
        th = _GROUP_TITLES.get(key)
        titles = th[1] if th and now - th[0] < _GROUP_TITLES_TTL else None
    if titles is None:
        try:
            titles = store.active_titles(gid)
            with _GROUP_LOCK:
                _GROUP_TITLES[key] = (time.time(), titles)
        except Exception as e:
            log.debug("group titles %s: %s", gid, e)
            titles = (th[1] if th else {}) or {}
    return {"gid": gid, "nicks": nicks, "titles": titles}


def _group_members_get(gid: int, fallback: bool = True):
    """群成员全量（官方 API，10 分钟缓存）；失败时可选回落到本地发言人。"""
    key = str(gid)
    now = time.time()
    with _GROUP_LOCK:
        hit = _GROUP_MEMBERS.get(key)
        if hit and now - hit[0] < _GROUP_MEMBERS_TTL:
            return hit[1]
    data = None
    try:
        data = _fetch_group_members(gid)
    except Exception as e:
        log.debug("group members %s: %s", gid, e)
    if data is None and fallback:
        try:
            owner = int((_roles_get()[0] or {}).get(key) or 0)
        except Exception:
            owner = 0
        try:
            local = store.members(gid, 400)
        except Exception as e:
            log.debug("local members %s: %s", gid, e)
            local = []
        items = [{
            "sender_id": m["sender_id"],
            "sender_name": m["sender_name"],
            "role": "owner" if m["sender_id"] == owner else "member",
            "owner": m["sender_id"] == owner,
            "admin": False,
            "guest": False,
            "count": m["count"],
        } for m in local]
        items.sort(key=lambda x: (0 if x["role"] == "owner" else 1,
                                  (x["sender_name"] or "").lower()))
        data = {
            "items": items, "owner": owner, "admins": [], "guests": [],
            "member_count": len(items), "source": "local",
        }
    if data is not None:
        with _GROUP_LOCK:
            _GROUP_MEMBERS[key] = (now, data)
    return data


_VIEW_STATE_LOCK = threading.Lock()


def _view_state_path() -> Path:
    try:
        dbp = CFG.get("db_path") or settings.get().get("db_path") or ""
        if dbp:
            return Path(dbp).parent / "view_state.json"
    except Exception:
        pass
    return settings.TOOL_ROOT / "data" / "view_state.json"


def _view_state_read() -> dict:
    try:
        obj = json.loads(_view_state_path().read_text(encoding="utf-8"))
        return obj if isinstance(obj, dict) and not isinstance(obj, list) else {}
    except Exception:
        return {}


def _view_state_write(mapping: dict, last: str = "", last_ts: int = 0) -> None:
    if not isinstance(mapping, dict):
        raise ValueError("posmap must be an object")
    if len(mapping) > 200:
        raise ValueError("too many entries")
    doc = {"v": 1, "posmap": mapping, "last": str(last or "")[:32],
           "last_ts": int(last_ts or 0)}
    data = json.dumps(doc, ensure_ascii=False).encode("utf-8")
    if len(data) > 256 * 1024:
        raise ValueError("view state too large")
    path = _view_state_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    with _VIEW_STATE_LOCK:
        fd, tmp = tempfile.mkstemp(prefix=".view_state.", dir=str(path.parent))
        try:
            os.write(fd, data)
            os.fsync(fd)
            os.close(fd)
            os.replace(tmp, str(path))
        except Exception:
            try:
                os.close(fd)
            except Exception:
                pass
            try:
                os.unlink(tmp)
            except Exception:
                pass
            raise


async def api_view_state(request):
    """阅读位置 + 当前视图跨重启文件（与桌面 Rust 版同口径；localStorage 的兜底备份）。

    GET  -> {"view_state": {...}}
    POST -> body {"posmap": {...}, "last": "<gid|merge>", "last_ts": ms}
            原子写入数据目录 view_state.json
    放在服务端文件里，不再依赖 WebView2 localStorage 在进程被退出时是否来得及刷盘。
    """
    if request.method == "GET":
        return JSONResponse({"view_state": await run_in_threadpool(_view_state_read)},
                            headers={"Cache-Control": "no-store"})
    try:
        body = await request.json()
    except Exception:
        body = None
    if not isinstance(body, dict) or not isinstance(body.get("posmap"), dict):
        return JSONResponse({"error": "posmap 必须是 JSON 对象", "code": "bad_request"},
                            status_code=400)
    last_raw = body.get("last")
    if last_raw is not None and not isinstance(last_raw, str):
        return JSONResponse({"error": "last 必须是字符串", "code": "bad_request"}, status_code=400)
    try:
        last_ts = int(body.get("last_ts") or 0)
    except Exception:
        last_ts = 0
    try:
        await run_in_threadpool(_view_state_write, body["posmap"], last_raw or "", last_ts)
    except ValueError as e:
        return JSONResponse({"error": str(e), "code": "bad_request"}, status_code=400)
    except Exception as e:
        log.warning("view_state write: %s", e)
        return JSONResponse({"error": "保存阅读位置失败"}, status_code=500)
    return JSONResponse({"ok": True})


async def api_bootstrap(request):
    read = readstate.get_all()
    groups = []
    for gid in CFG["watched_gids"]:
        try:
            had_watermark = gid in read and read[gid] > 0
            ov = await run_in_threadpool(store.group_overview, gid,
                                         read.get(gid, 0) if had_watermark else 0)
            if not had_watermark and ov.get("last_ts"):
                # 首次使用：已读水位从“当前最新”开始，只提示今后的新消息
                new_ts = await run_in_threadpool(readstate.mark_read, gid, ov["last_ts"])
                read[gid] = new_ts
                ov["unread"] = 0
            groups.append(ov)
        except Exception as e:
            log.warning("overview %s: %s", gid, e)
            groups.append({"gid": gid, "name": str(gid), "error": str(e),
                           "unread": 0, "total": 0, "last_ts": 0, "preview": ""})
    ai = aihelper.ai_config()
    owners, admins, guests = await run_in_threadpool(_group_roles_get)
    return JSONResponse({
        "groups": groups, "read": read,
        "demo": DEMO,
        "owners": owners,
        "admins": admins,
        "guests": guests,
        "live": LIVE.snapshot() if LIVE else None,
        # 前端据此在 AI 面板里直接提示「未配置」，而不是等用户提交后才报错
        "ai": {"configured": bool(ai.get("configured")),
               "tavily": bool(ai.get("tavily_key")),
               "model": ai.get("model") or ""},
        # 发送能力（没有 cookie / 演示模式 / 未配置群时前端不显示输入框）
        "send": _send_info(),
        # 文件设置（自动下载 / 上限 / 点击未下载文件的行为；与桌面版同一套字段）
        "file_settings": await run_in_threadpool(file_settings.read),
        # 按需上翻（更早的消息向服务器再取一页）；演示模式不联网
        "history_page": not DEMO,
        # 版本与更新：version.json 由打包脚本写入；update 是缓存结果（不联网）
        "version": version.info(),
        "update": None if DEMO else update.cached(),
        "server_time": int(time.time() * 1000), "started_at": _STARTED_AT,
        "instance": INSTANCE_ID,
        # 阅读位置（存在数据目录 view_state.json；比 localStorage 更耐异常退出）
        "view_state": await run_in_threadpool(_view_state_read),
    })


async def api_messages(request):
    p = request.query_params
    gids = _gids_param(p)
    if not gids:
        return JSONResponse({"error": "gid required"}, status_code=400)
    lim = min(_int(p, "limit", 60) or 60, 300)
    bts, bid = _int(p, "before_ts"), _int(p, "before_id")
    # per=1：多群合并视图按「每群各 limit 条」取（否则热闹的群会把另一群挤没）
    if (p.get("per") or "").lower() in ("1", "true") and len(gids) > 1:
        items = []
        for g in gids:
            items.extend(await run_in_threadpool(store.page, [g], bts, bid, lim))
        items.sort(key=lambda m: (m.get("ts") or 0, m.get("id") or 0))
        return JSONResponse({"items": items})
    items = await run_in_threadpool(store.page, gids, bts, bid, lim)
    return JSONResponse({"items": items})


async def api_history_page(request):
    """按需上翻一页：以本地最旧一条为游标，向服务器要一页更早的消息（POST {gid}）。"""
    if DEMO:
        return JSONResponse({"ok": False, "added": 0, "at_end": True,
                             "error": "演示模式不会连接微博"}, status_code=400)
    try:
        body = await request.json()
    except Exception:
        body = {}
    try:
        gid = int(body.get("gid") or 0)
    except (TypeError, ValueError):
        gid = 0
    if gid <= 0 or gid not in [int(g) for g in CFG["watched_gids"]]:
        return JSONResponse({"ok": False, "error": "gid not watched"}, status_code=400)
    try:
        res = await run_in_threadpool(PIPELINE.fetch_older_page, gid)
    except Exception as e:
        log.warning("history/page gid=%s: %s", gid, e)
        return JSONResponse({"ok": False, "gid": gid, "added": 0, "fetched": 0,
                             "at_end": False, "error": str(e)[:200]}, status_code=200)
    return JSONResponse(res)


async def api_newer(request):
    p = request.query_params
    gids = _gids_param(p)
    after_ts = _int(p, "after_ts", 0)
    after_id = _int(p, "after_id")
    if not gids:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(store.newer_than, gids, after_ts,
                                    min(_int(p, "limit", 200) or 200, 500), after_id)
    return JSONResponse({"items": items})


async def api_bymids(request):
    """按 mid 批量取消息（如撤回存档查看）。"""
    p = request.query_params
    mids = [m.strip() for m in (p.get("mids") or "").split(",") if m.strip()]
    items = await run_in_threadpool(store.by_mids, mids) if mids else []
    return JSONResponse({"items": items})

async def api_raw(request):
    """取单条消息的接口原文与原始 JSON（「查看原文」弹窗用，只读）。"""
    p = request.query_params
    try:
        gid = int(p.get("gid") or 0)
    except Exception:
        gid = 0
    mid = str(p.get("mid") or "").strip()
    if not gid or not mid or len(mid) > 64:
        return JSONResponse({"error": "gid and mid required"}, status_code=400)
    rows = await run_in_threadpool(store.raw_by_mids, gid, [mid])
    if not rows:
        return JSONResponse({"error": "message not found"}, status_code=404)
    row = rows[0]
    return JSONResponse({
        "gid": gid, "mid": str(row.get("mid") or mid),
        "raw_text": store.raw_text_of(row),
        "raw_json": str(row.get("raw_json") or ""),
    })


async def api_internal_shutdown(request):
    """后台控制器专用：请求服务**正常退出**（跑完 lifespan / 关闭任务）。

    只有 ``start-background.vbs`` 启动的后台模式才有 token（放在子进程环境里，
    不落盘）；前台模式和普通浏览器页面拿到的是 404/403。这样 ``stop.bat`` 不必用
    ``taskkill`` 结束进程，控制器可以等服务自己收尾。
    """
    if not CONTROL_TOKEN:
        return JSONResponse({"error": "not found"}, status_code=404)
    token = request.headers.get("x-wcd-control") or ""
    if not hmac.compare_digest(str(token), CONTROL_TOKEN):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    peer = ""
    client = getattr(request, "client", None)
    if client is not None:
        peer = str(getattr(client, "host", "") or "")
    if peer and peer not in _LOOPBACK_PEERS:
        return JSONResponse({"error": "forbidden"}, status_code=403)
    server = _UVICORN_SERVER
    if server is None:
        return JSONResponse({"error": "服务没有在运行", "code": "not_running"},
                            status_code=503)
    server.should_exit = True
    log.info("收到后台控制器的停止请求，开始正常退出")
    return JSONResponse({"ok": True})


async def api_ws_kick(request):
    """断开全部页面的实时连接（可选：hold 秒数内拒绝重连）。

    用途：部署/维护后让页面刷新连接；测试"断线补齐"逻辑。
    """
    global _WS_HOLD_UNTIL
    p = request.query_params
    hold = min(max(_int(p, "hold", 0) or 0, 0), 300)
    if hold:
        _WS_HOLD_UNTIL = time.time() + hold
    dead = list(WS_CLIENTS)
    for ws in dead:
        try:
            await ws.close(code=1012)
        except Exception:
            pass
    WS_CLIENTS.difference_update(dead)
    return JSONResponse({"closed": len(dead), "hold_s": hold})


async def api_quote_resolve(request):
    """批量解析引用文本对应的原消息（作者 + 跳转目标）。

    POST {"gid":..,"items":[{"qid","text","ts","exclude_mid"},..]}
    → {"results": {qid: {"mid","sender_name","ts",..} | null}}
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    gid = int(body.get("gid") or 0)
    items = body.get("items") if isinstance(body.get("items"), list) else []
    results: dict = {}
    sem = asyncio.Semaphore(10)

    async def _one(it: dict):
        qid = str(it.get("qid") or "")
        raw_text = str(it.get("text") or "")
        full_text = str(it.get("full") or raw_text)   # 前端超过 300 时会把完整正文一起带上
        text = full_text[:200]
        ts = int(it.get("ts") or 0)
        excl = str(it.get("exclude_mid") or "") or None
        # 截断状态显式传入：前端 300 字截取、接口 200 字截取、微博自己的「…」，
        # 末尾没有省略号也可能已经是片段 —— 不能靠"看起来完整"去猜。
        full_len = int(it.get("qlen") or 0) or len(full_text)
        # 长度统一按"码点"算（Python len 与前端 Array.from 同口径），emoji 不会再被误判成截断
        clipped = bool(it.get("ell")) or full_len > len(text) or len(full_text) > len(text)
        # 每条引用各自所属群（合并时间线批量里会混有两个群的消息；批量 gid 仅作兜底）。
        # 用错群 gid 反查会把隔壁群同文消息当成原消息（作者/跳转全错）。
        g_it = int(it.get("gid") or 0) or gid
        if not qid or not g_it or not text.strip() or not ts:
            return qid, None
        key = quote_cache_key(g_it, full_text, ts, excl, clipped, full_len)
        hit, val = quote_cache_get(key, g_it)
        if hit:
            return qid, val
        async with sem:
            ver = store.quote_version(g_it)
            try:
                origin = await run_in_threadpool(
                    store.resolve_quote_origin, g_it, text, ts, excl, clipped)
                err = None
            except Exception:
                log.exception("quote resolve failed (gid=%s)", g_it)
                origin, err = None, "db"
        if err:
            # 数据库异常 ≠ 查无结果：必须让前端知道（不写缓存、保持可重试），
            # 否则一次抖动会把这条引用永久标成「未找到」。
            return qid, {"error": err}
        if store.quote_version(g_it) == ver:
            # 计算期间该群又进了新消息（或缓存被清）→ 结果可能已过时，不落缓存。
            if len(QUOTE_CACHE) > 30000:
                QUOTE_CACHE.clear()
            QUOTE_CACHE[key] = {"val": origin, "ver": ver,
                                "at": time.time(), "neg": origin is None}
        return qid, origin

    for qid, origin in await asyncio.gather(*[_one(it) for it in items[:60] if isinstance(it, dict)]):
        results[qid] = origin
    return JSONResponse({"results": results})


async def api_around(request):
    p = request.query_params
    gids, mid = _gids_param(p), p.get("mid")
    if not gids or not mid:
        return JSONResponse({"error": "gid & mid required"}, status_code=400)
    res = await run_in_threadpool(store.around, gids, mid,
                                  _int(p, "before", 30) or 30, _int(p, "after", 30) or 30)
    return JSONResponse(res)


async def api_day(request):
    p = request.query_params
    gids, date = _gids_param(p), p.get("date")
    if not gids or not date:
        return JSONResponse({"error": "gid & date required"}, status_code=400)
    res = await run_in_threadpool(store.day, gids, date, _int(p, "limit", 500) or 500)
    return JSONResponse(res)


async def api_search(request):
    p = request.query_params
    q = p.get("q") or ""
    gid = _gids_param(p)
    sender_id = _int(p, "sender_id")
    ts_from = _int(p, "from")
    ts_to = _int(p, "to")
    filters = _search_filters(p)
    if "at_me" in (filters.get("flags") or []):
        st = LIVE.snapshot() if LIVE else {}
        own_name = (st.get("own_name") or "").strip()
        own_uid = int(st.get("own_uid") or 0)
        if not own_name and PIPELINE is not None:
            try:
                own_name = (PIPELINE.wdb.get_config("own_name", "") or "").strip()
                own_uid = own_uid or int(PIPELINE.wdb.get_config("own_uid", "0") or 0)
            except Exception:
                pass
        if not own_name:
            return JSONResponse({"error": "还不知道你的昵称：实时连接建立后再试，或在设置里先发一条消息"},
                                status_code=400)
        filters["at_name"] = own_name
        filters["own_uid"] = own_uid
    if not q.strip() and not sender_id and not ts_from and not ts_to \
            and not any(filters.values()):
        return JSONResponse({"items": [], "took_ms": 0})
    limit = min(_int(p, "limit", 50) or 50, 200)
    order = (p.get("order") or "desc").lower()
    if order not in ("asc", "desc"):
        order = "desc"
    cursor_ts = _int(p, "cursor_ts")       # 继续翻页的游标（配合 cursor_id 处理同毫秒）
    cursor_id = _int(p, "cursor_id")
    t0 = time.perf_counter()
    items = await run_in_threadpool(store.search, gid, q, sender_id, ts_from, ts_to,
                                    limit, order, cursor_ts, cursor_id,
                                    filters=filters)
    took_ms = int((time.perf_counter() - t0) * 1000)
    return JSONResponse({"items": items, "took_ms": took_ms})


def _search_filters(p) -> dict:
    """解析搜索面板的高级筛选参数（未知值由 store 侧白名单丢弃）。"""
    def csv(key):
        return [x.strip() for x in (p.get(key) or "").split(",") if x.strip()]
    return {
        "kinds": csv("kinds"),
        "flags": csv("flags"),
        "ext": (p.get("ext") or "").strip(),
        "domain": (p.get("domain") or "").strip(),
        "platform": (p.get("platform") or "").strip(),
        "hours": csv("hours"),
        "exclude": (p.get("exclude") or "").split()[:5],
    }


async def api_search_facets(request):
    """搜索面板下拉候选：文件扩展名 / 链接域名（带次数，30 分钟缓存）。"""
    gids = _gids_param(request.query_params)
    if not gids:
        return JSONResponse({"error": "gid required"}, status_code=400)
    data = await run_in_threadpool(store.search_facets, gids)
    return JSONResponse(data)


async def api_members(request):
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(store.members, gid)
    return JSONResponse({"items": items})


async def api_group_members(request):
    """官方 query_group.json 的全量群成员（群主/管理员置顶，其余按名字拼音排序）。"""
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    data = await run_in_threadpool(_group_members_get, gid)
    if not data:
        return JSONResponse({"error": "group not available"}, status_code=404)
    return JSONResponse(data)


async def api_group_meta(request):
    """群昵称 + 当前佩戴中的头衔（轻量接口，供消息署名旁显示）。"""
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    if "title_day" in request.query_params:
        day = _int(request.query_params, "title_day")
        if not day or not 0 < day <= 253402214400000:
            return JSONResponse({"error": "invalid title day"}, status_code=400)
        return JSONResponse({"gid": gid, "periods": await run_in_threadpool(store.active_titles, gid, day, True)})
    data = await run_in_threadpool(_group_meta_get, gid)
    return JSONResponse(data)


async def api_stats(request):
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    data = await run_in_threadpool(store.stats, gid)
    return JSONResponse(data)


# ── 人物档案（profiles/<uid>.md 画像档案）──────────────────────────

def _conc_payload(uid, conc_map: dict, names: dict) -> dict:
    """浓度：近 30 天各群发言占比。{total, items:[{gid,name,count,pct}]}"""
    if not str(uid).isdigit():
        return {"total": 0, "items": []}
    counts = conc_map.get(int(uid))
    if not counts:
        return {"total": 0, "items": []}
    total = sum(counts.values())
    items = [{"gid": gid, "name": names.get(gid, str(gid)), "count": c,
              "pct": round(c * 100.0 / total)}
             for gid, c in sorted(counts.items(), key=lambda x: -x[1])]
    return {"total": total, "items": items}


async def api_profiles(request):
    items = await run_in_threadpool(profiles.list_profiles)
    info = await run_in_threadpool(profiles.status)
    uids = [it["uid"] for it in items]
    avs = await run_in_threadpool(store.avatars_for, uids)
    conc = await run_in_threadpool(store.concentration_for, uids)
    names = await run_in_threadpool(store.group_names)
    for it in items:
        it["avatar"] = avs.get(int(it["uid"]), "") if str(it["uid"]).isdigit() else ""
        it["conc"] = _conc_payload(it["uid"], conc, names)
        it.pop("sections", None)   # 列表接口只给摘要
    return JSONResponse({"items": items, "total": len(items), **info})


async def api_profile(request):
    uid = (request.query_params.get("uid") or "").strip()
    if not uid.isdigit():
        return JSONResponse({"error": "uid required"}, status_code=400)
    data = await run_in_threadpool(profiles.get_profile, uid)
    if not data:
        return JSONResponse({"error": "not found"}, status_code=404)
    # 浓度按「全部档案 uid」计算（与 /api/profiles 共用同一缓存键，避免单 uid 重复扫描）
    all_items = await run_in_threadpool(profiles.list_profiles)
    all_uids = [it["uid"] for it in all_items]
    avs, conc, names = await asyncio.gather(
        run_in_threadpool(store.avatars_for, [uid]),
        run_in_threadpool(store.concentration_for, all_uids),
        run_in_threadpool(store.group_names),
    )
    data["avatar"] = avs.get(int(uid), "")
    data["conc"] = _conc_payload(uid, conc, names)
    return JSONResponse(data)


async def api_senders(request):
    gid = _int(request.query_params, "gid")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    items = await run_in_threadpool(store.recent_senders, gid)
    return JSONResponse({"items": items})


async def api_read(request):
    """POST ``{"gid": 群号, "ts": 毫秒时间戳}`` → 推进该群已读水位。

    参数必须严格校验：以前 ``body.get`` 直接调用，JSON 数组会让服务器 500；
    群号写成 "abc" 之类则可能悄悄写进错误的库行。非法请求统一 400，不写库。
    """
    try:
        body = await request.json()
    except Exception:
        body = None
    if not isinstance(body, dict):
        return JSONResponse({"error": "请求体必须是 JSON 对象", "code": "bad_request"},
                            status_code=400)
    gid = _gid_or_none(body.get("gid"))
    if not gid:
        return JSONResponse({"error": "gid 必须是正整数", "code": "bad_request"},
                            status_code=400)
    ts_raw = body.get("ts")
    ts = None
    if ts_raw not in (None, ""):
        ts = _strict_int(ts_raw)
        # SQLite 只存 64 位有符号整数：更大的时间戳会在绑定参数时抛 OverflowError
        if ts is None or ts < 0 or ts > _MAX_INT64:
            return JSONResponse({"error": "ts 必须是非负的 64 位整数", "code": "bad_request"},
                                status_code=400)
    new_ts = await run_in_threadpool(readstate.mark_read, gid, ts)
    _put_event({"type": "read", "gid": gid, "ts": new_ts})
    return JSONResponse({"gid": gid, "ts": new_ts})


async def api_unread(request):
    """GET /api/unread?gids=1,2（或单个 ?gid=1）

    各群「本地未读」条数 + 当前已读水位。前端只在 bootstrap 拿一次未读、之后靠增量，
    补抓补洞 / 别的标签页读过 / 推送丢帧都会让增量偏掉；这里给一个便宜的校准入口
    （只 COUNT，不返回消息），还顺手把其它标签页推进过的水位同步过来。

    单群查询必须归一成列表：以前直接把 ``?gid=`` 的整数丢给 ``store.unread_counts``，
    在那边 `for gid in gids` 上抛 TypeError（HTTP 500）。
    """
    read = await run_in_threadpool(readstate.get_all)
    params = request.query_params
    raw_gids = params.get("gids")
    if raw_gids is not None and str(raw_gids).strip():
        gids, err = _parse_gid_list(raw_gids)
        if gids is None:
            return JSONResponse({"error": err, "code": "bad_request"}, status_code=400)
    elif params.get("gid") not in (None, ""):
        gid = _gid_or_none(params.get("gid"))
        if not gid:
            return JSONResponse({"error": "gid 必须是正整数", "code": "bad_request"},
                                status_code=400)
        gids = [gid]
    else:
        gids = list(read.keys())
    if not gids:
        return JSONResponse({"counts": {}, "read": {}},
                            headers={"Cache-Control": "no-store"})
    counts = await run_in_threadpool(store.unread_counts, gids, read)
    return JSONResponse(
        {"counts": {str(g): n for g, n in counts.items()},
         "read": {str(g): t for g, t in read.items()}},
        headers={"Cache-Control": "no-store"},
    )


async def api_sync(request):
    """手动「立即同步」：对每个群做一次补抓，逐群返回真实结果。

    每个结果带 status（ok / partial / error），前端据此显示
    「新增 N 条」「补了一部分，还没补完」「同步失败」，不再把失败显示成成功。
    """
    if DEMO:
        # 演示模式不持有 cookie，也不连微博：明确告诉用户这是示例数据
        return JSONResponse({
            "demo": True, "results": [], "ok": True, "partial": False, "failed": False,
            "message": "演示模式：当前是本机示例数据，不会连接微博或同步新消息。",
        })
    gids = list(CFG["watched_gids"])
    try:
        body = await request.json()
        if body.get("gid"):
            gids = [int(body["gid"])]
    except Exception:
        pass
    results = []
    # 多群：先抓一遍每个群的最新一页，让所有群的最新消息尽快上屏/推送，
    # 再逐群做深度补抓（与桌面 Rust 版 prefetch_newest 同口径；单群跳过，减少一次重复请求）。
    prefetched: dict[int, int] = {}
    if len(gids) > 1:
        try:
            fn = getattr(PIPELINE, "prefetch_newest", None)
            if fn:
                prefetched = await run_in_threadpool(fn, gids) or {}
        except Exception as e:
            log.debug("sync prefetch_newest: %s", e)
    for gid in gids:
        extra = int(prefetched.get(int(gid)) or 0)
        try:
            res = await run_in_threadpool(PIPELINE.catch_up, gid, 50)
            if extra:
                res = dict(res)
                res["new"] = int(res.get("new") or 0) + extra
            results.append(res)
        except CookieExpiredError as e:
            results.append({"gid": gid, "new": extra, "status": "error",
                            "partial": False, "error": str(e)})
        except Exception as e:
            results.append({"gid": gid, "new": extra, "status": "error",
                            "partial": False, "error": f"{type(e).__name__}: {e}"})
    return JSONResponse({
        "results": results,
        "ok": all((r.get("status") or "ok") == "ok" for r in results),
        "partial": any(r.get("status") == "partial" for r in results),
        "failed": any(r.get("status") == "error" for r in results),
    })


# ── 监控群设置（只改 watched_gids，需要重启服务后生效）──────────

_GS_LOCAL_HOSTS = ("127.0.0.1", "localhost", "::1")
_GS_LOCAL_PEERS = ("127.0.0.1", "::1", "::ffff:127.0.0.1")


def _gs_json(payload: dict, status: int = 200) -> JSONResponse:
    # 群列表带账号信息，任何缓存（浏览器/代理）都不应该留下副本。
    return JSONResponse(payload, status_code=int(status),
                        headers={"Cache-Control": "no-store"})


def _gs_error(code: str, message: str, status: int = 400) -> JSONResponse:
    return _gs_json({"error": message, "code": code}, status)


def _gs_port(scheme: str, port) -> int:
    if port is None:
        return 443 if scheme == "https" else 80
    return int(port)


def _gs_request_ok(request) -> bool:
    """设置接口的防御边界：只接受本机页面发起的同源请求。

    与全局发送接口共用逻辑会造成行为回归，所以这里单独实现：
      * 实际来访端和 Host 必须是本机回环地址，且端口与服务实际监听端口一致；
      * 浏览器标了 Sec-Fetch-Site 时，只允许 same-origin / none；
      * 带 Origin 时必须与 request.url 的 scheme/hostname/port 完全一致
        （拒绝 null、恶意 Origin、别的端口、别的本机地址）；
      * 本机命令行/curl 这类不带 Origin 的请求放行（仍受 Host 限制）。
    """
    try:
        url = request.url
        scheme = (url.scheme or "").lower()
        host = (url.hostname or "").lower()
        rport = _gs_port(scheme, url.port)
    except Exception:
        return False
    if scheme not in ("http", "https") or host not in _GS_LOCAL_HOSTS:
        return False
    # 即使用户手动将服务监听到局域网，也只允许本机维护监控群配置。
    client = getattr(request, "client", None)
    if client is None or (getattr(client, "host", "") or "").lower() not in _GS_LOCAL_PEERS:
        return False
    # Host 里的端口必须是实际监听端口（防 Host: 127.0.0.1:9999 绕过 Origin）。
    scope = getattr(request, "scope", None) or {}
    server = scope.get("server") if isinstance(scope, dict) else None
    if server and len(server) > 1 and server[1] is not None:
        try:
            if int(server[1]) != rport:
                return False
        except (TypeError, ValueError):
            return False

    sfs = (request.headers.get("sec-fetch-site") or "").strip().lower()
    if sfs and sfs not in ("same-origin", "none"):
        return False

    origin = (request.headers.get("origin") or "").strip()
    if not origin:
        return True
    try:
        o = urlparse(origin)
        oscheme = (o.scheme or "").lower()
        ohost = (o.hostname or "").lower()
        oport = _gs_port(oscheme, o.port)
    except Exception:
        return False
    if not oscheme or not ohost:
        return False
    if o.username or o.password or o.params or o.query or o.fragment:
        return False
    if o.path not in ("", "/"):
        return False
    if oscheme != scheme or ohost != host or oport != rport:
        return False
    return True


def _gs_names() -> dict:
    try:
        return store.group_names()
    except Exception:
        return {}


def _gs_config_state(path):
    """读磁盘配置快照；失败返回 (None, ConfigStoreError)。"""
    try:
        return config_store.read_snapshot(path), None
    except config_store.ConfigStoreError as e:
        return None, e


def _gs_path_key(value) -> str:
    s = str(value or "").strip()
    if not s:
        return ""
    try:
        return os.path.normcase(os.path.abspath(s))
    except Exception:
        return s


def _gs_tls_bool(value) -> bool:
    if isinstance(value, str):
        return value.strip().lower() not in ("0", "false", "no", "off", "")
    return bool(value)


def _gs_drift(snap) -> str:
    """磁盘配置里会影响账号/数据源/网络边界的字段是否已与运行配置不同。

    改了这些字段后，继续用当前进程里的 Cookie/数据库去编辑会把 watched_gids
    写到另一套账号的配置里。此时必须提示重启，不能假装热更新。
    """
    try:
        disk = settings.effective_config(snap.data)
    except Exception:
        return "磁盘配置无法按当前规则解析，请先重启服务后再编辑监控群。"
    changed = (
        bool(disk.get("demo_mode")) != bool(DEMO)
        or _gs_path_key(disk.get("db_path")) != _gs_path_key(CFG.get("db_path"))
        or _gs_path_key(disk.get("crawler_project_dir"))
           != _gs_path_key(CFG.get("crawler_project_dir"))
        or _gs_path_key(disk.get("cookie_env_path"))
           != _gs_path_key(CFG.get("cookie_env_path"))
        or _gs_tls_bool(disk.get("tls_verify")) != _gs_tls_bool(CFG.get("tls_verify"))
    )
    if not changed:
        return ""
    return ("磁盘配置里的凭证来源、数据库路径、抓取项目目录、演示模式或证书校验"
            "已与当前运行配置不同。请先重启服务，让新配置生效后再编辑监控群。")


async def api_storage(request):
    """GET 查看归档路径；POST {path} 修改归档保存位置（重启后迁移生效）。"""
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    if request.method == "GET":
        try:
            return _gs_json(await run_in_threadpool(storage_mod.info))
        except Exception as e:
            log.warning("读取归档位置失败：%s", type(e).__name__)
            return _gs_error("storage_unavailable", "读取归档位置失败，请检查配置。", 500)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    try:
        res = await run_in_threadpool(storage_mod.save_path, body.get("path"))
    except storage_mod.StorageError as e:
        return _gs_error(e.code, str(e), e.status)
    except Exception as e:
        log.warning("保存归档位置失败：%s", type(e).__name__)
        return _gs_error("storage_unavailable", "保存归档位置失败，请检查目录权限或配置。", 500)
    return _gs_json(res)


async def api_storage_pick(request):
    """POST {current}：弹出系统文件夹选择框，返回自动拼好默认文件名的完整路径。"""
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    try:
        res = await run_in_threadpool(storage_mod.pick_directory, body.get("current"))
    except storage_mod.StorageError as e:
        return _gs_error(e.code, str(e), e.status)
    except Exception as e:
        log.warning("选择归档目录失败：%s", type(e).__name__)
        return _gs_error("pick_failed", "无法打开文件夹选择窗口，请稍后重试。", 500)
    return _gs_json(res)


async def api_ai_settings(request):
    """GET：AI 配置状态（Key 只回打码提示）；POST：保存 AI 配置 / 人物档案提示词。"""
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    if request.method == "GET":
        try:
            res = await run_in_threadpool(ai_settings.info)
        except Exception as e:
            log.warning("读取 AI 配置失败：%s", type(e).__name__)
            return _gs_error("ai_settings_error", "读取 AI 配置失败。", 500)
        return _gs_json(res)
    try:
        body = await request.json()
    except Exception:
        return _gs_error("bad_request", "请求体必须是 JSON 对象", 400)
    if not isinstance(body, dict):
        return _gs_error("bad_request", "请求体必须是 JSON 对象", 400)
    base_rev = str(body.get("base_revision") or "")
    try:
        res = await run_in_threadpool(ai_settings.save_fields, body, base_revision=base_rev)
    except ai_settings.AISettingsError as e:
        return _gs_error(e.code, str(e), e.status)
    except Exception as e:
        log.warning("保存 AI 配置失败：%s", type(e).__name__)
        return _gs_error("write_failed", "AI 配置写入失败，请稍后重试。", 500)
    return _gs_json(res)


async def api_profile_ai_candidates(request):
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    try:
        res = await run_in_threadpool(profile_ai.candidates)
    except Exception as e:
        log.warning("读取人物档案候选失败：%s", type(e).__name__)
        return _gs_error("candidates_failed", "读取人物列表失败。", 500)
    return _gs_json(res)


async def api_profile_ai_update(request):
    """POST {uid, prompt?}：用已配置的 AI 服务与提示词更新人物档案。"""
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    try:
        body = await request.json()
    except Exception:
        return _gs_error("bad_request", "请求体必须是 JSON 对象", 400)
    if not isinstance(body, dict):
        return _gs_error("bad_request", "请求体必须是 JSON 对象", 400)
    uid = str(body.get("uid") or "").strip()
    if not (uid.isdigit() and len(uid) >= 5):
        return _gs_error("bad_uid", "请先选择要更新的人物。", 400)
    prompt = body.get("prompt")
    if prompt is not None and not isinstance(prompt, str):
        return _gs_error("invalid_prompt", "提示词必须是文本。", 400)
    prompt = str(prompt or "").strip()
    saved_ai = None
    if prompt:
        try:
            saved_ai = await run_in_threadpool(
                ai_settings.save_fields, {"profile_prompt": prompt},
                base_revision=str(body.get("base_revision") or ""))
        except ai_settings.AISettingsError as e:
            return _gs_error(e.code, str(e), e.status)
    try:
        res = await run_in_threadpool(profile_ai.update_profile, uid, prompt or None)
    except profile_ai.ProfileAIError as e:
        return _gs_error(e.code, str(e), e.status)
    except Exception as e:
        log.warning("AI 更新人物档案失败：%s", type(e).__name__)
        return _gs_error("profile_ai_failed", "AI 更新人物档案失败，请稍后重试。", 500)
    if saved_ai and saved_ai.get("revision"):
        res["ai_revision"] = saved_ai.get("revision")
    return _gs_json(res)


async def api_group_settings(request):
    """GET /api/groups/settings

    返回已加入群（仅 gid/name/member_count）、当前进程实际生效的群、
    磁盘配置里待重启生效的群，以及保存所需的 revision。不返回 Cookie、
    配置全文或任何本机路径。
    """
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    current = [int(g) for g in CFG["watched_gids"]]

    if DEMO:
        # 演示模式：在 config_path()/read_snapshot 之前短路，不读正式配置、
        # 不读 Cookie、不联网、不写盘；只展示当前运行里的示例群。
        names = await run_in_threadpool(_gs_names)
        joined = group_settings.entries(current, names)
        payload = group_settings.build_payload(
            demo=True, current=current, pending=current, names=names,
            joined=joined, revision="", config_exists=False, config_ok=False,
            can_edit=False,
            message="演示模式：只显示示例群，界面修改不会写入任何配置，也不会连接微博。")
        return _gs_json(payload)

    path = settings.config_path()
    snap, cfg_err = await run_in_threadpool(_gs_config_state, path)
    names = await run_in_threadpool(_gs_names)
    pending = list(snap.watched) if snap else current
    revision = snap.revision if snap else ""

    if cfg_err:
        payload = group_settings.build_payload(
            demo=False, current=current, pending=current, names=names, joined=[],
            revision="", config_exists=False, config_ok=False, can_edit=False,
            error=str(cfg_err), code=cfg_err.code)
        return _gs_json(payload)

    drift = _gs_drift(snap)
    if drift:
        payload = group_settings.build_payload(
            demo=False, current=current, pending=pending, names=names, joined=[],
            revision=revision, config_exists=True, config_ok=True, can_edit=False,
            error=drift, code="restart_required")
        return _gs_json(payload)

    try:
        cookie, _src = await run_in_threadpool(settings.read_cookie)
    except Exception:
        cookie = ""
    if not cookie:
        payload = group_settings.build_payload(
            demo=False, current=current, pending=pending, names=names, joined=[],
            revision=revision, config_exists=True, config_ok=True, can_edit=False,
            error="未找到可用的微博 Cookie，请先运行 setup.bat 或更新 Cookie。",
            code="no_cookie")
        return _gs_json(payload)

    try:
        raw = await run_in_threadpool(
            weibo_groups.fetch_joined_groups, cookie, settings.tls_verify())
        joined = group_settings.sanitize_joined(raw)
    except weibo_groups.GroupApiError as e:
        payload = group_settings.build_payload(
            demo=False, current=current, pending=pending, names=names, joined=[],
            revision=revision, config_exists=True, config_ok=True, can_edit=False,
            error=str(e), code=e.code)
        return _gs_json(payload)
    except Exception as e:
        log.warning("读取已加入群失败：%s", type(e).__name__)
        payload = group_settings.build_payload(
            demo=False, current=current, pending=pending, names=names, joined=[],
            revision=revision, config_exists=True, config_ok=True, can_edit=False,
            error="读取已加入的群失败，请检查网络后重试。", code="network")
        return _gs_json(payload)

    message = ""
    if not joined:
        message = "没有查到已加入的群。请确认这个账号确实加入过群聊。"
    payload = group_settings.build_payload(
        demo=False, current=current, pending=pending, names=names, joined=joined,
        revision=revision, config_exists=True, config_ok=True,
        can_edit=bool(joined), message=message)
    return _gs_json(payload)


def _persist_group_info(raw, gids) -> int:
    """网页里保存监控群时，把已核实的群资料一并写库。

    只写 gid/群名的话，重载配置后首屏只有数字、成员数 0、无头像；
    向导（scripts/first_setup.py）一直是写完整资料的，这里保持一致。
    """
    try:
        from weibo_im import db as wim_db
    except Exception:
        return 0
    keep = set()
    for g in gids or []:
        try:
            keep.add(int(g))
        except (TypeError, ValueError):
            pass
    rows = []
    for g in raw or []:
        if not isinstance(g, dict):
            continue
        try:
            gid = int(g.get("id") or g.get("gid") or 0)
        except (TypeError, ValueError):
            continue
        if gid not in keep:
            continue
        rows.append({
            "gid": gid, "name": g.get("name") or str(gid),
            "avatar": g.get("avatar") or "",
            "round_avatar": g.get("round_avatar") or "",
            "member_count": g.get("member_count") or 0,
            "max_member": g.get("max_member") or 0,
            "owner_id": g.get("owner_id") or 0,
            "admins": None,
            "summary": g.get("summary") or "",
            "group_type": g.get("group_type") or 0,
            "super_group_type": g.get("super_group_type") or 0,
            "status": g.get("status") or 0,
            "validate_type": g.get("validate_type") or 0,
            "raw_json": json.dumps(g, ensure_ascii=False),
        })
    if not rows:
        return 0
    try:
        n = int(wim_db.save_groups(rows) or 0)
    except Exception as e:
        log.debug("群资料入库失败：%s", e)
        return 0
    try:
        store.invalidate_group_names()
    except Exception:
        pass
    return n


async def api_group_settings_save(request):
    """POST /api/groups/settings {gids:[...], base_revision:"..."}

    保存只原子改写 config.json 的 watched_gids，进程内生效配置保持不变：
    用户必须重启服务，界面会显示「当前生效」与「待重启生效」两组群。
    """
    if not _gs_request_ok(request):
        return _gs_error("forbidden", "forbidden", 403)
    if DEMO:
        return _gs_error("demo", "演示模式不会写入配置。", 403)
    try:
        body = await request.json()
    except Exception:
        body = None
    try:
        gids, base_revision = group_settings.parse_save_body(body)
    except group_settings.SettingsError as e:
        return _gs_error(e.code, str(e), e.status)

    # 保存前先验证磁盘配置：缺文件/损坏/字段非法/运行配置已漂移都直接拒绝，
    # 不能用当前进程里的旧账号去写另一份配置。
    path = settings.config_path()
    snap, cfg_err = await run_in_threadpool(_gs_config_state, path)
    if cfg_err:
        return _gs_error(cfg_err.code, str(cfg_err), cfg_err.status)
    drift = _gs_drift(snap)
    if drift:
        return _gs_error("restart_required", drift, 409)

    try:
        cookie, _src = await run_in_threadpool(settings.read_cookie)
    except Exception:
        cookie = ""
    if not cookie:
        return _gs_error("no_cookie",
                         "未找到可用的微博 Cookie，请先运行 setup.bat 或更新 Cookie。", 400)

    try:
        raw = await run_in_threadpool(
            weibo_groups.fetch_joined_groups, cookie, settings.tls_verify())
        joined = group_settings.sanitize_joined(raw)
    except weibo_groups.GroupApiError as e:
        return _gs_error(e.code, str(e), e.status)
    except Exception as e:
        log.warning("保存前读取已加入群失败：%s", type(e).__name__)
        return _gs_error("network", "读取已加入的群失败，请检查网络后重试。", 502)
    if not joined:
        return _gs_error("empty_joined",
                         "没有查到已加入的群，无法保存。请确认账号仍加入过群聊。", 400)
    try:
        group_settings.ensure_joined(gids, joined)
    except group_settings.SettingsError as e:
        return _gs_error(e.code, str(e), e.status)

    try:
        res = await run_in_threadpool(
            config_store.write_watched_gids, path, gids, base_revision)
    except config_store.ConfigStoreError as e:
        return _gs_error(e.code, str(e), e.status)
    except Exception as e:
        log.warning("保存监控群失败：%s", type(e).__name__)
        return _gs_error("write_failed",
                         "config.json 写入失败（目录权限/磁盘问题），配置未改变。", 500)

    # 进程内 CFG / 群列表 / Pipeline / 实时连接一律不动：只有重启后新配置才生效。
    current = [int(g) for g in CFG["watched_gids"]]
    pending = list(res.get("pending") or gids)
    # 新勾选的群：群名/头像/成员数写进本地库，重启后首屏不再只剩群号。
    await run_in_threadpool(_persist_group_info, raw, pending)
    names = await run_in_threadpool(_gs_names)
    for g in joined:
        names[int(g["gid"])] = g["name"]
    payload = group_settings.build_payload(
        demo=False, current=current, pending=pending, names=names, joined=joined,
        revision=res.get("revision") or "", config_exists=True, config_ok=True,
        can_edit=True,
        message=("已保存。重启服务后生效：当前页面仍在用原来的群。"
                 if pending != current else
                 "已保存；所选群与当前生效一致，无需重启。"))
    payload["saved"] = True
    payload["written"] = bool(res.get("written"))
    return _gs_json(payload)



def _cred_hash(cookie: str | None = None) -> str:
    """当前登录凭证指纹。

    发送校验与真正的发送请求共用这一份快照：页面拿到的 token 就是它，
    后端每次写操作都重新算一遍并与请求里的 sess 比对。
    """
    if cookie is None:
        try:
            cookie, _src = settings.read_cookie()
        except Exception:
            cookie = ""
    return hashlib.sha256((cookie or "").encode("utf-8")).hexdigest()[:16] if cookie else ""


def _live_cred() -> str:
    st = LIVE.snapshot() if LIVE else {}
    return str((st or {}).get("cred") or "")


# 本进程第一次写操作用到的凭证指纹：此后磁盘 cookie 变了就说明配置被换过，
# 在实时连接重新识别之前一律不允许继续发送（页面/脚本都一样）。
_BOOT_CRED: str | None = None


def _boot_cred(cookie: str | None = None) -> str:
    """进程启动后的第一个凭证指纹（基线）。``cookie`` 传入本次请求的快照，避免多读一次。"""
    global _BOOT_CRED
    if _BOOT_CRED is None:
        _BOOT_CRED = _cred_hash(cookie)
    return _BOOT_CRED


def _cred_mismatch(cookie: str | None = None) -> bool:
    """实时连接持有的凭证是否已不等于磁盘上的当前凭证（换号 / 换 cookie）。"""
    st = LIVE.snapshot() if LIVE else {}
    live_uid = int((st or {}).get("own_uid") or 0)
    live_cred = _live_cred()
    cred = _cred_hash(cookie)
    return bool(live_uid and cred and live_cred and live_cred != cred)


def _cookie_snapshot() -> str:
    """读一次 cookie。写操作里**只准读这一处**：校验和发送必须用同一份快照。"""
    try:
        cookie, _src = settings.read_cookie()
    except Exception:
        cookie = ""
    return cookie or ""


def _check_cred(sent, request=None, cookie: str | None = None) -> JSONResponse | None:
    """写操作前核对页面所属凭证。

    旧页面（登录 A 时打开）在配置向导把账号换成 B 之后，不能继续用 B 的
    cookie 发消息：token 不匹配一律 409，由前端提示刷新。

    ``cookie`` 传入本次请求已读取的凭证快照；不传才现场读（只给非写路径用）。
    分成两次读会有「校验 A、实际用 B 发」的窗口。

    只约束「浏览器页面」发起的请求（带 Origin）。命令行/脚本/测试没有 Origin，
    仍受 _cred_mismatch（实时连接和磁盘 cookie 不一致）保护。
    """
    cur = _cred_hash(cookie)
    if not cur:
        return None          # 没有 cookie：交给发送逻辑报「cookie 已过期」
    if request is not None and not (request.headers.get("origin") or ""):
        return None
    sent = str(sent or "").strip()
    if not sent:
        return JSONResponse({"error": "页面与当前登录凭证不同步，请刷新页面后再发送",
                             "code": "identity_changed"}, status_code=409)
    if not hmac.compare_digest(sent, cur):
        return JSONResponse({"error": "登录账号或 Cookie 已经变更：页面已停止发送，"
                                       "请刷新页面确认当前身份后再发",
                             "code": "identity_changed"}, status_code=409)
    return None


def _not_watched(gid) -> bool:
    """目标群是否已不在监控范围（配置变更后）。监控范围 = 归档范围，不是权限。"""
    try:
        return bool(gid) and not DEMO and int(gid) not in [int(g) for g in CFG["watched_gids"]]
    except (TypeError, ValueError):
        return False


def _write_guard(request, gid: int = 0, cookie: str | None = None) -> JSONResponse | None:
    """所有写操作（发送/附件/表情/撤回/表态）共用的前置校验。

    ``cookie`` 为本次请求的凭证快照（见 :func:`_write_identity`）；不传才现场读。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    if _cred_mismatch(cookie):
        return JSONResponse({"error": "登录账号已变更（实时连接仍是旧账号），请重启服务后再发送",
                             "code": "identity_changed"}, status_code=409)
    boot = _boot_cred(cookie)
    cur = _cred_hash(cookie)
    if boot and cur and not hmac.compare_digest(boot, cur):
        return JSONResponse({"error": "登录账号或 Cookie 已在本进程运行期间变更："
                                       "请刷新页面并确认当前身份后再发送",
                             "code": "identity_changed"}, status_code=409)
    return None


def _write_identity(request, gid: int = 0, sess=None) -> tuple[str, JSONResponse | None]:
    """写操作的统一身份入口：**读一次** cookie，做完所有校验，返回快照。

    校验和真正的上游请求共用这一份 ``cookie``，中途换号只会得到 409，
    不会出现「校验 A、实际用 B 发」。
    """
    cookie = _cookie_snapshot()
    bad = _write_guard(request, gid, cookie)
    if bad:
        return "", bad
    bad = _check_cred(sess, request, cookie)
    if bad:
        return "", bad
    return cookie, None


def _send_info(cookie: str | None = None) -> dict:
    """发送能力（前端据此显示/隐藏输入框、给出上限提示）。"""
    st = LIVE.snapshot() if LIVE else {}
    cred = _cred_hash(cookie)
    stale = _cred_mismatch(cookie)
    return {
        "enabled": bool(CFG.get("send_enabled", True)) and bool(CFG["watched_gids"]),
        # 身份用实时连接自己的凭证核过才算数；不一致时宁可不展示「我」，
        # 也不要出现「显示 A、实际用 B 发」。
        "own_uid": 0 if stale else int((st or {}).get("own_uid") or 0),
        "own_name": "" if stale else ((st or {}).get("own_name") or ""),
        "cred": cred,
        "identity_stale": stale,
        "max_image": send.MAX_IMAGE,
        "max_file": send.MAX_FILE,
        "max_video": send.MAX_VIDEO,
        "max_video_secs": send.MAX_VIDEO_SECS,
        "max_sticker": send.MAX_STICKER,
    }


def _send_origin_ok(request) -> bool:
    """只接受本页面发起的写请求（防别的网页 CSRF 调本地端口）。

    浏览器跨站 POST 一定带 Origin；同源页面/命令行工具可能不带，缺省放行。
    """
    origin = request.headers.get("origin") or ""
    if not origin:
        return True
    try:
        host = urlparse(origin).hostname or ""
    except Exception:
        return False
    if host not in ("127.0.0.1", "localhost", "[::1]", "::1"):
        return False
    return True


def _remember_sent(raw: dict, gid: int) -> tuple[dict | None, dict]:
    """把刚发出去的消息按正常 Pipeline 路径归档，并返回 (item, 归档状态)。

    发送成功（上游已确认）≠ 本地归档成功：写库/解析失败时保留补抓边界，接口仍然
    报 ok（消息确实发出去了），但用 archived=False / archive_pending=True 让前台
    提示「本地归档待补」，不能把它显示成可重发的发送失败。
    """
    mid = send.sent_mid(raw)
    status = {"archived": False, "pending": False, "error": None}
    if not mid:
        status["error"] = "发送响应缺少消息 ID"
        return None, status
    if int(gid) not in CFG["watched_gids"]:
        return None, status       # 不在监控列表的群不写本地库（界面也不会展示）
    try:
        rep = PIPELINE.archive_sent(raw, int(gid), mid)
    except Exception as e:
        log.warning("remember sent mid=%s: %s", mid, e)
        item = None
        try:
            items = store.fetch_by_mids(int(gid), [mid])
            item = items[0] if items else None
        except Exception:
            pass
        if item:
            status["archived"] = True
            return item, status
        status["pending"] = True
        status["error"] = f"{type(e).__name__}: {e}"
        try:
            PIPELINE.mark_incomplete(int(gid), int(mid) - 1,
                                     why="发送成功但本地归档异常")
        except Exception:
            pass
        return None, status
    item = None
    if rep.get("archived"):
        try:
            items = store.fetch_by_mids(int(gid), [mid])
            item = items[0] if items else None
        except Exception as e:
            log.debug("fetch sent mid=%s: %s", mid, e)
    status["archived"] = bool(rep.get("archived"))
    status["pending"] = not status["archived"]
    status["error"] = rep.get("error")
    return item, status


def _sent_payload(raw: dict, item: dict | None, status: dict, **extra) -> dict:
    out = {"ok": True, "mid": send.sent_mid(raw), "item": item,
           "archived": bool(status.get("archived")),
           "archive_pending": bool(status.get("pending")),
           "archive_error": status.get("error")}
    out.update(extra)
    return out


def _send_error(e: Exception) -> JSONResponse:
    if isinstance(e, send.CookieExpiredError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=401)
    if isinstance(e, send.UnsupportedFile):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=400)
    if isinstance(e, send.SendError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=502)
    log.exception("send failed")
    return JSONResponse({"error": f"发送失败：{type(e).__name__}: {e}"}, status_code=500)


async def api_send_text(request):
    """发文字/表情：POST {gid, text} → 微博 → 落库 → 推给页面。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        return JSONResponse({"error": "请求体必须是 JSON 对象", "code": "bad_body"},
                            status_code=400)
    try:
        gid = int(body.get("gid") or 0)
    except Exception:
        gid = 0
    text = str(body.get("text") or "")
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    # 身份校验与真正发送共用同一份 cookie 快照：期间再换号也不会串号。
    cred_cookie, bad = _write_identity(request, gid, body.get("sess"))
    if bad:
        return bad
    # 引用回复：前端只传被引用消息的 mid，正文由服务端按平台格式拼装
    # （「原文」+ 分隔行 + @作者 发言，嵌套引用天然成立）。以库内全文为准，
    # 不信任前端可能被截断/改写的文本。
    quote_mid = str(body.get("quote_mid") or "").strip()
    if quote_mid:
        text = text.strip()
        if not text:
            return JSONResponse({"error": "回复内容不能为空", "code": "empty_text"},
                                status_code=400)
        try:
            rows = store.fetch_by_mids(gid, [quote_mid])
        except Exception as e:
            log.warning("quote target lookup mid=%s gid=%s: %s", quote_mid, gid, e)
            return JSONResponse({"error": "读取被引用的消息失败", "code": "quote_lookup"},
                                status_code=500)
        target = rows[0] if rows else None
        if not target:
            return JSONResponse({"error": "被引用的消息不在这个群，或还没有归档",
                                 "code": "quote_missing"}, status_code=400)
        if target.get("recalled") or target.get("kind") in ("system", "recall"):
            return JSONResponse({"error": "这条消息不能引用（系统消息或已撤回）",
                                 "code": "quote_unsupported"}, status_code=400)
        own_uid = int((_send_info() or {}).get("own_uid") or 0)
        # 引用条上的「@TA」开关：前端明确传 false 才不加 @；缺省保持平台默认行为
        qm = body.get("quote_mention", True)
        mention = not (qm is False or str(qm).strip().lower() in ("false", "0", "no", "off"))
        try:
            text = quoting.compose_reply(target, text, own_uid=own_uid, mention=mention)
        except ValueError as e:
            return JSONResponse({"error": str(e), "code": "quote_unsupported"},
                                status_code=400)
    try:
        raw = await run_in_threadpool(send.send_group_text, gid, text, cred_cookie)
    except Exception as e:
        return _send_error(e)
    item, arch = _remember_sent(raw, gid)
    # 入库成功时 Pipeline 的 on_new 已经统一广播过；重复回推走 INSERT OR IGNORE，
    # 这里不再补发 _fetch_new，避免同一条消息被广播两次。
    return JSONResponse(_sent_payload(raw, item, arch, not_watched=_not_watched(gid)))


async def api_send_upload(request):
    """发图片/文件/视频：原始字节流上传（?gid=&name=&kind=auto）。

    用裸 body 而不是 multipart：Starlette 的表单解析对单个 part 有大小上限，
    而这里要支持 100MB 的视频；同时便于前端用 XHR 显示上传进度。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        gid = int(request.query_params.get("gid") or 0)
    except Exception:
        gid = 0
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    cred_cookie, bad = _write_identity(request, gid, request.query_params.get("sess"))
    if bad:
        return bad
    name = (request.query_params.get("name") or "file").strip()
    name = re.sub(r"""[\\/:*?"<>|
\n]""", "_", name).strip()[:180] or "file"
    kind = (request.query_params.get("kind") or "auto").lower()
    if kind not in ("auto", "image", "file", "video"):
        kind = "auto"

    tmpdir = DATA_BASE / "tmp"
    tmpdir.mkdir(parents=True, exist_ok=True)
    suffix = Path(name).suffix[:12]
    fd, tmp_path = tempfile.mkstemp(prefix="wcd-upload-", suffix=suffix, dir=str(tmpdir))
    total = 0
    limit = send.MAX_FILE
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in request.stream():
                total += len(chunk)
                if total > limit:
                    raise send.UnsupportedFile(f"文件不能超过 {limit // (1024 * 1024)}MB")
                f.write(chunk)
        if not total:
            raise send.SendError("空文件，没有可发送的内容")
        # 单独建一个工作目录、文件名保持原样：微博按文件名展示文件卡片，
        # 之前用「pid-时间戳-名字」会把这个前缀也显示给群友。
        jobdir = tempfile.mkdtemp(prefix="wcd-job-", dir=str(tmpdir))
        upload_path = os.path.join(jobdir, name)
        os.replace(tmp_path, upload_path)
        try:
            raw, meta = await run_in_threadpool(
                send.send_group_media, gid, upload_path, kind, cred_cookie, name)
        finally:
            shutil.rmtree(jobdir, ignore_errors=True)
    except Exception as e:
        try:
            os.remove(tmp_path)
        except OSError:
            pass
        return _send_error(e)

    item, arch = _remember_sent(raw, gid)
    return JSONResponse(_sent_payload(raw, item, arch, kind=meta.get("kind"),
                                      name=meta.get("name"), size=meta.get("size"),
                                      not_watched=_not_watched(gid)))


async def _json_body(request) -> dict | None:
    """请求体必须是 JSON 对象。

    非对象（数组/字符串/null）以前会让 body.get 抛 AttributeError → 500；
    统一在这里挡成 400，且不会触达上游。
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        return None
    return body


async def api_send_info(request):
    return JSONResponse(_send_info())


def _recall_error(e: Exception) -> JSONResponse:
    if isinstance(e, send.CookieExpiredError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=401)
    if isinstance(e, send.RecallError):
        # 「群 ID / 消息 ID 不合法」是请求侧问题，其余当上游失败
        msg = str(e)
        status = 400 if msg.startswith(("群 ID", "消息 ID")) else 502
        return JSONResponse({"error": msg, "code": e.code, "detail": e.detail},
                            status_code=status)
    if isinstance(e, send.SendError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=502)
    log.exception("recall failed")
    return JSONResponse({"error": f"撤回失败：{type(e).__name__}: {e}"}, status_code=500)


async def api_recall(request):
    """撤回自己发出的群消息：POST {gid, mid}。

    微博撤回是服务端按 mid 定位（网页版右键菜单「撤回」直接发，无二次确认）。
    这里只做两道本地护栏：写接口 Origin 校验、只能撤自己发的（库里有这条时核对作者）。
    撤回成功后服务端会给在线端推 331（info.ids=原 mid），本地由既有链路打「已撤回」标签
    并写入撤回通知；前端同时乐观标记，不等推送。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        return JSONResponse({"error": "请求体必须是 JSON 对象", "code": "bad_body"},
                            status_code=400)
    try:
        gid = int(body.get("gid") or 0)
    except Exception:
        gid = 0
    mid = str(body.get("mid") or "").strip()
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    if not mid.isdigit():
        return JSONResponse({"error": "消息 ID 不合法", "code": "bad_mid"}, status_code=400)
    cookie, bad = _write_identity(request, gid, body.get("sess"))
    if bad:
        return bad
    # 只能撤回自己发的消息：本地有这条就核对作者（没有的群交给微博判定）
    try:
        rows = store.fetch_by_mids(gid, [mid])
    except Exception as e:
        log.debug("recall lookup mid=%s: %s", mid, e)
        rows = []
    info = _send_info(cookie) or {}
    own_uid = int(info.get("own_uid") or 0)
    if rows and own_uid and int(rows[0].get("sender_id") or 0) != own_uid:
        return JSONResponse({"error": "只能撤回自己发的消息", "code": "not_owner"},
                            status_code=403)
    try:
        data = await run_in_threadpool(send.recall_group_message, gid, mid, cookie)
    except Exception as e:
        return _recall_error(e)
    note = ((data.get("info") or {}) if isinstance(data.get("info"), dict) else {}).get("recall_text") or ""
    return JSONResponse({"ok": True, "gid": gid, "mid": mid, "recall_text": note,
                         "recalled_by": info.get("own_name") or ""})


def _attitude_error(e: Exception) -> JSONResponse:
    if isinstance(e, send.CookieExpiredError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=401)
    if isinstance(e, send.AttitudeError):
        msg = str(e)
        status = 400 if ("不合法" in msg) else 502
        return JSONResponse({"error": msg, "code": e.code, "detail": e.detail},
                            status_code=status)
    if isinstance(e, send.SendError):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=502)
    log.exception("attitude failed")
    return JSONResponse({"error": f"表态失败：{type(e).__name__}: {e}"}, status_code=500)


async def api_attitude(request):
    """给消息表态 / 取消表态：POST {gid, mid, attitude, type}。

    attitude 是官方表情短语（不带方括号），type=1 表态、2 取消。
    成功后由微博推 9999 attitude_update 事件（本地链路已支持），前端同时做乐观更新。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        return JSONResponse({"error": "请求体必须是 JSON 对象", "code": "bad_body"},
                            status_code=400)
    try:
        gid = int(body.get("gid") or 0)
    except Exception:
        gid = 0
    mid = str(body.get("mid") or "").strip()
    attitude = str(body.get("attitude") or "").strip()
    try:
        typ = int(body.get("type") or 1)
    except Exception:
        typ = 1
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)
    if not mid.isdigit():
        return JSONResponse({"error": "消息 ID 不合法", "code": "bad_mid"}, status_code=400)
    if not attitude:
        return JSONResponse({"error": "表态表情不能为空", "code": "bad_attitude"}, status_code=400)
    cookie, bad = _write_identity(request, gid, body.get("sess"))
    if bad:
        return bad
    try:
        data = await run_in_threadpool(send.send_group_attitude, gid, mid, attitude, typ,
                                       cookie)
    except Exception as e:
        return _attitude_error(e)
    return JSONResponse({"ok": True, "gid": gid, "mid": mid,
                         "attitude": attitude, "type": typ,
                         "result": data.get("result")})


ATTITUDES_CACHE: dict = {"at": 0.0, "items": []}


async def api_attitudes(request):
    """官方允许发送的表态值（网页版 `attitude_config.attitudes`），缓存 24 小时。

    接口失败/演示模式返回内置兜底列表：面板不能因为读不到配置就空掉。
    """
    now = time.time()
    if ATTITUDES_CACHE["items"] and now - ATTITUDES_CACHE["at"] < 86400:
        return JSONResponse({"items": ATTITUDES_CACHE["items"]})
    if DEMO:
        return JSONResponse({"items": list(send.ATTITUDE_FALLBACK), "fallback": True, "demo": True})
    try:
        items = await run_in_threadpool(send.attitude_values)
    except Exception:
        items = list(send.ATTITUDE_FALLBACK)
    if items:
        ATTITUDES_CACHE.update({"at": now, "items": items})
    return JSONResponse({"items": items,
                         "fallback": items == list(send.ATTITUDE_FALLBACK)})




async def api_update_check(request):
    """检查 GitHub 上的最新正式版；force=1 绕开 24 小时节流。

    查询失败返回 200 + ok=false：更新提示不可用不能影响本地功能。
    演示模式只返回本机版本信息，不联网、不读真实缓存。
    """
    if DEMO:
        return JSONResponse(update.local_info())
    force = str(request.query_params.get("force") or "").strip().lower() in ("1", "true", "yes")
    try:
        result = await run_in_threadpool(update.check, force)
    except Exception as e:
        log.warning("update check failed: %s", e)
        result = {"ok": False, "error": f"检查更新失败：{type(e).__name__}: {e}"}
    return JSONResponse(result)


async def api_status(request):
    return JSONResponse({
        "live": LIVE.snapshot() if LIVE else None,
        "server_time": int(time.time() * 1000),
        "uptime_s": int((time.time() * 1000 - _STARTED_AT) / 1000),
        "watched_gids": CFG["watched_gids"],
    })


# ── 媒体文件与代理 ───────────────────────────────────────────

# 浏览器能直接展示、不需要落盘的类型：PDF 查看器 / HTML / 纯文本 / 图片 / 音视频。
# 其余（zip、epub、office、apk…）一律 attachment 下载 —— 否则 Chrome 会先开一个
# 空白标签页再关掉，看起来就是「闪一下」。
_INLINE_FILE_EXTS = {
    ".pdf", ".html", ".htm", ".xhtml", ".txt", ".md", ".markdown", ".log",
    ".json", ".jsonl", ".xml", ".svg", ".png", ".jpg", ".jpeg", ".gif",
    ".webp", ".bmp", ".ico", ".mp3", ".wav", ".ogg", ".m4a", ".flac",
    ".mp4", ".webm", ".m4v", ".mov",
}
_BAD_FILENAME_CHARS = re.compile(r'[\x00-\x1f\x7f"\\/:*?<>|]')

# 浏览器会按「主动文档」解析的类型：HTML/XHTML/SVG/XML 都能执行脚本、提交表单
# 或加载外部资源。文件预览必须隔离到不透明源（sandbox，且不授予脚本/同源），
# 只保留静态排版需要的行内样式与 data: 图片。
_ACTIVE_DOC_MEDIA_TYPES = frozenset({
    "text/html", "application/xhtml+xml", "image/svg+xml",
    "text/xml", "application/xml", "application/rss+xml",
    "application/atom+xml", "application/xslt+xml", "text/xsl",
})
_ACTIVE_DOC_EXTS = frozenset({".html", ".htm", ".xhtml", ".svg", ".xml", ".xsl", ".xslt"})
_ACTIVE_DOC_CSP = (
    "sandbox; default-src 'none'; script-src 'none'; object-src 'none'; "
    "connect-src 'none'; form-action 'none'; base-uri 'none'; "
    "style-src 'unsafe-inline'; img-src data:; font-src data:"
)


def _is_active_doc_response(ctype: str, name: str = "", target: Path | None = None) -> bool:
    """根据响应 MIME 和文件名/路径判断是否需要文档隔离。

    对无法确定类型的二进制内容一律加隔离头，避免依据有限的文件头推测类型。
    已知安全的 PDF、普通图片、音视频和文本保留原有预览行为。
    """
    mt = (ctype or "").split(";", 1)[0].strip().lower()
    if (mt in _ACTIVE_DOC_MEDIA_TYPES or mt.endswith("+xml")
            or mt in ("", "application/octet-stream", "binary/octet-stream",
                      "application/binary")):
        return True
    exts = []
    if name:
        exts.append(Path(name).suffix.lower())
    if target is not None:
        exts.append(target.suffix.lower())
    return any(ext in _ACTIVE_DOC_EXTS for ext in exts)


def _media_security_headers(ctype: str, name: str = "", target: Path | None = None) -> dict:
    """媒体响应的防御头：所有代理/本地媒体都 nosniff，主动文档再加严格 CSP。"""
    headers = {"X-Content-Type-Options": "nosniff"}
    if _is_active_doc_response(ctype, name=name, target=target):
        headers["Content-Security-Policy"] = _ACTIVE_DOC_CSP
    return headers


def _safe_download_name(name: str) -> str:
    """只留文件名部分，去掉路径分隔符和 Windows 不允许的字符。"""
    name = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = _BAD_FILENAME_CHARS.sub("_", name).strip(" .")
    if not name:
        name = "download"
    if len(name) > 180:                 # 留出扩展名，避免超出文件系统上限
        stem, ext = os.path.splitext(name)
        name = stem[:180 - len(ext)] + ext
    return name


def _file_response_headers(name: str) -> dict:
    """文件消息的响应头：原名 + 浏览器可直接看的内联类型。

    `filename*` 传 UTF-8 原名（中文群文件名基本都是中文），`filename` 给一个
    ASCII 兜底；没有它时 Chrome 要么拿落盘路径（可能是 fid.bin）当文件名，
    要么把上游 URL 编码留下的 `+` 原样保存下来。
    """
    name = _safe_download_name(name)
    ext = Path(name).suffix.lower()
    disposition = "inline" if ext in _INLINE_FILE_EXTS else "attachment"
    ascii_name = name.encode("ascii", "ignore").decode("ascii").strip() or ("file" + ext)
    ascii_name = ascii_name.replace('"', "'")
    # 中文名 encode 后可能只剩 "_.zip" 这种空壳；给不懂 filename* 的客户端一个体面兜底
    if not os.path.splitext(ascii_name)[0].strip(" _.-"):
        ascii_name = "download" + ext
    return {
        "Content-Disposition": "%s; filename=\"%s\"; filename*=UTF-8''%s"
                               % (disposition, ascii_name, urlquote(name, safe="")),
        "X-Content-Type-Options": "nosniff",
    }


# ── 文件元信息（下载前拿文件名/体积/类型）──────────────────────
# 微博推送里只有 fids，没有文件名；但 msget 的响应头里一直有
# Content-Disposition / Content-Length。下载前发一次「只看头」的 GET，
# 卡片就能立刻显示真实文件名、格式和体积，不用等整包落盘。

_FILEINFO_CACHE: dict[str, tuple[float, dict]] = {}
_FILEINFO_LOCK = threading.Lock()


def _filename_from_disposition(cd: str) -> str:
    """从 Content-Disposition 解析原始文件名（filename*= 的 + 是字面加号）。"""
    if not cd:
        return ""
    star = re.search(r"filename\*\s*=\s*(?:UTF-8'')?([^;\n]+)", cd, re.I)
    if star:
        return unquote(star.group(1).strip().strip('"'))
    plain = re.search(r'filename\s*=\s*"?([^";\n]+)"?', cd, re.I)
    if plain:
        return unquote_plus(plain.group(1).strip().strip('"'))
    return ""


def _fileinfo_fetch(u: str) -> dict | None:
    """只读响应头，不落盘、不读 body。成功结果缓存 1 小时。"""
    now = time.time()
    with _FILEINFO_LOCK:
        hit = _FILEINFO_CACHE.get(u)
        if hit and now - hit[0] < 3600:
            return hit[1]
    try:
        r, ctype = _proxy_open(u)
    except Exception as e:
        log.debug("fileinfo fetch %s: %s", u[:120], e)
        return None
    try:
        cd = r.headers.get("Content-Disposition") or ""
        name = _filename_from_disposition(cd)
        if name:
            name = _safe_download_name(name)
        try:
            size = int(r.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            size = 0
        mime = (r.headers.get("Content-Type") or ctype or "").split(";")[0].strip()
    finally:
        try:
            r.close()
        except Exception:
            pass
    info = {"name": name, "size": size, "content_type": mime}
    with _FILEINFO_LOCK:
        if len(_FILEINFO_CACHE) > 512:
            _FILEINFO_CACHE.clear()
        _FILEINFO_CACHE[u] = (now, info)
    return info


async def api_fileinfo(request):
    """文件消息下载前的元信息：{name, size, content_type}。"""
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    u = request.query_params.get("u") or ""
    if not u or not _proxy_allowed(u):
        return JSONResponse({"error": "url not allowed"}, status_code=400)
    info = await run_in_threadpool(_fileinfo_fetch, u)
    if not info:
        return JSONResponse({"error": "metadata unavailable"}, status_code=404)
    return JSONResponse(info)


# 群聊文件不可信：这些类型「打开」就等于执行/安装，必须另存后由用户自己处理。
_BLOCKED_OPEN_EXTS = {
    ".exe", ".bat", ".cmd", ".com", ".scr", ".pif", ".msi", ".msp",
    ".ps1", ".psm1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
    ".hta", ".lnk", ".reg", ".cpl", ".jar", ".inf", ".scf", ".url",
}


def _open_with_default_app(path: str) -> None:
    """用系统默认程序打开本机文件（工具本身就是本机应用，服务与浏览器同机）。"""
    if sys.platform.startswith("win"):
        os.startfile(path)  # type: ignore[attr-defined]
        return
    if sys.platform == "darwin":
        subprocess.Popen(["open", path])
        return
    subprocess.Popen(["xdg-open", path])


def _media_local_file(raw: str) -> Path | None:
    """messages.media_local_path → 存在的本地文件（绝对路径或相对 media_root），越界返回 None。"""
    raw = str(raw or "").strip()
    if not raw:
        return None
    try:
        root = Path(CFG["media_root"]).resolve()
        p = Path(raw)
        if not p.is_absolute():
            p = root / p
        p = p.resolve()
        p.relative_to(root)
        return p if p.is_file() else None
    except Exception:
        return None


def _download_attachment_sync(mid: str, gid: int, fid: str, url: str) -> str:
    """「点击未下载的文件 → 下载后打开」：同步下载这条文件消息的附件并回写库，返回本地路径。"""
    media = getattr(PIPELINE, "wmedia", None)
    if media is None or not hasattr(media, "download_file"):
        raise RuntimeError("下载组件不可用")
    cookie, _src = settings.read_cookie()
    try:
        if cookie and hasattr(media, "set_cookie"):
            media.set_cookie(cookie)
    except Exception:
        pass
    res = media.download_file(fid, url, 5)
    if not isinstance(res, dict) or res.get("status") != "done" or not res.get("local_path"):
        raise RuntimeError("附件获取失败")
    path = str(res["local_path"])
    try:
        import weibo_im.db as wdb
        wdb.update_media_status(fid, "done", path, int(res.get("file_size") or 0), res.get("md5") or "")
        wdb.update_message_media_local_path(mid, path)
    except Exception as e:
        log.debug("attachment db update: %s", e)
    return path


def _open_attachment_sync(mid: str):
    """按消息 mid 打开文件附件（与桌面版 open_attachment 同口径）：本地有就打开；
    本地没有时只有「点击未下载的文件=下载后打开」才先下载（手动下载不受自动下载上限限制）。"""
    mid = str(mid or "").strip()
    if not mid or len(mid) > 64:
        return {"error": "附件不可用"}, 400
    conn = store.connect_ro()
    try:
        row = conn.execute(
            "SELECT gid, COALESCE(fid,'') AS fid, COALESCE(text,'') AS text, "
            "COALESCE(media_local_path,'') AS media_local_path, "
            "COALESCE(media_orig_url,'') AS media_orig_url "
            "FROM messages WHERE mid=? AND media_type=5", (mid,)).fetchone()
        known = bool(row) and conn.execute(
            "SELECT 1 FROM groups WHERE gid=?", (row["gid"],)).fetchone() is not None
    except Exception:
        row, known = None, False
    finally:
        conn.close()
    if not row or not known or not row["fid"]:
        return {"error": "附件不可用"}, 404
    gid, fid = int(row["gid"]), str(row["fid"])
    url = str(row["media_orig_url"] or "")
    local = _media_local_file(row["media_local_path"])
    name = store._file_display_name(row["text"] or "", row["media_local_path"] or "", url)
    if local is None:
        if file_settings.read().get("click") != "open":
            return {"error": "文件尚未下载，请另存为"}, 400
        try:
            path = _download_attachment_sync(mid, gid, fid, url)
        except Exception as e:
            return {"error": str(e) or "附件获取失败"}, 400
        local = Path(path)
        name = store._file_display_name(row["text"] or "", path, url)
    ext = file_settings.file_ext(name)
    stored = file_settings.file_ext(local.name)
    if (not ext or not stored or ext in file_settings.BLOCKED_EXTS
            or stored in file_settings.BLOCKED_EXTS):
        return {"error": "此类型文件仅支持另存为"}, 403
    try:
        if ext in ("html", "htm", "xhtml"):
            # HTML 交给默认浏览器（不依赖 .html 的文件关联，可能是编辑器）
            webbrowser.open(local.resolve().as_uri())
        else:
            _open_with_default_app(str(local))
    except Exception as e:
        log.warning("open attachment failed: %s", e)
        return {"error": f"打开失败：{e}"}, 500
    return {"ok": True}, 200


async def api_files_open(request):
    """POST /api/files/open {url:"/media/<rel>?name=..."} 或 {file_mid:"<mid>"}

    打开 media_root 下的本地文件，而不是让浏览器再下载一份副本（文件已经在
    media 目录里，下载只会多复制一份到默认下载目录）。只接受本机同源请求，
    且只允许 media_root 下的文件。

    file_mid：按文件消息打开（文件设置：已下载直接打开；未下载且设置为「下载后打开」时先下载）。
    """
    if not _gs_request_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if isinstance(body, dict) and body.get("file_mid") is not None:
        payload, code = await run_in_threadpool(_open_attachment_sync, str(body.get("file_mid") or ""))
        return JSONResponse(payload, status_code=code)
    raw = str((body if isinstance(body, dict) else {}).get("url") or "").strip()
    if not raw:
        return JSONResponse({"error": "缺少文件地址"}, status_code=400)
    rel = unquote(urlparse(raw).path or "")
    if not rel.startswith("/media/"):
        return JSONResponse({"error": "只能打开本地媒体文件"}, status_code=400)
    root = Path(CFG["media_root"]).resolve()
    try:
        target = (root / rel[len("/media/"):]).resolve()
        target.relative_to(root)
    except Exception:
        return JSONResponse({"error": "文件不在媒体目录中"}, status_code=404)
    if not target.is_file():
        return JSONResponse({"error": "文件不存在"}, status_code=404)
    if target.suffix.lower() in _BLOCKED_OPEN_EXTS:
        return JSONResponse(
            {"error": "出于安全考虑，该类型文件不直接打开；请另存后自行处理"},
            status_code=403)
    try:
        _open_with_default_app(str(target))
    except Exception as e:
        log.warning("open media file failed: %s", e)
        return JSONResponse({"error": f"打开失败：{e}"}, status_code=500)
    return JSONResponse({"ok": True})


async def api_files_settings(request):
    """POST /api/files/settings {auto, limit, click} → 保存并返回规范化后的文件设置。"""
    if not _gs_request_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = None
    try:
        saved = await run_in_threadpool(file_settings.save, body)
    except ValueError as e:
        return JSONResponse({"error": str(e)}, status_code=400)
    except Exception as e:
        log.warning("files/settings: %s", e)
        return JSONResponse({"error": "保存失败"}, status_code=500)
    return JSONResponse(saved)


async def media_file(request):
    rel = request.path_params.get("path") or ""
    root = Path(CFG["media_root"]).resolve()
    try:
        target = (root / rel).resolve()
        target.relative_to(root)
    except Exception:
        return Response(status_code=404)
    if not target.is_file():
        return Response(status_code=404)
    ctype, _ = mimetypes.guess_type(str(target))
    name = request.query_params.get("name") or ""
    if name:
        # 落盘名可能是 fid.bin（下载时没拿到扩展名），类型要以消息里的原名为准；
        # 否则一个 .md 会被按 octet-stream 处理，点了只会触发下载。
        ctype = mimetypes.guess_type(name)[0] or ctype
    ctype = ctype or "application/octet-stream"
    # 安全头按实际 MIME、落盘扩展名和名字扩展名综合判断，
    # 不能因为调用方省略 name 就绕过主动文档隔离。
    headers = _media_security_headers(ctype, name=name, target=target)
    if name:
        headers.update(_file_response_headers(name))
    return FileResponse(target, media_type=ctype, headers=headers)


_PROXY_ALLOW = ("sinaimg.cn", "sina.com.cn", "sina.com", "weibo.com", "weibo.cn",
                "sinajs.cn", "weibocdn.com", "image.storage.weibo.com",
                "qpic.cn",    # 微信公众号文章封面/配图（mmbiz.qpic.cn）
                "hdslb.com")  # B 站封面图（i0/i1/i2.hdslb.com）

# 需要、也有权收到微博 Cookie 的主机（接口 + 聊天媒体）。图床/CDN
# （sinaimg / sinajs / weibocdn / qpic）不需要登录态，带上就等于把 Cookie
# 发给第三方图床 —— 旧实现给「所有允许访问的目标」都加了 Cookie。
_CRED_ALLOW = ("api.weibo.com", "upload.api.weibo.com", "weibo.com", "weibo.cn")


def _host_match(host: str, suffixes) -> bool:
    host = (host or "").lower()
    # 只认「相等」或「子域」：不能写 host.endswith(s)，否则 notweibo.com 也会命中
    return any(host == s or host.endswith("." + s) for s in suffixes)


def _proxy_allowed(u: str) -> bool:
    try:
        p = urlparse(u)
        if p.scheme not in ("http", "https"):
            return False
        return _host_match(p.hostname or "", _PROXY_ALLOW)
    except Exception:
        return False


def _cred_allowed(host: str, scheme: str = "https") -> bool:
    """该目标是否应当收到微博 Cookie：必须是 https，且主机在凭证白名单里。

    http 一律不发——明文传输的 Cookie 等于公开登录态。
    """
    return (scheme or "").lower() == "https" and _host_match(host, _CRED_ALLOW)


_PROXY_MAX_REDIRECTS = 4


def _proxy_open(u: str, extra: dict | None = None):
    """发起上游流式请求，返回 (resp, ctype)。extra 用来追加 Range 等请求头。

    * 默认校验证书（`settings.tls_verify()`，旧实现是 verify=False）
    * Cookie 只发给明确需要凭证的主机（`_CRED_ALLOW`）
    * 手动跟随重定向：每一跳都重新校验白名单与凭证归属。requests 自动跟随
      重定向时不会剥掉手写的 Cookie 头，等于把登录态转给了跳转目标。
    """
    for _hop in range(_PROXY_MAX_REDIRECTS + 1):
        parsed = urlparse(u)
        host = (parsed.hostname or "").lower()
        # 微信图床（mmbiz.qpic.cn）有防盗链：带 weibo 的 Referer 会返回
        # 「此图片来自微信公众平台，未经允许不可引用」占位图；换成公众号域即可拿原图。
        referer = "https://mp.weixin.qq.com/" if host.endswith("qpic.cn") else "https://weibo.com/"
        headers = {"User-Agent": ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
                                  "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"),
                   "Referer": referer}
        if _cred_allowed(host, parsed.scheme):
            cookie, _ = settings.read_cookie()
            if cookie:
                headers["Cookie"] = cookie
        if extra:
            headers.update({k: v for k, v in extra.items() if v})
        r = requests.get(u, headers=headers, timeout=25,
                         verify=settings.tls_verify(), stream=True,
                         allow_redirects=False)
        loc = r.headers.get("Location") if r.status_code in (301, 302, 303, 307, 308) else None
        if loc:
            try:
                r.close()
            except Exception:
                pass
            nxt = urljoin(u, loc)
            if not _proxy_allowed(nxt):
                raise ValueError(f"redirect to disallowed host: {urlparse(nxt).hostname}")
            u = nxt
            continue
        r.raise_for_status()
        return r, (r.headers.get("Content-Type") or "application/octet-stream")
    raise ValueError("too many redirects")


def _proxy_cache_find(sub: Path, key: str):
    if not sub.is_dir():
        return None
    files = [f for f in sub.iterdir()
             if f.name.startswith(key) and f.is_file() and f.stat().st_size > 0]
    if not files:
        return None
    # 同一 key 可能同时存在旧 .bin（HEIC 原样缓存）与新 .jpg（转码后）：优先 .jpg，其余清掉
    files.sort(key=lambda f: (f.suffix.lower() != ".jpg", f.name))
    keep = files[0]
    for f in files[1:]:
        try:
            f.unlink()
        except Exception:
            pass
    return keep


def _proxy_cache_save(sub: Path, key: str, ext: str, data: bytes) -> Path:
    sub.mkdir(parents=True, exist_ok=True)
    p = sub / (key + ext)
    # Imported caches may share a hard link with an archived image. Replace, never truncate.
    fd, staged = tempfile.mkstemp(dir=sub)
    try:
        with os.fdopen(fd, "wb") as tmp:
            tmp.write(data)
        os.replace(staged, p)
    finally:
        Path(staged).unlink(missing_ok=True)
    return p


def _file_head(p: Path, n: int = 16) -> bytes:
    try:
        with open(p, "rb") as fh:
            return fh.read(n)
    except Exception:
        return b""


def _take_first(it):
    try:
        return next(it)
    except StopIteration:
        return b""


def _is_msget_image(u: str) -> bool:
    """微博聊天图片原图（可能是 iPhone HEIC）。"""
    return "upload.api.weibo.com/2/mss/msget" in u and "imageType=origin" in u


async def api_proxy(request):
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    u = request.query_params.get("u")
    if not u or not _proxy_allowed(u):
        return JSONResponse({"error": "url not allowed"}, status_code=400)
    # 文件消息走这里时带 name：响应头用原始文件名（见 _file_response_headers）
    name = request.query_params.get("name") or ""
    dl_headers = _file_response_headers(name) if name else {}
    key = hashlib.sha1(u.encode("utf-8")).hexdigest()
    sub = PROXY_CACHE / key[:2]
    cached = _proxy_cache_find(sub, key)
    if cached:
        # 旧缓存可能把 iPhone 原图存成了 .bin（HEIC）：浏览器解不了 → 转 JPEG 并替换
        if cached.suffix.lower() in (".bin", ".jpg", ".jpeg") and _file_head(cached)[4:8] == b"ftyp":
            data = await run_in_threadpool(cached.read_bytes)
            jpg = await run_in_threadpool(heic_to_jpeg, data)
            if jpg:
                newp = await run_in_threadpool(_proxy_cache_save, sub, key, ".jpg", jpg)
                try:
                    cached.unlink(missing_ok=True)
                except Exception:
                    pass
                return FileResponse(
                    newp, media_type="image/jpeg",
                    headers={"Cache-Control": "max-age=86400",
                             **_media_security_headers("image/jpeg", name=name, target=newp),
                             **dl_headers})
        ctype = mimetypes.guess_type(cached.name)[0] or "application/octet-stream"
        return FileResponse(
            cached, media_type=ctype,
            headers={"Cache-Control": "max-age=86400",
                     **_media_security_headers(ctype, name=name, target=cached),
                     **dl_headers})
    try:
        r, ctype = await run_in_threadpool(_proxy_open, u)
    except Exception as e:
        log.debug("proxy fetch %s: %s", u[:120], e)
        return Response(status_code=502)
    total = r.headers.get("Content-Length")
    it = r.iter_content(65536)
    first = await run_in_threadpool(_take_first, it)

    # 聊天图片原图若是 HEIC（iPhone），Chromium 无法解码 → 收全后转 JPEG 再下发
    if _is_msget_image(u) and is_heif(first or b""):
        def gen_heic():
            buf = [first]
            try:
                for ch in it:
                    buf.append(ch)
            finally:
                r.close()
            data = b"".join(buf)
            jpg = heic_to_jpeg(data)
            if jpg:
                try:
                    _proxy_cache_save(sub, key, ".jpg", jpg)
                except Exception:
                    pass
                yield jpg
            else:                       # 转码失败：原样返回，避免彻底看不到
                try:
                    _proxy_cache_save(sub, key, ".bin", data)
                except Exception:
                    pass
                yield data
        return StreamingResponse(gen_heic(), media_type="image/jpeg",
                                 headers={"Cache-Control": "max-age=86400",
                                          **_media_security_headers("image/jpeg", name=name),
                                          **dl_headers})

    def gen():
        # 流式转发给浏览器（大图可显示真实下载进度）；完整下载后才落缓存
        buf = [first]
        done = False
        try:
            if first:
                yield first
            for chunk in it:
                buf.append(chunk)
                yield chunk
            done = True
        finally:
            r.close()
            if done:
                try:
                    _proxy_cache_save(sub, key, mimetypes.guess_extension(ctype.split(";")[0].strip()) or ".bin",
                                      b"".join(buf))
                except Exception:
                    pass

    hdrs = {"Cache-Control": "max-age=86400",
            **_media_security_headers(ctype, name=name),
            **dl_headers}
    if total:
        hdrs["Content-Length"] = total
    return StreamingResponse(gen(), media_type=ctype, headers=hdrs)


def _video_url_allowed(u: str) -> bool:
    if u.startswith("https://upload.api.weibo.com/2/mss/msget?"):
        return True
    try:
        p = urlparse(u)
    except Exception:
        return False
    # 微博实况照片（博文配图）：video.weibo.com/media/play?livephoto=<us.sinaimg.cn/…mov>
    # 免登录，302 到 livephoto.us.sinaimg.cn/<usid>.mov（sinaimg 白名单已覆盖这一跳）。
    if (p.scheme == "https" and (p.hostname or "").lower() == "video.weibo.com"
            and p.path.rstrip("/") == "/media/play"):
        lp = (parse_qs(p.query or "").get("livephoto") or [""])[0]
        lp2 = urlparse(lp)
        return (lp2.scheme == "https"
                and _host_match(lp2.hostname or "", ("sinaimg.cn",))
                and lp2.path.lower().endswith(".mov"))
    # 微博视频 CDN：常态是 f.video.weibocdn.com；地区受限的视频会换到
    # locallimit.us.sinaimg.cn 这类 sinaimg 主机（实测同样是 206 video/mp4）。
    return (p.scheme in ("http", "https")
            and _host_match(p.hostname or "", ("weibocdn.com", "sinaimg.cn"))
            and p.path.lower().endswith(".mp4"))


def _video_cache_key(u: str) -> str:
    """视频 CDN URL 带 Expires/ssig（每次解析都变）：按 path+label 归一化，避免缓存碎片。"""
    try:
        p = urlparse(u)
        if _host_match(p.hostname or "", ("weibocdn.com", "sinaimg.cn")):
            label = ""
            for part in p.query.split("&"):
                if part.startswith("label="):
                    label = part[6:]
                    break
            return hashlib.sha1((p.path + "|" + label).encode("utf-8")).hexdigest()
    except Exception:
        pass
    return hashlib.sha1(u.encode("utf-8")).hexdigest()


def _is_live_video_url(u: str) -> bool:
    """实况照片的视频（iPhone live photo）走 msget；普通视频走 weibocdn。"""
    try:
        p = urlparse(u)
    except Exception:
        return False
    return (_host_match(p.hostname or "", ("upload.api.weibo.com",))
            and p.path.rstrip("/").endswith("/mss/msget"))


_LIVE_VIDEO_LOCK = threading.Lock()


def _ensure_live_video(u: str, f: Path) -> bool:
    """下载实况视频并把旋转烘进像素，落到缓存 ``f``；失败返回 False。

    iPhone 的是 HEVC + tkhd 旋转矩阵（像素横着存、显示要转 90°）。Chromium 会转画面
    但 ``video.videoWidth`` 仍报编码尺寸，前端的宽高比启发式于是又转一次 → 顺时针多转
    90°。这里统一转正，缓存里只留无矩阵的 H.264，前端和任何浏览器都不用再猜。
    """
    with _LIVE_VIDEO_LOCK:
        if f.is_file() and f.stat().st_size > 0:
            if videofix.rotation_of(f) == 0:
                return True
            if videofix.normalize(f, f):          # 旧缓存（带矩阵）：就地修正
                return True
            return False
        sub = f.parent
        sub.mkdir(parents=True, exist_ok=True)
        raw = sub / (f.stem + ".src")
        r = None
        try:
            r, _ctype = _proxy_open(u, None)
            if getattr(r, "status_code", 0) != 200:
                return False
            with open(raw, "wb") as fh:
                for chunk in r.iter_content(65536):
                    fh.write(chunk)
        except Exception as e:
            log.debug("live video fetch %s: %s", u[:120], e)
            raw.unlink(missing_ok=True)
            return False
        finally:
            try:
                if r is not None:
                    r.close()
            except Exception:
                pass
        try:
            if not raw.is_file() or raw.stat().st_size <= 0:
                return False
            if videofix.rotation_of(raw) == 0:
                os.replace(raw, f)
            elif videofix.normalize(raw, f):
                raw.unlink(missing_ok=True)
            else:
                os.replace(raw, f)      # 没有 ffmpeg：保持原样，前端还有 CSS 兜底
        except Exception as e:
            log.debug("live video normalize %s: %s", u[:120], e)
            raw.unlink(missing_ok=True)
            return False
        return f.is_file() and f.stat().st_size > 0


async def api_video(request):
    """视频流式代理（weibo msget / 视频 CDN mp4）。

    - 未缓存：直接流式转发（边下边播），同时落盘；完整下载后转为本地缓存。
    - 已缓存：FileResponse（支持 Range → 可拖动进度条）。
    仅允许 upload.api.weibo.com 的 msget 地址与 f.video.weibocdn.com 的 mp4
    （原博视频、分享的微博视频）。`oid=` 形式用于分享视频：库里的 CDN 地址
    是发送当时的签名（一两天后 403），播放时按 oid 重新解析。
    """
    u = request.query_params.get("u") or ""
    oid = (request.query_params.get("oid") or "").strip()
    q = (request.query_params.get("q") or "").strip().lower()
    dur = 0.0
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    if not u and oid:
        # 分享的微博视频（链接卡片）：库里存的是发送当时的 CDN 地址，ssig 早已过期
        # → 播放这一刻按 oid 重新签名（h5 Playinfo 接口，免登录），下面照常走
        # 流式代理 + 磁盘缓存（缓存键按 path+label 归一，重签地址不会产生碎片）。
        info = await run_in_threadpool(linkpreview.resolve_video_oid, oid)
        urls = info.get("urls") or {}
        want = q if q in urls else str(info.get("quality") or "")
        u = urls.get(want) or info.get("url") or ""
        dur = float(info.get("duration") or 0)
        if not u:
            return JSONResponse({"error": info.get("error") or "resolve failed"},
                                status_code=404)
    if not dur:                      # 直接 mp4（mt=10 / 原博视频）：前端知道时长就带 dur=
        try:
            dur = float(request.query_params.get("dur") or 0)
        except Exception:
            dur = 0.0
    if not _video_url_allowed(u):
        return JSONResponse({"error": "url not allowed"}, status_code=400)
    key = _video_cache_key(u)
    sub = VIDEO_CACHE / key[:2]
    f = sub / (key + ".mp4")
    if _is_live_video_url(u):
        # 实况照片：先把旋转烘进像素再出（否则 Chromium 会转一次、前端 CSS 再转一次）
        if await run_in_threadpool(_ensure_live_video, u, f):
            return FileResponse(f, media_type="video/mp4",
                                headers={"Cache-Control": "max-age=86400",
                                         "X-Video-Cache": "live",
                                         "Accept-Ranges": "bytes"})
        # 下载/转码失败：退回下面的流式代理，至少能播
    if f.is_file() and f.stat().st_size > 0:
        return FileResponse(f, media_type="video/mp4",
                            headers={"Cache-Control": "max-age=86400",
                                     "X-Video-Cache": "hit"})
    # 长视频只流播：不写 .part、不转正，下次播放重新拉（省下几百 MB 磁盘）
    bypass_cache = dur > VIDEO_CACHE_MAX_SECS
    rng = (request.headers.get("range") or "").strip()
    try:
        r, ctype = await run_in_threadpool(_proxy_open, u, {"Range": rng} if rng else None)
    except Exception as e:
        log.debug("video fetch %s: %s", u[:120], e)
        return Response(status_code=502)
    total = r.headers.get("Content-Length")
    crange = r.headers.get("Content-Range")
    up_status = r.status_code          # 上游对 Range 的回应：206 或 200
    # 只有「从头要整份」才值得落盘当缓存；中途 seek 的片段写进去会把缓存污染成残片
    full_fetch = (not rng) or rng.replace(" ", "").lower() == "bytes=0-"
    part = sub / (key + f".{os.getpid()}.{threading.get_ident()}.part")

    hdrs = {"Cache-Control": "max-age=86400",
            "X-Video-Cache": ("bypass" if bypass_cache else "store")}
    if total:
        hdrs["Content-Length"] = total
    if crange:
        hdrs["Content-Range"] = crange
    hdrs["Accept-Ranges"] = r.headers.get("Accept-Ranges") or "bytes"

    def gen_stream():
        """片段请求：纯转发，绝不碰磁盘。

        播放器会对同一个视频并发发好几个 Range（首屏一段、seek 再一段），
        如果都往同一个 .part 里写、再各自删掉，先到的流会被后来者截断，
        播放中断 → Chrome 重试 → 从头开始，看起来就是「自动循环」。
        """
        try:
            for chunk in r.iter_content(65536):
                yield chunk
        finally:
            r.close()

    if not full_fetch or bypass_cache:
        return StreamingResponse(gen_stream(), status_code=up_status,
                                 media_type="video/mp4", headers=hdrs)

    def gen_full():
        done = False
        try:
            sub.mkdir(parents=True, exist_ok=True)
            with open(part, "wb") as fh:
                for chunk in r.iter_content(65536):
                    fh.write(chunk)
                    yield chunk
            done = True
        finally:
            r.close()
            try:
                if done:
                    part.replace(f)          # 完整下载 → 转正为缓存（下次走 FileResponse）
                else:
                    part.unlink(missing_ok=True)   # 中途断开 → 丢弃半成品
            except Exception:
                pass

    return StreamingResponse(gen_full(), status_code=up_status,
                             media_type="video/mp4", headers=hdrs)


async def api_videoinfo(request):
    """分享视频的可选清晰度（播放器角标用）：oid → {qualities, default, duration, cache}。

    只返回**这一条视频真的有**的档位（1080P/720P/480P 不一定齐全）；
    `cache=false` 表示超过 10 分钟、只流播不落盘。
    """
    oid = (request.query_params.get("oid") or "").strip()
    if DEMO:
        return JSONResponse({"ok": False, "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    info = await run_in_threadpool(linkpreview.resolve_video_oid, oid)
    if not info.get("ok"):
        return JSONResponse({"ok": False, "error": info.get("error") or "resolve failed"},
                            status_code=404)
    urls = info.get("urls") or {}
    qs = [x for x in ("480p", "720p", "1080p") if urls.get(x)]
    qs += [x for x in urls if x not in qs]        # 兜底：非常规档位
    dur = float(info.get("duration") or 0)
    return JSONResponse({
        "ok": True, "oid": oid, "qualities": qs,
        "default": info.get("quality") or (qs[0] if qs else ""),
        "duration": round(dur, 1),
        "cache": dur <= VIDEO_CACHE_MAX_SECS,
        "title": info.get("title") or "",
        "cover": info.get("cover") or "",
    })


def _voice_download(u: str, sub: Path, key: str):
    """下载原始语音（AMR）到缓存目录；失败返回 None。"""
    dst = sub / (key + ".amr")
    if dst.is_file() and dst.stat().st_size > 0:
        return dst
    part = sub / (key + ".amr.part")
    try:
        sub.mkdir(parents=True, exist_ok=True)
        r, _ctype = _proxy_open(u)
        try:
            with open(part, "wb") as fh:
                for chunk in r.iter_content(65536):
                    fh.write(chunk)
        finally:
            r.close()
        if part.stat().st_size <= 0:
            part.unlink(missing_ok=True)
            return None
        part.replace(dst)
        return dst
    except Exception as e:
        log.debug("voice download %s: %s", u[:120], e)
        try:
            part.unlink(missing_ok=True)
        except Exception:
            pass
        return None


def _voice_transcode(src: Path, dst: Path) -> bool:
    """AMR → MP3（Chromium 不能直接解码 AMR）；成功返回 True。"""
    if not FFMPEG_BIN:
        return False
    part = dst.parent / (dst.stem + ".part.mp3")
    try:
        dst.parent.mkdir(parents=True, exist_ok=True)
        p = subprocess.run(
            [FFMPEG_BIN, "-hide_banner", "-loglevel", "error", "-y", "-i", str(src),
             "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "32k", str(part)],
            capture_output=True, timeout=120)
        if p.returncode != 0 or not part.is_file() or part.stat().st_size <= 0:
            log.warning("voice transcode failed rc=%s: %s", p.returncode,
                        (p.stderr or b"").decode("utf-8", "replace")[-300:])
            part.unlink(missing_ok=True)
            return False
        part.replace(dst)
        return True
    except Exception as e:
        log.warning("voice transcode error: %s", e)
        try:
            part.unlink(missing_ok=True)
        except Exception:
            pass
        return False


async def api_audio(request):
    """语音消息播放（media_type=4）。

    上游 msget 返回 audio/amr，浏览器（Chromium）无法直接播放 → 取源文件后
    用 ffmpeg 转 MP3（磁盘缓存，第二次直接 FileResponse）。`raw=1` 返回原始 AMR 下载。
    """
    mid = (request.query_params.get("mid") or "").strip()
    if not mid.isdigit():
        return JSONResponse({"error": "bad mid"}, status_code=400)
    if DEMO:
        return JSONResponse({"error": "演示模式不访问外部网络", "demo": True}, status_code=403)
    row = await run_in_threadpool(store.voice_row, mid)
    if not row:
        return JSONResponse({"error": "voice not found"}, status_code=404)
    want_raw = (request.query_params.get("raw") or "") in ("1", "true")
    key = hashlib.sha1(("voice|%s|%s" % (mid, row.get("fid") or "")).encode("utf-8")).hexdigest()
    sub = AUDIO_CACHE / key[:2]
    mp3 = sub / (key + ".mp3")
    if not want_raw and mp3.is_file() and mp3.stat().st_size > 0:
        return FileResponse(mp3, media_type="audio/mpeg",
                            headers={"Cache-Control": "max-age=2592000"})
    src = None
    local = str(row.get("media_local_path") or "").strip()
    if local:
        try:
            lp = Path(local)
            if lp.is_file() and lp.stat().st_size > 0:
                src = lp
        except Exception:
            src = None
    if src is None:
        orig = str(row.get("media_orig_url") or "").strip()
        if not orig.startswith("https://upload.api.weibo.com/2/mss/msget?"):
            return JSONResponse({"error": "no source"}, status_code=404)
        src = await run_in_threadpool(_voice_download, orig, sub, key)
        if src is None:
            return JSONResponse({"error": "download failed"}, status_code=502)
    if want_raw:
        return FileResponse(src, media_type="audio/amr", filename="voice_%s.amr" % mid)
    ok = await run_in_threadpool(_voice_transcode, src, mp3)
    if not ok or not mp3.is_file():
        return JSONResponse({"error": "transcode failed"}, status_code=502)
    return FileResponse(mp3, media_type="audio/mpeg",
                        headers={"Cache-Control": "max-age=2592000"})


async def api_linkpreview(request):
    """链接 → 正文预览（微博博文 / 通用网页）。磁盘缓存 30 天，失败不缓存。"""
    u = request.query_params.get("u") or ""
    if not (u.startswith("http://") or u.startswith("https://")):
        return JSONResponse({"ok": False, "error": "bad url"}, status_code=400)
    if DEMO:
        return JSONResponse({"ok": False, "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    if request.query_params.get("photo") == "1":
        return JSONResponse(await run_in_threadpool(linkpreview.repost_photo, u))
    key = hashlib.sha1(u.encode("utf-8")).hexdigest()
    try:
        LINK_CACHE.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    f = LINK_CACHE / (key + ".json")
    if f.is_file():
        try:
            if time.time() - f.stat().st_mtime < 30 * 86400:
                cached = json.loads(f.read_text(encoding="utf-8"))
                # 旧版 YouTube 预览只抓到标题 + 页脚（kind=web）：按新解析器重抓一次
                stale_yt = (cached.get("kind") != "youtube"
                            and (linkpreview.is_youtube_url(u)
                                 or linkpreview.is_youtube_url(str(cached.get("url") or ""))))
                # v2 起微博预览带视频 page_info；旧缓存没有 video，按新解析器重抓一次
                stale_wb = cached.get("kind") == "weibo" and cached.get("v", 0) < 2
                # X/Twitter：旧解析会把 JS 壳页面（标题只有 "X"）缓存下来，按新 oEmbed 解析器重抓
                stale_x = (linkpreview.is_twitter_url(u)
                           and (cached.get("title") == "X"
                                or "JavaScript is disabled" in str(cached.get("text") or "")))
                # 抖音：旧解析拿到的是空卡片（桌面 UA 被打回 SPA 壳），按新的分享页解析重抓
                stale_dy = (linkpreview.is_douyin_url(u) and cached.get("kind") != "douyin"
                            and not (cached.get("title") or cached.get("desc")))
                # B 站：旧解析只有 og 标签里那串拼接文案（播放量 25325、弹幕量 17…），按结构化接口重抓
                stale_bili = (linkpreview.is_bilibili_url(u) and cached.get("kind") != "bilibili")
                if not stale_yt and not stale_wb and not stale_x and not stale_dy and not stale_bili:
                    return JSONResponse(cached)
        except Exception:
            pass
    try:
        data = await run_in_threadpool(linkpreview.fetch_preview, u)
    except Exception as e:
        log.debug("linkpreview %s: %s", u[:120], e)
        data = {"ok": False}
    if data.get("ok"):
        try:
            f.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
    return JSONResponse(data)


async def api_profile_card(request):
    """微博个人主页卡片：uid → 基本资料（磁盘缓存 7 天，失败不缓存）。

    只为「单个数字 uid 的主页链接」服务；博文链接仍走 /api/linkpreview。
    """
    uid = str(request.query_params.get("uid") or "").strip()
    if not uid.isdigit() or not (5 <= len(uid) <= 20):
        return JSONResponse({"ok": False, "error": "bad uid"}, status_code=400)
    if DEMO:
        return JSONResponse({"ok": False, "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    try:
        PROFILE_CARD_CACHE.mkdir(parents=True, exist_ok=True)
    except Exception:
        pass
    f = PROFILE_CARD_CACHE / (uid + ".json")
    if f.is_file():
        try:
            if time.time() - f.stat().st_mtime < 7 * 86400:
                return JSONResponse(json.loads(f.read_text(encoding="utf-8")))
        except Exception:
            pass
    try:
        data = await run_in_threadpool(linkpreview.weibo_profile, uid)
    except Exception as e:
        log.debug("profile card %s: %s", uid, e)
        data = {"ok": False}
    if data.get("ok"):
        try:
            f.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        except Exception:
            pass
    return JSONResponse(data)


RTVIDEO_CACHE: dict = {}          # u -> (ts, data)；卡片渲染时会「探一下」，别每次都打接口
RTVIDEO_TTL = 6 * 3600


async def api_rtvideo(request):
    """原博视频：u=原博链接（weibo.com/<uid>/<bid> 或 t.cn）→ 播放地址/封面/时长。

    `kind: video|link` 给前端用：卡片先探测、只有 video 才显示「▶ 原博视频」，
    否则直接不给按钮（省得点开才说「原博不是视频」）。
    """
    u = request.query_params.get("u") or ""
    if not (u.startswith("http://") or u.startswith("https://")):
        return JSONResponse({"ok": False, "video": False, "error": "bad url"}, status_code=400)
    if DEMO:
        return JSONResponse({"ok": False, "video": False, "kind": "link",
                            "error": "演示模式不访问外部网络", "demo": True},
                            status_code=403)
    now = time.time()
    hit = RTVIDEO_CACHE.get(u)
    if hit and now - hit[0] < RTVIDEO_TTL:
        return JSONResponse(hit[1])
    try:
        data = await run_in_threadpool(linkpreview.fetch_video_info, u)
    except Exception as e:
        log.debug("rtvideo %s: %s", u[:120], e)
        data = {"ok": False, "video": False, "error": str(e)[:200]}
    data["kind"] = "video" if data.get("video") else "link"
    # 网络抖动（超时/连接/SSL）不缓存，下次还能重试；「不是视频」「没权限」这类确定结论缓存起来
    err = str(data.get("error") or "")
    if data.get("video") or not re.search(r"(Timeout|Connection|SSLError|Max retries|EOF)", err):
        RTVIDEO_CACHE[u] = (now, data)
    return JSONResponse(data)


_EMOTIONS_LOCK = threading.Lock()
_EMOTIONS_REFRESHING = False
_EMOJI_EXTRA: dict[str, str] | None = None
_EMOJI_CATEGORY: dict[str, tuple[str, bool]] | None = None


def emoji_extra() -> dict[str, str]:
    """补充表情表（短语 → 图片 URL），官方表缺失时用。文件缺失/损坏不影响主流程。"""
    global _EMOJI_EXTRA
    if _EMOJI_EXTRA is None:
        out: dict[str, str] = {}
        try:
            raw = json.loads(EMOJI_EXTRA_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for phrase, path in raw.items():
                    if not phrase or not path:
                        continue
                    u = str(path)
                    out[phrase] = u if u.startswith("http") else EMOJI_FACE_BASE + u
        except FileNotFoundError:
            pass
        except Exception as e:
            log.warning("emoji_extra: %s", e)
        _EMOJI_EXTRA = out
    return _EMOJI_EXTRA


def emoji_categories() -> dict[str, tuple[str, bool]]:
    """本地兜底分类：短语 → (官方分类, 是否热门)。

    旧版缓存只存了 p/u，升级后第一次请求仍能按这张表显示系列页签；
    官方接口新鲜返回时直接带 c/hot，不依赖本文件。文件缺失时全部归到「其他」。
    """
    global _EMOJI_CATEGORY
    if _EMOJI_CATEGORY is None:
        out: dict[str, tuple[str, bool]] = {}
        try:
            raw = json.loads(EMOJI_CATEGORY_FILE.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                for phrase, meta in raw.items():
                    if isinstance(meta, list) and len(meta) >= 2:
                        out[str(phrase)] = (str(meta[0] or ""), bool(meta[1]))
        except FileNotFoundError:
            pass
        except Exception as e:
            log.warning("emoji_categories: %s", e)
        _EMOJI_CATEGORY = out
    return _EMOJI_CATEGORY


def _normalize_emoji_item(it) -> dict | None:
    """补齐 c（分类）/hot（热门）。不修改缓存里的原对象。"""
    if not isinstance(it, dict):
        return None
    out = dict(it)
    if "c" not in out:
        cat, hot = emoji_categories().get(out.get("p"), ("", False))
        out["c"] = cat
        out["hot"] = bool(out.get("hot") or hot)
    else:
        out["c"] = str(out.get("c") or "")
        out["hot"] = bool(out.get("hot"))
    return out


def with_emoji_extra(payload):
    """官方表情表 + 本地补充表（官方优先，绝不覆盖官方 URL）。"""
    if not isinstance(payload, dict):
        return payload
    items = [_normalize_emoji_item(it) for it in (payload.get("items") or [])]
    items = [it for it in items if it]
    extra = emoji_extra()
    known = {it.get("p") for it in items}
    add = [{"p": p, "u": u, "c": "其他", "hot": False}
           for p, u in extra.items() if p not in known]
    out = dict(payload)
    out["items"] = items + add
    return out


def _fetch_emotions() -> dict:
    """从微博拉最新表情短语表（阻塞调用）。"""
    cookie, _ = settings.read_cookie()
    headers = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
               "Referer": "https://api.weibo.com/chat"}
    if cookie:
        headers["Cookie"] = cookie
    r = requests.get("https://api.weibo.com/webim/emotions.json",
                     params={"source": "209678993", "t": int(time.time() * 1000)},
                     headers=headers, timeout=20, verify=settings.tls_verify())
    r.raise_for_status()
    data = r.json()
    # 无 cookie / cookie 失效时接口返回的是错误对象而不是列表（{"error":...}），
    # 以前直接迭代会抛 'str' object has no attribute 'get'，整站表情退化成文字。
    if isinstance(data, dict):
        data = data.get("items") or data.get("emotions") or []
        if isinstance(data, dict):
            data = list(data.values())
    if not isinstance(data, list):
        log.warning("emotions: unexpected payload type=%s", type(data).__name__)
        return {"items": []}
    out = []
    for item in data:
        if not isinstance(item, dict):
            continue
        phrase, url = item.get("phrase"), item.get("url")
        if phrase and url:
            out.append({
                "p": phrase,
                "u": url,
                "c": str(item.get("category") or ""),
                "hot": bool(item.get("hot", item.get("is_hot"))),
            })
    return {"items": out}


def _refresh_emotions_async() -> None:
    """后台刷新表情缓存（同一时刻至多一个刷新任务；失败静默，旧缓存继续可用）。"""
    global _EMOTIONS_REFRESHING
    with _EMOTIONS_LOCK:
        if _EMOTIONS_REFRESHING:
            return
        _EMOTIONS_REFRESHING = True

    def _run():
        global _EMOTIONS_REFRESHING
        try:
            result = _fetch_emotions()
            EMOTIONS_CACHE.parent.mkdir(parents=True, exist_ok=True)
            EMOTIONS_CACHE.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
            log.info("emotions cache refreshed: %d items", len(result.get("items") or []))
        except Exception as e:
            log.warning("emotions refresh: %s", e)
        finally:
            with _EMOTIONS_LOCK:
                _EMOTIONS_REFRESHING = False

    threading.Thread(target=_run, name="emotions-refresh", daemon=True).start()


async def api_emotions(request):
    """表情短语 → 图片 URL。

    缓存优先：即使缓存已过期也先原样返回（后台线程静默刷新）——表情映射是表态图标
    和正文表情渲染的依赖，绝不能因上游慢/失败而阻塞首屏或返回空（否则整页表情
    退化为文字）。
    """
    if DEMO:
        # 演示模式首屏就会请求本接口：绝不能出网。示例文本用不到完整表情表。
        return JSONResponse({"items": [], "demo": True})
    cached = None
    fresh = False
    cached_count = 0
    try:
        if EMOTIONS_CACHE.is_file():
            cached = json.loads(EMOTIONS_CACHE.read_text(encoding="utf-8"))
            cached_count = len(cached.get("items") or []) if isinstance(cached, dict) else 0
            # 未登录/半登录时接口只回公共子集（实测 341 条，完整表 564 条）：这种半份表
            # 不能当"新鲜缓存"用 7 天，否则 [好运连连] 这类短语会一直渲染成文字。
            fresh = cached_count >= 450 and time.time() - EMOTIONS_CACHE.stat().st_mtime < 7 * 86400
    except Exception:
        cached = None
    if cached and cached.get("items"):
        if not fresh:
            _refresh_emotions_async()
        return JSONResponse(with_emoji_extra(cached))
    # 无可用缓存（首次运行/缓存损坏）：同步抓一次
    try:
        result = await run_in_threadpool(_fetch_emotions)
        EMOTIONS_CACHE.parent.mkdir(parents=True, exist_ok=True)
        EMOTIONS_CACHE.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        return JSONResponse(with_emoji_extra(result))
    except Exception as e:
        log.warning("emotions fetch: %s", e)
        if cached:
            return JSONResponse(with_emoji_extra(cached))
        return JSONResponse({"items": []})


async def api_explain(request):
    """AI 解读：选中文字/整条消息 + 上下文 → 大模型流式解读（SSE）。

    POST {context:[{sender,text,ts,mark,group}], selection, mode, turns:[{q,a}]}
    → text/event-stream，每行 data: {"delta"|"reasoning"|"error"|"done"}
    """
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    if DEMO:
        def _demo_sse():
            yield ("data: " + json.dumps(
                {"error": "演示模式已关闭 AI 与联网：这里只展示本地示例数据，不会把内容发给任何服务。"},
                ensure_ascii=False) + "\n\n")
        return StreamingResponse(_demo_sse(), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache"})
    return StreamingResponse(
        aihelper.stream_explain(body),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


async def api_media_by_fid(request):
    fid = request.query_params.get("fid") or ""
    if not fid:
        return Response(status_code=400)
    p = await run_in_threadpool(store.media_abs_path, fid)
    if not p:
        return Response(status_code=404)
    try:
        root = Path(CFG["media_root"]).resolve()
        target = Path(p).resolve()
        target.relative_to(root)
    except Exception:
        return Response(status_code=404)
    if not target.is_file():
        return Response(status_code=404)
    ctype, _ = mimetypes.guess_type(str(target))
    name = request.query_params.get("name") or ""
    headers = _file_response_headers(name) if name else None
    return FileResponse(target, media_type=ctype or "application/octet-stream",
                        headers=headers)


async def _favorite_raw(request):
    try:
        item, path = await run_in_threadpool(FAVORITES.resolve, request.path_params.get("fid"))
    except favorites.NotFound:
        return Response(status_code=404)
    except favorites.FavoritesError as e:
        return JSONResponse({"error": str(e), "code": e.code}, status_code=500)
    return FileResponse(
        path, media_type=favorites.mime_for(item),
        headers={"X-Content-Type-Options": "nosniff",
                 "Cache-Control": "no-store", "Pragma": "no-cache"})


async def api_favorites_list(request):
    try:
        items = await run_in_threadpool(FAVORITES.list_items)
    except Exception as e:
        log.warning("favorites list: %s", e)
        return JSONResponse({"error": "读取本地收藏失败", "code": "store_error"},
                            status_code=500)
    return JSONResponse({"items": items})


def _favorites_error(e: Exception):
    if isinstance(e, favorites.NotFound):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=404)
    if isinstance(e, favorites.TooLarge):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=413)
    if isinstance(e, favorites.FavoritesError):
        status = 500 if isinstance(e, favorites.StoreError) else 400
        return JSONResponse({"error": str(e), "code": e.code}, status_code=status)
    log.exception("favorites failed")
    return JSONResponse({"error": f"本地收藏操作失败：{type(e).__name__}: {e}"},
                        status_code=500)


async def api_favorites_upload(request):
    """添加本机图片/GIF：裸字节上传（与发送上传一致，避免 multipart 大小限制）。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    name = (request.query_params.get("name") or "表情").strip()
    buf = bytearray()
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            buf.extend(chunk)
            if len(buf) > FAVORITE_MAX_BYTES:
                raise favorites.TooLarge(
                    f"收藏图片不能超过 {FAVORITE_MAX_BYTES // (1024 * 1024)}MB")
        item, dup = await run_in_threadpool(
            FAVORITES.add_bytes, bytes(buf), name, "upload")
    except Exception as e:
        return _favorites_error(e)
    return JSONResponse({"ok": True, "item": item, "duplicate": bool(dup)})


def _read_message_image_bytes(url: str, limit: int) -> bytes:
    """只读「这条消息已经允许的安全媒体地址」，绝不接受前端给的路径/URL。

    支持两种 store 生成的地址：
      * /media/<media_root 内相对路径>
      * /api/proxy?u=<微博图床/图床直链>，且必须命中现有代理白名单
    """
    url = str(url or "")
    if url.startswith("/media/"):
        rel = unquote(url[len("/media/"):])
        root = Path(CFG["media_root"]).resolve()
        try:
            target = (root / rel).resolve()
            target.relative_to(root)
        except Exception:
            raise favorites.UnsupportedImage("图片路径不在本地媒体目录内")
        if not target.is_file():
            raise favorites.NotFound("图片还没有下载到本地")
        # 有界读取：先 stat 再 read_bytes 会留下 TOCTOU 窗口（文件可能正在写入/
        # 被替换），超大文件也会整份读进内存。最多读 limit+1 字节，超出即拒绝。
        try:
            with target.open("rb") as fh:
                data = fh.read(limit + 1)
        except OSError as e:
            raise favorites.StoreError(f"读取本地图片失败：{e}")
        if len(data) > limit:
            raise favorites.TooLarge(
                f"收藏图片不能超过 {limit // (1024 * 1024)}MB")
        return data

    parsed = urlparse(url)
    if parsed.path == "/api/proxy":
        vals = parse_qs(parsed.query).get("u") or []
        if len(vals) != 1 or not _proxy_allowed(vals[0]):
            raise favorites.UnsupportedImage("图片地址不在允许的媒体白名单内")
        if DEMO:
            raise favorites.UnsupportedImage(
                "演示模式不访问外部网络；请从本机文件添加，或收藏演示库里已有的本地图片")
        r, _ctype = _proxy_open(vals[0])
        try:
            cl = r.headers.get("Content-Length")
            if cl and str(cl).isdigit() and int(cl) > limit:
                raise favorites.TooLarge(
                    f"收藏图片不能超过 {limit // (1024 * 1024)}MB")
            buf = bytearray()
            for chunk in r.iter_content(65536):
                if not chunk:
                    continue
                buf.extend(chunk)
                if len(buf) > limit:
                    raise favorites.TooLarge(
                        f"收藏图片不能超过 {limit // (1024 * 1024)}MB")
            return bytes(buf)
        finally:
            try:
                r.close()
            except Exception:
                pass
    raise favorites.UnsupportedImage(
        "这条消息的图片不是本地归档或允许的微博媒体地址，无法安全收藏")


_FAVORITE_MEDIA_KIND = {1: "image", 9: "image", 15: "minicard"}  # 普通图片 / 图包 / 动画表情


def _favorite_message_gid(value) -> int:
    """请求里的 gid 必须是正整数（兼容纯数字字符串），0/缺失/非法一律拒绝。"""
    if isinstance(value, bool):
        return 0
    if isinstance(value, int):
        return value if value > 0 else 0
    if isinstance(value, str) and value.strip().isdigit():
        gid = int(value.strip())
        return gid if gid > 0 else 0
    return 0


def _favorite_row_matches(row: dict, *, mid: str, gid: int) -> bool:
    """只认精确的 gid+mid，不能让别的群/同 mid 的库内记录混进来。"""
    try:
        return (str(row.get("mid") or "") == mid
                and int(row.get("gid") or 0) == gid)
    except (TypeError, ValueError):
        return False


async def api_favorites_from_message(request):
    """从当前显示的消息图片收藏：只传 gid/mid/index，服务端回库取安全媒体地址。

    安全边界：
      * gid 必须是本地监控列表里的有效群（历史/隐藏群不在列表里，直接拒绝）；
      * 必须精确命中 gid+mid；
      * 只允许普通图片、动画表情（media_type=15）和明确支持的图包（media_type=9）；
      * 撤回/系统/红包等非图片消息一律拒绝。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    mid = str(body.get("mid") or "").strip()
    if not mid or len(mid) > 80:
        return JSONResponse({"error": "mid required"}, status_code=400)
    gid = _favorite_message_gid(body.get("gid"))
    if not gid:
        return JSONResponse({"error": "gid required", "code": "gid_required"},
                            status_code=400)
    if gid not in CFG["watched_gids"]:
        return JSONResponse({"error": "这个群不在本地监控列表，不能收藏",
                             "code": "gid_not_watched"}, status_code=403)
    try:
        idx = int(body.get("index") or 0)
    except (TypeError, ValueError):
        return JSONResponse({"error": "index 无效"}, status_code=400)
    if idx < 0:
        return JSONResponse({"error": "index 无效"}, status_code=400)
    try:
        rows = await run_in_threadpool(store.by_mids, [mid])
    except Exception as e:
        log.warning("favorites message lookup mid=%s: %s", mid, e)
        return JSONResponse({"error": "读取这条消息失败", "code": "lookup_failed"},
                            status_code=500)
    m = next((r for r in rows if _favorite_row_matches(r, mid=mid, gid=gid)), None)
    if m is None:
        return JSONResponse({"error": "这条消息不在本地归档里，无法读取图片"},
                            status_code=404)
    try:
        mtype = int(m.get("media_type") or 0)
    except (TypeError, ValueError):
        mtype = 0
    if (m.get("recalled")
            or _FAVORITE_MEDIA_KIND.get(mtype) != str(m.get("kind") or "")):
        return JSONResponse({"error": "这条消息不是可收藏的图片/动画表情",
                             "code": "not_favoritable"}, status_code=400)
    imgs = [u for u in (m.get("images") or []) if isinstance(u, str) and u]
    if idx >= len(imgs):
        return JSONResponse({"error": "这条消息没有可收藏的图片（可能尚未下载完成）"},
                            status_code=400)
    is_emoji = mtype == 15
    name = "动画表情" if is_emoji else "图片"
    try:
        data = await run_in_threadpool(
            _read_message_image_bytes, imgs[idx], FAVORITE_MAX_BYTES)
        item, dup = await run_in_threadpool(
            FAVORITES.add_bytes, data, name, "message")
    except Exception as e:
        return _favorites_error(e)
    return JSONResponse({"ok": True, "item": item, "duplicate": bool(dup)})


async def api_favorites_delete(request):
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    try:
        item = await run_in_threadpool(
            FAVORITES.delete, request.path_params.get("fid"))
    except Exception as e:
        return _favorites_error(e)
    return JSONResponse({"ok": True, "deleted": item.get("id")})


# ── 表情包（media_type=15，receive → collect → send）──────────


def _sticker_error(e: Exception):
    if isinstance(e, stickers.NotFound):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=404)
    if isinstance(e, stickers.TooLarge):
        return JSONResponse({"error": str(e), "code": e.code}, status_code=413)
    if isinstance(e, stickers.StickerError):
        status = 500 if isinstance(e, stickers.StoreError) else 400
        return JSONResponse({"error": str(e), "code": e.code}, status_code=status)
    log.exception("sticker failed")
    return JSONResponse({"error": f"表情操作失败：{type(e).__name__}: {e}"},
                        status_code=500)


def _size_pair(value) -> tuple[int, int]:
    m = re.match(r"^\s*(\d+)\s*[*x×]\s*(\d+)\s*$", str(value or ""))
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def _sticker_row_info(row: dict, index: int = 0) -> dict:
    """从库内原始行提取表情 pid + 预览地址（只认 media_type=9/15）。

    富化后的消息只有代理 URL，pid 在原始 ``pic_infos`` / ``url_objects`` 里。
    返回的字段直接喂 ``STICKERS.add_remote``。
    """
    mtype = int(row.get("media_type") or 0)
    sender = str(row.get("sender_name") or "")
    if mtype == 15:
        pics = []
        try:
            pics = json.loads(row.get("pic_infos") or "[]")
        except Exception:
            pics = []
        pics = [p for p in pics if isinstance(p, dict)]
        pid = thumb = bmiddle = original = ""
        width = height = frames = 0
        if pics:
            p = pics[min(max(0, index), len(pics) - 1)]
            pid = str(p.get("pid") or "").strip()
            thumb = str(p.get("thumbnail_pic") or "")
            bmiddle = str(p.get("bmiddle_pic") or "")
            original = str(p.get("original_pic") or "")
            width, height = _size_pair(p.get("thumbnail_size"))
        if not pid:
            # 老报文 / 精简推送没有 pic_infos 时，从 raw_json 的 pids 兜底。
            try:
                raw = json.loads(row.get("raw_json") or "{}")
                info = raw.get("info") if isinstance(raw.get("info"), dict) else raw
                pids = info.get("pids") or []
                if pids:
                    pid = str(pids[0] or "").strip()
            except Exception:
                pass
        if not stickers._valid_pid(pid):
            raise stickers.InvalidSticker("这个动画表情没有有效的图片 ID")
        fmt = "GIF" if (original or thumb).lower().endswith(".gif") else "JPEG"
        ext = ".gif" if fmt == "GIF" else ".jpg"
        base = "https://wx1.sinaimg.cn"
        return {
            "pid": pid,
            "preview_url": thumb or f"{base}/orj100/{pid}{ext}",
            "original_url": original or f"{base}/large/{pid}{ext}",
            "width": width, "height": height, "frames": frames,
            "fmt": fmt,
            "name": f"{sender} 的表情" if sender else "动画表情",
            "sender_name": sender,
            "source_gid": int(row.get("gid") or 0),
            "source_mid": str(row.get("mid") or ""),
        }

    if mtype == 9:
        pids: list[str] = []
        try:
            for o in json.loads(row.get("url_objects") or "[]") or []:
                if not isinstance(o, dict):
                    continue
                obj = o.get("object")
                obj = obj if isinstance(obj, dict) else {}
                inner = obj.get("object")
                inner = inner if isinstance(inner, dict) else {}
                for p in (inner.get("pic_ids") or obj.get("pic_ids") or []):
                    p = str(p or "").strip()
                    if p:
                        pids.append(p)
        except Exception:
            pids = []
        if not pids:
            raise stickers.InvalidSticker("这个表情包没有可用的图片 ID")
        pid = pids[min(max(0, index), len(pids) - 1)]
        base = "https://wx1.sinaimg.cn"
        return {
            "pid": pid,
            "preview_url": f"{base}/orj100/{pid}.gif",
            "original_url": f"{base}/large/{pid}.gif",
            "width": 0, "height": 0, "frames": 1,
            "fmt": "GIF",
            "name": f"{sender} 的表情" if sender else "表情包",
            "sender_name": sender,
            "source_gid": int(row.get("gid") or 0),
            "source_mid": str(row.get("mid") or ""),
        }

    raise stickers.InvalidSticker(
        "这条消息不是表情（只有动画表情和 t.cn 表情包可以收藏）")


def _sticker_row_lookup(gid: int, mid: str, index: int) -> dict:
    rows = store.raw_by_mids(gid, [mid])
    row = next((r for r in rows
                if str(r.get("mid") or "") == mid and int(r.get("gid") or 0) == gid),
               None)
    if row is None:
        raise stickers.NotFound("这条消息不在本地归档里，无法读取表情")
    if int(row.get("msg_type") or 321) in (331, 344):
        raise stickers.InvalidSticker("这条消息已撤回，不能收藏或复用")
    return _sticker_row_info(row, index)


async def api_stickers_list(request):
    try:
        items = await run_in_threadpool(STICKERS.list_items)
    except Exception as e:
        log.warning("stickers list: %s", e)
        return JSONResponse({"error": "读取表情包失败", "code": "store_error"},
                            status_code=500)
    return JSONResponse({"items": items})


# ── 官方自定义表情收藏（与 App 账号级同步）────────────────────


def _official_error(e: Exception) -> JSONResponse:
    if isinstance(e, official_stickers.OfficialError):
        status = int(getattr(e, "status", 400) or 400)
        return JSONResponse({"error": str(e), "code": e.code}, status_code=status)
    log.exception("official sticker failed")
    return JSONResponse({"error": f"官方收藏操作失败：{type(e).__name__}: {e}"},
                        status_code=500)


def _official_demo() -> JSONResponse:
    return JSONResponse({"error": "演示模式不访问外部网络", "code": "demo"},
                        status_code=403)


def _official_write_guard(request):
    """官方收藏写接口的统一入口：会话必须存在，且页面必须带上列表所属账号。

    返回 ``(session, expect_uid, error_response)``。升级前打开的旧页面没有 uid，
    一律 409 要求重新加载 —— 否则它会按「当前会话」把写操作发到新账号上。
    """
    session = OFFICIAL_SESSION.load()
    if not session:
        return None, "", _official_error(official_stickers.SessionMissing(
            "还没有配置官方收藏会话：把微博 App 的 gsid/s/uid 写入 "
            "data/official_session.json 后重启"))
    expect = request.query_params.get("expect_uid")
    try:
        official_stickers.check_session_uid(session, expect, required=True)
    except official_stickers.OfficialError as e:
        return None, "", _official_error(e)
    return session, str(expect or "").strip(), None


async def api_official_stickers_list(request):
    """本地缓存的官方收藏；没有会话时返回空列表 + configured=false。

    列表、隐藏数量和账号信息来自**同一次**会话读取（``snapshot``），
    避免「列表是 A 账号的、configured 是 B 账号的」这种自相矛盾的结果。
    """
    try:
        payload = await run_in_threadpool(OFFICIAL_CLIENT.snapshot)
    except official_stickers.OfficialError as e:
        return _official_error(e)
    except Exception as e:
        log.warning("official stickers list: %s", e)
        return JSONResponse({"error": "读取官方收藏失败", "code": "official_store_error"},
                            status_code=500)
    return JSONResponse(payload)


async def api_official_session(request):
    """保存移动端会话（gsid/s/uid）；只写本地，不回显凭证。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if DEMO:
        return _official_demo()
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    try:
        OFFICIAL_SESSION.save(
            uid=str(body.get("uid") or ""),
            gsid=str(body.get("gsid") or ""),
            s=str(body.get("s") or ""),
            ua=str(body.get("ua") or ""))
    except official_stickers.OfficialError as e:
        return _official_error(e)
    except Exception as e:
        return _official_error(e)
    payload = {"ok": True}
    payload.update(OFFICIAL_SESSION.public())
    return JSONResponse(payload)


async def api_official_refresh(request):
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if DEMO:
        return _official_demo()
    _session, expect, err = _official_write_guard(request)
    if err is not None:
        return err
    try:
        res = await run_in_threadpool(OFFICIAL_CLIENT.refresh, expect)
        snap = await run_in_threadpool(OFFICIAL_CLIENT.snapshot)
    except Exception as e:
        return _official_error(e)
    payload = {"ok": True, "items": res.get("items") or [],
               # 刷新是「用一项换列表」：把探针告诉前端，便于提示被加回的风险
               "probe": res.get("probe")}
    payload.update(snap)
    return JSONResponse(payload)


async def api_official_add(request):
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if DEMO:
        return _official_demo()
    _session, expect, err = _official_write_guard(request)
    if err is not None:
        return err
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    try:
        item = await run_in_threadpool(
            OFFICIAL_CLIENT.add, str(body.get("pid") or "").strip(), None, expect)
    except Exception as e:
        return _official_error(e)
    return JSONResponse({"ok": True, "item": item})


async def api_official_upload(request):
    """上传本机图片/GIF 到官方收藏：先走 picupload 换 pid，再 act=1 加入。

    顺序很重要：先把官方收藏会话校验并固定下来，再读请求体、再传图床。
    否则会话没配好时，图片已经被传到微博图床，用户只看到「失败」。
    """
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if DEMO:
        return _official_demo()
    session, expect, err = _official_write_guard(request)
    if err is not None:
        # 会话缺失 / 页面缺少或对不上账号：连图床都不要传
        return err
    # 图床上传也只用一份 cookie 快照：上传途中换号不会把图片传到另一个账号
    cookie = _cookie_snapshot()
    buf = bytearray()
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            buf.extend(chunk)
            if len(buf) > STICKER_MAX_BYTES:
                return JSONResponse(
                    {"error": f"表情不能超过 {STICKER_MAX_BYTES // (1024 * 1024)}MB",
                     "code": "too_large"}, status_code=413)
        if not buf:
            return JSONResponse({"error": "空文件，没有可上传的内容",
                                 "code": "invalid_item"}, status_code=400)
        try:
            CACHE_DIR.mkdir(parents=True, exist_ok=True)
        except OSError as e:
            return _official_error(official_stickers.StoreError(
                f"缓存目录不可写：{e}"))
        fd, tmp = tempfile.mkstemp(prefix="wcd-official-", suffix=".bin",
                                   dir=str(CACHE_DIR))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(bytes(buf))
            try:
                up = await run_in_threadpool(send.upload_sticker_pid, tmp, cookie)
            except Exception as e:
                if isinstance(e, (send.SendError, send.CookieExpiredError,
                                  send.UnsupportedFile)):
                    return _send_error(e)
                raise
            # 图片已经在图床上了：后面失败必须告诉用户「已经上传」，不能只说失败
            try:
                item = await run_in_threadpool(OFFICIAL_CLIENT.add, up["pid"], session,
                                               expect)
            except Exception as e:
                if isinstance(e, official_stickers.OfficialError):
                    status = int(getattr(e, "status", 400) or 400)
                    return JSONResponse(
                        {"error": str(e), "code": e.code,
                         "uploaded": True, "pid": up.get("pid", "")},
                        status_code=status)
                raise
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    except Exception as e:
        return _official_error(e)
    return JSONResponse({"ok": True, "item": item})


async def api_official_delete(request):
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if DEMO:
        return _official_demo()
    _session, expect, err = _official_write_guard(request)
    if err is not None:
        return err
    try:
        await run_in_threadpool(
            OFFICIAL_CLIENT.delete, request.path_params.get("pid"), expect)
    except Exception as e:
        return _official_error(e)
    return JSONResponse({"ok": True, "deleted": request.path_params.get("pid")})


async def api_stickers_upload(request):
    """添加本机图片/GIF 到表情包（裸字节；首次发送时再上传换 pid）。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    name = (request.query_params.get("name") or "表情").strip()
    buf = bytearray()
    try:
        async for chunk in request.stream():
            if not chunk:
                continue
            buf.extend(chunk)
            if len(buf) > STICKER_MAX_BYTES:
                raise stickers.TooLarge(
                    f"表情不能超过 {STICKER_MAX_BYTES // (1024 * 1024)}MB")
        item, dup = await run_in_threadpool(
            STICKERS.add_bytes, bytes(buf), name, "upload")
    except Exception as e:
        return _sticker_error(e)
    return JSONResponse({"ok": True, "item": item, "duplicate": bool(dup)})


async def api_stickers_from_message(request):
    """从当前显示的表情消息收藏：只传 gid/mid/index，服务端回库取 pid。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    mid = str(body.get("mid") or "").strip()
    if not mid or len(mid) > 80:
        return JSONResponse({"error": "mid required"}, status_code=400)
    gid = _favorite_message_gid(body.get("gid"))
    if not gid:
        return JSONResponse({"error": "gid required", "code": "gid_required"},
                            status_code=400)
    if gid not in CFG["watched_gids"]:
        return JSONResponse({"error": "这个群不在本地监控列表，不能收藏",
                             "code": "gid_not_watched"}, status_code=403)
    try:
        idx = int(body.get("index") or 0)
    except (TypeError, ValueError):
        return JSONResponse({"error": "index 无效"}, status_code=400)
    if idx < 0:
        return JSONResponse({"error": "index 无效"}, status_code=400)
    try:
        info = await run_in_threadpool(_sticker_row_lookup, gid, mid, idx)
        item, dup = await run_in_threadpool(
            STICKERS.add_remote, **info)
    except Exception as e:
        return _sticker_error(e)
    return JSONResponse({"ok": True, "item": item, "duplicate": bool(dup)})


async def api_stickers_delete(request):
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    try:
        item = await run_in_threadpool(
            STICKERS.delete, request.path_params.get("sid"))
    except Exception as e:
        return _sticker_error(e)
    return JSONResponse({"ok": True, "deleted": item.get("id")})


async def _sticker_raw(request):
    try:
        item, path = await run_in_threadpool(
            STICKERS.resolve, request.path_params.get("sid"))
    except stickers.NotFound:
        return Response(status_code=404)
    except stickers.StickerError as e:
        return JSONResponse({"error": str(e), "code": e.code}, status_code=500)
    if not path:
        return Response(status_code=404)
    return FileResponse(
        path, media_type=stickers.mime_for(item),
        headers={"X-Content-Type-Options": "nosniff",
                 "Cache-Control": "no-store", "Pragma": "no-cache"})


async def api_send_sticker(request):
    """发送表情包：sid（表情库条目）或 mid+source_gid（直接复用别人的表情）。"""
    if not _send_origin_ok(request):
        return JSONResponse({"error": "forbidden"}, status_code=403)
    if not CFG.get("send_enabled", True):
        return JSONResponse({"error": "当前配置下发送功能已关闭", "code": "disabled"},
                            status_code=403)
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    try:
        gid = int(body.get("gid") or 0)
    except (TypeError, ValueError):
        gid = 0
    if not gid:
        return JSONResponse({"error": "gid required"}, status_code=400)

    cred_cookie, bad = _write_identity(request, gid, body.get("sess"))
    if bad:
        return bad

    sid = str(body.get("sid") or "").strip()
    mid = str(body.get("mid") or "").strip()
    pid_in = str(body.get("pid") or "").strip()
    try:
        index = int(body.get("index") or 0)
    except (TypeError, ValueError):
        index = 0
    if index < 0:
        index = 0
    try:
        src_gid = int(body.get("source_gid") or 0)
    except (TypeError, ValueError):
        src_gid = 0

    pid = ""
    sticker = None
    try:
        if sid:
            sticker, path = await run_in_threadpool(STICKERS.resolve, sid)
            pid = str(sticker.get("pid") or "")
            if not pid:
                if not path:
                    return JSONResponse({"error": "这个表情还没有可发送的图片",
                                         "code": "sticker_empty"}, status_code=400)
                if DEMO:
                    return JSONResponse({"error": "演示模式不访问外部网络；不能上传表情",
                                         "code": "demo"}, status_code=403)
                up = await run_in_threadpool(send.upload_sticker_pid, str(path), cred_cookie)
                sticker, _dup = await run_in_threadpool(
                    STICKERS.set_remote, sid,
                    pid=up["pid"], preview_url=up.get("thumbnail") or "",
                    original_url=up.get("original") or "",
                    width=up.get("width") or 0, height=up.get("height") or 0,
                    frames=up.get("frames") or 0)
                pid = str(up.get("pid") or "")
        elif mid:
            if not src_gid:
                return JSONResponse({"error": "source_gid required",
                                     "code": "gid_required"}, status_code=400)
            info = await run_in_threadpool(_sticker_row_lookup, src_gid, mid, index)
            pid = str(info.get("pid") or "")
            sticker = {k: info.get(k) for k in ("pid", "name", "sender_name")}
        elif pid_in:
            # 官方收藏里的表情只有 pid：直接按 pid 发送，不下载、不入本地库。
            if not stickers._valid_pid(pid_in):
                return JSONResponse({"error": "这个表情没有有效的图片 ID",
                                     "code": "sticker_empty"}, status_code=400)
            pid = pid_in
            sticker = {"pid": pid, "name": "官方表情", "sender_name": ""}
        else:
            return JSONResponse({"error": "sid / mid / pid required"}, status_code=400)

        if not pid:
            return JSONResponse({"error": "这个表情没有可发送的图片 ID",
                                 "code": "sticker_empty"}, status_code=400)
        raw = await run_in_threadpool(send.send_group_sticker, gid, pid, cred_cookie)
    except stickers.StickerError as e:
        return _sticker_error(e)
    except Exception as e:
        return _send_error(e)

    item, arch = _remember_sent(raw, gid)
    return JSONResponse(_sent_payload(raw, item, arch, sticker=sticker,
                                      not_watched=_not_watched(gid)))


# ── WebSocket ────────────────────────────────────────────────


async def ws_endpoint(ws: WebSocket):
    await ws.accept()
    global _WS_HOLD_UNTIL
    if time.time() < _WS_HOLD_UNTIL:
        # 维护/调试窗口：暂时拒绝页面实时连接（到期后自动恢复）
        try:
            await ws.close(code=1013)
        except Exception:
            pass
        return
    WS_CLIENTS.add(ws)
    try:
        await ws.send_text(json.dumps({
            "type": "hello",
            "gids": sorted(_STARTUP_PENDING),
            "status": LIVE.snapshot() if LIVE else None,
            "server_time": int(time.time() * 1000),
            "instance": INSTANCE_ID,
        }, ensure_ascii=False))
        while True:
            msg = await ws.receive_text()
            if msg == "ping":
                await ws.send_text('{"type":"pong"}')
    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        WS_CLIENTS.discard(ws)


# ── 应用 ─────────────────────────────────────────────────────

routes = [
    Route("/", idx),
    Route("/favicon.ico", favicon),
    Route("/healthz", lambda r: Response("ok")),
    Route("/api/bootstrap", api_bootstrap),
    Route("/api/messages", api_messages),
    Route("/api/newer", api_newer),
    Route("/api/around", api_around),
    Route("/api/day", api_day),
    Route("/api/search", api_search),
    Route("/api/search/facets", api_search_facets),
    Route("/api/members", api_members),
    Route("/api/group_members", api_group_members),
    Route("/api/group_meta", api_group_meta),
    Route("/api/stats", api_stats),
    Route("/api/profiles", api_profiles),
    Route("/api/profile", api_profile),
    Route("/api/senders", api_senders),
    Route("/api/read", api_read, methods=["POST"]),
    Route("/api/unread", api_unread),
    Route("/api/sync", api_sync, methods=["POST"]),
    Route("/api/history/page", api_history_page, methods=["POST"]),
    Route("/api/groups/settings", api_group_settings, methods=["GET"]),
    Route("/api/groups/settings", api_group_settings_save, methods=["POST"]),
    Route("/api/storage", api_storage, methods=["GET", "POST"]),
    Route("/api/storage/pick", api_storage_pick, methods=["POST"]),
    Route("/api/ai/settings", api_ai_settings, methods=["GET", "POST"]),
    Route("/api/profile-ai/candidates", api_profile_ai_candidates),
    Route("/api/profile-ai/update", api_profile_ai_update, methods=["POST"]),
    Route("/api/send", api_send_text, methods=["POST"]),
    Route("/api/send/upload", api_send_upload, methods=["POST"]),
    Route("/api/send/info", api_send_info),
    Route("/api/recall", api_recall, methods=["POST"]),
    Route("/api/attitude", api_attitude, methods=["POST"]),
    Route("/api/attitudes", api_attitudes),
    Route("/api/status", api_status),
    Route("/api/update/check", api_update_check),
    Route("/api/proxy", api_proxy),
    Route("/api/fileinfo", api_fileinfo),
    Route("/api/video", api_video),
    Route("/api/videoinfo", api_videoinfo),
    Route("/api/audio", api_audio),
    Route("/api/linkpreview", api_linkpreview),
    Route("/api/profile-card", api_profile_card),
    Route("/api/rtvideo", api_rtvideo),
    Route("/api/bymids", api_bymids),
    Route("/api/raw", api_raw),
    Route("/api/ws_kick", api_ws_kick, methods=["POST"]),
    Route("/api/view_state", api_view_state, methods=["GET", "POST"]),
    # 后台控制器的正常退出通道（只有后台模式带 token，否则 404）
    Route("/api/internal/shutdown", api_internal_shutdown, methods=["POST"]),
    Route("/api/quote_resolve", api_quote_resolve, methods=["POST"]),
    Route("/api/emotions", api_emotions),
    Route("/api/favorites", api_favorites_list),
    Route("/api/favorites/upload", api_favorites_upload, methods=["POST"]),
    Route("/api/favorites/from-message", api_favorites_from_message, methods=["POST"]),
    Route("/api/favorites/{fid}/raw", _favorite_raw),
    Route("/api/favorites/{fid}", api_favorites_delete, methods=["DELETE"]),
    Route("/api/stickers", api_stickers_list),
    Route("/api/stickers/upload", api_stickers_upload, methods=["POST"]),
    Route("/api/stickers/from-message", api_stickers_from_message, methods=["POST"]),
    Route("/api/stickers/{sid}/raw", _sticker_raw),
    Route("/api/stickers/{sid}", api_stickers_delete, methods=["DELETE"]),
    Route("/api/official-stickers", api_official_stickers_list),
    Route("/api/official-stickers/session", api_official_session, methods=["POST"]),
    Route("/api/official-stickers/refresh", api_official_refresh, methods=["POST"]),
    Route("/api/official-stickers/add", api_official_add, methods=["POST"]),
    Route("/api/official-stickers/upload", api_official_upload, methods=["POST"]),
    Route("/api/official-stickers/{pid}", api_official_delete, methods=["DELETE"]),
    Route("/api/send/sticker", api_send_sticker, methods=["POST"]),
    Route("/api/explain", api_explain, methods=["POST"]),
    Route("/api/media", api_media_by_fid),
    Route("/api/files/open", api_files_open, methods=["POST"]),
    Route("/api/files/settings", api_files_settings, methods=["POST"]),
    Route("/media/{path:path}", media_file),
    WebSocketRoute("/ws", ws_endpoint),
    Mount("/assets", app=StaticFiles(directory=str(FRONTEND_DIR))),
]

class _NoCacheAssets:
    """给 /assets/* 的响应加 `Cache-Control: no-cache`（仍然允许 304 条件请求）。

    前端是原生 HTML/CSS/JS、没有构建步骤，文件名也不带内容 hash，浏览器会按启发式
    缓存长期用旧文件——改了代码刷新看不到效果，容易误判成"没改对"。加了之后普通
    刷新就会校验新鲜度（命中 304 时几乎没有额外开销）。
    """

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or not str(scope.get("path", "")).startswith("/assets/"):
            return await self.app(scope, receive, send)

        async def send_wrap(message):
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message)["cache-control"] = "no-cache"
            await send(message)

        await self.app(scope, receive, send_wrap)


app = Starlette(routes=routes, lifespan=lifespan, middleware=[Middleware(_NoCacheAssets)])
# 静态资源加 no-cache：前端没有构建步骤、文件名也不带内容 hash，浏览器会按「启发式缓存」
# 一直用旧的 app.js / style.css（症状：改完代码刷新还是旧行为，只有 Ctrl+F5 才生效）。
# 这里只对 /assets/* 生效，媒体代理与接口不受影响。


BIND_OK = "ok"
BIND_IN_USE = "in_use"
BIND_INVALID_HOST = "invalid_host"
BIND_ERROR = "bind_error"


def probe_bind(host: str, port: int) -> tuple[str, str]:
    """按 Uvicorn 将要使用的方式预检监听地址。

    只有 EADDRINUSE（Windows 10048）才算“端口被占用”；非法主机名、权限不足、
    地址不可用等其它绑定错误单独返回，不能一律冒充端口占用。
    返回 (状态, 说明)，状态为 BIND_OK / BIND_IN_USE / BIND_INVALID_HOST / BIND_ERROR。
    """
    host = settings.normalize_host(host)
    try:
        infos = socket.getaddrinfo(host, int(port), type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, ValueError, OverflowError) as e:
        return BIND_INVALID_HOST, f"{host!r}: {e}"
    seen = set()
    candidates = []
    for family, socktype, proto, _canon, sockaddr in infos:
        if family not in (socket.AF_INET, socket.AF_INET6):
            continue
        key = (family, sockaddr)
        if key in seen:
            continue
        seen.add(key)
        candidates.append((family, socktype or socket.SOCK_STREAM, proto or 0, sockaddr))
    if not candidates:
        return BIND_INVALID_HOST, f"{host!r}: 没有可用的 IPv4/IPv6 地址"

    other_errors = []
    for family, socktype, proto, sockaddr in candidates:
        try:
            s = socket.socket(family, socktype, proto)
        except OSError as e:
            # 资源不足/驱动异常等也可能在创建 socket 时就失败；这是实际错误，
            # 不能让它直接冒泡成没有诊断的崩溃。
            other_errors.append(e)
            continue
        try:
            # 不设 SO_REUSEADDR：Windows 上它允许重复绑定到已监听的端口，
            # 会把“被占用”误判成“可用”。
            s.bind(sockaddr)
            return BIND_OK, ""
        except OSError as e:
            if e.errno == errno.EADDRINUSE or getattr(e, "winerror", None) == 10048:
                return BIND_IN_USE, str(e)
            other_errors.append(e)
        finally:
            s.close()
    e = other_errors[0] if other_errors else OSError("bind failed")
    return BIND_ERROR, f"{type(e).__name__}: {e}"


def _open_browser_when_started(server, url: str, opener=None) -> threading.Thread:
    """仅在 Uvicorn 完成绑定 + 启动后打开浏览器。

    `uvicorn.Server.started` 只有监听 socket 创建成功、lifespan 启动完成后才为 True；
    端口占用/启动失败时不会打开。先检查退出状态再看 started：server.run 抛异常或
    返回时若仍在等待，线程必须结束，不能继续等或补开浏览器。浏览器自身异常只记日志，
    不影响服务。
    """
    def _wait():
        while True:
            if getattr(server, "should_exit", False):
                return
            if getattr(server, "started", False):
                break
            time.sleep(0.05)
        # 退出状态优先：即使 started 短暂为 True，只要服务已判定退出就不再打开
        if getattr(server, "should_exit", False):
            return
        try:
            (opener or webbrowser.open)(url)
        except Exception as e:
            log.warning("自动打开浏览器失败（服务仍在运行）：%s", e)

    t = threading.Thread(target=_wait, name="open-browser", daemon=True)
    t.start()
    return t


def main():
    import uvicorn
    pending = settings.TOOL_ROOT / ".upgrade-pending.json"
    if pending.is_file():
        print("[错误] 检测到上次升级未完成（或回滚不完整），服务不会启动，避免半新半旧。")
        print("       请运行 upgrade.bat --recover（macOS：upgrade.command --recover）恢复后再启动。")
        sys.exit(1)
    host = settings.normalize_host(CFG.get("host"))
    try:
        port = int(CFG.get("port") or 8766)
    except (TypeError, ValueError):
        print("[错误] config.json 里的 port 不是有效数字。")
        sys.exit(1)
    if not 0 < port < 65536:
        print("[错误] config.json 里的 port 必须在 1-65535 之间。")
        sys.exit(1)

    # 端口被占用/地址无效时 Uvicorn 会直接退出。这里先检查并给出可操作提示，
    # 但不把非法主机、权限不足等其它绑定错误都报成“端口占用”。
    status, detail = probe_bind(host, port)
    if status == BIND_IN_USE:
        print(f"[错误] 端口 {port} 已被占用，服务没有启动。")
        print("       1) 结束占用该端口的程序（或关掉已经在运行的 WeiboChatDesk）")
        print("       2) 或修改 config.json 里的 port 换一个端口")
        sys.exit(1)
    if status == BIND_INVALID_HOST:
        print(f"[错误] config.json 里的 host 无法解析：{detail}")
        print("       请改成 127.0.0.1（仅本机）、::1（IPv6 本机）或本机可用的地址。")
        sys.exit(1)
    if status == BIND_ERROR:
        print(f"[错误] 无法监听 {host}:{port}（不是端口占用）。")
        print(f"       原因：{detail}")
        print("       请检查 host 是否为本机可用地址，以及是否有权限监听该端口。")
        sys.exit(1)

    if DEMO:
        print(f"[演示模式] 仅展示本机示例数据，不联网、不读取任何真实账号或聊天库。")
    else:
        # 后台每 24 小时最多查一次 GitHub Releases；失败只影响更新提示
        try:
            update.start_background_check()
        except Exception as e:
            log.warning("无法启动更新检查：%s", e)
    url = settings.access_url(host, port)
    print(f"[启动] 服务地址：{url}")
    print(f"[启动] 端口来自 {'demo-config.json（演示）' if DEMO else 'config.json'}；"
          f"在此窗口按 Ctrl+C 停止服务。")

    config = uvicorn.Config(app, host=host, port=port, log_level="info")
    server = uvicorn.Server(config)
    # 后台控制器的正常退出通道要用到它（/api/internal/shutdown 置 should_exit）
    global _UVICORN_SERVER
    _UVICORN_SERVER = server
    browser_thread = None
    if CFG.get("open_browser", True):
        browser_thread = _open_browser_when_started(server, url)
    try:
        server.run()
    except KeyboardInterrupt:
        # Recent Uvicorn versions re-raise SIGINT after graceful shutdown.
        print("[停止] 已收到 Ctrl+C，服务已停止。")
    finally:
        # server.run 抛异常或未 started 就返回时，等待线程不能继续存活；
        # should_exit 先于打开检查，避免退出过程中误开浏览器。
        server.should_exit = True
        if browser_thread is not None:
            browser_thread.join(1)
    if not server.started:
        print("[错误] 服务没有成功启动。")
        sys.exit(1)


if __name__ == "__main__":
    main()
