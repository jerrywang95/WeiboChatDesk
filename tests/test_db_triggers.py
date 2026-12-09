# -*- coding: utf-8 -*-
"""消息入库触发器回归：link_host 补列不能把 FTS 插入打成 malformed。

覆盖：
- 新库直接保存带链接的消息
- 从旧库（通用 AFTER UPDATE msg_au）初始化升级，旧触发器被实际替换
- 重复 init_db
- 链接入库后修改正文，FTS 仍能同步
"""
from __future__ import annotations

import json
import unittest

from . import _env
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
OLD_TRIGGER = """
CREATE TRIGGER msg_au AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, text, sender_name, group_name)
    VALUES ('delete', old.id, old.text, old.sender_name, old.group_name);
    INSERT INTO messages_fts(rowid, text, sender_name, group_name)
    VALUES (new.id, new.text, new.sender_name, new.group_name);
END;
"""


def msg(mid: str, text: str = "带链接的消息", ts: int = 1700000000000):
    uo = json.dumps([{"info": {"url_long": "https://example.com/a"},
                      "url_ori": "https://example.com/a"}], ensure_ascii=False)
    return {
        "mid": mid, "gid": GID, "msg_type": 321, "msg_type_name": "",
        "media_type": 0, "sender_id": 101, "sender_name": "测试员",
        "text": text, "url_objects": uo, "created_at": ts, "saved_at": ts,
        "raw_json": "{}",
    }


class DbTriggerTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()

    def _assert_link_ok(self, mid: str):
        conn = wdb.get_conn()
        row = conn.execute(
            "SELECT id, link_host FROM messages WHERE mid=?", (mid,)).fetchone()
        self.assertIsNotNone(row, "链接消息必须能入库")
        self.assertEqual(row["link_host"], "example.com")
        fts = conn.execute(
            "SELECT text FROM messages_fts WHERE rowid=?", (row["id"],)).fetchone()
        self.assertIsNotNone(fts, "入库后 FTS 必须有这一行")
        self.assertEqual(fts["text"], "带链接的消息")
        return conn, row

    def test_new_db_link_insert(self):
        self.assertTrue(wdb.save_message(msg("new-link")))
        self._assert_link_ok("new-link")

    def test_old_db_trigger_replaced_and_link_insert(self):
        conn = wdb.get_conn()
        conn.executescript("DROP TRIGGER IF EXISTS msg_au;" + OLD_TRIGGER)
        conn.commit()
        old_sql = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='msg_au'"
        ).fetchone()[0]
        self.assertNotIn("AFTER UPDATE OF", old_sql)
        # 模拟 v0.3.1 老库里已有普通消息（不带 url_objects，避免旧触发器先出问题）
        plain = msg("old-existing", "旧库里的消息")
        plain["url_objects"] = ""
        self.assertTrue(wdb.save_message(plain))
        old_row = conn.execute(
            "SELECT id FROM messages WHERE mid='old-existing'").fetchone()
        self.assertIsNotNone(old_row)
        # 模拟升级：旧库再次 init 必须替换通用触发器，而不是被 IF NOT EXISTS 跳过
        wdb.init_db()
        new_sql = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='msg_au'"
        ).fetchone()[0]
        self.assertIn("AFTER UPDATE OF text, sender_name, group_name", new_sql)
        # 旧数据仍在，FTS 也没被 init 破坏
        old_fts = conn.execute(
            "SELECT text FROM messages_fts WHERE rowid=?", (old_row["id"],)).fetchone()
        self.assertIsNotNone(old_fts)
        self.assertEqual(old_fts["text"], "旧库里的消息")
        self.assertTrue(wdb.save_message(msg("old-link")))
        self._assert_link_ok("old-link")

    def test_repeated_init_and_text_update_keeps_fts(self):
        for _ in range(3):
            wdb.init_db()
        self.assertTrue(wdb.save_message(msg("repeat-link")))
        conn, row = self._assert_link_ok("repeat-link")
        conn.execute("UPDATE messages SET text=? WHERE mid=?", ("更新后的正文", "repeat-link"))
        conn.commit()
        fts = conn.execute(
            "SELECT text FROM messages_fts WHERE rowid=?", (row["id"],)).fetchone()
        self.assertEqual(fts["text"], "更新后的正文")
        # 只改 link_host 不应触发 FTS 重写，也不应报错
        conn.execute("UPDATE messages SET link_host='example.org' WHERE mid=?", ("repeat-link",))
        conn.commit()
        self.assertEqual(
            conn.execute("SELECT link_host FROM messages WHERE mid='repeat-link'").fetchone()[0],
            "example.org")
        fts2 = conn.execute(
            "SELECT text FROM messages_fts WHERE rowid=?", (row["id"],)).fetchone()
        self.assertEqual(fts2["text"], "更新后的正文")


if __name__ == "__main__":
    unittest.main()
