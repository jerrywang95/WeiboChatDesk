# -*- coding: utf-8 -*-
import datetime
import json
import os
import sqlite3
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from backend import ai_settings, aihelper, profile_ai, profiles, settings, store


class _Resp:
    def __init__(self, payload, status=200):
        self._payload = payload
        self.status_code = status

    def json(self):
        return self._payload


class AISettingsProfileAITest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.db = self.root / "weibo_im.db"
        self.pdir = self.root / "profiles"
        self.pdir.mkdir()
        conn = sqlite3.connect(self.db)
        conn.executescript("""
            CREATE TABLE groups(gid INTEGER PRIMARY KEY, name TEXT);
            CREATE TABLE messages(id INTEGER PRIMARY KEY, mid TEXT, gid INTEGER,
                sender_id INTEGER, sender_name TEXT, text TEXT,
                media_type INTEGER, msg_type INTEGER, created_at INTEGER);
            CREATE TABLE group_senders(gid INTEGER, sender_id INTEGER, name TEXT,
                cnt INTEGER, last_ts INTEGER, PRIMARY KEY(gid, sender_id));
        """)
        conn.execute("INSERT INTO groups VALUES(101,'测试群')")
        conn.execute("INSERT INTO group_senders VALUES(101,12345,'甲',3,1700000000000)")
        conn.execute("INSERT INTO group_senders VALUES(101,5394206608,'助手',99,1700000000000)")
        rows = [
            ("m1", 101, 12345, "甲", "「别人的原话」\n- - - - - - - - \n我的第一条回复", 0, 321, 1700000000000),
            ("m2", 101, 12345, "甲", "我的第二条发言", 0, 321, 1700000001000),
            ("m3", 101, 12345, "甲", "我的第三条发言", 0, 321, 1700000002000),
        ]
        conn.executemany(
            "INSERT INTO messages(mid,gid,sender_id,sender_name,text,media_type,msg_type,created_at) VALUES(?,?,?,?,?,?,?,?)",
            rows)
        conn.commit()
        conn.close()
        self.conf = self.root / "config.json"
        self.conf.write_text(json.dumps({
            "db_path": str(self.db),
            "watched_gids": [101],
            "profiles_dir": str(self.pdir),
            "ai": {"base_url": "https://api.deepseek.com/v1", "model": "deepseek-flash",
                   "api_key": "", "api_key_env": "DEEPSEEK_API_KEY", "max_tokens": 2000},
        }, ensure_ascii=False), encoding="utf-8")
        self.env = {k: os.environ.get(k) for k in
                    ("WEIBOCHATDESK_CONFIG", "WEIBOCHATDESK_DEMO", "DEEPSEEK_API_KEY", "TAVILY_API_KEY")}
        os.environ["WEIBOCHATDESK_CONFIG"] = str(self.conf)
        os.environ.pop("WEIBOCHATDESK_DEMO", None)
        os.environ.pop("DEEPSEEK_API_KEY", None)
        os.environ.pop("TAVILY_API_KEY", None)
        settings._config = None
        profiles.invalidate()
        store._GROUP_NAMES_CACHE.update({"t": 0, "data": None})

    def tearDown(self):
        for k, v in self.env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        settings._config = None
        profiles.invalidate()
        self.tmp.cleanup()

    def _enable_ai(self, **extra):
        body = {"api_key": "sk-test-1234567890", "base_url": "https://api.example.com/v1",
                "model": "test-model"}
        body.update(extra)
        return ai_settings.save_fields(body)

    def test_default_prompt_matches_desktop(self):
        p = Path(__file__).resolve().parent.parent / "desktop" / "core" / "src" / "service" / "profile_prompt.txt"
        self.assertTrue(p.is_file())
        self.assertEqual(p.read_text(encoding="utf-8").strip(), ai_settings.DEFAULT_PROFILE_PROMPT.strip())

    def test_info_masks_key_and_save_applies_immediately(self):
        info = ai_settings.info()
        self.assertFalse(info["configured"])
        self.assertEqual(info["api_key_source"], "none")
        self.assertEqual(info["profile_prompt"], ai_settings.DEFAULT_PROFILE_PROMPT)
        self.assertTrue(info["profile_prompt_is_default"])
        res = self._enable_ai()
        self.assertTrue(res["saved"])
        self.assertTrue(res["configured"])
        self.assertEqual(res["api_key_hint"], "sk-…7890")
        self.assertEqual(res["api_key_source"], "config")
        self.assertNotIn("sk-test-1234567890", json.dumps(res, ensure_ascii=False))
        self.assertNotIn("sk-test-1234567890", str(ai_settings.info()))
        data = json.loads(self.conf.read_text(encoding="utf-8"))
        self.assertEqual(data["ai"]["api_key"], "sk-test-1234567890")
        self.assertTrue(aihelper.ai_config()["configured"], "保存后立即生效，无需重启")

    def test_stale_revision_conflict(self):
        self._enable_ai()
        rev = ai_settings.info()["revision"]
        self._enable_ai(model="other-model")
        with self.assertRaises(ai_settings.AISettingsError) as cm:
            ai_settings.save_fields({"model": "stale"}, base_revision=rev)
        self.assertEqual(cm.exception.code, "conflict")
        self.assertEqual(cm.exception.status, 409)

    def test_validation_and_clear_key(self):
        self._enable_ai()
        with self.assertRaises(ai_settings.AISettingsError):
            ai_settings.save_fields({"base_url": "ftp://bad"})
        with self.assertRaises(ai_settings.AISettingsError):
            ai_settings.save_fields({"api_key": "sk bad key"})
        with self.assertRaises(ai_settings.AISettingsError):
            ai_settings.save_fields({"profile_prompt": "   "})
        res = ai_settings.save_fields({"clear_api_key": True})
        self.assertFalse(res["api_key_configured"])
        self.assertFalse(res["configured"])
        self.assertEqual(json.loads(self.conf.read_text(encoding="utf-8"))["ai"]["api_key"], "")

    def test_prompt_save_and_reset(self):
        self._enable_ai()
        res = ai_settings.save_fields({"profile_prompt": "我的自定义提示词"})
        self.assertEqual(res["profile_prompt"], "我的自定义提示词")
        self.assertFalse(res["profile_prompt_is_default"])
        self.assertEqual(json.loads(self.conf.read_text(encoding="utf-8"))["ai"]["profile_prompt"], "我的自定义提示词")
        res2 = ai_settings.save_fields({"reset_profile_prompt": True})
        self.assertEqual(res2["profile_prompt"], ai_settings.DEFAULT_PROFILE_PROMPT)
        self.assertTrue(res2["profile_prompt_is_default"])
        self.assertNotIn("profile_prompt", json.loads(self.conf.read_text(encoding="utf-8"))["ai"])

    def test_candidates_include_profiles_and_active_and_skip_system(self):
        (self.pdir / "12345.md").write_text(
            "# 甲（uid=12345）\n\n> 创建于 2026-01-01 ｜ 最后更新：2026-06-01 ｜ 累计消息：3 ｜ 持续更新中\n\n"
            "**简介**：老成员。\n\n## 档案卡\n- 坐标：北京\n", encoding="utf-8")
        data = profile_ai.candidates()
        uids = [x["uid"] for x in data["items"]]
        self.assertIn("12345", uids)
        self.assertNotIn("5394206608", uids)
        item = next(x for x in data["items"] if x["uid"] == "12345")
        self.assertTrue(item["has_profile"])
        self.assertEqual(item["total"], 3)
        self.assertEqual(item["groups"][0]["name"], "测试群")
        self.assertTrue(data["profiles_dir_exists"])

    def test_update_profile_uses_prompt_and_strips_quotes_and_backs_up(self):
        self._enable_ai()
        content = (
            "```markdown\n# 甲（uid=12345）\n\n> 创建于 2019-01-01 ｜ 最后更新：2019-01-01 ｜ 累计消息：1\n\n"
            "**简介**：测试成员。\n\n## 档案卡\n- 坐标：北京\n- 职业：工程师\n\n"
            "## 经典台词\n- 「我的第一条回复」\n```")
        with unittest.mock.patch.object(profile_ai.aihelper, "_post_ai", return_value=_Resp(
                {"choices": [{"message": {"content": content}}]})) as mock_post:
            out = profile_ai.update_profile("12345", "自定义提示词")
        self.assertTrue(out["ok"])
        self.assertEqual(out["name"], "甲")
        body = mock_post.call_args.args[1]
        self.assertEqual(body["messages"][0]["content"], "自定义提示词")
        material = body["messages"][1]["content"]
        self.assertIn("我的第一条回复", material)
        self.assertNotIn("别人的原话", material, "引用段不能当成本人发言素材")
        self.assertIn("累计消息：3", material)
        self.assertGreaterEqual(body["max_tokens"], 4096)
        saved = (self.pdir / "12345.md").read_text(encoding="utf-8")
        self.assertTrue(saved.startswith("# 甲（uid=12345）"))
        self.assertIn("创建于 %d-" % datetime.date.today().year, saved)
        self.assertIn("累计消息：3", saved)
        self.assertIn("## 档案卡", saved)
        # 第二次更新：保留创建日期、备份旧版
        content2 = content.replace("测试成员。", "更新后的简介。").replace("2019-01-01", "2019-01-01")
        with unittest.mock.patch.object(profile_ai.aihelper, "_post_ai", return_value=_Resp(
                {"choices": [{"message": {"content": content2}}]})):
            out2 = profile_ai.update_profile("12345")
        self.assertTrue(out2["backup"].startswith("12345-"))
        self.assertTrue((self.pdir / "_backups" / out2["backup"]).is_file())
        self.assertIn("更新后的简介。", (self.pdir / "12345.md").read_text(encoding="utf-8"))
        self.assertNotEqual(saved, (self.pdir / "12345.md").read_text(encoding="utf-8"))
        # index.json 同步
        idx = {"12345": {"name": "甲", "last_update": "2020-01-01", "total_msgs": 1, "last_log": "旧"}}
        (self.pdir / "index.json").write_text(json.dumps(idx, ensure_ascii=False), encoding="utf-8")
        with unittest.mock.patch.object(profile_ai.aihelper, "_post_ai", return_value=_Resp(
                {"choices": [{"message": {"content": content2}}]})):
            profile_ai.update_profile("12345")
        new_idx = json.loads((self.pdir / "index.json").read_text(encoding="utf-8"))
        self.assertEqual(new_idx["12345"]["total_msgs"], 3)
        self.assertEqual(new_idx["12345"]["last_log"], "旧")

    def test_update_errors_and_does_not_overwrite(self):
        old = "# 旧档案（uid=12345）\n\n**简介**：保留我。\n\n## 档案卡\n- 坐标：上海\n"
        (self.pdir / "12345.md").write_text(old, encoding="utf-8")
        with self.assertRaises(profile_ai.ProfileAIError) as cm:
            profile_ai.update_profile("12345")
        self.assertEqual(cm.exception.code, "ai_not_configured")
        self.assertEqual((self.pdir / "12345.md").read_text(encoding="utf-8"), old)
        self._enable_ai()
        with unittest.mock.patch.object(profile_ai.aihelper, "_post_ai", return_value=_Resp(
                {"choices": [{"message": {"content": "这不是档案格式"}}]})):
            with self.assertRaises(profile_ai.ProfileAIError) as cm2:
                profile_ai.update_profile("12345")
        self.assertEqual(cm2.exception.code, "bad_output")
        self.assertEqual((self.pdir / "12345.md").read_text(encoding="utf-8"), old)
        import requests
        resp = requests.Response()
        resp.status_code = 401
        err = requests.exceptions.HTTPError("401", response=resp)
        with unittest.mock.patch.object(profile_ai.aihelper, "_post_ai", side_effect=err):
            with self.assertRaises(profile_ai.ProfileAIError) as cm3:
                profile_ai.update_profile("12345")
        self.assertIn("鉴权失败", str(cm3.exception))
        self.assertEqual((self.pdir / "12345.md").read_text(encoding="utf-8"), old)

    def test_demo_mode_refuses_editing(self):
        os.environ["WEIBOCHATDESK_DEMO"] = "1"
        settings._config = None
        with self.assertRaises(ai_settings.AISettingsError) as cm:
            ai_settings.save_fields({"api_key": "sk-test-1234567890"})
        self.assertEqual(cm.exception.code, "demo")
        with self.assertRaises(profile_ai.ProfileAIError) as cm2:
            profile_ai.update_profile("12345")
        self.assertEqual(cm2.exception.code, "demo")


if __name__ == "__main__":
    unittest.main()
