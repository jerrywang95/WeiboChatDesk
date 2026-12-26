# -*- coding: utf-8 -*-
"""微博博文正文里的内联链接：HTML 的 <a>（视频页 / 话题搜索）要结构化带出（不联网）。"""
from __future__ import annotations

import unittest
from unittest import mock

from . import _env
from backend import store, linkpreview

HTML = (
    '<a href="https://s.weibo.com/weibo?q=%23%E5%8A%A9%E6%8E%A8%E5%99%A8%E6%8D%95%E8%8E%B7%E6%88%90%E5%8A%9F%23&amp;from=1"'
    ' target="_blank">#助推器捕获成功#</a> Michael Baylor 发布视频：助推器捕获成功。<br /><br />'
    '编译自 X 推文（含视频）：Michael Baylor（<a href=/n/michaelbaylor usercard="name=@michaelbaylor">@michaelbaylor</a>） '
    '<a target="_blank" href="https://video.weibo.com/show?fid=1034:5378802067636229">'
    '<img class="icon-link" title="http://t.cn/AXQ8RBgl" src="https://h5.sinaimg.cn/x.png"/>Steed的围脖的微博视频</a> '
    '<a href="javascript:alert(1)">坏链接</a>'
)


class InlineLinksTest(unittest.TestCase):
    def test_repost_photo_limits_redirects(self):
        redirect = mock.MagicMock(is_redirect=True)
        redirect.headers = {"Location": "https://photo.weibo.com/h5/repost/reppic_id/1022:123"}
        page = mock.MagicMock(is_redirect=False)
        page.iter_content.return_value = iter([b'<div class="img-box"><img\n src="https://wx4.sinaimg.cn/bmiddle/test.jpg"></div>'])
        with mock.patch.object(linkpreview.requests, "get") as get:
            get.return_value.__enter__.side_effect = [redirect, page]
            self.assertEqual(linkpreview.repost_photo("https://t.cn/test")["image"], "https://wx4.sinaimg.cn/bmiddle/test.jpg")
            self.assertNotIn("Cookie", get.call_args.kwargs["headers"])
            redirect.headers["Location"] = "https://example.org/"
            get.return_value.__enter__.side_effect = [redirect]
            self.assertFalse(linkpreview.repost_photo("https://t.cn/test")["ok"])
            self.assertEqual(get.call_count, 3)
    def test_extracts_video_and_topic_links(self):
        links = store.inline_links(HTML)
        self.assertEqual([x["text"] for x in links], ["#助推器捕获成功#", "Steed的围脖的微博视频"])
        self.assertEqual(
            links[0]["url"],
            "https://s.weibo.com/weibo?q=%23%E5%8A%A9%E6%8E%A8%E5%99%A8%E6%8D%95%E8%8E%B7%E6%88%90%E5%8A%9F%23&from=1",
        )
        self.assertEqual(links[1]["url"], "https://video.weibo.com/show?fid=1034:5378802067636229")

    def test_skips_relative_mentions_and_javascript(self):
        links = store.inline_links(HTML)
        self.assertFalse(any("michaelbaylor" in x["text"] for x in links))
        self.assertFalse(any(x["url"].startswith("javascript") for x in links))

    def test_status_brief_carries_links_and_plain_text(self):
        b = store._status_brief({
            "user": {"id": 1649586835, "screen_name": "Steed的围脖"},
            "text": HTML,
            "mid": "5378802165219790",
            "created_at": "Tue Dec 22 05:50:32 +0800 2026",
        })
        self.assertEqual(b["author"], "Steed的围脖")
        self.assertIn("Steed的围脖的微博视频", b["text"])
        self.assertNotIn("<a", b["text"])
        self.assertEqual(len(b["links"]), 2)
        self.assertEqual(b["links"][1]["text"], "Steed的围脖的微博视频")

    def test_status_brief_without_links_omits_field(self):
        b = store._status_brief({"user": {"id": 1, "screen_name": "甲"}, "text": "普通正文", "mid": "1"})
        self.assertNotIn("links", b)

    def test_weibo_ajax_and_longtext_preview_include_links(self):
        class Resp:
            def __init__(self, d):
                self._d = d
            def json(self):
                return self._d

        ajax = {"text": HTML + "...", "user": {"id": 1649586835, "screen_name": "Steed的围脖"}, "isLongText": True}
        longtext = {"data": {"longTextContent": HTML + " 展开后的长文"}}
        with mock.patch.object(linkpreview.requests, "get", side_effect=[Resp(ajax), Resp(longtext)]):
            data = linkpreview._weibo_preview("Rx40glTUa", {}, "https://weibo.com/1649586835/Rx40glTUa")
        self.assertTrue(data.get("ok"))
        self.assertEqual(len(data.get("links") or []), 2)
        self.assertEqual(data["links"][1]["url"], "https://video.weibo.com/show?fid=1034:5378802067636229")
        self.assertIn("展开后的长文", data["text"])
        self.assertFalse(data.get("truncated"))


if __name__ == "__main__":
    unittest.main()
