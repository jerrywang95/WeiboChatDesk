# -*- coding: utf-8 -*-
"""微博个人主页卡片：主页链接识别 + profile/info 解析（不触网）。"""
from __future__ import annotations

import unittest
from unittest import mock

from . import _env          # noqa: F401  （临时 config / cookie）
from backend import linkpreview


class ProfileUidTest(unittest.TestCase):
    def test_accepts_profile_urls(self):
        for u in ["https://weibo.com/u/1401527553",
                  "https://weibo.com/u/1401527553?is_all=1",
                  "https://weibo.com/1401527553",
                  "http://m.weibo.com/1401527553",
                  "https://m.weibo.cn/u/1401527553",
                  "https://weibo.cn/u/1401527553/"]:
            self.assertEqual(linkpreview.weibo_profile_uid(u), "1401527553", u)

    def test_rejects_non_profile(self):
        for u in ["https://weibo.com/1401527553/AbCdEfGhi",   # 博文：uid/bid
                  "https://weibo.com/n/someone",               # 昵称主页（不是 uid）
                  "https://weibo.com/",
                  "https://weibo.com/u/",
                  "https://example.com/u/1401527553",
                  ""]:
            self.assertEqual(linkpreview.weibo_profile_uid(u), "", u)


class ProfileFetchTest(unittest.TestCase):
    def test_parse_user(self):
        resp = mock.Mock()
        resp.json.return_value = {"ok": 1, "data": {"user": {
            "id": 1401527553, "screen_name": "tombkeeper",
            "avatar_large": "https://tvax3.sinaimg.cn/a.jpg",
            "description": "简介", "followers_count": 1234436,
            "friends_count": 300, "statuses_count": 25958,
            "verified": True, "verified_reason": "科技博主",
            "location": "其他", "gender": "m"}}}
        with mock.patch.object(linkpreview.requests, "get", return_value=resp) as g:
            d = linkpreview.weibo_profile("1401527553")
        self.assertTrue(d["ok"])
        self.assertEqual(d["name"], "tombkeeper")
        self.assertEqual(d["avatar"], "https://tvax3.sinaimg.cn/a.jpg")
        self.assertEqual(d["followers"], 1234436)
        self.assertTrue(d["verified"])
        self.assertEqual(d["verified_reason"], "科技博主")
        self.assertEqual(d["profile_url"], "https://weibo.com/u/1401527553")
        self.assertTrue(g.call_args[0][0].endswith("/ajax/profile/info"))

    def test_bad_response_is_not_ok(self):
        resp = mock.Mock()
        resp.json.return_value = {"ok": 0}
        with mock.patch.object(linkpreview.requests, "get", return_value=resp):
            self.assertFalse(linkpreview.weibo_profile("1401527553")["ok"])

    def test_bad_uid(self):
        self.assertFalse(linkpreview.weibo_profile("abc")["ok"])
        self.assertFalse(linkpreview.weibo_profile("")["ok"])


if __name__ == "__main__":
    unittest.main()
