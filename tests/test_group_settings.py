# -*- coding: utf-8 -*-
"""「监控群设置」后端回归（离线、临时配置，不读取真实 Cookie/配置/聊天库）。

覆盖：
  * 配置缺失/损坏/字段非法不再 500，且不读 Cookie、不联网；
  * 保存前验证磁盘快照；凭证源/DB/项目目录/演示模式/TLS 漂移必须提示重启；
  * revision 并发冲突、权限写入失败、保留其它字段、重新拉群校验；
  * Cookie/网络失败；DEMO 在 config_path()/read_snapshot 前短路，严禁读
    Cookie/配置/写盘/外网；
  * Origin/Host/Sec-Fetch-Site 边界；Cache-Control: no-store；无私人数据泄露；
  * 保存后进程内 CFG / Pipeline / 发送开关保持不变，当前与待重启分开。
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env
from backend import config_store
from backend import main as m
from backend import weibo_groups

G1, G2, G3 = 1001, 1002, 1003
GROUPS = [
    {"id": G1, "name": "群一", "member_count": 3, "secret": "do-not-leak"},
    {"id": G2, "name": "群二", "member_count": 5},
    {"id": G3, "name": "群三"},
    {"id": G1, "name": "重复群一", "member_count": 3},
]


def _body(resp):
    return json.loads(bytes(resp.body).decode("utf-8"))


def _req(method="GET", body=None, host="127.0.0.1:8799", origin=None,
         sec_fetch=None, scheme="http", server_port=8799, path="/api/groups/settings",
         client_host="127.0.0.1"):
    """真实 Starlette Request：Host / Origin / server 端口都按实际请求构造。"""
    from starlette.requests import Request

    headers = [(b"host", host.encode("ascii"))]
    if origin is not None:
        headers.append((b"origin", origin.encode("latin-1")))
    if sec_fetch is not None:
        headers.append((b"sec-fetch-site", sec_fetch.encode("ascii")))
    payload = b"" if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
    scope = {
        "type": "http", "http_version": "1.1", "method": method,
        "scheme": scheme, "path": path, "raw_path": path.encode("ascii"),
        "query_string": b"", "headers": headers,
        "server": ("127.0.0.1", int(server_port)),
        "client": (client_host, 54321),
    }

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    return Request(scope, receive)


class GroupSettingsTest(unittest.TestCase):
    def test_rejects_non_local_client(self):
        request = _req(client_host="192.0.2.1")
        with mock.patch.object(m.settings, "config_path") as path:
            response = asyncio.run(m.api_group_settings(request))
            self.assertEqual(response.status_code, 403)
            path.assert_not_called()
        self.assertTrue(m._gs_request_ok(_req(client_host="::1")))

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="wcd_gs_", dir=_env.TMP))
        self.path = self.tmp / "config.json"
        self.cfg_before = dict(m.CFG)
        self.demo_before = m.DEMO
        m.CFG["watched_gids"] = [G1]

    def tearDown(self):
        m.CFG.clear()
        m.CFG.update(self.cfg_before)
        m.DEMO = self.demo_before
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ── 夹具 ────────────────────────────────────────────────
    def write_cfg(self, **over):
        cfg = {
            "db_path": m.CFG.get("db_path") or "",
            "crawler_project_dir": m.CFG.get("crawler_project_dir") or "",
            "cookie_env_path": m.CFG.get("cookie_env_path") or "",
            "tls_verify": m.CFG.get("tls_verify", True),
            "demo_mode": False,
            "watched_gids": [G1],
            "port": 8799,
            "custom_flag": "keep-me",
        }
        cfg.update(over)
        self.path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
        return cfg

    def revision(self):
        return config_store.read_snapshot(self.path).revision

    def patch_path(self):
        return mock.patch.object(m.settings, "config_path", return_value=self.path)

    @contextlib.contextmanager
    def patch_ok(self, groups=None, cookie=("SUB=test_secret_cookie", "env")):
        """常用成功依赖：配置路径、Cookie、TLS、网络、群名。"""
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", return_value=cookie), \
             mock.patch.object(m.settings, "tls_verify", return_value=True), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               return_value=list(groups if groups is not None else GROUPS)), \
             mock.patch.object(m, "_gs_names", return_value={G1: "群一", G2: "群二"}):
            yield

    def run_get(self, req=None, **kw):
        return asyncio.run(m.api_group_settings(req or _req(**kw)))

    def run_save(self, body, req=None):
        return asyncio.run(m.api_group_settings_save(req or _req("POST", body=body)))

    def assert_no_store(self, resp):
        self.assertEqual(resp.headers.get("cache-control"), "no-store")

    # ── GET：配置缺失 / 损坏 / 字段非法 ────────────────────
    def test_get_missing_config_is_payload_not_500(self):
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")), \
             mock.patch.object(m, "_gs_names", return_value={}):
            resp = self.run_get()
        self.assertEqual(resp.status_code, 200)
        d = _body(resp)
        self.assertFalse(d["ok"])
        self.assertFalse(d["can_edit"])
        self.assertEqual(d["code"], "config_missing")
        self.assertIn("setup.bat", d["error"])
        self.assertNotIn(str(self.tmp), d["error"])
        self.assert_no_store(resp)

    def test_get_corrupt_config_is_payload_not_500(self):
        self.path.write_text("{not json", encoding="utf-8")
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")), \
             mock.patch.object(m, "_gs_names", return_value={}):
            resp = self.run_get()
        self.assertEqual(resp.status_code, 200)
        d = _body(resp)
        self.assertEqual(d["code"], "config_corrupt")
        self.assertIn("损坏", d["error"])
        self.assertNotIn(str(self.tmp), d["error"])
        self.assertFalse(d["can_edit"])

    def test_get_invalid_watched_gids_is_rejected(self):
        self.write_cfg(watched_gids=[G1, {"bad": 1}])
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")), \
             mock.patch.object(m, "_gs_names", return_value={}):
            resp = self.run_get()
        d = _body(resp)
        self.assertEqual(d["code"], "config_invalid")
        self.assertFalse(d["can_edit"])

    # ── GET：正常 / Cookie / 网络 ──────────────────────────
    def test_get_success_sanitizes_and_splits_current_pending(self):
        self.write_cfg(watched_gids=[G2])
        with self.patch_ok():
            resp = self.run_get()
        d = _body(resp)
        self.assertTrue(d["can_edit"])
        self.assertEqual([g["gid"] for g in d["current"]], [G1])
        self.assertEqual([g["gid"] for g in d["pending"]], [G2])
        self.assertTrue(d["pending_restart"])
        self.assertEqual([g["gid"] for g in d["joined"]], [G1, G2, G3])
        for g in d["joined"]:
            self.assertEqual(set(g), {"gid", "name"} | ({"member_count"} if "member_count" in g else set()))
        self.assertTrue(d["revision"])
        raw = bytes(resp.body).decode("utf-8")
        self.assertNotIn("test_secret_cookie", raw)
        self.assertNotIn("do-not-leak", raw)
        self.assertNotIn(str(self.tmp), raw)
        self.assert_no_store(resp)

    def test_get_cookie_missing_or_broken_does_not_fetch(self):
        self.write_cfg()
        for cookie in ("", None):
            with self.subTest(cookie=cookie), \
                 self.patch_path(), \
                 mock.patch.object(m.settings, "read_cookie", return_value=(cookie, "db")), \
                 mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                                   side_effect=AssertionError("不能联网")), \
                 mock.patch.object(m, "_gs_names", return_value={}):
                d = _body(self.run_get())
            self.assertEqual(d["code"], "no_cookie")
            self.assertFalse(d["can_edit"])
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", side_effect=OSError("db locked")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")), \
             mock.patch.object(m, "_gs_names", return_value={}):
            d = _body(self.run_get())
        self.assertEqual(d["code"], "no_cookie")

    def test_get_network_failure_is_generic_and_not_editable(self):
        self.write_cfg()
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", return_value=("SUB=x", "env")), \
             mock.patch.object(m.settings, "tls_verify", return_value=True), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=RuntimeError("proxy said secret")), \
             mock.patch.object(m, "_gs_names", return_value={}):
            resp = self.run_get()
        d = _body(resp)
        self.assertEqual(d["code"], "network")
        self.assertFalse(d["can_edit"])
        self.assertNotIn("proxy said secret", bytes(resp.body).decode("utf-8"))

    def test_get_group_api_error_is_classified(self):
        self.write_cfg()
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", return_value=("SUB=x", "env")), \
             mock.patch.object(m.settings, "tls_verify", return_value=True), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=weibo_groups.GroupApiError("cookie_expired", "Cookie 已失效", 401)), \
             mock.patch.object(m, "_gs_names", return_value={}):
            d = _body(self.run_get())
        self.assertEqual(d["code"], "cookie_expired")
        self.assertFalse(d["can_edit"])

    def test_get_no_joined_groups_keeps_current_but_cannot_edit(self):
        self.write_cfg()
        with self.patch_ok(groups=[]):
            d = _body(self.run_get())
        self.assertFalse(d["can_edit"])
        self.assertIn("没有查到", d["message"])
        self.assertEqual([g["gid"] for g in d["current"]], [G1])

    # ── 漂移：先重启 ──────────────────────────────────────
    def test_get_drift_disables_edit_before_cookie_or_network(self):
        self.write_cfg(db_path=str(self.tmp / "another.db"))
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")), \
             mock.patch.object(m, "_gs_names", return_value={}):
            resp = self.run_get()
        d = _body(resp)
        self.assertEqual(d["code"], "restart_required")
        self.assertFalse(d["can_edit"])
        self.assertIn("重启", d["error"])
        self.assertNotIn(str(self.tmp), d["error"])

    def test_post_drift_rejected_before_cookie_network_or_write(self):
        self.write_cfg(tls_verify=not m.CFG.get("tls_verify", True))
        before = self.path.read_text(encoding="utf-8")
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")), \
             mock.patch.object(m.config_store, "atomic_write_json",
                               side_effect=AssertionError("不能写盘")):
            resp = self.run_save({"gids": [G1], "base_revision": self.revision()})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(_body(resp)["code"], "restart_required")
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    # ── POST：快照 / 保存 ─────────────────────────────────
    def test_post_missing_or_corrupt_config_rejected_before_network(self):
        cases = [None, "{not json"]
        for content in cases:
            with self.subTest(content=content):
                if content is None:
                    self.path.unlink(missing_ok=True)
                else:
                    self.path.write_text(content, encoding="utf-8")
                with self.patch_path(), \
                     mock.patch.object(m.settings, "read_cookie",
                                       side_effect=AssertionError("不能读 Cookie")), \
                     mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                                       side_effect=AssertionError("不能联网")):
                    resp = self.run_save({"gids": [G1], "base_revision": "whatever"})
                self.assertIn(_body(resp)["code"], ("config_missing", "config_corrupt"))
                self.assertEqual(resp.status_code, 409)

    def test_post_success_preserves_other_fields_and_keeps_runtime_state(self):
        self.write_cfg(watched_gids=[G1])
        rev = self.revision()
        before_cfg = dict(m.CFG)
        pipeline = object()
        old_pipeline = m.PIPELINE
        m.PIPELINE = pipeline
        try:
            with self.patch_ok():
                resp = self.run_save({"gids": [G2, G1, G2], "base_revision": rev})
        finally:
            m.PIPELINE = old_pipeline
        self.assertEqual(resp.status_code, 200, _body(resp))
        d = _body(resp)
        self.assertTrue(d["saved"])
        self.assertTrue(d["written"])
        self.assertTrue(d["pending_restart"])
        self.assertEqual([g["gid"] for g in d["current"]], [G1])
        self.assertEqual([g["gid"] for g in d["pending"]], [G2, G1])
        saved = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(saved["watched_gids"], [G2, G1], "去重且保留提交顺序")
        self.assertEqual(saved["custom_flag"], "keep-me")
        self.assertEqual(saved["port"], 8799)
        self.assertEqual(m.CFG["watched_gids"], before_cfg["watched_gids"],
                         "保存不能改进程内 CFG")
        self.assertIs(m.PIPELINE, old_pipeline, "不能碰归档 Pipeline")
        self.assert_no_store(resp)

        # 再 GET：当前仍是旧群，待重启是新群；revision 已更新
        with self.patch_ok():
            d2 = _body(self.run_get())
        self.assertEqual([g["gid"] for g in d2["current"]], [G1])
        self.assertEqual([g["gid"] for g in d2["pending"]], [G2, G1])
        self.assertTrue(d2["pending_restart"])
        self.assertEqual(d2["revision"], d["revision"])

    def test_post_unchanged_selection_does_not_rewrite_file(self):
        self.write_cfg(watched_gids=[G1])
        before = self.path.read_text(encoding="utf-8")
        with self.patch_ok():
            d = _body(self.run_save({"gids": [G1], "base_revision": self.revision()}))
        self.assertTrue(d["saved"])
        self.assertFalse(d["written"])
        self.assertFalse(d["pending_restart"])
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    def test_post_revision_conflict_rejects_and_leaves_file(self):
        self.write_cfg(watched_gids=[G1])
        rev = self.revision()
        # 模拟对话框打开后有人手改了配置
        changed = self.write_cfg(watched_gids=[G1], custom_flag="changed-elsewhere")
        before = self.path.read_text(encoding="utf-8")
        with self.patch_ok():
            resp = self.run_save({"gids": [G2], "base_revision": rev})
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(_body(resp)["code"], "conflict")
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)
        self.assertEqual(json.loads(before)["watched_gids"], [G1])
        self.assertEqual(changed["custom_flag"], "changed-elsewhere")

    def test_post_refetches_joined_and_rejects_unknown_gid(self):
        self.write_cfg()
        rev = self.revision()
        before = self.path.read_text(encoding="utf-8")
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", return_value=("SUB=x", "env")), \
             mock.patch.object(m.settings, "tls_verify", return_value=True), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               return_value=[{"id": G1, "name": "群一"}]) as fetch, \
             mock.patch.object(m, "_gs_names", return_value={}):
            resp = self.run_save({"gids": [G1, G2], "base_revision": rev})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_body(resp)["code"], "unknown_gid")
        self.assertIn(str(G2), _body(resp)["error"])
        self.assertEqual(fetch.call_count, 1, "保存前必须重新拉群")
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    def test_post_empty_joined_cannot_write_empty_config(self):
        self.write_cfg()
        rev = self.revision()
        before = self.path.read_text(encoding="utf-8")
        with self.patch_ok(groups=[]):
            resp = self.run_save({"gids": [G1], "base_revision": rev})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_body(resp)["code"], "empty_joined")
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    def test_post_cookie_and_network_failures_leave_file(self):
        self.write_cfg()
        rev = self.revision()
        before = self.path.read_text(encoding="utf-8")
        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", return_value=("", "db")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("不能联网")):
            d = _body(self.run_save({"gids": [G1], "base_revision": rev}))
        self.assertEqual(d["code"], "no_cookie")

        with self.patch_path(), \
             mock.patch.object(m.settings, "read_cookie", return_value=("SUB=x", "env")), \
             mock.patch.object(m.settings, "tls_verify", return_value=True), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=RuntimeError("offline")):
            resp = self.run_save({"gids": [G1], "base_revision": rev})
        self.assertEqual(resp.status_code, 502)
        self.assertEqual(_body(resp)["code"], "network")
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

        with self.patch_ok():
            resp = self.run_save({"gids": [G1], "base_revision": rev})
        # 走一遍正常写成功，证明上面的失败没有消耗/破坏 revision
        self.assertEqual(resp.status_code, 200)

    def test_post_write_permission_failure_is_500_and_file_unchanged(self):
        self.write_cfg()
        rev = self.revision()
        before = self.path.read_text(encoding="utf-8")
        with self.patch_ok(), \
             mock.patch.object(m.config_store, "atomic_write_json",
                               side_effect=PermissionError("denied")):
            resp = self.run_save({"gids": [G2], "base_revision": rev})
        self.assertEqual(resp.status_code, 500)
        self.assertEqual(_body(resp)["code"], "write_failed")
        self.assertNotIn("denied", _body(resp)["error"])
        self.assertNotIn(str(self.tmp), _body(resp)["error"])
        self.assertEqual(self.path.read_text(encoding="utf-8"), before)

    def test_post_invalid_bodies_rejected_without_network_or_write(self):
        self.write_cfg()
        rev = self.revision()
        bad = [
            {}, {"gids": [], "base_revision": rev},
            {"gids": "1001", "base_revision": rev},
            {"gids": [0], "base_revision": rev},
            {"gids": [-1], "base_revision": rev},
            {"gids": [True], "base_revision": rev},
            {"gids": [1.5], "base_revision": rev},
            {"gids": ["1001"], "base_revision": rev},
            {"gids": [config_store.MAX_SAFE_GID + 1], "base_revision": rev},
            {"gids": [G1]}, {"gids": [G1], "base_revision": ""},
        ]
        for body in bad:
            with self.subTest(body=body), self.patch_path(), \
                 mock.patch.object(m.settings, "read_cookie",
                                   side_effect=AssertionError("不能读 Cookie")), \
                 mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                                   side_effect=AssertionError("不能联网")), \
                 mock.patch.object(m.config_store, "atomic_write_json",
                                   side_effect=AssertionError("不能写盘")):
                resp = self.run_save(body)
            self.assertEqual(resp.status_code, 400, body)
            self.assertIn(_body(resp)["code"], ("invalid_gids", "empty", "stale",
                                                "bad_request"))

    def test_read_config_accepts_decimal_string_gids(self):
        self.write_cfg(watched_gids=["1001", "1002", "1002", " 1003 "])
        snap = config_store.read_snapshot(self.path)
        self.assertEqual(snap.watched, [G1, G2, G3])
        with self.patch_ok():
            d = _body(self.run_get())
        self.assertTrue(d["can_edit"])
        self.assertEqual([g["gid"] for g in d["pending"]], [G1, G2, G3])
        # 保存仍只接受真正的 JSON 整数
        with self.patch_ok():
            resp = self.run_save({"gids": ["1001"], "base_revision": snap.revision})
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(_body(resp)["code"], "invalid_gids")

    # ── DEMO ──────────────────────────────────────────────
    def test_demo_get_short_circuits_before_any_disk_cookie_network(self):
        m.DEMO = True
        m.CFG["watched_gids"] = [G1, G2]
        with mock.patch.object(m.settings, "config_path",
                               side_effect=AssertionError("DEMO 不能解析正式配置")), \
             mock.patch.object(m.config_store, "read_snapshot",
                               side_effect=AssertionError("DEMO 不能读正式配置")), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("DEMO 不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("DEMO 不能联网")), \
             mock.patch.object(m.config_store, "atomic_write_json",
                               side_effect=AssertionError("DEMO 不能写盘")), \
             mock.patch.object(m, "_gs_names", return_value={G1: "示例一", G2: "示例二"}):
            resp = self.run_get()
        self.assertEqual(resp.status_code, 200)
        d = _body(resp)
        self.assertTrue(d["demo"])
        self.assertFalse(d["can_edit"])
        self.assertFalse(d["pending_restart"])
        self.assertEqual([g["gid"] for g in d["joined"]], [G1, G2])
        self.assertIn("演示模式", d["message"])
        self.assert_no_store(resp)

    def test_demo_post_rejected_before_body_config_cookie_or_write(self):
        m.DEMO = True
        with mock.patch.object(m.settings, "config_path",
                               side_effect=AssertionError("DEMO 不能解析正式配置")), \
             mock.patch.object(m.settings, "read_cookie",
                               side_effect=AssertionError("DEMO 不能读 Cookie")), \
             mock.patch.object(m.weibo_groups, "fetch_joined_groups",
                               side_effect=AssertionError("DEMO 不能联网")), \
             mock.patch.object(m.config_store, "atomic_write_json",
                               side_effect=AssertionError("DEMO 不能写盘")):
            resp = self.run_save({"gids": [G1], "base_revision": "x"})
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(_body(resp)["code"], "demo")
        self.assert_no_store(resp)

    # ── Origin / Host / Sec-Fetch-Site ────────────────────
    def test_local_cli_request_without_origin_is_allowed(self):
        self.write_cfg()
        with self.patch_ok():
            resp = self.run_get(_req())
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(_body(resp)["can_edit"])

    def test_rejects_non_local_host(self):
        for host in ("evil.example:8799", "localhost.evil.example:8799",
                     "192.168.1.10:8799", "127.0.0.1:9999"):
            with self.subTest(host=host), \
                 mock.patch.object(m.settings, "config_path",
                                   side_effect=AssertionError("不能碰配置")):
                resp = self.run_get(_req(host=host))
            self.assertEqual(resp.status_code, 403)
            self.assert_no_store(resp)

    def test_rejects_cross_origin_and_malformed_origin(self):
        cases = [
            "http://evil.example", "null", "http://127.0.0.1:9999",
            "http://localhost:8799", "https://127.0.0.1:8799",
            "http://127.0.0.1:8799@evil.example",
            "http://127.0.0.1:8799/path", "http://127.0.0.1:8799/?q=1",
            "http://127.0.0.1:bad",
        ]
        for origin in cases:
            with self.subTest(origin=origin), \
                 mock.patch.object(m.settings, "config_path",
                                   side_effect=AssertionError("不能碰配置")):
                resp = self.run_get(_req(origin=origin))
            self.assertEqual(resp.status_code, 403, origin)
        # 空 Origin 等价于没有 Origin（本机命令行）：放行
        self.write_cfg()
        with self.patch_ok():
            resp = self.run_get(_req(origin=""))
        self.assertEqual(resp.status_code, 200)

    def test_exact_origin_allowed_and_other_local_alias_is_not(self):
        self.write_cfg()
        with self.patch_ok():
            resp = self.run_get(_req(origin="http://127.0.0.1:8799"))
        self.assertEqual(resp.status_code, 200)
        with self.patch_ok():
            resp = self.run_get(_req(host="localhost:8799", origin="http://localhost:8799"))
        self.assertEqual(resp.status_code, 200)

    def test_sec_fetch_site_cross_site_or_same_site_rejected(self):
        for sfs in ("cross-site", "same-site"):
            with self.subTest(sfs=sfs), \
                 mock.patch.object(m.settings, "config_path",
                                   side_effect=AssertionError("不能碰配置")):
                resp = self.run_get(_req(sec_fetch=sfs))
            self.assertEqual(resp.status_code, 403, sfs)
        self.write_cfg()
        with self.patch_ok():
            resp = self.run_get(_req(sec_fetch="same-origin"))
        self.assertEqual(resp.status_code, 200)

    def test_post_origin_checked_before_body_or_write(self):
        with mock.patch.object(m.settings, "config_path",
                               side_effect=AssertionError("不能碰配置")), \
             mock.patch.object(m.config_store, "atomic_write_json",
                               side_effect=AssertionError("不能写盘")):
            resp = self.run_save({"gids": [G1], "base_revision": "x"},
                                 req=_req("POST", body={"gids": [G1], "base_revision": "x"},
                                          origin="http://evil.example"))
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(_body(resp)["code"], "forbidden")

    def test_post_with_same_origin_succeeds(self):
        self.write_cfg()
        rev = self.revision()
        with self.patch_ok():
            resp = self.run_save({"gids": [G2], "base_revision": rev},
                                 req=_req("POST", body={"gids": [G2], "base_revision": rev},
                                          origin="http://127.0.0.1:8799",
                                          sec_fetch="same-origin"))
        self.assertEqual(resp.status_code, 200, _body(resp))

    def test_send_interface_helper_behavior_unchanged(self):
        """不修改全局发送接口：它仍只按 Origin 主机名判断（历史行为）。"""
        self.assertTrue(m._send_origin_ok(_req(origin="http://127.0.0.1:9999")))
        self.assertTrue(m._send_origin_ok(_req(origin="")))
        self.assertFalse(m._send_origin_ok(_req(origin="http://evil.example")))


if __name__ == "__main__":
    unittest.main()
