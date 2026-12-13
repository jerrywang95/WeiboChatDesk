# -*- coding: utf-8 -*-
"""后台启动控制器（无窗口）。

由 ``start-background.vbs`` 用 ``pythonw.exe`` 调起：

- 用 ``python.exe -m backend.main`` 起真正的服务，stdout/stderr 追加到 data/server.log；
- 把服务进程放进一个 ``JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`` 的 Job，
  控制器退出（关闭窗口 / 被 stop.bat 杀掉）时，Windows 会连带结束服务进程；
- 把实例信息写到 ``data/service.json``（控制器/服务进程的 PID **和创建时间**），
  供 ``stop.bat`` 校验归属后再停止；PID 文件 ``data/control.pid`` / ``data/server.pid``
  仍然保留，方便人肉排查；
- 轮询 ``data/stop.request``：``stop.bat`` 写请求，控制器自己结束子进程并清理 —— 这是
  「正常退出」通道，不需要外部 taskkill。

启动前会先确认端口没有被别的程序占着：端口冲突时给出明确弹窗，而不是让服务
在后台静默退出。

前台模式不受影响，仍由 start.bat 直接运行。
"""
from __future__ import annotations

import ctypes
import json
import os
import subprocess
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
LOG = DATA / "server.log"
SERVICE_FILE = DATA / "service.json"
STOP_REQUEST = DATA / "stop.request"
CONTROL_PID = DATA / "control.pid"
SERVER_PID = DATA / "server.pid"
SERVICE_FORMAT = 1

try:                                    # 以包导入（测试 / -m scripts.launch_background）
    from . import _procutil as proc
except ImportError:                     # 直接以脚本运行（start-background.vbs）
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import _procutil as proc            # type: ignore[no-redef]


# ── Windows Job：控制器退出时连带结束服务 ──────────────────────

class _IO_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("ReadOperationCount", ctypes.c_ulonglong),
        ("WriteOperationCount", ctypes.c_ulonglong),
        ("OtherOperationCount", ctypes.c_ulonglong),
        ("ReadTransferCount", ctypes.c_ulonglong),
        ("WriteTransferCount", ctypes.c_ulonglong),
        ("OtherTransferCount", ctypes.c_ulonglong),
    ]


class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", ctypes.c_uint32),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", ctypes.c_uint32),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", ctypes.c_uint32),
        ("SchedulingClass", ctypes.c_uint32),
    ]


class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
        ("IoInfo", _IO_COUNTERS),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


_JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
_JobObjectExtendedLimitInformation = 9


def _make_kill_on_close_job():
    """创建一个 KILL_ON_JOB_CLOSE 的 Job；失败返回 None（退化用 taskkill /T）。"""
    if os.name != "nt":
        return None
    try:
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = ctypes.c_void_p
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        k32.SetInformationJobObject.argtypes = [
            ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32,
        ]
        k32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
        job = k32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        ok = k32.SetInformationJobObject(
            job, _JobObjectExtendedLimitInformation,
            ctypes.byref(info), ctypes.sizeof(info),
        )
        if not ok:
            k32.CloseHandle(job)
            return None
        return job, k32
    except Exception:
        return None


def _assign_job(job, handle: int) -> bool:
    if not job:
        return False
    job_handle, k32 = job
    try:
        return bool(k32.AssignProcessToJobObject(job_handle, int(handle)))
    except Exception:
        return False


# ── PID / 实例清单 ─────────────────────────────────────────────

def _write_pid(path: Path, pid: int) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(str(pid), encoding="utf-8")
    os.replace(tmp, path)


def _cleanup_pid(path: Path, pid: int) -> None:
    try:
        if path.read_text(encoding="utf-8").strip() == str(pid):
            path.unlink()
    except OSError:
        pass


def _entry(pid: int) -> dict:
    return {"pid": int(pid), "started": proc.proc_token(pid),
            "image": proc.image_name(pid)}


def _build_service(instance: str, port: int, server_pid: int, host: str = "") -> dict:
    return {
        "format": SERVICE_FORMAT,
        "instance": instance,
        "root": str(ROOT),
        "port": int(port),
        "host": str(host or ""),
        "started_at": int(time.time() * 1000),
        "control": _entry(os.getpid()),
        "server": _entry(server_pid),
    }


def _running_instance(manifest) -> tuple[bool, str]:
    """清单里的控制器是否真的还在跑（不是 PID 复用出来的别的进程）。"""
    if not isinstance(manifest, dict) or not manifest:
        return False, ""
    if not proc._same_dir(manifest.get("root"), ROOT):
        return False, "清单属于另一个安装目录：%s" % (manifest.get("root") or "?")
    ok, why = proc.verify_entry(manifest.get("control"), ROOT, expect="controller")
    return ok, why


def _stop_requested(instance: str, path: Path = STOP_REQUEST) -> bool:
    doc = proc.read_json(path)
    return bool(doc) and str(doc.get("instance") or "") == instance


def _write_service(doc: dict) -> None:
    proc.write_json(SERVICE_FILE, doc)


def _cleanup_instance(instance: str, control_pid: int, server_pid: int) -> None:
    """只清理属于自己的文件：别把下一个实例写的清单删掉。"""
    cur = proc.read_json(SERVICE_FILE)
    if isinstance(cur, dict) and str(cur.get("instance") or "") == instance:
        proc.unlink(SERVICE_FILE)
    proc.unlink(STOP_REQUEST)
    _cleanup_pid(CONTROL_PID, control_pid)
    _cleanup_pid(SERVER_PID, server_pid)


# ── 子进程生命周期 ─────────────────────────────────────────────

def _wait_exit(child, wait: float):
    """等子进程退出；超时返回 None（还在跑），其它异常返回 -1。"""
    try:
        return int(child.wait(timeout=wait))
    except subprocess.TimeoutExpired:
        return None
    except Exception:
        return -1


def _terminate(child, wait: float = 5.0) -> int:
    """先正常结束子进程；不退出再强杀。返回退出码。"""
    try:
        child.terminate()
    except Exception:
        pass
    rc = _wait_exit(child, wait)
    if rc is not None:
        return rc
    try:
        child.kill()
    except Exception:
        pass
    rc = _wait_exit(child, 5)
    return -1 if rc is None else rc


def _supervise(child, instance: str, *, poll: float = 0.4,
               sleep=time.sleep, stop_wait: float = 10.0,
               stop_path: Path = STOP_REQUEST, shutdown=None) -> tuple[int, bool]:
    """等子进程结束；期间响应 data/stop.request。

    收到停止请求时先调 ``shutdown()``（服务端的正常退出接口），再给 ``stop_wait`` 秒
    让它跑完 lifespan/清理；真的不退才 ``terminate``/``kill``。
    返回 ``(退出码, 是否被停止请求结束)``。
    """
    while True:
        try:
            return int(child.wait(timeout=poll)), False
        except subprocess.TimeoutExpired:
            pass
        except Exception:
            return -1, False
        if _stop_requested(instance, stop_path):
            if shutdown is not None:
                try:
                    shutdown()
                except Exception:
                    pass
            rc = _wait_exit(child, stop_wait)
            if rc is not None:
                return rc, True
            return _terminate(child, wait=5.0), True
        sleep(0.05)


def _log_tail(n: int = 14) -> str:
    try:
        lines = LOG.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return "(没有日志)"
    return "\n".join(lines[-n:])


def _popup(text: str) -> None:
    if os.name != "nt" or os.environ.get("WCD_NO_POPUP"):
        return
    try:
        ctypes.windll.user32.MessageBoxW(0, text, "WeiboChatDesk", 0x10)
    except Exception:
        pass


def _pick_python() -> Path:
    py = ROOT / ".venv" / "Scripts" / "python.exe"
    return py if py.is_file() else Path(sys.executable)


def _env(token: str = "") -> dict:
    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["WEIBOCHATDESK_OPEN_BROWSER"] = "0"
    env["WEIBOCHATDESK_CONFIG"] = str(_config_path())
    env.pop("WEIBOCHATDESK_DEMO", None)
    if token:
        # 一次性令牌：服务端据此接受 /api/internal/shutdown（正常退出通道）
        env["WEIBOCHATDESK_CONTROL_TOKEN"] = token
    else:
        env.pop("WEIBOCHATDESK_CONTROL_TOKEN", None)
    return env


def _config_path() -> Path:
    """控制器与子进程必须用**同一个**配置文件。

    以前控制器固定读 ROOT/config.json，子进程沿用 `WEIBOCHATDESK_CONFIG`：
    用户设了这个变量时，端口预检、实例记录和退出请求会指向错误的端口。
    """
    raw = os.environ.get("WEIBOCHATDESK_CONFIG", "").strip()
    return Path(raw) if raw else (ROOT / "config.json")


def _read_config(path: Path | None = None) -> dict:
    try:
        doc = json.loads((path or _config_path()).read_text(encoding="utf-8"))
    except Exception:
        return {}
    return doc if isinstance(doc, dict) else {}


def _config_port(cfg: dict) -> int:
    try:
        return int(cfg.get("port") or 8766)
    except (TypeError, ValueError):
        return 8766


def _config_host(cfg: dict) -> str:
    return str(cfg.get("host") or "127.0.0.1").strip()


def _shutdown_urls(port: int, host: str = "") -> list[str]:
    """退出请求要试的目标 URL：按配置的监听地址，再补两个回环地址。

    配置成 ``::1`` 时服务只监听 IPv6，用 127.0.0.1 连不上（反之亦然）；
    两者都试一遍比读配置猜更稳，失败只是多一次本地连接。
    """
    port = int(port)
    h = (host or "").strip().lower()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    candidates: list[tuple[str, str]] = []
    if h and h not in ("0.0.0.0", "::", "*"):
        if ":" in h:
            candidates.append(("[%s]" % h, h))
        else:
            candidates.append((h, h))
    candidates.append(("127.0.0.1", "127.0.0.1"))
    candidates.append(("[::1]", "::1"))
    seen, urls = set(), []
    for netloc, _key in candidates:
        if netloc in seen:
            continue
        seen.add(netloc)
        urls.append("http://%s:%d/api/internal/shutdown" % (netloc, port))
    return urls


def _request_shutdown(port: int, token: str, host: str = "",
                      timeout: float = 3.0) -> bool:
    """请服务自己正常退出（lifespan 收尾）。失败时返回 False，由调用方兜底。"""
    if not port or not token:
        return False
    import urllib.error
    import urllib.request
    for url in _shutdown_urls(port, host):
        req = urllib.request.Request(
            url, data=b"", method="POST",
            headers={"X-WCD-Control": token, "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                if 200 <= int(resp.status) < 300:
                    return True
        except Exception:
            continue
    return False


def main() -> int:
    DATA.mkdir(parents=True, exist_ok=True)

    # 已经有后台控制器在跑（校验 PID + 创建时间，避免 PID 复用误判）：不重复启动
    manifest = proc.read_json(SERVICE_FILE)
    running, why = _running_instance(manifest)
    if running:
        _popup("WeiboChatDesk 后台服务已经在运行。\n\n要停止请双击 stop.bat。")
        return 0
    if manifest:
        # 过期清单（上次异常退出留下的）：清掉再启动，别让旧 PID 挡住
        proc.unlink(SERVICE_FILE)
        proc.unlink(STOP_REQUEST)
        proc.unlink(CONTROL_PID)
        proc.unlink(SERVER_PID)

    cfg = _read_config()
    port = _config_port(cfg)
    host = _config_host(cfg)
    owners = [p for p in proc.port_listeners(port) if p]
    if owners:
        who = "、".join("PID %d（%s）" % (p, proc.image_name(p) or "未知程序") for p in owners)
        _popup("端口 %d 已被 %s 占用，不能启动后台模式。\n\n"
               "如果那是 WeiboChatDesk（前台窗口或旧版本的后台实例），"
               "请先关掉窗口或双击 stop.bat；如果是别的程序，请改配置文件里的 port。"
               % (port, who))
        return 2

    instance = uuid.uuid4().hex
    control_token = uuid.uuid4().hex
    env = _env(control_token)
    py = _pick_python()

    logf = open(LOG, "ab", buffering=0)
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    started = time.time()
    child = subprocess.Popen(
        [str(py), "-u", "-m", "backend.main"],
        cwd=str(ROOT),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=logf,
        stderr=subprocess.STDOUT,
        creationflags=creationflags,
    )
    job = _make_kill_on_close_job()
    handle = getattr(child, "_handle", None)
    if not handle or not _assign_job(job, handle):
        job = None       # 退回：stop.bat 用 taskkill /T 结束进程树

    _write_service(_build_service(instance, port, child.pid, host))
    _write_pid(CONTROL_PID, os.getpid())
    _write_pid(SERVER_PID, child.pid)

    try:
        rc, stopped = _supervise(
            child, instance,
            shutdown=lambda: _request_shutdown(port, control_token, host))
    except KeyboardInterrupt:
        rc, stopped = _terminate(child), True
    finally:
        _cleanup_instance(instance, os.getpid(), child.pid)
        try:
            logf.close()
        except OSError:
            pass

    if stopped:
        return 0
    # 启动后很快退出（端口冲突、配置错误）：给一个明确的弹窗，而不是静默失败
    if rc != 0 and (time.time() - started) < 8:
        _popup("WeiboChatDesk 后台启动失败（退出码 %s）。\n\n%s\n\n日志：%s"
               % (rc, _log_tail(), LOG))
    return int(rc or 0)


if __name__ == "__main__":
    raise SystemExit(main())
