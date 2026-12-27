# -*- coding: utf-8 -*-
import json
import unittest

from backend import store


SEARCH_OBJ = {
    "url_ori": "http://t.cn/AXQOiScC",
    "info": {
        "url_long": "http://weibo.com/p/230958type=1&q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92",
        "title": "", "description": "",
    },
    "object": {
        "object_type": "webpage",
        "actions": [{"name": "搜索", "type": "link",
                     "params": {"scheme": "sinaweibo://searchall?containerid=230958&q=x"}}],
        "object": {
            "summary": "1000+条最新讨论",
            "display_name": "领导要求43秒无删减剪成30秒",
            "action": ["search"],
            "target_url": "https://s.weibo.com/weibo?q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92%E6%97%A0%E5%88%A0%E5%87%8F%E5%89%AA%E6%88%9030%E7%A7%92",
            "links": {"display_name": "领导要求43秒无删减剪成30秒",
                      "url": "https://s.weibo.com/weibo?q=%E9%A2%86%E5%AF%BC%E8%A6%81%E6%B1%8243%E7%A7%92%E6%97%A0%E5%88%A0%E5%87%8F%E5%89%AA%E6%88%9030%E7%A7%92"},
        },
    },
}


# 微博智搜分享（object_type=ai_summary）：title/description 为空，搜索词在 display_name / title_main，
# 摘要（AI 回答）在 summary，链接只有 sinaweibo://searchall 的 applink。
AI_SUMMARY_OBJ = {
    "url_ori": "http://t.cn/AXQ3ELUd",
    "info": {
        "url_long": "http://weibo.com/p/232964914b32638f06306b1e787eda93c21d0d",
        "title": "", "description": "",
    },
    "object": {
        "object_type": "ai_summary",
        "object": {
            "object_type": "ai_summary",
            "display_name": "芯片法案",
            "title_main": "芯片法案",
            "title_sub": "来自微博智搜深度思考版（DS-R1模型）",
            "summary": "美国众议院以331票全票通过《2026年出口管制现代化法案》，参议院此前已一致同意。",
            "target_url": "https://m.s.weibo.com/applink/go2?noclose=1&url=sinaweibo%3A%2F%2Fsearchall%3Fcontainerid%3D230958%26type%3D200%26q%3D%25E8%258A%25AF%25E7%2589%2587%25E6%25B3%2595%25E6%25A1%2588%26t%3D761",
            "url": "https://m.s.weibo.com/applink/go2?noclose=1&url=sinaweibo%3A%2F%2Fsearchall%3Fcontainerid%3D230958%26type%3D200%26q%3D%25E8%258A%25AF%25E7%2589%2587%25E6%25B3%2595%25E6%25A1%2588%26t%3D761",
            "bottom_scheme": "sinaweibo://wbox?id=jrb67tdmvx&page=pages/search/index&cot=1",
            "short_url": "http://t.cn/AXQ3ReVZ",
        },
    },
}


class SearchCardTest(unittest.TestCase):
    def test_search_object_exposes_query_and_clean_url(self):
        cards = store._cards_from_url_objects(json.dumps([SEARCH_OBJ], ensure_ascii=False))
        self.assertEqual(len(cards), 1)
        c = cards[0]
        self.assertEqual(c["kind"], "search")
        self.assertEqual(c["title"], "领导要求43秒无删减剪成30秒")
        self.assertEqual(c["query"], "领导要求43秒无删减剪成30秒")
        self.assertEqual(c["desc"], "1000+条最新讨论")
        self.assertTrue(c["url"].startswith("https://s.weibo.com/weibo?q="))
        self.assertNotIn("/p/230958", c["url"])

    # 微博智搜（object_type=ai_summary）的分享：display_name / title_main 才是搜索词，
    # info.title / description 都是空的，链接只有 sinaweibo://searchall 的 applink。
    # 旧实现不认它 → 掉进通用网页分支：卡片上只有摘要正文，没有搜索词。
    def test_ai_summary_share_becomes_search_card_with_query(self):
        cards = store._cards_from_url_objects(json.dumps([AI_SUMMARY_OBJ], ensure_ascii=False))
        self.assertEqual(len(cards), 1)
        c = cards[0]
        self.assertEqual(c["kind"], "search")
        self.assertEqual(c["title"], "芯片法案")
        self.assertEqual(c["query"], "芯片法案")
        self.assertIn("美国众议院以331票全票通过", c["desc"])
        self.assertEqual(
            c["url"], "https://s.weibo.com/aisearch?q=%E8%8A%AF%E7%89%87%E6%B3%95%E6%A1%88")
        self.assertNotIn("/p/232964", c["url"])

    def test_ai_summary_query_can_be_decoded_from_applink_url(self):
        obj = json.loads(json.dumps(AI_SUMMARY_OBJ))
        obj["object"]["object"].pop("display_name")
        obj["object"]["object"].pop("title_main")
        cards = store._cards_from_url_objects(json.dumps([obj], ensure_ascii=False))
        self.assertEqual(cards[0]["kind"], "search")
        self.assertEqual(cards[0]["title"], "芯片法案")

    def test_search_query_can_be_decoded_from_target_url(self):
        obj = json.loads(json.dumps(SEARCH_OBJ))
        obj["object"]["object"].pop("display_name")
        obj["object"]["object"]["links"].pop("display_name")
        cards = store._cards_from_url_objects(json.dumps([obj], ensure_ascii=False))
        self.assertEqual(cards[0]["title"], "领导要求43秒无删减剪成30秒")

    def test_web_title_and_summary(self):
        for host in ("book.douban.com", "movie.douban.com", "example.org"):
            inner = {"display_name": "标题", "summary": "摘要"}
            obj = {"info": {"url_long": "https://" + host + "/subject/123/"},
                   "object": {"object": inner}}
            card = store._cards_from_url_objects(json.dumps([obj]))[0]
            self.assertEqual((card["title"], card["desc"]), ("标题", "摘要"))
            inner.pop("display_name")
            self.assertEqual(store._cards_from_url_objects(json.dumps([obj]))[0]["title"], "")

    def test_ordinary_webpage_not_misclassified(self):
        obj = {"url_ori": "https://example.com/post?q=abc",
               "info": {"url_long": "https://example.com/post?q=abc",
                        "title": "普通文章", "description": "正文"},
               "object": {"object_type": "webpage", "object": {"object_type": "webpage"}}}
        cards = store._cards_from_url_objects(json.dumps([obj], ensure_ascii=False))
        self.assertEqual(cards[0]["kind"], "web")
        self.assertEqual(cards[0]["title"], "普通文章")

    def test_weibo_article_card_exposes_title_time_author_and_summary(self):
        obj = {
            "url_ori": "http://t.cn/AX8wrB61",
            "info": {"url_long": "http://weibo.com/p/2309405380449886667130",
                     "title": "", "description": ""},
            "object": {
                "object_type": "article",
                "object": {
                    "object_type": "article",
                    "display_name": "灵气是一种穿透力\n",
                    "create_at": "2026-12-26 18:57:59",
                    "summary": "我们往往会因太过熟悉，而忽略身边最亲近的存在；光，就是斥力的伪装。",
                    "image": {"url": "https://wx2.sinaimg.cn/wap720/cov.jpg"},
                    "author": {"id": "1645820930", "display_name": "吴苏媚"},
                    "url": "https://weibo.com/ttarticle/p/show?id=2309405380449886667130",
                },
            },
        }
        c = store._cards_from_url_objects(json.dumps([obj], ensure_ascii=False))[0]
        self.assertEqual(c["kind"], "article")
        self.assertEqual(c["title"], "灵气是一种穿透力")
        self.assertEqual(c["created"], "2026-12-26 18:57:59")
        self.assertEqual(c["desc"], "我们往往会因太过熟悉，而忽略身边最亲近的存在；光，就是斥力的伪装。")
        self.assertEqual(c["author"], "吴苏媚")
        self.assertEqual(c["author_uid"], "1645820930")
        self.assertEqual(c["author_url"], "https://weibo.com/u/1645820930")
        self.assertEqual(c["pic"], "https://wx2.sinaimg.cn/wap720/cov.jpg")
        self.assertEqual(c["url"], "https://weibo.com/ttarticle/p/show?id=2309405380449886667130")

    def test_weibo_article_without_summary_keeps_empty_desc_and_article_summary_fallback(self):
        base = {
            "url_ori": "http://t.cn/AX8wrB61",
            "info": {"url_long": "http://weibo.com/p/2309405380449886667130"},
            "object": {"object_type": "article", "object": {
                "object_type": "article", "display_name": "灵气是一种穿透力",
                "create_at": "2026-12-26 18:57:59", "summary": "",
                "author": {"id": 1645820930, "display_name": "吴苏媚"}}},
        }
        c = store._cards_from_url_objects(json.dumps([base], ensure_ascii=False))[0]
        self.assertEqual(c["kind"], "article")
        self.assertEqual(c["desc"], "")
        self.assertEqual(c["url"], "https://weibo.com/p/2309405380449886667130")
        base["object"]["object"]["article_summary"] = "文章摘要正文"
        c2 = store._cards_from_url_objects(json.dumps([base], ensure_ascii=False))[0]
        self.assertEqual(c2["desc"], "文章摘要正文")


if __name__ == "__main__":
    unittest.main()
