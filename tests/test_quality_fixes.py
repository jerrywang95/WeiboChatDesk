# -*- coding: utf-8 -*-
"""2026-12-13 质量整改的回归测试（纯函数/接口层，不联网、不碰真实数据）。

覆盖：
* 发送身份：页面凭证 token 与磁盘 cookie 不一致时拒绝（旧页面不能拿新账号发）
* 监控范围：非监控群不再静默「已发送但没归档」，响应里带 not_watched
* 启动补抓：心跳时间在未来（时钟回拨）时按有缺口处理
* AI 上下文：超过 10 轮保留最新一问；长上下文不丢 ◆ 目标消息
* 升级：IPv6 监听地址归一（:: / [::1]）
* 配置向导：部分监控群缺失时必须明确确认才写回
"""
from __future__ import annotations

import io
import unittest
from contextlib import redirect_stdout
from unittest import mock

from backend import aihelper
from backend import main as m
from scripts import first_setup, upgrade


class _Req:
    def __init__(self, headers=None, query=None):
        self.headers = headers or {}
        self.query_params = query or {}


class CredCheckTest(unittest.TestCase):
    def test_correct_token_passes(self):
        with mock.patch.object(m, "_cred_hash", return_value="abc123"):
            self.assertIsNone(m._check_cred("abc123"))
            self.assertIsNone(m._check_cred("abc123", _Req({"origin": "http://127.0.0.1:8766"})))

    def test_browser_with_wrong_token_is_rejected(self):
        with mock.patch.object(m, "_cred_hash", return_value="abc123"):
            r = m._check_cred("old999", _Req({"origin": "http://127.0.0.1:8766"}))
            self.assertTrue(r is not None)
            self.assertEqual(r.status_code, 409)
            self.assertIn(b"identity_changed", r.body)

    def test_browser_without_token_is_rejected(self):
        with mock.patch.object(m, "_cred_hash", return_value="abc123"):
            r = m._check_cred("", _Req({"origin": "http://127.0.0.1:8766"}))
            self.assertTrue(r is not None)
            self.assertEqual(r.status_code, 409)

    def test_non_browser_call_without_token_is_allowed(self):
        # 命令行/脚本（无 Origin）仍可用；真正的换号保护在 _cred_mismatch
        with mock.patch.object(m, "_cred_hash", return_value="abc123"):
            self.assertIsNone(m._check_cred("", _Req({})))

    def test_no_cookie_lets_send_report_cookie_error(self):
        with mock.patch.object(m, "_cred_hash", return_value=""):
            self.assertIsNone(m._check_cred("", _Req({"origin": "http://127.0.0.1:8766"})))


class WatchedScopeTest(unittest.TestCase):
    def test_not_watched_flag(self):
        with mock.patch.object(m, "CFG", {"watched_gids": [111, 222]}), \
             mock.patch.object(m, "DEMO", False):
            self.assertFalse(m._not_watched(111))
            self.assertTrue(m._not_watched(333))
            self.assertFalse(m._not_watched(0))

    def test_demo_never_flags(self):
        with mock.patch.object(m, "CFG", {"watched_gids": [111]}), \
             mock.patch.object(m, "DEMO", True):
            self.assertFalse(m._not_watched(333))


class StartupDecisionTest(unittest.TestCase):
    def _pipe(self, boundary=1000, cursor=None, pending=False):
        p = mock.Mock()
        p.boundary.return_value = boundary
        p.cursor.return_value = cursor
        p.pending.return_value = pending
        return p

    def test_clock_skew_counts_as_gap(self):
        now = 1_700_000_000_000
        with mock.patch.object(m, "PIPELINE", self._pipe()):
            go, why = m._startup_decision(111, "on_anomaly", now, now + 60_000, 0, 30_000)
        self.assertTrue(go, why)
        self.assertIn("时间", why)

    def test_recent_heartbeat_skips(self):
        now = 1_700_000_000_000
        with mock.patch.object(m, "PIPELINE", self._pipe()):
            go, why = m._startup_decision(111, "on_anomaly", now, now - 5_000, 0, 30_000)
        self.assertFalse(go, why)


class FinalSendResponseTest(unittest.TestCase):
    """最终发送的「结果未知」必须落在 send_unconfirmed，不能报失败诱导重发。"""

    def test_truncated_200_is_unconfirmed(self):
        from backend import send

        class _R:
            status_code = 200
            text = "<html>gateway</html>"

            def json(self):
                raise ValueError("truncated")

        sess = mock.Mock()
        sess.post.return_value = _R()
        with self.assertRaises(send.SendUnconfirmed):
            send._post(sess, "http://example.invalid/send", {}, what="发送消息",
                       final_send=True)

    def test_connection_reset_after_send_is_unconfirmed(self):
        import requests
        from backend import send

        sess = mock.Mock()
        sess.post.side_effect = requests.ConnectionError("connection reset by peer")
        with self.assertRaises(send.SendUnconfirmed):
            send._post(sess, "http://example.invalid/send", {}, what="发送消息",
                       final_send=True)

    def test_upload_stage_connection_error_stays_failed(self):
        import requests
        from backend import send

        sess = mock.Mock()
        sess.post.side_effect = requests.ConnectionError("reset")
        with self.assertRaises(send.SendError) as ctx:
            send._post(sess, "http://example.invalid/upload", {}, what="上传文件")
        self.assertNotIsInstance(ctx.exception, send.SendUnconfirmed)

    def test_explicit_rejection_stays_failed(self):
        from backend import send

        class _R:
            status_code = 200
            text = "{}"

            def json(self):
                return {"result": False, "error": "denied"}

        sess = mock.Mock()
        sess.post.return_value = _R()
        with self.assertRaises(send.SendError) as ctx:
            send._post(sess, "http://example.invalid/send", {}, what="发送消息",
                       final_send=True)
        self.assertNotIsInstance(ctx.exception, send.SendUnconfirmed)


class AiContextTest(unittest.TestCase):
    def test_keeps_latest_question_beyond_ten_turns(self):
        turns = [{"q": f"QUESTION-{i:02d}", "a": f"ANSWER-{i:02d}"} for i in range(1, 12)]
        msgs = aihelper.build_messages({"turns": turns, "context": [{"text": "ctx"}]})
        body = "\n".join(x["content"] for x in msgs if x["role"] == "user")
        self.assertIn("QUESTION-11", body, "第 11 问（最新问题）不能被丢掉")
        self.assertNotIn("QUESTION-01", body, "只保留最近十轮")

    def test_long_context_keeps_marked_target(self):
        ctx = [{"sender": "s", "text": "X" * 600, "mark": False} for _ in range(21)]
        ctx[15]["text"] = "TARGET-MARK"
        ctx[15]["mark"] = True
        block = aihelper._context_block({"context": ctx})
        self.assertIn("TARGET-MARK", block)
        self.assertLess(len(block), 13000)


class UpgradeHostTest(unittest.TestCase):
    def test_ipv6_normalization(self):
        self.assertEqual(upgrade._normalize_host("::"), "::1")
        self.assertEqual(upgrade._normalize_host("[::1]"), "::1")
        self.assertEqual(upgrade._normalize_host("::1"), "::1")
        self.assertEqual(upgrade._normalize_host("0.0.0.0"), "127.0.0.1")
        self.assertEqual(upgrade._normalize_host(""), "127.0.0.1")
        self.assertEqual(upgrade._normalize_host("127.0.0.1"), "127.0.0.1")


class SetupChooseTest(unittest.TestCase):
    def _groups(self):
        return [{"id": 111, "name": "A"}, {"id": 222, "name": "B"}]

    def test_partial_missing_requires_confirmation(self):
        # 配置里有 111/222，但这次只查到 111：直接回车必须再确认一次
        cfg = {"watched_gids": [111, 222]}
        groups = [{"id": 111, "name": "A"}]
        with mock.patch.object(first_setup, "_ask", side_effect=["", "y"]) as ask, \
             redirect_stdout(io.StringIO()) as out:
            got = first_setup._choose(cfg, groups)
        self.assertEqual([g["id"] for g in got], [111])
        self.assertEqual(ask.call_count, 2, "必须先列出将被移除的群并征求确认")
        self.assertIn("222", out.getvalue())

    def test_partial_missing_can_go_back(self):
        cfg = {"watched_gids": [111, 222]}
        groups = [{"id": 111, "name": "A"}]
        with mock.patch.object(first_setup, "_ask", side_effect=["", "n", "111"]) as ask, \
             redirect_stdout(io.StringIO()):
            got = first_setup._choose(cfg, groups)
        self.assertEqual([g["id"] for g in got], [111])
        self.assertEqual(ask.call_count, 3)

    def test_complete_match_keeps_without_extra_prompt(self):
        cfg = {"watched_gids": [111, 222]}
        with mock.patch.object(first_setup, "_ask", side_effect=[""]) as ask, \
             redirect_stdout(io.StringIO()):
            got = first_setup._choose(cfg, self._groups())
        self.assertEqual(sorted(g["id"] for g in got), [111, 222])
        self.assertEqual(ask.call_count, 1)


if __name__ == "__main__":
    unittest.main()
