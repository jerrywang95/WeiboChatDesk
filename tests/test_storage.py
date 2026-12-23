# -*- coding: utf-8 -*-
import json
import os
import sys
import types
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from backend import settings, storage


class StoragePathTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.old_db = self.root / "old" / "weibo_im.db"
        self.old_db.parent.mkdir(parents=True, exist_ok=True)
        self.old_db.write_bytes(b"sqlite-old-archive")
        (self.root / "old" / "weibo_im.db-wal").write_bytes(b"wal-bytes")
        self.conf = self.root / "config.json"
        self.conf.write_text(json.dumps({
            "db_path": str(self.old_db), "watched_gids": [101],
        }, ensure_ascii=False), encoding="utf-8")
        self._env = {k: os.environ.get(k) for k in
                     ("WEIBOCHATDESK_CONFIG", "WEIBOCHATDESK_DB_PATH", "WEIBOCHATDESK_DEMO")}
        os.environ["WEIBOCHATDESK_CONFIG"] = str(self.conf)
        os.environ.pop("WEIBOCHATDESK_DB_PATH", None)
        os.environ.pop("WEIBOCHATDESK_DEMO", None)
        settings._config = None

    def tearDown(self):
        for k, v in self._env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        settings._config = None
        self.tmp.cleanup()

    def test_info_and_move_on_restart(self):
        info = storage.info()
        self.assertTrue(info["can_edit"])
        self.assertEqual(os.path.normcase(info["active_path"]), os.path.normcase(str(self.old_db)))
        self.assertFalse(info["pending_restart"])

        new_dir = self.root / "newplace"
        res = storage.save_path(str(new_dir) + os.sep)
        target = new_dir / "weibo_im.db"
        self.assertTrue(res["written"])
        self.assertTrue(res["pending_restart"])
        self.assertEqual(os.path.normcase(res["path"]), os.path.normcase(str(target)))
        data = json.loads(self.conf.read_text(encoding="utf-8"))
        self.assertEqual(os.path.normcase(data["db_path"]), os.path.normcase(str(target)))
        self.assertEqual(os.path.normcase(data["db_path_migrate_from"]),
                         os.path.normcase(str(self.old_db)))
        self.assertTrue(self.old_db.exists(), "保存时不应在运行中移动归档")

        storage.migrate_pending()
        self.assertTrue(target.is_file())
        self.assertEqual(target.read_bytes(), b"sqlite-old-archive")
        self.assertEqual((new_dir / "weibo_im.db-wal").read_bytes(), b"wal-bytes")
        self.assertFalse(self.old_db.exists())
        data2 = json.loads(self.conf.read_text(encoding="utf-8"))
        self.assertNotIn("db_path_migrate_from", data2)

        settings._config = None
        info2 = storage.info()
        self.assertFalse(info2["pending_restart"])
        self.assertEqual(os.path.normcase(info2["active_path"]), os.path.normcase(str(target)))

    def test_rejects_relative_and_existing(self):
        with self.assertRaises(storage.StorageError) as cm:
            storage.save_path("relative/weibo_im.db")
        self.assertEqual(cm.exception.code, "invalid_path")

        other = self.root / "exists.db"
        other.write_bytes(b"x")
        with self.assertRaises(storage.StorageError) as cm:
            storage.save_path(str(other))
        self.assertEqual(cm.exception.code, "target_exists")

    def test_env_override_locks_editing(self):
        os.environ["WEIBOCHATDESK_DB_PATH"] = str(self.root / "env.db")
        settings._config = None
        info = storage.info()
        self.assertFalse(info["can_edit"])
        with self.assertRaises(storage.StorageError) as cm:
            storage.save_path(str(self.root / "other.db"))
        self.assertEqual(cm.exception.code, "env_locked")

    def pick_folder(self, chosen):
        # The real implementation uses PowerShell on Windows and Tk elsewhere.
        # Keep both platform tests headless; never open a native dialog in CI.
        if os.name == "nt":
            def fake_run(args, env=None, **kw):
                if chosen:
                    Path(env["WCD_PICK_OUT"]).write_text(str(chosen), encoding="utf-8")
                return storage.subprocess.CompletedProcess(
                    args, 0, "OK\n" if chosen else "CANCEL\n", "")

            with unittest.mock.patch.object(storage.subprocess, "run", side_effect=fake_run) as run:
                result = storage.pick_directory(str(self.old_db))
            run.assert_called_once()
            return result

        tk = types.ModuleType("tkinter")
        filedialog = types.ModuleType("tkinter.filedialog")
        tk.Tk = unittest.mock.Mock()
        tk.filedialog = filedialog
        filedialog.askdirectory = unittest.mock.Mock(return_value=str(chosen) if chosen else "")
        with unittest.mock.patch.dict(sys.modules, {"tkinter": tk, "tkinter.filedialog": filedialog}):
            result = storage.pick_directory(str(self.old_db))
        filedialog.askdirectory.assert_called_once()
        tk.Tk.return_value.destroy.assert_called_once()
        return result

    def test_pick_folder_autofills_default_filename(self):
        chosen = self.root / "chosen-folder"
        chosen.mkdir()

        res = self.pick_folder(chosen)
        self.assertTrue(res["canceled"] is False)
        self.assertEqual(os.path.normcase(res["dir"]), os.path.normcase(str(chosen)))
        self.assertEqual(os.path.normcase(res["path"]),
                         os.path.normcase(str(chosen / "weibo_im.db")))

    def test_pick_folder_cancel(self):
        res = self.pick_folder(None)
        self.assertEqual(res, {"ok": True, "canceled": True, "dir": "", "path": ""})


if __name__ == "__main__":
    unittest.main()
