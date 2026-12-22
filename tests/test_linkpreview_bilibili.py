# -*- coding: utf-8 -*-
"""B 站链接预览：b23.tv 短链 → BV 号 → web-interface/view 公开接口（结构化字段）。

不联网：mock requests.get，用最小接口 JSON 夹具。
"""
from __future__ import annotations

import unittest
from typing import Any
from unittest import mock

from backend import linkpreview as lp

VIEW: dict[str, Any] = {
    "code": 0,
    "message": "OK",
    "data": {
        "bvid": "BV1xfUfzmENR",
        "aid": 117823250698272,
        "title": "接入Skydive后，真正的豆包手机出现了",
        "desc": "-",
        "pic": "http://i1.hdslb.com/bfs/archive/cover.jpg",
        "duration": 59,
        "pubdate": 1797840323,
        "owner": {"mid": 1495235077, "name": "小鹤的播客仓库"},
        "stat": {"view": 65526, "danmaku": 33, "like": 2633, "coin": 205,
                 "favorite": 1903, "share": 1986, "reply": 373},
    },
}


class FakeResp:
    def __init__(self, url="", payload=None, status_code=200):
        self.url = url
        self.status_code = status_code
        self._payload = payload if payload is not None else {}

    def json(self):
        return self._payload

    def close(self):
        pass


class BilibiliPreviewTest(unittest.TestCase):
    def test_hosts(self):
        self.assertTrue(lp.is_bilibili_url("https://b23.tv/6huF8AJ"))
        self.assertTrue(lp.is_bilibili_url("https://www.bilibili.com/video/BV1xfUfzmENR/?x=1"))
        self.assertTrue(lp.is_bilibili_url("https://m.bilibili.com/video/BV1xfUfzmENR"))
        self.assertFalse(lp.is_bilibili_url("https://example.com/video/BV1xfUfzmENR"))
        self.assertFalse(lp.is_bilibili_url("https://notbilibili.com/x"))

    def test_short_link_resolves_bvid_and_calls_api(self):
        seq = [
            FakeResp(url="https://www.bilibili.com/video/BV1xfUfzmENR/?spm_id_from=x&share_source=copy"),
            FakeResp(payload=VIEW),
        ]
        with mock.patch.object(lp.requests, "get", side_effect=seq) as get:
            out = lp._bilibili("https://b23.tv/6huF8AJ")
        self.assertTrue(out["ok"])
        self.assertEqual(out["kind"], "bilibili")
        self.assertEqual(out["bvid"], "BV1xfUfzmENR")
        self.assertEqual(out["title"], "接入Skydive后，真正的豆包手机出现了")
        self.assertEqual(out["desc"], "")           # "-" 视为空简介
        self.assertEqual(out["text"], "")
        self.assertEqual(out["author"], "小鹤的播客仓库")
        self.assertEqual(out["author_uid"], "1495235077")
        self.assertEqual(out["created"], 1797840323)
        self.assertEqual(out["duration"], 59)
        self.assertEqual(out["stats"], {"view": 65526, "danmaku": 33, "like": 2633,
                                        "coin": 205, "favorite": 1903, "share": 1986,
                                        "reply": 373})
        self.assertEqual(out["image"], "https://i1.hdslb.com/bfs/archive/cover.jpg")
        self.assertEqual(out["url"], "https://www.bilibili.com/video/BV1xfUfzmENR")
        self.assertEqual(get.call_count, 2)
        api_call = get.call_args_list[1]
        self.assertEqual(api_call.args[0], "https://api.bilibili.com/x/web-interface/view")
        self.assertEqual(api_call.kwargs["params"], {"bvid": "BV1xfUfzmENR"})
        self.assertTrue(api_call.kwargs["headers"]["Referer"].startswith("https://www.bilibili.com"))

    def test_direct_bv_url_skips_redirect(self):
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(payload=VIEW)) as get:
            out = lp._bilibili("https://www.bilibili.com/video/BV1xfUfzmENR/")
        self.assertTrue(out["ok"])
        self.assertEqual(get.call_count, 1)

    def test_keeps_real_desc(self):
        view = {"code": 0, "data": {**VIEW["data"], "desc": "这是视频简介"}}
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(payload=view)):
            out = lp._bilibili("https://www.bilibili.com/video/BV1xfUfzmENR")
        self.assertEqual(out["desc"], "这是视频简介")
        self.assertEqual(out["text"], "这是视频简介")

    def test_failures_not_ok(self):
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(payload={"code": -404})):
            self.assertFalse(lp._bilibili("https://www.bilibili.com/video/BV1xfUfzmENR")["ok"])
        with mock.patch.object(lp.requests, "get", side_effect=OSError("boom")):
            self.assertFalse(lp._bilibili("https://b23.tv/x")["ok"])
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(url="https://example.com/nope")):
            self.assertFalse(lp._bilibili("https://b23.tv/x")["ok"])

    def test_fetch_preview_routes_bilibili_and_falls_back_to_generic(self):
        with mock.patch.object(lp, "_bilibili", return_value={"ok": True, "kind": "bilibili"}) as bil, \
             mock.patch.object(lp, "_generic") as gen:
            out = lp.fetch_preview("https://b23.tv/6huF8AJ")
        self.assertTrue(out["ok"])
        bil.assert_called_once()
        gen.assert_not_called()
        with mock.patch.object(lp, "_bilibili", return_value={"ok": False}) as bil2, \
             mock.patch.object(lp, "_generic", return_value={"ok": True, "kind": "web"}) as gen2:
            out2 = lp.fetch_preview("https://b23.tv/6huF8AJ")
        self.assertEqual(out2["kind"], "web")
        bil2.assert_called_once()
        gen2.assert_called_once()


if __name__ == "__main__":
    unittest.main()
