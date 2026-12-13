# -*- coding: utf-8 -*-
"""表情包库 / 表情发送回归（假数据，不触网、不读真实配置）。

覆盖：
* 本机自定义表情：GIF 原始字节与帧数保留、按 SHA-256 去重、重启可读、删除；
* 远端表情：pid 去重、预览地址只允许微博图床、本机条目上传后合并；
* 从消息收藏：media_type=15 的 pids 与 media_type=9 的 pic_ids 都能取到；
* 发送：媒体形状（media_type=15 + pids + annotations）、本机表情只上传一次、
  直接复用别人的表情不收藏/不上传、Origin 与 send_enabled 防护。
"""
from __future__ import annotations

import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
PID15 = "0084XHvngy1ibffxqwax5g30dc0dce82"
PID9 = "68ebc1a1ly1fp1qh22u00g2074074my5"


def _gif_bytes(frames: int = 3, size=(16, 12)) -> bytes:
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


def _mt15_row(mid: str, pid: str = PID15) -> dict:
    pics = [{
        "pid": pid,
        "thumbnail_pic": f"http://wx4.sinaimg.cn/orj100/{pid}.gif",
        "bmiddle_pic": f"http://wx4.sinaimg.cn/bmiddle/{pid}.gif",
        "original_pic": f"http://wx4.sinaimg.cn/large/{pid}.gif",
        "thumbnail_size": "450*450",
    }]
    return {
        "mid": mid, "gid": GID, "msg_type": 321, "msg_type_name": "普通消息",
        "media_type": 15, "sender_id": 7, "sender_name": "群友",
        "text": "[动画表情]", "pic_infos": json.dumps(pics, ensure_ascii=False),
        "url_objects": "[]",
        "raw_json": json.dumps({"sub_type": 321, "type": "groupchat",
                                "info": {"gid": GID, "media_type": 15,
                                         "content": "[动画表情]", "pids": [pid]}},
                               ensure_ascii=False),
        "created_at": 1700000000000, "saved_at": 1700000000000,
    }


def _mt9_row(mid: str, pid: str = PID9) -> dict:
    objs = [{"object": {"object": {"pic_ids": [pid]}}}]
    return {
        "mid": mid, "gid": GID, "msg_type": 321, "msg_type_name": "普通消息",
        "media_type": 9, "sender_id": 8, "sender_name": "另一个群友",
        "text": "http://t.cn/REn9rJl", "pic_infos": "[]",
        "url_objects": json.dumps(objs, ensure_ascii=False),
        "raw_json": "{}", "created_at": 1700000000001, "saved_at": 1700000000001,
    }


def _insert(row: dict) -> None:
    cols = list(row)
    marks = ",".join("?" * len(cols))
    wdb.get_conn().execute(
        f"INSERT INTO messages({','.join(cols)}) VALUES({marks})",
        [row[c] for c in cols])
    wdb.get_conn().commit()


class _Req:
    def __init__(self, body, headers=None):
        self.headers = headers or {}
        self._body = body

    async def json(self):
        return self._body


def _body(resp):
    return json.loads(bytes(resp.body).decode("utf-8"))


class StickerStoreTest(unittest.TestCase):
    def setUp(self):
        from backend import stickers as stickers_mod
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "stickers"
        self.store = stickers_mod.StickerStore(self.root)

    def test_local_gif_persist_dedupe_and_delete(self):
        gif = _gif_bytes(4)
        from PIL import Image
        with Image.open(io.BytesIO(gif)) as probe:
            self.assertEqual(getattr(probe, "n_frames", 1), 4)
        item, dup = self.store.add_bytes(gif, "../../我的 GIF.gif", "upload")
        self.assertFalse(dup)
        self.assertEqual(item["format"], "GIF")
        self.assertEqual(item["frames"], 4)
        self.assertTrue(item["animated"])
        self.assertTrue(item["local"])
        self.assertTrue(item["preview"].startswith("/api/stickers/"))
        # 原始字节保存，动画没有被重新编码
        blob = self.store.resolve(item["id"])[1]
        self.assertIsNotNone(blob)
        self.assertEqual(blob.read_bytes(), gif)
        # 重启后仍可读；同内容去重
        again = type(self.store)(self.root)
        self.assertEqual([x["id"] for x in again.list_items()], [item["id"]])
        _second, dup2 = again.add_bytes(gif, "b.gif")
        self.assertTrue(dup2)
        self.assertEqual(len(again.list_items()), 1)
        # 删除索引与文件
        blob = again.resolve(item["id"])[1]
        self.assertIsNotNone(blob)
        again.delete(item["id"])
        self.assertFalse(blob.exists())
        self.assertEqual(again.list_items(), [])

    def test_remote_dedupe_and_url_whitelist(self):
        item, dup = self.store.add_remote(
            pid=PID15, preview_url=f"http://wx4.sinaimg.cn/orj100/{PID15}.gif",
            original_url=f"http://wx4.sinaimg.cn/large/{PID15}.gif",
            name="群友 的表情", sender_name="群友", width=450, height=450,
            frames=2, fmt="GIF")
        self.assertFalse(dup)
        self.assertEqual(item["pid"], PID15)
        self.assertFalse(item["local"])
        self.assertTrue(item["preview"].startswith("/api/proxy?u="))
        again, dup2 = self.store.add_remote(pid=PID15, name="重复")
        self.assertTrue(dup2)
        self.assertEqual(again["id"], item["id"])
        self.assertEqual(len(self.store.list_items()), 1)
        # 非微博图床地址不写进索引（丢弃后按 pid 推导安全地址）
        item3, _ = self.store.add_remote(
            pid="A" * 30, preview_url="http://evil.example/x.gif",
            original_url="")
        self.assertNotIn("evil.example", item3["preview"])
        self.assertIn("wx1.sinaimg.cn", item3["preview"])
        with self.assertRaises(Exception) as ctx:
            self.store.add_remote(pid="bad", preview_url="http://wx1.sinaimg.cn/a.gif")
        self.assertIn("图片 ID", str(ctx.exception))

    def test_set_remote_merges_local_copy_into_existing_pid(self):
        local, _ = self.store.add_bytes(_png_bytes(), "a.png")
        self.assertEqual(local["pid"], "")
        remote, dup = self.store.set_remote(
            local["id"], pid=PID15,
            preview_url=f"http://wx1.sinaimg.cn/orj100/{PID15}.gif",
            original_url=f"http://wx1.sinaimg.cn/large/{PID15}.gif")
        self.assertFalse(dup)
        self.assertEqual(remote["pid"], PID15)
        self.assertEqual(len(self.store.list_items()), 1)
        # 再建一条同 pid 的远端条目，然后把本机副本 set 过去 → 合并、删本机副本
        local2, _ = self.store.add_bytes(_gif_bytes(2), "b.gif")
        with self.assertRaises(Exception):
            self.store.resolve("0" * 64)
        merged, dup2 = self.store.set_remote(
            local2["id"], pid=PID15,
            preview_url=f"http://wx1.sinaimg.cn/orj100/{PID15}.gif")
        self.assertTrue(dup2)
        self.assertEqual(merged["pid"], PID15)
        self.assertEqual(len(self.store.list_items()), 1)

    def test_corrupt_index_is_backed_up(self):
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / "index.json").write_text("{not json", encoding="utf-8")
        items = self.store.list_items()
        self.assertEqual(items, [])
        self.assertEqual(len(list(self.root.glob("index.json.corrupt-*"))), 1)


class StickerSendTest(unittest.TestCase):
    def test_upload_sticker_pid_request_shape_and_parse(self):
        from backend import send
        gif = _gif_bytes(3)
        fd, path = tempfile.mkstemp(suffix=".gif", dir=_env.TMP)
        with __import__("os").fdopen(fd, "wb") as f:
            f.write(gif)
        seen = {}

        class Resp:
            status_code = 200

            def __init__(self, text):
                self.text = text

        class Sess:
            def post(self, url, **kw):
                seen["url"] = url
                seen["params"] = kw.get("params")
                seen["files"] = kw.get("files")
                pid = "c3d7f8d9ly1ijw0nqbgaxg20dc0dce82"
                return Resp("<meta><script>x</script>\n" + json.dumps({
                    "code": "A20001",
                    "data": {"pics": {"pic_2": {"ret": -2}, "pic_1": {
                        "ret": 1, "pid": pid, "width": 16, "height": 12}}}}))

        with mock.patch.object(send, "_session", return_value=Sess()):
            up = send.upload_sticker_pid(path)
        self.assertEqual(up["pid"], "c3d7f8d9ly1ijw0nqbgaxg20dc0dce82")
        self.assertEqual(up["format"], "GIF")
        self.assertEqual(seen["params"]["mime"], "image/gif")
        name, data, mime = seen["files"]["pic1"]
        self.assertTrue(name.endswith(".gif"))
        self.assertEqual(mime, "image/gif")
        self.assertEqual(data, gif, "GIF 必须按原始字节上传，不能重新编码")

    def test_send_group_sticker_payload(self):
        from backend import send
        seen = {}

        class Resp:
            status_code = 200
            text = ""

            def json(self):
                return {"id": 42, "mid": 42, "result": True}

        class Sess:
            def post(self, url, **kw):
                seen["url"] = url
                seen["data"] = kw.get("data")
                return Resp()

        with mock.patch.object(send, "_session", return_value=Sess()):
            r = send.send_group_sticker(GID, PID15)
        self.assertEqual(send.sent_mid(r), "42")
        self.assertTrue(seen["url"].endswith("/webim/groupchat/send_message.json"))
        d = seen["data"]
        self.assertEqual(d["content"], "[动画表情]")
        self.assertEqual(d["media_type"], "15")
        self.assertEqual(d["pids"], PID15)
        ann = json.loads(d["annotations"])
        self.assertEqual(ann["gif_source"], 1)
        self.assertEqual(ann["gif_type"], 3)

    def test_invalid_pid_rejected_before_network(self):
        from backend import send
        with self.assertRaises(send.SendError):
            send.send_group_sticker(GID, "../../etc/passwd")


class StickerApiTest(unittest.TestCase):
    def setUp(self):
        from backend import stickers as stickers_mod
        self.db = _env.fresh_db()
        import backend.main as m
        from tests.test_catchup import make_pipeline
        self.m = m
        self.stickers_mod = stickers_mod
        self.p = make_pipeline(self.db, range(1000, 1021), seed=range(1000, 1006))
        m.PIPELINE = self.p
        self._old_gids = list(m.CFG["watched_gids"])
        m.CFG["watched_gids"] = [GID]
        self._old_send = bool(m.CFG.get("send_enabled", True))
        m.CFG["send_enabled"] = True
        self._old_store = m.STICKERS
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP)) / "stickers"
        m.STICKERS = stickers_mod.StickerStore(self.root)

    def tearDown(self):
        self.m.PIPELINE = None
        self.m.CFG["watched_gids"] = self._old_gids
        self.m.CFG["send_enabled"] = self._old_send
        self.m.STICKERS = self._old_store

    def test_from_message_mt15_and_mt9(self):
        _insert(_mt15_row("9001"))
        _insert(_mt9_row("9002"))
        r15 = asyncio.run(self.m.api_stickers_from_message(
            _Req({"mid": "9001", "gid": GID, "index": 0})))
        d15 = _body(r15)
        self.assertEqual(r15.status_code, 200, d15)
        self.assertEqual(d15["item"]["pid"], PID15)
        self.assertTrue(d15["item"]["preview"].startswith("/api/proxy?u="))
        r9 = asyncio.run(self.m.api_stickers_from_message(
            _Req({"mid": "9002", "gid": GID, "index": 0})))
        d9 = _body(r9)
        self.assertEqual(r9.status_code, 200, d9)
        self.assertEqual(d9["item"]["pid"], PID9)
        self.assertTrue(d9["item"]["preview"].startswith("/api/proxy?u="))
        # 重复收藏同一条 → duplicate
        dup = asyncio.run(self.m.api_stickers_from_message(
            _Req({"mid": "9001", "gid": GID, "index": 0})))
        self.assertTrue(_body(dup)["duplicate"])

    def test_from_message_rejects_origin_and_non_sticker(self):
        _insert(_mt15_row("9003"))
        bad = asyncio.run(self.m.api_stickers_from_message(
            _Req({"mid": "9003", "gid": GID}, headers={"origin": "http://evil.example"})))
        self.assertEqual(bad.status_code, 403)
        _insert({**_mt15_row("9004"), "media_type": 1, "pic_infos": "[]"})
        r = asyncio.run(self.m.api_stickers_from_message(
            _Req({"mid": "9004", "gid": GID})))
        self.assertEqual(r.status_code, 400)
        self.assertIn("不是表情", _body(r)["error"])

    def test_send_by_sid_reuses_pid(self):
        item, _ = self.m.STICKERS.add_remote(
            pid=PID15, preview_url=f"http://wx1.sinaimg.cn/orj100/{PID15}.gif",
            original_url=f"http://wx1.sinaimg.cn/large/{PID15}.gif")
        raw = {**_mt15_row("9010"), "time": 1700000000,
               "from_user": {"id": 7, "screen_name": "u"}}
        with mock.patch.object(self.m.send, "send_group_sticker",
                               return_value=raw) as call:
            resp = asyncio.run(self.m.api_send_sticker(
                _Req({"gid": GID, "sid": item["id"]})))
        self.assertEqual(resp.status_code, 200, _body(resp))
        self.assertEqual(_body(resp)["sticker"]["pid"], PID15)
        _a = call.call_args.args
        self.assertEqual(_a[:2], (GID, PID15))
        self.assertEqual(len(_a), 3, "发送表情必须带与校验同一份 cookie 快照")

    def test_send_by_mid_reuses_pid_without_collect(self):
        _insert(_mt15_row("9011"))
        raw = {**_mt15_row("9012"), "time": 1700000000,
               "from_user": {"id": 7, "screen_name": "u"}}
        with mock.patch.object(self.m.send, "send_group_sticker",
                               return_value=raw) as call:
            resp = asyncio.run(self.m.api_send_sticker(
                _Req({"gid": GID, "mid": "9011", "source_gid": GID})))
        self.assertEqual(resp.status_code, 200, _body(resp))
        _a = call.call_args.args
        self.assertEqual(_a[:2], (GID, PID15))
        self.assertEqual(len(_a), 3, "发送表情必须带与校验同一份 cookie 快照")
        self.assertEqual(self.m.STICKERS.list_items(), [], "直接复用不应写表情库")

    def test_local_sticker_uploads_once_then_reuses_pid(self):
        item, _ = self.m.STICKERS.add_bytes(_gif_bytes(2), "a.gif")
        up = {"pid": PID15, "format": "GIF",
              "thumbnail": f"http://wx1.sinaimg.cn/orj100/{PID15}.gif",
              "original": f"http://wx1.sinaimg.cn/large/{PID15}.gif",
              "width": 16, "height": 12, "frames": 2}
        raw = {**_mt15_row("9013"), "time": 1700000000,
               "from_user": {"id": 7, "screen_name": "u"}}
        with mock.patch.object(self.m.send, "upload_sticker_pid",
                               return_value=up) as upcall:
            with mock.patch.object(self.m.send, "send_group_sticker",
                                   return_value=raw) as sendcall:
                resp = asyncio.run(self.m.api_send_sticker(
                    _Req({"gid": GID, "sid": item["id"]})))
                self.assertEqual(resp.status_code, 200, _body(resp))
                upcall.assert_called_once()
                _a1 = sendcall.call_args.args
                self.assertEqual(_a1[:2], (GID, PID15))
                self.assertEqual(len(_a1), 3)
                # 第二次：库里已有 pid，不再上传
                upcall.reset_mock()
                resp2 = asyncio.run(self.m.api_send_sticker(
                    _Req({"gid": GID, "sid": item["id"]})))
                self.assertEqual(resp2.status_code, 200, _body(resp2))
                upcall.assert_not_called()
                _a2 = sendcall.call_args.args
                self.assertEqual(_a2[:2], (GID, PID15))
                self.assertEqual(len(_a2), 3)
        after = self.m.STICKERS.resolve(item["id"])[0]
        self.assertEqual(after["pid"], PID15)

    def test_send_disabled(self):
        item, _ = self.m.STICKERS.add_remote(
            pid=PID15, preview_url=f"http://wx1.sinaimg.cn/orj100/{PID15}.gif")
        self.m.CFG["send_enabled"] = False
        resp = asyncio.run(self.m.api_send_sticker(
            _Req({"gid": GID, "sid": item["id"]})))
        self.assertEqual(resp.status_code, 403)


if __name__ == "__main__":
    unittest.main()
