# -*- coding: utf-8 -*-
"""config.json 的安全读取 / 原子写入（共享实现）。

首次配置向导和网页「监控群设置」共用同一套写入能力：

  * 只改调用方指定的字段（当前是 watched_gids），其余字段原样保留；
  * 同目录临时文件 + os.replace，失败不会留下半截配置；
  * 进程内串行锁 + 基于文件字节 SHA-256 的乐观冲突检查：对话框打开后
    有人手改了配置、或另一个客户端先保存，就拒绝覆盖；
  * 不创建不存在的配置文件、不补默认值 —— 保存前必须已有一份可解析的配置。

错误统一抛 ConfigStoreError，message 不含本机路径。
"""
from __future__ import annotations

import hashlib
import json
import os
import tempfile
import threading
from pathlib import Path

_native = None


class ConfigStoreError(Exception):
    """配置读取/写入失败；code 供接口层映射为稳定错误码。"""

    def __init__(self, code: str, message: str, status: int = 409):
        super().__init__(message)
        self.code = code
        self.status = int(status)


_WRITE_LOCK = threading.Lock()

# 浏览器 JS 的 Number 只能精确表示到这个值；保存请求超过它就必须拒绝，
# 否则前后端看到的群号会悄悄变成另一个数。
MAX_SAFE_GID = 2 ** 53 - 1


class Snapshot:
    """一份已解析的配置快照。revision 是原始文件字节的 SHA-256。"""

    __slots__ = ("data", "revision", "watched", "exists")

    def __init__(self, data: dict, revision: str, watched: list[int], exists: bool = True):
        self.data = data
        self.revision = revision
        self.watched = watched
        self.exists = exists


def normalize_gid_list(value, *, allow_empty: bool = True) -> list[int]:
    """校验并规范化保存请求的群号列表：只接受正整数、去重、保留首次出现顺序。

    bool 是 int 的子类，必须单独排除；float/字符串等一律拒绝（保存接口比
    读取配置严格：前端只应提交 JSON 整数）。同时拒绝超出 JS 安全整数范围
    的群号，避免浏览器端精度丢失后写进另一个群。
    """
    if not isinstance(value, list):
        raise ValueError("gids 必须是数组")
    out: list[int] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int):
            raise ValueError("群号必须是整数")
        if item <= 0:
            raise ValueError("群号必须是正整数")
        if item > MAX_SAFE_GID:
            raise ValueError("群号超出浏览器可安全表示的范围")
        if item not in out:
            out.append(item)
    if not out and not allow_empty:
        raise ValueError("至少选择一个群")
    return out


def normalize_config_gid_list(value) -> list[int]:
    """读取现有 config.json 时兼容历史格式：整数或十进制字符串群号。

    旧版加载逻辑是 `[int(g) for g in watched_gids]`，所以像 ``"1001"``
    这样的字符串一直被接受。这里只放宽读取侧（正整数 / ASCII 十进制），
    保存请求仍走 normalize_gid_list 的严格整数校验。
    """
    if value is None:
        return []
    if not isinstance(value, list):
        raise ValueError("watched_gids 必须是数组")
    out: list[int] = []
    for item in value:
        if isinstance(item, bool):
            raise ValueError("群号必须是正整数")
        if isinstance(item, int):
            gid = item
        elif isinstance(item, str):
            s = item.strip()
            if not s or not s.isascii() or not s.isdigit():
                raise ValueError("群号必须是十进制数字")
            gid = int(s)
        else:
            raise ValueError("群号必须是整数或十进制字符串")
        if gid <= 0:
            raise ValueError("群号必须是正整数")
        if gid not in out:
            out.append(gid)
    return out


def atomic_write_json(path: Path, data: dict, *, watched_revision=None) -> None:
    """同目录临时文件 + os.replace：失败不会留下半截配置。"""
    if _native is not None and watched_revision is not None:
        try:
            _native.save_groups(path, data["watched_gids"], watched_revision)
        except RuntimeError as e:
            if str(e) == "conflict":
                raise ConfigStoreError("conflict", "配置已变更，请重新加载后再保存。") from e
            if str(e) == "write_verify":
                raise ConfigStoreError("write_verify", "写入后校验失败，请检查目录写权限。", 500) from e
            raise
        return
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".config-", suffix=".json", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except Exception:
            pass
        raise


def read_snapshot(path: Path) -> Snapshot:
    """读取并解析配置文件。缺文件/损坏/字段类型非法都抛 ConfigStoreError。"""
    path = Path(path)
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        raise ConfigStoreError(
            "config_missing",
            "config.json 不存在或尚未完成首次配置，请先运行 setup.bat。")
    except OSError:
        raise ConfigStoreError(
            "config_unreadable",
            "config.json 无法读取，请检查文件权限后重试。")
    try:
        text = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ConfigStoreError(
            "config_corrupt",
            "config.json 不是 UTF-8 文本（可能已损坏），为避免覆盖已停止操作。")
    try:
        data = json.loads(text)
    except Exception:
        raise ConfigStoreError(
            "config_corrupt",
            "config.json 不是有效 JSON（可能已损坏），为避免覆盖已停止操作。")
    if not isinstance(data, dict):
        raise ConfigStoreError(
            "config_corrupt",
            "config.json 的顶层不是对象，为避免覆盖已停止操作。")
    watched_raw = data.get("watched_gids")
    if watched_raw is None:
        watched_raw = []
    try:
        watched = normalize_config_gid_list(watched_raw)
    except ValueError:
        raise ConfigStoreError(
            "config_invalid",
            "config.json 里的 watched_gids 不是有效的群号列表，请先修正该文件。")
    return Snapshot(data, hashlib.sha256(raw).hexdigest(), watched, True)


def write_watched_gids(path: Path, gids, base_revision: str) -> dict:
    """原子保存 watched_gids；只修改这一个字段，返回写入结果。

    base_revision 必须是读取时拿到的 revision。两者不一致说明配置在对话框
    打开后被其他客户端或手工修改过，拒绝覆盖（409 conflict）。
    """
    try:
        clean = normalize_gid_list(gids, allow_empty=False)
    except ValueError as e:
        raise ConfigStoreError("invalid_gids", str(e), 400)
    if not isinstance(base_revision, str) or not base_revision.strip():
        raise ConfigStoreError("stale", "缺少配置版本，请重新加载后再保存。")

    with _WRITE_LOCK:
        snap = read_snapshot(path)
        if snap.revision != base_revision.strip():
            raise ConfigStoreError(
                "conflict",
                "配置文件已被其他窗口或手动修改，请重新加载后再保存。")
        if snap.watched == clean:
            return {"written": False, "revision": snap.revision, "pending": clean}
        data = dict(snap.data)
        data["watched_gids"] = clean
        try:
            atomic_write_json(Path(path), data, watched_revision=snap.revision)
        except ConfigStoreError:
            raise
        except Exception:
            raise ConfigStoreError(
                "write_failed",
                "config.json 写入失败（目录权限/磁盘问题），配置未改变。", 500)
        try:
            after = read_snapshot(path)
        except ConfigStoreError:
            raise ConfigStoreError(
                "write_verify",
                "配置写入后回读校验失败，请检查目录写权限。", 500)
        if after.watched != clean:
            raise ConfigStoreError(
                "write_verify",
                "配置写入后回读校验失败，请检查目录写权限。", 500)
        return {"written": True, "revision": after.revision, "pending": clean}
