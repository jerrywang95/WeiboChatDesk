# -*- coding: utf-8 -*-
"""旧消息表态实时同步回归（离线、虚构数据，不连微博/真实库）。

覆盖：
  * 既有 attitude_update schema 的校验（nested data.mid / 外层 mid/id / 冲突/畸形）
  * 空列表=明确清除；缺字段/未知 subtype 不得按清空处理
  * 只更新已存在的消息行；不新增消息、不动补抓边界/群 max_mid
  * 历史读取优先 attitude_data，并兼容旧 raw_json；明确清除压过旧值
"""
from __future__ import annotations

import json
import unittest
from unittest import mock

from . import _env
from backend import settings
from backend import store
from backend.live import LiveClient, parse_attitude_push
from backend.pipeline import Pipeline
import weibo_im.db as wdb

GID = _env.DEFAULT_GID
OTHER_GID = GID + 1
MID = "9000000000000002"          # 16 位虚构 ID：验证字符串精度


def event(mid=MID, gid=GID, attitudes=None, nested=True, info_type="attitude_update",
          sub_type=9999, extra=None):
    d = {}
    if mid is not None:
        d["mid"] = mid
    if attitudes is not None:
        d["attitudes"] = attitudes
    if extra:
        d.update(extra)
    info = {"gid": gid, "type": info_type}
    if nested:
        info["data"] = d
    else:
        info.update(d)
    return {"sub_type": sub_type, "type": "groupchat", "info": info}


def seed(p: Pipeline, mid=MID, gid=GID, att_raw=None, ts=1700000000000):
    wdb.save_message({
        "mid": str(mid), "gid": gid, "msg_type": 321, "sender_id": 7,
        "sender_name": "虚构用户", "text": "虚构消息", "created_at": ts,
        "raw_json": json.dumps(att_raw or {}, ensure_ascii=False),
    })


def make_pipeline(on_new=None) -> Pipeline:
    _env.fresh_db()
    cfg = dict(settings.get())
    cfg["watched_gids"] = [GID, OTHER_GID]
    cfg["download_media"] = False
    return Pipeline(cfg, on_new=on_new)


class ParseAttitudePushTest(unittest.TestCase):
    def test_nested_mid_and_normalized_attitudes(self):
        ev = event(attitudes=[{"name": "赞", "count": "2"}, "开心"],
                   extra={"users": {"1": {"name": "u"}}})
        upd = parse_attitude_push(ev)
        self.assertIsNotNone(upd)
        self.assertEqual(upd["gid"], GID)
        self.assertEqual(upd["mid"], MID)
        self.assertEqual(upd["attitudes"], [{"name": "赞", "count": 2},
                                            {"name": "开心", "count": 0}])
        self.assertIn("users", upd)

    def test_outer_info_id_and_mid_are_accepted(self):
        ev = event(mid=None, attitudes=[{"name": "赞", "count": 1}])
        ev["info"]["id"] = MID
        upd = parse_attitude_push(ev)
        self.assertEqual(upd["mid"], MID)
        ev2 = event(mid=None, attitudes=[{"name": "赞", "count": 1}])
        ev2["info"]["mid"] = MID
        self.assertEqual(parse_attitude_push(ev2)["mid"], MID)

    def test_legacy_outer_attitudes_and_nested_clear_precedence(self):
        old = [{"name": "旧", "count": 1}]
        ev = event(attitudes=old, nested=False)
        self.assertEqual(parse_attitude_push(ev)["attitudes"], old)
        ev["info"]["data"] = {"mid": MID}
        self.assertEqual(parse_attitude_push(ev)["attitudes"], old)
        ev["info"]["data"]["attitudes"] = []
        self.assertEqual(parse_attitude_push(ev)["attitudes"], [])
        ev["info"]["data"]["attitudes"] = None
        self.assertIsNone(parse_attitude_push(ev))

    def test_nested_and_outer_same_id_ok(self):
        ev = event(attitudes=[], extra={"mid": MID})
        ev["info"]["id"] = MID
        self.assertEqual(parse_attitude_push(ev)["mid"], MID)

    def test_nested_and_outer_conflict_rejected(self):
        ev = event(attitudes=[], extra={"mid": MID})
        ev["info"]["id"] = "9000000000000003"
        self.assertIsNone(parse_attitude_push(ev))

    def test_gid_conflict_between_info_and_data_rejected(self):
        ev = event(attitudes=[], extra={"gid": OTHER_GID})
        self.assertIsNone(parse_attitude_push(ev))

    def test_empty_list_is_explicit_clear(self):
        self.assertEqual(parse_attitude_push(event(attitudes=[]))["attitudes"], [])

    def test_missing_or_malformed_rejected(self):
        self.assertIsNone(parse_attitude_push(event(attitudes=None)))
        for bad in (None, "x", 3, {"name": "赞"}):
            ev = event(attitudes=[])
            ev["info"]["data"]["attitudes"] = bad
            self.assertIsNone(parse_attitude_push(ev), bad)
        bad_items = [None, 1, {"count": 1}, {"name": ""},
                     {"name": "赞", "count": -1}, {"name": "赞", "count": True},
                     {"name": "赞", "count": "abc"}]
        for item in bad_items:
            ev = event(attitudes=[item])
            self.assertIsNone(parse_attitude_push(ev), item)
        ev = event(attitudes=[])
        ev["info"]["data"]["users"] = []
        self.assertIsNone(parse_attitude_push(ev))

    def test_unknown_type_or_subtype_rejected(self):
        self.assertIsNone(parse_attitude_push(event(attitudes=[], info_type="other")))
        self.assertIsNone(parse_attitude_push(event(attitudes=[], sub_type=9998)))
        ev = event(attitudes=[])
        del ev["info"]["type"]
        self.assertIsNone(parse_attitude_push(ev))

    def test_large_int_mid_keeps_precision(self):
        ev = event(mid=9000000000000002, attitudes=[])
        self.assertEqual(parse_attitude_push(ev)["mid"], "9000000000000002")


class ApplyAttitudeTest(unittest.TestCase):
    def test_update_existing_row_and_history_read(self):
        p = make_pipeline()
        seed(p, att_raw={"attitude_info": {"attitudes": [{"name": "旧", "count": 9}]}})
        before = wdb.get_conn().execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        raw_before = wdb.get_conn().execute(
            "SELECT raw_json FROM messages WHERE mid=?", (MID,)).fetchone()[0]
        boundary = p.boundary(GID)
        res = p.apply_attitude_update(GID, MID, [{"name": "新", "count": 2}])
        self.assertTrue(res["ok"], res)
        self.assertEqual(wdb.get_conn().execute(
            "SELECT COUNT(*) FROM messages").fetchone()[0], before)
        self.assertEqual(wdb.get_conn().execute(
            "SELECT raw_json FROM messages WHERE mid=?", (MID,)).fetchone()[0], raw_before)
        self.assertEqual(p.boundary(GID), boundary)      # 不污染补抓边界
        msg = store.fetch_by_mids(GID, [MID])[0]
        self.assertEqual(msg["attitudes"], [{"name": "新", "count": 2}])

        # 明确清除：历史读取必须得到空列表，不能回退到 raw_json 的旧值
        res2 = p.apply_attitude_update(GID, MID, [])
        self.assertTrue(res2["ok"], res2)
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"], [])

    def test_legacy_raw_json_still_read_when_attitude_data_missing(self):
        p = make_pipeline()
        seed(p, att_raw={"attitude_info": {"attitudes": [{"name": "旧", "count": 1}]}})
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"],
                         [{"name": "旧", "count": 1}])

    def test_legacy_attitude_data_fallback_and_raw_precedence(self):
        old = [{"name": "历史原文", "count": 1}]
        fallback = [{"name": "旧库列", "count": 2}]
        self.assertEqual(store.extract_attitudes({
            "raw_json": json.dumps({"attitude_info": {"attitudes": old}}),
            "attitude_data": json.dumps({"attitudes": []}),
        }), old)
        self.assertEqual(store.extract_attitudes({
            "raw_json": "{}",
            "attitude_data": json.dumps({"attitude_info": {"attitudes": fallback}}),
        }), fallback)

    def test_legacy_database_without_attitude_column_keeps_reading(self):
        p = make_pipeline()
        old = [{"name": "历史原文", "count": 1}]
        seed(p, att_raw={"attitude_info": {"attitudes": old}})
        conn = wdb.get_conn()
        # 模拟真·旧库：旧库没有 idx_msg_attitude（索引依赖 attitude_data 列）
        conn.execute("DROP INDEX IF EXISTS idx_msg_attitude")
        conn.execute("ALTER TABLE messages DROP COLUMN attitude_data")
        conn.commit()
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"], old)
        self.assertFalse(p.apply_attitude_update(GID, MID, [])["ok"])

    def test_unknown_message_not_created(self):
        p = make_pipeline()
        before = wdb.get_conn().execute("SELECT COUNT(*) FROM messages").fetchone()[0]
        res = p.apply_attitude_update(GID, MID, [{"name": "赞", "count": 1}])
        self.assertFalse(res["ok"])
        self.assertEqual(res["reason"], "not_found")
        self.assertEqual(wdb.get_conn().execute(
            "SELECT COUNT(*) FROM messages").fetchone()[0], before)

    def test_gid_conflict_rejected(self):
        p = make_pipeline()
        seed(p)
        res = p.apply_attitude_update(OTHER_GID, MID, [{"name": "赞", "count": 1}])
        self.assertFalse(res["ok"])
        self.assertEqual(res["reason"], "gid_conflict")
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"], [])

    def test_duplicate_update_is_idempotent_and_no_new_event(self):
        news = []
        p = make_pipeline(on_new=news.append)
        seed(p)
        upd = [{"name": "赞", "count": 1}]
        self.assertTrue(p.apply_attitude_update(GID, MID, upd)["ok"])
        self.assertTrue(p.apply_attitude_update(GID, MID, upd)["ok"])
        self.assertEqual(news, [])
        self.assertEqual(wdb.get_conn().execute(
            "SELECT COUNT(*) FROM messages").fetchone()[0], 1)
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"], upd)


class LiveClientAttitudeTest(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.p = make_pipeline()
        cfg = dict(settings.get())
        cfg["watched_gids"] = [GID]
        self.lc = LiveClient(cfg, self.p, on_events=lambda evs: self.events.extend(evs))

    def test_valid_push_is_persisted_then_broadcast(self):
        seed(self.p)
        self.lc._on_push(event(attitudes=[{"name": "赞", "count": 1}]))
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"],
                         [{"name": "赞", "count": 1}])
        self.assertEqual(self.events, [{"type": "attitude", "gid": GID, "mid": MID,
                                        "attitudes": [{"name": "赞", "count": 1}]}])
        self.assertEqual(self.lc.snapshot()["pushed"], 0)

    def test_main_callback_forwards_attitude_event_to_queue(self):
        from backend import main
        ev = {"type": "attitude", "gid": GID, "mid": MID, "attitudes": []}
        with mock.patch.object(main, "_emit_threadsafe") as emit:
            main._on_live_events([ev])
            emit.assert_called_once_with(ev)

    def test_unknown_message_is_not_broadcast_or_created(self):
        self.lc._on_push(event(attitudes=[{"name": "赞", "count": 1}]))
        self.assertEqual(self.events, [])
        self.assertEqual(wdb.get_conn().execute(
            "SELECT COUNT(*) FROM messages").fetchone()[0], 0)

    def test_missing_attitudes_is_not_treated_as_clear(self):
        seed(self.p)
        self.p.apply_attitude_update(GID, MID, [{"name": "旧", "count": 1}])
        self.lc._on_push(event(attitudes=None))
        self.assertEqual(self.events, [])
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"],
                         [{"name": "旧", "count": 1}])

    def test_unknown_subtype_does_not_touch_attitudes(self):
        seed(self.p)
        self.p.apply_attitude_update(GID, MID, [{"name": "旧", "count": 1}])
        ev = event(attitudes=[], sub_type=9998)
        ev["info"]["id"] = "9000000000000099"
        ev["info"]["content"] = "虚构普通消息"
        self.lc._on_push(ev)
        self.assertEqual(self.events, [])
        self.assertEqual(store.fetch_by_mids(GID, [MID])[0]["attitudes"],
                         [{"name": "旧", "count": 1}])


if __name__ == "__main__":
    unittest.main()
