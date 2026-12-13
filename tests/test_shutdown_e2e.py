# -*- coding: utf-8 -*-
"""端到端：后台控制器的「正常退出」通道真的能让服务自己收尾。

在临时目录、临时配置、随机端口上起一个真的 ``python -m backend.main``：
错误 token 必须 403 且服务继续运行；正确 token 必须 200，并在 15 秒内
以退出码 0 结束（日志里能看到 uvicorn 的 lifespan shutdown）。
不接触真实配置/数据库，也不会动本机正在运行的实例。
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from . import _env  # noqa: F401  （统一测试临时目录）

ROOT = Path(__file__).resolve().parent.parent
TOKEN = "e2e-control-token"


def _free_port() -> int:
    s = socket.socket()
    try:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])
    finally:
        s.close()


class ShutdownE2ETest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.port = _free_port()
        cfg = {
            "db_path": str(self.tmp / "e2e.db"),
            "crawler_project_dir": "",
            "media_root": str(self.tmp / "media"),
            "cookie_env_path": str(self.tmp / "cookie.env"),
            "host": "127.0.0.1",
            "port": self.port,
            "watched_gids": [],
            "live_enabled": False,
            "catchup_mode": "on_anomaly",
            "download_media": False,
            "read_state_db": str(self.tmp / "read_state.db"),
            "cache_root": str(self.tmp / "cache"),
            "send_enabled": False,
            "open_browser": False,
            "tls_verify": True,
            "ai": {"api_key": "", "api_key_env": "WCD_E2E_UNSET", "api_key_file": "",
                   "tavily_api_key": ""},
        }
        self.cfg = self.tmp / "config.json"
        self.cfg.write_text(json.dumps(cfg), encoding="utf-8")
        self.log = open(self.tmp / "server.log", "wb")  # noqa: SIM115
        env = {k: v for k, v in os.environ.items() if not k.startswith("WEIBOCHATDESK_")}
        env.update({
            "WEIBOCHATDESK_CONFIG": str(self.cfg),
            "WEIBOCHATDESK_CONTROL_TOKEN": TOKEN,
            "WEIBOCHATDESK_NO_UPDATE_CHECK": "1",
            "WEIBOCHATDESK_OPEN_BROWSER": "0",
            "PYTHONUTF8": "1",
        })
        self.child = subprocess.Popen(
            [sys.executable, "-u", "-m", "backend.main"], cwd=str(ROOT), env=env,
            stdin=subprocess.DEVNULL, stdout=self.log, stderr=subprocess.STDOUT)

    def tearDown(self):
        if self.child.poll() is None:
            self.child.kill()
            try:
                self.child.wait(timeout=10)
            except Exception:
                pass
        try:
            self.log.close()
        except OSError:
            pass

    def _wait_ready(self, timeout: float = 40.0) -> bool:
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.child.poll() is not None:
                return False
            try:
                with urllib.request.urlopen(
                        "http://127.0.0.1:%d/api/status" % self.port, timeout=1) as r:
                    if r.status == 200:
                        return True
            except Exception:
                pass
            time.sleep(0.25)
        return False

    def _post(self, token: str):
        req = urllib.request.Request(
            "http://127.0.0.1:%d/api/internal/shutdown" % self.port,
            data=b"", method="POST",
            headers={"X-WCD-Control": token, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=3) as r:
                return r.status
        except urllib.error.HTTPError as e:
            code = e.code
            try:
                e.close()
            except Exception:
                pass
            return code

    def test_wrong_token_rejected_then_graceful_exit(self):
        if not self._wait_ready():
            self.skipTest("本机无法在 40 秒内启动临时服务（端口/权限受限？）")

        self.assertEqual(self._post("wrong-token"), 403)
        self.assertIsNone(self.child.poll(), "错误 token 不能把服务关掉")

        started = time.time()
        self.assertEqual(self._post(TOKEN), 200)
        try:
            rc = self.child.wait(timeout=15)
        except subprocess.TimeoutExpired:
            self.fail("收到停止请求 15 秒内没有退出")
        elapsed = time.time() - started
        self.assertEqual(rc, 0, "正常退出必须是 0")
        self.assertLess(elapsed, 15)
        log_text = (self.tmp / "server.log").read_text(encoding="utf-8", errors="replace")
        self.assertIn("Application shutdown complete", log_text,
                      "必须是 uvicorn 的 lifespan 正常收尾，而不是被强杀")


if __name__ == "__main__":
    unittest.main()
