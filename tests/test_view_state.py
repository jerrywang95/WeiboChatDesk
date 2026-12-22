# -*- coding: utf-8 -*-
"""阅读位置服务端文件（Python 版与桌面 Rust 版同口径）回归。"""
from __future__ import annotations

import json
import unittest
from pathlib import Path

from . import _env
import backend.main as main_mod


class ViewStateTest(unittest.TestCase):
    def test_roundtrip_posmap_and_last_view(self):
        _env.fresh_db()
        posmap = {
            "1234567890123456": {"mid": "9001", "top": -12, "scrollTop": 3456,
                                 "atBottom": False, "ts": 1797600000000},
            "merge:123,456": {"mid": "9002", "top": 0, "atBottom": False,
                              "ts": 1797600000001, "gids": [123, 456]},
        }
        main_mod._view_state_write(posmap, "merge", 1797600000123)
        got = main_mod._view_state_read()
        self.assertEqual(got.get("v"), 1)
        self.assertEqual(got.get("posmap"), posmap)
        self.assertEqual(got.get("last"), "merge")
        self.assertEqual(got.get("last_ts"), 1797600000123)
        p = main_mod._view_state_path()
        self.assertTrue(p.exists())
        self.assertEqual(p.parent, Path(main_mod.CFG["db_path"]).parent)

    def test_bad_input_rejected(self):
        with self.assertRaises(ValueError):
            main_mod._view_state_write("not-a-dict")  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            main_mod._view_state_write({str(i): {} for i in range(201)})

    def test_missing_or_corrupt_file_reads_empty(self):
        _env.fresh_db()
        p = main_mod._view_state_path()
        try:
            p.unlink()
        except FileNotFoundError:
            pass
        self.assertEqual(main_mod._view_state_read(), {})
        p.write_text("{broken", encoding="utf-8")
        self.assertEqual(main_mod._view_state_read(), {})
        p.write_text(json.dumps(["not", "a", "map"]), encoding="utf-8")
        self.assertEqual(main_mod._view_state_read(), {})


if __name__ == "__main__":
    unittest.main()
