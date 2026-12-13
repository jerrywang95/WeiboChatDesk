# -*- coding: utf-8 -*-
"""官方自定义表情收藏：存储 / 会话 / 接口语义回归（不触网）。

所有账号、会话、图片 ID 都是**合成测试数据**，不对应任何真实微博账号：
``UID`` 是文档保留的示例号段，``GSID``/``S`` 只是为了满足格式校验的假值，
``P1..P3`` 是 16~80 位的假图片 ID。发布脚本的凭证扫描会把真实 gsid / Cookie
当成打包错误，这里也有一条用例守着「夹具里不能出现真实凭证」。
"""
from __future__ import annotations

import asyncio
import json
import tempfile
import threading
import time
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest import mock

from . import _env
from backend import official_stickers as osmod

UID = "10000001"
OTHER_UID = "10000002"
GSID = "TEST_GSID_FIXTURE_0001"
S = "testsignature0001"

P1 = "testpic0000000001"
P2 = "testpic0000000002"
P3 = "testpic0000000003"

# 远端返回里可能夹带本地不认识的表情类型（type 999）：删除时必须原样回传，
# 否则下一次整表替换会把它们从账号收藏里抹掉。
P_WEIRD = "weird-type-999"


def _tcn() -> dict:
    return {
        "gif_type": 1, "type": 134, "value": "http://t.cn/A62cTfHY",
        "gif_info": {"gif_name": "高兴",
                     "url": "http://wx3.sinaimg.cn/woriginal/acf865f8ly1geywm0l1jsg2074074ab7.gif"},
    }


def _item(pid: str, ext: str = ".gif", size: str = "300*300") -> dict:
    return {
        "gif_type": 3, "type": 136, "value": pid,
        "pic_info": {
            "thumbnail_pic": f"http://wx1.sinaimg.cn/orj100/{pid}{ext}",
            "bmiddle_pic": f"http://wx1.sinaimg.cn/bmiddle/{pid}{ext}",
            "original_pic": f"http://wx1.sinaimg.cn/large/{pid}{ext}",
            "thumbnail_size": size,
        },
    }


def _weird() -> dict:
    return {"gif_type": 1, "type": 999, "value": P_WEIRD, "extra": {"keep": True}}


class _FakePost:
    """按顺序返回预设响应，并记录每次调用。"""

    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def __call__(self, params, data):
        self.calls.append((params, data))
        if not self.responses:
            return {"result": True}
        r = self.responses.pop(0)
        if isinstance(r, Exception):
            raise r
        return r


class _FakeServer:
    """模拟 update_self_emotion 的语义：act=1 去重并前置，act=0 整表替换。"""

    def __init__(self, items, delay: float = 0.0):
        self.items = [dict(x) for x in items]
        self.calls = []
        self.delay = delay
        self._lock = threading.Lock()

    def __call__(self, params, data):
        act = data["act"]
        emotions = json.loads(data["emotions"])
        with self._lock:
            self.calls.append((act, emotions))
            snapshot = [dict(x) for x in self.items]
        time.sleep(self.delay)          # 网络延迟：给并发线程制造交错机会
        if act == "1":
            for it in emotions:
                snapshot = [x for x in snapshot if x.get("value") != it.get("value")]
                snapshot.insert(0, it)
            with self._lock:
                self.items = snapshot
            return {"emotions": [dict(x) for x in snapshot]}
        with self._lock:
            self.items = [dict(x) for x in emotions]
        return {"result": True}

    def values(self) -> list[str]:
        with self._lock:
            return [str(x.get("value")) for x in self.items]


class SessionStoreTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))

    def test_save_load_and_public_does_not_leak_secret(self):
        ss = osmod.SessionStore(self.root / "session.json")
        self.assertIsNone(ss.load())
        ss.save(UID, GSID, S)
        doc = ss.load()
        self.assertIsNotNone(doc)
        doc = doc or {}
        self.assertEqual(doc["uid"], UID)
        self.assertEqual(doc["gsid"], GSID)
        self.assertEqual(doc["s"], S)
        pub = ss.public()
        self.assertTrue(pub["configured"])
        self.assertEqual(pub["uid"], UID)
        self.assertNotIn("gsid", pub)
        self.assertNotIn("s", pub)

    def test_invalid_session_rejected(self):
        ss = osmod.SessionStore(self.root / "session.json")
        with self.assertRaises(osmod.SessionInvalid):
            ss.save("abc", GSID, S)
        with self.assertRaises(osmod.SessionInvalid):
            ss.save(UID, "short", S)
        with self.assertRaises(osmod.SessionInvalid):
            ss.save(UID, GSID, "!")

    def test_corrupt_file_is_ignored(self):
        p = self.root / "session.json"
        p.write_text("{bad", encoding="utf-8")
        self.assertIsNone(osmod.SessionStore(p).load())


class StoreTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.store = osmod.OfficialStickerStore(self.root)
        self.ss = osmod.SessionStore(self.root / "session.json")
        self.ss.save(UID, GSID, S)

    def test_replace_dedupes_and_isolates_uid(self):
        items = self.store.replace(UID, [_item(P1), _item(P1), _item(P2)])
        self.assertEqual([x["value"] for x in items], [P1, P2])
        self.assertEqual(len(self.store.load(UID)), 2)
        self.assertEqual(self.store.load("12345678"), [])

    def test_tcn_packages_are_preserved_but_not_displayed(self):
        raw = self.store.replace(UID, [_item(P1), _tcn(), _item(P2)])
        self.assertEqual([x["value"] for x in raw], [P1, "http://t.cn/A62cTfHY", P2])
        public = self.store.list_public(UID)
        self.assertEqual([x["pid"] for x in public], [P1, P2])

    def test_public_item_uses_proxy_and_only_sinaimg(self):
        evil = _item(P1)
        evil["pic_info"] = {
            "thumbnail_pic": "https://evil.example/x.gif",
            "original_pic": "https://evil.example/x.gif",
            "thumbnail_size": "450*314",
        }
        self.store.replace(UID, [evil])
        item = self.store.list_public(UID)[0]
        self.assertEqual(item["pid"], P1)
        self.assertEqual(item["width"], 450)
        self.assertEqual(item["height"], 314)
        self.assertTrue(item["preview"].startswith("/api/proxy?u="))
        self.assertIn("sinaimg.cn", item["preview"])
        self.assertNotIn("evil.example", item["preview"])
        self.assertTrue(item["animated"])

    def test_corrupt_index_backed_up(self):
        p = self.store.path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text("{bad", encoding="utf-8")
        self.assertEqual(self.store.load(UID), [])
        self.assertTrue(list(p.parent.glob("index.json.corrupt-*")))


class ClientTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.ss = osmod.SessionStore(self.root / "session.json")
        self.ss.save(UID, GSID, S)
        self.store = osmod.OfficialStickerStore(self.root / "official")

    def _client(self, responses):
        fake = _FakePost(responses)
        c = osmod.OfficialStickerClient(self.ss, self.store, http_post=fake)
        return c, fake

    @staticmethod
    def _emotions(call):
        data = call[1]
        return json.loads(data["emotions"]), data["act"]

    def test_add_sends_minimal_item_and_stores_full_list(self):
        c, fake = self._client([{"emotions": [_item(P1), _item(P2)]}])
        item = c.add(P1)
        self.assertEqual(item["pid"], P1)
        self.assertEqual(len(c.list_items()), 2)
        emotions, act = self._emotions(fake.calls[0])
        self.assertEqual(act, "1")
        self.assertEqual(emotions[0]["value"], P1)
        self.assertEqual(emotions[0]["type"], 136)
        self.assertEqual(fake.calls[0][0]["uid"], UID)
        self.assertEqual(fake.calls[0][0]["gsid"], GSID)
        self.assertEqual(fake.calls[0][0]["s"], S)

    def test_add_uses_session_passed_by_caller(self):
        """上传流程在传图床前就固定了账号：add 必须用同一个会话。"""
        c, fake = self._client([{"emotions": [_item(P1)]}])
        captured = self.ss.load()
        self.ss.save(OTHER_UID, GSID, S)          # 上传期间换号
        c.add(P1, captured)
        self.assertEqual(fake.calls[0][0]["uid"], UID)
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P1])
        self.assertEqual(self.store.load(OTHER_UID), [])

    def test_refresh_skips_tcn_when_choosing_probe(self):
        self.store.replace(UID, [_tcn(), _item(P1)])
        c, fake = self._client([{"emotions": [_tcn(), _item(P1)]}])
        res = c.refresh()
        self.assertEqual([x["pid"] for x in res["items"]], [P1])
        self.assertEqual(res["probe"]["pid"], P1)
        emotions, act = self._emotions(fake.calls[0])
        self.assertEqual(act, "1")
        self.assertEqual([x["value"] for x in emotions], [P1])

    def test_refresh_uses_first_item_and_returns_full_list(self):
        self.store.replace(UID, [_item(P1), _item(P2)])
        c, fake = self._client([{"emotions": [_item(P1), _item(P2), _item(P3)]}])
        res = c.refresh()
        self.assertEqual([x["pid"] for x in res["items"]], [P1, P2, P3])
        self.assertEqual(res["probe"]["pid"], P1, "探针要告诉前端，便于提示被加回的风险")
        emotions, act = self._emotions(fake.calls[0])
        self.assertEqual(act, "1")
        self.assertEqual([x["value"] for x in emotions], [P1])

    def test_refresh_empty_cache_needs_item(self):
        c, fake = self._client([])
        with self.assertRaises(osmod.SyncNeedsItem):
            c.refresh()
        self.assertEqual(fake.calls, [])

    def test_add_invalid_pid_and_api_error(self):
        c, fake = self._client([{"errno": 500, "errmsg": "bad"}])
        with self.assertRaises(osmod.InvalidItem):
            c.add("bad")
        with self.assertRaises(osmod.ApiError):
            c.add(P1)

    def test_missing_session(self):
        empty = osmod.SessionStore(self.root / "empty.json")
        c = osmod.OfficialStickerClient(empty, self.store, http_post=_FakePost([]))
        with self.assertRaises(osmod.SessionMissing):
            c.add(P1)
        self.assertEqual(c.list_items(), [])
        self.assertFalse(c.snapshot()["configured"])


class DeleteConsistencyTest(unittest.TestCase):
    """删除是整表替换：必须基于远端实时列表，不能拿本地缓存重建。"""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.ss = osmod.SessionStore(self.root / "session.json")
        self.ss.save(UID, GSID, S)
        self.store = osmod.OfficialStickerStore(self.root / "official")

    def _client(self, responses):
        fake = _FakePost(responses)
        return osmod.OfficialStickerClient(self.ss, self.store, http_post=fake), fake

    @staticmethod
    def _sent(fake, idx=1):
        return json.loads(fake.calls[idx][1]["emotions"])

    def test_delete_probes_with_target_then_replaces(self):
        self.store.replace(UID, [_item(P1), _item(P2), _item(P3)])
        c, fake = self._client([{"emotions": [_item(P2), _item(P3), _item(P1)]},
                                {"result": True}])
        c.delete(P2)
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P3, P1])
        self.assertEqual([call[1]["act"] for call in fake.calls], ["1", "0"],
                         "先 act=1 换回远端列表，再 act=0 整表替换")
        probe = self._sent(fake, 0)
        self.assertEqual([x["value"] for x in probe], [P2], "探针必须是待删除项本身")
        self.assertEqual([x["value"] for x in self._sent(fake, 1)], [P3, P1])

    def test_delete_keeps_items_added_on_phone(self):
        self.store.replace(UID, [_item(P1), _item(P2)])      # 本地缓存落后（没有 P3）
        c, fake = self._client([{"emotions": [_item(P1), _item(P2), _item(P3)]},
                                {"result": True}])
        c.delete(P1)
        self.assertEqual([x["value"] for x in self._sent(fake, 1)], [P2, P3],
                         "手机端新增的 P3 不能被整表替换冲掉")
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P2, P3])

    def test_delete_item_already_gone_on_phone_stays_deleted(self):
        """探针会把它加回列表，但紧接着的整表替换又把它去掉：净效果仍是删除。"""
        self.store.replace(UID, [_item(P1), _item(P2)])
        c, fake = self._client([{"emotions": [_item(P1), _item(P2)]}, {"result": True}])
        c.delete(P1)
        self.assertEqual([x["value"] for x in self._sent(fake, 1)], [P2])
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P2])

    def test_delete_not_found_when_probe_misses_item(self):
        self.store.replace(UID, [_item(P1)])
        c, fake = self._client([{"emotions": [_item(P2)]}])
        with self.assertRaises(osmod.NotFound):
            c.delete(P1)
        self.assertEqual(len(fake.calls), 1, "远端没有这一项：不能再发整表替换")

    def test_delete_roundtrips_unknown_types(self):
        """本地不认识的条目（type 999）也必须原样回传，否则会被整表替换抹掉。"""
        self.store.replace(UID, [_item(P1), _item(P2)])
        remote = [_item(P1), _weird(), _item(P2)]
        c, fake = self._client([{"emotions": remote}, {"result": True}])
        c.delete(P1)
        sent = self._sent(fake, 1)
        self.assertEqual([x["value"] for x in sent], [P_WEIRD, P2])
        self.assertEqual(sent[0]["type"], 999)
        self.assertEqual(sent[0]["extra"], {"keep": True})

    def test_delete_last_item_sends_empty_list(self):
        self.store.replace(UID, [_item(P1)])
        c, fake = self._client([{"emotions": [_item(P1)]}, {"result": True}])
        c.delete(P1)
        self.assertEqual(self.store.load(UID), [])
        emotions, act = json.loads(fake.calls[1][1]["emotions"]), fake.calls[1][1]["act"]
        self.assertEqual(act, "0")
        self.assertEqual(emotions, [])

    def test_delete_api_error_keeps_cache(self):
        self.store.replace(UID, [_item(P1), _item(P2)])
        c, _fake = self._client([{"emotions": [_item(P1), _item(P2)]},
                                 {"errno": 500, "errmsg": "boom"}])
        with self.assertRaises(osmod.ApiError):
            c.delete(P1)
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P1, P2],
                         "远端失败时本地缓存不能先改")

    def test_account_switch_mid_operation_uses_one_session(self):
        calls = []

        def post(params, data):
            calls.append(dict(params))
            if len(calls) == 1:
                # 第一次请求在途时用户换了账号：后续请求与落库都必须还用旧账号
                self.ss.save(OTHER_UID, GSID, S)
                return {"emotions": [_item(P1), _item(P2)]}
            return {"result": True}

        c = osmod.OfficialStickerClient(self.ss, self.store, http_post=post)
        self.store.replace(UID, [_item(P1), _item(P2)])
        c.delete(P1)
        self.assertEqual({p["uid"] for p in calls}, {UID})
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P2])
        self.assertEqual(self.store.load(OTHER_UID), [], "结果不能写进另一个账号的缓存")

    def test_snapshot_reads_session_once(self):
        class FlipSession:
            def __init__(self, docs):
                self.docs = docs
                self.n = 0

            def load(self):
                doc = self.docs[min(self.n, len(self.docs) - 1)]
                self.n += 1
                return doc

        first = {"uid": UID, "gsid": GSID, "s": S, "ua": "UA"}
        second = {"uid": OTHER_UID, "gsid": GSID, "s": S, "ua": "UA"}
        # 缓存是「当前账号」的单账号索引：只放 A 的条目，第二次读会话会切到 B（空）
        self.store.replace(UID, [_item(P1)])
        c = osmod.OfficialStickerClient(FlipSession([first, second]), self.store,
                                        http_post=_FakePost([]))
        snap = c.snapshot()
        self.assertEqual(snap["uid"], UID)
        self.assertEqual([x["pid"] for x in snap["items"]], [P1],
                         "列表与状态必须来自同一次会话读取")

    def test_concurrent_deletes_do_not_resurrect(self):
        """两个删除并发：没有串行化时，后到的整表替换会把先删的那条加回来。"""
        self.store.replace(UID, [_item(P1), _item(P2), _item(P3)])
        server = _FakeServer([_item(P1), _item(P2), _item(P3)], delay=0.03)
        c = osmod.OfficialStickerClient(self.ss, self.store, http_post=server)
        errors = []

        def worker(pid):
            try:
                c.delete(pid)
            except Exception as e:            # pragma: no cover - 失败时用于定位
                errors.append(e)

        threads = [threading.Thread(target=worker, args=(P1,)),
                   threading.Thread(target=worker, args=(P3,))]
        for t in threads:
            t.start()
        for t in threads:
            t.join(10)
        self.assertEqual(errors, [])
        self.assertEqual(server.values(), [P2], "远端最终只该剩下 P2")
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P2])


class StalePageTest(unittest.TestCase):
    """页面加载列表后换号：写操作必须拒绝，且不能发出任何远端请求。"""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.ss = osmod.SessionStore(self.root / "session.json")
        self.store = osmod.OfficialStickerStore(self.root / "official")
        self.ss.save(UID, GSID, S)
        self.store.replace(UID, [_item(P1), _item(P2)])

    def _client(self):
        fake = _FakePost([])
        return osmod.OfficialStickerClient(self.ss, self.store, http_post=fake), fake

    def test_delete_with_stale_uid_makes_no_remote_call(self):
        c, fake = self._client()
        self.ss.save(OTHER_UID, GSID, S)          # 用户换了账号
        with self.assertRaises(osmod.SessionMismatch):
            c.delete(P1, expect_uid=UID)
        self.assertEqual(fake.calls, [], "账号不一致时不能发任何请求")
        self.assertEqual(len(self.store.load(UID)), 2, "本地缓存也不能动")

    def test_add_and_refresh_with_stale_uid_are_rejected(self):
        c, fake = self._client()
        self.ss.save(OTHER_UID, GSID, S)
        with self.assertRaises(osmod.SessionMismatch):
            c.add(P1, expect_uid=UID)
        with self.assertRaises(osmod.SessionMismatch):
            c.refresh(expect_uid=UID)
        self.assertEqual(fake.calls, [])

    def test_matching_uid_still_works(self):
        c, fake = self._client()
        fake.responses = [{"emotions": [_item(P1), _item(P2)]}, {"result": True}]
        c.delete(P1, expect_uid=UID)
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P2])


class DeleteFailureTest(unittest.TestCase):
    """整表替换失败：只发一次、不重放旧列表，保留缓存并如实报「结果未确认」。"""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.ss = osmod.SessionStore(self.root / "session.json")
        self.ss.save(UID, GSID, S)
        self.store = osmod.OfficialStickerStore(self.root / "official")
        self.store.replace(UID, [_item(P1), _item(P2)])
        self.c, self.fake = self._client([{"emotions": [_item(P1), _item(P2)]},
                                          {"result": True}])

    def _client(self, responses):
        fake = _FakePost(responses)
        return osmod.OfficialStickerClient(self.ss, self.store, http_post=fake), fake

    def test_transport_error_is_not_replayed(self):
        """超时/响应丢失时第一次写可能已生效，重放旧列表会覆盖期间手机端的新增。"""
        c = self.c
        c._http_post = _FakePost([{"emotions": [_item(P1), _item(P2)]},
                                  OSError("connection reset"),
                                  {"result": True}])       # 若重试，这次会“成功”
        with self.assertRaises(osmod.ApiError) as cm:
            c.delete(P1)
        self.assertIn("没有确认成功", str(cm.exception))
        self.assertEqual(len(c._http_post.calls), 2, "只允许探针 + 一次写入")
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P1, P2],
                         "结果未确认时本地缓存不能改")

    def test_failure_reports_possible_resurrection(self):
        c = self.c
        c._http_post = _FakePost([{"emotions": [_item(P1), _item(P2)]},
                                  {"errno": 500, "errmsg": "boom"}])
        with self.assertRaises(osmod.ApiError) as cm:
            c.delete(P1)
        msg = str(cm.exception)
        self.assertIn("没有确认成功", msg)
        self.assertIn("可能已经生效", msg)
        self.assertIn("加回了收藏", msg, "必须提示探针可能把目标项加回")
        self.assertEqual(len(c._http_post.calls), 2, "失败不重试")
        self.assertEqual([x["value"] for x in self.store.load(UID)], [P1, P2],
                         "远端失败时本地缓存不能先改")

    def test_session_invalid_propagates(self):
        c = self.c
        c._http_post = _FakePost([{"emotions": [_item(P1), _item(P2)]},
                                  {"errno": 10016, "errmsg": "expired"}])
        with self.assertRaises(osmod.SessionInvalid):
            c.delete(P1)
        self.assertEqual(len(c._http_post.calls), 2)


class StalePageApiTest(unittest.TestCase):
    """HTTP 层：官方收藏写接口必须带「列表所属账号」，不匹配/缺失一律 409 且不触网。"""

    class _Req:
        headers = {"origin": "http://127.0.0.1:8766"}

        def __init__(self, pid, expect=None, body=None):
            self.path_params = {"pid": pid}
            self.query_params = {} if expect is None else {"expect_uid": expect}
            self._body = body if body is not None else {"pid": pid}

        async def json(self):
            return self._body

    def setUp(self):
        from backend import main as m
        self.m = m
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.ss = osmod.SessionStore(self.root / "session.json")
        self.store = osmod.OfficialStickerStore(self.root / "official")
        self.ss.save(UID, GSID, S)
        self.store.replace(UID, [_item(P1), _item(P2)])

    def _client(self):
        fake = _FakePost([])
        return osmod.OfficialStickerClient(self.ss, self.store, http_post=fake), fake

    @contextmanager
    def _patched(self, client):
        with mock.patch.object(self.m, "OFFICIAL_SESSION", self.ss),                 mock.patch.object(self.m, "OFFICIAL_CLIENT", client),                 mock.patch.object(self.m, "DEMO", False):
            yield

    def test_delete_from_stale_page_is_rejected(self):
        client, fake = self._client()
        self.ss.save(OTHER_UID, GSID, S)
        with self._patched(client):
            resp = asyncio.run(self.m.api_official_delete(self._Req(P1, UID)))
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(json.loads(resp.body)["code"], "official_session_changed")
        self.assertEqual(fake.calls, [])

    def test_delete_without_uid_is_rejected(self):
        """升级前打开的旧页面不会带 expect_uid：必须拒绝，不能按当前会话执行。"""
        client, fake = self._client()
        for req in (self._Req(P1), self._Req(P1, ""), self._Req(P1, "   ")):
            with self.subTest(params=req.query_params), self._patched(client):
                resp = asyncio.run(self.m.api_official_delete(req))
                self.assertEqual(resp.status_code, 409)
                self.assertEqual(json.loads(resp.body)["code"], "official_session_changed")
        self.assertEqual(fake.calls, [])

    def test_refresh_and_add_require_uid(self):
        client, fake = self._client()
        with self._patched(client):
            r1 = asyncio.run(self.m.api_official_refresh(self._Req("", None)))
            r2 = asyncio.run(self.m.api_official_add(self._Req(P1, None)))
        for resp in (r1, r2):
            self.assertEqual(resp.status_code, 409)
            self.assertEqual(json.loads(resp.body)["code"], "official_session_changed")
        self.assertEqual(fake.calls, [])

    def test_matching_uid_allows_delete(self):
        client, fake = self._client()
        fake.responses = [{"emotions": [_item(P1), _item(P2)]}, {"result": True}]
        with self._patched(client):
            resp = asyncio.run(self.m.api_official_delete(self._Req(P1, UID)))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(fake.calls), 2)


class UploadOrderTest(unittest.TestCase):
    """官方收藏上传：会话校验必须在传图床之前。"""

    class _Req:
        headers = {"origin": "http://127.0.0.1:8766"}

        def __init__(self, body=b"\x89PNG\r\n\x1a\n", params=None):
            self._body = body
            self.query_params = params or {}

        async def stream(self):
            yield self._body

    def setUp(self):
        from backend import main as m
        self.m = m
        self.root = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.ss = osmod.SessionStore(self.root / "session.json")

    def test_stale_page_upload_is_rejected_before_any_upload(self):
        """页面还停在旧账号：409，连图床都不能传。"""
        self.ss.save(OTHER_UID, GSID, S)
        with mock.patch.object(self.m, "OFFICIAL_SESSION", self.ss), \
                mock.patch.object(self.m.send, "upload_sticker_pid") as up, \
                mock.patch.object(self.m, "DEMO", False):
            resp = asyncio.run(self.m.api_official_upload(
                self._Req(params={"expect_uid": UID})))
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(json.loads(resp.body)["code"], "official_session_changed")
        up.assert_not_called()

    def test_missing_session_never_uploads(self):
        empty = osmod.SessionStore(self.root / "none.json")
        with mock.patch.object(self.m, "OFFICIAL_SESSION", empty), \
                mock.patch.object(self.m.send, "upload_sticker_pid") as up, \
                mock.patch.object(self.m, "DEMO", False):
            resp = asyncio.run(self.m.api_official_upload(self._Req()))
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(json.loads(resp.body)["code"], "official_session_missing")
        up.assert_not_called()

    def test_upload_without_uid_never_reaches_image_host(self):
        """升级前打开的旧页面不带 expect_uid：409，且一个字节都不上传。"""
        self.ss.save(UID, GSID, S)
        with mock.patch.object(self.m, "OFFICIAL_SESSION", self.ss), \
                mock.patch.object(self.m.send, "upload_sticker_pid") as up, \
                mock.patch.object(self.m, "DEMO", False):
            resp = asyncio.run(self.m.api_official_upload(self._Req()))
        self.assertEqual(resp.status_code, 409)
        self.assertEqual(json.loads(resp.body)["code"], "official_session_changed")
        self.assertIn("刷新", json.loads(resp.body)["error"])
        up.assert_not_called()

    def test_upload_ok_but_add_failed_reports_both_phases(self):
        self.ss.save(UID, GSID, S)
        client = mock.Mock()
        client.add.side_effect = osmod.SessionInvalid("会话已失效")
        with mock.patch.object(self.m, "OFFICIAL_SESSION", self.ss), \
                mock.patch.object(self.m, "OFFICIAL_CLIENT", client), \
                mock.patch.object(self.m.send, "upload_sticker_pid",
                                  return_value={"pid": P1}) as up, \
                mock.patch.object(self.m, "DEMO", False):
            resp = asyncio.run(self.m.api_official_upload(
                self._Req(params={"expect_uid": UID})))
        body = json.loads(resp.body)
        up.assert_called_once()
        self.assertEqual(resp.status_code, 400)
        self.assertEqual(body["code"], "official_session_invalid")
        self.assertTrue(body["uploaded"], "图片已传到图床，必须告诉前端")
        self.assertEqual(body["pid"], P1)
        # add 必须拿到上传前固定下来的会话
        self.assertEqual(client.add.call_args[0][1]["uid"], UID)

    def test_upload_success_returns_item(self):
        self.ss.save(UID, GSID, S)
        client = mock.Mock()
        client.add.return_value = {"pid": P1, "source": "official"}
        with mock.patch.object(self.m, "OFFICIAL_SESSION", self.ss), \
                mock.patch.object(self.m, "OFFICIAL_CLIENT", client), \
                mock.patch.object(self.m.send, "upload_sticker_pid",
                                  return_value={"pid": P1}), \
                mock.patch.object(self.m, "DEMO", False):
            resp = asyncio.run(self.m.api_official_upload(
                self._Req(params={"expect_uid": UID})))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(json.loads(resp.body)["item"]["pid"], P1)


class FixtureHygieneTest(unittest.TestCase):
    """夹具里不能出现真实会话：发布脚本的凭证扫描对测试文件必须无命中。"""

    def test_fixture_has_no_real_credentials(self):
        from scripts import make_release as mr
        src = Path(__file__).read_bytes()
        self.assertEqual(mr._secret_hits(src), [], "测试夹具命中了凭证扫描规则")

    def test_scanner_catches_real_looking_token(self):
        """合成一条「看起来像真的」gsid，确认扫描规则本身有效（不是永远不报）。"""
        from scripts import make_release as mr
        fake = b"_2A25" + b"AbCdEf0123456789" * 6
        self.assertTrue(mr._secret_hits(b'gsid = "' + fake + b'"'))
        # 拼两段写：避免本测试文件自己命中「SUB=…」规则
        self.assertTrue(mr._secret_hits(b"Cookie: SUB=" + b"AbC123def456ghi789"))
        self.assertEqual(mr._secret_hits(b"SUB=test_cookie_value"), [],
                         "全小写的测试 Cookie 不能被当成真凭证")


class SendPidTest(unittest.TestCase):
    class _Req:
        headers = {}

        def __init__(self, body):
            self._body = body

        async def json(self):
            return self._body

    def test_send_sticker_accepts_raw_pid(self):
        from backend import main as m
        gid = 1001
        pid = P1
        with mock.patch.object(m.send, "send_group_sticker",
                               return_value={"id": "123456789"}) as send_mock, \
             mock.patch.object(m, "_remember_sent",
                               return_value=(None, {"archived": False,
                                                    "pending": False})) as arch_mock, \
             mock.patch.object(m, "_sent_payload",
                               return_value={"ok": True, "pid": pid}) as payload_mock:
            r = asyncio.run(m.api_send_sticker(self._Req({"gid": gid, "pid": pid})))
        self.assertEqual(r.status_code, 200)
        # 表情发送也必须用与校验同一份 cookie 快照（换号时不能串）
        self.assertEqual(len(send_mock.call_args.args), 3, "必须带 cookie 快照调用")
        self.assertEqual(send_mock.call_args.args[:2], (gid, pid))
        arch_mock.assert_called_once_with({"id": "123456789"}, gid)
        self.assertEqual(payload_mock.call_args.kwargs.get("sticker", {}).get("pid"), pid)


if __name__ == "__main__":
    unittest.main()
