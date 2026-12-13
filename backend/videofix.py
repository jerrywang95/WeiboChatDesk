# -*- coding: utf-8 -*-
"""实况照片视频的「显示旋转」读取与规范化。

iPhone 实况照片附带的短视频通常是 HEVC + 旋转矩阵：像素横着存（1920×1440），
`moov/trak/tkhd` 的矩阵写 -90°，播放器要把它转 90° 才是竖屏。

浏览器对矩阵的处理并不一致：Chromium 会把画面转过来显示，但 `video.videoWidth`
仍然报**编码尺寸**（1920×1440）。前端「视频宽高比与照片互逆 ⇒ 自己转 90°」的
启发式于是又转了一次，用户看到的就是顺时针多转 90°。

这里在服务端把旋转**烘进像素**（ffmpeg 默认 `-autorotate` 会应用矩阵），缓存里只留
「正的」文件：前端不再需要猜，任何浏览器都直接对。解析只用标准库，不依赖 ffprobe。
"""
from __future__ import annotations

import logging
import math
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

log = logging.getLogger("weibochatdesk.videofix")

# tkhd 矩阵里 16.16 定点数的缩放
_FIXED = 65536.0


def _iter_boxes(fh, start: int, end: int):
    """遍历 [start, end) 里的 ISO BMFF box：产出 (type, payload_start, box_end)。"""
    pos = start
    while pos + 8 <= end:
        fh.seek(pos)
        hdr = fh.read(8)
        if len(hdr) < 8:
            return
        size = int.from_bytes(hdr[0:4], "big")
        typ = hdr[4:8]
        hlen = 8
        if size == 1:                      # 64 位尺寸
            ext = fh.read(8)
            if len(ext) < 8:
                return
            size = int.from_bytes(ext, "big")
            hlen = 16
        elif size == 0:                    # 一直到文件末尾
            size = end - pos
        if size < hlen or pos + size > end:
            return
        yield typ, pos + hlen, pos + size
        pos += size


def _tkhd_rotation(fh, start: int, end: int) -> int | None:
    """读一个 tkhd 矩阵的角度：atan2(b, a)，取值 ±90/180。

    与 ffprobe 的 ``rotation`` 符号相反（同一文件 ffprobe 报 -90、这里得 +90），
    调用方只判断「是不是 0」，方向交给 ffmpeg 的 autorotate。
    """
    fh.seek(start)
    head = fh.read(4)
    if len(head) < 4:
        return None
    version = head[0]
    # version/flags + creation + modification + track_id + reserved + duration
    #  + reserved(8) + layer + alternate_group + volume + reserved + matrix(36)
    off = 40 if version == 0 else 52
    fh.seek(start + off)
    matrix = fh.read(36)
    if len(matrix) < 36:
        return None

    def fixed(i: int) -> float:
        return int.from_bytes(matrix[i * 4:i * 4 + 4], "big", signed=True) / _FIXED

    a, b = fixed(0), fixed(1)
    if a == 0 and b == 0:
        return None
    deg = math.degrees(math.atan2(b, a))
    deg = int(round(deg / 90.0)) * 90
    deg %= 360
    if deg > 180:
        deg -= 360
    return deg


def rotation_of(path: str | os.PathLike) -> int:
    """返回视频主轨道 tkhd 矩阵的角度（-180/-90/0/90/180，符号与 ffprobe 相反）。

    0 表示不需要处理；解析不了（不是 MP4、轨道缺失）同样按 0 处理——
    宁可保持原样，也不要因为解析失败把正常视频转一遍。
    """
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as fh:
            moov = next((b for b in _iter_boxes(fh, 0, size) if b[0] == b"moov"), None)
            if moov is None:
                return 0
            for typ, s, e in _iter_boxes(fh, moov[1], moov[2]):
                if typ != b"trak":
                    continue
                for t2, s2, e2 in _iter_boxes(fh, s, e):
                    if t2 != b"tkhd":
                        continue
                    deg = _tkhd_rotation(fh, s2, e2)
                    if deg:
                        return deg
                    break              # 这个轨道是正的，看下一个 trak
    except Exception as e:
        log.debug("rotation_of(%s): %s", path, e)
    return 0


def _ffmpeg() -> str:
    exe = shutil.which("ffmpeg") or ""
    if exe:
        return exe
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return ""


def normalize(src: str | os.PathLike, dst: str | os.PathLike | None = None,
              ffmpeg_bin: str = "", timeout: int = 180) -> bool:
    """把旋转烘进像素，输出无矩阵的 H.264 mp4（``dst`` 省略时就地替换）。

    ffmpeg 默认 ``-autorotate``：解码后按 tkhd 矩阵转正再编码，输出不再带旋转。
    失败（没有 ffmpeg / 转码出错）返回 False，调用方保持原文件即可。
    """
    src = str(src)
    dst = str(dst or src)
    ff = ffmpeg_bin or _ffmpeg()
    if not ff or not os.path.isfile(src):
        return False
    out_dir = os.path.dirname(os.path.abspath(dst)) or "."
    fd, tmp = tempfile.mkstemp(prefix=".videofix-", suffix=".mp4", dir=out_dir)
    os.close(fd)
    try:
        r = subprocess.run(
            [ff, "-y", "-v", "error", "-i", src,
             "-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
             "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "96k",
             "-movflags", "+faststart", tmp],
            capture_output=True, timeout=timeout)
        if r.returncode != 0 or not os.path.isfile(tmp) or os.path.getsize(tmp) <= 0:
            log.debug("normalize 失败 %s: %s", src, (r.stderr or b"")[-300:])
            return False
        os.replace(tmp, dst)
        return True
    except Exception as e:
        log.debug("normalize 异常 %s: %s", src, e)
        return False
    finally:
        try:
            if os.path.exists(tmp):
                os.unlink(tmp)
        except OSError:
            pass
