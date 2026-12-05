# -*- coding: utf-8 -*-
"""启动闸门：未完成的升级必须先恢复，禁止启动半新半旧的目录。"""
from __future__ import annotations

import json
import os
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env  # noqa: F401

from scripts import check_ready


def _free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class PendingGateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        cookie = self.root / "cookie.env"
        cookie.write_text("WEIBO_COOKIE=SUB=test\n", encoding="utf-8")
        cfg = {
            "db_path": str(self.root / "weibo_im.db"),
            "cookie_env_path": str(cookie),
            "watched_gids": [1],
            "port": _free_port(),
            "host": "127.0.0.1",
        }
        (self.root / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        self.env = {"WEIBOCHATDESK_CONFIG": str(self.root / "config.json")}

    def _pending(self):
        (self.root / ".upgrade-pending.json").write_text(
            json.dumps({"backup": ".upgrade-backup-20261206-000000"}), encoding="utf-8")

    def test_pending_blocks_start_with_exit_code_4(self):
        self._pending()
        with mock.patch.object(check_ready, "ROOT", self.root), \
                mock.patch.dict(os.environ, self.env, clear=False):
            code, msg = check_ready.check()
        self.assertEqual(code, 4)
        self.assertIn("--recover", msg)
        self.assertIn(".upgrade-backup-20261206-000000", msg)

    def test_ignore_flag_is_only_for_upgrade_selfcheck(self):
        self._pending()
        env = dict(self.env, WEIBOCHATDESK_IGNORE_PENDING="1")
        with mock.patch.object(check_ready, "ROOT", self.root), \
                mock.patch.dict(os.environ, env, clear=False):
            code, _msg = check_ready.check()
        self.assertNotEqual(code, 4, "升级过程中的自检不能被 pending 拦住")

    def test_normal_install_passes(self):
        with mock.patch.object(check_ready, "ROOT", self.root), \
                mock.patch.dict(os.environ, self.env, clear=False):
            code, msg = check_ready.check()
        self.assertEqual(code, 0, msg)


class BackendStartupGuardTest(unittest.TestCase):
    def test_backend_main_refuses_pending_directory(self):
        from backend import main
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".upgrade-pending.json").write_text("{}", encoding="utf-8")
            with mock.patch.object(main.settings, "TOOL_ROOT", root):
                with self.assertRaises(SystemExit) as cm:
                    main.main()
        self.assertEqual(cm.exception.code, 1)


if __name__ == "__main__":
    unittest.main()
