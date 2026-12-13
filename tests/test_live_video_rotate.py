# -*- coding: utf-8 -*-
"""实况照片视频旋转：tkhd 矩阵解析 + 服务端「转正」回归（不联网、不碰真实库）。

iPhone 实况视频是 HEVC + tkhd 旋转矩阵：像素横着存、显示要转 90°。Chromium 会转画面
但 `video.videoWidth` 仍报编码尺寸，前端按宽高比猜「没转」再转一次 → 顺时针多转 90°
（用户 2026-12-13 报的现象）。这里测的是服务端把它转正的那一层。
"""
from __future__ import annotations

import os
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env
from backend import videofix


def _box(typ: bytes, payload: bytes) -> bytes:
    return struct.pack(">I", 8 + len(payload)) + typ + payload


def _tkhd(matrix: tuple[float, ...], w: int = 0, h: int = 0) -> bytes:
    """最小 tkhd（version 0）：只填矩阵与宽高，其余留 0。"""
    body = bytearray()
    body += b"\x00\x00\x00\x00"                     # version/flags
    body += struct.pack(">IIIII", 0, 0, 1, 0, 0)    # creation/mod/track_id/reserved/duration
    body += b"\x00" * 8                              # reserved
    body += struct.pack(">hhhh", 0, 0, 0, 0)        # layer/alt/volume/reserved
    for v in matrix:
        body += struct.pack(">i", int(round(v * 65536)))
    body += struct.pack(">II", int(w * 65536), int(h * 65536))
    return _box(b"tkhd", bytes(body))


def _mk_mp4(matrix: tuple[float, ...], w: int = 0, h: int = 0) -> bytes:
    stbl = _box(b"stbl", b"")
    minf = _box(b"minf", stbl)
    mdia = _box(b"mdia", minf)
    trak = _box(b"trak", _tkhd(matrix, w, h) + mdia)
    moov = _box(b"moov", trak)
    return _box(b"ftyp", b"isom\x00\x00\x02\x00isomiso2") + moov


IDENTITY = (1, 0, 0, 0, 1, 0, 0, 0, 1)
ROT90 = (0, 1, 0, -1, 0, 0, 0, 0, 1)
ROT180 = (-1, 0, 0, 0, -1, 0, 0, 0, 1)
ROT270 = (0, -1, 0, 1, 0, 0, 0, 0, 1)


class RotationParseTest(unittest.TestCase):
    def setUp(self):
        self.dir = Path(tempfile.mkdtemp(dir=_env.TMP))

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _write(self, data: bytes, name: str = "a.mp4") -> str:
        p = self.dir / name
        p.write_bytes(data)
        return str(p)

    def test_matrix_angles(self):
        cases = [(IDENTITY, 0), (ROT90, 90), (ROT180, 180), (ROT270, -90)]
        for matrix, want in cases:
            with self.subTest(matrix=want):
                got = videofix.rotation_of(self._write(_mk_mp4(matrix)))
                self.assertEqual(got, want)

    def test_v1_tkhd_is_supported(self):
        """version=1 的 tkhd 字段更宽（52 字节头），矩阵位置不能算错。"""
        body = bytearray()
        body += b"\x01\x00\x00\x00"
        body += struct.pack(">QQ", 0, 0)            # creation/modification (64 位)
        body += struct.pack(">III", 1, 0, 0)        # track_id / reserved / duration(64 位下半)
        body += b"\x00" * 4                          # duration 高 32 位
        body += b"\x00" * 8
        body += struct.pack(">hhhh", 0, 0, 0, 0)
        for v in ROT90:
            body += struct.pack(">i", int(round(v * 65536)))
        body += struct.pack(">II", 0, 0)
        data = _box(b"ftyp", b"isom") + _box(b"moov", _box(b"trak", _box(b"tkhd", bytes(body))))
        self.assertEqual(videofix.rotation_of(self._write(data, "v1.mp4")), 90)

    def test_garbage_is_zero_not_raise(self):
        self.assertEqual(videofix.rotation_of(self._write(b"not a video at all")), 0)
        self.assertEqual(videofix.rotation_of(str(self.dir / "missing.mp4")), 0)

    def test_no_matrix_is_zero(self):
        self.assertEqual(videofix.rotation_of(self._write(_mk_mp4(IDENTITY))), 0)


class LiveUrlTest(unittest.TestCase):
    def test_recognises_msget(self):
        from backend.main import _is_live_video_url
        self.assertTrue(_is_live_video_url(
            "https://upload.api.weibo.com/2/mss/msget?fid=123&source=209678993"))
        self.assertTrue(_is_live_video_url(
            "https://upload.api.weibo.com/2/mss/msget/?fid=123"))

    def test_ignores_regular_video_and_images(self):
        from backend.main import _is_live_video_url
        self.assertFalse(_is_live_video_url(
            "https://f.video.weibocdn.com/o0/abc.mp4?label=mp4_720p"))
        self.assertFalse(_is_live_video_url("https://wx1.sinaimg.cn/large/a.jpg"))
        self.assertFalse(_is_live_video_url(""))


def _have_ffmpeg() -> bool:
    return bool(videofix._ffmpeg())


@unittest.skipUnless(_have_ffmpeg(), "需要 ffmpeg（imageio-ffmpeg 或系统安装）")
class NormalizeTest(unittest.TestCase):
    """真跑 ffmpeg：把带矩阵的视频转正，输出无矩阵、宽高互换。"""

    @classmethod
    def setUpClass(cls):
        cls.dir = Path(tempfile.mkdtemp(dir=_env.TMP))
        cls.src = cls.dir / "upright.mp4"
        subprocess.run(
            [videofix._ffmpeg(), "-y", "-v", "error", "-f", "lavfi",
             "-i", "testsrc=size=320x240:rate=10:duration=1",
             "-pix_fmt", "yuv420p", "-c:v", "libx264", "-preset", "ultrafast",
             str(cls.src)], check=True, timeout=120)
        # 在 tkhd 上打 90° 矩阵：与 iPhone 实况视频同一种「像素横着存」的形态
        data = bytearray(cls.src.read_bytes())
        idx = data.find(b"tkhd")
        assert idx > 0
        payload = idx + 4
        off = payload + 40
        for i, v in enumerate(ROT90):
            data[off + i * 4: off + i * 4 + 4] = struct.pack(">i", int(round(v * 65536)))
        cls.rotated = cls.dir / "rotated.mp4"
        cls.rotated.write_bytes(bytes(data))

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.dir, ignore_errors=True)

    def test_fixture_really_rotated(self):
        self.assertEqual(videofix.rotation_of(self.src), 0)
        self.assertEqual(videofix.rotation_of(self.rotated), 90)

    def test_normalize_bakes_rotation(self):
        out = self.dir / "out.mp4"
        self.assertTrue(videofix.normalize(self.rotated, out))
        self.assertEqual(videofix.rotation_of(out), 0, "输出不能再带矩阵")
        from backend.send import probe_video
        w, h, _dur = probe_video(str(out))
        self.assertEqual((w, h), (240, 320), "转正后宽高应互换")

    def test_normalize_in_place(self):
        p = self.dir / "inplace.mp4"
        shutil.copy2(self.rotated, p)
        self.assertTrue(videofix.normalize(p, p))
        self.assertEqual(videofix.rotation_of(p), 0)
        self.assertTrue(p.is_file() and p.stat().st_size > 0)

    def test_ensure_live_video_transcodes_fresh_cache(self):
        """缓存为空：下载 → 转正 → 落盘；rotation 必须是 0。"""
        from backend import main as m
        f = self.dir / "cache" / "aa" / "k.mp4"
        raw = self.rotated.read_bytes()

        class Resp:
            status_code = 200

            def iter_content(self, n):
                for i in range(0, len(raw), n):
                    yield raw[i:i + n]

            def close(self):
                pass

        with mock.patch.object(m, "_proxy_open", lambda u, h=None: (Resp(), "video/mp4")):
            self.assertTrue(m._ensure_live_video(
                "https://upload.api.weibo.com/2/mss/msget?fid=1", f))
        self.assertEqual(videofix.rotation_of(f), 0)
        self.assertEqual(list(f.parent.glob("*.src")), [], "临时文件要清掉")

    def test_ensure_live_video_reuses_upright_cache(self):
        from backend import main as m
        f = self.dir / "cache2" / "k.mp4"
        f.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.src, f)
        called = []

        def boom(u, h=None):
            called.append(u)
            raise AssertionError("已经转正就不该再下载")

        with mock.patch.object(m, "_proxy_open", boom):
            self.assertTrue(m._ensure_live_video(
                "https://upload.api.weibo.com/2/mss/msget?fid=2", f))
        self.assertEqual(called, [])

    def test_api_video_serves_normalized_live_file(self):
        """实况视频命中转正缓存时，接口直接给本地文件（不再走流式代理）。"""
        import asyncio
        from backend import main as m

        f = self.dir / "cache4" / "k.mp4"
        f.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(self.src, f)

        class Req:
            query_params = {"u": "https://upload.api.weibo.com/2/mss/msget?fid=9&source=1"}
            headers = {}
            client = None

        with mock.patch.object(m, "DEMO", False),                 mock.patch.object(m, "_ensure_live_video", return_value=True),                 mock.patch.object(m, "VIDEO_CACHE", f.parent.parent):
            f_cache = f.parent.parent / "aa" / "k.mp4"
            f_cache.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, f_cache)
            key = "k"
            with mock.patch.object(m, "_video_cache_key", return_value=key):
                resp = asyncio.run(m.api_video(Req()))
        self.assertEqual(resp.headers["x-video-cache"], "live")
        self.assertEqual(resp.media_type, "video/mp4")

    def test_ensure_live_video_download_failure(self):
        from backend import main as m
        f = self.dir / "cache3" / "k.mp4"

        def boom(u, h=None):
            raise OSError("network down")

        with mock.patch.object(m, "_proxy_open", boom):
            self.assertFalse(m._ensure_live_video(
                "https://upload.api.weibo.com/2/mss/msget?fid=3", f))
        self.assertFalse(f.exists())
        self.assertEqual(list(f.parent.glob("*.src")), [], "失败也要清掉半成品")


if __name__ == "__main__":
    unittest.main()
