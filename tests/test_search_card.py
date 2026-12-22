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

    def test_search_query_can_be_decoded_from_target_url(self):
        obj = json.loads(json.dumps(SEARCH_OBJ))
        obj["object"]["object"].pop("display_name")
        obj["object"]["object"]["links"].pop("display_name")
        cards = store._cards_from_url_objects(json.dumps([obj], ensure_ascii=False))
        self.assertEqual(cards[0]["title"], "领导要求43秒无删减剪成30秒")

    def test_ordinary_webpage_not_misclassified(self):
        obj = {"url_ori": "https://example.com/post?q=abc",
               "info": {"url_long": "https://example.com/post?q=abc",
                        "title": "普通文章", "description": "正文"},
               "object": {"object_type": "webpage", "object": {"object_type": "webpage"}}}
        cards = store._cards_from_url_objects(json.dumps([obj], ensure_ascii=False))
        self.assertEqual(cards[0]["kind"], "web")
        self.assertEqual(cards[0]["title"], "普通文章")


if __name__ == "__main__":
    unittest.main()
