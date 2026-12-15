"""Offline tests for the desktop package. No existing profile is opened."""
from pathlib import Path
import json
import os
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import requests
import websocket
from desktop.service import identify, select

ROOT = Path(__file__).resolve().parent
APP = ROOT / "out" / "WeiboChatDesk"


class DesktopTest(unittest.TestCase):
    def test_selection(self):
        with patch("backend.weibo_groups.validate_cookie", return_value=("123", "test")), \
             patch("backend.weibo_groups.fetch_joined_groups", return_value=[{"id": 101}]):
            uid, _, groups = identify("not-a-real-session")
        self.assertEqual(uid, "123")
        self.assertEqual(select(groups, ["101", "101"]), [{"id": 101}])
        for ids in ([], ["102"], ["101", "102"]):
            with self.assertRaises(ValueError):
                select(groups, ids)

    def test_packaged_account(self):
        self.exercise_package(False)

    def test_packaged_demo(self):
        self.exercise_package(True)

    def exercise_package(self, demo):
        if not (APP / "runtime/python.exe").exists():
            self.skipTest("Build the Windows package first")
        with tempfile.TemporaryDirectory() as temp, requests.Session() as s:
            s.trust_env = False
            args = [APP / "desktop/service.py"]
            if not demo:
                sandbox = Path(temp)/"account-123"
                sandbox.mkdir()
                (sandbox / "config.json").write_text('{"live_enabled":false,"catchup_mode":"off"}')
                args = ["-c", """
import sys, pathlib
sys.path.insert(0, str(pathlib.Path.cwd()))
from desktop import service
from backend import weibo_groups
weibo_groups.validate_cookie = lambda c: ('123','示例用户')
weibo_groups.fetch_joined_groups = lambda c: [{'id':111,'name':'示例群','private':'never-export'}]
def offline(event,args):
    if event=='socket.connect' and args[1][0]!='127.0.0.1':
        raise RuntimeError('offline test')
sys.addaudithook(offline)
service.run()
"""]
            proc = subprocess.Popen([APP / "runtime/python.exe", "-I", "-B", "-u", "-X", "utf8",
                                     *args, temp], cwd=APP,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    env={**os.environ, "WEIBOCHATDESK_DB_PATH": str(Path(temp)/"outside.db")})
            try:
                if not demo:
                    proc.stdin.write(b'{"action":"identify","cookie":"SUB=fake-ticket"}\n')
                    proc.stdin.flush()
                    session = json.loads(proc.stdout.readline())
                    self.assertEqual(session["groups"][0]["id"], "111")
                    self.assertNotIn("never-export", str(session))
                    self.assertNotIn("fake-ticket", str(session))
                proc.stdin.write(b'{"action":"demo"}\n' if demo else b'{"action":"enter","ids":["111"]}\n')
                proc.stdin.flush()
                msg = json.loads(proc.stdout.readline())
                url = msg["url"]
                base = url.split("/open/")[0]
                self.assertEqual(s.get(base + "/api/bootstrap", timeout=5).status_code, 403)
                self.assertEqual(s.get(url, timeout=5).status_code, 200)
                r = s.get(base + "/api/bootstrap", timeout=5)
                r.raise_for_status()
                self.assertEqual(r.json()["demo"], demo)
                self.assertEqual(len(r.json()["groups"]), 2 if demo else 1)
                if not demo:
                    self.assertEqual(msg["profile"], "account-123")
                    for f in [sandbox/"config.json", *sandbox.glob("messages.db*")]:
                        self.assertNotIn(b"fake-ticket", f.read_bytes())
                self.assertFalse((Path(temp)/"outside.db").exists())
                self.assertEqual(s.get(base+"/api/bootstrap", headers={"Origin":"https://example.org"}, timeout=5).status_code,403)
                self.assertEqual(s.get(base+"/assets/app.js", timeout=5).status_code,200)
                ws = websocket.create_connection(base.replace("http:", "ws:") + "/ws",
                    cookie="; ".join(f"{k}={v}" for k,v in s.cookies.items()), timeout=5, http_no_proxy=["127.0.0.1"])
                ws.close()
                s.cookies.clear()
                self.assertEqual(s.get(url, timeout=5).status_code,403)
            finally:
                proc.stdin.close()
                try:
                    proc.wait(timeout=12)
                finally:
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait()
                    proc.stdout.close()
            self.assertEqual(proc.returncode, 0)


if __name__ == "__main__":
    unittest.main()
