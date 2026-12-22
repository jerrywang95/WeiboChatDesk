# -*- coding: utf-8 -*-
"""AI 服务配置与人物档案提示词的读取 / 保存。

设置面板（设置 → AI 与人物）通过这里读写 config.json 的 ai 段：
  * API Key 只保存在本机 config.json；GET 只返回是否已配置和打码提示，不回传明文。
  * 保存时只改调用方给出的字段，保留 ai 段里其他未知配置。
  * 写入成功后同步更新进程内 settings 缓存，AI 解读 / 人物档案立刻生效，无需重启。
"""
from __future__ import annotations

import logging
import os
from pathlib import Path

from . import aihelper, config_store, profiles, settings

log = logging.getLogger("weibochatdesk.ai_settings")

DEFAULT_PROFILE_PROMPT = """你是一位严谨的群聊人物档案编辑。请根据【现有档案】和【聊天记录素材】，更新这位群成员的人物小传（人物档案）。

只输出 Markdown 正文，不要代码块围栏，不要任何解释或前后缀。必须严格按以下格式：

# 昵称（uid=UID）

> 创建于 YYYY-MM-DD ｜ 最后更新：YYYY-MM-DD ｜ 累计消息：N ｜ 持续更新中

**简介**：一句话说清“是谁 + 最鲜明特征”。

## 档案卡
- key：value（坐标 / 职业 / 爱好 / 家庭 / 性格 / 群内角色等；沿用已有档案的 key，不要造同义词）

## 特征
- 说话风格 / 性格 / 固定梗 / 群内角色

## 时间线
- **YYYY-MM-DD**：事件（只写素材里有明确依据的事件；同日多条合并）

## 修正记录
- 旧判断 → 实情（依据）（没有可留空）

## 经典台词
- 「逐字原话」（只能摘录素材里本人说的话，不能改写或编造）

要求：
- 现有档案是底稿：素材没有提到的旧事实不要凭空删除；与素材矛盾时才更新，并把旧判断写进「修正记录」。
- 只能依据给出的素材和现有档案，严禁编造身份、地点、数字、关系；不确定就不写，或注明“未证实”。
- 群聊引用里「@某人: …」横杠之前的话是被引用者说的，不是本人自述；只能采用本人真正发的内容。
- 素材只是最近发言节选，可能不完整；累计消息、昵称、UID 以【成员信息】为准。
- 人名、群名、日期保持素材里的写法；语言简洁、信息密度高，档案卡 4~10 条，经典台词 2~6 条。"""


class AISettingsError(Exception):
    def __init__(self, message: str, code: str = "ai_settings_error", status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = int(status)


def _env_truthy(v: str) -> bool:
    return str(v or "").strip().lower() in ("1", "true", "yes", "on")


def _file_key(api_key_file: str, env_name: str) -> str:
    if not api_key_file:
        return ""
    try:
        for line in Path(api_key_file).read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, _, v = line.partition("=")
            if env_name and k.strip() == env_name:
                val = v.strip().strip('"').strip("'")
                if val:
                    return val
    except Exception:
        pass
    return ""


def _mask(secret: str) -> str:
    s = str(secret or "").strip()
    if not s:
        return ""
    if len(s) <= 8:
        return "已配置（" + ("•" * len(s)) + "）"
    return s[:3] + "…" + s[-4:]


def _resolved_key_info(raw_ai: dict, field: str, env_name: str) -> tuple[str, str]:
    """返回 (实际生效的 key, 来源 config/env/file/none)。"""
    literal = str(raw_ai.get(field) or "").strip()
    if literal:
        return literal, "config"
    env = (os.environ.get(env_name) or "").strip() if env_name else ""
    if env:
        return env, "env"
    fkey = _file_key(str(raw_ai.get("api_key_file") or "").strip(), env_name)
    if fkey:
        return fkey, "file"
    return "", "none"


def _read_raw() -> dict:
    cfg = settings.get()
    ai = cfg.get("ai")
    return dict(ai) if isinstance(ai, dict) else {}


def current_profile_prompt() -> str:
    saved = str(_read_raw().get("profile_prompt") or "").strip()
    return saved or DEFAULT_PROFILE_PROMPT


def info() -> dict:
    ai = aihelper.ai_config()
    raw = _read_raw()
    demo = settings.is_demo()
    try:
        snap = config_store.read_snapshot(settings.config_path())
        revision = snap.revision
        can_edit = not demo
    except config_store.ConfigStoreError as e:
        revision = ""
        can_edit = False
        cfg_err = str(e)
    else:
        cfg_err = ""
    resolved = str(ai.get("api_key") or "")
    source = str(ai.get("api_key_source") or "none")
    tkey = str(ai.get("tavily_key") or "")
    tsource = str(ai.get("tavily_source") or "none")
    prompt_saved = str(raw.get("profile_prompt") or "").strip()
    psta = profiles.status()
    try:
        pcount = len(profiles.list_profiles())
    except Exception:
        pcount = 0
    return {
        "ok": True,
        "demo": demo,
        "can_edit": can_edit,
        "revision": revision,
        "message": cfg_err,
        "configured": bool(ai.get("configured")),
        "enabled": ai.get("enabled", True) is not False,
        "base_url": str(ai.get("base_url") or ""),
        "model": str(ai.get("model") or ""),
        "api_key_configured": bool(resolved),
        "api_key_hint": _mask(resolved),
        "api_key_source": source,
        "key_blocked": bool(ai.get("key_blocked")),
        "key_blocked_reason": str(ai.get("key_blocked_reason") or ""),
        "base_origin": str(ai.get("base_origin") or ""),
        "key_origin": str(ai.get("key_origin") or ""),
        "api_key_origin": str(ai.get("key_origin") or ""),
        "tavily_configured": bool(tkey),
        "tavily_hint": _mask(tkey),
        "tavily_source": tsource,
        "http_proxy": str(raw.get("http_proxy") or ""),
        "max_tokens": int(ai.get("max_tokens") or 2000),
        "profile_prompt": prompt_saved or DEFAULT_PROFILE_PROMPT,
        "profile_prompt_is_default": not bool(prompt_saved),
        "default_profile_prompt": DEFAULT_PROFILE_PROMPT,
        "profiles_dir": psta.get("dir", ""),
        "profiles_dir_exists": bool(psta.get("exists")),
        "profiles_count": pcount,
    }


def _clean_text(value, label: str, max_len: int, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise AISettingsError(f"{label}必须是文本。", "invalid_config", 400)
    s = value.strip()
    if not allow_empty and not s:
        raise AISettingsError(f"{label}不能为空。", "invalid_config", 400)
    if len(s) > max_len:
        raise AISettingsError(f"{label}过长（最多 {max_len} 个字符）。", "invalid_config", 400)
    if "\x00" in s or "\r" in s:
        raise AISettingsError(f"{label}不能包含换行或控制字符。", "invalid_config", 400)
    return s


def _clean_secret(value, label: str) -> str:
    if not isinstance(value, str):
        raise AISettingsError(f"{label}必须是文本。", "invalid_config", 400)
    s = value.strip()
    if not s:
        return ""
    if len(s) > 4096:
        raise AISettingsError(f"{label}过长。", "invalid_config", 400)
    if any(ord(ch) < 32 or ch.isspace() for ch in s):
        raise AISettingsError(f"{label}不能包含空白或换行。", "invalid_config", 400)
    return s


def _validate_url(value, label: str, *, required: bool) -> str:
    s = _clean_text(value, label, 500, allow_empty=not required)
    if not s:
        return ""
    low = s.lower()
    if not (low.startswith("http://") or low.startswith("https://")):
        raise AISettingsError(f"{label}必须以 http:// 或 https:// 开头。", "invalid_config", 400)
    if any(ch.isspace() for ch in s) or "\n" in s:
        raise AISettingsError(f"{label}不能包含空白或换行。", "invalid_config", 400)
    return s.rstrip("/") if label == "服务地址（Base URL）" else s


def save_fields(body, *, base_revision: str = "", internal: bool = False) -> dict:
    if not isinstance(body, dict):
        raise AISettingsError("请求体必须是 JSON 对象。", "bad_request", 400)
    if settings.is_demo() and not internal:
        raise AISettingsError("演示模式不修改 AI 配置。", "demo", 400)
    path = settings.config_path()
    with config_store._WRITE_LOCK:
        try:
            snap = config_store.read_snapshot(path)
        except config_store.ConfigStoreError as e:
            raise AISettingsError(str(e), e.code, e.status) from e
        if base_revision and base_revision.strip() != snap.revision:
            raise AISettingsError("配置文件已被其他窗口或手动修改，请重新加载后再保存。", "conflict", 409)
        data = dict(snap.data)
        existing_raw = data.get("ai")
        existing = dict(existing_raw) if isinstance(existing_raw, dict) else {}
        ai = dict(existing)
        changed = False

        default_base = (settings.DEFAULTS.get("ai") or {}).get("base_url") or "https://api.deepseek.com/v1"
        old_base = str(existing.get("base_url") or default_base).strip().rstrip("/")
        old_origin = aihelper.url_origin(old_base)
        old_bound_present = "api_key_origin" in existing
        old_bound = existing.get("api_key_origin") if old_bound_present else None
        new_key = ""
        clear_key = False
        rebind_key = False
        base_touched = False
        new_base = old_base

        if "enabled" in body:
            if not isinstance(body["enabled"], bool):
                raise AISettingsError("启用开关必须是布尔值。", "invalid_config", 400)
            ai["enabled"] = body["enabled"]
            changed = True
        if "base_url" in body:
            raw_url = body["base_url"]
            if not isinstance(raw_url, str):
                raise AISettingsError("服务地址（Base URL）必须是文本。", "invalid_config", 400)
            try:
                new_base = aihelper.validate_base_url(raw_url)
            except ValueError as e:
                raise AISettingsError(str(e), "invalid_config", 400) from e
            ai["base_url"] = new_base
            base_touched = True
            changed = True
        if "model" in body:
            ai["model"] = _clean_text(body["model"], "模型名称", 200)
            changed = True
        if "api_key" in body:
            val = _clean_secret(body["api_key"], "API Key")
            if val:
                new_key = val
        if body.get("clear_api_key") is True:
            clear_key = True
        elif body.get("clear_api_key") is not None:
            raise AISettingsError("clear_api_key 必须是布尔值。", "invalid_config", 400)
        if "rebind_key" in body:
            if not isinstance(body["rebind_key"], bool):
                raise AISettingsError("rebind_key 必须是布尔值。", "invalid_config", 400)
            rebind_key = bool(body["rebind_key"])
        if new_key and clear_key:
            raise AISettingsError("不能同时填写新的 API Key 并清除密钥。", "invalid_config", 400)
        if "tavily_api_key" in body:
            val = _clean_secret(body["tavily_api_key"], "Tavily API Key")
            if val:
                ai["tavily_api_key"] = val
                changed = True
        if body.get("clear_tavily_key") is True:
            if ai.get("tavily_api_key"):
                ai["tavily_api_key"] = ""
                changed = True
        if "http_proxy" in body:
            raw = body["http_proxy"]
            if raw is None:
                raw = ""
            s = _clean_text(raw, "AI 代理地址", 500, allow_empty=True)
            if s and not (s.lower().startswith("http://") or s.lower().startswith("https://")
                          or s.lower().startswith("socks5://")):
                raise AISettingsError("AI 代理地址需以 http://、https:// 或 socks5:// 开头。", "invalid_config", 400)
            ai["http_proxy"] = s
            changed = True
        if "max_tokens" in body:
            raw = body["max_tokens"]
            if isinstance(raw, bool) or not isinstance(raw, int):
                raise AISettingsError("最大回复长度必须是整数。", "invalid_config", 400)
            if raw < 100 or raw > 32000:
                raise AISettingsError("最大回复长度需在 100–32000 之间。", "invalid_config", 400)
            ai["max_tokens"] = raw
            changed = True
        if body.get("reset_profile_prompt") is True:
            if ai.pop("profile_prompt", None) is not None:
                changed = True
        elif "profile_prompt" in body:
            raw = body["profile_prompt"]
            if not isinstance(raw, str):
                raise AISettingsError("人物档案提示词必须是文本。", "invalid_config", 400)
            p = raw.strip()
            if not p:
                raise AISettingsError("人物档案提示词不能为空；想恢复默认请点「恢复默认提示词」。", "invalid_config", 400)
            if len(p) > 12000:
                raise AISettingsError("人物档案提示词过长（最多 12000 字符）。", "invalid_config", 400)
            if ai.get("profile_prompt") != p:
                ai["profile_prompt"] = p
                changed = True

        # 密钥与服务来源（scheme + host + 有效端口）绑定：
        # 仅修改模型/路径且来源相同 -> 保留密钥；来源变化 -> 停用所有旧来源（config/env/file），
        # 必须重新填写 Key 或显式传 rebind_key=True 才能沿用。
        new_origin = aihelper.url_origin(new_base)
        if new_key:
            if not new_origin:
                raise AISettingsError("服务地址（Base URL）格式无效，无法绑定 API Key。", "invalid_config", 400)
            if ai.get("api_key") != new_key:
                ai["api_key"] = new_key
                changed = True
            if ai.get("api_key_origin") != new_origin:
                ai["api_key_origin"] = new_origin
                changed = True
        elif clear_key:
            if ai.get("api_key"):
                ai["api_key"] = ""
                changed = True
            if ai.get("api_key_origin") != "":
                ai["api_key_origin"] = ""
                changed = True
        elif rebind_key:
            if not new_origin:
                raise AISettingsError("服务地址（Base URL）格式无效，无法重新绑定 API Key。", "invalid_config", 400)
            if ai.get("api_key_origin") != new_origin:
                ai["api_key_origin"] = new_origin
                changed = True
        else:
            same_origin = bool(old_origin and new_origin and old_origin == new_origin)
            if old_bound_present:
                bound_ok = isinstance(old_bound, str) and bool(old_bound) and old_bound == new_origin
                origin_ok = bound_ok and same_origin
            else:
                origin_ok = same_origin
            if not origin_ok:
                if ai.get("api_key"):
                    ai["api_key"] = ""
                    changed = True
                if ai.get("api_key_origin") != "":
                    ai["api_key_origin"] = ""
                    changed = True
            elif base_touched and not old_bound_present:
                if ai.get("api_key_origin") != new_origin:
                    ai["api_key_origin"] = new_origin
                    changed = True

        if not changed:
            return dict(info(), ok=True, saved=False)
        data["ai"] = ai
        try:
            config_store.atomic_write_json(path, data)
            after = config_store.read_snapshot(path)
        except Exception as e:
            raise AISettingsError("AI 配置写入失败（目录权限/磁盘问题），配置未改变。", "write_failed", 500) from e
        # 同步进程内缓存，让 aihelper.ai_config()/人物档案立刻读到新值（无需重启）
        try:
            cfg = settings.get()
            cfg["ai"] = dict(ai)
        except Exception:
            log.exception("refresh runtime ai config failed")
        out = dict(info())
        out.update({"ok": True, "saved": True, "revision": after.revision})
        return out
