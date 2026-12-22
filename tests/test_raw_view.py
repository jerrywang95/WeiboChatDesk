# -*- coding: utf-8 -*-
"""原始消息查看：raw_text 口径 + /api/raw 只读接口回归。"""
from __future__ import annotations

import asyncio
import json
import unittest

from . import _env
import weibo_im.db as wdb


class _Params(dict):
    def get(self, k, default=None):
        return dict.get(self, k, default)


class _Req:
    def __init__(self, params=None):
        self.query_params = _Params(params or {})


def body_of(resp):
    return json.loads(bytes(resp.body).decode("utf-8"))


class RawTextTest(unittest.TestCase):
    def test_priority_and_fallback(self):
        from backend import store
        self.assertEqual(
            store.raw_text_of({"raw_json": json.dumps({"info": {"content": "原文[太阳] @群友"}}),
                               "text": "加工后"}),
            "原文[太阳] @群友")
        self.assertEqual(
            store.raw_text_of({"raw_json": json.dumps({"content": "顶层原文"}), "text": "加工后"}),
            "顶层原文")
        self.assertEqual(
            store.raw_text_of({"raw_json": json.dumps({"info": {"recall_text": "甲 撤回了一条消息"}}), "text": ""}),
            "甲 撤回了一条消息")
        self.assertEqual(
            store.raw_text_of({"raw_json": json.dumps({"info": {"template": "恭喜{{nick.DATA}}"}}), "text": "恭喜群友"}),
            "恭喜{{nick.DATA}}")
        self.assertEqual(store.raw_text_of({"raw_json": "{}", "text": "兜底正文"}), "兜底正文")


class RawApiTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        self.gid = _env.DEFAULT_GID
        raw = json.dumps({"info": {"content": "原文[太阳] @群友", "gid": self.gid}, "extra": 42},
                         ensure_ascii=False)
        wdb.get_conn().execute(
            "INSERT OR IGNORE INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at,raw_json)"
            " VALUES(?,?,321,1,'u','加工后的文本',?,?,?)",
            ("raw-mid-1", self.gid, 1700000000000, 1700000000000, raw))
        wdb.get_conn().commit()

    def test_returns_raw_text_and_raw_json(self):
        from backend import main as m
        r = asyncio.run(m.api_raw(_Req({"gid": self.gid, "mid": "raw-mid-1"})))
        d = body_of(r)
        self.assertEqual(d["raw_text"], "原文[太阳] @群友")
        self.assertEqual(json.loads(d["raw_json"])["extra"], 42)

    def test_missing_or_bad_request(self):
        from backend import main as m
        self.assertEqual(m.api_raw.__name__, "api_raw")
        r = asyncio.run(m.api_raw(_Req({"gid": self.gid, "mid": "no-such-mid"})))
        self.assertEqual(r.status_code, 404)
        r2 = asyncio.run(m.api_raw(_Req({"gid": 0, "mid": ""})))
        self.assertEqual(r2.status_code, 400)


if __name__ == "__main__":
    unittest.main()
