# -*- coding: utf-8 -*-
"""版本信息与版本比较。

分享包根目录的 ``version.json`` 由 ``scripts/make_release.py`` 在打包时写入，
内容来自发布标签（例如 ``v0.2.0`` → ``0.2.0``）和当时的提交号。

源码目录没有这个文件，按开发版处理：不参与升级比较，也不会被当成可发布版本。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VERSION_FILE = ROOT / "version.json"
DEV_VERSION = "0.0.0-dev"

_SEMVER = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.\-]+))?$")


def _pre_key(pre: str | None):
    """正式版大于任何预发布版；预发布标识按 semver 逐段比较。"""
    if not pre:
        return (1,)
    parts = []
    for part in pre.split("."):
        if part.isdigit():
            parts.append((0, int(part), ""))
        else:
            parts.append((1, 0, part))
    return (0, tuple(parts))


def parse(text: str | None):
    """``v0.2.0`` / ``0.2.0`` / ``v0.3.0-beta.2`` → 可比较的键；无法识别返回 None。"""
    m = _SEMVER.match(str(text or "").strip())
    if not m:
        return None
    major, minor, patch = (int(m.group(i)) for i in (1, 2, 3))
    return (major, minor, patch, _pre_key(m.group(4)))


def compare(a: str | None, b: str | None):
    """a>b 返回 1，相等 0，a<b 返回 -1；任一无法识别返回 None。"""
    ka, kb = parse(a), parse(b)
    if ka is None or kb is None:
        return None
    return (ka > kb) - (ka < kb)


def normalize(text: str | None) -> str:
    """``v0.2.0`` → ``0.2.0``；其余原样（去空白）。"""
    raw = str(text or "").strip()
    return raw[1:] if raw[:1] in ("v", "V") else raw


def info(root: str | Path | None = None) -> dict:
    """当前安装的版本信息；没有 version.json 时返回开发版标记。"""
    path = Path(root) / "version.json" if root else VERSION_FILE
    data: dict = {}
    try:
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
    except Exception:
        data = {}
    version = normalize(data.get("version"))
    if parse(version) is None:
        return {"version": DEV_VERSION, "tag": "", "commit": "",
                "built_at": "", "source": "dev"}
    return {
        "version": version,
        "tag": str(data.get("tag") or ""),
        "commit": str(data.get("commit") or ""),
        "built_at": str(data.get("built_at") or ""),
        "source": str(data.get("source") or "release"),
    }


def current() -> str:
    return info()["version"]
