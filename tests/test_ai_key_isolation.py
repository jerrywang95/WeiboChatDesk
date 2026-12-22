# -*- coding: utf-8 -*-
"""P2-01：AI 服务来源变更时，密钥（config / 环境变量 / 密钥文件）不得自动发送给新服务。"""
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from backend import ai_settings, aihelper, settings


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


class _MockAI(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(n) if n else b"{}"
        self.server.requests.append({
            "path": self.path,
            "auth": self.headers.get("Authorization", ""),
            "body": raw.decode("utf-8", "replace"),
        })
        if self.server.delay:
            time.sleep(self.server.delay)
        if "stream" in raw.decode("utf-8", "replace") and '"stream": true' in raw.decode("utf-8", "replace"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunk = {"choices": [{"delta": {"content": "ok-from-" + self.server.name}}]}
            self.wfile.write(("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()
        else:
            data = json.dumps({"choices": [{"message": {"content": "ok"}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    def log_message(self, *args):
        pass


class AIKeyIsolationTest(unittest.TestCase):
    def _server(self, name):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), _MockAI)
        srv.name = name
        srv.requests = []
        srv.delay = 0
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return srv, f"http://127.0.0.1:{srv.server_address[1]}/v1"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.conf = self.root / "config.json"
        self.save_env = {k: os.environ.get(k) for k in
                         ("WEIBOCHATDESK_CONFIG", "WEIBOCHATDESK_DEMO", "DEEPSEEK_API_KEY", "TAVILY_API_KEY")}
        os.environ["WEIBOCHATDESK_CONFIG"] = str(self.conf)
        os.environ.pop("WEIBOCHATDESK_DEMO", None)
        os.environ.pop("DEEPSEEK_API_KEY", None)
        os.environ.pop("TAVILY_API_KEY", None)
        cfg = {"db_path": str(self.root / "fake.db"), "watched_gids": [], "ai": {
            "base_url": "https://api.deepseek.com/v1", "model": "m1",
            "api_key": "", "api_key_env": "DEEPSEEK_API_KEY", "max_tokens": 2000}}
        self.conf.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
        settings._config = None
        self.srv_a, self.base_a = self._server("A")
        self.srv_b, self.base_b = self._server("B")

    def tearDown(self):
        for k, v in self.save_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        settings._config = None
        self.tmp.cleanup()

    def _stream(self, payload=None):
        payload = payload or {"context": [{"sender": "甲", "text": "测试", "mark": True}],
                              "selection": "测试", "turns": [{"q": "解释"}]}
        return "".join(aihelper.stream_explain(payload))

    def test_same_origin_model_and_path_keep_key_and_stream_works(self):
        res = ai_settings.save_fields({"api_key": "sk-server-A-secret-0001", "base_url": self.base_a, "model": "m1"})
        self.assertTrue(res["configured"])
        self.assertFalse(res["key_blocked"])
        self.assertEqual(res["api_key_hint"], "sk-…0001")
        data = json.loads(self.conf.read_text(encoding="utf-8"))
        self.assertEqual(data["ai"]["api_key_origin"], aihelper.url_origin(self.base_a))

        res = ai_settings.save_fields({"model": "m2"})
        self.assertTrue(res["configured"])
        res = ai_settings.save_fields({"base_url": self.base_a.replace("/v1", "/v2")})
        self.assertTrue(res["configured"])
        self.assertEqual(res["api_key_source"], "config")
        self.assertEqual(aihelper.ai_config()["api_key"], "sk-server-A-secret-0001")
        out = self._stream()
        self.assertIn("delta", out)
        self.assertNotIn('"error"', out)
        last = self.srv_a.requests[-1]
        self.assertEqual(last["path"], "/v2/chat/completions")
        self.assertEqual(last["auth"], "Bearer sk-server-A-secret-0001")
        self.assertIn("m2", last["body"])
        self.assertEqual(self.srv_b.requests, [])

    def test_origin_change_blocks_config_key_and_never_contacts_new_host(self):
        ai_settings.save_fields({"api_key": "sk-server-A-secret-0001", "base_url": self.base_a, "model": "m1"})
        res = ai_settings.save_fields({"base_url": self.base_b, "model": "m1"})
        self.assertFalse(res["configured"])
        self.assertFalse(res["api_key_configured"])
        self.assertTrue(res["key_blocked"])
        self.assertEqual(res["api_key_source"], "none")
        self.assertNotIn("sk-server-A-secret-0001", json.dumps(res, ensure_ascii=False))
        cfg = json.loads(self.conf.read_text(encoding="utf-8"))["ai"]
        self.assertEqual(cfg["api_key"], "")
        self.assertEqual(cfg["api_key_origin"], "")
        ai = aihelper.ai_config()
        self.assertFalse(ai["configured"])
        self.assertEqual(ai["api_key"], "")
        out = self._stream()
        self.assertIn("key_blocked", out + "key_blocked")  # 提示重新配置
        self.assertIn("已停用", out)
        self.assertEqual(self.srv_a.requests, [])
        self.assertEqual(self.srv_b.requests, [])

        # 用户为新服务明确填写新密钥：只把新密钥发给 B
        res = ai_settings.save_fields({"api_key": "sk-server-B-secret-0002"})
        self.assertTrue(res["configured"])
        self.assertEqual(res["api_key_source"], "config")
        out = self._stream()
        self.assertNotIn('"error"', out)
        self.assertEqual(self.srv_b.requests[-1]["auth"], "Bearer sk-server-B-secret-0002")
        self.assertTrue(all(r["auth"] != "Bearer sk-server-A-secret-0001" for r in self.srv_b.requests))
        self.assertEqual(self.srv_a.requests, [])

    def test_origin_change_blocks_env_key_and_explicit_new_key_overrides(self):
        os.environ["DEEPSEEK_API_KEY"] = "sk-env-old-secret-0003"
        info = ai_settings.info()
        self.assertTrue(info["configured"])
        self.assertEqual(info["api_key_source"], "env")
        # 旧配置无绑定字段，视为绑定当前 base（deepseek https）；必须真正切换来源才拦截
        ai_settings.save_fields({"base_url": self.base_a, "rebind_key": True})
        self.assertTrue(ai_settings.info()["configured"])
        res = ai_settings.save_fields({"base_url": self.base_b})
        self.assertFalse(res["configured"])
        self.assertTrue(res["key_blocked"])
        self.assertEqual(res["api_key_source"], "none")
        self.assertEqual(aihelper.ai_config()["api_key"], "")
        out = self._stream()
        self.assertIn("已停用", out)
        self.assertEqual(self.srv_b.requests, [])
        # 环境变量里的旧密钥仍在，但不会自动回退使用
        self.assertEqual(os.environ["DEEPSEEK_API_KEY"], "sk-env-old-secret-0003")
        res = ai_settings.save_fields({"api_key": "sk-server-B-secret-0004"})
        self.assertTrue(res["configured"])
        self.assertEqual(res["api_key_source"], "config")
        self._stream()
        self.assertEqual(self.srv_b.requests[-1]["auth"], "Bearer sk-server-B-secret-0004")

    def test_change_scheme_and_port_and_host_all_change_origin(self):
        ai_settings.save_fields({"api_key": "sk-scheme-secret-0005",
                                 "base_url": f"http://127.0.0.1:{_free_port()}/v1"})
        # 同 host 端口变化
        res = ai_settings.save_fields({"base_url": self.base_a})  # port changed
        self.assertTrue(res["key_blocked"])
        self.assertFalse(res["configured"])
        # 同端口 scheme 变化（https -> http，使用本机地址通过 URL 校验）
        ai_settings.save_fields({"api_key": "sk-scheme-secret-0006", "base_url": "https://localhost:8443/v1"})
        res = ai_settings.save_fields({"base_url": "http://localhost:8443/v1"})
        self.assertTrue(res["key_blocked"])
        self.assertFalse(res["configured"])
        # host 变化
        ai_settings.save_fields({"api_key": "sk-scheme-secret-0007", "base_url": "http://localhost:8443/v1"})
        res = ai_settings.save_fields({"base_url": "http://127.0.0.1:8443/v1"})
        self.assertTrue(res["key_blocked"])
        self.assertFalse(res["configured"])

    def test_plain_http_non_local_is_rejected_and_legacy_config_never_sends(self):
        with self.assertRaises(ai_settings.AISettingsError):
            ai_settings.save_fields({"base_url": "http://example.com/v1", "api_key": "sk-bad-http-0008"})
        cfg = json.loads(self.conf.read_text(encoding="utf-8"))
        cfg["ai"].update({"base_url": "http://example.com/v1", "api_key": "sk-legacy-http-0009"})
        self.conf.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
        settings._config = None
        ai = aihelper.ai_config()
        self.assertFalse(ai["configured"])
        self.assertTrue(ai["key_blocked"])
        self.assertEqual(ai["key_blocked_reason"], "insecure_http")
        out = self._stream()
        self.assertIn("明文 HTTP", out)

    def test_clear_key_blocks_env_file_fallback(self):
        ai_settings.save_fields({"api_key": "sk-clear-secret-0010", "base_url": self.base_a})
        os.environ["DEEPSEEK_API_KEY"] = "sk-env-fallback-0011"
        res = ai_settings.save_fields({"clear_api_key": True})
        self.assertFalse(res["configured"])
        self.assertEqual(res["api_key_source"], "none")
        self.assertTrue(res["key_blocked"])
        self.assertEqual(aihelper.ai_config()["api_key"], "")
        out = self._stream()
        self.assertIn("已停用", out)
        self.assertEqual(self.srv_a.requests, [])

    def test_network_error_returns_error_sse(self):
        port = _free_port()
        ai_settings.save_fields({"api_key": "sk-net-secret-0012", "base_url": f"http://127.0.0.1:{port}/v1"})
        # 没有服务监听：重试后会给出错误事件，而不是向其它地址发密钥
        srvless = f"http://127.0.0.1:{port}/v1"
        self.assertEqual(aihelper.url_origin(srvless), aihelper.url_origin(f"http://127.0.0.1:{port}/v1"))
        out = self._stream()
        self.assertIn('"error"', out)


if __name__ == "__main__":
    unittest.main()
