# -*- coding: utf-8 -*-
"""搜索高级筛选回归：内容类型 / 更多条件 / 扩展名 / 域名 / 时段 / 排除词。

口径必须与界面上的 kind 一致（图片不会筛出视频、红包不混进视频），
并且 q 为空时只靠筛选条件也能翻页。
"""
from __future__ import annotations

import json
import unittest
from datetime import datetime, timedelta, timezone

from . import _env
import weibo_im.db as wdb
from backend import store

GID = _env.DEFAULT_GID
TZ = timezone(timedelta(hours=8))
# 2023-11-15 06:13:20 +08:00 → 本地 6 点（上午档）
TS0 = 1700000000000


def ts_at(day_offset: int, hour: int, minute: int = 0) -> int:
    base = datetime(2023, 11, 15, tzinfo=TZ) + timedelta(days=day_offset)
    return int(base.replace(hour=hour, minute=minute).timestamp() * 1000)


def add(mid, *, ts=TS0, media=0, msg=321, sender=101, name="阿甲",
        text="", fid="", url_objects="[]", attitude="{}", raw="{}", gid=GID):
    wdb.get_conn().execute(
        "INSERT INTO messages(mid,gid,msg_type,msg_type_name,media_type,sender_id,"
        "sender_name,text,fid,url_objects,attitude_data,created_at,saved_at,raw_json)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (mid, gid, msg, "", media, sender, name, text, fid, url_objects,
         attitude, ts, ts, raw))


def link(url, **kw):
    return json.dumps([{"info": {"url_long": url}, "url_ori": url}], ensure_ascii=False)


class SearchFiltersTest(unittest.TestCase):
    def setUp(self):
        _env.fresh_db()
        store._facet_cache.clear()   # 每个用例独立库，避免上一用例的域名计数缓存串进来
        self.added = []

        def a(*args, **kwargs):
            add(*args, **kwargs)
            self.added.append(args[0])

        a("t1", text="今天天气不错")
        a("t2", text="「被引用的内容」\n- - - - - - - -\n我的回复")
        a("t3", text="@张三 " + "长" * 120)
        a("t4", media=1, fid="f-img", text="")
        a("t5", media=10)
        a("t6", media=13, raw=json.dumps({"is_redenvelope": 0}))
        a("t7", media=13, raw=json.dumps({"is_redenvelope": 1}))
        a("t8", media=16, text="收到红包消息，请在手机上查看")
        a("t9", media=5, fid="f-pdf", text="季度报告.pdf")
        a("t10", media=5, fid="f-epub", text="长篇小说.epub")
        a("t11", media=14, url_objects=link("https://www.bilibili.com/video/BV1xx"))
        a("t12", media=11, url_objects=link("https://github.com/foo/bar"))
        a("t13", media=15, url_objects=link("https://mp.weixin.qq.com/s/abc"))
        a("t14", media=9, text="[表情][/ee8c92.png]")
        a("t15", media=4, text="[语音]")
        a("t16", msg=100, text="我发布了新微博")
        a("t17", msg=322, text="新人入群")
        a("t18", msg=331, text="")
        a("t19", msg=344, text="某某 撤回了一条消息")
        a("t20", text="有表态的消息", attitude='{"x": 1}')
        a("t21", sender=5394206608, name="粉丝群助手", text="签到提醒")
        # 历史消息：表态只在 raw_json.attitude_info（attitude_data 为空）
        a("t22", text="历史表态", raw=json.dumps(
            {"attitude_info": {"attitudes": [{"name": "good", "count": 2}]}},
            ensure_ascii=False))
        # 实时表态：显式清空（attitudes=[]）要压过 raw 里的旧表态
        a("t23", text="表态被清空", raw=json.dumps(
            {"attitude_info": {"attitudes": [{"name": "点赞", "count": 1}]}},
            ensure_ascii=False),
          attitude=json.dumps({"_wcd_live_attitude": True, "attitudes": []}))
        a("t24", text="实时表态", raw=json.dumps(
            {"attitude_info": {"attitudes": []}}, ensure_ascii=False),
          attitude=json.dumps({"_wcd_live_attitude": True,
                               "attitudes": [{"name": "点赞", "count": 1}]},
                              ensure_ascii=False))
        a("t25", media=14, url_objects=link("https://b23.tv/AbCdEf"))
        # 红包也可能带微博域名链接：
        # 它是红包类型，不该出现在「来源链接平台=微博 / 域名 weibo.com」的结果里
        a("t26", media=13, text="收到红包消息，请在手机上查看",
          raw=json.dumps({"is_redenvelope": 1}), url_objects=link("https://weibo.com/1/Rp"))
        # 真正的微博链接卡片：平台/域名筛选要能正常捞到
        a("t27", media=14, url_objects=link("https://weibo.com/1/Abc"))
        for i in range(5):
            a("p%d" % i, text="分页测试", ts=TS0 + i * 1000)
        wdb.get_conn().commit()

    # ── 内容类型 ────────────────────────────────────────────
    def mids(self, **f):
        return [m["mid"] for m in store.search(GID, "", None, None, None, 200,
                                               "asc", None, None, filters=f)]

    def test_kinds(self):
        cases = {
            "text": {"t1", "t2", "t3", "t20", "t22", "t23", "t24",
                     "p0", "p1", "p2", "p3", "p4"},
            "image": {"t4"},
            "video": {"t5", "t6"},
            "voice": {"t15"},
            "file": {"t9", "t10"},
            "link": {"t11", "t12", "t25", "t27"},
            "mini": {"t13"},
            "emoji": {"t14"},
            "redpacket": {"t7", "t8", "t26"},
            "weibo": {"t16"},
            "recall": {"t18", "t19"},
            "system": {"t17"},
            "assistant": {"t21"},
        }
        for kind, want in cases.items():
            with self.subTest(kind=kind):
                self.assertEqual(set(self.mids(kinds=[kind])), want)

    def test_multi_kinds_or(self):
        self.assertEqual(set(self.mids(kinds=["image", "file"])), {"t4", "t9", "t10"})

    # ── 更多条件 ────────────────────────────────────────────
    def test_flags(self):
        self.assertEqual(set(self.mids(flags=["quote"])), {"t2"})
        self.assertEqual(set(self.mids(flags=["mention"])), {"t3"})
        self.assertEqual(set(self.mids(flags=["emoji"])), {"t14"})
        # 表态：raw_json.attitude_info 的历史数据 + attitude_data 的实时数据都算；
        # 实时显式清空（attitudes=[]）的不算
        self.assertEqual(set(self.mids(flags=["attitude"])),
                         {"t20", "t22", "t24"})
        self.assertEqual(set(self.mids(flags=["long"])), {"t3"})
        # fid != ''：图片/视频/文件（t4/t5/t6/t9/t10 里只有三张图/文件写了 fid）
        self.assertEqual(set(self.mids(flags=["media"])), {"t4", "t9", "t10"})

    def test_flags_and_kinds_combine(self):
        self.assertEqual(set(self.mids(kinds=["text"], flags=["long"])), {"t3"})

    # ── 文件扩展名 / 域名 ───────────────────────────────────
    def test_file_ext(self):
        self.assertEqual(set(self.mids(kinds=["file"], ext="pdf")), {"t9"})
        self.assertEqual(set(self.mids(ext="epub")), {"t10"})

    def test_domain(self):
        self.assertEqual(set(self.mids(kinds=["link"], domain="bilibili.com")), {"t11"})
        # 带 www. 的输入也能命中（入库时统一去掉了 www.）
        self.assertEqual(set(self.mids(domain="www.bilibili.com")), {"t11"})
        self.assertEqual(set(self.mids(domain="github.com")), {"t12"})
        # 红包虽然 link_host=weibo.com，但它是红包类型 → 不该出现在域名结果里
        self.assertEqual(set(self.mids(domain="weibo.com")), {"t27"})

    def test_platform(self):
        self.assertEqual(set(self.mids(platform="bilibili")), {"t11", "t25"})
        self.assertEqual(set(self.mids(platform="github")), {"t12"})
        self.assertEqual(set(self.mids(platform="wechat")), {"t13"})
        self.assertEqual(set(self.mids(platform="weibo")), {"t27"})

    def test_platform_excludes_redpacket(self):
        """选「来源链接平台=微博」不能把红包捞出来（红包有单独的类型筛选）。"""
        got = set(self.mids(platform="weibo"))
        self.assertNotIn("t26", got)
        self.assertEqual(got, {"t27"})

    def test_platform_paging_skips_redpacket(self):
        """首页里混着红包时要自动补取，不能因此少给结果。"""
        add("rpNew", media=13, ts=TS0 + 9000, text="收到红包消息，请在手机上查看",
            raw=json.dumps({"is_redenvelope": 1}),
            url_objects=link("https://weibo.com/1/Rp2"))
        add("cardNew", media=14, ts=TS0 + 8000,
            url_objects=link("https://weibo.com/1/Def"))
        wdb.get_conn().commit()
        got = [m["mid"] for m in store.search(GID, "", None, None, None, 1,
                                              "desc", None, None,
                                              filters={"platform": "weibo"})]
        self.assertEqual(got, ["cardNew"])

    def test_link_host_trigger(self):
        conn = wdb.get_conn()
        hosts = dict(conn.execute(
            "SELECT mid, link_host FROM messages WHERE mid IN ('t11','t12','t13','t1')"))
        self.assertEqual(hosts["t11"], "bilibili.com")
        self.assertEqual(hosts["t12"], "github.com")
        self.assertEqual(hosts["t13"], "mp.weixin.qq.com")
        self.assertEqual(hosts["t1"], "")

    def test_link_host_backfill(self):
        conn = wdb.get_conn()
        conn.execute("UPDATE messages SET link_host='' WHERE mid IN ('t11','t12')")
        conn.commit()
        wdb._backfill_link_hosts()
        hosts = dict(conn.execute(
            "SELECT mid, link_host FROM messages WHERE mid IN ('t11','t12')"))
        self.assertEqual(hosts, {"t11": "bilibili.com", "t12": "github.com"})

    def test_facets(self):
        d = store.search_facets(GID)
        exts = {x["ext"]: x["count"] for x in d["exts"]}
        self.assertEqual(exts["pdf"], 1)
        self.assertEqual(exts["epub"], 1)
        hosts = {x["host"]: x["count"] for x in d["domains"]}
        self.assertEqual(hosts["bilibili.com"], 1)
        self.assertEqual(hosts["github.com"], 1)
        self.assertEqual(hosts["mp.weixin.qq.com"], 1)

    # ── 时段 / 排除词 ───────────────────────────────────────
    def test_hours(self):
        add("h-night", ts=ts_at(0, 2), text="凌晨消息")
        add("h-morning", ts=ts_at(0, 9), text="上午消息")
        add("h-afternoon", ts=ts_at(0, 15), text="下午消息")
        add("h-evening", ts=ts_at(0, 21), text="晚上消息")
        wdb.get_conn().commit()
        for tok, want in (("night", "h-night"), ("morning", "h-morning"),
                          ("afternoon", "h-afternoon"), ("evening", "h-evening")):
            with self.subTest(token=tok):
                got = set(self.mids(hours=[tok]))
                self.assertIn(want, got)
                self.assertNotIn("h-night" if tok != "night" else "h-morning", got)

    def test_exclude(self):
        got = set(self.mids(kinds=["text"], exclude=["天气"]))
        self.assertNotIn("t1", got)
        self.assertIn("t2", got)
        self.assertEqual(set(self.mids(exclude=["分页"])), set(self.added) - {
            "p0", "p1", "p2", "p3", "p4"})

    # ── 组合 + 翻页 ─────────────────────────────────────────
    def test_empty_conditions_returns_nothing(self):
        self.assertEqual(store.search(GID, "", None, None, None), [])

    def test_pagination_with_filters(self):
        first = store.search(GID, "", None, None, None, 2, "asc", None, None,
                             filters={"exclude": ["分页"]})
        self.assertEqual(len(first), 2)
        last = first[-1]
        nxt = store.search(GID, "", None, None, None, 100, "asc",
                           last["ts"], last["id"], filters={"exclude": ["分页"]})
        # 游标必须向前走，且不重复
        self.assertTrue(all(m["ts"] > last["ts"] or
                            (m["ts"] == last["ts"] and m["id"] > last["id"]) for m in nxt))
        self.assertFalse({m["id"] for m in first} & {m["id"] for m in nxt})


    def test_platform_domain_skip_many_redpackets(self):
        """最新 300 条红包之后还有 3 条普通链接：不能只看前 6 批就返回空。"""
        gid = 990001
        conn = wdb.get_conn()
        rp_raw = json.dumps({"is_redenvelope": 1})
        for i in range(300):
            add("rpBulk%03d" % i, gid=gid, media=13, ts=TS0 + 200000 + i,
                text="收到红包消息，请在手机上查看", raw=rp_raw,
                url_objects=link("https://weibo.com/1/RpBulk"))
        for i in range(3):
            add("cardBulk%d" % i, gid=gid, media=14, ts=TS0 + 190000 + i,
                url_objects=link("https://weibo.com/1/Bulk%d" % i))
        conn.commit()
        for filters in ({"platform": "weibo"}, {"domain": "weibo.com"}):
            with self.subTest(filters=filters):
                got = store.search(gid, "", None, None, None, 50, "desc", None, None,
                                   filters=filters)
                self.assertEqual({m["mid"] for m in got},
                                 {"cardBulk0", "cardBulk1", "cardBulk2"})
                self.assertTrue(all(m["kind"] != "redpacket" for m in got))

    def test_platform_domain_paging_preserves_cursor(self):
        """跨红包补取后翻页仍按 (created_at,id) 走，不重复、不遗漏。"""
        gid = 990002
        conn = wdb.get_conn()
        rp_raw = json.dumps({"is_redenvelope": 1})
        for i in range(300):
            add("rpPage%03d" % i, gid=gid, media=13, ts=TS0 + 300000 + i,
                text="收到红包消息，请在手机上查看", raw=rp_raw,
                url_objects=link("https://weibo.com/1/RpPage"))
        for i in range(60):
            add("cardPage%02d" % i, gid=gid, media=14, ts=TS0 + 100000 + i * 10,
                url_objects=link("https://weibo.com/1/Page%02d" % i))
        conn.commit()
        seen, cursor = [], None
        for _ in range(6):
            page = store.search(gid, "", None, None, None, 20, "desc",
                                cursor[0] if cursor else None,
                                cursor[1] if cursor else None,
                                filters={"platform": "weibo"})
            if not page:
                break
            seen.extend(m["mid"] for m in page)
            last = page[-1]
            cursor = (last["ts"], last["id"])
        self.assertEqual(len(seen), 60)
        self.assertEqual(len(set(seen)), 60)
        self.assertEqual(set(seen), {"cardPage%02d" % i for i in range(60)})
        # 按时间倒序，且没有红包混入
        self.assertTrue(all(mid.startswith("cardPage") for mid in seen))

    def test_platform_domain_redpacket_variants_before_page(self):
        """50 条不同 raw 写法的红包 + 3 条普通微博链接：下拉和第一页都只能是 3。"""
        gid = 990005
        conn = wdb.get_conn()
        variants = (
            '{"is_redenvelope":1}',
            '{"info":{"is_redenvelope":"1"}}',
            '{"data":{"is_redenvelope":true}}',
        )
        for i in range(50):
            add("rpVar%02d" % i, gid=gid, media=13, ts=TS0 + 200000 + i,
                text="收到红包消息，请在手机上查看", raw=variants[i % len(variants)],
                url_objects=link("https://weibo.com/1/RpVar"))
        for i in range(3):
            add("cardVar%d" % i, gid=gid, media=14, ts=TS0 + 100000 + i,
                url_objects=link("https://weibo.com/1/Var%d" % i))
        conn.commit()

        facets = store.search_facets(gid)
        domains = {x["host"]: x["count"] for x in facets["domains"]}
        platforms = {x["key"]: x["count"] for x in facets["platforms"]}
        self.assertEqual(domains.get("weibo.com"), 3, domains)
        self.assertEqual(platforms.get("weibo"), 3, platforms)

        want = {"cardVar0", "cardVar1", "cardVar2"}
        for filters in ({"platform": "weibo"}, {"domain": "weibo.com"}):
            with self.subTest(filters=filters):
                got = store.search(gid, "", None, None, None, 50, "desc", None, None,
                                   filters=filters)
                self.assertEqual({m["mid"] for m in got}, want)
                self.assertEqual(len(got), 3)
                self.assertTrue(all(m["kind"] != "redpacket" for m in got))
                sql, params, _ = store._search_sql(
                    gid, "", None, None, None, 50, "desc", None, None, filters=filters)
                plan = [" ".join(str(x) for x in r) for r in
                        conn.execute("EXPLAIN QUERY PLAN " + sql, params).fetchall()]
                self.assertTrue(any("idx_msg_link_host" in p for p in plan), plan)

    def test_platform_domain_redpacket_variants_paging(self):
        """混合写法的红包跨页仍无重复、无遗漏。"""
        gid = 990006
        conn = wdb.get_conn()
        variants = (
            '{"is_redenvelope":1}',
            '{"info":{"is_redenvelope":"1"}}',
            '{"data":{"is_redenvelope":true}}',
        )
        for i in range(50):
            add("rpPageVar%02d" % i, gid=gid, media=13, ts=TS0 + 300000 + i,
                text="收到红包消息，请在手机上查看", raw=variants[i % len(variants)],
                url_objects=link("https://weibo.com/1/RpPageVar"))
        for i in range(60):
            add("cardPageVar%02d" % i, gid=gid, media=14, ts=TS0 + 100000 + i * 10,
                url_objects=link("https://weibo.com/1/PageVar%02d" % i))
        conn.commit()
        seen, cursor = [], None
        for _ in range(6):
            page = store.search(gid, "", None, None, None, 20, "desc",
                                cursor[0] if cursor else None,
                                cursor[1] if cursor else None,
                                filters={"platform": "weibo"})
            if not page:
                break
            seen.extend(m["mid"] for m in page)
            last = page[-1]
            cursor = (last["ts"], last["id"])
        self.assertEqual(len(seen), 60)
        self.assertEqual(len(set(seen)), 60)
        self.assertEqual(set(seen), {"cardPageVar%02d" % i for i in range(60)})

    def test_platform_domain_query_plan_uses_link_host_index(self):
        gid = 990003
        add("planLink", gid=gid, media=14, url_objects=link("https://weibo.com/1/Plan"))
        wdb.get_conn().commit()
        conn = wdb.get_conn()
        for filters in ({"platform": "weibo"}, {"domain": "weibo.com"}):
            with self.subTest(filters=filters):
                sql, params, _ = store._search_sql(
                    gid, "", None, None, None, 50, "desc", None, None, filters=filters)
                plan = [" ".join(str(x) for x in r) for r in
                        conn.execute("EXPLAIN QUERY PLAN " + sql, params).fetchall()]
                self.assertTrue(any("idx_msg_link_host" in p for p in plan), plan)

    def test_at_me_requires_full_mention_boundary(self):
        """@测试员 不能命中 @测试员二号；中文昵称、句末/标点、自己发的都要覆盖。"""
        gid = 990004
        own = 777
        conn = wdb.get_conn()
        cases = [
            ("at1", "@测试员 你好", 1, True),
            ("at2", "你好@测试员", 2, True),
            ("at3", "@测试员，继续", 3, True),
            ("at4", "@测试员。", 4, True),
            ("at5", "@测试员", 5, True),
            ("at6", "@测试员二号 你好", 6, False),
            ("at7", "@测试员A", 7, False),
            ("at8", "@测试员 自己发的", own, False),
            ("at9", "@测试员二号，", 9, False),
        ]
        for mid, text, sender, _ in cases:
            add(mid, gid=gid, text=text, sender=sender)
        conn.commit()
        got = {m["mid"] for m in store.search(
            gid, "", None, None, None, 50, "asc", None, None,
            filters={"flags": ["at_me"], "at_name": "测试员", "own_uid": own})}
        want = {mid for mid, _, _, ok in cases if ok}
        self.assertEqual(got, want)

    def test_send_time_filter_still_works(self):
        got = self.mids(kinds=["text"])
        self.assertTrue(got)
        early = store.search(GID, "", None, ts_at(0, 0), ts_at(0, 7), 100, "asc",
                             None, None, filters={"kinds": ["text"]})
        self.assertIn("t1", [m["mid"] for m in early])


if __name__ == "__main__":
    unittest.main()
