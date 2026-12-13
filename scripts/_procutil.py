# -*- coding: utf-8 -*-
"""后台脚本共用的进程/端口工具。

这些函数只做**只读探测**（除了 ``kill_tree``），并且把 Windows API 的调用集中在这里，
便于后台启动/停止脚本和单元测试用同一套实现：

* ``pid_alive``：PID 对应的进程是否还活着；
* ``proc_token``：进程创建时间（Windows FILETIME，十进制字符串）。PID 被系统复用时
  这个值一定不同，是判断「还是不是当初那个进程」的唯一可靠依据；
* ``image_name``：进程映像名（python.exe / pythonw.exe / 其它）；
* ``cmdline``：进程命令行（尽力而为，只在没有创建时间记录时做兜底判断）；
* ``kill_tree``：强制结束进程树（**只能在确认归属后调用**）；
* ``port_listeners``：监听指定 TCP 端口的 PID 列表。

非 Windows 平台提供等价的最小实现（``/proc`` / ``os.kill``），后台启动器本身只在
Windows 上使用，但测试和 macOS 上的脚本可以安全导入本模块。
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
STILL_ACTIVE = 259


# ── Windows 基础封装 ────────────────────────────────────────────

_K32 = None
_FILETIME_T = None


def _kernel32():
    global _K32
    if _K32 is not None:
        return _K32
    import ctypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    k32.OpenProcess.restype = ctypes.c_void_p
    k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]
    k32.CloseHandle.argtypes = [ctypes.c_void_p]
    k32.GetExitCodeProcess.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint32)]
    k32.GetProcessTimes.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                                    ctypes.c_void_p, ctypes.c_void_p]
    _K32 = k32
    return k32


def _filetime():
    """懒创建 FILETIME，避免模块导入期就依赖 Windows 类型。"""
    global _FILETIME_T
    if _FILETIME_T is None:
        import ctypes

        class FILETIME(ctypes.Structure):
            _fields_ = [("dwLowDateTime", ctypes.c_uint32),
                        ("dwHighDateTime", ctypes.c_uint32)]
        _FILETIME_T = FILETIME
    return _FILETIME_T()


def _open(pid: int):
    if os.name != "nt":
        return None
    try:
        return _kernel32().OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, int(pid))
    except Exception:
        return None


def _close(handle) -> None:
    if not handle:
        return
    try:
        _kernel32().CloseHandle(handle)
    except Exception:
        pass


def _tasklist_image(pid: int) -> str:
    """退回 tasklist 取映像名（OpenProcess 被拒绝时的兜底）。

    ``tasklist /FI`` 找不到进程时会打印一句「信息: 没有运行的任务…」，不能把这句话
    当成映像名，否则「已退出的 PID」会被误判成还活着。这里校验 CSV 第二列就是 PID。
    """
    try:
        out = subprocess.run(
            ["tasklist", "/FI", f"PID eq {pid}", "/FO", "CSV", "/NH"],
            capture_output=True, text=True, encoding="gbk", errors="replace",
            timeout=10,
        ).stdout
    except Exception:
        return ""
    line = out.strip().splitlines()[0] if out.strip() else ""
    if not line or not line.startswith('"'):
        return ""
    fields = [f.strip().strip('"') for f in line.split(",")]
    if len(fields) < 2 or fields[1] != str(int(pid)):
        return ""
    return fields[0].lower()


def pid_alive(pid: int) -> bool:
    pid = int(pid or 0)
    if pid <= 0:
        return False
    if os.name == "nt":
        handle = _open(pid)
        if not handle:
            # 打不开：可能已退出，也可能权限不足。用 tasklist 再确认一次。
            return bool(_tasklist_image(pid))
        try:
            import ctypes
            code = ctypes.c_uint32(0)
            ok = _kernel32().GetExitCodeProcess(handle, ctypes.byref(code))
            return bool(ok) and int(code.value) == STILL_ACTIVE
        except Exception:
            return False
        finally:
            _close(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _mac_ps(pid: int, field: str) -> str:
    """macOS 无 /proc。固定语言和时区，保证开始时间在不同进程间可比较。"""
    try:
        result = subprocess.run(
            ["/bin/ps", "-ww", "-p", str(pid), "-o", field + "="],
            env={**os.environ, "LC_ALL": "C", "TZ": "UTC"},
            capture_output=True, text=True, errors="replace", timeout=5,
        )
        return result.stdout.strip() if result.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def proc_token(pid: int) -> str:
    """进程创建时间：同一 PID 复用时一定不同；拿不到时返回空串。"""
    pid = int(pid or 0)
    if pid <= 0:
        return ""
    if os.name == "nt":
        handle = _open(pid)
        if not handle:
            return ""
        try:
            import ctypes
            created = _filetime()
            zero = _filetime()
            ok = _kernel32().GetProcessTimes(handle, ctypes.byref(created),
                                             ctypes.byref(zero), ctypes.byref(zero),
                                             ctypes.byref(zero))
            if not ok:
                return ""
            return str((int(created.dwHighDateTime) << 32) | int(created.dwLowDateTime))
        except Exception:
            return ""
        finally:
            _close(handle)
    if sys.platform == "darwin":
        return _mac_ps(pid, "lstart")
    try:
        stat = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8", errors="replace")
        # 第 22 个字段是 starttime；进程名可能带空格，从最后一个 ')' 之后开始数
        fields = stat[stat.rfind(")") + 2:].split()
        return fields[19]
    except Exception:
        return ""


def image_name(pid: int) -> str:
    pid = int(pid or 0)
    if pid <= 0:
        return ""
    if os.name == "nt":
        return _tasklist_image(pid)
    if sys.platform == "darwin":
        return Path(_mac_ps(pid, "comm")).name.lower()
    try:
        return Path(f"/proc/{pid}/comm").read_text(encoding="utf-8").strip().lower()
    except Exception:
        return ""


def cmdline(pid: int) -> str:
    """命令行（可能为空）。只在没有创建时间记录时用于兜底确认归属。"""
    pid = int(pid or 0)
    if pid <= 0:
        return ""
    if os.name == "nt":
        try:
            r = subprocess.run(
                ["powershell", "-NoProfile", "-NonInteractive", "-Command",
                 f"(Get-CimInstance Win32_Process -Filter 'ProcessId={pid}')"
                 ".CommandLine"],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=15,
            )
            return (r.stdout or "").strip()
        except Exception:
            return ""
    try:
        return Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode(
            "utf-8", "replace").strip()
    except Exception:
        return ""


def kill_tree(pid: int) -> bool:
    """强制结束进程树。调用方必须先确认这个 PID 就是自己的服务进程。"""
    pid = int(pid or 0)
    if pid <= 0:
        return False
    try:
        if os.name == "nt":
            r = subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True, text=True, encoding="gbk", errors="replace",
                timeout=15,
            )
            return r.returncode == 0
        os.kill(pid, 9)
        return True
    except Exception:
        return False


def port_listeners(port: int) -> list[int]:
    port = int(port or 0)
    if port <= 0:
        return []
    try:
        if os.name == "nt":
            out = subprocess.run(
                ["netstat", "-ano"], capture_output=True, text=True,
                encoding="gbk", errors="replace", timeout=15,
            ).stdout
            pids: list[int] = []
            for line in out.splitlines():
                parts = line.split()
                if len(parts) >= 5 and parts[0].upper() == "TCP" \
                        and parts[1].endswith(f":{port}") \
                        and parts[3].upper() == "LISTENING":
                    try:
                        pids.append(int(parts[4]))
                    except ValueError:
                        pass
            return pids
        out = subprocess.run(["lsof", "-nP", f"-iTCP:{port}", "-sTCP:LISTEN", "-t"],
                             capture_output=True, text=True, timeout=15).stdout
        return [int(x) for x in out.split() if x.strip().isdigit()]
    except Exception:
        return []


# ── 进程归属校验 ────────────────────────────────────────────────

def _as_int(value) -> int:
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return 0


def _same_dir(a, b) -> bool:
    try:
        return Path(str(a)).resolve() == Path(str(b)).resolve()
    except Exception:
        return False


def _verify(entry, root, p, expect=None) -> tuple[bool, str]:
    """见 :func:`verify_entry`；``p`` 提供 pid_alive / image_name / proc_token / cmdline。"""
    if not isinstance(entry, dict):
        return False, "没有进程记录"
    pid = _as_int(entry.get("pid"))
    if not pid:
        return False, "没有记录 PID"
    if not p.pid_alive(pid):
        return False, "进程已退出"
    image = (p.image_name(pid) or "").lower()
    if not image.startswith("python"):
        return False, "PID %d 现在是 %s，不是本服务的 Python 进程" % (pid, image or "未知程序")
    want = str(entry.get("started") or "").strip()
    got = str(p.proc_token(pid) or "").strip()
    if want and got:
        if want != got:
            return False, "PID %d 已被系统复用（进程创建时间不一致）" % pid
        return True, ""
    # 没有创建时间记录（例如旧版写下的 PID 文件）：命令行必须同时出现安装目录**和**
    # 该角色的入口。只比目录会把「同目录下跑的 python -m unittest / 别的脚本」也当成服务；
    # 目录必须带尾部分隔符（否则 desk-copy 会被当成 desk），入口必须整词匹配
    # （否则 backend.maintenance 会被当成 backend.main）。
    cmd = (p.cmdline(pid) or "").replace("/", "\\").lower()
    root_s = str(root).replace("/", "\\").rstrip("\\").lower()
    if not root_s or (root_s + "\\") not in cmd:
        return False, "无法确认 PID %d 属于本目录的服务" % pid
    markers = _ROLE_MARKERS.get(expect or "")
    if not markers:
        return False, "缺少可核对的入口类型，无法确认 PID %d 的归属" % pid
    # 控制器必须是本安装目录下的 scripts/launch_background.py 本体（完整路径精确比对）：
    # 旧正则只匹配文件名后缀，tests/test_launch_background.py、launch_background.py.bak
    # 以及其它子目录下的同名脚本都会被当成控制器。
    if (expect or "") == "controller":
        want_path = root_s + "\\scripts\\launch_background.py"
        if not any(tok.strip("\"'") == want_path
                   for tok in re.split(r"[\"'\s]+", cmd)):
            return False, ("PID %d 的命令行不像是本服务的启动控制器"
                           "（入口必须是本安装目录的 scripts/launch_background.py）" % pid)
        return True, ""
    if not any(rx.search(cmd) for rx in markers):
        return False, "PID %d 的命令行不像是本服务的%s" % (pid, _ROLE_LABELS.get(expect, ""))
    return True, ""


_ROLE_MARKERS = {
    "controller": (re.compile(r"launch_background\.py(?=[\"'\s]|$)"),),
    "server": (re.compile(r"(?:^|[\s\"'])-m[\s\"']+backend\.main(?=[\s\"']|$)"),),
}
_ROLE_LABELS = {"controller": "控制器", "server": "服务进程"}


def verify_entry(entry, root, procmod=None, expect=None) -> tuple[bool, str]:
    """判断清单里的某个进程条目是否仍然是「我们启动的那个进程」。

    PID 会被系统复用：只比对 PID + 进程名会把别的 Python 程序当成自己的服务。
    这里优先比对**进程创建时间**；没有创建时间（旧版 PID 文件）时，要求命令行里同时
    出现安装目录和该角色的入口（``expect="controller"`` / ``"server"``），否则拒绝。
    返回 ``(是否可信, 不可信的原因)``；只有可信的 PID 才允许被结束。
    """
    return _verify(entry, root, procmod if procmod is not None else sys.modules[__name__], expect)


# ── 小文件读写 ──────────────────────────────────────────────────

def read_json(path: Path) -> dict | None:
    try:
        raw = Path(path).read_bytes()
    except OSError:
        return None
    if len(raw) > 64 * 1024:          # PID 清单不该这么大：损坏文件一律当作没有
        return None
    try:
        doc = json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    return doc if isinstance(doc, dict) else None


def write_json(path: Path, doc: dict) -> None:
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=path.name + ".tmp-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(doc, f, ensure_ascii=False, indent=1)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def unlink(path: Path) -> None:
    try:
        Path(path).unlink()
    except OSError:
        pass
