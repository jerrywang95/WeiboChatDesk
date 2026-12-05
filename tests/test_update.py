# -*- coding: utf-8 -*-
"""更新检查：解析 GitHub Release、24 小时节流、断网降级、接口层。

全部离线：HTTP 用假对象替换，缓存写到临时目录，不碰真实 data/。
"""
from __future__ import annotations

import asyncio
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from . import _env  # noqa: F401

from backend import update


class _FakeResp:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f"HTTP {self.status_code}")


def _release(tag="v0.3.0", assets=None, html_url=None):
    return {
        "tag_name": tag,
        "name": f"WeiboChatDesk {tag}",
        "body": "## 更新\n- 升级助手",
        "html_url": html_url or f"https://github.com/jerrywang95/WeiboChatDesk/releases/tag/{tag}",
        "published_at": "2026-12-06T10:00:00Z",
        "prerelease": False,
        "draft": False,
        "assets": assets if assets is not None else [{
            "name": "WeiboChatDesk-share-20261206-1000-abcdef1.zip",
            "browser_download_url": "https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.3.0/pkg.zip",
        }],
    }


class UpdateCheckTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.cache = Path(self.tmp.name) / "update-check.json"
        patcher = mock.patch.object(update, "cache_path", return_value=self.cache)
        patcher.start()
        self.addCleanup(patcher.stop)
        # 固定当前版本为 0.2.0，便于断言“有新版本”
        info = {"version": "0.2.0", "tag": "v0.2.0", "commit": "d" * 40,
                "built_at": "", "source": "release"}
        p2 = mock.patch.object(update.version, "info", return_value=info)
        p2.start()
        self.addCleanup(p2.stop)

    def test_parses_latest_release_and_marks_update(self):
        with mock.patch.object(update.requests, "get", return_value=_FakeResp(_release())):
            result = update.check(force=True)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["update_available"])
        self.assertEqual(result["latest"]["version"], "0.3.0")
        self.assertEqual(result["latest"]["download_url"],
                         "https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.3.0/pkg.zip")
        self.assertIn("升级助手", result["latest"]["notes"])

    def test_same_version_is_not_an_update(self):
        with mock.patch.object(update.requests, "get", return_value=_FakeResp(_release("v0.2.0"))):
            result = update.check(force=True)
        self.assertTrue(result["ok"])
        self.assertFalse(result["update_available"])

    def test_dev_build_is_not_offered_an_update(self):
        dev_info = {"version": "0.0.0-dev", "tag": "", "commit": "",
                    "built_at": "", "source": "dev"}
        with mock.patch.object(update.version, "info", return_value=dev_info), \
                mock.patch.object(update.requests, "get", return_value=_FakeResp(_release())):
            result = update.check(force=True)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["dev"])
        self.assertFalse(result["update_available"])
        self.assertEqual(result["latest"]["version"], "0.3.0")

    def test_prefers_share_zip_asset(self):
        assets = [
            {"name": "notes.txt",
             "browser_download_url": "https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.3.0/notes.txt"},
            {"name": "WeiboChatDesk-share-x.zip",
             "browser_download_url": "https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.3.0/x.zip"},
        ]
        with mock.patch.object(update.requests, "get", return_value=_FakeResp(_release(assets=assets))):
            result = update.check(force=True)
        self.assertEqual(result["latest"]["download_url"],
                         "https://github.com/jerrywang95/WeiboChatDesk/releases/download/v0.3.0/x.zip")

    def test_unofficial_links_are_dropped(self):
        assets = [{"name": "WeiboChatDesk-share-x.zip",
                   "browser_download_url": "http://evil.example/pkg.zip"}]
        with mock.patch.object(update.requests, "get",
                               return_value=_FakeResp(_release(assets=assets, html_url="https://evil.example/x"))):
            result = update.check(force=True)
        self.assertEqual(result["release_url"], update.RELEASE_PAGE)
        self.assertEqual(result["latest"]["page_url"], update.RELEASE_PAGE)
        self.assertEqual(result["latest"]["download_url"], "")

    def test_rejects_github_but_wrong_repo_or_non_https(self):
        for bad in ("http://github.com/jerrywang95/WeiboChatDesk/releases/tag/v1",
                    "https://github.com/other/WeiboChatDesk/releases/tag/v1",
                    "https://gist.github.com/jerrywang95/1",
                    "https://github.com/jerrywang95/WeiboChatDesk/archive/main.zip",
                    "javascript:alert(1)"):
            self.assertEqual(update.official_url(bad), "", bad)
        self.assertTrue(update.official_url(
            "https://github.com/jerrywang95/WeiboChatDesk/releases/tag/v0.3.0"))

    def test_update_check_always_verifies_tls(self):
        seen = {}

        def fake_get(*args, **kwargs):
            seen.update(kwargs)
            return _FakeResp(_release())

        with mock.patch.object(update.settings, "tls_verify", return_value=False), \
                mock.patch.object(update.requests, "get", side_effect=fake_get):
            update.check(force=True)
        self.assertIs(seen.get("verify"), True, "更新检查不能继承微博的 tls_verify=false")

    def test_demo_mode_never_uses_network(self):
        with mock.patch.object(update.settings, "get", return_value={"demo_mode": True}), \
                mock.patch.object(update.requests, "get", side_effect=AssertionError("must not fetch")):
            result = update.check(force=True)
            self.assertIsNone(update.cached())
        self.assertTrue(result["ok"])
        self.assertTrue(result["demo"])
        self.assertFalse(result["update_available"])
        self.assertEqual(result["release_url"], update.RELEASE_PAGE)

    def test_cached_recomputes_after_install_upgrade(self):
        # 0.2.0 时缓存下来的“有新版本 0.3.0”
        with mock.patch.object(update.requests, "get", return_value=_FakeResp(_release())):
            first = update.check()
        self.assertTrue(first["update_available"])

        # 安装升级到 0.3.0 后，同一份缓存不能再提示下载 0.3.0
        upgraded = {"version": "0.3.0", "tag": "v0.3.0", "commit": "e" * 40,
                    "built_at": "", "source": "release"}
        with mock.patch.object(update.version, "info", return_value=upgraded):
            cached = update.cached()
            again = update.check()          # 仍在 24 小时节流内，不联网
        self.assertFalse(cached["update_available"], cached)
        self.assertEqual(cached["current"], "0.3.0")
        self.assertFalse(again["update_available"], again)
        self.assertTrue(again["cached"])

    def test_second_check_uses_cache(self):
        calls = []

        def fake_get(*a, **kw):
            calls.append(1)
            return _FakeResp(_release())

        with mock.patch.object(update.requests, "get", side_effect=fake_get):
            first = update.check()
            second = update.check()
            third = update.check(force=True)
        self.assertEqual(len(calls), 2, "非 force 的第二次应命中缓存，force 才重新请求")
        self.assertFalse(first["cached"])
        self.assertTrue(second["cached"])
        self.assertFalse(third["cached"])

    def test_network_failure_degrades_without_raising(self):
        with mock.patch.object(update.requests, "get", side_effect=OSError("no network")):
            result = update.check(force=True)
        self.assertFalse(result["ok"])
        self.assertIn("OSError", result["error"])
        # 失败也写缓存：24 小时内不会反复重试
        cached = update.cached()
        self.assertFalse(cached["ok"])
        self.assertEqual(cached["current"], "0.2.0")

    def test_404_means_no_release_yet(self):
        with mock.patch.object(update.requests, "get", return_value=_FakeResp({}, status_code=404)):
            result = update.check(force=True)
        self.assertFalse(result["ok"])
        self.assertIn("404", result["error"])

    def test_unrecognised_tag_is_reported(self):
        with mock.patch.object(update.requests, "get", return_value=_FakeResp(_release("nightly"))):
            result = update.check(force=True)
        self.assertFalse(result["ok"])
        self.assertIn("发布标签", result["error"])

    def test_background_thread_not_started_in_demo(self):
        with mock.patch.object(update.settings, "get", return_value={"demo_mode": True}):
            self.assertIsNone(update.start_background_check())


class UpdateApiTest(unittest.TestCase):
    class _Req:
        def __init__(self, params=None):
            self.query_params = params or {}

    def test_api_returns_result(self):
        from backend import main
        fake = {"ok": True, "update_available": True, "latest": {"version": "0.3.0"}}
        with mock.patch.object(main.update, "check", return_value=fake) as patched:
            resp = asyncio.run(main.api_update_check(self._Req({"force": "1"})))
        self.assertTrue(patched.call_args.args[0] is True)
        self.assertEqual(json.loads(bytes(resp.body))["latest"]["version"], "0.3.0")

    def test_api_degrades_on_exception(self):
        from backend import main
        with mock.patch.object(main.update, "check", side_effect=RuntimeError("boom")):
            resp = asyncio.run(main.api_update_check(self._Req()))
        body = json.loads(bytes(resp.body))
        self.assertFalse(body["ok"])
        self.assertIn("boom", body["error"])

    def test_api_demo_never_queries(self):
        from backend import main
        with mock.patch.object(main, "DEMO", True), \
                mock.patch.object(main.update, "check", side_effect=AssertionError("must not check")):
            resp = asyncio.run(main.api_update_check(self._Req({"force": "1"})))
            body = json.loads(bytes(resp.body))
            self.assertTrue(body["demo"])
            self.assertFalse(body["update_available"])
            self.assertIsNone(body["checked_at"])

    def test_bootstrap_includes_version_stamp(self):
        from backend import main
        with mock.patch.object(main.version, "info",
                               return_value={"version": "0.2.0", "commit": "daea693",
                                             "tag": "v0.2.0", "source": "release"}), \
                mock.patch.object(main.update, "cached", return_value=None), \
                mock.patch.object(main.readstate, "get_all", return_value={}), \
                mock.patch.object(main.store, "group_overview", return_value={
                    "gid": 1, "name": "g", "unread": 0, "total": 0,
                    "last_ts": 0, "preview": ""}), \
                mock.patch.object(main.aihelper, "ai_config", return_value={}), \
                mock.patch.object(main, "_group_roles_get", return_value=({}, {}, {})), \
                mock.patch.object(main, "_send_info", return_value={}):
            resp = asyncio.run(main.api_bootstrap(self._Req()))
        body = json.loads(bytes(resp.body))
        self.assertEqual(body["version"]["version"], "0.2.0")
        self.assertIsNone(body["update"])


if __name__ == "__main__":
    unittest.main()
