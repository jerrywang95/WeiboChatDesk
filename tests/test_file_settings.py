# -*- coding: utf-8 -*-
"""文件设置（自动下载 / 上限 / 点击行为）在 Python 网页版的回归。

覆盖：
  1. 设置读写：默认值、校验、保存后回读（存库 config 表 key=desktop_file_settings，与桌面版同口径）
  2. 自动下载策略：auto=false 把待下载文件消息标 deferred（图片/视频类附件不受影响）；
     auto=true 超过上限（按响应头和实际流量判断）的标 deferred；重新开启 / 调高上限把 deferred 排回 pending
  3. /api/files/open {file_mid}：本地已下载直接打开；未下载且 click=save 报「请另存为」；
     click=open 时先下载再打开；高风险扩展名拒绝；HTML 交默认浏览器
  4. /api/files/settings：保存 / 非法参数 400 / 非同源 403
  5. 后台 tick：先过策略再下载，并把新完成的文件消息推 file_ready
  6. bootstrap 带 file_settings
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from . import _env
from backend import file_settings, settings
from backend import main as m
from weibo_im import media

GID = 4242


class _Params(dict):
    def get(self, k, default=None):
        return dict.get(self, k, default)


class _Req:
    def __init__(self, params=None):
        self.query_params = _Params(params or {})


class _PostReq(_Req):
    def __init__(self, body):
        super().__init__({})
        self._body = body

    async def json(self):
        if isinstance(self._body, Exception):
            raise self._body
        return self._body


def _db() -> str:
    return str(settings.get()["db_path"])


def _sql(statement: str, params=()) -> None:
    conn = sqlite3.connect(_db(), timeout=20)
    try:
        conn.execute(statement, params)
        conn.commit()
    finally:
        conn.close()


def _insert_group(gid: int = GID) -> None:
    _sql("INSERT OR IGNORE INTO groups(gid, name) VALUES(?, ?)", (gid, "测试群"))


def _insert_message(mid: str, *, media_type: int = 5, fid: str = "", text: str = "",
                    local: str = "", orig: str = "", gid: int = GID) -> None:
    now = int(time.time() * 1000)
    _sql("INSERT OR REPLACE INTO messages(mid, gid, msg_type, media_type, fid, text, "
         "media_local_path, media_orig_url, created_at, saved_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
         (mid, gid, 321, media_type, fid, text, local, orig, now, now))


def _insert_media(fid: str, *, mid: str = "", gid: int = GID, media_type: int = 5,
                  url: str = "https://upload.api.weibo.com/2/mss/msget?fid=x",
                  status: str = "pending", downloaded_at: int = 0, attempts: int = 0) -> None:
    _sql("INSERT OR REPLACE INTO media_files(fid, gid, mid, media_type, orig_url, status, "
         "downloaded_at, created_at, attempts) VALUES(?,?,?,?,?,?,?,?,?)",
         (fid, gid, mid, media_type, url, status, downloaded_at, 0, attempts))


class FileSettingsStoreTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()

    def test_default_when_never_saved(self):
        self.assertEqual(file_settings.read(),
                         {"auto": True, "limit": 100, "click": "save"})

    def test_save_roundtrip_and_validation(self):
        saved = file_settings.save({"auto": False, "limit": 8, "click": "open"})
        self.assertEqual(saved, {"auto": False, "limit": 8, "click": "open"})
        self.assertEqual(file_settings.read(), saved)
        for bad in (None, {}, {"auto": True, "limit": 0, "click": "save"},
                    {"auto": True, "limit": 101, "click": "save"},
                    {"auto": True, "limit": "8", "click": "save"},
                    {"auto": "yes", "limit": 8, "click": "save"},
                    {"auto": True, "limit": True, "click": "save"},
                    {"auto": True, "limit": 8, "click": "exec"}):
            with self.assertRaises(ValueError, msg=repr(bad)):
                file_settings.save(bad)

    def test_limit_bytes_same_policy_as_desktop(self):
        off = {"auto": False, "limit": 2, "click": "open"}
        on = {"auto": True, "limit": 2, "click": "save"}
        self.assertIsNone(file_settings.limit_bytes(off, "pdf"))
        self.assertEqual(file_settings.limit_bytes(on, "zip"), 2 * file_settings.MIB)
        self.assertGreater(file_settings.limit_bytes(None, "zip"), 1 << 40)
        for ext in ("jpg", "heic", "mov", "mp4"):
            self.assertEqual(file_settings.limit_bytes(off, ext), 100 * file_settings.MIB)
            self.assertEqual(file_settings.limit_bytes(on, ext), 100 * file_settings.MIB)
        self.assertEqual(file_settings.file_ext("报告.PDF"), "pdf")
        self.assertEqual(file_settings.file_ext("没有扩展名"), "")
        self.assertEqual(file_settings.file_ext("a.b.c"), "c")


class AutoPolicyTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        _insert_group()
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        for k,v in (("MEDIA_ROOT",self.root),("get_cookie_or_default",lambda:"SUB=fixture")):
            patch = mock.patch.object(media,k,v)
            patch.start()
            self.addCleanup(patch.stop)

    def enqueue(self, uid, name="test.pdf", scheme="https"):
        _insert_message(uid, fid=uid, text=name)
        _insert_media(uid, mid=uid, url=f"{scheme}://upload.api.weibo.com/file/{uid}")

    def response(self, chunks, length=None):
        headers = {} if length is None else {"Content-Length":str(length)}
        return mock.Mock(status_code=200, headers=headers, iter_content=mock.Mock(return_value=chunks))

    def states(self):
        conn = sqlite3.connect(_db())
        try:
            return {r[0]:r[1:] for r in conn.execute("SELECT fid,status,attempts FROM media_files")}
        finally:
            conn.close()

    def test_auto_off_defers_files_but_not_media_like_attachments(self):
        self.enqueue("a","photo.png")
        self.enqueue("b","test.pdf")
        file_settings.save({"auto":False,"limit":1,"click":"save"})
        with mock.patch.object(media.requests,"get",return_value=self.response([b"png"])) as get:
            media.download_pending()
        self.assertEqual(get.call_count,1)
        self.assertEqual(self.states(),{"a":("done",1),"b":("deferred",0)})

    def test_recheck_each_file_without_write_lock(self):
        self.enqueue("a")
        self.enqueue("b")
        def change(*args, **kwargs):
            conn = sqlite3.connect(_db(),timeout=0.1)
            try:
                conn.execute("BEGIN IMMEDIATE")
                conn.rollback()
            finally:
                conn.close()
            file_settings.save({"auto":False,"limit":1,"click":"save"})
            return self.response([b"data"])
        with mock.patch.object(media.requests,"get",side_effect=change) as get:
            media.download_pending()
            media.download_pending()
        self.assertEqual(get.call_count,1)
        self.assertEqual(self.states(),{"a":("deferred",0),"b":("deferred",0)})

    def test_no_cookie_over_http_or_redirect(self):
        self.enqueue("a",scheme="http")
        self.enqueue("b")
        redirect = mock.Mock(status_code=302, headers={"Location":"http://upload.api.weibo.com/next"})
        with mock.patch.object(media.requests,"get",side_effect=[self.response([b"a"]),redirect,self.response([b"b"])]) as get:
            media.download_pending()
        self.assertEqual([r.kwargs["headers"].get("Cookie") for r in get.call_args_list],
                         [None,"SUB=fixture",None])
        self.assertTrue(all(not r.kwargs["allow_redirects"] for r in get.call_args_list))

    def test_limit_defers_by_content_length_and_reenable_requeues(self):
        for fid in ("f1","f2","f3","f4"):
            self.enqueue(fid)
        file_settings.save({"auto":True,"limit":1,"click":"save"})
        block = b"x"*file_settings.MIB
        def unlocked():
            _sql("UPDATE groups SET name=name WHERE gid=?", (GID,))
            yield block
        replies = [self.response([],len(block)+1),self.response(unlocked(),len(block)),
                   self.response([block,b"x"]),self.response([block,b"x"],1)]
        with mock.patch.object(media.requests,"get",side_effect=replies) as get:
            media.download_pending()
        self.assertEqual(get.call_count,4)
        self.assertTrue(all(r.close.called for r in replies))
        replies[0].iter_content.assert_not_called()
        self.assertEqual(self.states(),{"f1":("deferred",0),"f2":("done",1),
                                        "f3":("deferred",0),"f4":("deferred",0)})
        self.assertEqual(len(list(self.root.glob("files/*"))),1)
        # 调高上限 → deferred 排回 pending
        file_settings.save({"auto": True, "limit": 50, "click": "save"})
        conn = sqlite3.connect(_db())
        self.assertEqual(conn.execute("SELECT status FROM media_files WHERE fid='f1'").fetchone()[0], "pending")
        conn.close()
        # 调低上限不会动已经 pending 的
        _sql("UPDATE media_files SET status='deferred' WHERE fid='f2'")
        file_settings.save({"auto": True, "limit": 2, "click": "save"})
        conn = sqlite3.connect(_db())
        self.assertEqual(conn.execute("SELECT status FROM media_files WHERE fid='f2'").fetchone()[0], "deferred")
        conn.close()

    def test_newly_ready_reports_done_files_since_tick(self):
        now = int(time.time() * 1000)
        _insert_message("m1", fid="f1", text="a.pdf", local="/x/a.pdf")
        _insert_message("m2", fid="f2", text="b.pdf", local="/x/b.pdf")
        _insert_media("f1", mid="m1", status="done", downloaded_at=now)
        _insert_media("f2", mid="m2", status="done", downloaded_at=now - 60000)
        self.assertEqual(file_settings.newly_ready(now - 1000), [(GID, "m1")])


class FilesSettingsApiTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()

    def _call(self, body, ok=True):
        with mock.patch.object(m, "_gs_request_ok", return_value=ok):
            return asyncio.run(m.api_files_settings(_PostReq(body)))

    def test_save_and_read_back(self):
        resp = self._call({"auto": False, "limit": 8, "click": "open"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(json.loads(bytes(resp.body)),
                         {"auto": False, "limit": 8, "click": "open"})
        self.assertEqual(file_settings.read()["click"], "open")

    def test_invalid_body_is_400_and_keeps_old(self):
        self._call({"auto": True, "limit": 20, "click": "save"})
        resp = self._call({"auto": True, "limit": 500, "click": "save"})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("文件设置无效", json.loads(bytes(resp.body))["error"])
        self.assertEqual(file_settings.read()["limit"], 20)

    def test_non_local_origin_is_403(self):
        resp = self._call({"auto": True, "limit": 20, "click": "save"}, ok=False)
        self.assertEqual(resp.status_code, 403)


class OpenAttachmentTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        _insert_group()
        self.root = Path(m.CFG["media_root"]).resolve()
        (self.root / "files").mkdir(parents=True, exist_ok=True)

    def _make(self, mid: str, name: str, *, local: bool = True, fid: str | None = None):
        fid = fid or ("f" + mid)
        path = self.root / "files" / name
        if local:
            path.write_bytes(b"data")
        _insert_message(mid, fid=fid, text=name, local=str(path) if local else "",
                        orig="https://upload.api.weibo.com/2/mss/msget?fid=" + fid)
        return path

    def _call(self, body, ok=True):
        with mock.patch.object(m, "_gs_request_ok", return_value=ok), \
             mock.patch.object(m, "_open_with_default_app") as opener, \
             mock.patch.object(m.webbrowser, "open") as wb:
            resp = asyncio.run(m.api_files_open(_PostReq(body)))
        return resp, opener, wb

    def test_local_file_opens_with_default_app(self):
        path = self._make("m1", "报告.pdf")
        resp, opener, wb = self._call({"file_mid": "m1"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(json.loads(bytes(resp.body)), {"ok": True})
        self.assertEqual(opener.call_count, 1)
        self.assertEqual(opener.call_args[0][0], str(path.resolve()))
        wb.assert_not_called()

    def test_html_goes_to_browser_not_default_app(self):
        path = self._make("m2", "页面.html")
        resp, opener, wb = self._call({"file_mid": "m2"})
        self.assertEqual(resp.status_code, 200)
        wb.assert_called_once()
        self.assertTrue(wb.call_args[0][0].startswith("file://"))
        opener.assert_not_called()

    def test_blocked_extension_is_403(self):
        self._make("m3", "工具.exe")
        resp, opener, wb = self._call({"file_mid": "m3"})
        self.assertEqual(resp.status_code, 403)
        self.assertIn("仅支持另存为", json.loads(bytes(resp.body))["error"])
        opener.assert_not_called()

    def test_not_downloaded_and_click_save_is_400(self):
        self._make("m4", "未下载.zip", local=False)
        file_settings.save({"auto": True, "limit": 100, "click": "save"})
        resp, opener, wb = self._call({"file_mid": "m4"})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("尚未下载", json.loads(bytes(resp.body))["error"])
        opener.assert_not_called()

    def test_not_downloaded_and_click_open_downloads_first(self):
        self._make("m5", "未下载.pdf", local=False)
        file_settings.save({"auto": True, "limit": 100, "click": "open"})
        target = self.root / "files" / "未下载.pdf"
        target.write_bytes(b"%PDF")

        def fake_download(mid, gid, fid, url):
            self.assertEqual(mid, "m5")
            return str(target)

        with mock.patch.object(m, "_download_attachment_sync", side_effect=fake_download) as dl, \
             mock.patch.object(m, "_gs_request_ok", return_value=True), \
             mock.patch.object(m, "_open_with_default_app") as opener, \
             mock.patch.object(m.webbrowser, "open") as wb:
            resp = asyncio.run(m.api_files_open(_PostReq({"file_mid": "m5"})))
        self.assertEqual(resp.status_code, 200)
        dl.assert_called_once()
        opener.assert_called_once()
        self.assertEqual(opener.call_args[0][0], str(target.resolve()))

    def test_unknown_or_non_file_mid_is_404(self):
        resp, opener, _ = self._call({"file_mid": "nope"})
        self.assertEqual(resp.status_code, 404)
        _insert_message("m6", media_type=1, fid="")
        resp, opener, _ = self._call({"file_mid": "m6"})
        self.assertEqual(resp.status_code, 404)
        opener.assert_not_called()

    def test_missing_file_mid_still_uses_url_branch(self):
        resp, opener, _ = self._call({"url": "/api/proxy?u=https://example.com/a.pdf"})
        self.assertEqual(resp.status_code, 400)


class DownloadTickPolicyTest(unittest.TestCase):
    def test_tick_applies_policy_and_emits_file_ready(self):
        calls = {}

        class FakeMedia:
            def download_pending(self, limit=10, cookie=""):
                calls["limit"] = limit
                return 2

        old = m.PIPELINE
        m.PIPELINE = SimpleNamespace(wmedia=FakeMedia())
        try:
            with mock.patch.object(m.file_settings, "newly_ready", return_value=[(GID, "42")]), \
                 mock.patch.object(m, "_emit_threadsafe") as emit:
                n = m._download_tick()
        finally:
            m.PIPELINE = old
        self.assertEqual(n, 2)
        self.assertEqual(calls["limit"], 6)
        emit.assert_called_once()
        self.assertEqual(emit.call_args[0][0], {"type": "file_ready", "gid": GID, "mid": "42"})


class BootstrapFileSettingsTest(unittest.TestCase):
    def test_bootstrap_exposes_file_settings(self):
        req = SimpleNamespace()
        with mock.patch.object(m.version, "info", return_value={"version": "x"}), \
             mock.patch.object(m.update, "cached", return_value=None), \
             mock.patch.object(m.readstate, "get_all", return_value={}), \
             mock.patch.object(m.aihelper, "ai_config", return_value={}), \
             mock.patch.object(m, "_group_roles_get", return_value=({}, {}, {})), \
             mock.patch.object(m, "_send_info", return_value={}), \
             mock.patch.object(m, "_view_state_read", return_value={}):
            resp = asyncio.run(m.api_bootstrap(req))
        body = json.loads(bytes(resp.body))
        self.assertIn("file_settings", body)
        self.assertEqual(body["file_settings"], file_settings.read())
        self.assertEqual(set(body["file_settings"]), {"auto", "limit", "click"})


if __name__ == "__main__":
    unittest.main()
