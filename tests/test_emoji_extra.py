# -*- coding: utf-8 -*-
"""补充表情表（离线）：官方表缺的 [吃馕]、[好运连连] 这类短语要能补上，且绝不覆盖官方条目。

官方 /webim/emotions.json 2026-12 实测只有 339 条，2023 年以后新增的表情大多不在里面
（官方网页版同样渲染成 [文字]）；本工具用 backend/emoji_extra.json 兜底。
"""
from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env  # noqa: F401  （import 即建临时库/配置）


class EmojiExtraTest(unittest.TestCase):
    def setUp(self):
        from backend import main as m
        self.m = m

    def test_extra_file_covers_new_emoji(self):
        extra = self.m.emoji_extra()
        self.assertIn("[吃馕]", extra)
        self.assertIn("[好运连连]", extra)
        self.assertGreater(len(extra), 400)
        for phrase, url in extra.items():
            self.assertTrue(phrase.startswith("[") and phrase.endswith("]"), phrase)
            self.assertTrue(url.startswith("https://face.t.sinajs.cn/"), (phrase, url))

    def test_extra_never_shadows_official(self):
        official = {"items": [{"p": "[哈哈]", "u": "https://official/haha.png"}]}
        out = self.m.with_emoji_extra(official)
        got = {x["p"]: x["u"] for x in out["items"]}
        self.assertEqual(got["[哈哈]"], "https://official/haha.png")
        self.assertIn("[吃馕]", got)
        # 不改入参（缓存对象要被别的请求复用）
        self.assertEqual(len(official["items"]), 1)

    def test_no_duplicate_phrase(self):
        phrase = next(iter(self.m.emoji_extra()))
        official = {"items": [{"p": phrase, "u": "https://official/x.png"}]}
        out = self.m.with_emoji_extra(official)
        urls = [x["u"] for x in out["items"] if x["p"] == phrase]
        self.assertEqual(urls, ["https://official/x.png"])

    def test_api_emotions_merges_cached_table(self):
        with tempfile.TemporaryDirectory() as td:
            cache = Path(td) / "emotions.json"
            cache.write_text(json.dumps({"items": [{"p": "[哈哈]", "u": "https://a/x.png"}]},
                                        ensure_ascii=False), encoding="utf-8")
            with mock.patch.object(self.m, "EMOTIONS_CACHE", cache), \
                    mock.patch.object(self.m, "_refresh_emotions_async", lambda: None):
                resp = asyncio.run(self.m.api_emotions(None))
        data = json.loads(bytes(resp.body).decode("utf-8"))
        phrases = [x["p"] for x in data["items"]]
        self.assertEqual(phrases[0], "[哈哈]")          # 官方在前
        self.assertIn("[吃馕]", phrases)
        self.assertEqual(len(phrases), len(set(phrases)))


if __name__ == "__main__":
    unittest.main()
