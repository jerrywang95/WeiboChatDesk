# -*- coding: utf-8 -*-
"""表情包库（工具自有）：远端 pid 表情 + 本机自定义表情。

与 ``favorites.py`` 的分工：

* ``favorites`` = 图片收藏（保存原图字节，按普通图片 ``media_type=1`` 发送）；
* ``stickers`` = 表情包（优先保存微博图片 ``pid``，按动画表情 ``media_type=15`` 发送）。

表情包条目有两种形态：

1. **远端**（``pid`` 非空）：从群聊消息里收藏/复用的表情。只存 pid + 预览 URL，
   不下载文件、不占磁盘；发送时直接带 ``pids``，不用重新上传。
2. **本机**（``blob`` 非空、``pid`` 可能为空）：用户上传的自定义图/GIF。第一次发送
   时通过图床接口换成 pid（见 ``send.upload_sticker_pid``），成功后写回 ``pid``，
   之后就走远端复用路径。

安全约束：

* 索引里只接受微博图床（``*.sinaimg.cn``）的预览 URL，绝不接受前端给的任意 URL；
* 本机文件按 SHA-256 去重，blob 文件名只允许 ``<sha256>.<ext>``，不接受路径；
* 写入走临时文件 + ``os.replace``，索引损坏时备份而不是静默清空。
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
from urllib.parse import quote as _urlquote
from urllib.parse import urlparse

from . import send

log = logging.getLogger("weibochatdesk.stickers")

# Pillow format -> (扩展名, MIME, 展示名)
ALLOWED_FORMATS = {
    "PNG": (".png", "image/png", "PNG"),
    "JPEG": (".jpg", "image/jpeg", "JPEG"),
    "GIF": (".gif", "image/gif", "GIF"),
    "WEBP": (".webp", "image/webp", "WebP"),
}
_FORMAT_HINT = "PNG / JPEG / GIF / WebP"

# 远端条目 id = 微博图片 pid；本机条目 id = sha256。两者都是字母数字。
_ID_RE = re.compile(r"^[0-9A-Za-z]{16,80}$")
_PID_RE = re.compile(r"^[0-9A-Za-z]{16,80}$")
_BLOB_RE = re.compile(r"^[0-9a-f]{64}\.[a-z0-9]{2,5}$")
_SAFE_URL_HOST_SUFFIX = ".sinaimg.cn"

MAX_ITEMS = 500
MAX_BYTES = getattr(send, "MAX_STICKER", 10 * 1024 * 1024)
MAX_PIXELS = 40_000_000
MAX_FRAMES = 500


class StickerError(Exception):
    """可直接展示给用户的收藏错误。"""

    code = "sticker_failed"


class InvalidSticker(StickerError):
    code = "invalid_sticker"


class UnsupportedSticker(InvalidSticker):
    code = "unsupported_sticker"


class TooLarge(StickerError):
    code = "too_large"


class LimitReached(StickerError):
    code = "limit_reached"


class NotFound(StickerError):
    code = "not_found"


class StoreError(StickerError):
    code = "store_error"


def _sanitize_name(name: str, ext: str) -> str:
    base = str(name or "").replace("\\", "/").rsplit("/", 1)[-1]
    base = re.sub(r"[\x00-\x1f\x7f\"\\/:*?<>|]", "_", base).strip().strip(" .")
    stem = Path(base).stem if Path(base).suffix else base
    stem = re.sub(r"[\x00-\x1f\x7f\"\\/:*?<>|]", "_", stem).strip().strip(" .")
    if not stem:
        stem = "表情"
    if len(stem) > 110:
        stem = stem[:110].strip() or "表情"
    return stem + ext


def _inspect_image(data: bytes, *, max_pixels: int = MAX_PIXELS,
                   max_frames: int = MAX_FRAMES):
    """校验并完整解码图片，返回 (format, width, height, frames)。"""
    if not data:
        raise InvalidSticker("空文件，没有可收藏的内容")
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
                    raise UnsupportedSticker(
                        f"只支持 {_FORMAT_HINT}，这个文件是 {fmt or '未知格式'}")
                w, h = int(im.size[0]), int(im.size[1])
                if w <= 0 or h <= 0:
                    raise InvalidSticker("图片尺寸无效")
                if w * h > max_pixels:
                    raise InvalidSticker(
                        f"图片像素过大（{w}×{h}，上限 {max_pixels // 1_000_000} MP）")
                frames = max(1, int(getattr(im, "n_frames", 1) or 1))
                if frames > max_frames:
                    raise InvalidSticker(f"动图帧数过多（{frames} 帧，上限 {max_frames}）")
                if w * h * frames > max_pixels * 5:
                    raise InvalidSticker("动图总像素过大，无法安全解码，请缩小图片后重试")
                for i in range(frames):
                    im.seek(i)
                    im.load()
                return fmt, w, h, frames
    except StickerError:
        raise
    except Exception as e:
        raise InvalidSticker(f"图片无法解码（文件可能损坏，或不是真正的图片）：{e}")


def _valid_pid(pid: str) -> bool:
    return bool(_PID_RE.fullmatch(str(pid or "")))


def _valid_sinaimg_url(url: str) -> bool:
    """只允许微博图床的 http(s) 直链，防止索引被改成任意地址。"""
    try:
        p = urlparse(str(url or ""))
        host = (p.hostname or "").lower()
        if p.scheme not in ("http", "https"):
            return False
        return host == "sinaimg.cn" or host.endswith(_SAFE_URL_HOST_SUFFIX)
    except Exception:
        return False


def _normalize_urls(pid: str, preview_url: str, original_url: str,
                    fmt: str) -> tuple[str, str, str]:
    """补齐/校验预览与原图 URL，返回 (format, preview, original)。"""
    fmt = str(fmt or "").upper()
    if fmt not in ALLOWED_FORMATS:
        fmt = "GIF" if str(preview_url or original_url).lower().endswith(".gif") else "JPEG"
    ext = ".gif" if fmt == "GIF" else ".jpg"
    preview = str(preview_url or "").strip()
    original = str(original_url or "").strip()
    if preview and not _valid_sinaimg_url(preview):
        preview = ""
    if original and not _valid_sinaimg_url(original):
        original = ""
    if not original and _valid_pid(pid):
        original = f"https://wx1.sinaimg.cn/large/{pid}{ext}"
    if not preview and _valid_pid(pid):
        preview = f"https://wx1.sinaimg.cn/orj100/{pid}{ext}"
    return fmt, preview, original


def mime_for(item: dict) -> str:
    meta = ALLOWED_FORMATS.get(str(item.get("format") or "").upper())
    return meta[1] if meta else "application/octet-stream"


def public_item(item: dict, blob_path: Path | None = None) -> dict:
    """给前端的元数据：不暴露本机路径；preview 是可直接放进 <img src> 的地址。"""
    out = {
        "id": str(item.get("id") or ""),
        "pid": str(item.get("pid") or ""),
        "name": str(item.get("name") or "表情"),
        "format": str(item.get("format") or ""),
        "mime": mime_for(item),
        "width": int(item.get("width") or 0),
        "height": int(item.get("height") or 0),
        "frames": int(item.get("frames") or 1),
        "animated": bool(item.get("animated") or int(item.get("frames") or 1) > 1),
        "size": int(item.get("size") or 0),
        "source": str(item.get("source") or ""),
        "sender_name": str(item.get("sender_name") or ""),
        "created_at": int(item.get("created_at") or 0),
        "local": False,
        "preview": "",
    }
    if blob_path and blob_path.is_file():
        out["local"] = True
        out["preview"] = "/api/stickers/%s/raw" % out["id"]
        return out
    if _valid_sinaimg_url(item.get("preview_url") or ""):
        out["preview"] = "/api/proxy?u=" + _urlquote(str(item["preview_url"]), safe="")
    elif _valid_sinaimg_url(item.get("original_url") or ""):
        out["preview"] = "/api/proxy?u=" + _urlquote(str(item["original_url"]), safe="")
    return out


class StickerStore:
    """一个数据目录一份表情包索引；多实例指向同一目录时按进程内锁串行写。"""

    def __init__(self, root, *, max_bytes: int | None = None,
                 max_items: int = MAX_ITEMS, max_pixels: int = MAX_PIXELS,
                 max_frames: int = MAX_FRAMES):
        self.root = Path(root)
        self.index_path = self.root / "index.json"
        self.blobs = self.root / "blobs"
        self.max_bytes = int(max_bytes if max_bytes is not None else MAX_BYTES)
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
            backup = self.index_path.with_name(
                "index.json.corrupt-%d" % int(time.time()))
            try:
                os.replace(self.index_path, backup)
                log.warning("表情包索引损坏，已备份到 %s：%s", backup.name, e)
            except Exception as be:
                log.error("表情包索引损坏且无法备份，拒绝继续：%s", be)
                raise StoreError(
                    "表情包索引损坏且无法备份；为避免覆盖原数据已停止写入，"
                    "请检查 data/stickers 目录权限")
            return {"version": 1, "items": []}

        clean: list[dict] = []
        seen: set[str] = set()
        for it in items:
            if not isinstance(it, dict):
                continue
            sid = str(it.get("id") or "").strip()
            fmt = str(it.get("format") or "").upper()
            pid = str(it.get("pid") or "").strip()
            blob = str(it.get("blob") or "").strip()
            if not _ID_RE.fullmatch(sid) or fmt not in ALLOWED_FORMATS or sid in seen:
                continue
            if pid and not _valid_pid(pid):
                pid = ""
            if not pid and not _BLOB_RE.fullmatch(blob):
                continue
            if blob and not _BLOB_RE.fullmatch(blob):
                blob = ""
            if pid:
                _fmt, preview, original = _normalize_urls(
                    pid, it.get("preview_url") or "", it.get("original_url") or "", fmt)
            else:
                preview = str(it.get("preview_url") or "")
                original = str(it.get("original_url") or "")
                _fmt = fmt
            if not preview and not original and not blob:
                continue
            it = dict(it)
            it.update({"id": sid, "format": _fmt, "pid": pid, "blob": blob,
                       "preview_url": preview, "original_url": original})
            seen.add(sid)
            clean.append(it)
        return {"version": 1, "items": clean}

    def _save(self, doc: dict) -> None:
        raw = json.dumps(doc, ensure_ascii=False, indent=2).encode("utf-8")
        self._atomic_write(self.index_path, raw)

    def _blob_path(self, item: dict) -> Path | None:
        blob = str(item.get("blob") or "")
        if not blob:
            return None
        if not _BLOB_RE.fullmatch(blob):
            raise StoreError("表情包索引里的文件名无效")
        return self.blobs / blob

    def _path_for(self, item: dict) -> Path | None:
        p = self._blob_path(item)
        return p if p and p.is_file() else None

    def _usable(self, item: dict) -> bool:
        return bool(self._path_for(item) or _valid_pid(item.get("pid") or ""))

    # ── 查询 ────────────────────────────────────────────────

    def list_items(self) -> list[dict]:
        with self._lock:
            doc = self._load()
            out = []
            for it in doc["items"]:
                if not self._usable(it):
                    continue
                out.append(public_item(it, self._path_for(it)))
            return out

    def resolve(self, sid: str) -> tuple[dict, Path | None]:
        sid = str(sid or "").strip()
        if not _ID_RE.fullmatch(sid):
            raise NotFound("表情不存在或已删除")
        with self._lock:
            doc = self._load()
            for it in doc["items"]:
                if str(it.get("id")) == sid:
                    p = self._path_for(it)
                    if not p and not _valid_pid(it.get("pid") or ""):
                        raise NotFound("表情文件已被移动或删除")
                    return public_item(it, p), p
        raise NotFound("表情不存在或已删除")

    def get(self, sid: str) -> dict:
        return self.resolve(sid)[0]

    # ── 写入 ────────────────────────────────────────────────

    def add_remote(self, *, pid: str, preview_url: str = "", original_url: str = "",
                   name: str = "", sender_name: str = "", source_gid: int = 0,
                   source_mid: str = "", width: int = 0, height: int = 0,
                   frames: int = 1, fmt: str = ""):
        """收藏一个已经在微博上的表情（只需 pid，不下载文件）。"""
        pid = str(pid or "").strip()
        if not _valid_pid(pid):
            raise InvalidSticker("这个表情没有有效的图片 ID，无法收藏")
        fmt, preview, original = _normalize_urls(pid, preview_url, original_url, fmt)
        if not preview and not original:
            raise InvalidSticker("这个表情没有可用的预览地址，无法收藏")
        try:
            with self._lock:
                doc = self._load()
                for it in doc["items"]:
                    if str(it.get("pid") or "") == pid:
                        return public_item(it, self._path_for(it)), True
                if len(doc["items"]) >= self.max_items:
                    raise LimitReached(f"表情包最多 {self.max_items} 个，请先删除一些")
                item = {
                    "id": pid,
                    "pid": pid,
                    "preview_url": preview,
                    "original_url": original,
                    "blob": "",
                    "name": _sanitize_name(name or "表情", ""),
                    "format": fmt,
                    "width": int(width or 0),
                    "height": int(height or 0),
                    "frames": max(1, int(frames or 1)),
                    "animated": max(1, int(frames or 1)) > 1,
                    "size": 0,
                    "source": "message",
                    "sender_name": str(sender_name or "")[:80],
                    "source_gid": int(source_gid or 0),
                    "source_mid": str(source_mid or "")[:80],
                    "created_at": int(time.time() * 1000),
                }
                doc["items"].insert(0, item)
                self._save(doc)
                return public_item(item), False
        except StickerError:
            raise
        except Exception as e:
            log.warning("保存表情失败: %s", e)
            raise StoreError("保存表情失败：请检查 data/stickers 目录的读写权限")

    def add_bytes(self, data: bytes, name: str = "", source: str = "upload"):
        """保存本机自定义表情（原字节落盘，GIF/WebP 不重新编码）。"""
        data = bytes(data or b"")
        if len(data) > self.max_bytes:
            raise TooLarge(
                f"表情不能超过 {self.max_bytes // (1024 * 1024)}MB"
                f"（这个 {len(data) / 1048576:.1f}MB）")
        fmt, w, h, frames = _inspect_image(
            data, max_pixels=self.max_pixels, max_frames=self.max_frames)
        ext, _mime, _label = ALLOWED_FORMATS[fmt]
        fid = hashlib.sha256(data).hexdigest()
        blob_name = fid + ext
        display = _sanitize_name(name or "表情", ext)
        src = source if source in ("upload", "message") else "upload"
        try:
            with self._lock:
                doc = self._load()
                for it in doc["items"]:
                    if str(it.get("blob") or "") == blob_name:
                        return public_item(it, self._path_for(it)), True
                if len(doc["items"]) >= self.max_items:
                    raise LimitReached(f"表情包最多 {self.max_items} 个，请先删除一些")
                blob = self.blobs / blob_name
                if not blob.is_file():
                    self._atomic_write(blob, data)
                item = {
                    "id": fid,
                    "pid": "",
                    "preview_url": "",
                    "original_url": "",
                    "blob": blob_name,
                    "name": display,
                    "format": fmt,
                    "width": w,
                    "height": h,
                    "frames": frames,
                    "animated": frames > 1,
                    "size": len(data),
                    "source": src,
                    "sender_name": "",
                    "source_gid": 0,
                    "source_mid": "",
                    "created_at": int(time.time() * 1000),
                }
                doc["items"].insert(0, item)
                self._save(doc)
                return public_item(item, blob), False
        except StickerError:
            raise
        except Exception as e:
            log.warning("保存表情失败: %s", e)
            raise StoreError("保存表情失败：请检查 data/stickers 目录的读写权限")

    def set_remote(self, sid: str, *, pid: str, preview_url: str = "",
                   original_url: str = "", width: int = 0, height: int = 0,
                   frames: int = 0):
        """本机表情上传成功后写回 pid；pid 已存在时与已有条目合并。"""
        sid = str(sid or "").strip()
        pid = str(pid or "").strip()
        if not _ID_RE.fullmatch(sid):
            raise NotFound("表情不存在或已删除")
        if not _valid_pid(pid):
            raise InvalidSticker("上传返回的图片 ID 无效")
        try:
            with self._lock:
                doc = self._load()
                item = next((x for x in doc["items"] if str(x.get("id")) == sid), None)
                if item is None:
                    raise NotFound("表情不存在或已删除")
                other = next((x for x in doc["items"]
                              if str(x.get("pid") or "") == pid
                              and str(x.get("id")) != sid), None)
                if other is not None:
                    # 同一张图已经在库里：删掉这条本机副本，合并到已有远端条目。
                    blob = self._blob_path(item)
                    doc["items"] = [x for x in doc["items"] if str(x.get("id")) != sid]
                    self._save(doc)
                    if blob:
                        try:
                            blob.unlink(missing_ok=True)
                        except OSError:
                            pass
                    return public_item(other, self._path_for(other)), True
                fmt, preview, original = _normalize_urls(
                    pid, preview_url, original_url, item.get("format") or "")
                item.update({"pid": pid, "preview_url": preview,
                             "original_url": original, "format": fmt})
                if width:
                    item["width"] = int(width)
                if height:
                    item["height"] = int(height)
                if frames:
                    item["frames"] = max(1, int(frames))
                    item["animated"] = item["frames"] > 1
                self._save(doc)
                return public_item(item, self._path_for(item)), False
        except StickerError:
            raise
        except Exception as e:
            log.warning("更新表情失败: %s", e)
            raise StoreError("更新表情失败：请检查 data/stickers 目录的读写权限")

    def delete(self, sid: str) -> dict:
        sid = str(sid or "").strip()
        if not _ID_RE.fullmatch(sid):
            raise NotFound("表情不存在或已删除")
        try:
            with self._lock:
                doc = self._load()
                found = None
                keep = []
                for it in doc["items"]:
                    if str(it.get("id")) == sid and found is None:
                        found = it
                    else:
                        keep.append(it)
                if found is None:
                    raise NotFound("表情不存在或已删除")
                blob = self._blob_path(found)
                doc["items"] = keep
                self._save(doc)
                if blob:
                    try:
                        blob.unlink(missing_ok=True)
                    except OSError as e:
                        log.warning("删除表情文件失败（索引已删除）: %s", e)
                return public_item(found)
        except StickerError:
            raise
        except Exception as e:
            log.warning("删除表情失败: %s", e)
            raise StoreError("删除表情失败：请检查 data/stickers 目录的读写权限")
