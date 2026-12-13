# -*- coding: utf-8 -*-
"""停止后台服务（配合 start-background.vbs / start.bat 的后台模式）。

**优先正常退出**：控制器（``scripts/launch_background.py``）会轮询
``data/stop.request``，看到自己的实例号就结束子进程、清理 PID 文件后退出。
本脚本先写这个请求并等它生效，只有控制器无响应时才强制结束。

**归属校验**：PID 会被系统复用，光看「PID 存在 + 进程名以 python 开头」不足以说明
它是本服务。``data/service.json`` 里记录了控制器/服务进程的创建时间（Windows
FILETIME），停止前逐项比对 PID、创建时间、映像名和安装目录；任何一项对不上都
只报告、不终止。**绝不会**去结束「配置端口上的其它监听进程」——那个端口可能属于
用户自己的别的程序。

退出码：0 = 已停止或已发出停止并确认退出；1 = 没有可停止的服务（含拒绝处理）。
"""
from __future__ import annotations

import json
import os
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
SERVICE_FILE = DATA / "service.json"
STOP_REQUEST = DATA / "stop.request"
LEGACY_CONTROL_PID = DATA / "control.pid"
LEGACY_SERVER_PID = DATA / "server.pid"

try:                                    # 以包导入（测试 / -m scripts.stop_background）
    from . import _procutil as proc
except ImportError:                     # 直接以脚本运行（stop.bat）
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import _procutil as proc            # type: ignore[no-redef]


def _as_int(value) -> int:
    return proc._as_int(value)


def _same_dir(a, b) -> bool:
    return proc._same_dir(a, b)


def verify_entry(entry, *, root=ROOT, procmod=proc, expect=None) -> tuple[bool, str]:
    """判断清单里的某个进程条目是否仍然是「我们启动的那个进程」。

    实现见 ``scripts/_procutil.verify_entry``：PID + 创建时间优先；没有创建时间时要求
    命令行里同时出现安装目录和该角色的入口（``expect="controller"`` / ``"server"``）。
    只有可信的 PID 才允许被结束。
    """
    return proc._verify(entry, root, procmod, expect)


def _read_port(root: Path) -> int:
    """只用于「什么都没停」时的诊断提示；和启动器一样尊重 WEIBOCHATDESK_CONFIG。"""
    raw = os.environ.get("WEIBOCHATDESK_CONFIG", "").strip()
    path = Path(raw) if raw else (root / "config.json")
    try:
        cfg = json.loads(path.read_text(encoding="utf-8"))
        return int(cfg.get("port") or 8766)
    except Exception:
        return 8766


def _cleanup(paths) -> None:
    for p in paths:
        try:
            Path(p).unlink()
        except OSError:
            pass


def run(*, root: Path = ROOT, data: Path | None = None, procmod=proc,
        timeout: float = 25.0, sleep=time.sleep, now=time.time) -> tuple[int, list[str]]:
    """执行停止流程。返回 ``(退出码, 输出行)``；不直接打印，便于测试。

    ``timeout`` 要覆盖控制器的优雅退出：它先请服务跑完 lifespan（最长 10 秒），
    再依次 terminate（5 秒）/ kill（5 秒），最坏约 20 秒，所以默认给 25 秒。
    """
    root = Path(root)
    data = Path(data or (root / "data"))
    lines: list[str] = []
    service_path = data / SERVICE_FILE.name
    request_path = data / STOP_REQUEST.name
    manifest = procmod.read_json(service_path)

    if manifest:
        if not _same_dir(manifest.get("root"), root):
            lines.append("[stop] %s 属于另一个安装目录：%s" % (
                service_path.name, manifest.get("root") or "?"))
            lines.append("       为避免误杀，未做任何处理。")
            return 1, lines
        instance = str(manifest.get("instance") or "").strip()
        control_ok, control_why = verify_entry(manifest.get("control"), root=root,
                                               procmod=procmod, expect="controller")
        server_ok, server_why = verify_entry(manifest.get("server"), root=root,
                                             procmod=procmod, expect="server")
        control_pid = _as_int((manifest.get("control") or {}).get("pid"))
        server_pid = _as_int((manifest.get("server") or {}).get("pid"))

        if control_ok and instance:
            # 正常退出通道：控制器看到自己的实例号后自己收尾（含子进程）
            procmod.write_json(request_path, {"instance": instance,
                                              "requested_at": int(now() * 1000)})
            deadline = now() + max(1.0, float(timeout))
            while now() < deadline:
                if not procmod.pid_alive(control_pid) and \
                        (not server_ok or not procmod.pid_alive(server_pid)):
                    break
                sleep(0.2)
        if not control_ok and server_ok:
            lines.append("[stop] 控制器未运行（%s），直接结束遗留的服务进程。" % control_why)

        # 正常退出没生效（或控制器已经不在了）：只对**重新校验通过**的进程强制结束
        for entry, pid, ok, why0, label in (
                (manifest.get("control"), control_pid, control_ok, control_why, "控制器"),
                (manifest.get("server"), server_pid, server_ok, server_why, "服务")):
            if not pid or not procmod.pid_alive(pid):
                continue
            ok2, why = verify_entry(entry, root=root, procmod=procmod,
                                    expect="controller" if label == "控制器" else "server")
            if not ok2:
                if ok:
                    lines.append("[stop] %s PID %d 在停止过程中已易主（%s），未强制结束。"
                                 % (label, pid, why))
                else:
                    lines.append("[stop] %s PID %d 无法确认归属（%s），未强制结束。"
                                 % (label, pid, why0 or why))
                continue
            if procmod.kill_tree(pid):
                lines.append("[stop] 已结束%s PID %d（强制）。" % (label, pid))
            else:
                lines.append("[stop] 结束%s PID %d 失败，请用任务管理器处理。" % (label, pid))

        still = [p for p in (control_pid, server_pid) if p and procmod.pid_alive(p)]
        if still:
            # 还有进程没停下来：保留实例清单，方便用户重试 / 排查（不要丢掉线索）
            lines.append("[stop] 仍有进程在运行：%s" % "、".join(str(p) for p in still))
            return 1, lines
        _cleanup([service_path, request_path, data / LEGACY_CONTROL_PID.name,
                  data / LEGACY_SERVER_PID.name])
        if not (control_ok or server_ok):
            # 清单里的进程早就不在了（上次异常退出 / 手动关掉）：只清理，不算「已停止」
            lines.append("[stop] 没有发现正在运行的后台服务（已清理过期的实例记录）。")
            return 1, lines
        if not lines:
            lines.append("[stop] 已停止后台服务（控制器正常退出）。")
        return 0, lines

    # 没有实例清单：只有在能确认是本目录的 Python 进程时才结束旧版 PID 文件里的进程
    stopped = False
    for path, label in ((data / LEGACY_CONTROL_PID.name, "控制器"),
                        (data / LEGACY_SERVER_PID.name, "服务")):
        try:
            pid = _as_int(Path(path).read_text(encoding="utf-8"))
        except OSError:
            pid = 0
        if not pid or not procmod.pid_alive(pid):
            continue
        ok, why = verify_entry({"pid": pid}, root=root, procmod=procmod,
                               expect="controller" if label == "控制器" else "server")
        if not ok:
            lines.append("[stop] 旧版 PID 文件里的%s PID %d 未处理：%s。" % (label, pid, why))
            continue
        if procmod.kill_tree(pid):
            lines.append("[stop] 已结束旧版%s PID %d。" % (label, pid))
            stopped = True
        else:
            lines.append("[stop] 结束旧版%s PID %d 失败，请用任务管理器处理。" % (label, pid))

    if stopped:
        _cleanup([data / LEGACY_CONTROL_PID.name, data / LEGACY_SERVER_PID.name, request_path])
        return 0, lines

    # 什么都没停：只报告端口占用情况，绝不结束别人的进程
    port = _read_port(root)
    listeners = [p for p in procmod.port_listeners(port) if p]
    _cleanup([data / LEGACY_CONTROL_PID.name, data / LEGACY_SERVER_PID.name])
    if listeners:
        for pid in listeners:
            lines.append("[stop] 端口 %d 正被 PID %d（%s）占用，无法确认是本服务，未做处理。"
                         % (port, pid, procmod.image_name(pid) or "未知程序"))
        lines.append("       如果这是你自己开的其它程序，请到它的窗口里关闭。")
        return 1, lines
    lines.append("[stop] 没有发现正在运行的后台服务。")
    lines.append("       如果网页还能打开，可能是在前台窗口里运行的：直接关闭那个窗口即可。")
    return 1, lines


def main() -> int:
    code, lines = run()
    for line in lines:
        print(line)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
