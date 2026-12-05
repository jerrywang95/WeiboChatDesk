# -*- coding: utf-8 -*-
"""GitHub Releases 更新检查。

只查公开仓库的最新正式版（``/releases/latest`` 默认排除 draft / prerelease），
不需要登录、不需要 token，也不会上传任何本机信息。

频率：后台每 24 小时最多真正请求一次（结果写进缓存），手动「检查更新」用
``force=True`` 绕过节流。请求失败只影响更新提示，不影响本地功能。
"""
from __future__ import annotations

import json
import logging
import os
import re
import threading
import time
from pathlib import Path
from urllib.parse import urlparse

import requests

from . import settings, version

REPO = "jerrywang95/WeiboChatDesk"
API_LATEST = f"https://api.github.com/repos/{REPO}/releases/latest"
RELEASE_PAGE = f"https://github.com/{REPO}/releases"
OFFICIAL_HOST = "github.com"
OFFICIAL_PATH_PREFIX = f"/{REPO}/releases/"
CHECK_INTERVAL_SECONDS = 24 * 3600
BACKGROUND_INTERVAL_SECONDS = 6 * 3600
ASSET_RE = re.compile(r"^WeiboChatDesk-share-.*\.zip$", re.IGNORECASE)
HTTP_TIMEOUT = 10

log = logging.getLogger("weibochatdesk.update")
_lock = threading.Lock()
_fetch_lock = threading.Lock()
_thread: threading.Thread | None = None


def cache_path() -> Path:
    """缓存跟着数据目录走（演示模式写在 data/demo 下，不碰真实目录）。"""
    try:
        root = Path(settings.get().get("cache_root") or (settings.DATA_DIR / "cache"))
    except Exception:
        root = settings.DATA_DIR / "cache"
    return root.parent / "update-check.json"


def _read_cache() -> dict:
    try:
        data = json.loads(cache_path().read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _write_cache(payload: dict) -> None:
    path = cache_path()
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except Exception as e:
        log.debug("write update cache failed: %s", e)


def _pick_asset(assets) -> dict:
    zips = [a for a in (assets or []) if ASSET_RE.match(str(a.get("name") or ""))]
    if not zips:
        return {}
    # 同一版本可能传了多个包：优先名字里带版本号的，其次按更新时间取最新
    return zips[0]


def official_url(url: str, *, download: bool = False) -> str:
    """只接受官方仓库 Releases 的 HTTPS 地址；其余一律返回空串。"""
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        p = urlparse(raw)
    except Exception:
        return ""
    if p.scheme != "https" or (p.hostname or "").lower() != OFFICIAL_HOST:
        return ""
    path = p.path or ""
    if not path.startswith(OFFICIAL_PATH_PREFIX):
        return ""
    if download and not path.startswith(OFFICIAL_PATH_PREFIX + "download/"):
        return ""
    if p.query or p.fragment:
        # 官方地址不需要查询参数；带着反而可能是跳转/统计链接
        return ""
    return f"https://{OFFICIAL_HOST}{path}"


def _demo_mode() -> bool:
    try:
        return bool(settings.get().get("demo_mode"))
    except Exception:
        return False


def local_info(note: str = "演示模式不联网，只显示本机版本信息。") -> dict:
    """演示模式 / 离线时的本地结果：不查询、不缓存。"""
    info = version.info()
    return {
        "ok": True, "demo": True, "current": info["version"],
        "dev": info.get("source") == "dev", "update_available": False,
        "release_url": RELEASE_PAGE, "note": note, "cached": True,
        "checked_at": None,
    }


def _refresh_for_current(result: dict) -> dict:
    """缓存可能来自旧版本安装：按当前安装版本重新算 update_available。"""
    if not isinstance(result, dict) or not result.get("ok"):
        return result
    info = version.info()
    latest = str(((result.get("latest") or {}).get("version")) or "")
    cmp = version.compare(latest, info["version"])
    out = dict(result)
    out["current"] = info["version"]
    out["dev"] = info.get("source") == "dev"
    out["update_available"] = bool(cmp == 1) and not out["dev"]
    return out


def _parse_release(data: dict) -> dict:
    tag = str(data.get("tag_name") or "")
    latest = version.normalize(tag)
    cur_info = version.info()
    current = cur_info["version"]
    if version.parse(latest) is None:
        return {"ok": False, "error": f"发布标签无法识别：{tag or '(空)'}",
                "current": current, "release_url": RELEASE_PAGE}
    asset = _pick_asset(data.get("assets"))
    notes = str(data.get("body") or "")
    if len(notes) > 20000:
        notes = notes[:20000] + "\n…"
    page = official_url(str(data.get("html_url") or "")) or RELEASE_PAGE
    download = official_url(str(asset.get("browser_download_url") or ""), download=True)
    return _refresh_for_current({
        "ok": True,
        "current": current,
        "latest": {
            "version": latest,
            "tag": tag,
            "name": str(data.get("name") or tag),
            "notes": notes,
            "page_url": page,
            "published_at": str(data.get("published_at") or ""),
            "download_url": download,
            "download_name": str(asset.get("name") or "") if download else "",
        },
        "release_url": page,
    })


def _fetch(timeout: int = HTTP_TIMEOUT) -> dict:
    current = version.info()["version"]
    try:
        resp = requests.get(
            API_LATEST,
            headers={"Accept": "application/vnd.github+json",
                     "User-Agent": f"WeiboChatDesk/{current}"},
            timeout=timeout,
            # 更新检查独立启用证书校验：绝不能继承微博连接可能关掉的 tls_verify
            verify=True,
        )
        if resp.status_code == 404:
            return {"ok": False, "error": "还没有正式发布版本（GitHub 返回 404）。",
                    "current": current, "release_url": RELEASE_PAGE}
        resp.raise_for_status()
        data = resp.json()
        if not isinstance(data, dict):
            raise ValueError("返回格式异常")
        return _parse_release(data)
    except Exception as e:
        return {"ok": False, "error": f"检查更新失败：{type(e).__name__}: {e}",
                "current": current, "release_url": RELEASE_PAGE}


def _fresh_cache() -> dict | None:
    with _lock:
        cache = _read_cache()
    checked_at = cache.get("checked_at")
    if (isinstance(checked_at, (int, float))
            and time.time() - checked_at < CHECK_INTERVAL_SECONDS
            and cache.get("result")):
        result = dict(cache["result"])
        result["cached"] = True
        result["checked_at"] = checked_at
        return _refresh_for_current(result)
    return None


def check(force: bool = False, timeout: int = HTTP_TIMEOUT) -> dict:
    """查询最新正式版；非 force 时 24 小时内复用缓存（含失败结果）。"""
    if _demo_mode():
        # 演示模式统一在这里拦住：页面加载、手动检查都不会联网
        return local_info()
    if not force:
        fresh = _fresh_cache()
        if fresh is not None:
            return fresh
    # 串行化真正的网络请求：启动线程和页面同时触发时不会重复请求
    with _fetch_lock:
        if not force:
            fresh = _fresh_cache()
            if fresh is not None:
                return fresh
        result = _fetch(timeout)
        _write_cache({"checked_at": time.time(), "result": result})
        out = dict(result)
        out["cached"] = False
        out["checked_at"] = time.time()
        return out


def cached() -> dict | None:
    """只读缓存（bootstrap 用），绝不联网；演示模式不读真实缓存。"""
    if _demo_mode():
        return None
    cache = _read_cache()
    if not cache.get("result"):
        return None
    out = dict(cache["result"])
    out["cached"] = True
    out["checked_at"] = cache.get("checked_at")
    return _refresh_for_current(out)


def start_background_check() -> threading.Thread | None:
    """启动后台轮询线程；演示模式 / 测试环境不联网。重复调用不会叠加线程。"""
    global _thread
    # 演示与自动化测试：完全关闭后台联网（手动「检查更新」仍可用）
    if (os.environ.get("WEIBOCHATDESK_NO_UPDATE_CHECK") or "").strip().lower() not in ("", "0", "false"):
        return None
    try:
        if settings.get().get("demo_mode"):
            return None
    except Exception:
        pass
    if _thread is not None and _thread.is_alive():
        return _thread
    _thread = threading.Thread(target=_background_loop, name="update-check", daemon=True)
    _thread.start()
    return _thread


def _background_loop() -> None:
    # 等服务先起来；之后每 6 小时醒一次，check() 自己按 24 小时节流
    time.sleep(3)
    while True:
        try:
            check()
        except Exception as e:      # 更新检查永远不能影响服务
            log.info("update check failed: %s", e)
        time.sleep(BACKGROUND_INTERVAL_SECONDS)
