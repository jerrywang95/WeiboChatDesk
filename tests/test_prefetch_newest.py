# -*- coding: utf-8 -*-
"""多群补抓预取最新页（Python 版与桌面 Rust 版同口径）回归。"""
from __future__ import annotations

import unittest

from . import _env
from backend import settings
from backend.pipeline import Pipeline

G1 = 1001
G2 = 1002


def raw(gid: int, mid: int) -> dict:
    return {"id": str(mid), "gid": gid, "time": 1700000000 + int(mid)}


class FakeCrawler:
    class CookieExpiredError(Exception):
        pass

    class FetchRejected(Exception):
        pass

    def __init__(self, by_gid):
        self.by_gid = {int(g): sorted(int(m) for m in ms) for g, ms in by_gid.items()}
        self.calls = []

    def make_session(self, cookie):
        return object()

    def fetch_messages(self, session, gid, count=50, max_mid=None):
        self.calls.append((int(gid), count, max_mid))
        pool = self.by_gid.get(int(gid), [])
        if max_mid is not None:
            pool = [m for m in pool if m < int(max_mid)]
        return [raw(gid, m) for m in pool[-count:]]


class PrefetchNewestTest(unittest.TestCase):
    def make(self, by_gid):
        db = _env.fresh_db()
        cfg = dict(settings.get())
        cfg["db_path"] = db
        cfg["watched_gids"] = sorted(int(g) for g in by_gid)
        cfg["download_media"] = False
        p = Pipeline(cfg)
        p.crawler = FakeCrawler(by_gid)

        def _parse(raws, default_gid=None, on_error=None):
            return [{
                "mid": str(r["id"]), "gid": int(r.get("gid") or default_gid),
                "created_at": int(r["time"]) * 1000, "msg_type": 321,
                "sender_id": 7, "sender_name": "u", "text": "m" + str(r["id"]),
                "media_type": 0, "fid": "", "media_orig_url": "",
            } for r in raws]

        p.parse_messages = _parse
        return p

    def test_prefetch_gets_newest_page_for_each_group_and_dedupes(self):
        p = self.make({G1: range(1001, 1006), G2: range(2001, 2004)})
        self.assertEqual(p.prefetch_newest([G1, G2]), {G1: 5, G2: 3})
        # 每群都只抓一次「最新一页」（max_mid=None），且两群都抓了
        self.assertEqual(p.crawler.calls, [(G1, 50, None), (G2, 50, None)])
        import weibo_im.db as wdb
        self.assertEqual(wdb.get_conn().execute("SELECT COUNT(*) FROM messages WHERE gid=?", (G1,)).fetchone()[0], 5)
        self.assertEqual(wdb.get_conn().execute("SELECT COUNT(*) FROM messages WHERE gid=?", (G2,)).fetchone()[0], 3)
        # 再预取同一批：INSERT OR IGNORE 去重，返回空，不重复计数
        self.assertEqual(p.prefetch_newest([G1, G2]), {})

    def test_prefetch_skips_single_group(self):
        p = self.make({G1: range(1001, 1006), G2: range(2001, 2004)})
        self.assertEqual(p.prefetch_newest([G1]), {})
        self.assertEqual(p.crawler.calls, [])


if __name__ == "__main__":
    unittest.main()
