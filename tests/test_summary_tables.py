# -*- coding: utf-8 -*-
"""汇总表回归：group_senders / group_activity 与全表聚合必须逐项一致。

成员面板、统计面板的冷启动查询都改走汇总表（触发器维护）。汇总表一旦和
messages 不一致，面板会静默显示过期数字，所以这里用同一份数据跑两套口径
逐字段对比，并覆盖「老库首次回填」这条路径。
"""
from __future__ import annotations

import unittest

from . import _env
import weibo_im.db as wdb
from backend import store

GID = _env.DEFAULT_GID
TS0 = 1700000000000          # 2023-11-15 06:13:20 +08:00


def insert(mid, ts, sender, name, gid=GID, text="t"):
    wdb.get_conn().execute(
        "INSERT INTO messages(mid,gid,msg_type,sender_id,sender_name,text,created_at,saved_at)"
        " VALUES(?,?,321,?,?,?,?,?)", (mid, gid, sender, name, text, ts, ts))


class SummaryTablesTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        store._stats_cache.clear()
        store._members_cache.clear()
        # 三天、跨小时、三个正常发言者 + 一个系统发送者（sender_id=0）
        for i in range(90):
            insert("m%03d" % i, TS0 + i * 3600_000, 101 + (i % 3), "u%d" % (101 + (i % 3)))
        for i in range(5):
            insert("sys%02d" % i, TS0 + i * 1000, 0, "系统")
        wdb.get_conn().commit()

    def tearDown(self):
        store._stats_cache.clear()
        store._members_cache.clear()

    def test_members_match_full_group_by(self):
        got = store.members(GID)
        raw = wdb.get_conn().execute(
            "SELECT sender_id, MAX(sender_name) name, COUNT(*) cnt, MAX(created_at) last_ts"
            " FROM messages WHERE gid=? AND sender_id != 0 GROUP BY sender_id"
            " ORDER BY cnt DESC, last_ts DESC", (GID,)).fetchall()
        self.assertTrue(got)
        self.assertEqual([(r["sender_id"], r["count"]) for r in got],
                         [(r["sender_id"], r["cnt"]) for r in raw])

    def test_stats_match_full_table_aggregation(self):
        got = store.stats(GID)
        old = store._stats_from_messages(wdb.get_conn(), GID)
        self.assertEqual(got, old)
        self.assertEqual(got["total"], 95)

    def test_activity_sum_equals_message_count(self):
        conn = wdb.get_conn()
        n = conn.execute("SELECT COUNT(*) FROM messages WHERE gid=?", (GID,)).fetchone()[0]
        s = conn.execute("SELECT SUM(cnt) FROM group_activity WHERE gid=?", (GID,)).fetchone()[0]
        self.assertEqual(n, s)

    def test_backfill_rebuilds_activity_and_matches(self):
        """模拟老库：清空汇总表后重新回填，统计结果必须和全表口径一致。"""
        conn = wdb.get_conn()
        conn.execute("DELETE FROM group_activity")
        conn.commit()
        store._stats_cache.clear()
        self.assertIsNone(store._stats_from_activity(conn, GID))
        old = store._stats_from_messages(conn, GID)

        wdb._backfill_group_activity(conn)
        store._stats_cache.clear()
        self.assertEqual(store.stats(GID), old)

    def test_new_insert_keeps_summaries_in_sync(self):
        insert("late001", TS0 + 400 * 3600_000, 202, "新人")
        wdb.get_conn().commit()
        got = store.stats(GID)
        old = store._stats_from_messages(wdb.get_conn(), GID)
        self.assertEqual(got, old)
        self.assertIn("新人", [t["name"] for t in got["top"]])


if __name__ == "__main__":
    unittest.main()
