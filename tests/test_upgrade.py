# -*- coding: utf-8 -*-
"""升级助手：校验、备份、替换、保留用户数据、失败回滚。

全部在临时目录里用虚构数据完成；不读取、不改动真实的 config.json / 聊天库。
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

from . import _env  # noqa: F401
from .test_release import _fake_git

from scripts import make_release as mr
from scripts import upgrade

CHECK_OK = "import sys\nsys.exit(0)\n"
CHECK_FAIL = "import sys\nsys.exit(2)\n"

NEW_FILES = {
    "backend/main.py": "# new main\n",
    "weibo_im/__init__.py": "\n",
    "config.example.json": "{}\n",
    "start.bat": "@echo off\n",
    "start.command": "#!/bin/bash\n",
    "scripts/check_ready.py": CHECK_OK,
    "scripts/upgrade.py": "# new upgrade\n",
    "upgrade.bat": "@echo off\n",
    "upgrade.command": "#!/bin/bash\n",
    "README.md": "# new\n",
}

OLD_FILES = {
    "backend/main.py": "# old main\n",
    "weibo_im/__init__.py": "\n",
    "config.example.json": "{}\n",
    "start.bat": "@echo off\n",
    "start.command": "#!/bin/bash\n",
    "scripts/check_ready.py": CHECK_OK,
}


def write_package(root: Path, version="0.3.0", files=None, commit="b" * 40) -> Path:
    """按 make_release 的格式造一个新版分享包（含 version.json 与清单）。"""
    root = Path(root)
    files = dict(files if files is not None else NEW_FILES)
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="")
    version_data = {"version": version, "tag": "v" + version, "commit": commit,
                    "built_at": "2026-12-06T00:00:00", "source": "release"}
    (root / "version.json").write_text(
        json.dumps(version_data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    entries = dict(files)
    entries["version.json"] = (root / "version.json").read_text(encoding="utf-8")
    manifest = {
        "format": 1, "version": version, "tag": "v" + version, "commit": commit,
        "files": {},
    }
    for rel in sorted(entries):
        path = root / rel
        data = path.read_bytes()
        manifest["files"][rel] = {"size": len(data),
                                  "sha256": upgrade.sha256_file(path)}
    (root / "upgrade-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return root


def make_install(root: Path, version=None, legacy_commit=None, config=None,
                 files=None) -> Path:
    """造一个旧版安装目录：程序文件 + 可选版本戳 + 用户数据。"""
    root = Path(root)
    files = dict(files if files is not None else OLD_FILES)
    for rel, text in files.items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8", newline="")
    if version:
        (root / "version.json").write_text(json.dumps({
            "version": version, "tag": "v" + version, "commit": "a" * 40,
            "built_at": "2026-12-05T00:00:00", "source": "release"}), encoding="utf-8")
    if legacy_commit:
        (root / "RELEASE.txt").write_text(
            f"WeiboChatDesk 分享包\n源码提交：{legacy_commit}\n短提交：{legacy_commit[:7]}\n",
            encoding="utf-8")
    if config is not None:
        (root / "config.json").write_text(json.dumps(config, ensure_ascii=False),
                                          encoding="utf-8")
    return root


def free_port() -> int:
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class UpgradeSuccessTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        base = Path(self.tmp.name)
        self.base = base
        self.old = make_install(base / "old", version="0.2.0")
        self.pkg = write_package(base / "new", "0.3.0")

    def _install_with_data(self):
        old = self.old
        # 用户数据：配置、库、画像，以及配置指向的外部数据库/媒体/Cookie
        self.external = Path(self.tmp.name) / "external"
        (self.external / "media").mkdir(parents=True)
        (self.external / "weibo_im.db").write_text("real-db", encoding="utf-8")
        (self.external / "media" / "pic.jpg").write_text("img", encoding="utf-8")
        (self.external / "cookie.env").write_text("WEIBO_COOKIE=SUB=abc\n", encoding="utf-8")
        cfg = {
            "db_path": str(self.external / "weibo_im.db"),
            "media_root": str(self.external / "media"),
            "cookie_env_path": str(self.external / "cookie.env"),
            "watched_gids": [1001], "port": free_port(),
            "send_enabled": False,
        }
        (old / "config.json").write_text(json.dumps(cfg), encoding="utf-8")
        (old / "data").mkdir()
        (old / "data" / "weibo_im.db").write_text("local-db", encoding="utf-8")
        (old / "profiles").mkdir()
        (old / "profiles" / "1.md").write_text("群友画像", encoding="utf-8")
        return cfg

    def test_upgrade_replaces_program_and_keeps_user_data(self):
        cfg = self._install_with_data()
        result = upgrade.run_upgrade(self.old, self.pkg, yes=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["from_version"], "0.2.0")
        self.assertEqual(result["to_version"], "0.3.0")

        self.assertEqual((self.old / "backend/main.py").read_text(encoding="utf-8"),
                         "# new main\n")
        stamp = json.loads((self.old / "version.json").read_text(encoding="utf-8"))
        self.assertEqual(stamp["version"], "0.3.0")
        self.assertTrue((self.old / "upgrade-manifest.json").is_file())
        self.assertTrue((self.old / "README.md").is_file())

        # 配置原样：明确 false 的发送设置不能被升级打开
        after = json.loads((self.old / "config.json").read_text(encoding="utf-8"))
        self.assertEqual(after, cfg)
        self.assertFalse(after["send_enabled"])
        # 用户数据与外部文件一个字节都不变
        self.assertEqual((self.old / "data/weibo_im.db").read_text(encoding="utf-8"), "local-db")
        self.assertEqual((self.old / "profiles/1.md").read_text(encoding="utf-8"), "群友画像")
        self.assertEqual((self.external / "weibo_im.db").read_text(encoding="utf-8"), "real-db")
        self.assertEqual((self.external / "cookie.env").read_text(encoding="utf-8"),
                         "WEIBO_COOKIE=SUB=abc\n")
        self.assertEqual((self.external / "media/pic.jpg").read_text(encoding="utf-8"), "img")

        backup = Path(result["backup"])
        self.assertTrue(backup.is_dir())
        self.assertEqual((backup / "files/backend/main.py").read_text(encoding="utf-8"),
                         "# old main\n")
        self.assertTrue((backup / "config.json").is_file())

    def test_legacy_v020_without_send_key_keeps_old_default_true(self):
        old = make_install(self.base / "legacy20", config={
            "db_path": "x.db", "watched_gids": [1], "port": free_port()},
            legacy_commit="daea693eae3ab74caed5fe1ea3d5cd5df522122f")
        self.assertEqual(upgrade.read_install_version(old), "0.2.0")
        result = upgrade.run_upgrade(old, write_package(self.base / "new20", "0.3.0"), yes=True)
        self.assertTrue(result["ok"], result)
        after = json.loads((old / "config.json").read_text(encoding="utf-8"))
        self.assertIs(after["send_enabled"], True)

    def test_legacy_v010_without_send_key_stays_off(self):
        old = make_install(self.base / "legacy10", config={
            "db_path": "x.db", "watched_gids": [1], "port": free_port()},
            legacy_commit="78e4e13c44dfe69c3a9817f268869df6d64c6a3c")
        self.assertEqual(upgrade.read_install_version(old), "0.1.0")
        result = upgrade.run_upgrade(old, write_package(self.base / "new10", "0.3.0"), yes=True)
        self.assertTrue(result["ok"], result)
        after = json.loads((old / "config.json").read_text(encoding="utf-8"))
        self.assertIs(after["send_enabled"], False)

    def test_manifest_generated_by_make_release_verifies(self):
        tree = sorted(mr.REQUIRED)
        with mock.patch.object(mr, "_git", _fake_git(tree)), \
                mock.patch.object(mr, "OUT_DIR", Path(self.tmp.name)):
            zip_path = mr.build("HEAD", "0.3.0", verify=False)
        out = Path(self.tmp.name) / "unzipped"
        with zipfile.ZipFile(zip_path) as z:
            z.extractall(out)
            root = out / mr.ZIP_ROOT
            command = z.getinfo(mr.ZIP_ROOT + "/upgrade.command")
            self.assertTrue(command.external_attr >> 16 & 0o111, "upgrade.command  must be executable")
            self.assertNotIn(b"\r", z.read(mr.ZIP_ROOT + "/upgrade.command"))
        manifest = upgrade.load_manifest(root)
        self.assertEqual(manifest["version"], "0.3.0")
        self.assertEqual(upgrade.verify_package(root, manifest), [])
        self.assertIn("upgrade.bat", manifest["files"])
        self.assertIn("scripts/upgrade.py", manifest["files"])
        self.assertNotIn("upgrade-manifest.json", manifest["files"])


class UpgradeRefusalTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.old = make_install(self.base / "old", version="0.2.0")
        self.pkg = write_package(self.base / "new", "0.3.0")

    def test_source_repo_is_refused(self):
        (self.old / ".git").mkdir()
        before = (self.old / "backend/main.py").read_text(encoding="utf-8")
        with self.assertRaises(upgrade.UpgradeError):
            upgrade.run_upgrade(self.old, self.pkg, yes=True)
        self.assertEqual((self.old / "backend/main.py").read_text(encoding="utf-8"), before)
        self.assertFalse((self.old / "upgrade-manifest.json").exists())

    def test_unrelated_directory_is_refused(self):
        other = self.base / "random"
        other.mkdir()
        with self.assertRaises(upgrade.UpgradeError):
            upgrade.run_upgrade(other, self.pkg, yes=True)

    def test_tampered_package_is_refused_before_writing(self):
        target = self.pkg / "backend/main.py"
        target.write_text("# tampered\n", encoding="utf-8")
        before = (self.old / "backend/main.py").read_text(encoding="utf-8")
        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.run_upgrade(self.old, self.pkg, yes=True)
        self.assertIn("校验失败", str(cm.exception))
        self.assertEqual((self.old / "backend/main.py").read_text(encoding="utf-8"), before)

    def test_same_version_is_refused(self):
        pkg = write_package(self.base / "same", "0.2.0", commit="a" * 40)
        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.run_upgrade(self.old, pkg, yes=True)
        self.assertIn("不需要升级", str(cm.exception))

    def test_running_service_is_refused(self):
        srv = socket.socket()
        srv.bind(("127.0.0.1", 0))
        srv.listen(1)
        self.addCleanup(srv.close)
        port = srv.getsockname()[1]
        (self.old / "config.json").write_text(json.dumps({
            "db_path": "x", "watched_gids": [1], "port": port}), encoding="utf-8")
        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.run_upgrade(self.old, self.pkg, yes=True)
        self.assertIn("仍在运行", str(cm.exception))

    def test_missing_manifest_is_refused(self):
        empty = self.base / "empty-pkg"
        empty.mkdir()
        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.load_manifest(empty)
        self.assertIn("upgrade-manifest.json", str(cm.exception))


class UpgradeRollbackTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.port = free_port()
        self.cfg = {"db_path": "x.db", "watched_gids": [1], "port": self.port}

    def test_selfcheck_failure_restores_program_and_config(self):
        old = make_install(self.base / "old", version="0.2.0", config=self.cfg)
        files = dict(NEW_FILES)
        files["scripts/check_ready.py"] = CHECK_FAIL
        pkg = write_package(self.base / "new", "0.3.0", files=files)
        before_cfg = (old / "config.json").read_bytes()

        result = upgrade.run_upgrade(old, pkg, yes=True)
        self.assertFalse(result["ok"])
        self.assertTrue(result["rolled_back"], result)
        self.assertIn("自检", result["error"])
        self.assertEqual((old / "backend/main.py").read_text(encoding="utf-8"), "# old main\n")
        self.assertEqual((old / "config.json").read_bytes(), before_cfg)
        self.assertEqual(upgrade.read_install_version(old), "0.2.0")
        self.assertFalse((old / ".upgrade-pending.json").exists())

    def test_write_failure_midway_rolls_back(self):
        old = make_install(self.base / "old", version="0.2.0")
        pkg = write_package(self.base / "new", "0.3.0")
        calls = {"n": 0}

        def flaky(src, dst):
            calls["n"] += 1
            if calls["n"] == 3:
                raise OSError("disk full")
            upgrade._copy_atomic(src, dst)

        result = upgrade.apply_upgrade(old, pkg, run_check=False, writer=flaky)
        self.assertFalse(result["ok"])
        self.assertTrue(result["rolled_back"])
        self.assertIn("disk full", result["error"])
        self.assertEqual((old / "backend/main.py").read_text(encoding="utf-8"), "# old main\n")
        self.assertEqual(upgrade.read_install_version(old), "0.2.0")

    def test_pending_upgrade_is_recovered(self):
        old = make_install(self.base / "old", version="0.2.0")
        (old / "backend/main.py").write_text("# half new\n", encoding="utf-8")
        backup = old / ".upgrade-backup-20261206-000000"
        (backup / "files/backend").mkdir(parents=True)
        (backup / "files/backend/main.py").write_text("# old main\n", encoding="utf-8")
        (backup / "state.json").write_text(json.dumps({
            "files": {"backend/main.py": {"existed": True}},
            "deleted": [], "config_existed": False}), encoding="utf-8")
        (old / ".upgrade-pending.json").write_text(json.dumps({
            "backup": backup.name, "to_version": "0.3.0"}), encoding="utf-8")

        result = upgrade.recover_pending(old)
        self.assertTrue(result and result["rolled_back"])
        self.assertEqual((old / "backend/main.py").read_text(encoding="utf-8"), "# old main\n")
        self.assertFalse((old / ".upgrade-pending.json").exists())


class UpgradeEntryFilesTest(unittest.TestCase):
    def test_entries_exist_and_are_packaged(self):
        root = mr.ROOT
        self.assertTrue((root / "upgrade.bat").is_file())
        self.assertTrue((root / "upgrade.command").is_file())
        self.assertIn("upgrade.bat", mr.INCLUDE_FILES)
        self.assertIn("upgrade.command", mr.INCLUDE_FILES)
        self.assertIn("scripts/upgrade.py", mr.REQUIRED)
        # 入口文件必须能被清单放行（不被敏感规则误伤）
        self.assertTrue(mr._allowed("upgrade.bat"))
        self.assertTrue(mr._allowed("upgrade.command"))
        self.assertFalse(mr._is_sensitive("upgrade.bat"))
        self.assertFalse(mr._is_sensitive("upgrade.command"))


def _dir_link(link: Path, target: Path) -> bool:
    """尽力创建目录链接：先试 symlink，Windows 回落到目录联接（mklink /J）。"""
    try:
        os.symlink(target, link, target_is_directory=True)
        return True
    except OSError:
        pass
    if os.name == "nt":
        r = subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(target)],
                           capture_output=True, text=True)
        return r.returncode == 0
    return False


class UpgradePermissionsTest(unittest.TestCase):
    def test_command_and_shell_always_get_exec_bits(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            for name in ("start.command", "setup.command", "demo.command",
                         "upgrade.command", "scripts/launch_macos.sh"):
                src = base / "src" / name
                src.parent.mkdir(parents=True, exist_ok=True)
                src.write_text("#!/bin/bash\n", encoding="utf-8")
                dst = base / "dst" / name
                mode = upgrade._target_mode(src, dst)
                self.assertEqual(mode & 0o111, 0o111, f"{name} 必须可执行，实际 {oct(mode)}")
            py_src = base / "src" / "backend" / "main.py"
            py_src.parent.mkdir(parents=True, exist_ok=True)
            py_src.write_text("x\n", encoding="utf-8")
            self.assertEqual(upgrade._target_mode(py_src, base / "dst" / "backend/main.py") & 0o111, 0,
                             "普通 .py 不应该被强行加执行位")

    def test_copy_atomic_applies_mode_before_replace(self):
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "start.command"
            src.write_text("#!/bin/bash\n", encoding="utf-8")
            dst = Path(tmp) / "out" / "start.command"
            dst.parent.mkdir()
            with mock.patch.object(upgrade.os, "chmod") as chmod:
                upgrade._copy_atomic(src, dst)
            self.assertTrue(chmod.called, "替换前必须设置权限")
            self.assertEqual(chmod.call_args.args[1] & 0o111, 0o111)

    def test_rollback_restores_recorded_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            old = make_install(Path(tmp) / "old", version="0.2.0")
            backup = old / ".upgrade-backup-20261206-000000"
            (backup / "files/backend").mkdir(parents=True)
            (backup / "files/backend/main.py").write_text("# old main\n", encoding="utf-8")
            state = {"files": {"backend/main.py": {"existed": True, "mode": "0o700"}},
                     "config_existed": False}
            with mock.patch.object(upgrade.os, "chmod") as chmod:
                upgrade.rollback(old, backup, state, "测试")
            self.assertTrue(any(c.args[1] == 0o700 for c in chmod.call_args_list),
                            chmod.call_args_list)


class UpgradeInterruptTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def test_ctrl_c_midway_rolls_back_to_old_version(self):
        old = make_install(self.base / "old", version="0.2.0")
        pkg = write_package(self.base / "new", "0.3.0")
        calls = {"n": 0}

        def interrupt(src, dst):
            calls["n"] += 1
            if calls["n"] == 4:
                raise KeyboardInterrupt()
            upgrade._copy_atomic(src, dst)

        result = upgrade.apply_upgrade(old, pkg, run_check=False, writer=interrupt)
        self.assertFalse(result["ok"])
        self.assertTrue(result.get("interrupted"), result)
        self.assertIn("用户中断", result["error"])
        self.assertEqual((old / "backend/main.py").read_text(encoding="utf-8"), "# old main\n")
        self.assertEqual(upgrade.read_install_version(old), "0.2.0")
        self.assertFalse((old / ".upgrade-pending.json").exists())

    def test_ctrl_c_during_selfcheck_also_rolls_back(self):
        old = make_install(self.base / "old2", version="0.2.0")
        pkg = write_package(self.base / "new2", "0.3.0")

        def interrupted_checker(install):
            raise KeyboardInterrupt()

        result = upgrade.apply_upgrade(old, pkg, checker=interrupted_checker)
        self.assertFalse(result["ok"])
        self.assertTrue(result.get("interrupted"))
        self.assertEqual(upgrade.read_install_version(old), "0.2.0")


class UpgradeRecoveryRecordTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def _pending_install(self) -> Path:
        old = make_install(self.base / "old", version="0.2.0")
        backup = old / ".upgrade-backup-20261206-000000"
        (backup / "files/backend").mkdir(parents=True)
        (backup / "files/backend/main.py").write_text("# old main\n", encoding="utf-8")
        (backup / "state.json").write_text(json.dumps({
            "files": {"backend/main.py": {"existed": True}},
            "deleted": [], "config_existed": False}), encoding="utf-8")
        (old / ".upgrade-pending.json").write_text(json.dumps({
            "backup": backup.name, "to_version": "0.3.0"}), encoding="utf-8")
        return old

    def test_incomplete_rollback_keeps_record_and_blocks_upgrade(self):
        old = make_install(self.base / "old2", version="0.2.0")
        backup = old / ".upgrade-backup-20261206-000001"
        (backup / "files/backend").mkdir(parents=True)
        (backup / "files/backend/main.py").write_text("# old main\n", encoding="utf-8")
        state = {"files": {"backend/main.py": {"existed": True},
                           "scripts/missing.py": {"existed": True}},
                 "config_existed": False}
        (backup / "state.json").write_text(json.dumps(state), encoding="utf-8")
        result = upgrade.rollback(old, backup, state, "模拟回滚失败")
        self.assertTrue(result["recovery_required"], result)
        pending = json.loads((old / ".upgrade-pending.json").read_text(encoding="utf-8"))
        self.assertTrue(pending.get("rollback_errors"))

        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.run_upgrade(old, write_package(self.base / "pkg", "0.3.0"), yes=True)
        self.assertIn("未完成", str(cm.exception))

        again = upgrade.recover_pending(old)
        self.assertTrue(again["errors"], "缺失的备份仍然恢复不了，必须保留记录")

    def test_pending_blocks_dry_run_without_touching_files(self):
        old = self._pending_install()
        snapshot = {p.relative_to(old): p.read_bytes() for p in old.rglob("*") if p.is_file()}
        with self.assertRaises(upgrade.UpgradeError):
            upgrade.run_upgrade(old, write_package(self.base / "pkg2", "0.3.0"),
                                yes=True, dry_run=True)
        code = upgrade.main(["--install-dir", str(old), "--dry-run", "--yes"])
        self.assertEqual(code, 2, "有未恢复的升级时 --dry-run 必须拒绝")
        after = {p.relative_to(old): p.read_bytes() for p in old.rglob("*") if p.is_file()}
        self.assertEqual(snapshot, after, "dry-run 不能改动任何文件或备份")

    def test_retry_after_successful_rollback_works(self):
        port = free_port()
        old = make_install(self.base / "old3", version="0.2.0",
                           config={"db_path": "x", "watched_gids": [1], "port": port})
        bad_files = dict(NEW_FILES)
        bad_files["scripts/check_ready.py"] = CHECK_FAIL
        bad = write_package(self.base / "bad", "0.3.0", files=bad_files)
        first = upgrade.run_upgrade(old, bad, yes=True)
        self.assertFalse(first["ok"])
        self.assertFalse((old / ".upgrade-pending.json").exists())

        good = write_package(self.base / "good", "0.3.0")
        second = upgrade.run_upgrade(old, good, yes=True)
        self.assertTrue(second["ok"], second)
        self.assertEqual(upgrade.read_install_version(old), "0.3.0")

    def test_recovery_refuses_while_service_running(self):
        port = free_port()
        old = make_install(self.base / "old4", version="0.2.0",
                           config={"db_path": "x", "watched_gids": [1], "port": port})
        backup = old / ".upgrade-backup-20261206-000002"
        (backup / "files/backend").mkdir(parents=True)
        (backup / "files/backend/main.py").write_text("# old\n", encoding="utf-8")
        (backup / "state.json").write_text(json.dumps({
            "files": {"backend/main.py": {"existed": True}}, "config_existed": True}),
            encoding="utf-8")
        (old / ".upgrade-pending.json").write_text(json.dumps({"backup": backup.name}),
                                                   encoding="utf-8")
        srv = socket.socket()
        srv.bind(("127.0.0.1", port))
        srv.listen(1)
        self.addCleanup(srv.close)
        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.recover_pending(old)
        self.assertIn("仍在运行", str(cm.exception))


class UpgradePathSafetyTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def test_manifest_traversal_is_rejected_before_writing(self):
        old = make_install(self.base / "old", version="0.2.0")
        pkg = write_package(self.base / "pkg", "0.3.0")
        manifest = json.loads((pkg / "upgrade-manifest.json").read_text(encoding="utf-8"))
        manifest["files"]["../evil.txt"] = {"size": 1, "sha256": "x"}
        (pkg / "upgrade-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        before = (old / "backend/main.py").read_bytes()
        with self.assertRaises(upgrade.UpgradeError):
            upgrade.run_upgrade(old, pkg, yes=True)
        self.assertEqual((old / "backend/main.py").read_bytes(), before)
        self.assertFalse((self.base / "evil.txt").exists())

    def test_directory_link_escape_is_refused(self):
        port = free_port()
        old = make_install(self.base / "old2", version="0.2.0",
                           config={"db_path": "x", "watched_gids": [1], "port": port})
        outside = self.base / "outside" / "backend"
        outside.mkdir(parents=True)
        (outside / "main.py").write_text("# outside\n", encoding="utf-8")
        stamp_before = (old / "version.json").read_text(encoding="utf-8")
        moved = self.base / "backend-real"
        shutil.move(str(old / "backend"), str(moved))
        if not _dir_link(old / "backend", outside):
            self.skipTest("当前环境无法创建符号链接或目录联接")
        pkg = write_package(self.base / "pkg2", "0.3.0")
        with self.assertRaises(upgrade.UpgradeError) as cm:
            upgrade.run_upgrade(old, pkg, yes=True)
        self.assertIn("路径越界", str(cm.exception))
        self.assertEqual((outside / "main.py").read_text(encoding="utf-8"), "# outside\n")
        self.assertEqual((old / "version.json").read_text(encoding="utf-8"), stamp_before)
        self.assertFalse(any(old.glob(".upgrade-backup-*")), "越界检查必须在创建备份前完成")




class UpgradePromptPathTest(unittest.TestCase):
    """路径输入：原文优先，macOS 拖入的 \\ 空格兜底，Windows 引号/中文照旧。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)

    def _prompt(self, text=None, *, platform=None, side_effect=None):
        kwargs = {"side_effect": side_effect} if side_effect else {"return_value": text}
        with mock.patch("builtins.input", **kwargs), mock.patch("builtins.print"):
            if platform:
                with mock.patch.object(upgrade.sys, "platform", platform):
                    return upgrade._prompt_install_dir()
            return upgrade._prompt_install_dir()

    def _chdir(self):
        old = os.getcwd()
        os.chdir(self.base)
        self.addCleanup(os.chdir, old)

    def test_pasted_path_with_space_and_chinese(self):
        folder = self.base / "旧版 Weibo Chat"
        folder.mkdir()
        self.assertEqual(self._prompt(str(folder)), folder)

    def test_windows_quoted_path_with_space_and_chinese(self):
        folder = self.base / "旧版 Weibo Chat"
        folder.mkdir()
        self.assertEqual(self._prompt(f'"{folder}"', platform="win32"), folder)

    def test_macos_dragged_escaped_space(self):
        folder = self.base / "Weibo Chat"
        folder.mkdir()
        self._chdir()
        result = self._prompt("Weibo\\ Chat", platform="darwin")
        self.assertEqual(Path(result).resolve(), folder.resolve())

    def test_macos_dragged_escaped_space_inside_quotes(self):
        folder = self.base / "Weibo Chat"
        folder.mkdir()
        self._chdir()
        result = self._prompt('"Weibo\\ Chat"', platform="darwin")
        self.assertEqual(Path(result).resolve(), folder.resolve())

    def test_escaped_input_is_not_shell_parsed_on_windows(self):
        folder = self.base / "Weibo Chat"
        folder.mkdir()
        text = str(folder).replace(" ", "\\ ")
        result = self._prompt(text, platform="win32")
        self.assertEqual(result, Path(text))
        self.assertNotEqual(Path(result).resolve(), folder.resolve())

    def test_macos_multiple_tokens_are_not_adopted(self):
        folder = self.base / "Weibo Chat"
        folder.mkdir()
        self._chdir()
        text = "Weibo\\ Chat extra"
        self.assertEqual(self._prompt(text, platform="darwin"), Path(text))

    def test_macos_parsed_target_must_exist(self):
        self._chdir()
        text = "missing\\ dir"
        self.assertEqual(self._prompt(text, platform="darwin"), Path(text))

    def test_missing_path_still_returned_for_existing_directory_error(self):
        missing = self.base / "not here"
        self.assertEqual(self._prompt(str(missing), platform="darwin"), missing)

    def test_literal_backslash_directory_wins_over_unescaping(self):
        if os.name == "nt":
            self.skipTest("Windows 目录名不能包含反斜杠")
        literal = self.base / "Weibo\\ Chat"
        literal.mkdir()
        self.assertEqual(self._prompt(str(literal), platform="darwin"), literal)

    def test_cancel_behaviour_is_unchanged(self):
        self.assertIsNone(self._prompt("", platform="darwin"))
        self.assertIsNone(self._prompt(side_effect=EOFError(), platform="darwin"))
        self.assertIsNone(self._prompt(side_effect=KeyboardInterrupt(), platform="darwin"))


if __name__ == "__main__":
    unittest.main()
