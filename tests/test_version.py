# -*- coding: utf-8 -*-
"""版本号解析与比较：发布标签 → 可比较键，开发版不参与升级。"""
from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from . import _env  # noqa: F401  (准备好隔离环境)

from backend import version


class VersionParseTest(unittest.TestCase):
    def test_accepts_release_and_v_prefix(self):
        self.assertEqual(version.parse("v0.2.0"), version.parse("0.2.0"))
        self.assertEqual(version.parse("1.10.3"), version.parse("v1.10.3"))

    def test_rejects_garbage(self):
        for bad in ("", None, "v0.2", "0.2.0.1", "release-1", "v0.2.0+build"):
            self.assertIsNone(version.parse(bad), bad)

    def test_release_beats_prerelease(self):
        self.assertEqual(version.compare("0.3.0", "0.3.0-beta.1"), 1)
        self.assertEqual(version.compare("0.3.0-beta.2", "0.3.0-beta.1"), 1)
        self.assertEqual(version.compare("0.2.0", "0.3.0"), -1)
        self.assertEqual(version.compare("v0.2.0", "0.2.0"), 0)

    def test_unknown_side_makes_comparison_unknown(self):
        self.assertIsNone(version.compare("0.3.0", "dev"))

    def test_normalize_strips_v(self):
        self.assertEqual(version.normalize("v0.2.0"), "0.2.0")
        self.assertEqual(version.normalize(" 0.2.0 "), "0.2.0")
        self.assertEqual(version.normalize(None), "")


class VersionInfoTest(unittest.TestCase):
    def test_reads_release_stamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "version.json").write_text(json.dumps({
                "version": "0.2.0", "tag": "v0.2.0", "commit": "daea693" + "0" * 33,
                "built_at": "2026-12-05T12:00:00", "source": "release"}), encoding="utf-8")
            info = version.info(tmp)
            self.assertEqual(info["version"], "0.2.0")
            self.assertEqual(info["tag"], "v0.2.0")
            self.assertEqual(info["source"], "release")
            self.assertTrue(info["commit"].startswith("daea693"))

    def test_missing_file_is_dev(self):
        with tempfile.TemporaryDirectory() as tmp:
            info = version.info(tmp)
            self.assertEqual(info["version"], version.DEV_VERSION)
            self.assertEqual(info["source"], "dev")
            self.assertEqual(info["commit"], "")

    def test_broken_file_is_dev(self):
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "version.json").write_text("{not json", encoding="utf-8")
            self.assertEqual(version.info(tmp)["version"], version.DEV_VERSION)


if __name__ == "__main__":
    unittest.main()
