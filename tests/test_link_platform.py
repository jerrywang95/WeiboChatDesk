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


if __name__ == "__main__":
    unittest.main()
