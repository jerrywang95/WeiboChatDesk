# -*- coding: utf-8 -*-
"""抖音链接预览：手机 UA 打开分享页，解析 window._ROUTER_DATA（作者/文案/时间/赞评转藏）。

不联网：mock requests.get，用最小 _ROUTER_DATA 夹具。
"""
from __future__ import annotations

import json
import unittest
from unittest import mock

from backend import linkpreview as lp

ITEM = {
    "aweme_id": "7694639401728576802",
    "desc": "标题文案 #话题",
    "create_time": 1791547859,
    "author": {"nickname": "示例作者", "unique_id": "12345"},
    "statistics": {"digg_count": 202786, "comment_count": 6472,
                   "share_count": 116405, "collect_count": 35579},
    "video": {"duration": 323334},
}


def router_html(item=None, key="videoInfoRes"):
    payload = {"loaderData": {"video_(id)/page": {key: {"item_list": [item or ITEM]}}}}
    return ("<html><script>window._ROUTER_DATA = "
            + json.dumps(payload, ensure_ascii=False) + ";</script></html>")


class FakeResp:
    def __init__(self, html="", status_code=200, url=""):
        self.status_code = status_code
        self.content = html.encode("utf-8")
        self.text = html
        self.url = url


class DouyinPreviewTest(unittest.TestCase):
    def test_hosts(self):
        self.assertTrue(lp.is_douyin_url("https://v.douyin.com/Dbkq0FEvNWE/"))
        self.assertTrue(lp.is_douyin_url("https://www.iesdouyin.com/share/video/1"))
        self.assertTrue(lp.is_douyin_url("https://www.douyin.com/video/1"))
        self.assertFalse(lp.is_douyin_url("https://example.com/video/1"))
        self.assertFalse(lp.is_douyin_url("https://notdouyin.com/x"))

    def test_router_item_from_share_page(self):
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(router_html())) as get:
            out = lp._douyin("https://v.douyin.com/Dbkq0FEvNWE/")
        self.assertTrue(out["ok"])
        self.assertEqual(out["kind"], "douyin")
        self.assertEqual(out["desc"], "标题文案 #话题")
        self.assertEqual(out["author"], "示例作者")
        self.assertEqual(out["author_uid"], "12345")
        self.assertEqual(out["created"], 1791547859)
        self.assertEqual(out["stats"], {"like": 202786, "comment": 6472,
                                        "share": 116405, "collect": 35579})
        self.assertEqual(out["duration"], 323334)
        # 用手机 UA（桌面 UA 会被打回没有 _ROUTER_DATA 的 SPA 页）
        kwargs = get.call_args.kwargs
        self.assertIn("iPhone", kwargs["headers"]["User-Agent"])

    def test_note_page(self):
        html = router_html(key="noteInfoRes")
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(html)):
            out = lp._douyin("https://v.douyin.com/Zh3eKsfD5T8/")
        self.assertTrue(out["ok"])
        self.assertEqual(out["author"], "示例作者")

    def test_web_video_url_switches_to_share_page(self):
        # www.douyin.com/video/<id> 本身是 SPA：改为直接请求 iesdouyin 分享页
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(router_html())) as get:
            out = lp._douyin("https://www.douyin.com/video/7694639401728576802")
        self.assertTrue(out["ok"])
        self.assertEqual(get.call_args.args[0],
                         "https://www.iesdouyin.com/share/video/7694639401728576802/")

    def test_short_link_landing_on_spa_retries_share_page(self):
        r1 = FakeResp("<html>spa</html>", url="https://www.douyin.com/video/7694639401728576802")
        r2 = FakeResp(router_html())
        with mock.patch.object(lp.requests, "get", side_effect=[r1, r2]) as get:
            out = lp._douyin("https://v.douyin.com/Dbkq0FEvNWE/")
        self.assertTrue(out["ok"])
        self.assertEqual(get.call_count, 2)
        self.assertEqual(get.call_args_list[1].args[0],
                         "https://www.iesdouyin.com/share/video/7694639401728576802/")

    def test_failures_not_ok(self):
        with mock.patch.object(lp.requests, "get", return_value=FakeResp("<html>no router</html>")):
            self.assertFalse(lp._douyin("https://v.douyin.com/xxx/")["ok"])
        with mock.patch.object(lp.requests, "get", side_effect=OSError("boom")):
            self.assertFalse(lp._douyin("https://v.douyin.com/xxx/")["ok"])

    def test_fetch_preview_routes_douyin_away_from_generic(self):
        with mock.patch.object(lp, "_douyin", return_value={"ok": True, "kind": "douyin"}) as dy, \
             mock.patch.object(lp, "_generic") as gen:
            out = lp.fetch_preview("https://v.douyin.com/Dbkq0FEvNWE/")
        self.assertTrue(out["ok"])
        dy.assert_called_once()
        gen.assert_not_called()


if __name__ == "__main__":
    unittest.main()
