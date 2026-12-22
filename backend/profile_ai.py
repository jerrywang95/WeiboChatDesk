# -*- coding: utf-8 -*-
"""用用户配置的 AI Key / 模型 + 可编辑提示词生成、更新人物档案（profiles/<uid>.md）。

数据流：
  1. 从本地归档读取该成员统计（group_senders）和最近发言节选；
  2. 连同现有档案作为素材，交给 OpenAI 兼容的 /chat/completions（system = 用户提示词）；
  3. 校验模型输出为人物档案 Markdown，统一修正标题与头部元信息；
  4. 旧档案备份到 profiles/_backups/ 后原子写回 <uid>.md，并清理解析缓存。
不会把 API Key 发给前端；调用失败也不会覆盖现有档案。
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sqlite3
import tempfile
from datetime import datetime
from pathlib import Path

from . import ai_settings, aihelper, profiles, settings, store
from .quoting import parse_message_text

log = logging.getLogger("weibochatdesk.profile_ai")

DATE_FMT = "%Y-%m-%d"
BACKUP_DIRNAME = "_backups"
_MEDIA_PLACEHOLDER = {
    1: "[图片]",
    2: "[表情]",
    4: "[语音]",
    5: "[文件]",
    10: "[视频]",
    15: "[动画表情]",
    16: "[红包]",
}
_CREATED_RE = re.compile(r"创建于\s*([0-9-]+)")
_UID_RE = re.compile(r"^\d{5,}$")


class ProfileAIError(Exception):
    def __init__(self, message: str, code: str = "profile_ai_error", status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = int(status)


def _watched_gids() -> list[int]:
    out: list[int] = []
    for g in settings.get().get("watched_gids") or []:
        try:
            n = int(g)
        except (TypeError, ValueError):
            continue
        if n > 0 and n not in out:
            out.append(n)
    return out


def _marks(n: int) -> str:
    return ",".join("?" * n)


def _clean_uid(uid) -> str:
    s = str(uid or "").strip()
    if not _UID_RE.match(s):
        raise ProfileAIError("uid 必须是至少 5 位数字。", "bad_uid", 400)
    return s


def _sender_counts(conn, gid_list: list[int], uid: int | None = None) -> list[dict]:
    """group_senders 汇总查询；老库没有汇总表/为空时退回 messages 聚合。"""
    if not gid_list:
        return []
    marks = _marks(len(gid_list))
    try:
        if uid is None:
            rows = conn.execute(
                f"""SELECT gid, sender_id, name, cnt, last_ts
                    FROM group_senders WHERE gid IN ({marks}) AND sender_id != 0""",
                tuple(gid_list)).fetchall()
        else:
            rows = conn.execute(
                f"""SELECT gid, sender_id, name, cnt, last_ts
                    FROM group_senders WHERE gid IN ({marks}) AND sender_id = ?""",
                (*gid_list, uid)).fetchall()
        out = [{"gid": int(r["gid"]), "sender_id": int(r["sender_id"]),
                "name": str(r["name"] or ""), "cnt": int(r["cnt"] or 0),
                "last_ts": int(r["last_ts"] or 0)} for r in rows]
        if out:
            return out
    except sqlite3.OperationalError:
        pass
    # 老库兜底
    if uid is None:
        rows = conn.execute(
            f"""SELECT gid, sender_id, MAX(sender_name) AS name, COUNT(*) AS cnt,
                       MAX(created_at) AS last_ts
                FROM messages WHERE gid IN ({marks}) AND sender_id != 0
                GROUP BY gid, sender_id""",
            tuple(gid_list)).fetchall()
    else:
        rows = conn.execute(
            f"""SELECT gid, sender_id, MAX(sender_name) AS name, COUNT(*) AS cnt,
                       MAX(created_at) AS last_ts
                FROM messages WHERE gid IN ({marks}) AND sender_id = ?
                GROUP BY gid, sender_id""",
            (*gid_list, uid)).fetchall()
    return [{"gid": int(r["gid"]), "sender_id": int(r["sender_id"]),
             "name": str(r["name"] or ""), "cnt": int(r["cnt"] or 0),
             "last_ts": int(r["last_ts"] or 0)} for r in rows]


def _group_names() -> dict:
    try:
        return store.group_names() or {}
    except Exception:
        return {}


def candidates() -> dict:
    """人物档案更新候选：已有档案 + 监控群里有发言的成员（按活跃度排序）。"""
    existing = {}
    try:
        for p in profiles.list_profiles():
            existing[str(p.get("uid"))] = p
    except Exception:
        existing = {}
    gids = _watched_gids()
    gnames = _group_names()
    agg: dict[str, dict] = {}
    if gids:
        conn = store.connect_ro()
        try:
            rows = _sender_counts(conn, gids)
        except Exception as e:
            log.debug("candidates senders: %s", e)
            rows = []
        finally:
            try:
                conn.close()
            except Exception:
                pass
        by_uid: dict[str, dict] = {}
        for r in rows:
            sid = int(r["sender_id"] or 0)
            if sid <= 0 or sid in store.SYSTEM_SENDER_IDS:
                continue
            key = str(sid)
            a = by_uid.setdefault(key, {"uid": key, "name": "", "total": 0,
                                         "last_ts": 0, "groups": [], "name_ts": -1})
            a["total"] += int(r["cnt"] or 0)
            if int(r["last_ts"] or 0) > a["name_ts"] and r["name"]:
                a["name"] = r["name"]
                a["name_ts"] = int(r["last_ts"] or 0)
            if r["last_ts"] > a["last_ts"]:
                a["last_ts"] = int(r["last_ts"])
            a["groups"].append({
                "gid": int(r["gid"]),
                "name": gnames.get(int(r["gid"]), str(r["gid"])),
                "count": int(r["cnt"] or 0),
            })
        for key, a in by_uid.items():
            p = existing.get(key)
            if p:
                a["name"] = a["name"] or str(p.get("name") or key)
                a["total"] = int(a["total"] or p.get("total") or 0)
            a["groups"].sort(key=lambda x: -x["count"])
            a["has_profile"] = bool(p)
            a["profile_intro"] = str(p.get("intro") or "") if p else ""
            a["profile_last_update"] = str(p.get("last_update") or "") if p else ""
            agg[key] = a
    for key, p in existing.items():
        if key in agg:
            continue
        agg[key] = {
            "uid": key, "name": str(p.get("name") or key),
            "total": int(p.get("total") or 0), "last_ts": 0, "groups": [],
            "has_profile": True, "profile_intro": str(p.get("intro") or ""),
            "profile_last_update": str(p.get("last_update") or ""),
        }
    items = list(agg.values())
    # 已有档案全部保留；没有档案的只取最活跃的一批，避免设置页下拉过长
    items.sort(key=lambda x: (0 if x.get("has_profile") else 1, -int(x.get("total") or 0),
                              str(x.get("name") or "")))
    existing_items = [x for x in items if x.get("has_profile")]
    others = [x for x in items if not x.get("has_profile")][:500]
    out = existing_items + others
    st = profiles.status()
    return {"ok": True, "items": out, "total": len(out),
            "profiles_dir": st.get("dir", ""), "profiles_dir_exists": bool(st.get("exists"))}


def _clip(s: str, n: int) -> str:
    s = str(s or "")
    return s if len(s) <= n else s[:n - 1] + "…"


def _own_text(row) -> str:
    text = str(row["text"] or "")
    mt = int(row["media_type"] or 0)
    msg_type = int(row["msg_type"] or 0)
    if msg_type in (331, 344, 100):
        return ""
    own = ""
    if text:
        try:
            own = str(parse_message_text(text).get("own") or "")
        except Exception:
            own = text
    own = re.sub(r"\s+", " ", own).strip()
    if not own:
        own = _MEDIA_PLACEHOLDER.get(mt, "")
    return own


def _fmt_ms(ms: int) -> str:
    try:
        return datetime.fromtimestamp(int(ms) / 1000).strftime("%Y-%m-%d %H:%M")
    except Exception:
        return ""


def build_material(uid: str, name: str, total: int, counts: list[dict],
                   gnames: dict, recent: list[dict], old_md: str, today: str) -> str:
    groups = [f"{gnames.get(int(c['gid']), str(c['gid']))} {int(c['cnt'] or 0)} 条"
              for c in sorted(counts, key=lambda x: -int(x.get("cnt") or 0))]
    info = [
        "【成员信息】",
        f"昵称：{name}",
        f"UID：{uid}",
        f"累计消息：{int(total or 0)}",
        "群分布：" + ("；".join(groups) if groups else "（无统计）"),
        f"更新日期：{today}",
    ]
    old = (old_md or "").strip()
    if old:
        old_part = "【现有档案】（底稿；素材没覆盖的旧事实尽量保留，矛盾处更新）\n" + _clip(old, 10000)
    else:
        old_part = "【现有档案】\n（无，请根据素材新建一份人物档案）"
    lines: list[str] = []
    budget = 16000
    used = 0
    # recent 按时间倒序传进来；从最新往旧选，最后再翻回时间正序
    for r in recent:
        own = _own_text(r)
        if not own:
            continue
        ts = _fmt_ms(int(r["created_at"] or 0))
        gname = gnames.get(int(r["gid"] or 0), str(r["gid"] or ""))
        line = f"[{ts}] [{gname}] {_clip(own, 600)}"
        if used + len(line) + 1 > budget and lines:
            break
        lines.append(line)
        used += len(line) + 1
    lines.reverse()
    messages = "【聊天记录素材】（按时间从旧到新；仅本人真实发言，引用段已剔除）\n" + (
        "\n".join(lines) if lines else "（最近没有本人发言）")
    return "\n\n".join(info) + "\n\n" + old_part + "\n\n" + messages


def normalize_markdown(raw: str, *, uid: str, name: str, total: int,
                       created: str, today: str) -> str:
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        raise ProfileAIError("AI 返回了空内容，请稍后重试。", "empty_output", 502)
    # 剥离 ```markdown ... ``` 围栏
    text = re.sub(r"^```[A-Za-z0-9_-]*\s*\n?", "", text)
    text = re.sub(r"\n?```\s*$", "", text).strip()
    lines = text.split("\n")
    # 若模型前面说了客套话，从第一个 Markdown 标题开始取
    first_h = next((i for i, ln in enumerate(lines) if ln.lstrip().startswith("# ")), -1)
    if first_h > 0:
        without = "\n".join(lines[first_h:]).strip()
        if without:
            lines = lines[first_h:]
    # 去掉原有标题与紧随其后的 > 元信息行
    if lines and lines[0].lstrip().startswith("# "):
        lines = lines[1:]
    while lines and not lines[0].strip():
        lines.pop(0)
    while lines and lines[0].lstrip().startswith(">"):
        lines = lines[1:]
        while lines and not lines[0].strip():
            lines.pop(0)
    body = "\n".join(lines).strip()
    if len(body) < 20 or not re.search(r"(?m)^##\s+\S", body):
        raise ProfileAIError(
            "AI 返回的内容不是完整的人物档案（缺少简介/分节），请检查提示词或更换模型后重试。",
            "bad_output", 502)
    safe_name = re.sub(r"[\r\n]+", " ", str(name or uid)).strip() or uid
    header = f"# {safe_name}（uid={uid}）"
    meta = (f"> 创建于 {created or today} ｜ 最后更新：{today} ｜ "
            f"累计消息：{int(total or 0):,} ｜ 持续更新中")
    return header + "\n\n" + meta + "\n\n" + body + "\n"


def _create_date(old_md: str, today: str) -> str:
    m = _CREATED_RE.search(old_md or "")
    return m.group(1) if m else today


def _update_index(pdir: Path, uid: str, name: str, today: str, total: int, created: str) -> None:
    idx = pdir / "index.json"
    if not idx.is_file():
        return
    try:
        data = json.loads(idx.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return
        ent = data.get(uid)
        entry = dict(ent) if isinstance(ent, dict) else {}
        entry.setdefault("seeded", created or today)
        entry["name"] = name
        entry["last_update"] = today
        entry["total_msgs"] = int(total or 0)
        data[uid] = entry
        tmp = idx.with_name(idx.name + f".tmp-{os.getpid()}")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, idx)
    except Exception as e:
        log.debug("update profiles index: %s", e)


def update_profile(uid, prompt: str | None = None) -> dict:
    if settings.is_demo():
        raise ProfileAIError("演示模式不调用 AI 服务。", "demo", 400)
    uid_s = _clean_uid(uid)
    uid_i = int(uid_s)
    ai = aihelper.ai_config()
    if not ai.get("configured"):
        if ai.get("key_blocked"):
            raise ProfileAIError(
                "AI 服务地址已变更，原 API Key 已停用；请先在 设置 → AI 与人物 重新填写 API Key 或勾选重新绑定后再试。",
                "ai_not_configured", 400)
        raise ProfileAIError(
            "未配置 AI 服务：请先在 设置 → AI 与人物 中填写 API Key、服务地址和模型并保存。",
            "ai_not_configured", 400)
    prompt_s = str(prompt or "").strip() or ai_settings.current_profile_prompt()
    if len(prompt_s) > 12000:
        raise ProfileAIError("人物档案提示词过长（最多 12000 字符）。", "invalid_prompt", 400)
    pdir = profiles.profiles_dir()
    path = pdir / f"{uid_s}.md"
    old_md = ""
    old_info = None
    if path.is_file():
        try:
            old_md = path.read_text(encoding="utf-8")
        except Exception:
            old_md = ""
        old_info = profiles.get_profile(uid_s)
    gids = _watched_gids()
    gnames = _group_names()
    conn = store.connect_ro()
    try:
        counts = _sender_counts(conn, gids, uid_i)
        marks = _marks(len(gids))
        if gids:
            recent = conn.execute(
                f"""SELECT gid, sender_id, sender_name, text, media_type, msg_type, created_at
                    FROM messages WHERE sender_id = ? AND gid IN ({marks})
                    ORDER BY created_at DESC, id DESC LIMIT 320""",
                (uid_i, *gids)).fetchall()
        else:
            recent = conn.execute(
                """SELECT gid, sender_id, sender_name, text, media_type, msg_type, created_at
                   FROM messages WHERE sender_id = ?
                   ORDER BY created_at DESC, id DESC LIMIT 320""",
                (uid_i,)).fetchall()
    except Exception as e:
        raise ProfileAIError("读取聊天记录失败：" + str(e)[:120], "db_error", 500) from e
    finally:
        try:
            conn.close()
        except Exception:
            pass
    total = sum(int(c["cnt"] or 0) for c in counts)
    if total <= 0:
        # 群汇总表可能滞后/缺记录：用最近查询到的行数兜底
        total = len(recent)
    latest_name = ""
    latest_ts = -1
    for r in recent:
        ts = int(r["created_at"] or 0)
        if r["sender_name"] and ts > latest_ts:
            latest_name = str(r["sender_name"]).strip()
            latest_ts = ts
    if not latest_name:
        for c in sorted(counts, key=lambda x: -int(x.get("last_ts") or 0)):
            if c.get("name"):
                latest_name = str(c["name"]).strip()
                break
    name = (latest_name or str((old_info or {}).get("name") or uid_s)).strip() or uid_s
    if not old_info and total <= 0 and not recent:
        raise ProfileAIError("在监控群的归档里没有找到这个成员（UID " + uid_s + "）的发言记录。",
                             "not_found", 404)
    today = datetime.now().strftime(DATE_FMT)
    material = build_material(uid_s, name, total, counts, gnames, recent, old_md, today)
    url = str(ai.get("base_url") or "").rstrip("/") + "/chat/completions"
    try:
        max_tokens = max(4096, min(8192, int(ai.get("max_tokens") or 2000)))
    except Exception:
        max_tokens = 4096
    body = {
        "model": ai.get("model"),
        "messages": [
            {"role": "system", "content": prompt_s},
            {"role": "user", "content": material},
        ],
        "temperature": 0.4,
        "max_tokens": max_tokens,
        "stream": False,
    }
    headers = {"Authorization": "Bearer " + str(ai.get("api_key") or ""),
               "Content-Type": "application/json"}
    try:
        resp = aihelper._post_ai(url, body, headers, timeout=(15, 240),
                                 attempts=2, proxies=aihelper._ai_proxies(ai))
    except Exception as e:
        err_resp = getattr(e, "response", None)
        status = getattr(err_resp, "status_code", None)
        detail = ""
        try:
            j = err_resp.json()
            err = j.get("error") if isinstance(j, dict) else None
            if isinstance(err, dict):
                detail = str(err.get("message") or "")
            elif isinstance(err, str):
                detail = err
        except Exception:
            detail = ""
        detail = _clip(detail, 160)
        if status in (401, 403):
            msg = f"AI 服务鉴权失败（HTTP {status}）：请检查 API Key 是否正确、是否与模型/服务地址匹配。"
        elif status == 404:
            msg = "AI 接口不存在（HTTP 404）：请检查服务地址（Base URL）和模型名称是否正确。"
        elif status == 429:
            msg = "AI 服务请求过于频繁或额度不足（HTTP 429），请稍后重试。"
        elif status and 400 <= status < 500:
            msg = f"AI 服务拒绝了请求（HTTP {status}）" + (f"：{detail}" if detail else "。")
        else:
            msg = aihelper._net_err_msg(e, "AI 请求")
        raise ProfileAIError(msg, "ai_request_failed", 502) from e
    try:
        data = resp.json()
        choice = (data.get("choices") or [{}])[0]
        msg_obj = choice.get("message") or {}
        content = msg_obj.get("content")
        if isinstance(content, list):
            content = "".join(str(x.get("text") or "") for x in content if isinstance(x, dict))
        content = str(content or "")
    except Exception as e:
        raise ProfileAIError("AI 服务返回了无法解析的数据，请检查服务地址是否为 OpenAI 兼容接口。",
                             "bad_response", 502) from e
    today = datetime.now().strftime(DATE_FMT)
    created = _create_date(old_md, today)
    md = normalize_markdown(content, uid=uid_s, name=name, total=total,
                            created=created, today=today)
    try:
        pdir.mkdir(parents=True, exist_ok=True)
        backup_name = ""
        if path.is_file():
            bdir = pdir / BACKUP_DIRNAME
            bdir.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            bp = bdir / f"{uid_s}-{stamp}.md"
            shutil.copy2(path, bp)
            backup_name = bp.name
        crlf = md.replace("\r\n", "\n").replace("\n", "\r\n")
        fd, tmp = tempfile.mkstemp(prefix=f".{uid_s}.", suffix=".tmp", dir=str(pdir))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(crlf.encode("utf-8"))
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except Exception:
            try:
                os.unlink(tmp)
            except Exception:
                pass
            raise
        profiles.invalidate()
        _update_index(pdir, uid_s, name, today, total, created)
    except ProfileAIError:
        raise
    except Exception as e:
        raise ProfileAIError("写入人物档案失败：" + str(e)[:120], "write_failed", 500) from e
    prof = profiles.get_profile(uid_s) or {}
    return {
        "ok": True,
        "uid": uid_s,
        "name": name,
        "message": f"已更新 {name} 的人物档案" + ("（旧版已备份）" if backup_name else ""),
        "backup": backup_name,
        "profile": prof,
    }
