# -*- coding: utf-8 -*-
"""后台启动/停止脚本回归：进程归属校验、正常退出通道、端口冲突、异常退出。

全部使用**模拟进程表**（没有任何 taskkill / 真实进程操作）：
``FakeProc`` 只提供 pid_alive / image_name / proc_token / kill_tree 等几个方法，
``stop_background.run`` 的归属校验逻辑照常执行。
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import _env
from scripts import _procutil as pu
from scripts import launch_background as launch
from scripts import stop_background as stop


class FakeProc:
    """最小进程表：pid → {started, image, cmd}。"""

    def __init__(self):
        self.procs: dict[int, dict] = {}
        self.killed: list[int] = []
        self.ports: dict[int, list[int]] = {}

    # 文件读写直接走真实实现（都是临时目录里的 JSON）
    def read_json(self, path):
        return pu.read_json(path)

    def write_json(self, path, doc):
        pu.write_json(path, doc)

    def unlink(self, path):
        pu.unlink(path)

    def verify_entry(self, entry, root, expect=None):
        return pu.verify_entry(entry, root, self, expect)

    def _as_int(self, value):
        return pu._as_int(value)

    def _same_dir(self, a, b):
        return pu._same_dir(a, b)

    # 进程探测
    def pid_alive(self, pid):
        return int(pid) in self.procs

    def image_name(self, pid):
        return self.procs.get(int(pid), {}).get("image", "")

    def proc_token(self, pid):
        return self.procs.get(int(pid), {}).get("started", "")

    def cmdline(self, pid):
        return self.procs.get(int(pid), {}).get("cmd", "")

    def kill_tree(self, pid):
        self.killed.append(int(pid))
        self.procs.pop(int(pid), None)
        return True

    def port_listeners(self, port):
        return list(self.ports.get(int(port), []))

    # 测试辅助
    def add(self, pid, token="t1", image="python.exe", cmd=""):
        self.procs[int(pid)] = {"started": token, "image": image, "cmd": cmd}
        return int(pid)


class BackgroundBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.root = self.tmp / "install"
        self.data = self.root / "data"
        (self.root).mkdir(parents=True)
        (self.data).mkdir(parents=True)
        (self.root / "config.json").write_text(json.dumps({"port": 8799}), encoding="utf-8")
        self.proc = FakeProc()

    # 工具
    def write_service(self, control=None, server=None, instance="inst-1", root=None):
        doc = {"format": 1, "instance": instance, "root": str(root or self.root),
               "port": 8799, "started_at": 0,
               "control": control or {}, "server": server or {}}
        pu.write_json(self.data / "service.json", doc)
        return doc

    def run_stop(self, **kw):
        return stop.run(root=self.root, data=self.data, procmod=self.proc,
                        timeout=1.0, sleep=lambda s: None,
                        now=kw.pop("now", lambda: 1000.0), **kw)

    def read_request(self):
        return pu.read_json(self.data / "stop.request")


class VerifyEntryTest(BackgroundBase):
    def test_requires_matching_creation_time(self):
        pid = self.proc.add(100, token="new")
        ok, why = stop.verify_entry({"pid": pid, "started": "old"}, root=self.root,
                                    procmod=self.proc)
        self.assertFalse(ok)
        self.assertIn("复用", why)

    def test_requires_python_image(self):
        pid = self.proc.add(100, image="notepad.exe")
        ok, why = stop.verify_entry({"pid": pid, "started": "t1"}, root=self.root,
                                    procmod=self.proc)
        self.assertFalse(ok)
        self.assertIn("notepad", why)

    def _venv_py(self):
        return str(self.root) + os.sep + ".venv" + os.sep + "pythonw.exe"

    def test_falls_back_to_cmdline_without_token(self):
        cmd = '"%s" "%s"' % (self._venv_py(),
                             str(self.root) + os.sep + "scripts" + os.sep + "launch_background.py")
        pid = self.proc.add(100, cmd=cmd)
        ok, _why = stop.verify_entry({"pid": pid}, root=self.root, procmod=self.proc,
                                     expect="controller")
        self.assertTrue(ok, "没有创建时间时用命令行里的目录 + 入口确认归属")
        pid2 = self.proc.add(101, cmd='"C:\\other\\python.exe" something.py')
        ok2, why2 = stop.verify_entry({"pid": pid2}, root=self.root, procmod=self.proc,
                                      expect="server")
        self.assertFalse(ok2)
        self.assertIn("无法确认", why2)

    def test_cmdline_must_match_the_role(self):
        """同目录下跑的 python -m unittest 只匹配目录，不能算作本服务。"""
        py = self._venv_py()
        tests_pid = self.proc.add(102, cmd='"%s" -m unittest discover -s tests' % py)
        ok, why = stop.verify_entry({"pid": tests_pid}, root=self.root, procmod=self.proc,
                                    expect="server")
        self.assertFalse(ok, "同目录的其它 python 进程不能被当成服务")
        self.assertIn("不像是本服务", why)

        server_pid = self.proc.add(103, cmd='"%s" -u -m backend.main' % py)
        self.assertTrue(stop.verify_entry({"pid": server_pid}, root=self.root,
                                          procmod=self.proc, expect="server")[0])
        self.assertFalse(stop.verify_entry({"pid": server_pid}, root=self.root,
                                           procmod=self.proc, expect="controller")[0],
                         "服务进程不能冒充控制器")
        self.assertFalse(stop.verify_entry({"pid": server_pid}, root=self.root,
                                           procmod=self.proc)[0],
                         "没给角色时不做猜测，直接拒绝")

    def test_directory_prefix_and_module_prefix_are_rejected(self):
        """desk-copy 不是 desk；backend.maintenance 不是 backend.main。"""
        py = self._venv_py()
        copy_root = str(self.root) + "-copy"
        copy_pid = self.proc.add(110, cmd='"%s" -u -m backend.main'
                                 % (copy_root + os.sep + ".venv" + os.sep + "python.exe"))
        ok, why = stop.verify_entry({"pid": copy_pid}, root=self.root, procmod=self.proc,
                                    expect="server")
        self.assertFalse(ok, "同前缀的另一个目录不能算本服务")
        self.assertIn("无法确认", why)

        maint_pid = self.proc.add(111, cmd='"%s" -u -m backend.maintenance' % py)
        ok2, why2 = stop.verify_entry({"pid": maint_pid}, root=self.root, procmod=self.proc,
                                      expect="server")
        self.assertFalse(ok2, "backend.maintenance 不是 backend.main")
        self.assertIn("不像是本服务", why2)

        bak_pid = self.proc.add(112, cmd='"%s" "%s"'
                                % (py, str(self.root) + os.sep + "scripts"
                                   + os.sep + "launch_background.py.bak"))
        ok3, why3 = stop.verify_entry({"pid": bak_pid}, root=self.root, procmod=self.proc,
                                      expect="controller")
        self.assertFalse(ok3, "launch_background.py.bak 不是控制器")
        self.assertIn("不像是本服务", why3)

    def test_test_named_script_is_not_the_controller(self):
        """tests/test_launch_background.py 不是控制器：后缀匹配会误判成本服务。"""
        py = self._venv_py()
        pid = self.proc.add(113, cmd='"%s" "%s"'
                            % (py, str(self.root) + os.sep + "tests"
                               + os.sep + "test_launch_background.py"))
        ok, why = stop.verify_entry({"pid": pid}, root=self.root, procmod=self.proc,
                                    expect="controller")
        self.assertFalse(ok, "名字里带 launch_background 的测试脚本不能被当成控制器")
        self.assertIn("不像是本服务", why)

    def test_controller_in_subdirectory_is_rejected(self):
        """只认 <root>\\scripts\\launch_background.py 本体，子目录里的同名脚本不算。"""
        py = self._venv_py()
        pid = self.proc.add(114, cmd='"%s" "%s"'
                            % (py, str(self.root) + os.sep + "vendor" + os.sep + "scripts"
                               + os.sep + "launch_background.py"))
        ok, why = stop.verify_entry({"pid": pid}, root=self.root, procmod=self.proc,
                                    expect="controller")
        self.assertFalse(ok, "子目录里的同名脚本不能冒充控制器")
        self.assertIn("不像是本服务", why)


class StopFlowTest(BackgroundBase):
    def test_graceful_stop_writes_request_and_never_kills(self):
        control = self.proc.add(100, token="c1")
        server = self.proc.add(200, token="s1")
        self.write_service({"pid": control, "started": "c1"}, {"pid": server, "started": "s1"})

        def fake_sleep(_s):
            # 控制器看到 stop.request 后自己退出（连带结束子进程）
            req = self.read_request()
            if req and req.get("instance") == "inst-1":
                self.proc.procs.pop(100, None)
                self.proc.procs.pop(200, None)

        code, lines = stop.run(root=self.root, data=self.data, procmod=self.proc,
                               timeout=2.0, sleep=fake_sleep, now=self._clock())
        self.assertEqual(code, 0, lines)
        self.assertEqual(self.proc.killed, [], "能正常退出就不该强制结束")
        self.assertIn("正常退出", " ".join(lines))
        self.assertFalse((self.data / "service.json").exists())
        self.assertFalse((self.data / "stop.request").exists())

    def _clock(self):
        state = {"t": 0.0}

        def now():
            state["t"] += 0.1
            return state["t"]
        return now

    def test_pid_reuse_is_reported_not_killed(self):
        control = self.proc.add(100, token="new-token")
        self.write_service({"pid": control, "started": "old-token"}, {})
        code, lines = self.run_stop()
        self.assertEqual(code, 1, lines)
        self.assertEqual(self.proc.killed, [], "PID 被复用：绝不能结束")
        self.assertIn("复用", " ".join(lines))
        self.assertEqual(self.read_request(), None, "身份不明时不发停止请求")

    def test_stale_manifest_is_cleaned_without_claiming_success(self):
        self.write_service({"pid": 100, "started": "c1"}, {"pid": 200, "started": "s1"})
        code, lines = self.run_stop()
        self.assertEqual(code, 1, lines)
        self.assertEqual(self.proc.killed, [])
        self.assertIn("没有发现", " ".join(lines))
        self.assertFalse((self.data / "service.json").exists(), "过期清单要清掉")

    def test_orphan_server_is_stopped_after_verification(self):
        server = self.proc.add(200, token="s1")
        self.write_service({"pid": 100, "started": "c1"}, {"pid": server, "started": "s1"})
        code, lines = stop.run(root=self.root, data=self.data, procmod=self.proc,
                               timeout=0.2, sleep=lambda s: None, now=lambda: 1.0)
        self.assertEqual(code, 0, lines)
        self.assertEqual(self.proc.killed, [200])
        self.assertIn("遗留", " ".join(lines))

    def test_controller_alive_but_unresponsive_is_force_killed_only_if_verified(self):
        control = self.proc.add(100, token="c1")
        server = self.proc.add(200, token="s1")
        self.write_service({"pid": control, "started": "c1"}, {"pid": server, "started": "s1"})
        code, lines = stop.run(root=self.root, data=self.data, procmod=self.proc,
                               timeout=0.2, sleep=lambda s: None, now=self._clock())
        self.assertEqual(code, 0, lines)
        self.assertEqual(sorted(self.proc.killed), [100, 200])
        self.assertIn("强制", " ".join(lines))

    def test_port_conflict_is_reported_not_killed(self):
        self.proc.ports[8799] = [4242]
        self.proc.add(4242, image="other.exe")
        code, lines = self.run_stop()
        self.assertEqual(code, 1, lines)
        self.assertEqual(self.proc.killed, [])
        self.assertIn("端口 8799", " ".join(lines))
        self.assertIn("未做处理", " ".join(lines))

    def test_duplicate_stop_is_idempotent(self):
        control = self.proc.add(100, token="c1")
        self.write_service({"pid": control, "started": "c1"}, {})

        def fake_sleep(_s):
            req = self.read_request()
            if req:
                self.proc.procs.pop(100, None)

        code, _lines = stop.run(root=self.root, data=self.data, procmod=self.proc,
                                timeout=2.0, sleep=fake_sleep, now=self._clock())
        self.assertEqual(code, 0)
        code2, lines2 = self.run_stop()
        self.assertEqual(code2, 1)
        self.assertIn("没有发现", " ".join(lines2))
        self.assertEqual(self.proc.killed, [])

    def test_manifest_of_other_install_is_refused(self):
        other = self.tmp / "other"
        other.mkdir()
        self.write_service({"pid": 100, "started": "c1"}, {}, root=other)
        self.proc.add(100, token="c1")
        code, lines = self.run_stop()
        self.assertEqual(code, 1, lines)
        self.assertEqual(self.proc.killed, [])
        self.assertIn("另一个安装目录", " ".join(lines))

    def test_corrupt_manifest_falls_through_to_port_check(self):
        (self.data / "service.json").write_text("{bad", encoding="utf-8")
        code, lines = self.run_stop()
        self.assertEqual(code, 1, lines)
        self.assertIn("没有发现", " ".join(lines))

    def test_legacy_pid_file_still_requires_identity(self):
        (self.data / "server.pid").write_text("200", encoding="utf-8")
        pid = self.proc.add(200, cmd=f"{self.root}\\python.exe -m backend.main")
        self.proc.procs[pid]["started"] = ""          # 老版本没有创建时间记录
        code, lines = stop.run(root=self.root, data=self.data, procmod=self.proc,
                               timeout=0.1, sleep=lambda s: None, now=lambda: 1.0)
        self.assertEqual(code, 0, lines)
        self.assertEqual(self.proc.killed, [200])

    def test_legacy_pid_file_of_foreign_process_is_left_alone(self):
        (self.data / "server.pid").write_text("200", encoding="utf-8")
        self.proc.add(200, cmd="C:\\other\\python.exe -m something")
        self.proc.procs[200]["started"] = ""
        code, lines = self.run_stop()
        self.assertEqual(code, 1, lines)
        self.assertEqual(self.proc.killed, [])
        self.assertIn("未处理", " ".join(lines))


class SuperviseTest(unittest.TestCase):
    class Child:
        def __init__(self, rc=0, timeouts=1):
            self.pid = 4321
            self._handle = 1
            self.rc = rc
            self.timeouts = timeouts
            self.terminated = False

        def wait(self, timeout=None):
            if self.timeouts > 0:
                self.timeouts -= 1
                raise subprocess.TimeoutExpired("child", timeout)
            return self.rc

        def terminate(self):
            self.terminated = True

        def kill(self):
            self.rc = -9

    def test_returns_child_exit_code(self):
        child = self.Child(rc=3, timeouts=1)
        with tempfile.TemporaryDirectory() as tmp:
            rc, stopped = launch._supervise(child, "inst", poll=0.01,
                                            sleep=lambda s: None,
                                            stop_path=Path(tmp) / "stop.request")
        self.assertEqual((rc, stopped), (3, False))

    def test_stop_request_asks_service_to_shutdown_first(self):
        child = self.Child()
        shutdown = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "stop.request"
            pu.write_json(path, {"instance": "inst"})
            rc, stopped = launch._supervise(child, "inst", poll=0.01,
                                            sleep=lambda s: None, stop_wait=0.1,
                                            stop_path=path, shutdown=shutdown)
        self.assertTrue(stopped)
        shutdown.assert_called_once()
        self.assertFalse(child.terminated, "服务自己退出了就不该 terminate")
        self.assertEqual(rc, 0)

    def test_stop_request_terminates_when_graceful_fails(self):
        class Stuck(self.Child):
            def wait(self, timeout=None):
                if self.terminated:
                    return 0
                raise subprocess.TimeoutExpired("child", timeout)

            def terminate(self):
                self.terminated = True

        child = Stuck()
        shutdown = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "stop.request"
            pu.write_json(path, {"instance": "inst"})
            rc, stopped = launch._supervise(child, "inst", poll=0.01,
                                            sleep=lambda s: None, stop_wait=0.05,
                                            stop_path=path, shutdown=shutdown)
        self.assertTrue(stopped)
        shutdown.assert_called_once()
        self.assertTrue(child.terminated, "优雅退出失败后必须兜底结束")
        self.assertEqual(rc, 0)

    def test_stop_request_for_other_instance_is_ignored(self):
        child = self.Child(rc=5, timeouts=1)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "stop.request"
            pu.write_json(path, {"instance": "another"})
            rc, stopped = launch._supervise(child, "inst", poll=0.01,
                                            sleep=lambda s: None, stop_path=path)
        self.assertEqual((rc, stopped), (5, False))
        self.assertFalse(child.terminated)


class LauncherIdentityTest(unittest.TestCase):
    def test_service_doc_records_pid_and_creation_time(self):
        doc = launch._build_service("inst-9", 8766, os.getpid())
        self.assertEqual(doc["instance"], "inst-9")
        self.assertEqual(doc["control"]["pid"], os.getpid())
        self.assertTrue(doc["control"]["started"], "必须记录进程创建时间（防 PID 复用）")
        self.assertEqual(doc["server"]["pid"], os.getpid())

    def test_running_instance_rejects_pid_reuse(self):
        doc = {"root": str(launch.ROOT),
               "control": {"pid": os.getpid(), "started": "0"}}
        ok, why = launch._running_instance(doc)
        self.assertFalse(ok, why)

    def test_running_instance_accepts_self(self):
        doc = {"root": str(launch.ROOT), "control": launch._entry(os.getpid())}
        ok, why = launch._running_instance(doc)
        self.assertTrue(ok, why)

    def test_running_instance_rejects_other_root(self):
        doc = {"root": "C:\\elsewhere", "control": launch._entry(os.getpid())}
        ok, why = launch._running_instance(doc)
        self.assertFalse(ok)
        self.assertIn("另一个安装目录", why)


class LauncherMainTest(unittest.TestCase):
    """main() 的控制流：用假 Popen + 临时 data 目录，绝不起真实服务。"""

    class Child:
        pid = 4455

        def __init__(self):
            self._handle = 1
            self.waits = 0
            self.terminated = False
            self.killed = False

        def wait(self, timeout=None):
            self.waits += 1
            if self.waits <= 2:
                raise subprocess.TimeoutExpired("child", timeout)
            return 0

        def terminate(self):
            self.terminated = True

        def kill(self):
            self.killed = True

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(dir=_env.TMP))
        self.root = self.tmp / "install"
        self.data = self.root / "data"
        self.root.mkdir(parents=True)
        self.data.mkdir(parents=True)
        self.child = self.Child()
        self.popup = mock.Mock()
        self.popen = mock.Mock(return_value=self.child)
        self.proc = FakeProc()
        self.proc.add(4455, token="srv1")            # 假 Popen 返回的子进程
        self.proc.add(os.getpid(), token="ctrl1")    # 当前进程（模拟“控制器”）
        # 控制器与子进程共用的配置文件（模拟用户设了 WEIBOCHATDESK_CONFIG）
        self.cfg = self.tmp / "custom-config.json"
        self.cfg.write_text(json.dumps({"port": 8799, "host": "127.0.0.1"}), encoding="utf-8")
        (self.root / "config.json").write_text(json.dumps({"port": 8766}), encoding="utf-8")
        self.patches = [
            mock.patch.object(launch, "ROOT", self.root),
            mock.patch.object(launch, "DATA", self.data),
            mock.patch.object(launch, "LOG", self.data / "server.log"),
            mock.patch.object(launch, "SERVICE_FILE", self.data / "service.json"),
            mock.patch.object(launch, "STOP_REQUEST", self.data / "stop.request"),
            mock.patch.object(launch, "CONTROL_PID", self.data / "control.pid"),
            mock.patch.object(launch, "SERVER_PID", self.data / "server.pid"),
            mock.patch.object(launch, "proc", self.proc),
            mock.patch.dict(os.environ, {"WEIBOCHATDESK_CONFIG": str(self.cfg)}),
            mock.patch.object(launch, "_pick_python", return_value=Path("python.exe")),
            mock.patch.object(launch, "_make_kill_on_close_job", return_value=None),
            mock.patch.object(launch.subprocess, "Popen", self.popen),
            mock.patch.object(launch, "_popup", self.popup),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()

    def test_port_conflict_blocks_start(self):
        self.proc.ports[8799] = [4242]
        self.proc.add(4242, image="other.exe")
        rc = launch.main()
        self.assertEqual(rc, 2)
        self.popen.assert_not_called()
        self.assertIn("端口", self.popup.call_args[0][0])

    def test_uses_env_config_instead_of_root_config(self):
        """控制器必须和子进程用同一个配置：ROOT/config.json 是 8766，env 指向 8799。"""
        seen = []
        real_write = launch._write_service

        def capture(doc):
            seen.append(doc)
            real_write(doc)

        with mock.patch.object(launch, "_write_service", side_effect=capture):
            rc = launch.main()
        self.assertEqual(rc, 0)
        self.assertEqual(seen[0]["port"], 8799, "端口必须来自 env 指定的配置")
        self.assertEqual(seen[0]["host"], "127.0.0.1")
        child_env = self.popen.call_args.kwargs.get("env") or {}
        self.assertEqual(child_env.get("WEIBOCHATDESK_CONFIG"), str(self.cfg),
                         "子进程必须用同一份配置")

    def test_port_check_uses_env_config(self):
        self.proc.ports[8799] = [4242]          # 8766 上没有监听
        self.proc.add(4242, image="other.exe")
        rc = launch.main()
        self.assertEqual(rc, 2, "预检必须查 env 配置里的 8799，而不是 ROOT 的 8766")

    def test_already_running_does_not_spawn(self):
        pu.write_json(self.data / "service.json",
                      {"root": str(launch.ROOT), "instance": "x",
                       "control": launch._entry(os.getpid())})
        rc = launch.main()
        self.assertEqual(rc, 0)
        self.popen.assert_not_called()
        self.assertIn("已经在运行", self.popup.call_args[0][0])

    def test_stale_manifest_is_replaced(self):
        self.proc.add(999, token="old")
        pu.write_json(self.data / "service.json",
                      {"root": str(launch.ROOT), "instance": "old",
                       "control": {"pid": 999, "started": "stale"}})
        rc = launch.main()
        self.assertEqual(rc, 0)
        self.assertEqual(self.popen.call_count, 1, "过期清单不该挡住启动")

    def test_writes_and_cleans_instance_files(self):
        seen = []
        real_write = launch._write_service

        def capture(doc):
            seen.append(doc)
            real_write(doc)

        with mock.patch.object(launch, "_write_service", side_effect=capture):
            rc = launch.main()
        self.assertEqual(rc, 0)
        self.assertTrue(seen, "必须写入实例清单")
        self.assertTrue(seen[0]["instance"])
        self.assertEqual(seen[0]["port"], 8799)
        self.assertFalse((self.data / "service.json").exists(), "退出后要清理清单")
        self.assertFalse((self.data / "control.pid").exists())
        self.assertFalse((self.data / "server.pid").exists())


class ShutdownEndpointTest(unittest.TestCase):
    """后台控制器的正常退出接口：没有 token 就不存在，token 错/非本机一律拒绝。"""

    class _Req:
        def __init__(self, headers=None, peer="127.0.0.1"):
            self.headers = headers or {}
            self.client = type("Client", (), {"host": peer})()

    class _Server:
        def __init__(self):
            self.should_exit = False

    def _call(self, control_token, header=None, peer="127.0.0.1", server=None):
        from backend import main as m
        headers = {"x-wcd-control": header} if header is not None else {}
        with mock.patch.object(m, "CONTROL_TOKEN", control_token), \
                mock.patch.object(m, "_UVICORN_SERVER", server):
            return asyncio.run(m.api_internal_shutdown(self._Req(headers, peer)))

    def test_disabled_without_token(self):
        resp = self._call("", header="anything", server=self._Server())
        self.assertEqual(resp.status_code, 404)

    def test_rejects_wrong_token(self):
        server = self._Server()
        resp = self._call("right-token", header="wrong-token", server=server)
        self.assertEqual(resp.status_code, 403)
        self.assertFalse(server.should_exit, "token 不对不能触发退出")

    def test_rejects_missing_token(self):
        server = self._Server()
        resp = self._call("right-token", header=None, server=server)
        self.assertEqual(resp.status_code, 403)
        self.assertFalse(server.should_exit)

    def test_rejects_non_loopback_peer(self):
        server = self._Server()
        resp = self._call("right-token", header="right-token", peer="10.0.0.5", server=server)
        self.assertEqual(resp.status_code, 403)
        self.assertFalse(server.should_exit)

    def test_accepts_controller_on_loopback(self):
        server = self._Server()
        resp = self._call("right-token", header="right-token", server=server)
        self.assertEqual(resp.status_code, 200)
        self.assertTrue(server.should_exit, "正常退出通道要置 should_exit")

    def test_reports_when_server_not_running(self):
        resp = self._call("right-token", header="right-token", server=None)
        self.assertEqual(resp.status_code, 503)

    def test_launcher_passes_token_to_child_env(self):
        env = launch._env("tok-1")
        self.assertEqual(env["WEIBOCHATDESK_CONTROL_TOKEN"], "tok-1")
        self.assertNotIn("WEIBOCHATDESK_CONTROL_TOKEN", launch._env(""))

    def test_request_shutdown_posts_token_to_loopback(self):
        seen = {}

        class Resp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake_urlopen(req, timeout=None):
            seen["url"] = req.full_url
            seen["method"] = req.get_method()
            seen["headers"] = dict(req.header_items())
            seen["timeout"] = timeout
            return Resp()

        with mock.patch("urllib.request.urlopen", fake_urlopen):
            self.assertTrue(launch._request_shutdown(8766, "tok-1"))
        self.assertIn("127.0.0.1:8766/api/internal/shutdown", seen["url"])
        self.assertEqual(seen["method"], "POST")
        self.assertEqual({k.lower(): v for k, v in seen["headers"].items()}
                         .get("x-wcd-control"), "tok-1")

    def test_request_shutdown_returns_false_on_error(self):
        with mock.patch("urllib.request.urlopen", side_effect=OSError("refused")):
            self.assertFalse(launch._request_shutdown(8766, "tok-1"))
        self.assertFalse(launch._request_shutdown(8766, ""))

    def test_shutdown_urls_cover_both_loopbacks(self):
        urls = launch._shutdown_urls(8766, "")
        self.assertEqual(urls[0], "http://127.0.0.1:8766/api/internal/shutdown")
        self.assertEqual(urls[1], "http://[::1]:8766/api/internal/shutdown")

        v6 = launch._shutdown_urls(8766, "::1")
        self.assertEqual(v6[0], "http://[::1]:8766/api/internal/shutdown",
                         "监听 ::1 时先试 IPv6")
        self.assertIn("http://127.0.0.1:8766/api/internal/shutdown", v6)

        lan = launch._shutdown_urls(8766, "192.168.1.9")
        self.assertEqual(lan[0], "http://192.168.1.9:8766/api/internal/shutdown")

        any_addr = launch._shutdown_urls(8766, "0.0.0.0")
        self.assertEqual(any_addr[0], "http://127.0.0.1:8766/api/internal/shutdown")

    def test_shutdown_falls_back_to_next_candidate(self):
        calls = []

        class Resp:
            status = 200

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        def fake(req, timeout=None):
            calls.append(req.full_url)
            if len(calls) == 1:
                raise OSError("connection refused")
            return Resp()

        with mock.patch("urllib.request.urlopen", fake):
            self.assertTrue(launch._request_shutdown(8766, "tok", "::1"))
        self.assertEqual(calls[0], "http://[::1]:8766/api/internal/shutdown")
        self.assertEqual(calls[1], "http://127.0.0.1:8766/api/internal/shutdown")


if __name__ == "__main__":
    unittest.main()
