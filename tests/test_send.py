# -*- coding: utf-8 -*-
"""发送协议回归测试（不触网、不使用真实 Cookie）。

覆盖：文字/图片/文件/视频/私信 的请求形状、分片上传、视频封面、错误语义。
协议细节见 docs/SEND-PROTOCOL.md（示例中的账号/群/消息 ID 均为虚构占位）。
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env          # noqa: F401  （建临时 config / cookie）
from backend import send

GID = 9000000000000001


class FakeResp:
    def __init__(self, data, status=200):
        self._data = data
        self.status_code = status
        self.text = json.dumps(data, ensure_ascii=False)

    def json(self):
        return self._data


class FakeSession:
    """按 URL 路由的假 session：handler(url, kwargs) -> dict。"""

    def __init__(self, handler):
        self.handler = handler
        self.calls = []

    def post(self, url, **kw):
        self.calls.append((url, kw))
        return FakeResp(self.handler(url, kw))


def _tmpfile(suffix: str, size: int) -> str:
    fd, path = tempfile.mkstemp(suffix=suffix, dir=_env.TMP)
    with os.fdopen(fd, "wb") as f:
        f.write(b"\x00" * size)
    return path


class TextSendTest(unittest.TestCase):
    def test_group_text_payload(self):
        seen = {}

        def handler(url, kw):
            seen["url"] = url
            seen["data"] = kw.get("data")
            return {"id": 123, "gid": GID, "type": 321, "content": "hi", "time": 1,
                    "media_type": 0}

        fake = FakeSession(handler)
        with mock.patch.object(send, "_session", return_value=fake):
            r = send.send_group_text(GID, "  hi  ")
        self.assertEqual(r["id"], 123)
        self.assertTrue(seen["url"].endswith("/webim/groupchat/send_message.json"))
        d = seen["data"]
        self.assertEqual(d["content"], "hi")          # 前后空白被裁掉
        self.assertEqual(d["id"], str(GID))
        self.assertEqual(d["media_type"], "0")
        self.assertEqual(d["is_encoded"], "0")
        self.assertEqual(d["source"], send.SOURCE)

    def test_group_text_accepts_mid_only_response(self):
        """协议文档里 id / mid 都可能作为消息标识。"""
        fake = FakeSession(lambda url, kw: {"result": True, "mid": 42})
        with mock.patch.object(send, "_session", return_value=fake):
            r = send.send_group_text(GID, "hi")
        self.assertEqual(send.sent_mid(r), "42")

    def test_empty_text_rejected(self):
        with self.assertRaises(send.SendError):
            send.send_group_text(GID, "   ")

    def test_dm_text_payload(self):
        seen = {}

        def handler(url, kw):
            seen["url"] = url
            seen["data"] = kw.get("data")
            return {"id": 9, "text": "hi", "sender_id": 1, "recipient_id": 2}

        fake = FakeSession(handler)
        with mock.patch.object(send, "_session", return_value=fake):
            send.send_dm_text(900000002, "hi")
        self.assertTrue(seen["url"].endswith("/webim/2/direct_messages/new.json"))
        self.assertEqual(seen["data"]["uid"], "900000002")
        self.assertEqual(seen["data"]["is_encoded"], "0")

    def test_cookie_expired_is_distinguished(self):
        fake = FakeSession(lambda url, kw: {"error": "auth by Null spi!", "error_code": 21301})
        with mock.patch.object(send, "_session", return_value=fake):
            with self.assertRaises(send.CookieExpiredError) as ctx:
                send.send_group_text(GID, "hi")
        self.assertEqual(ctx.exception.code, "cookie_expired")

    def test_upstream_error_passthrough(self):
        fake = FakeSession(lambda url, kw: {"error": "在对方关注或回复你之前，你每天只能发送一条留言消息",
                                            "error_code": 20003})
        with mock.patch.object(send, "_session", return_value=fake):
            with self.assertRaises(send.SendError) as ctx:
                send.send_group_text(GID, "hi")
        self.assertIn("每天只能发送一条", str(ctx.exception))


class AttachmentUploadTest(unittest.TestCase):
    def _handler(self, init_len_kb=1):
        state = {"chunks": 0}

        def handler(url, kw):
            if url.endswith("/webim/fileplatform/init.json"):
                d = kw.get("data")
                assert d["type"] in ("dm_attachment_pic", "dm_attachment_default")
                ext = json.loads(d["extprops"])
                assert ext["uploadType"] == 3 and ext["recipientId"] == GID
                return {"fileToken": "TOK", "length": init_len_kb, "urlTag": 1}
            if url.endswith("/webim/uploadx.json"):
                state["chunks"] += 1
                assert kw["params"]["is_chunk"] == "1"
                assert kw["data"]["filetoken"] == "TOK"
                assert kw["data"]["selectId"] == str(GID)
                # 非最后一片没有 fid，最后一片才有
                return {"fid": "FID_%d" % state["chunks"]} if state.get("last") else {"succ": True}
            if url.endswith("/webim/groupchat/send_message.json"):
                return {"id": 555, "gid": GID, "type": 321, "content": kw["data"]["content"],
                        "media_type": int(kw["data"]["media_type"]), "time": 2}
            raise AssertionError("unexpected url " + url)

        return handler, state

    def test_image_two_chunks_and_send(self):
        path = _tmpfile(".png", 1500 * 1024)     # 1.5MB → 2 片（init length=1KB 只是骗小片）
        handler, state = self._handler(init_len_kb=1024)
        # 让第 2 次上传（最后一片）返回 fid
        def wrapped(url, kw):
            if url.endswith("/webim/uploadx.json") and kw["data"]["startloc"] != "0":
                state["last"] = True
            return handler(url, kw)
        fake = FakeSession(wrapped)
        with mock.patch.object(send, "_session", return_value=fake), \
             mock.patch.object(send, "_md5_file", return_value="md5x"):
            resp, meta = send.send_group_media(GID, path, "image")
        self.assertEqual(state["chunks"], 2)
        self.assertEqual(meta["fid"], "FID_2")
        self.assertEqual(resp["media_type"], 1)
        self.assertEqual(resp["content"], "分享图片")
        # 响应里没有 fids 时要补上（否则落库后图片没有地址）
        self.assertEqual(resp["fids"], ["FID_2"])
        os.remove(path)

    def test_file_uses_display_name(self):
        path = _tmpfile(".txt", 100)
        handler, state = self._handler()
        state["last"] = True
        fake = FakeSession(handler)
        with mock.patch.object(send, "_session", return_value=fake):
            resp, meta = send.send_group_media(GID, path, "file", name="报告.txt")
        self.assertEqual(resp["content"], "报告.txt")
        self.assertEqual(resp["media_type"], 5)
        self.assertEqual(meta["name"], "报告.txt")
        os.remove(path)

    def test_oversize_rejected(self):
        path = _tmpfile(".png", 10)
        with mock.patch.object(send, "MAX_IMAGE", 5):
            with self.assertRaises(send.UnsupportedFile):
                send.send_group_media(GID, path, "image")
        os.remove(path)


class VideoUploadTest(unittest.TestCase):
    def test_video_upload_and_cover_annotation(self):
        path = _tmpfile(".mp4", 9 * 1024 * 1024)   # 9MB，init 返回 4KB 分片 → 3 片
        calls = {"chunks": 0, "sectionchecks": [], "send": None, "cover": 0}

        def handler(url, kw):
            if url.endswith("/webim/2/multimedia/init.json"):
                props = json.loads(kw["data"]["mediaprops"])
                assert props["width"] == 640 and props["height"] == 360
                assert props["dm_video_props"]["togid"] == GID
                return {"auth": "AUTH", "fileToken": "VTOK", "length": 4096}
            if url.startswith("https://up.video.weibocdn.com/"):
                calls["chunks"] += 1
                assert kw["headers"]["X-Up-Auth"] == "AUTH"
                calls["sectionchecks"].append(kw["params"]["sectioncheck"])
                # sectioncheck 必须是这一片内容的 md5
                assert kw["params"]["sectioncheck"] == hashlib.md5(kw["data"]).hexdigest()
                return {"fid": "VFID"} if calls["chunks"] == 3 else {"succ": True}
            if url.endswith("/webim/fileplatform/init.json"):
                calls["cover"] += 1
                assert kw["data"]["type"] == "dm_attachment_pic"
                return {"fileToken": "CTOK", "length": 1024}
            if url.endswith("/webim/uploadx.json"):
                return {"fid": "COVERFID"}
            if url.endswith("/webim/groupchat/send_message.json"):
                calls["send"] = kw["data"]
                return {"id": 777, "gid": GID, "type": 321, "content": "分享视频",
                        "media_type": 10, "time": 3}
            raise AssertionError("unexpected url " + url)

        fake = FakeSession(handler)

        def fake_frame(path, out, at=1.0):
            with open(out, "wb") as f:
                f.write(b"\xff\xd8fakejpg")
            return True

        with mock.patch.object(send, "_session", return_value=fake), \
             mock.patch.object(send, "probe_video", return_value=(640, 360, 3.0)), \
             mock.patch.object(send, "_extract_frame", side_effect=fake_frame):
            resp, meta = send.send_group_media(GID, path, "video")
        self.assertEqual(calls["chunks"], 3)
        d = calls["send"]
        self.assertEqual(d["media_type"], "10")
        self.assertEqual(d["fids"], "VFID")
        ann = json.loads(d["annotations"])
        self.assertEqual(ann["video_pic_fid"], "COVERFID")
        self.assertEqual(resp["fids"], ["VFID"])       # 响应补 fid
        ann2 = resp["annotations"]
        if isinstance(ann2, str):
            ann2 = json.loads(ann2)
        self.assertEqual(ann2["video_pic_fid"], "COVERFID")
        os.remove(path)

    def test_video_over_five_minutes_rejected(self):
        path = _tmpfile(".mp4", 1000)
        with mock.patch.object(send, "probe_video", return_value=(640, 360, 301.0)):
            with self.assertRaises(send.SendError):
                send.send_group_media(GID, path, "video")
        os.remove(path)


class HelpersTest(unittest.TestCase):
    def test_detect_kind(self):
        self.assertEqual(send.detect_kind("a.JPG"), "image")
        self.assertEqual(send.detect_kind("a.mp4"), "video")
        self.assertEqual(send.detect_kind("a.pdf"), "file")
        self.assertEqual(send.detect_kind("a.heic"), "image")

    def test_enrich_resp_keeps_existing(self):
        r = send._enrich_resp({"fids": ["X"], "media_type": 5}, fid="Y", media_type=1)
        self.assertEqual(r["fids"], ["X"])
        self.assertEqual(r["media_type"], 5)

    def test_enrich_resp_fills_missing(self):
        r = send._enrich_resp({"id": 1}, fid="Y", media_type=1,
                              annotations={"video_pic_fid": "Z"})
        self.assertEqual(r["fids"], ["Y"])
        self.assertEqual(r["media_type"], 1)
        self.assertEqual(r["annotations"], {"video_pic_fid": "Z"})

    def test_enriched_response_parses_to_media_message(self):
        """补 fid 之后解析器要能算出媒体地址（否则落库的图片/视频是空壳）。"""
        from weibo_im.parser import parse_message
        raw = send._enrich_resp({
            "id": 5, "gid": GID, "type": 321, "time": 1795446000,
            "content": "分享图片", "from_user": {"id": 1, "screen_name": "x"},
            "media_type": 1,
        }, fid="FID1", media_type=1)
        pm = parse_message(raw, GID)
        self.assertEqual(pm["fid"], "FID1")
        self.assertIn("fid=FID1", pm["media_orig_url"])
        self.assertEqual(pm["media_type"], 1)


class FinalSendVerifyTest(unittest.TestCase):
    """最终发送验收：HTTP 200 的 result=false / 缺少消息 ID 都不能算成功。"""

    def test_send_timeout_is_unconfirmed_without_retry(self):
        for fn in (send.send_group_text, send.send_dm_text):
            with self.subTest(fn=fn.__name__), mock.patch.object(send, "_session") as session:
                post = session.return_value.post
                post.side_effect = send.requests.ReadTimeout()
                with self.assertRaises(send.SendUnconfirmed) as ctx:
                    fn(GID, "hi")
                post.assert_called_once()
                self.assertEqual(ctx.exception.code, "send_unconfirmed")
                self.assertIn("核对聊天记录", str(ctx.exception))

    def test_upload_init_timeout_is_still_a_failure(self):
        session = mock.Mock()
        session.post.side_effect = send.requests.ReadTimeout()
        with self.assertRaises(send.SendError) as ctx:
            send._post(session, "unused", {}, what="初始化上传")
        self.assertEqual(ctx.exception.code, "send_failed")

    def test_http200_result_false_is_explicit_rejection(self):
        fake = FakeSession(lambda url, kw: {"result": False, "error_code": 99999})
        with mock.patch.object(send, "_session", return_value=fake):
            with self.assertRaises(send.SendError) as ctx:
                send.send_group_text(GID, "hi")
        self.assertNotIsInstance(ctx.exception, send.SendUnconfirmed)
        self.assertEqual(ctx.exception.code, "send_failed")
        self.assertIn("result=false", str(ctx.exception))
        self.assertIn("99999", str(ctx.exception))

    def test_missing_message_id_is_unconfirmed_not_success(self):
        fake = FakeSession(lambda url, kw: {"result": True, "mid": "", "item": None})
        with mock.patch.object(send, "_session", return_value=fake):
            with self.assertRaises(send.SendUnconfirmed) as ctx:
                send.send_group_text(GID, "hi")
        self.assertEqual(ctx.exception.code, "send_unconfirmed")
        self.assertIn("核对", str(ctx.exception))
        self.assertIn("不要连续重试", str(ctx.exception))

    def test_image_final_rejection_raises(self):
        path = _tmpfile(".png", 10)
        fake = FakeSession(lambda url, kw: {"result": False, "error_code": 99999})
        with mock.patch.object(send, "_session", return_value=fake), \
             mock.patch.object(send, "_upload_attachment", return_value="FID"):
            with self.assertRaises(send.SendError):
                send.send_group_media(GID, path, "image")
        os.remove(path)

    def test_video_final_rejection_raises(self):
        path = _tmpfile(".mp4", 10)
        fake = FakeSession(lambda url, kw: {"result": False, "error_code": 99999})
        with mock.patch.object(send, "_session", return_value=fake), \
             mock.patch.object(send, "_upload_video", return_value=("VFID", "")):
            with self.assertRaises(send.SendError):
                send.send_group_media(GID, path, "video")
        os.remove(path)


class _SendReq:
    def __init__(self, body):
        self.headers = {}
        self._body = body

    async def json(self):
        return self._body


class RecallTest(unittest.TestCase):
    """撤回（webim/groupchat/recall.json）：请求形状、成功语义、失败文案。"""

    def _post(self, upstream):
        seen = {}

        def handler(url, kw):
            seen["url"] = url
            seen["data"] = kw.get("data")
            return upstream

        fake = FakeSession(handler)
        with mock.patch.object(send, "_session", return_value=fake):
            out = send.recall_group_message(GID, "5000000000000001")
        return out, seen

    def test_recall_payload(self):
        out, seen = self._post({"result": True, "info": {"id": 5000000000000001,
                                                         "recall_text": "你撤回了一条消息"}})
        self.assertTrue(out["result"])
        self.assertTrue(seen["url"].endswith("/webim/groupchat/recall.json"))
        self.assertEqual(seen["data"]["gid"], str(GID))
        self.assertEqual(seen["data"]["mid"], "5000000000000001")
        self.assertEqual(seen["data"]["source"], send.SOURCE)

    def test_recall_missing_message_is_friendly(self):
        with self.assertRaises(send.RecallError) as ctx:
            self._post({"result": False, "error_code": 21216,
                        "error": "消息不存在或已被刪除"})
        self.assertEqual(ctx.exception.code, "recall_failed")
        self.assertIn("不存在", str(ctx.exception))

    def test_recall_over_three_minutes_is_friendly(self):
        with self.assertRaises(send.RecallError) as ctx:
            self._post({"result": False,
                        "error": "recall msg not allowed, over 3 mins!"})
        self.assertIn("3 分钟", str(ctx.exception))

    def test_recall_cookie_expired(self):
        with self.assertRaises(send.CookieExpiredError):
            self._post({"error": "auth by Null spi!", "error_code": 21301})

    def test_recall_bad_mid_rejected_without_request(self):
        fake = FakeSession(lambda url, kw: {})
        with mock.patch.object(send, "_session", return_value=fake):
            with self.assertRaises(send.RecallError):
                send.recall_group_message(GID, "abc")
        self.assertEqual(fake.calls, [])


class RecallApiTest(unittest.TestCase):
    """走真实 api_recall：只能撤自己的、成功回 ok、失败原样带回原因。"""

    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old_enabled = m.CFG.get("send_enabled", True)
        m.CFG["send_enabled"] = True

    def tearDown(self):
        self.m.CFG["send_enabled"] = self._old_enabled

    def _call(self, body, rows=None, upstream=None):
        def fake_recall(gid, mid, cookie=None):
            return upstream or {"result": True, "info": {"id": mid,
                                                         "recall_text": "你撤回了一条消息"}}

        with mock.patch.object(self.m.store, "fetch_by_mids",
                               return_value=(rows or [])), \
             mock.patch.object(self.m, "_send_info",
                               return_value={"own_uid": 10000099, "own_name": "示例我"}), \
             mock.patch.object(send, "recall_group_message", side_effect=fake_recall):
            return asyncio.run(self.m.api_recall(_SendReq(body)))

    def test_only_own_messages(self):
        resp = self._call({"gid": GID, "mid": "5000000000000001"},
                          rows=[{"mid": "5000000000000001", "sender_id": 1000000001}])
        d = json.loads(bytes(resp.body).decode("utf-8"))
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(d["code"], "not_owner")

    def test_success_returns_ok(self):
        resp = self._call({"gid": GID, "mid": "5000000000000001"})
        d = json.loads(bytes(resp.body).decode("utf-8"))
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(d["ok"])
        self.assertEqual(d["mid"], "5000000000000001")
        self.assertEqual(d["recalled_by"], "示例我")

    def test_upstream_error_is_502(self):
        def boom(gid, mid, cookie=None):
            raise send.RecallError("微博不允许撤回超过 3 分钟的消息")
        with mock.patch.object(self.m.store, "fetch_by_mids", return_value=[]), \
             mock.patch.object(self.m, "_send_info", return_value={"own_uid": 1}), \
             mock.patch.object(send, "recall_group_message", side_effect=boom):
            resp = asyncio.run(self.m.api_recall(_SendReq({"gid": GID, "mid": "5000000000000001"})))
        d = json.loads(bytes(resp.body).decode("utf-8"))
        self.assertEqual(resp.status_code, 502)
        self.assertEqual(d["code"], "recall_failed")
        self.assertIn("3 分钟", d["error"])


class SendApiFinalRejectionTest(unittest.TestCase):
    """走真实 api_send_text：明确拒绝 / 结果未知都不能返回 ok。"""

    def setUp(self):
        _env.fresh_db()
        import backend.main as m
        self.m = m
        self._old_gids = list(m.CFG["watched_gids"])
        self._old_enabled = m.CFG.get("send_enabled", True)
        m.CFG["watched_gids"] = [GID]
        m.CFG["send_enabled"] = True

    def tearDown(self):
        self.m.CFG["watched_gids"] = self._old_gids
        self.m.CFG["send_enabled"] = self._old_enabled

    def _call(self, upstream):
        fake = FakeSession(lambda url, kw: upstream)
        with mock.patch.object(send, "_session", return_value=fake):
            return asyncio.run(self.m.api_send_text(
                _SendReq({"gid": GID, "text": "hi"})))

    def test_explicit_rejection_returns_no_ok_and_no_mid(self):
        resp = self._call({"result": False, "error_code": 99999})
        d = json.loads(bytes(resp.body).decode("utf-8"))
        self.assertEqual(resp.status_code, 502)
        self.assertFalse(d.get("ok", False))
        self.assertEqual(d["code"], "send_failed")
        self.assertNotIn("mid", d)
        self.assertIn("发送消息失败", d["error"])

    def test_missing_id_returns_unconfirmed(self):
        resp = self._call({"result": True, "mid": "", "item": None})
        d = json.loads(bytes(resp.body).decode("utf-8"))
        self.assertEqual(resp.status_code, 502)
        self.assertFalse(d.get("ok", False))
        self.assertEqual(d["code"], "send_unconfirmed")
        self.assertIn("核对", d["error"])
        self.assertNotIn("mid", d)


class AttitudeSendTest(unittest.TestCase):
    """表态：POST /webim/groupchat/attitude.json，type=1 表态 / 2 取消。"""

    def _call(self, data, attitude="哈哈", typ=1):
        seen = {}

        def handler(url, kw):
            seen["url"] = url
            seen["data"] = kw.get("data")
            return data

        fake = FakeSession(handler)
        with mock.patch.object(send, "_session", return_value=fake):
            out = send.send_group_attitude(GID, "9000000000000123", attitude, typ)
        return out, seen

    def test_payload_and_add(self):
        out, seen = self._call({"result": True})
        self.assertTrue(out.get("result"))
        self.assertTrue(seen["url"].endswith("/webim/groupchat/attitude.json"))
        self.assertEqual(seen["data"]["gid"], str(GID))
        self.assertEqual(seen["data"]["mid"], "9000000000000123")
        self.assertEqual(seen["data"]["attitude"], "哈哈")
        self.assertEqual(seen["data"]["type"], "1")
        self.assertEqual(seen["data"]["source"], send.SOURCE)

    def test_cancel_type(self):
        _out, seen = self._call({"result": True}, typ=2)
        self.assertEqual(seen["data"]["type"], "2")

    def test_result_false_raises(self):
        with self.assertRaises(send.AttitudeError) as ctx:
            self._call({"result": False, "error": "停用", "error_code": 20003})
        self.assertIn("停用", str(ctx.exception))

    def test_bad_inputs_do_not_hit_network(self):
        fake = FakeSession(lambda url, kw: {"result": True})
        with mock.patch.object(send, "_session", return_value=fake):
            for args in [(0, "9000000000000123", "哈哈", 1),
                         (GID, "abc", "哈哈", 1),
                         (GID, "9000000000000123", "", 1),
                         (GID, "9000000000000123", "哈[哈]", 1),
                         (GID, "9000000000000123", "哈哈", 3)]:
                with self.assertRaises(send.AttitudeError):
                    send.send_group_attitude(*args)
        self.assertEqual(fake.calls, [], "参数不合法时不能发请求")

    def test_cookie_expired(self):
        fake = FakeSession(lambda url, kw: {"error_code": 21301})
        with mock.patch.object(send, "_session", return_value=fake):
            with self.assertRaises(send.CookieExpiredError):
                send.send_group_attitude(GID, "9000000000000123", "哈哈", 1)


class AttitudeValuesTest(unittest.TestCase):
    """允许的表态值来自 /webim/query_primary_info.json 的 attitude_config。"""

    def test_reads_attitude_config(self):
        fake = mock.Mock()
        fake.get.return_value = FakeResp({"attitude_config": {"attitudes": ["哈哈", "鼓掌", "", "哈哈"]}})
        with mock.patch.object(send, "_session", return_value=fake):
            self.assertEqual(send.attitude_values(), ["哈哈", "鼓掌"])
        self.assertTrue(fake.get.call_args[0][0].endswith("/webim/query_primary_info.json"))

    def test_fallback_on_error(self):
        fake = mock.Mock()
        fake.get.side_effect = RuntimeError("boom")
        with mock.patch.object(send, "_session", return_value=fake):
            self.assertEqual(send.attitude_values(), send.ATTITUDE_FALLBACK)
        self.assertEqual(len(send.ATTITUDE_FALLBACK), 25, "官方 2026-12 是 5×5 共 25 个")


if __name__ == "__main__":
    unittest.main()
