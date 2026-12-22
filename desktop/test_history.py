"""Differential tests against the web backend, exclusively on generated SQLite fixtures."""
from pathlib import Path
import importlib.util
import shutil
import hashlib
from functools import cache
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from backend import store


@cache
def native():
    root = Path(__file__).parent / "core/target/release"
    dll = root / "wcd_core.dll"
    module = root / (hashlib.sha256(dll.read_bytes()).hexdigest() + ".pyd")
    if not module.exists():
        shutil.copyfile(dll, module)
    spec = importlib.util.spec_from_file_location("wcd_core", module)
    core = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(core)
    return core


class HistoryParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.core = native()

    def exercise(self, legacy):
        with tempfile.TemporaryDirectory() as tmp:
            file = Path(tmp) / "测试历史.db"
            cols = store._COLS.split(", ")
            if legacy:
                cols.remove("attitude_data")
            db = sqlite3.connect(file)
            db.execute("CREATE TABLE messages (" + ",".join(cols).replace("id,", "id INTEGER PRIMARY KEY,", 1) + ")")
            if not legacy:
                db.execute("CREATE INDEX idx_msg_gid_ctime ON messages(gid, created_at)")
            base = 1704038400000
            db.executemany("INSERT INTO messages(id,gid,mid,created_at,text,sender_id,sender_name) VALUES(?,?,?,?,?,?,?)",
                           [(i, 1+i%3, str(9007199254740992+i), base+i//50, "测试 %d" % i,
                             7 + i%2, "名字" + str(i%2)) for i in range(1, 300)])
            db.execute("CREATE TABLE media_files(fid, status, local_path)")
            db.execute("INSERT INTO media_files VALUES('file','done','目录/照片.jpg')")
            if not legacy:
                db.executescript("""
                CREATE TABLE group_senders AS SELECT gid,sender_id,max(sender_name) name,
                  count(*) cnt,max(created_at) last_ts FROM messages GROUP BY gid,sender_id;
                CREATE TABLE group_activity AS SELECT gid,(created_at/1000+28800)/86400 day,
                  (created_at/1000+28800)%86400/3600 hour,count(*) cnt FROM messages GROUP BY 1,2,3;
                """)
            db.commit()
            db.close()
            mid = str(9007199254740993)
            with patch.object(store.settings, "get", return_value={"db_path":str(file)}):
                def compare(fn, *args):
                    def reset():
                        for cache in (store._stats_cache, store._members_cache, store._senders_cache):
                            cache.clear()
                    reset()
                    with patch.object(store, "_native", None):
                        old = fn(*args)
                    reset()
                    with patch.object(store, "_native", self.core):
                        new = fn(*args)
                    self.assertEqual(new, old, (fn.__name__, args))
                for scope in (1, [1, 2], [2, 3, 1], [4], []):
                    compare(store.page, scope, None, None, 17)
                    compare(store.page, scope, base+2, 113, 33)
                    compare(store.page, scope, base+2, None, 33)
                    compare(store.newer_than, scope, base+2, 21, 117)
                    compare(store.newer_than, scope, base, 33)
                    compare(store.around, scope, mid, 4, 3)
                    compare(store.day, scope, "2024-01-01", 4)
                    compare(store.unread_counts, scope, {1: base+3})
                compare(store.latest_ts, 1)
                compare(store.latest_ts, 4)
                for g in (1, 4):
                    compare(store.stats, g)
                    compare(store.members, g)
                    compare(store.recent_senders, g)
                compare(store.media_abs_path, "file")
                compare(store.media_abs_path, "missing")
                compare(store.by_mids, [mid, "bad"])
                for g in (1, 2):
                    compare(store.raw_by_mids, g, [mid])
                    compare(store.fetch_by_mids, g, [mid])

    def test_legacy(self):
        self.exercise(True)

    def test_current(self):
        self.exercise(False)


    def test_replay(self):
        import json
        from unittest.mock import Mock
        from backend import live
        client = live.LiveClient({"watched_gids":[7]}, Mock())
        ws = Mock()
        ws.recv.side_effect = [
            '{"successful":true,"clientId":"sample"}',
            '[{"channel":"/meta/subscribe","successful":true},{"channel":"/meta/connect","successful":true}]',
            b'{"channel":"/im/123","data":{"type":"groupchat","info":{"gid":7,"mid":9007199254740993}}}',
            '{"channel":"/meta/connect","error":"Unknown client"}',
        ]
        with (patch.object(live, "_native", self.core),
              patch.object(live.settings, "read_cookie", return_value=("fake", "")),
              patch.object(live.settings, "tls_verify", return_value=True),
              patch.object(live, "_verified_socket", return_value=ws),
              patch.object(client, "_own_uid", return_value=("123","test")),
              patch.object(client, "_report") as report,
              patch.object(client, "_on_push") as pushed):
            self.assertIs(client._connect_once(), ws)
            self.assertEqual(report.call_count, 2)
            with self.assertRaises(live._Reconnect):
                client._frame_loop(ws)
            self.assertEqual(pushed.call_args.args[0]["info"]["mid"],9007199254740993)
            self.assertEqual([json.loads(c.args[0])[0]["id"] for c in ws.send.call_args_list], ["1","2","3","4"])

    def test_write_mapping(self):
        from unittest.mock import Mock
        from backend import send
        adapter = Mock()
        with patch.object(send, "_native", adapter), patch.object(send.settings, "tls_verify", return_value=True):
            adapter.write_group.return_value = ("unconfirmed", "null")
            with self.assertRaises(send.SendUnconfirmed):
                send.send_group_text(7, "test", "snapshot")
            self.assertEqual(adapter.write_group.call_count, 1)
            self.assertEqual(adapter.write_group.call_args.args[:3], ("send", "snapshot", 7))
            adapter.write_group.return_value = ("rejected", '{"error_code":21216}')
            with self.assertRaises(send.RecallError):
                send.recall_group_message(7, "999", "snapshot")
            adapter.write_group.return_value = ("ok", '{"result":true}')
            self.assertTrue(send.send_group_attitude(7, "999", "赞", 2, "snapshot")["result"])
            self.assertEqual(adapter.write_group.call_args.args[3]["type"], "2")



class CardParity(unittest.TestCase):
    def test_messages(self):
        import json
        video = {"object_type": "video", "object_id": "1034:12345678",
                 "object": {"image": {"url": "https://wx1.sinaimg.cn/orj480/a.jpg"},
                            "target_url": "http://video.weibo.com/show", "duration": "10.5"}}
        status = {"user": {"screen_name": "测试"}, "text": "<b>正文</b><br>&amp; &#x597d;",
                  "pic_ids": ["abc"], "page_info": video, "retweeted_status": {
                      "user": {"id": 12, "screen_name": "原文"}, "mid": "5355743272502213",
                      "text": "转发...", "pics": [{"large": {"url": "https://a/a"}}]}}
        link = {"url_ori": "http://t.cn/x", "info": {"url_long": "https://www.bilibili.com/video/abc", "title": "视频"}}
        for media, objects, raw in [
            (10, [], {"video_pic_fid": "123"}), (11, [link], {}), (13, [link], {}),
            (13, [{"object": video}], {}), (13, [], {"info": {"is_redenvelope": "yes"}}),
            (14, [{"status": status}], {}), (15, [], {}), (13, [], {}), (14, [None], {})]:
            with self.subTest(media=media, objects=objects):
                row = dict(id=1, gid=12, mid="123", text="正文", msg_type=321, media_type=media,
                           raw_json=json.dumps(raw), url_objects=json.dumps(objects),
                           media_orig_url="https://upload.api.weibo.com/2/mss/msget?fid=123&source=22",
                           pic_infos=json.dumps([{"original_pic": "https://a/pic"}]*4))
                with patch.object(store, "_native", None), patch.object(store, "recall_map", return_value={}):
                    expected = store.enrich_row(row, {"demo": True})
                actual = json.loads(native().display_message(json.dumps(row), "", 0, "", None))
                self.assertEqual(expected, actual)


if __name__ == "__main__":
    unittest.main()
