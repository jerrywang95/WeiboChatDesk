# -*- coding: utf-8 -*-
"""本地表情收藏（工具自有，不与微博 APP 的表情收藏同步）。

设计约束（对应功能需求）：

* 只存在本机数据目录 ``<cache_root 的上级>/favorites/`` —— 演示模式用
  ``data/demo/favorites``，正式模式用 ``data/favorites``，天然隔离；
* 只接收真实可解码的 PNG / JPEG / GIF / WebP；GIF/动图**按原始字节保存**，
  不重新编码，动画不会被压成静帧；
* 内容按 SHA-256 去重；索引 ``index.json`` 用临时文件 + ``os.replace`` 原子更新；
* 服务端不接收任意路径或外部 URL；从消息收藏由 API 层只提取库内消息已经
  允许的安全媒体地址（见 backend/main.py 的 ``_read_message_image_bytes``）；
* 文件大小沿用发送图片上限（``send.MAX_IMAGE``，25MB）。
"""
from __future__ import annotations

import hashlib
import io
import json
import logging
import os
import re
import tempfile
import threading
import time
import warnings
from pathlib import Path

from . import send

log = logging.getLogger("weibochatdesk.favorites")

# Pillow format -> (保存扩展名, MIME, 前端展示名)
ALLOWED_FORMATS = {
    "PNG": (".png", "image/png", "PNG"),
    "JPEG": (".jpg", "image/jpeg", "JPEG"),
    "GIF": (".gif", "image/gif", "GIF"),
    "WEBP": (".webp", "image/webp", "WebP"),
}
_FORMAT_HINT = "PNG / JPEG / GIF / WebP"
_ID_RE = re.compile(r"^[0-9a-f]{64}$")
_BAD_NAME_CHARS = re.compile(r"[\x00-\x1f\x7f\"\\/:*?<>|]")

MAX_ITEMS = 500
MAX_PIXELS = 40_000_000          # 单帧像素上限（解压炸弹保护）
MAX_FRAMES = 500                 # 动图帧数上限（防止离谱的万帧 GIF）


class FavoritesError(Exception):
    """可直接展示给用户的收藏错误。"""

    code = "favorites_failed"


class InvalidImage(FavoritesError):
    code = "invalid_image"


class UnsupportedImage(InvalidImage):
    code = "unsupported_image"


class TooLarge(FavoritesError):
    code = "too_large"


class LimitReached(FavoritesError):
    code = "limit_reached"


class NotFound(FavoritesError):
    code = "not_found"


class StoreError(FavoritesError):
    code = "store_error"


def _sanitize_name(name: str, ext: str) -> str:
    """只留文件名本身，去掉路径与 Windows 非法字符，并强制使用真实扩展名。"""
    base = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    base = _BAD_NAME_CHARS.sub("_", base).strip().strip(" .")
    if not base:
        base = "表情"
    stem = Path(base).stem if Path(base).suffix else base
    stem = _BAD_NAME_CHARS.sub("_", stem).strip().strip(" .")
    if not stem:
        stem = "表情"
    if len(stem) > 110:
        stem = stem[:110].strip() or "表情"
    return stem + ext


def _inspect_image(data: bytes, *, max_pixels: int, max_frames: int):
    """校验并能完整解码图片，返回 (format, width, height, frames)。"""
    if not data:
        raise InvalidImage("空文件，没有可收藏的内容")
    try:
        from PIL import Image
    except Exception as e:                      # requirements.txt 已带 Pillow
        raise StoreError(f"缺少图片解码组件 Pillow：{e}")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data)) as im:
                fmt = str(im.format or "").upper()
                if fmt not in ALLOWED_FORMATS:
                    raise UnsupportedImage(f"只支持 {_FORMAT_HINT}，这个文件是 {fmt or '未知格式'}")
                w, h = int(im.size[0]), int(im.size[1])
                if w <= 0 or h <= 0:
                    raise InvalidImage("图片尺寸无效")
                if w * h > max_pixels:
                    raise InvalidImage(
                        f"图片像素过大（{w}×{h}，上限 {max_pixels // 1_000_000} MP）")
                frames = max(1, int(getattr(im, "n_frames", 1) or 1))
                if frames > max_frames:
                    raise InvalidImage(f"动图帧数过多（{frames} 帧，上限 {max_frames}）")
                if w * h * frames > max_pixels * 5:
                    raise InvalidImage("动图总像素过大，无法安全解码，请缩小图片后重试")
                # 逐帧真解码：截断/损坏的 GIF 往往文件头能开、后续帧才报错。
                for i in range(frames):
                    im.seek(i)
                    im.load()
                return fmt, w, h, frames
    except FavoritesError:
        raise
    except Exception as e:
        raise InvalidImage(f"图片无法解码（文件可能损坏，或不是真正的图片）：{e}")


def mime_for(item: dict) -> str:
    """MIME 只由已校验的 format 推导，不信任索引里可能被改坏的 mime 字段。"""
    meta = ALLOWED_FORMATS.get(str(item.get("format") or "").upper())
    return meta[1] if meta else "application/octet-stream"


def public_item(item: dict) -> dict:
    """给前端的元数据；不暴露本机路径。"""
    out = dict(item)
    out["mime"] = mime_for(item)
    out["url"] = "/api/favorites/%s/raw" % item.get("id", "")
    return out


class FavoritesStore:
    """一个数据目录一份收藏索引；多个实例指向同一目录时按进程内锁串行写。"""

    def __init__(self, root, *, max_bytes: int | None = None,
                 max_items: int = MAX_ITEMS, max_pixels: int = MAX_PIXELS,
                 max_frames: int = MAX_FRAMES):
        self.root = Path(root)
        self.index_path = self.root / "index.json"
        self.blobs = self.root / "blobs"
        self.max_bytes = int(max_bytes if max_bytes is not None else send.MAX_IMAGE)
        self.max_items = int(max_items)
        self.max_pixels = int(max_pixels)
        self.max_frames = int(max_frames)
        self._lock = threading.RLock()

    # ── 持久化 ──────────────────────────────────────────────

    def _atomic_write(self, path: Path, data: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=path.name + ".tmp-", dir=str(path.parent))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    def _load(self) -> dict:
        if not self.index_path.is_file():
            return {"version": 1, "items": []}
        try:
            doc = json.loads(self.index_path.read_text(encoding="utf-8"))
            items = doc.get("items") if isinstance(doc, dict) else None
            if not isinstance(items, list):
                raise ValueError("items 不是数组")
        except Exception as e:
            # 索引损坏：备份一份再从空索引继续。绝不能静默丢掉唯一的一份索引。
            backup = self.index_path.with_name(
                "index.json.corrupt-%d" % int(time.time()))
            try:
                os.replace(self.index_path, backup)
                log.warning("本地收藏索引损坏，已备份到 %s：%s", backup.name, e)
            except Exception as be:
                # 备份失败时绝不能退回空索引：后续 add/delete 的 _save 会用空索引
                # 覆盖掉唯一一份原数据。这里直接失败，保住原文件等人工处理。
                log.error("本地收藏索引损坏且无法备份，拒绝继续：%s", be)
                raise StoreError(
                    "本地收藏索引损坏且无法备份；为避免覆盖原数据已停止写入，"
                    "请检查 data/favorites 目录权限")
            return {"version": 1, "items": []}
        clean = []
        seen = set()
        for it in items:
            if not isinstance(it, dict):
                continue
            fid = str(it.get("id") or "")
            fmt = str(it.get("format") or "").upper()
            if not _ID_RE.fullmatch(fid) or fmt not in ALLOWED_FORMATS or fid in seen:
                continue
            seen.add(fid)
            it = dict(it)
            it["format"] = fmt
            clean.append(it)
        return {"version": 1, "items": clean}

    def _save(self, doc: dict) -> None:
        raw = json.dumps(doc, ensure_ascii=False, indent=2).encode("utf-8")
        self._atomic_write(self.index_path, raw)

    def _blob_path(self, item: dict) -> Path:
        fmt = str(item.get("format") or "").upper()
        try:
            ext = ALLOWED_FORMATS[fmt][0]
        except KeyError:
            raise StoreError("收藏索引里的图片格式无效")
        fid = str(item.get("id") or "")
        if not _ID_RE.fullmatch(fid):
            raise StoreError("收藏索引里的图片 ID 无效")
        return self.blobs / (fid + ext)

    # ── 查询 ────────────────────────────────────────────────

    def list_items(self) -> list[dict]:
        with self._lock:
            doc = self._load()
            out = []
            for it in doc["items"]:
                try:
                    if self._blob_path(it).is_file():
                        out.append(public_item(it))
                except FavoritesError:
                    continue
            return out

    def resolve(self, fid: str) -> tuple[dict, Path]:
        """按 ID 找条目与文件；不使用任何客户端给的路径。"""
        fid = str(fid or "")
        if not _ID_RE.fullmatch(fid):
            raise NotFound("收藏不存在或已删除")
        with self._lock:
            doc = self._load()
            for it in doc["items"]:
                if str(it.get("id")) == fid:
                    p = self._blob_path(it)
                    if not p.is_file():
                        raise NotFound("收藏文件已被移动或删除")
                    return public_item(it), p
        raise NotFound("收藏不存在或已删除")

    # ── 写入 ────────────────────────────────────────────────

    def add_bytes(self, data: bytes, name: str = "", source: str = "upload"):
        """校验 + 去重 + 落盘 + 原子更新索引，返回 (item, duplicate)。"""
        data = bytes(data or b"")
        if len(data) > self.max_bytes:
            raise TooLarge(
                f"收藏图片不能超过 {self.max_bytes // (1024 * 1024)}MB"
                f"（这个 {len(data) / 1048576:.1f}MB）")
        fmt, w, h, frames = _inspect_image(
            data, max_pixels=self.max_pixels, max_frames=self.max_frames)
        ext, mime, _label = ALLOWED_FORMATS[fmt]
        fid = hashlib.sha256(data).hexdigest()
        display = _sanitize_name(name, ext)
        src = source if source in ("upload", "message") else "upload"
        try:
            with self._lock:
                doc = self._load()
                for it in doc["items"]:
                    if str(it.get("id")) == fid:
                        p = self._blob_path(it)
                        if not p.is_file():
                            # 索引在但文件丢了：用这次的数据补回，仍算同一收藏。
                            self._atomic_write(p, data)
                        return public_item(it), True
                if len(doc["items"]) >= self.max_items:
                    raise LimitReached(f"本地收藏最多 {self.max_items} 个，请先删除一些")
                blob = self.blobs / (fid + ext)
                if not blob.is_file():
                    self._atomic_write(blob, data)
                item = {
                    "id": fid,
                    "name": display,
                    "format": fmt,
                    "mime": mime,
                    "size": len(data),
                    "width": w,
                    "height": h,
                    "frames": frames,
                    "animated": frames > 1,
                    "source": src,
                    "created_at": int(time.time() * 1000),
                }
                doc["items"].insert(0, item)
                self._save(doc)
                return public_item(item), False
        except FavoritesError:
            raise
        except Exception as e:
            log.warning("保存本地收藏失败: %s", e)
            raise StoreError("保存本地收藏失败：请检查 data/favorites 目录的读写权限")

    def delete(self, fid: str) -> dict:
        fid = str(fid or "")
        if not _ID_RE.fullmatch(fid):
            raise NotFound("收藏不存在或已删除")
        try:
            with self._lock:
                doc = self._load()
                found = None
                keep = []
                for it in doc["items"]:
                    if str(it.get("id")) == fid and found is None:
                        found = it
                    else:
                        keep.append(it)
                if found is None:
                    raise NotFound("收藏不存在或已删除")
                blob = self._blob_path(found)
                doc["items"] = keep
                self._save(doc)
                try:
                    blob.unlink(missing_ok=True)
                except OSError as e:
                    # 索引已经删掉，孤立的 blob 不会再被展示；只记日志，不把删除报成失败。
                    log.warning("删除收藏文件失败（索引已删除）: %s", e)
                return public_item(found)
        except FavoritesError:
            raise
        except Exception as e:
            log.warning("删除本地收藏失败: %s", e)
            raise StoreError("删除本地收藏失败：请检查 data/favorites 目录的读写权限")
