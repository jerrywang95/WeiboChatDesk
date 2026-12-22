# -*- coding: utf-8 -*-
"""分享链接默认 HTTPS：后端 JSON 输出与 URL 归一化回归（合成数据，不联网）。"""
from __future__ import annotations

import json
import unittest

from . import _env
from backend import store
from backend.linkpreview import _safe_page_url
from backend.shareurls import share_https_url


def uo(*items):
    return json.dumps(list(items), ensure_ascii=False)


def row(**kw):
    d = {
        "id": 1, "mid": "100", "gid": _env.DEFAULT_GID, "msg_type": 321,
        "msg_type_name": "普通消息", "media_type": 14, "sender_id": 1,
        "sender_name": "甲", "text": "", "fid": "", "media_orig_url": "",
        "media_local_path": "", "url_objects": "[]", "pic_infos": "[]",
        "template": "", "template_data": "{}", "recall_mids": "[]",
        "recall_by": "", "created_at": 1700000000000, "raw_json": "{}",
    }
    d.update(kw)
    return d


class ShareUrlTest(unittest.TestCase):
    def test_upgrade_official_hosts_and_preserve_tail(self):
        cases = {
            "http://weibo.com/1/Abc?x=1&y=%2F#frag": "https://weibo.com/1/Abc?x=1&y=%2F#frag",
            "http://www.weibo.com/a": "https://www.weibo.com/a",
            "http://weibo.cn/a": "https://weibo.cn/a",
            "http://m.weibo.cn/status/1": "https://m.weibo.cn/status/1",
            "http://video.weibo.com/show?fid=1": "https://video.weibo.com/show?fid=1",
            "http://h5.video.weibo.com/show/1": "https://h5.video.weibo.com/show/1",
            "http://t.cn/A6abc?x=1#f": "https://t.cn/A6abc?x=1#f",
            "http://WEIBO.COM/Up": "https://WEIBO.COM/Up",
            "HTTP://WEIBO.COM/Up": "https://WEIBO.COM/Up",
            "http://weibo.com/%E4%B8%AD": "https://weibo.com/%E4%B8%AD",
        }
        for src, want in cases.items():
            self.assertEqual(share_https_url(src), want, src)

    def test_untouched(self):
        same = [
            "https://weibo.com/a",
            "ftp://weibo.com/a",
            "http://example.com/?u=http://weibo.com/a",
            "http://weibo.com.evil.example/a",
            "http://evilweibo.com/a",
            "http://m.weibo.cn.evil.example/a",
            "http://weibo.com.cn/a",
            "http://weibo.com./a",
            "http://***@weibo.com/a",
            "http://weibo.com@evil.example/a",
            "http://weibo.com:80/a",
            "http://weibo.com:8080/a",
            "http://weibo.com:/a",
            "http://weibo.com/a b",
            "http://weibo.com/a\\b",
            "http://weibo.com/a\x00b",
            "http://weibo.com/a\n",
            "",
            None,
        ]
        for src in same:
            self.assertEqual(share_https_url(src), src, repr(src))

    def test_linkpreview_page_url(self):
        self.assertEqual(_safe_page_url("http://weibo.com/1/Abc?x=1#f", "x"),
                         "https://weibo.com/1/Abc?x=1#f")
        self.assertEqual(_safe_page_url("browser", "http://t.cn/A6abc"),
                         "https://t.cn/A6abc")
        self.assertEqual(_safe_page_url("https://weibo.com/a", "x"),
                         "https://weibo.com/a")


class BackendJsonTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        self.cfg = {"media_root": str(_env.TMP / "media")}

    def enrich(self, **kw):
        return store.enrich_row(row(**kw), self.cfg)

    def test_weibo_card_rt_chain_author_home_links(self):
        # 转发链每层都要带作者 uid/主页 url，供前端高亮并跳转个人主页
        st = {
            "mid": "1000000000000003", "user": {"id": 1003, "screen_name": "丙"},
            "text": "最内层原文",
        }
        st2 = {
            "mid": "1000000000000002", "user": {"id": 1002, "screen_name": "乙"},
            "text": "转发 @甲 的内容", "retweeted_status": st,
        }
        st1 = {
            "mid": "1000000000000001", "user": {"id": "1001", "screen_name": "甲"},
            "text": "转发微博", "retweeted_status": st2,
        }
        m = self.enrich(url_objects=uo({
            "url_ori": "http://weibo.com/1/Abc",
            "status": st1,
        }))
        c = m["cards"][0]
        self.assertEqual(c["author_uid"], "1001")
        self.assertEqual(c["author_url"], "https://weibo.com/u/1001")
        rt = c["rt"]
        self.assertEqual(rt["author"], "乙")
        self.assertEqual(rt["author_uid"], "1002")
        self.assertEqual(rt["author_url"], "https://weibo.com/u/1002")
        self.assertEqual(rt["rt"]["author"], "丙")
        self.assertEqual(rt["rt"]["author_uid"], "1003")
        self.assertEqual(rt["rt"]["author_url"], "https://weibo.com/u/1003")

    def test_weibo_card_long_url(self):
        m = self.enrich(url_objects=uo({
            "url_ori": "http://t.cn/A6abc",
            "info": {"url_long": "http://weibo.com/1/Abc?x=1&y=%2F#frag"},
            "status": {"mid": "1000000000000001", "user": {"id": 1, "screen_name": "甲"},
                       "text": "正文"},
        }))
        self.assertEqual(m["cards"][0]["url"],
                         "https://weibo.com/1/Abc?x=1&y=%2F#frag")
        self.assertEqual(m["cards"][0]["rt"] if "rt" in m["cards"][0] else "",
                         "")

    def test_tcn_expansion_and_short_fallback(self):
        m = self.enrich(url_objects=uo({
            "url_ori": "http://t.cn/A6abc",
            "info": {"url_long": "http://weibo.com/1/Abc?x=1#f"},
        }))
        self.assertEqual(m["cards"][0]["url"], "https://weibo.com/1/Abc?x=1#f")
        m2 = self.enrich(url_objects=uo({
            "url_ori": "", "info": {"url_short": "http://t.cn/A6xyz"}}))
        self.assertEqual(m2["cards"][0]["url"], "https://t.cn/A6xyz")
        m3 = self.enrich(url_objects=uo({
            "url_ori": "http://T.CN/A6abc",
            "info": {"url_long": "HTTP://WEIBO.COM/1/Abc"},
        }))
        self.assertEqual(m3["cards"][0]["url"], "https://WEIBO.COM/1/Abc")

    def test_third_party_lookalike_and_walk(self):
        m = self.enrich(url_objects=uo({
            "url_ori": "http://example.com/a?x=1#f",
            "info": {"url_long": "http://example.com/b"},
        }))
        self.assertEqual(m["cards"][0]["url"], "http://example.com/a?x=1#f")
        nested = self.enrich(url_objects=uo({
            "url_ori": "http://example.com/?redirect=https://t.cn/sample",
            "info": {"url_long": "http://weibo.com/other"},
        }))
        self.assertEqual(nested["cards"][0]["url"], "http://example.com/?redirect=https://t.cn/sample")
        m2 = self.enrich(url_objects=uo({
            "url_ori": "http://weibo.com.evil.example/a",
        }))
        self.assertEqual(m2["cards"][0]["url"], "http://weibo.com.evil.example/a")
        m3 = self.enrich(url_objects=uo({
            "object": {"url": "http://m.weibo.cn/status/1?x=1#f"}}))
        self.assertEqual(m3["cards"][0]["url"], "https://m.weibo.cn/status/1?x=1#f")

    def test_video_share_href_and_media_untouched(self):
        v = self.enrich(media_type=13, text="http://t.cn/A6vid", url_objects=uo({
            "url_ori": "http://t.cn/A6vid",
            "object": {
                "object_type": "video",
                "object": {
                    "id": "9000:0000000000000001",
                    "target_url": "http://video.weibo.com/show?fid=9000:1&x=1#f",
                    "display_name": "视频",
                },
            },
        }))
        self.assertEqual(v["kind"], "video")
        self.assertEqual(v["video"]["href"],
                         "https://video.weibo.com/show?fid=9000:1&x=1#f")
        self.assertTrue(v["video"]["play"].startswith("/api/video?oid="))
        self.assertEqual(v["text"], "http://t.cn/A6vid")   # 原文不动

        # media_type=13 是混合类型：没有 video 对象的（公众号文章等网页卡片）应归为 card
        link = self.enrich(media_type=13, text="分享",
                           url_objects=uo({"url_ori": "http://t.cn/A6x",
                                           "info": {"url_long": "http://weibo.cn/a?x=1#f"}}))
        self.assertEqual(link["kind"], "card")
        self.assertEqual(link["cards"][0]["url"], "https://weibo.cn/a?x=1#f")
        article = self.enrich(media_type=13, text="http://t.cn/A6wx",
                              url_objects=uo({"url_ori": "https://mp.weixin.qq.com/s/abc",
                                              "object": {"object_type": "webpage",
                                                         "object": {"object_type": "webpage",
                                                                    "target_url": "https://mp.weixin.qq.com/s/abc",
                                                                    "display_name": "一篇公众号文章"}}}))
        self.assertEqual(article["kind"], "card")
        self.assertEqual(article["cards"][0]["url"], "https://mp.weixin.qq.com/s/abc")

        txt = self.enrich(media_type=13, text="http://t.cn/A6txt?x=1#f")
        self.assertEqual(txt["video"]["href"], "https://t.cn/A6txt?x=1#f")

        native = self.enrich(media_type=10,
                             media_orig_url="https://upload.api.weibo.com/2/mss/msget?fid=1&source=2")
        self.assertEqual(native["video"]["play"],
                         "/api/video?u=https%3A%2F%2Fupload.api.weibo.com%2F2%2Fmss%2Fmsget%3Ffid%3D1%26source%3D2")

    def test_text_untouched(self):
        text = "看 http://weibo.com/a?x=1#f 和 http://example.com/b"
        m = self.enrich(text=text)
        self.assertEqual(m["text"], text)
        self.assertEqual(m["own_text"], text)


if __name__ == "__main__":
    unittest.main()
