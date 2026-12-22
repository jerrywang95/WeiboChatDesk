"""Offline tests for the desktop package. No existing profile is opened."""
from pathlib import Path
import json
import os
import subprocess
import tempfile
import unittest

import requests
import websocket

ROOT = Path(__file__).resolve().parent
APP = ROOT / "out" / ("compact" if os.environ.get("WCD_TEST_COMPACT") == "1" else "") / "WeiboChatDesk"


class DesktopTest(unittest.TestCase):
    def test_native_read_state(self):
        with tempfile.TemporaryDirectory() as temp:
            subprocess.run([APP / "runtime/python.exe", "-I", "-B", "-c", """
from concurrent.futures import ThreadPoolExecutor
import pathlib, sys, wcd_core
sys.path.insert(0, str(pathlib.Path.cwd()))
from backend import readstate as state
path = pathlib.Path(sys.argv[1]) / "旧库.db"
state._db_path = lambda: path
state.init()
state.mark_read(100, 55)
state._native = wcd_core
state.init()
assert state.get_all() == {100: 55}
assert state.mark_read(100, 12) == 55
with ThreadPoolExecutor(6) as pool:
    list(pool.map(lambda ts: state.mark_read(101, ts), reversed(range(40))))
state._native = None
assert state.get_all() == {100: 55, 101: 39}
""", temp], cwd=APP, check=True, timeout=45)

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
                proc.stdin.write(b'{"action":"demo"}\n' if demo else b'{"action":"enter","uid":"123","cookie":"SUB=fake-ticket","picked":[{"id":111,"name":"test"}]}\n')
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
                if demo:
                    gid = r.json()["groups"][0]["gid"]
                    def items(route, **params):
                        res = s.get(base + "/api/" + route, params={"gid":gid, **params}, timeout=5)
                        res.raise_for_status()
                        return res.json()["items"]
                    page = items("messages", limit=5)
                    self.assertEqual(len(page), 5)
                    anchor = page[2]
                    self.assertEqual(items("around", mid=anchor["mid"], before=2, after=2), page)
                    self.assertEqual(items("newer", after_ts=anchor["ts"], after_id=anchor["id"]), page[3:])
                    self.assertEqual(items("messages", before_ts=anchor["ts"], before_id=anchor["id"], limit=2), page[:2])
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
