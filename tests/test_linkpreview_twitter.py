# -*- coding: utf-8 -*-
"""X / Twitter 链接预览：页面只给 JS 壳，走官方 oEmbed 拿作者和推文正文。

不联网：mock requests.get，用最小 oEmbed 夹具。
"""
from __future__ import annotations

import unittest
from unittest import mock

from backend import linkpreview as lp

OEMBED = {
    "url": "https://x.com/dotey/status/2130503882073665827",
    "author_name": "宝玉",
    "author_url": "https://x.com/dotey",
    "html": ('<blockquote class="twitter-tweet"><p lang="zh" dir="ltr">第一行<br><br>'
             '第二行 &amp; <a href="https://t.co/x">t.co/x</a></p>&mdash; 宝玉 (@dotey) '
             '<a href="https://x.com/i/status/2130503882073665827">date</a></blockquote>'),
}


class FakeResp:
    def __init__(self, status_code=200, data=None):
        self.status_code = status_code
        self._data = data or {}

    def json(self):
        return self._data


class TwitterPreviewTest(unittest.TestCase):
    def test_hosts(self):
        self.assertTrue(lp.is_twitter_url("https://x.com/dotey/status/1"))
        self.assertTrue(lp.is_twitter_url("https://twitter.com/dotey/status/1"))
        self.assertFalse(lp.is_twitter_url("https://weibo.com/1/abc"))
        self.assertFalse(lp.is_twitter_url("https://notx.com/dotey/status/1"))

    def test_oembed_text_and_title(self):
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(200, OEMBED)) as get:
            out = lp._twitter("https://x.com/dotey/status/2130503882073665827")
        self.assertTrue(out["ok"])
        self.assertEqual(out["title"], "宝玉 (@dotey) on X")
        self.assertEqual(out["desc"], "第一行\n\n第二行 & t.co/x")
        self.assertEqual(out["text"], out["desc"])
        self.assertEqual(out["site"], "X")
        self.assertNotIn("宝玉 (@dotey)", out["desc"])          # 只取 <p>，不带署名
        args, kwargs = get.call_args
        self.assertEqual(args[0], "https://publish.twitter.com/oembed")
        self.assertEqual(kwargs["params"]["url"], "https://x.com/i/status/2130503882073665827")

    def test_not_tweet_url_fails_without_network(self):
        with mock.patch.object(lp.requests, "get") as get:
            self.assertFalse(lp._twitter("https://x.com/dotey")["ok"])
            self.assertFalse(lp._twitter("https://x.com/dotey/status/abc")["ok"])
            get.assert_not_called()

    def test_oembed_failure_not_ok(self):
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(404, {})):
            self.assertFalse(lp._twitter("https://x.com/dotey/status/1")["ok"])
        with mock.patch.object(lp.requests, "get", side_effect=OSError("boom")):
            self.assertFalse(lp._twitter("https://x.com/dotey/status/1")["ok"])

    def test_fetch_preview_routes_twitter_away_from_generic(self):
        with mock.patch.object(lp, "_expand_short", side_effect=lambda *a, **k: a[0]), \
             mock.patch.object(lp, "_twitter", return_value={"ok": True, "kind": "web"}) as tw, \
             mock.patch.object(lp, "_generic") as gen:
            out = lp.fetch_preview("https://x.com/dotey/status/2130503882073665827")
        self.assertTrue(out["ok"])
        tw.assert_called_once()
        gen.assert_not_called()


if __name__ == "__main__":
    unittest.main()
