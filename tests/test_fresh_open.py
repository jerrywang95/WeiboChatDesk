# -*- coding: utf-8 -*-
"""「新开箱」默认策略回归（Python 版 /api/messages per、initial_fill、按需上翻、空页/短页规则）。

背景：全新安装后旧逻辑启动就每群翻 20 页（≈1000 条）往回补，且「一页空/短就判到头」；
合并视图的 /api/messages 又没有 per=1 的每群配额，热闹的群会把另一群挤没。
现在的约定：
  * 空库启动只取最近 100 条/群（initial_fill），不再自动回填 20 页；
  * 更早的消息按需上翻（fetch_older_page / POST /api/history/page）；
  * 深区连续两次空页才算到头；短页不判到头；
  * /api/messages?per=1 多群按每群 limit 条取。
"""
from __future__ import annotations

import asyncio
import unittest

from . import _env
from tests.test_catchup import GID, FakeCrawler, make_pipeline, raw

import weibo_im.db as wdb


def mids_in_db(gid=GID) -> set[int]:
    return {int(r[0]) for r in wdb.get_conn().execute(
        "SELECT mid FROM messages WHERE gid=?", (gid,)).fetchall()}


class ScriptedCrawler(FakeCrawler):
    """可注入「某一次请求返回空页 / 短页」的假历史接口。"""

    def __init__(self, mids, blanks=(), shorts=()):
        super().__init__(mids)
        self.blanks = set(blanks)      # 第 N 次调用（1 起）返回空页
        self.shorts = dict(shorts)     # 第 N 次调用 → 只给这么多条

    def fetch_messages(self, session, gid, count=50, max_mid=None):
        n = len(self.calls) + 1
        if n in self.blanks:
            self.calls.append(max_mid)
            return []
        rows = super().fetch_messages(session, gid, count=count, max_mid=max_mid)
        if n in self.shorts:
            return rows[-self.shorts[n]:]
        return rows


class FreshOpenPolicyTest(unittest.TestCase):
    def test_initial_fill_takes_latest_100_and_releases_zero_boundary(self):
        p = make_pipeline(_env.fresh_db(), range(1000, 1206))
        self.assertEqual(p.boundary(GID), 0, "启动时冻结的是 0 边界（空库）")
        res = p.initial_fill(GID, 100)
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["new"], 100, "只取最近 100 条（2 页）")
        got = mids_in_db()
        self.assertEqual(len(got), 100)
        self.assertEqual((min(got), max(got)), (1106, 1205))
        self.assertEqual(len(p.crawler.calls), 2, "只翻了 2 页")
        self.assertIsNone(p.boundary(GID), "0 边界要清掉：之后同步只补增量")
        # 之后手动/重连同步：增量，不回头翻旧账（一页接上）
        p.crawler.calls.clear()
        res2 = p.catch_up(GID, 20)
        self.assertEqual(res2["status"], "ok")
        self.assertEqual(res2["new"], 0)
        self.assertEqual(len(p.crawler.calls), 1, "只剩最新一页这一请求")

    def test_fetch_older_page_walks_until_empty(self):
        p = make_pipeline(_env.fresh_db(), range(1000, 1206))
        p.initial_fill(GID, 100)
        r1 = p.fetch_older_page(GID)
        self.assertEqual((r1["added"], r1["fetched"], r1["at_end"]), (50, 50, False))
        self.assertEqual(min(mids_in_db()), 1056)
        r2 = p.fetch_older_page(GID)
        self.assertEqual((r2["added"], r2["fetched"], r2["at_end"]), (50, 50, False))
        r3 = p.fetch_older_page(GID)
        self.assertEqual((r3["added"], r3["fetched"], r3["at_end"]), (6, 6, False), "短页不算到头")
        r4 = p.fetch_older_page(GID)
        self.assertEqual((r4["added"], r4["fetched"], r4["at_end"]), (0, 0, True), "空页才到头")
        self.assertEqual(len(mids_in_db()), 206)

    def test_single_empty_page_does_not_finish(self):
        p = make_pipeline(_env.fresh_db(), range(1000, 1206))
        c = ScriptedCrawler(range(1000, 1206), blanks={2})   # 第 2 次请求空响应
        p.crawler = c
        res = p.catch_up(GID, 30)
        self.assertEqual(res["status"], "ok", res)
        self.assertEqual(len(mids_in_db()), 206, "单次空页后必须接着把整段补完")
        self.assertEqual(c.calls[1], c.calls[2], "空页重放同一个游标，不前进")

    def test_short_page_does_not_finish_until_two_empty_pages(self):
        p = make_pipeline(_env.fresh_db(), range(1000, 1206))
        c = ScriptedCrawler(range(1000, 1206))
        p.crawler = c
        res = p.catch_up(GID, 30)
        self.assertEqual(res["status"], "ok", res)
        self.assertEqual(len(mids_in_db()), 206)
        # 5 页真实数据（最后一页 6 条短页）+ 2 次空页确认 = 7 次请求，最后两次是同游标重放
        self.assertEqual(len(c.calls), 7, c.calls)
        self.assertEqual(c.calls[-1], c.calls[-2])
        self.assertEqual(c.calls[-1], "1000")

    def test_short_page_in_middle_does_not_finish(self):
        # 第 2 次请求只给 30 条（模拟平台返回不全）→ 不能判到头，还得把更早的补完
        p = make_pipeline(_env.fresh_db(), range(1000, 1206))
        c = ScriptedCrawler(range(1000, 1206), shorts={2: 30})
        p.crawler = c
        res = p.catch_up(GID, 30)
        self.assertEqual(res["status"], "ok", res)
        got = mids_in_db()
        self.assertIn(1000, got, "短页之后还要继续往更早翻")
        self.assertEqual(max(got), 1205)

    def test_history_page_route_reads_gid_from_body(self):
        """真实前端 POST JSON {gid}（无查询串）；路由必须能从 body 读到 gid。"""
        from tests.test_api import _Req, body_of
        import backend.main as m

        _env.fresh_db()
        seen = []

        class FakePipe:
            def fetch_older_page(self, gid):
                seen.append(gid)
                return {"ok": True, "gid": gid, "added": 2, "fetched": 2, "at_end": False}

        old_p, old_demo = m.PIPELINE, m.DEMO
        old_gids = list(m.CFG["watched_gids"])
        m.PIPELINE, m.DEMO, m.CFG["watched_gids"] = FakePipe(), False, [GID]
        try:
            r = asyncio.run(m.api_history_page(_Req({}, {"gid": GID})))
            self.assertEqual(r.status_code, 200)
            self.assertEqual(body_of(r)["added"], 2)
            self.assertEqual(seen, [GID])
            bad = asyncio.run(m.api_history_page(_Req({}, {"gid": 999999})))
            self.assertEqual(bad.status_code, 400, "不在监控列表的群拒绝")
            self.assertEqual(len(seen), 1)
        finally:
            m.PIPELINE, m.DEMO, m.CFG["watched_gids"] = old_p, old_demo, old_gids

    def test_api_messages_per_group_quota(self):
        from tests.test_api import _Req, body_of
        import backend.main as m

        _env.fresh_db()
        conn = wdb.get_conn()
        for i in range(1, 31):
            conn.execute(
                "INSERT INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
                " VALUES(?,?,321,9,'乙',?,?,?)",
                (str(1000 + i), GID, "a%d" % i, 1_700_000_000_000 + i * 1000, 1))
        for i in range(1, 6):
            conn.execute(
                "INSERT INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
                " VALUES(?,?,321,9,'乙',?,?,?)",
                (str(2000 + i), 1002, "b%d" % i, 1_700_100_000_000 + i * 1000, 1))
        conn.commit()
        plain = body_of(asyncio.run(m.api_messages(_Req({"gids": "%d,1002" % GID, "limit": "10"}))))["items"]
        self.assertEqual(len(plain), 10, "不带 per：两群合计 10 条")
        self.assertEqual(sum(1 for x in plain if x["gid"] == GID), 5, "热闹的群把另一群挤掉一半")
        per = body_of(asyncio.run(m.api_messages(
            _Req({"gids": "%d,1002" % GID, "limit": "10", "per": "1"}))))["items"]
        n1 = sum(1 for x in per if x["gid"] == GID)
        n2 = sum(1 for x in per if x["gid"] == 1002)
        self.assertEqual((n1, n2, len(per)), (10, 5, 15), "per=1：每群各取最多 10 条")
        keys = [(x["ts"], x["id"]) for x in per]
        self.assertEqual(keys, sorted(keys), "合并后按 (ts,id) 升序")


if __name__ == "__main__":
    unittest.main()
