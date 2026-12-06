# -*- coding: utf-8 -*-
"""分页回归测试（问题 6）。

* 向后翻页（newer_than）必须用 (created_at, id) 复合游标：页末 60 条同一毫秒
  时，只用时间戳会把同一批重复返回，前端去重后误判「已到底」。
* 向前翻页（page）的复合游标同样不能重复/漏条。
"""
from __future__ import annotations

import unittest

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
TS0 = 1700000000000


def insert(mid: str, ts: int, gid: int = GID, sender: int = 1):
    wdb.get_conn().execute(
        "INSERT OR IGNORE INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
        " VALUES(?,?,321,?,?,?,?,?)", (mid, gid, sender, "u", "t" + mid, ts, ts))


class NewerThanCursorTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        # 60 条同一毫秒 + 之后 10 条（问题场景）
        for i in range(60):
            insert("same%02d" % i, TS0)
        for i in range(60, 70):
            insert("later%02d" % i, TS0 + 1)
        wdb.get_conn().commit()

    def test_ts_only_repeats_same_page(self):
        """基线：只用 after_ts 会原样返回同一批（旧实现的 bug 现场）。"""
        from backend import store
        first = store.newer_than(GID, 0, limit=60)
        self.assertEqual(len(first), 60)
        again = store.newer_than(GID, first[-1]["ts"], limit=60)
        self.assertEqual({m["id"] for m in again}, {m["id"] for m in first})

    def test_after_id_advances_past_same_ms(self):
        from backend import store
        first = store.newer_than(GID, 0, limit=60)
        last = first[-1]
        nxt = store.newer_than(GID, last["ts"], limit=60, after_id=last["id"])
        self.assertEqual(len(nxt), 10, "同毫秒的 60 条之后必须能继续往后取")
        self.assertFalse({m["id"] for m in nxt} & {m["id"] for m in first})
        self.assertTrue(all(m["mid"].startswith("later") for m in nxt))

    def test_backward_page_no_overlap(self):
        from backend import store
        p1 = store.page(GID, None, None, 30)
        self.assertEqual(len(p1), 30)
        p2 = store.page(GID, p1[0]["ts"], p1[0]["id"], 30)
        self.assertEqual(len(p2), 30)
        self.assertFalse({m["id"] for m in p1} & {m["id"] for m in p2})
        # 三次翻完 70 条，不重不漏
        p3 = store.page(GID, p2[0]["ts"], p2[0]["id"], 30)
        ids = {m["id"] for m in p1 + p2 + p3}
        self.assertEqual(len(ids), 70)


class SparseGroupPlanTest(unittest.TestCase):
    """稀疏群：单群时间序查询必须走 (gid, created_at) 索引。

    只钉 idx_msg_ctime 时 `WHERE gid=? ORDER BY created_at DESC` 是按时间全表
    倒扫再逐行过滤：消息多的群很快凑够一页，稀疏群却可能扫描大量其他群的消息。
    """

    def setUp(self):
        _env.fresh_db()
        insert("a1", TS0)
        insert("a2", TS0 + 1000)
        wdb.get_conn().commit()

    def test_time_hint_single_gid(self):
        from backend import store
        self.assertEqual(store._time_hint(GID), " INDEXED BY idx_msg_gid_ctime")
        self.assertEqual(store._time_hint([GID]), " INDEXED BY idx_msg_gid_ctime")

    def test_time_hint_multi_gid_leaves_planner(self):
        from backend import store
        self.assertEqual(store._time_hint([GID, GID + 1]), "")

    def test_single_gid_page_plan_is_index_seek(self):
        from backend import store
        sql = (f"SELECT id FROM messages{store._time_hint(GID)} WHERE gid=? "
               "ORDER BY created_at DESC, id DESC LIMIT 80")
        plan = " ".join(" ".join(str(x) for x in r) for r in
                        wdb.get_conn().execute("EXPLAIN QUERY PLAN " + sql, (GID,)))
        self.assertIn("idx_msg_gid_ctime", plan)
        self.assertNotIn("SCAN messages", plan)

    def test_page_still_orders_desc(self):
        from backend import store
        items = store.page(GID, None, None, 10)
        self.assertEqual([m["mid"] for m in items], ["a1", "a2"])


if __name__ == "__main__":
    unittest.main()
