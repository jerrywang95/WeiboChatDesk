"""Launch only the native service binary, without the packaged Python runtime."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import tempfile
import unittest

import requests
import websocket


class NativeDemo(unittest.TestCase):
    def test_native(self):
        root = Path(__file__).parent
        src = root / "core/target/release/native.exe"
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            exe = home/"native.exe"
            shutil.copy2(src, exe)
            for _ in range(2):
                p = subprocess.Popen([exe, home], cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     env={"SystemRoot":os.environ["SystemRoot"],"PATH":os.environ["SystemRoot"]+"\\System32"})
                try:
                    p.stdin.write(b'{"action":"demo"}\n')
                    p.stdin.flush()
                    url = json.loads(p.stdout.readline())["url"]
                    base = url.split("/open/")[0]
                    s = requests.Session()
                    s.trust_env = False
                    self.assertEqual(s.get(base+"/api/bootstrap",timeout=5).status_code,403)
                    s.get(url,timeout=5).raise_for_status()
                    self.assertEqual(s.get(url,timeout=5).status_code,403)
                    self.assertEqual(s.get(base+"/api/bootstrap",headers={"Origin":"https://example.org"},timeout=5).status_code,403)
                    def get(name,**kwargs):
                        r = s.get(base+"/api/"+name,params=kwargs,timeout=5)
                        r.raise_for_status()
                        return r.json()
                    boot=get("bootstrap")
                    self.assertTrue(boot["demo"])
                    a,b=(g["gid"] for g in boot["groups"])
                    scope=f"{a},{b}"
                    page=get("messages",gids=scope)["items"]
                    self.assertEqual(len(page),40)
                    original = next(m for m in page if len(m["text"]) > 5 and not m["quote"])
                    item = {"qid":"sample", "text":original["text"][:2], "full":original["text"],
                            "gid":original["gid"], "ts":original["ts"], "exclude_mid":"reply"}
                    result = s.post(base+"/api/quote_resolve", timeout=5,
                                    json={"gid":b if original["gid"] == a else a, "items":[item]})
                    result.raise_for_status()
                    match = result.json()["results"]["sample"]
                    self.assertEqual(match["mid"], original["mid"])
                    self.assertTrue(match["same_second"])
                    self.assertEqual(len(get("profiles")["items"]),2)
                    self.assertEqual(get("profile",uid=100000001)["uid"],"100000001")
                    self.assertEqual(sum(get("stats",gid=g)["total"] for g in (a,b)),40)
                    self.assertEqual(get("around",gids=scope,mid=page[3]["mid"],before=3,after=4)["items"],page[:8])
                    self.assertEqual(get("newer",gids=scope,after_ts=page[9]["ts"],after_id=page[9]["id"])["items"],page[10:])
                    self.assertTrue(get("search",gids=scope,q=page[0]["text"])["items"])
                    self.assertTrue(get("group_members",gid=a)["items"])
                    self.assertEqual(s.get(base+"/api/messages?gid=123",timeout=5).status_code,400)
                    ws=websocket.create_connection(base.replace("http:", "ws:")+"/ws",timeout=5,
                        cookie="; ".join(f"{k}={v}" for k,v in s.cookies.items()),http_no_proxy=["127.0.0.1"])
                    try:
                        self.assertEqual(json.loads(ws.recv())["type"],"hello")
                        ws.send("ping")
                        self.assertEqual(json.loads(ws.recv())["type"],"pong")
                        s.post(base+"/api/read",json={"gid":a,"ts":1},timeout=5).raise_for_status()
                        self.assertEqual(json.loads(ws.recv())["type"],"read")
                    finally:
                        ws.close()
                        s.close()
                finally:
                    p.stdin.close()
                    try:
                        p.wait(timeout=8)
                    finally:
                        if p.poll() is None:
                            p.kill()
                            p.wait()
                        p.stdout.close()
                self.assertEqual(p.returncode,0)
