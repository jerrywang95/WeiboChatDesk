# -*- coding: utf-8 -*-
"""写操作的凭证快照（P1-02）：一次读取、全程复用，校验与上游请求绝不换号。

复检脚本 `credential-snapshot-qa.py` 的场景：保留真实校验逻辑，在校验成功返回的
瞬间把模拟凭证源由 A 切到 B。旧实现校验后又读了一次 cookie，于是「校验 A、实际用 B 发」。
本文件把这条时序固化成用例，并覆盖文字/附件/表情/撤回/表态五个入口。
"""
from __future__ import annotations

import asyncio
import json
import unittest
from unittest import mock

from . import _env  # noqa: F401  （统一临时目录）
from .test_group_settings import _req
from backend import main as m

CRED_A = m._cred_hash("cookie-A")
CRED_B = m._cred_hash("cookie-B")


class _Base(unittest.TestCase):
    def setUp(self):
        self.state = ["cookie-A"]
        self.reads = []
        self._boot = m._BOOT_CRED
        self._cfg = dict(m.CFG)
        m.CFG["send_enabled"] = True
        m.CFG["watched_gids"] = [1001]
        m._BOOT_CRED = CRED_A        # 模拟「本进程第一次写操作就是 A」

    def tearDown(self):
        m._BOOT_CRED = self._boot
        m.CFG.clear()
        m.CFG.update(self._cfg)

    def fake_read(self):
        self.reads.append(self.state[0])
        return self.state[0], "mock"

    def flip_after_check(self):
        """复检脚本的手法：真实校验通过后立刻把凭证源切到 B。"""
        orig = m._check_cred

        def wrapper(sent, request=None, cookie=None):
            bad = orig(sent, request, cookie)
            self.state[0] = "cookie-B"
            return bad

        return mock.patch.object(m, "_check_cred", wrapper)

    @staticmethod
    def req(path, body=None, params=""):
        return _req("POST", body, origin="http://127.0.0.1:8799", path=path)

    def assert_snapshot_once(self):
        self.assertEqual(len(self.reads), 1, "一次写操作只准读一次 cookie：%r" % (self.reads,))


class TextSendTest(_Base):
    def test_uses_verified_snapshot_not_reread(self):
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read), \
                self.flip_after_check(), \
                mock.patch.object(m.send, "send_group_text",
                                  return_value={"id": "1", "mid": "2"}) as sent, \
                mock.patch.object(m, "_remember_sent", return_value=({}, False)), \
                mock.patch.object(m, "_sent_payload", return_value={"ok": True}):
            resp = asyncio.run(m.api_send_text(
                self.req("/api/send", {"gid": 1001, "text": "hi", "sess": CRED_A})))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(sent.call_args[0][2], "cookie-A", "必须用校验过的 A 发送")
        self.assert_snapshot_once()

    def test_stale_page_is_rejected_without_upstream(self):
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read), \
                mock.patch.object(m.send, "send_group_text") as sent:
            resp = asyncio.run(m.api_send_text(
                self.req("/api/send", {"gid": 1001, "text": "hi", "sess": CRED_B})))
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(json.loads(resp.body)["code"], "identity_changed")
        sent.assert_not_called()


def _raw_req(path: str, payload: bytes, params: dict):
    """裸 body 的 POST（附件上传走 request.stream()，不是 JSON）。"""
    from urllib.parse import urlencode
    from starlette.requests import Request

    headers = [(b"host", b"127.0.0.1:8799"),
               (b"origin", b"http://127.0.0.1:8799"),
               (b"content-length", str(len(payload)).encode("ascii"))]
    scope = {
        "type": "http", "http_version": "1.1", "method": "POST", "scheme": "http",
        "path": path, "raw_path": path.encode("ascii"),
        "query_string": urlencode(params).encode("ascii"), "headers": headers,
        "server": ("127.0.0.1", 8799), "client": ("127.0.0.1", 54321),
    }

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    return Request(scope, receive)


class UploadTest(_Base):
    def test_upload_and_final_send_share_snapshot(self):
        r = _raw_req("/api/send/upload", b"\x89PNG\r\n\x1a\nDATA",
                     {"gid": "1001", "sess": CRED_A, "name": "a.png", "kind": "image"})
        meta = {"kind": "image", "name": "a.png", "size": 12}
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read), \
                self.flip_after_check(), \
                mock.patch.object(m.send, "send_group_media",
                                  return_value=({}, meta)) as sent, \
                mock.patch.object(m, "_remember_sent", return_value=({}, False)), \
                mock.patch.object(m, "_sent_payload", return_value={"ok": True}):
            resp = asyncio.run(m.api_send_upload(r))
        self.assertEqual(resp.status_code, 200, resp.body)
        self.assertEqual(sent.call_args[0][3], "cookie-A", "上传与最终发送必须同一快照")
        self.assert_snapshot_once()


class StickerTest(_Base):
    def test_sticker_send_uses_snapshot(self):
        sticker = {"pid": "p" * 20}
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read), \
                self.flip_after_check(), \
                mock.patch.object(m.STICKERS, "resolve", return_value=(sticker, "")), \
                mock.patch.object(m.send, "send_group_sticker",
                                  return_value={"id": "1", "mid": "2"}) as sent, \
                mock.patch.object(m, "_remember_sent", return_value=({}, False)), \
                mock.patch.object(m, "_sent_payload", return_value={"ok": True}):
            resp = asyncio.run(m.api_send_sticker(
                self.req("/api/send/sticker", {"gid": 1001, "sid": "s1", "sess": CRED_A})))
        self.assertEqual(resp.status_code, 200, resp.body)
        self.assertEqual(sent.call_args[0][2], "cookie-A")
        self.assert_snapshot_once()


class RecallTest(_Base):
    def test_recall_passes_snapshot(self):
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read), \
                self.flip_after_check(), \
                mock.patch.object(m.store, "fetch_by_mids", return_value=[]), \
                mock.patch.object(m.send, "recall_group_message",
                                  return_value={"info": {"recall_text": "x"}}) as sent:
            resp = asyncio.run(m.api_recall(
                self.req("/api/recall", {"gid": 1001, "mid": "123", "sess": CRED_A})))
        self.assertEqual(resp.status_code, 200, resp.body)
        self.assertEqual(sent.call_args[0][2], "cookie-A", "撤回也要用校验过的快照")
        self.assert_snapshot_once()


class AttitudeTest(_Base):
    def test_attitude_passes_snapshot(self):
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read), \
                self.flip_after_check(), \
                mock.patch.object(m.send, "send_group_attitude",
                                  return_value={"result": True}) as sent:
            resp = asyncio.run(m.api_attitude(
                self.req("/api/attitude",
                         {"gid": 1001, "mid": "123", "attitude": "哈哈", "type": 1,
                          "sess": CRED_A})))
        self.assertEqual(resp.status_code, 200, resp.body)
        self.assertEqual(sent.call_args[0][4], "cookie-A", "表态也要用校验过的快照")
        self.assert_snapshot_once()


class SnapshotHelperTest(_Base):
    def test_write_identity_reads_once_and_returns_same_value(self):
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read):
            cookie, bad = m._write_identity(self.req("/api/send", {}), 1001, CRED_A)
        self.assertIsNone(bad)
        self.assertEqual(cookie, "cookie-A")
        self.assert_snapshot_once()

    def test_no_cookie_passes_through(self):
        self.state[0] = ""
        with mock.patch.object(m.settings, "read_cookie", side_effect=self.fake_read):
            cookie, bad = m._write_identity(self.req("/api/send", {}), 1001, "")
        self.assertIsNone(bad)
        self.assertEqual(cookie, "")


if __name__ == "__main__":
    unittest.main()
