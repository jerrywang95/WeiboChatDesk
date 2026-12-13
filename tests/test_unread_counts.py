# -*- coding: utf-8 -*-
"""未读校准接口：`store.unread_counts()` 与 `/api/unread`。

背景：前端角标只在 bootstrap 拿一次 COUNT，之后靠本地增量（实时 +n / 读过 -n）。
补抓补洞、别的标签页读过、推送丢帧都会让增量偏掉，所以加了 `/api/unread` 这个
只做 COUNT 的校准入口。这里守住口径：`COUNT(*) WHERE gid=? AND created_at > 本地水位`。

所有群号 / 时间戳均为虚构测试样例。
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env  # noqa: F401  (统一测试环境：临时 HERMES 目录)
from backend import main as m
from backend import store


class _Params(dict):
    def get(self, k, default=None):
        return dict.get(self, k, default)


class _Req:
    def __init__(self, params=None):
        self.query_params = _Params(params or {})


def _make_db(rows) -> Path:
    """最小 messages 表：只要 gid / created_at（COUNT 用到的两列）。"""
    p = Path(tempfile.mkdtemp()) / "msg.db"
    conn = sqlite3.connect(p)
    conn.execute("CREATE TABLE messages (id INTEGER PRIMARY KEY, gid INTEGER, created_at INTEGER)")
    conn.executemany("INSERT INTO messages (gid, created_at) VALUES (?, ?)", rows)
    conn.commit()
    conn.close()
    return p


class UnreadCountsTest(unittest.TestCase):
    def _patch_db(self, db_path):
        def conn():
            c = sqlite3.connect(str(db_path))
            c.row_factory = sqlite3.Row
            return c
        return mock.patch.object(store, "connect_ro", conn)

    def test_counts_only_after_local_watermark(self):
        db = _make_db([
            (111, 900), (111, 1000), (111, 1001), (111, 1200),   # 111 水位 1000 → 2 条未读
            (222, 3000), (222, 3001),                            # 222 没有水位 → 都算未读
            (333, 500),                                          # 没请求的群不影响
        ])
        with self._patch_db(db):
            got = store.unread_counts([111, 222], {111: 1000})
        self.assertEqual(got[111], 2, "严格晚于水位才算未读（等于水位的已读）")
        self.assertEqual(got[222], 2, "没有水位的群：全部算未读")

    def test_no_watermark_means_all_unread(self):
        db = _make_db([(111, 1), (111, 2)])
        with self._patch_db(db):
            got = store.unread_counts([111], {})
        self.assertEqual(got[111], 2)

    def test_api_unread_returns_counts_and_watermarks(self):
        db = _make_db([(111, 900), (111, 1100), (222, 3000)])
        req = _Req({"gids": "111,222"})
        with mock.patch.object(m.readstate, "get_all", lambda: {111: 1000, 222: 0}), \
             self._patch_db(db):
            resp = asyncio.run(m.api_unread(req))
        body = json.loads(resp.body)
        self.assertEqual(body["counts"], {"111": 1, "222": 1})
        self.assertEqual(body["read"], {"111": 1000, "222": 0})
        self.assertEqual(resp.headers.get("cache-control"), "no-store")

    def test_api_unread_defaults_to_all_groups_with_state(self):
        db = _make_db([(111, 1100)])
        req = _Req({})                      # 不带 gids → 用已读状态库里的群
        with mock.patch.object(m.readstate, "get_all", lambda: {111: 1000, 222: 0}), \
             self._patch_db(db):
            resp = asyncio.run(m.api_unread(req))
        body = json.loads(resp.body)
        self.assertEqual(body["counts"], {"111": 1, "222": 0})

    # ── 参数校验：以前会 500 / 写坏库，现在必须 400 ─────────────

    def test_api_unread_single_gid_is_normalized(self):
        """`?gid=111` 以前把 int 丢给 unread_counts，for 循环上抛 TypeError。"""
        db = _make_db([(111, 900), (111, 1100)])
        req = _Req({"gid": "111"})
        with mock.patch.object(m.readstate, "get_all", lambda: {111: 1000}), \
             self._patch_db(db):
            resp = asyncio.run(m.api_unread(req))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(json.loads(resp.body)["counts"], {"111": 1})

    def test_api_unread_rejects_bad_gids(self):
        for params in ({"gid": "abc"}, {"gid": "-1"}, {"gid": "0"},
                       {"gids": "111,abc"}, {"gids": ",,,"}, {"gids": "1.5"},
                       {"gids": str(1 << 70)}):
            with self.subTest(params=params), \
                    mock.patch.object(m.readstate, "get_all", lambda: {}):
                resp = asyncio.run(m.api_unread(_Req(params)))
                self.assertEqual(resp.status_code, 400, params)
                self.assertEqual(json.loads(resp.body)["code"], "bad_request", params)

    def test_api_unread_rejects_unicode_digits(self):
        """"²".isdigit() 为 True 但 int("²") 抛 ValueError：必须 400，不能 500。"""
        for params in ({"gid": "²"}, {"gids": "111,²"}, {"gid": "１１１"},
                       {"gid": "١١١"}, {"gid": "9" * 40}):
            with self.subTest(params=params), \
                    mock.patch.object(m.readstate, "get_all", lambda: {}):
                resp = asyncio.run(m.api_unread(_Req(params)))
                self.assertEqual(resp.status_code, 400, params)

    def test_api_unread_dedupes_gids(self):
        db = _make_db([(111, 1100)])
        with mock.patch.object(m.readstate, "get_all", lambda: {}), self._patch_db(db):
            resp = asyncio.run(m.api_unread(_Req({"gids": "111,111,111"})))
        self.assertEqual(json.loads(resp.body)["counts"], {"111": 1})


class ReadApiTest(unittest.TestCase):
    """POST /api/read：JSON 必须是对象，gid/ts 必须是合法整数。"""

    class _Req:
        def __init__(self, body, raises=False):
            self._body = body
            self._raises = raises

        async def json(self):
            if self._raises:
                raise ValueError("not json")
            return self._body

    def _call(self, body, raises=False):
        calls = []
        events = []
        with mock.patch.object(m.readstate, "mark_read",
                               side_effect=lambda gid, ts: (calls.append((gid, ts)),
                                                            ts if ts is not None else 999)[1]), \
                mock.patch.object(m, "_put_event", side_effect=events.append):
            resp = asyncio.run(m.api_read(self._Req(body, raises)))
        return resp, calls, events

    def test_rejects_non_object_body(self):
        for body in ([], ["111"], "111", 5, None):
            with self.subTest(body=body):
                resp, calls, _ev = self._call(body)
                self.assertEqual(resp.status_code, 400, body)
                self.assertEqual(calls, [], "非法请求不能写库")

    def test_rejects_unparsable_json(self):
        resp, calls, _ev = self._call(None, raises=True)
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(calls, [])

    def test_rejects_bad_gid_and_ts(self):
        for body in ({"gid": "abc"}, {"gid": 0}, {"gid": -5}, {"gid": True},
                     {"ts": 1}, {"gid": 111, "ts": -1}, {"gid": 111, "ts": "x"},
                     {"gid": 111, "ts": 1.5}, {"gid": 111, "ts": True}):
            with self.subTest(body=body):
                resp, calls, _ev = self._call(body)
                self.assertEqual(resp.status_code, 400, body)
                self.assertEqual(calls, [], "非法请求不能写库")

    def test_accepts_string_numbers(self):
        resp, calls, events = self._call({"gid": "111", "ts": "1234"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(calls, [(111, 1234)])
        self.assertEqual(json.loads(resp.body), {"gid": 111, "ts": 1234})
        self.assertEqual(events[0]["type"], "read")

    def test_ts_optional(self):
        resp, calls, _ev = self._call({"gid": 111})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(calls, [(111, None)])

    def test_rejects_unicode_digits_and_int64_overflow(self):
        """``"²"`` 会让 int() 抛 ValueError；2^63 会让 SQLite 抛 OverflowError —— 都要 400。"""
        for body in ({"gid": 111, "ts": "²"}, {"gid": "²"},
                     {"gid": 111, "ts": 2 ** 63}, {"gid": 111, "ts": str(2 ** 63)},
                     {"gid": 111, "ts": 10 ** 19}):
            with self.subTest(body=body):
                resp, calls, events = self._call(body)
                self.assertEqual(resp.status_code, 400, body)
                self.assertEqual(calls, [], "非法请求不能写库")
                self.assertEqual(events, [], "非法请求不能推 read 事件")

    def test_accepts_int64_max(self):
        resp, calls, _ev = self._call({"gid": 111, "ts": 2 ** 63 - 1})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(calls, [(111, 2 ** 63 - 1)])


if __name__ == "__main__":
    unittest.main()
