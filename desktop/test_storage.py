import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch

from desktop import storage


class StorageTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.base = root / "default"
        self.install = root / "程序 安装"
        self.dest = root / "群聊 数据"
        self.files = ["account-123/messages.db", "account-234/config.json",
                      "login-webview/state", "offline/preview/messages.db", "preview/media/image"]
        for name in self.files:
            path = self.base / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(name.encode())

    def test_round_trip_and_purge(self):
        for dest in (self.base, self.dest, self.dest, self.base):
            storage.configure(self.base, self.install, dest)
            self.assertEqual(storage.current(self.base)[0], dest)
            for name in self.files:
                self.assertEqual((dest/name).read_bytes(), name.encode())
        other = self.base / "keep.txt"
        other.write_text("keep")
        with self.assertRaises(ValueError):
            storage.purge(self.base, self.dest)
        storage.purge(self.base, self.base)
        self.assertTrue(other.is_file())
        self.assertFalse((self.base/self.files[0]).exists())
        self.assertEqual(len(list(self.base.glob("WeiboChatDesk-backup-*/account-123/messages.db"))), 1)

    def test_refuse_mixed_or_nested(self):
        self.dest.mkdir()
        (self.dest/"unrelated.txt").touch()
        for dest in (self.dest, self.install, self.base / "child", self.install/"sub", self.base.parent):
            with self.assertRaises(ValueError):
                storage.configure(self.base, self.install, dest)
        self.assertTrue((self.dest/"unrelated.txt").exists())

    def test_copy_failure_preserves_original(self):
        with patch.object(storage, "verified_copy", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                storage.configure(self.base, self.install, self.dest)
        self.assertEqual(storage.current(self.base), (self.base, None))
        self.assertTrue((self.base/self.files[0]).exists())

    def test_commit_failure_rolls_back(self):
        storage.configure(self.base, self.install, self.base)
        with patch.object(Path, "replace", side_effect=OSError("read only")):
            with self.assertRaises(OSError):
                storage.configure(self.base, self.install, self.dest)
        self.assertEqual(storage.current(self.base)[0], self.base)
        for name in self.files:
            self.assertTrue((self.base/name).is_file())
        self.assertFalse(any(self.dest.iterdir()))

    def test_tampered_marker(self):
        storage.configure(self.base, self.install, self.dest)
        (self.dest/storage.MARK).write_text("wrong")
        with self.assertRaises(ValueError):
            storage.purge(self.base, self.dest)
        self.assertTrue((self.dest/self.files[0]).is_file())
