# -*- coding: utf-8 -*-
"""链接平台标记：正文短链 → 平台 key、卡片 platform 字段（合成数据，不联网）。

前端据此把裸 t.cn 短链换成「哔哩哔哩 / 小红书」品牌色标签，并把卡片徽标
从裸域名换成平台名。平台判定口径与搜索的「平台」筛选共用 store.PLATFORMS。
"""
from __future__ import annotations

import json
import unittest

from . import _env
from backend import store


def uo(*items):
    return json.dumps(list(items), ensure_ascii=False)


def row(**kw):
    d = {
        "id": 1, "mid": "100", "gid": _env.DEFAULT_GID, "msg_type": 321,
        "msg_type_name": "普通消息", "media_type": 0, "sender_id": 1,
        "sender_name": "甲", "text": "", "fid": "", "media_orig_url": "",
        "media_local_path": "", "url_objects": "[]", "pic_infos": "[]",
        "template": "", "template_data": "{}", "recall_mids": "[]",
        "recall_by": "", "created_at": 1700000000000, "raw_json": "{}",
        "link_host": "",
    }
    d.update(kw)
    return d


class LinkPlatformTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        self.cfg = {"media_root": str(_env.TMP / "media")}

    def enrich(self, **kw):
        return store.enrich_row(row(**kw), self.cfg)

    def test_short_link_resolves_to_bilibili(self):
        # 正文里只有 t.cn 短链，展开后是 b23.tv，平台按展开域名判定
        m = self.enrich(
            text="【标题】 http://t.cn/A6abc",
            url_objects=uo({"url_ori": "http://t.cn/A6abc",
                            "info": {"url_short": "http://t.cn/A6abc",
                                     "url_long": "https://b23.tv/GmlUzCE"}}),
        )
        self.assertEqual(m["kind"], "normal")
        self.assertEqual(m["links"], [{"u": "http://t.cn/A6abc",
                                       "l": "https://b23.tv/GmlUzCE",
                                       "p": "bilibili"}])

    def test_xiaohongshu_short_link(self):
        m = self.enrich(
            text="http://t.cn/AXKyQVWV 快戳【小红书】瞧瞧这篇笔记！",
            url_objects=uo({"url_ori": "http://t.cn/AXKyQVWV",
                            "info": {"url_long": "http://xhslink.com/o/96jHtZDA9aD"}}),
        )
        self.assertEqual([x["p"] for x in m["links"]], ["xiaohongshu"])

    def test_douyin_share_host_is_douyin(self):
        # url_long 常是 www.iesdouyin.com/share/…（旧白名单没收这个 host → 认不出抖音平台）
        m = self.enrich(
            text="复制打开抖音，看看…… http://t.cn/AXTsJR6A",
            url_objects=uo({"url_ori": "http://t.cn/AXTsJR6A",
                            "info": {"url_long": "https://www.iesdouyin.com/share/video/7645494243225875449?x=1"}}),
        )
        self.assertEqual([x["p"] for x in m["links"]], ["douyin"])

    def test_unrelated_host_not_marked(self):
        # 普通外链不参与品牌标记（前端照旧显示蓝色链接）
        m = self.enrich(
            text="http://t.cn/A6xyz",
            url_objects=uo({"url_ori": "http://t.cn/A6xyz",
                            "info": {"url_long": "https://example.com/a/1"}}),
        )
        self.assertEqual(m["links"], [])

    def test_no_url_objects(self):
        m = self.enrich(text="纯文本")
        self.assertEqual(m["links"], [])

    def test_card_gets_platform(self):
        # mt=11 外链分享 → 卡片也带上平台 key（徽标文案由前端映射）
        m = self.enrich(
            media_type=11,
            text="http://t.cn/A6abc",
            url_objects=uo({"url_ori": "http://t.cn/A6abc",
                            "info": {"url_long": "https://www.bilibili.com/video/BV1xx"}}),
        )
        self.assertEqual(m["kind"], "card")
        self.assertEqual(m["cards"][0]["platform"], "bilibili")

    def test_weibo_card_platform_is_weibo(self):
        m = self.enrich(
            media_type=14,
            text="",
            url_objects=uo({"url_ori": "http://t.cn/A6abc",
                            "info": {"url_long": "https://weibo.com/1/Abc"},
                            "status": {"mid": "1000000000000001",
                                       "user": {"id": 1, "screen_name": "甲"},
                                       "text": "正文"}}),
        )
        self.assertEqual(m["cards"][0]["platform"], "weibo")

    def test_weibo_card_includes_page_video(self):
        """群分享的 status 若带 page_info，卡片必须有可播视频（封面/时长/oid）。"""
        pi = {
            "object_type": "video", "object_id": "1034:5374853092671503",
            "big_pic_info": {"pic_middle": {"url": "https://wx3.sinaimg.cn/or360/cover.jpg"}},
            "media_info": {
                "duration": 222, "video_orientation": "horizontal",
                "h5_url": "https://video.weibo.com/show?fid=1034:5374853092671503",
                "video_title": "《巫师 4》预告片",
            },
        }
        m = self.enrich(
            media_type=14,
            text="",
            url_objects=uo({"url_ori": "http://t.cn/A6abc",
                            "info": {"url_long": "https://weibo.com/1870503497/RvpIbAbaC"},
                            "status": {"mid": "1000000000000001",
                                       "user": {"id": 1, "screen_name": "CDPROJEKTRED"},
                                       "text": "正文", "page_info": pi}}),
        )
        card = m["cards"][0]
        self.assertTrue(card["has_video"])
        self.assertEqual(card["video"]["oid"], "1034:5374853092671503")
        self.assertEqual(card["video"]["play"], "/api/video?oid=1034:5374853092671503")
        self.assertEqual(card["video"]["duration"], 222)
        self.assertEqual(card["video"]["cover"], "https://wx3.sinaimg.cn/or360/cover.jpg")
        self.assertEqual(card["video"]["title"], "《巫师 4》预告片")

    def test_weibo_ajax_preview_has_video(self):
        """联网预览：page_info 视频要进 preview.video（前端据此补可播卡片）。"""
        from unittest import mock
        from backend import linkpreview

        class Resp:
            status_code = 200

            def json(self):
                return {
                    "text": "正文", "user": {"screen_name": "CDPROJEKTRED"},
                    "created_at": "Fri Dec 11 09:25:50 +0800 2026",
                    "page_info": {
                        "object_type": "video", "object_id": "1034:5374853092671503",
                        "media_info": {"duration": 222,
                                       "h5_url": "https://video.weibo.com/show?fid=1034:5374853092671503"},
                    },
                }

        with mock.patch.object(linkpreview.requests, "get", return_value=Resp()):
            d = linkpreview._weibo_ajax("RvpIbAbaC", {})
        self.assertEqual(d["v"], 2)
        self.assertEqual(d["video"]["oid"], "1034:5374853092671503")
        self.assertEqual(d["video"]["play"], "/api/video?oid=1034:5374853092671503")
        self.assertEqual(d["video"]["duration"], 222)


if __name__ == "__main__":
    unittest.main()
