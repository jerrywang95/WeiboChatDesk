# -*- coding: utf-8 -*-
"""引用回复的**生成**（parse_message_text 的逆向）回归。

不启服务、不联网：直接验证 backend.quoting 的拼装口径与往返解析。
"""
from __future__ import annotations

import unittest

from . import _env          # noqa: F401  （建临时 config / cookie）
from backend import quoting


def target(**kw) -> dict:
    m = {"kind": "normal", "media_type": 0, "text": "原来那条", "sender_name": "张三",
         "sender_id": 7, "cards": [], "images": []}
    m.update(kw)
    return m


class QuoteFormatTest(unittest.TestCase):
    def test_separator_is_platform_exact(self):
        # 网页版实测：15 个连字符、每个之间一个空格，共 29 字符
        self.assertEqual(quoting.QUOTE_SEP, "- " * 14 + "-")
        self.assertEqual(len(quoting.QUOTE_SEP), 29)
        self.assertEqual(quoting.QUOTE_SEP.count("-"), 15)

    def test_build_and_parse_roundtrip(self):
        text = quoting.build_quote_text("被引用的原文", "我的回复")
        self.assertEqual(text, "「被引用的原文」\n" + quoting.QUOTE_SEP + "\n我的回复")
        parsed = quoting.parse_message_text(text)
        self.assertEqual(parsed["own"], "我的回复")
        self.assertEqual(parsed["quote"]["text"], "被引用的原文")
        self.assertIsNone(parsed["quote"]["quote"])

    def test_nested_roundtrip(self):
        # 目标消息自己也是引用消息：整段原文放进本层「」→ 解析回来是两层
        inner = quoting.build_quote_text("更早的原话", "中间那句")
        outer = quoting.build_quote_text(inner, "最后回复")
        self.assertTrue(outer.startswith("「「更早的原话」"))
        parsed = quoting.parse_message_text(outer)
        self.assertEqual(parsed["own"], "最后回复")
        self.assertEqual(parsed["quote"]["text"], "中间那句")
        self.assertEqual(parsed["quote"]["quote"]["text"], "更早的原话")

    def test_mention_added_for_others_only(self):
        text = quoting.compose_reply(target(), "好的", own_uid=99)
        self.assertTrue(text.endswith("\n@张三 好的"), text)
        # 引自己的消息不加 @（平台客户端同口径）
        own = quoting.compose_reply(target(sender_id=99), "补充一下", own_uid=99)
        self.assertTrue(own.endswith("\n补充一下"), own)
        self.assertNotIn("@张三", own)
        # 发言里已经手写了同一个 @ 时不重复
        dup = quoting.compose_reply(target(), "@张三 好的", own_uid=99)
        self.assertEqual(dup.count("@张三"), 1)
        # 引用条上取消「@TA」：完全不加
        off = quoting.compose_reply(target(), "好的", own_uid=99, mention=False)
        self.assertTrue(off.endswith("\n好的"), off)
        self.assertNotIn("@张三", off)

    def test_media_placeholders(self):
        cases = [
            (target(kind="image", media_type=1, text="分享图片"), "图片"),
            (target(kind="voice", media_type=4, text="分享语音"), "语音"),
            (target(kind="file", media_type=5, text="报告.pdf"), "文件"),
            (target(kind="video", media_type=10, text="分享视频"), "视频"),
            (target(kind="video", media_type=13, text="分享视频"), "视频"),
            (target(kind="redpacket", media_type=16), "红包"),
            (target(kind="minicard", media_type=15, text="[动画表情]"), "动画表情"),
            (target(kind="image", media_type=9, text="http://t.cn/x"), "图片"),
            (target(kind="card", media_type=11,
                    cards=[{"kind": "weibo", "url": "https://weibo.com/1/abc"}]),
             "微博"),
            (target(kind="card", media_type=11, cards=[{"url": "https://example.com/a"}]),
             "链接"),
            (target(kind="normal", media_type=0, text="", images=["/media/x.png"]), "图片"),
            (target(kind="normal", media_type=0, text="普通文字"), "普通文字"),
        ]
        for m, want in cases:
            with self.subTest(kind=m["kind"], media=m["media_type"]):
                self.assertEqual(quoting.quote_source(m), want)

    def test_system_and_recall_cannot_be_quoted(self):
        for kind in ("system", "recall"):
            with self.subTest(kind=kind):
                with self.assertRaises(ValueError):
                    quoting.quote_source(target(kind=kind))

    def test_empty_text_rejected(self):
        with self.assertRaises(ValueError):
            quoting.build_quote_text("", "回复")
        with self.assertRaises(ValueError):
            quoting.build_quote_text("原文", "   ")
        with self.assertRaises(ValueError):
            quoting.compose_reply(target(), "   ")


if __name__ == "__main__":
    unittest.main()
