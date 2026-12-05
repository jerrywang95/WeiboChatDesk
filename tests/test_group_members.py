# -*- coding: utf-8 -*-
"""群成员解析：群主/管理员置顶、其余按名字拼音升序、嘉宾标记。"""
from __future__ import annotations

import unittest

from . import _env

_env.bootstrap()

from backend.main import _parse_group_members  # noqa: E402


class GroupMembersParseTest(unittest.TestCase):
    def test_pin_owner_admin_and_sort_rest_by_name(self):
        raw = {
            "result": True,
            "member_count": 6,
            "owner": 5,
            "admins": [2, 3],
            "guests": [3, 4],
            "member_infos": [
                {"uid": 10, "screen_name": "张三", "jp": "zhangsan"},
                {"uid": 2, "screen_name": "李四", "jp": "lisi"},
                {"uid": 4, "screen_name": "王五", "jp": "wangwu"},
                {"uid": 5, "screen_name": "群主", "jp": "qz"},
                {"uid": 3, "screen_name": "管理员", "jp": "gly"},
                {"uid": 1, "screen_name": "Alice", "jp": "alice"},
            ],
        }
        out = _parse_group_members(raw)
        self.assertEqual(out["source"], "official")
        self.assertEqual(out["member_count"], 6)
        self.assertEqual([x["sender_id"] for x in out["items"]], [5, 3, 2, 1, 4, 10])
        self.assertEqual(out["items"][0]["role"], "owner")
        self.assertEqual(out["items"][1]["role"], "admin")
        self.assertTrue(out["items"][1]["guest"])       # 管理员同时是嘉宾
        self.assertEqual(out["items"][2]["role"], "admin")
        self.assertEqual(out["items"][3]["role"], "member")
        self.assertEqual(out["items"][4]["role"], "guest")
        self.assertTrue(out["items"][4]["guest"])

    def test_missing_roles_and_bad_uids_are_tolerated(self):
        raw = {
            "result": True,
            "member_count": 2,
            "owner": 5,
            "admins": None,
            "guests": None,
            "member_infos": [{"uid": 0, "screen_name": "坏数据"}, {"uid": 7, "screen_name": "正常"}],
        }
        out = _parse_group_members(raw)
        self.assertEqual([x["sender_id"] for x in out["items"]], [7])
        self.assertEqual(out["owner"], 5)
        self.assertEqual(out["admins"], [])
        self.assertEqual(out["guests"], [])


if __name__ == "__main__":
    unittest.main()
