# -*- coding: utf-8 -*-
"""监控群设置：纯校验 / 响应构造（不碰网络、不碰文件）。

接口层负责取 Cookie、请求已加入群、读写配置；这里只做可单测的边界处理：
  * 只把群名 / 群号 / 成员数交给浏览器，原始群对象里的其它字段全部丢弃；
  * 保存请求只接受正整数群号数组，去重并保留顺序，空选择直接拒绝；
  * 所有群号必须出现在「刚刚重新拉取」的已加入群列表里。
"""
from __future__ import annotations

from . import config_store
import json

_native = None


class SettingsError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = int(status)


def _clean_name(value, gid: int) -> str:
    name = str(value or "").strip().replace("\r", " ").replace("\n", " ")
    name = " ".join(name.split())
    if len(name) > 80:
        name = name[:79] + "…"
    return name or f"群 {gid}"


def sanitize_joined(groups) -> list[dict]:
    """把微博原始群对象压成允许下发的字段：gid / name / member_count。"""
    if _native is not None:
        return json.loads(_native.directory(json.dumps(groups or [], ensure_ascii=False), "joined"))
    out: list[dict] = []
    seen: set[int] = set()
    for g in groups or []:
        if not isinstance(g, dict):
            continue
        try:
            gid = int(g.get("id") or g.get("gid") or 0)
        except (TypeError, ValueError):
            continue
        if gid <= 0 or gid in seen:
            continue
        seen.add(gid)
        item = {"gid": gid, "name": _clean_name(g.get("name"), gid)}
        mc = g.get("member_count")
        if isinstance(mc, int) and not isinstance(mc, bool) and mc >= 0:
            item["member_count"] = mc
        out.append(item)
    return out


def normalize_names(names) -> dict[int, str]:
    out: dict[int, str] = {}
    for k, v in (names or {}).items():
        try:
            gid = int(k)
        except (TypeError, ValueError):
            continue
        if gid > 0:
            out[gid] = _clean_name(v, gid)
    return out


def entries(gids, names: dict[int, str]) -> list[dict]:
    out, seen = [], set()
    for raw in gids or []:
        try:
            gid = int(raw)
        except (TypeError, ValueError):
            continue
        if gid <= 0 or gid in seen:
            continue
        seen.add(gid)
        out.append({"gid": gid, "name": _clean_name(names.get(gid), gid)})
    return out


def parse_save_body(body) -> tuple[list[int], str]:
    """解析保存请求。重复群号去重保序；空选择/非法类型直接拒绝。"""
    if not isinstance(body, dict):
        raise SettingsError("bad_request", "请求格式不正确。")
    try:
        gids = config_store.normalize_gid_list(body.get("gids"), allow_empty=False)
    except ValueError as e:
        msg = str(e)
        if msg == "至少选择一个群":
            raise SettingsError("empty", "至少选择一个要监控的群。")
        raise SettingsError("invalid_gids", "群号必须是正整数，且只能提交数组。")
    base_revision = body.get("base_revision")
    if not isinstance(base_revision, str) or not base_revision.strip():
        raise SettingsError("stale", "缺少配置版本，请重新加载后再保存。")
    return gids, base_revision.strip()


def ensure_joined(gids, joined: list[dict]) -> None:
    """所有 gid 必须来自本次新鲜拉取的已加入群列表。"""
    joined_ids = {int(g["gid"]) for g in joined if int(g.get("gid") or 0) > 0}
    missing = [int(g) for g in gids if int(g) not in joined_ids]
    if missing:
        raise SettingsError(
            "unknown_gid",
            "这些群不在刚刚拉取的已加入群列表里，未保存：" + "、".join(str(g) for g in missing))


def build_payload(*, demo: bool, current, pending, names, joined, revision: str,
                  config_exists: bool, config_ok: bool, can_edit: bool,
                  message: str = "", error: str = "", code: str = "") -> dict:
    """构造 GET 响应。pending_restart 只由磁盘配置与进程内生效值比较得出。"""
    names = normalize_names(names)
    joined = sanitize_joined(joined or [])
    for g in joined:
        names.setdefault(int(g["gid"]), _clean_name(g.get("name"), int(g["gid"])))
    current = [int(g) for g in (current or [])]
    pending = [int(g) for g in (pending or [])]
    payload = {
        "demo": bool(demo),
        "ok": bool(config_ok and not code),
        "can_edit": bool(can_edit),
        "config_exists": bool(config_exists),
        "config_ok": bool(config_ok),
        "current": entries(current, names),
        "pending": entries(pending, names),
        "pending_restart": bool(config_ok and config_exists and current != pending),
        "joined": joined,
        "revision": str(revision or ""),
        # 保存后必须重启服务；前端据此显示「待重启生效」，不会假装热更新。
        "restart_required": True,
    }
    if message:
        payload["message"] = message
    if error:
        payload["error"] = error
    if code:
        payload["code"] = code
    return payload
