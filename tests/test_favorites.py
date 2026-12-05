# -*- coding: utf-8 -*-
"""本地表情收藏回归测试（假数据，不读真实配置 / 聊天 / Cookie）。

覆盖：添加 → 原子持久化 → 新实例（重启）仍可读 → 选择/预览不自动发送（前端）→
删除；GIF 原始字节与多帧保留；重复去重；损坏/超大/非图片失败；从消息收藏只走
库内安全媒体地址；Origin 防护。
"""
from __future__ import annotations

import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.parse import quote as urlquote

from . import _env
from backend import favorites

GID = _env.DEFAULT_GID


def _gif_bytes(frames: int = 3, size=(16, 12)) -> bytes:
    """构造多帧 GIF：每帧用明确不同的 RGB 颜色。

    旧实现用 P 模式 + 调色板索引 i，但没有显式配色；Pillow 会把视觉相同的帧
    合并，n_frames 可能变成 1，导致「多帧原始字节」断言名不副实。
    """
    from PIL import Image
    colors = [(230, 30, 30), (30, 200, 60), (40, 70, 230),
              (240, 210, 40), (200, 40, 220), (30, 210, 220)]
    imgs = [Image.new("RGB", size, colors[i % len(colors)]) for i in range(frames)]
    buf = io.BytesIO()
    imgs[0].save(buf, format="GIF", save_all=True, append_images=imgs[1:],
                 duration=120, loop=0, disposal=2)
    return buf.getvalue()


def _png_bytes(size=(10, 8)) -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGBA", size, (255, 0, 0, 128)).save(buf, format="PNG")
    return buf.getvalue()


def _bmp_bytes(size=(5, 5)) -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", size, (1, 2, 3)).save(buf, format="BMP")
    return buf.getvalue()


class FavoritesStoreTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "favorites"
        self.store = favorites.FavoritesStore(self.root)

    def test_add_persist_restart_and_gif_animation_bytes(self):
        gif = _gif_bytes(4)
        from PIL import Image
        with Image.open(io.BytesIO(gif)) as probe:
            self.assertEqual(probe.n_frames, 4, "测试夹具本身必须是 4 帧，否则断言没意义")
        item, dup = self.store.add_bytes(gif, "../../我的 GIF.gif", "upload")
        self.assertFalse(dup)
        self.assertTrue(item["animated"])
        self.assertEqual(item["frames"], 4)
        self.assertEqual(item["format"], "GIF")
        self.assertTrue(item["name"].endswith(".gif"))
        self.assertNotIn("/", item["name"])
        self.assertNotIn("\\", item["name"])
        self.assertEqual(item["size"], len(gif))
        # 原始字节保存：动画帧没有被重新编码/压成静帧
        self.assertEqual(self.store.resolve(item["id"])[1].read_bytes(), gif)
        # 新实例 = 重启后仍读得到
        again = favorites.FavoritesStore(self.root)
        items = again.list_items()
        self.assertEqual([x["id"] for x in items], [item["id"]])
        self.assertTrue(items[0]["animated"])
        # 索引原子更新：不留临时文件
        self.assertEqual(list(self.root.glob("index.json.tmp-*")), [])
        self.assertEqual(list(self.root.glob("blobs/*.tmp-*")), [])

    def test_duplicate_content_is_deduped(self):
        gif = _gif_bytes(2)
        first, dup1 = self.store.add_bytes(gif, "a.gif")
        second, dup2 = self.store.add_bytes(gif, "b.gif")
        self.assertFalse(dup1)
        self.assertTrue(dup2)
        self.assertEqual(first["id"], second["id"])
        self.assertEqual(len(self.store.list_items()), 1)
        self.assertEqual(len(list((self.root / "blobs").iterdir())), 1)

    def test_invalid_and_oversize_and_unsupported_fail_clearly(self):
        with self.assertRaises(favorites.InvalidImage) as ctx:
            self.store.add_bytes(b"not an image", "x.png")
        self.assertIn("无法解码", str(ctx.exception))
        with self.assertRaises(favorites.UnsupportedImage) as ctx:
            self.store.add_bytes(_bmp_bytes(), "x.bmp")
        self.assertIn("只支持", str(ctx.exception))
        small = favorites.FavoritesStore(self.root, max_bytes=10)
        with self.assertRaises(favorites.TooLarge):
            small.add_bytes(_png_bytes(), "x.png")
        self.assertEqual(self.store.list_items(), [])

    def test_delete_removes_index_and_blob(self):
        item, _ = self.store.add_bytes(_png_bytes(), "图.png")
        _, blob = self.store.resolve(item["id"])
        self.assertTrue(blob.is_file())
        self.store.delete(item["id"])
        self.assertEqual(self.store.list_items(), [])
        self.assertFalse(blob.exists())
        with self.assertRaises(favorites.NotFound):
            self.store.delete(item["id"])
        with self.assertRaises(favorites.NotFound):
            self.store.resolve(item["id"])

    def test_corrupt_index_is_backed_up_not_reused(self):
        self.root.mkdir(parents=True)
        (self.root / "index.json").write_text("{broken", encoding="utf-8")
        self.assertEqual(self.store.list_items(), [])
        self.assertTrue(list(self.root.glob("index.json.corrupt-*")))

    def test_corrupt_index_backup_failure_does_not_overwrite_original(self):
        self.root.mkdir(parents=True)
        index = self.root / "index.json"
        index.write_bytes(b"{broken")
        with mock.patch.object(favorites.os, "replace", side_effect=OSError("test failure")):
            with self.assertRaises(favorites.StoreError):
                self.store.add_bytes(_png_bytes(), "example.png")
        self.assertEqual(index.read_bytes(), b"{broken")


class _Req:
    def __init__(self, *, query=None, body=b"", json_body=None, headers=None,
                 path_params=None):
        self.query_params = dict(query or {})
        self.headers = dict(headers or {})
        self.path_params = dict(path_params or {})
        self._body = body
        self._json = json_body

    async def json(self):
        return self._json

    async def stream(self):
        yield self._body


class _FakeUpstream:
    def __init__(self, data: bytes):
        self.data = data
        self.headers = {"Content-Length": str(len(data)),
                        "Content-Type": "image/gif"}
        self.closed = False

    def iter_content(self, n=65536):
        for i in range(0, len(self.data), n):
            yield self.data[i:i + n]

    def close(self):
        self.closed = True


class FavoritesApiTest(unittest.TestCase):
    def setUp(self):
        from backend import main as m
        self.m = m
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "favorites"
        self.media = Path(tempfile.mkdtemp(dir=_env.TMP)) / "media" / "images"
        self.media.mkdir(parents=True)
        self._old_fav = m.FAVORITES
        self._old_cfg = m.CFG
        self._old_limit = m.FAVORITE_MAX_BYTES
        m.FAVORITES = favorites.FavoritesStore(self.root)
        m.CFG = dict(m.CFG, media_root=str(self.media.parent), watched_gids=[GID, GID + 1])
        m.FAVORITE_MAX_BYTES = 2 * 1024 * 1024

    def tearDown(self):
        self.m.FAVORITES = self._old_fav
        self.m.CFG = self._old_cfg
        self.m.FAVORITE_MAX_BYTES = self._old_limit

    def body(self, resp):
        return json.loads(bytes(resp.body))

    def test_upload_list_raw_delete_and_origin(self):
        gif = _gif_bytes(3)
        resp = asyncio.run(self.m.api_favorites_upload(
            _Req(query={"name": "动图.gif"}, body=gif)))
        d = self.body(resp)
        self.assertTrue(d["ok"])
        self.assertTrue(d["item"]["animated"])
        # 重复上传同内容：同一 ID，不重复存
        d2 = self.body(asyncio.run(self.m.api_favorites_upload(
            _Req(query={"name": "again.gif"}, body=gif))))
        self.assertTrue(d2["duplicate"])
        self.assertEqual(d2["item"]["id"], d["item"]["id"])
        listed = self.body(asyncio.run(self.m.api_favorites_list(None)))
        self.assertEqual(len(listed["items"]), 1)
        raw = asyncio.run(self.m._favorite_raw(_Req(
            path_params={"fid": d["item"]["id"]})))
        self.assertEqual(Path(raw.path).read_bytes(), gif)
        self.assertEqual(raw.headers["content-type"], "image/gif")
        self.assertIn("no-store", raw.headers["cache-control"])
        # 索引内 MIME 字段即使损坏，也必须按已校验格式返回图片。
        index = self.root / "index.json"
        doc = json.loads(index.read_text(encoding="utf-8"))
        doc["items"][0]["mime"] = "text/html"
        index.write_text(json.dumps(doc), encoding="utf-8")
        raw = asyncio.run(self.m._favorite_raw(_Req(
            path_params={"fid": d["item"]["id"]})))
        self.assertEqual(raw.headers["content-type"], "image/gif")
        # 跨站写请求必须被 Origin 拒绝
        bad = asyncio.run(self.m.api_favorites_upload(_Req(
            query={"name": "x.gif"}, body=gif,
            headers={"origin": "https://evil.example"})))
        self.assertEqual(bad.status_code, 403)
        dele = asyncio.run(self.m.api_favorites_delete(_Req(
            path_params={"fid": d["item"]["id"]})))
        self.assertTrue(self.body(dele)["ok"])
        self.assertEqual(self.body(asyncio.run(self.m.api_favorites_list(None)))["items"], [])

    def test_failed_upload_and_bad_name(self):
        r = asyncio.run(self.m.api_favorites_upload(
            _Req(query={"name": "x.png"}, body=b"broken")))
        self.assertEqual(r.status_code, 400)
        self.assertIn("解码", self.body(r)["error"])
        r = asyncio.run(self.m.api_favorites_upload(
            _Req(query={"name": "x.png"}, body=b"")))
        self.assertEqual(r.status_code, 400)

    def test_from_message_local_media_only_safe_path(self):
        gif = _gif_bytes(2)
        (self.media / "emoji.gif").write_bytes(gif)
        msg = {"mid": "9001", "gid": GID, "media_type": 15, "kind": "minicard",
               "images": ["/media/images/emoji.gif"]}
        with mock.patch.object(self.m.store, "by_mids", return_value=[msg]):
            r = asyncio.run(self.m.api_favorites_from_message(_Req(
                json_body={"mid": "9001", "gid": GID, "index": 0})))
        d = self.body(r)
        self.assertTrue(d["ok"])
        self.assertTrue(d["item"]["animated"])

        # 库里出现不在白名单的地址：拒绝，且绝不发起外部请求
        bad = dict(msg, images=["https://evil.example/x.gif"])
        with mock.patch.object(self.m.store, "by_mids", return_value=[bad]), \
             mock.patch.object(self.m, "_proxy_open",
                               side_effect=AssertionError("不能出网")):
            r = asyncio.run(self.m.api_favorites_from_message(_Req(
                json_body={"mid": "9001", "gid": GID, "index": 0})))
        self.assertEqual(r.status_code, 400)
        self.assertIn("无法安全收藏", self.body(r)["error"])

    def test_from_message_allowed_proxy_uses_existing_reader(self):
        gif = _gif_bytes(2)
        up = _FakeUpstream(gif)
        u = "https://wx1.sinaimg.cn/large/a.gif"
        msg = {"mid": "9002", "gid": GID, "media_type": 15, "kind": "minicard",
               "images": ["/api/proxy?u=" + urlquote(u, safe="")]}
        with mock.patch.object(self.m.store, "by_mids", return_value=[msg]), \
             mock.patch.object(self.m, "_proxy_open", return_value=(up, "image/gif")) as po:
            r = asyncio.run(self.m.api_favorites_from_message(_Req(
                json_body={"mid": "9002", "gid": GID, "index": 0})))
        self.assertEqual(r.status_code, 200, self.body(r))
        self.assertTrue(self.body(r)["item"]["animated"])
        po.assert_called_once_with(u)
        self.assertTrue(up.closed)

    def test_from_message_missing_or_index_out_of_range(self):
        with mock.patch.object(self.m.store, "by_mids", return_value=[]):
            r = asyncio.run(self.m.api_favorites_from_message(_Req(
                json_body={"mid": "nope", "gid": GID, "index": 0})))
        self.assertEqual(r.status_code, 404)
        msg = {"mid": "9003", "gid": GID, "media_type": 1, "kind": "image", "images": []}
        with mock.patch.object(self.m.store, "by_mids", return_value=[msg]):
            r = asyncio.run(self.m.api_favorites_from_message(_Req(
                json_body={"mid": "9003", "gid": GID, "index": 0})))
        self.assertEqual(r.status_code, 400)
        self.assertIn("没有可收藏", self.body(r)["error"])

    def test_from_message_requires_watched_gid_and_exact_mid(self):
        msg = {"mid": "9004", "gid": GID, "media_type": 1, "kind": "image",
               "images": ["/media/images/emoji.gif"]}
        with mock.patch.object(self.m.store, "by_mids", return_value=[msg]) as lookup, \
                mock.patch.object(self.m, "_read_message_image_bytes") as reader:
            for req, status in [
                ({"mid": "9004"}, 400),
                ({"mid": "9004", "gid": 0}, 400),
                ({"mid": "9004", "gid": GID + 2}, 403),
                ({"mid": "9004", "gid": GID + 1}, 404),
                ({"mid": "other", "gid": GID}, 404),
            ]:
                with self.subTest(req=req):
                    r = asyncio.run(self.m.api_favorites_from_message(_Req(json_body=req)))
                    self.assertEqual(r.status_code, status)
            self.assertEqual(lookup.call_count, 2)
            reader.assert_not_called()

    def test_from_message_only_accepts_image_kinds_and_not_recalled(self):
        gif = _gif_bytes(2)
        (self.media / "emoji.gif").write_bytes(gif)
        msg = {"mid": "9005", "gid": GID, "media_type": 9, "kind": "image",
               "images": ["/media/images/emoji.gif"]}
        req = _Req(json_body={"mid": "9005", "gid": GID, "index": 0})
        for rejected in (dict(msg, recalled=True), dict(msg, kind="system"),
                         dict(msg, media_type=14)):
            with mock.patch.object(self.m.store, "by_mids", return_value=[rejected]):
                r = asyncio.run(self.m.api_favorites_from_message(req))
            self.assertEqual(r.status_code, 400)
        with mock.patch.object(self.m.store, "by_mids", return_value=[msg]):
            r = asyncio.run(self.m.api_favorites_from_message(req))
        self.assertEqual(r.status_code, 200)
        self.assertTrue(self.body(r)["item"]["animated"])

    def test_local_media_respects_read_limit(self):
        data = _gif_bytes(2)
        (self.media / "emoji.gif").write_bytes(data)
        with self.assertRaises(favorites.TooLarge):
            self.m._read_message_image_bytes("/media/images/emoji.gif", len(data) - 1)


if __name__ == "__main__":
    unittest.main()
