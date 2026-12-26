# -*- coding: utf-8 -*-
"""群昵称 + 佩戴中头衔（早鸟/夜猫/百灵/锦鲤/龙王）回归。"""
from __future__ import annotations

import json
import sqlite3
import unittest
from unittest import mock

from . import _env

_env.bootstrap()

from backend import main, settings, store  # noqa: E402

GID = 1001
NOW = 1_800_000_000_000
DAY = 86400 * 1000


def notice(mid, created, uid, title, icon="https://img.example/x.png", gid=GID, wrapped=False):
    data = {
        "nick": {"value": "某人", "scheme": f"sinaweibo://userinfo?uid={uid}"},
        "title": {"value": title, "scheme":
                  f"https://m.weibo.cn/c/fansgroup/identifierList?showmenu=0&title_id=1000&gid={gid}"},
    }
    if wrapped:
        # 历史入库形状：模板字段包在 info 下
        raw = {"type": "groupchat", "sub_type": 321, "info": {
            "template": "恭喜{{nick.DATA}}获得“{{title.DATA}}”标识",
            "data": data, "icon": icon, "gid": gid}}
    else:
        raw = {"type": 321, "sub_type": 101,
               "template": "恭喜{{nick.DATA}}获得“{{title.DATA}}”标识",
               "data": data, "icon": icon}
    return (mid, gid, created, json.dumps(raw, ensure_ascii=False))


class ActiveTitlesTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        conn = sqlite3.connect(settings.get()["db_path"])
        rows = [
            notice("m1", NOW - 3600_000, 101, "早鸟", "https://img.example/zao.png", wrapped=True),
            notice("m2", NOW - 7200_000, 101, "夜猫", "https://img.example/ye.png"),
            notice("m3", NOW - 3 * DAY, 102, "龙王", "https://img.example/long.png", wrapped=True),
            notice("m4", NOW - 25 * 3600_000, 103, "夜猫", "https://img.example/old.png"),
            notice("m5", NOW - 1800_000, 104, "百灵", "", wrapped=True),   # info 缺 icon 走内置兜底
            notice("m6", NOW - 20 * 3600_000, 101, "早鸟", "https://img.example/old-zao.png"),
            notice("m7", NOW - 1800_000, 105, "早鸟", gid=GID + 1),     # 别的群不能串进来
        ]
        conn.executemany(
            "INSERT INTO messages (mid, gid, created_at, saved_at, raw_json) VALUES (?, ?, ?, ?, ?)",
            [(r[0], r[1], r[2], r[2], r[3]) for r in rows])
        conn.commit()
        conn.close()

    def test_one_day_except_dragon_king_one_week(self):
        out = store.active_titles(GID, NOW)
        self.assertEqual(set(out), {"101", "102", "104"})
        self.assertEqual(sorted(t["name"] for t in out["101"]), ["夜猫", "早鸟"])
        for t in out["101"]:
            self.assertEqual(t["until"] - t["since"], DAY)
        early = next(t for t in out["101"] if t["name"] == "早鸟")
        self.assertEqual(early["icon"], "https://img.example/zao.png")
        self.assertEqual(early["since"], NOW - 3600_000)   # 取最近一次获得
        dragon = out["102"][0]
        self.assertEqual(dragon["name"], "龙王")
        self.assertEqual(dragon["until"] - dragon["since"], 7 * DAY)
        self.assertIn("mu1.sinaimg.cn", out["104"][0]["icon"])

    def test_expired_titles_dropped_when_time_moves_forward(self):
        out = store.active_titles(GID, NOW + DAY)
        self.assertEqual(set(out), {"102"})               # 早鸟/夜猫/百灵 已过 1 天
        out2 = store.active_titles(GID, NOW + 7 * DAY)
        self.assertEqual(out2, {})

    def test_historical_periods_keep_renewals_and_expired_awards(self):
        out = store.active_titles(GID, NOW - DAY, history=True)
        self.assertEqual(len([t for t in out["101"] if t["name"] == "早鸟"]), 2)
        self.assertEqual(out["103"][0]["name"], "夜猫")
        self.assertNotIn("105", out)


class GroupMetaApiTest(unittest.TestCase):
    def setUp(self):
        with main._GROUP_LOCK:
            main._GROUP_NICKS.clear()
            main._GROUP_TITLES.clear()

    def test_fetch_group_nicks_cleans_and_ignores_bad_rows(self):
        fake = {"result": True, "nick_infos": [
            {"uid": 5, "nick": " 记录 "}, {"uid": 0, "nick": "坏"}, {"uid": 6, "nick": ""},
            {"uid": "7", "nick": "七"},
        ]}
        with mock.patch.object(settings, "read_cookie", return_value=("COOKIE", "test")), \
             mock.patch.object(main.bundled_crawler, "make_session", return_value=object()), \
             mock.patch.object(main.bundled_crawler, "fetch_group_nicks", return_value=fake):
            out = main._fetch_group_nicks(GID)
        self.assertEqual(out, {"5": "记录", "7": "七"})

    def test_group_meta_merges_nicks_and_titles(self):
        with mock.patch.object(main, "_fetch_group_nicks", return_value={"5": "记录"}), \
             mock.patch.object(store, "active_titles", return_value={
                 "5": [{"name": "早鸟", "icon": "https://img.example/a.png",
                        "since": NOW, "until": NOW + DAY}]}):
            data = main._group_meta_get(GID)
        self.assertEqual(data["gid"], GID)
        self.assertEqual(data["nicks"], {"5": "记录"})
        self.assertEqual(data["titles"]["5"][0]["name"], "早鸟")


if __name__ == "__main__":
    unittest.main()
