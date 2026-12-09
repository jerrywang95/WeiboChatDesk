# -*- coding: utf-8 -*-
"""YouTube 链接预览：从 watch 页的 ytInitialPlayerResponse 取标题/频道/播放量/时长/简介。

不联网：用一段最小 HTML 夹具 + mock requests。重点验证：
- 标题去掉 “ - YouTube” 后缀；
- 没写简介的视频不能把全站通用文案当简介，改用播放量/时长/日期；
- 播放量按中文万/亿缩写，时长按 M:SS / H:MM:SS。
"""
from __future__ import annotations

import json
import unittest
from unittest import mock

from backend import linkpreview as lp


def watch_page(desc: str = "", views: str = "2482162", dur: str = "1328",
               title: str = "示例视频：城市交通 - YouTube",
               author: str = "示例频道") -> str:
    vd = {
        "videoId": "DemoVid0001",
        "title": title,
        "author": author,
        "viewCount": views,
        "lengthSeconds": dur,
        "shortDescription": desc,
        "thumbnail": {"thumbnails": [
            {"url": "https://i.ytimg.com/vi/DemoVid0001/hqdefault.jpg"}]},
    }
    player = {
        "videoDetails": vd,
        "microformat": {"playerMicroformatRenderer": {
            "publishDate": "2026-12-04T06:55:41-08:00",
            "uploadDate": "2026-12-04T06:55:41-08:00",
        }},
    }
    # 前面放一个没有 videoDetails 的假响应：解析器必须跳过它继续找真的
    decoy = 'var ytInitialPlayerResponse = {"playabilityStatus":{"status":"OK"}};'
    real = ("var ytInitialPlayerResponse = "
            + json.dumps(player, ensure_ascii=False) + ";")
    return "<html><script>" + decoy + real + "</script></html>"


class FakeResp:
    status_code = 200

    def __init__(self, text=""):
        self.text = text

    def json(self):
        return {}


class YouTubePreviewTest(unittest.TestCase):
    def test_video_id_variants(self):
        cases = {
            "https://www.youtube.com/watch?v=DemoVid0001": "DemoVid0001",
            "https://youtu.be/DemoVid0001?t=12": "DemoVid0001",
            "https://m.youtube.com/watch?app=desktop&v=DemoVid0001": "DemoVid0001",
            "https://www.youtube.com/shorts/DemoVid0001": "DemoVid0001",
            "https://www.youtube.com/live/DemoVid0001": "DemoVid0001",
            "https://www.youtube.com/playlist?list=PL123": "",
            "https://www.youtube.com/@someone": "",
            "https://example.com/watch?v=DemoVid0001": "",
        }
        for url, want in cases.items():
            self.assertEqual(lp._yt_id(url), want, url)
        self.assertTrue(lp.is_youtube_url("https://youtu.be/DemoVid0001"))
        self.assertFalse(lp.is_youtube_url("https://www.youtube.com/@someone"))

    def test_meta_with_description(self):
        d = lp._youtube_meta(watch_page(desc="第一段简介\n\n第二段简介 https://example.com/x\n\n------\n推广：买它"))
        self.assertEqual(d["title"], "示例视频：城市交通")
        self.assertEqual(d["author"], "示例频道")
        self.assertEqual(d["views"], 2482162)
        self.assertEqual(d["duration"], 1328)
        self.assertEqual(d["published"], "2026-12-04")
        self.assertEqual(d["desc"], "第一段简介 第二段简介")
        self.assertEqual(d["meta"], "248.2万次观看 · 22:08 · 2026-12-04")
        self.assertTrue(d["image"].endswith("/hqdefault.jpg"))

    def test_empty_description_uses_stats_as_text(self):
        page = watch_page(desc="")
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(page)):
            d = lp._youtube("https://www.youtube.com/watch?v=DemoVid0001")
        self.assertTrue(d["ok"])
        self.assertEqual(d["kind"], "youtube")
        self.assertEqual(d["desc"], "")
        self.assertEqual(d["text"], "248.2万次观看 · 22:08 · 2026-12-04")
        self.assertEqual(d["meta"], "248.2万次观看 · 22:08 · 2026-12-04")

    def test_description_used_as_text(self):
        page = watch_page(desc="视频简介正文")
        with mock.patch.object(lp.requests, "get", return_value=FakeResp(page)):
            d = lp._youtube("https://www.youtube.com/watch?v=DemoVid0001")
        self.assertEqual(d["text"], "视频简介正文")
        self.assertEqual(d["desc"], "视频简介正文")

    def test_generic_youtube_description_ignored(self):
        generic = "Enjoy the videos and music you love, upload original content, and share it all with friends, family, and the world on YouTube."
        d = lp._youtube_meta(watch_page(desc=generic))
        self.assertEqual(d["desc"], "")
        self.assertEqual(d["text"] if "text" in d else d["meta"],
                         "248.2万次观看 · 22:08 · 2026-12-04")

    def test_fmt_count_and_duration(self):
        self.assertEqual(lp._fmt_count(2482162), "248.2万")
        self.assertEqual(lp._fmt_count(781567), "78.2万")
        self.assertEqual(lp._fmt_count(10000), "1万")
        self.assertEqual(lp._fmt_count(9999), "9,999")
        self.assertEqual(lp._fmt_count(0), "0")
        self.assertEqual(lp._fmt_duration(1328), "22:08")
        self.assertEqual(lp._fmt_duration(1134), "18:54")
        self.assertEqual(lp._fmt_duration(3725), "1:02:05")
        self.assertEqual(lp._fmt_duration(0), "")

    def test_page_without_player_data_falls_back_to_oembed(self):
        oembed = FakeResp("")
        oembed.json = lambda: {"title": "只有标题", "author_name": "频道乙",
                               "thumbnail_url": "https://i.ytimg.com/vi/x/hq.jpg"}
        with mock.patch.object(lp.requests, "get", side_effect=[FakeResp("<html>no player</html>"), oembed]):
            d = lp._youtube("https://youtu.be/DemoVid0001")
        self.assertTrue(d["ok"])
        self.assertEqual(d["title"], "只有标题")
        self.assertEqual(d["author"], "频道乙")
        self.assertEqual(d["text"], "")


if __name__ == "__main__":
    unittest.main()
