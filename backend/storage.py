# -*- coding: utf-8 -*-
"""聊天记录归档文件（SQLite）的保存位置：查看 / 修改 / 重启时迁移。

归档文件路径就是 config.json 的 db_path。修改后先写配置并记录旧路径，
下次服务启动（打开数据库之前）再把旧归档连同 -wal/-shm 一起迁移到新位置，
避免运行中移动 SQLite 文件导致锁冲突或丢数据。
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

from . import config_store, settings

log = logging.getLogger("weibochatdesk.storage")

DEFAULT_FILENAME = "weibo_im.db"
_CFG_LOCK = config_store._WRITE_LOCK


class StorageError(Exception):
    def __init__(self, message: str, code: str = "storage_error", status: int = 400):
        super().__init__(message)
        self.code = code
        self.status = int(status)


def _same_path(a, b) -> bool:
    if not a or not b:
        return False
    try:
        return os.path.normcase(os.path.abspath(str(a))) == os.path.normcase(os.path.abspath(str(b)))
    except Exception:
        return str(a) == str(b)


def _clean_input(raw) -> str:
    if not isinstance(raw, str):
        raise StorageError("请输入归档文件保存路径。", "invalid_path", 400)
    s = raw.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        s = s[1:-1].strip()
    if not s:
        raise StorageError("请输入归档文件保存路径。", "invalid_path", 400)
    if "\x00" in s or "\n" in s or "\r" in s:
        raise StorageError("路径里包含非法字符。", "invalid_path", 400)
    return os.path.expanduser(os.path.expandvars(s))


def _resolve_path_value(value) -> str:
    """把配置里的路径按 settings.effective_config 的口径解析成绝对路径。"""
    s = str(value or "").strip()
    if not s:
        return ""
    p = Path(os.path.expanduser(s))
    if not p.is_absolute():
        p = (settings.TOOL_ROOT / p).resolve()
    return str(p)


def _disk_db_path(data: dict) -> str:
    """只根据 config.json 内容推导归档目标路径（不套环境变量覆盖）。"""
    cfg = dict(settings.DEFAULTS)
    cfg.update(data or {})
    v = str(cfg.get("db_path") or "").strip()
    if not v and str(cfg.get("crawler_project_dir") or "").strip():
        v = str(Path(str(cfg["crawler_project_dir"]).strip()) / DEFAULT_FILENAME)
    return _resolve_path_value(v)


def _read_disk_config(path: Path) -> dict | None:
    try:
        text = path.read_text(encoding="utf-8-sig")
        data = json.loads(text)
        return data if isinstance(data, dict) else None
    except Exception:
        return None


_PICK_PS = r"""
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.Show()
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '选择聊天记录归档文件的保存目录（自动在该目录下使用默认文件名）'
$dlg.ShowNewFolderButton = $true
$init = $env:WCD_PICK_INITIAL
if ($init -and (Test-Path -LiteralPath $init -PathType Container)) {
  $dlg.SelectedPath = $init
} elseif ($init -and (Test-Path -LiteralPath $init)) {
  $p = Split-Path -LiteralPath $init -Parent
  if ($p -and (Test-Path -LiteralPath $p -PathType Container)) { $dlg.SelectedPath = $p }
}
$r = $dlg.ShowDialog($owner)
if ($r -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {
  [System.IO.File]::WriteAllText($env:WCD_PICK_OUT, $dlg.SelectedPath, (New-Object System.Text.UTF8Encoding($false)))
  [Console]::Out.WriteLine('OK')
} else {
  [Console]::Out.WriteLine('CANCEL')
}
$owner.Close()
"""


def _pick_initial_dir(current=None) -> str:
    candidates = []
    if current:
        candidates.append(str(current).strip())
    try:
        cfg = settings.get()
        if cfg.get("db_path"):
            candidates.append(str(cfg.get("db_path")).strip())
    except Exception:
        pass
    for raw in candidates:
        if not raw:
            continue
        s = raw.strip().strip("\"'")
        p = Path(os.path.expanduser(os.path.expandvars(s)))
        try:
            if p.is_dir():
                return str(p)
            if p.parent.is_dir():
                return str(p.parent)
        except OSError:
            continue
    return str(Path.home())


def pick_directory(current=None) -> dict:
    """弹出系统文件夹选择框，返回目录及自动拼好的默认归档完整路径。"""
    cfg = settings.get()
    if cfg.get("demo_mode"):
        raise StorageError("演示模式仅使用示例数据，不能修改归档位置。", "demo", 400)
    if _env_locked():
        raise StorageError(
            "当前归档路径由环境变量 WEIBOCHATDESK_DB_PATH 指定，不能在界面里修改。",
            "env_locked", 409)
    initial = _pick_initial_dir(current)
    if os.name != "nt":
        try:
            import tkinter as tk
            from tkinter import filedialog
            root = tk.Tk()
            root.withdraw()
            try:
                root.attributes("-topmost", True)
            except Exception:
                pass
            chosen = filedialog.askdirectory(parent=root, initialdir=initial,
                                             title="选择聊天记录归档保存目录", mustexist=True)
            root.destroy()
        except Exception as e:
            raise StorageError("无法打开文件夹选择窗口：%s" % e, "pick_failed", 500) from e
    else:
        fd, out_path = tempfile.mkstemp(prefix="wcd-pick-", suffix=".txt")
        os.close(fd)
        try:
            os.unlink(out_path)
        except OSError:
            pass
        env = dict(os.environ)
        env["WCD_PICK_INITIAL"] = initial
        env["WCD_PICK_OUT"] = out_path
        exe = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"),
                           "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
        if not os.path.isfile(exe):
            exe = "powershell.exe"
        try:
            cp = subprocess.run(
                [exe, "-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", _PICK_PS],
                env=env, capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=900, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        except Exception as e:
            try:
                os.unlink(out_path)
            except OSError:
                pass
            raise StorageError("无法打开文件夹选择窗口，请稍后重试。", "pick_failed", 500) from e
        status = ""
        try:
            lines = [ln.strip() for ln in (cp.stdout or "").splitlines() if ln.strip()]
            status = lines[-1] if lines else ""
        except Exception:
            status = ""
        if status == "OK":
            try:
                chosen = Path(out_path).read_text(encoding="utf-8-sig").strip()
            except OSError:
                chosen = ""
            try:
                os.unlink(out_path)
            except OSError:
                pass
            if not chosen:
                raise StorageError("未能获取所选目录，请重试。", "pick_failed", 500)
        else:
            try:
                os.unlink(out_path)
            except OSError:
                pass
            if status == "CANCEL":
                return {"ok": True, "canceled": True, "dir": "", "path": ""}
            raise StorageError("无法打开文件夹选择窗口，请稍后重试。", "pick_failed", 500)
    if not chosen:
        return {"ok": True, "canceled": True, "dir": "", "path": ""}
    p = Path(chosen)
    if not p.is_absolute():
        raise StorageError("所选目录无效，请重新选择。", "pick_failed", 400)
    target = str(p / DEFAULT_FILENAME)
    return {"ok": True, "canceled": False, "dir": str(p), "path": target}


def _env_locked() -> bool:
    return bool((os.environ.get("WEIBOCHATDESK_DB_PATH") or "").strip())


def info() -> dict:
    cfg = settings.get()
    demo = bool(cfg.get("demo_mode"))
    active = str(cfg.get("db_path") or "")
    base = {
        "ok": True,
        "demo": demo,
        "default_filename": DEFAULT_FILENAME,
        "active_path": active,
        "path": active,
        "pending_restart": False,
        "migrate_pending": False,
        "can_edit": False,
        "message": "",
    }
    if demo:
        base["message"] = "演示模式仅使用示例数据，不读写聊天记录归档文件。"
        return base
    disk = _read_disk_config(settings.config_path())
    target = active
    migrate = False
    if disk is not None:
        target = _disk_db_path(disk) or active
        migrate = bool(str(disk.get("db_path_migrate_from") or "").strip())
    base["path"] = target
    base["pending_restart"] = bool(target) and not _same_path(target, active)
    base["migrate_pending"] = migrate
    if _env_locked():
        base["can_edit"] = False
        base["path"] = active
        base["pending_restart"] = False
        base["message"] = "当前归档路径由环境变量 WEIBOCHATDESK_DB_PATH 指定，界面里不能修改。"
        return base
    base["can_edit"] = disk is not None
    if disk is None and not base["message"]:
        base["message"] = "未找到可编辑的 config.json，请先完成首次配置。"
    return base


def save_path(raw_path) -> dict:
    cfg = settings.get()
    if cfg.get("demo_mode"):
        raise StorageError("演示模式仅使用示例数据，不能修改归档位置。", "demo", 400)
    if _env_locked():
        raise StorageError(
            "当前归档路径由环境变量 WEIBOCHATDESK_DB_PATH 指定，不能在界面里修改。",
            "env_locked", 409)
    cleaned = _clean_input(raw_path)
    p = Path(cleaned)
    if not p.is_absolute():
        raise StorageError("请输入完整的绝对路径，例如 D:\\WeiboChatData\\weibo_im.db。", "invalid_path", 400)
    p = Path(os.path.abspath(str(p)))
    try:
        is_dir = p.is_dir() or cleaned.endswith(("/", "\\"))
    except OSError:
        is_dir = cleaned.endswith(("/", "\\"))
    if is_dir:
        p = p / DEFAULT_FILENAME
    parent = p.parent
    try:
        parent.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        raise StorageError(f"无法创建目标目录：{e}", "mkdir_failed", 400) from e
    try:
        with tempfile.NamedTemporaryFile(prefix=".wcd-check-", dir=str(parent), delete=True):
            pass
    except OSError as e:
        raise StorageError("目标目录不可写，请换一个位置或检查权限。", "not_writable", 400) from e

    active = str(cfg.get("db_path") or "")
    conf = settings.config_path()
    with _CFG_LOCK:
        try:
            snap = config_store.read_snapshot(conf)
        except config_store.ConfigStoreError as e:
            raise StorageError(str(e), e.code, e.status) from e
        data = dict(snap.data)
        prev_target = _disk_db_path(data) or active
        target_s = str(p)
        if _same_path(target_s, active) and not str(data.get("db_path_migrate_from") or "").strip():
            return {
                "ok": True, "written": False, "path": prev_target or active,
                "active_path": active, "pending_restart": False, "migrate_pending": False,
                "default_filename": DEFAULT_FILENAME, "message": "",
            }
        if p.exists() and not _same_path(target_s, active) and not _same_path(target_s, prev_target):
            raise StorageError("目标位置已存在同名文件，请换一个文件名或目录，避免覆盖已有文件。",
                               "target_exists", 409)
        data["db_path"] = target_s
        if active and Path(active).is_file() and not _same_path(target_s, active):
            data["db_path_migrate_from"] = active
        else:
            data.pop("db_path_migrate_from", None)
        try:
            config_store.atomic_write_json(conf, data)
        except Exception as e:
            raise StorageError(f"配置文件写入失败：{e}", "write_failed", 500) from e
        check = _read_disk_config(conf)
        if check is None or not _same_path(_disk_db_path(check), target_s):
            raise StorageError("配置写入后校验失败，请检查 config.json 写权限。", "write_verify", 500)
        pending = not _same_path(target_s, active)
        marker = bool(data.get("db_path_migrate_from"))
        msg = ("已保存新的归档位置；重启后台服务后会自动迁移现有归档并生效。"
               if pending else "")
        return {
            "ok": True, "written": True, "path": target_s, "active_path": active,
            "pending_restart": pending, "migrate_pending": marker,
            "default_filename": DEFAULT_FILENAME, "message": msg,
        }


def _move_db_files(old: Path, new: Path) -> None:
    """连同 WAL/SHM 一起移动；先移附属文件，最后移主库文件。"""
    if new.exists():
        raise OSError("target exists")
    new.parent.mkdir(parents=True, exist_ok=True)
    for suffix in ("-wal", "-shm", "-journal", ""):
        src = Path(str(old) + suffix)
        dst = Path(str(new) + suffix)
        if not src.exists():
            continue
        if dst.exists():
            raise OSError("target companion exists")
        shutil.move(str(src), str(dst))


def migrate_pending() -> None:
    """启动时（数据库尚未打开）执行上一次保存的归档迁移。失败时保留标记，
    继续启动（使用旧位置/配置回退），避免把用户的归档弄丢。"""
    if os.environ.get("WEIBOCHATDESK_DEMO", "").strip().lower() in ("1", "true", "yes", "on"):
        return
    if _env_locked():
        return
    conf = settings.config_path()
    raw = _read_disk_config(conf)
    if not raw:
        return
    marker = str(raw.get("db_path_migrate_from") or "").strip()
    if not marker:
        return
    target = _disk_db_path(raw)
    if not target:
        return
    old = Path(marker)
    new = Path(target)
    if _same_path(old, new):
        changed = False
    else:
        try:
            if new.exists():
                changed = True
            elif old.exists():
                _move_db_files(old, new)
                changed = True
            else:
                changed = True       # 旧归档已不在：标记失效，下次启动会在新位置新建
        except Exception as e:
            log.warning("归档迁移失败（保留原归档，下次启动重试）：%s", e)
            return
    if changed:
        data = dict(raw)
        data.pop("db_path_migrate_from", None)
        try:
            with _CFG_LOCK:
                config_store.atomic_write_json(conf, data)
            log.info("聊天记录归档已迁移到新位置：%s", target)
        except Exception as e:
            log.warning("归档迁移后清理配置标记失败：%s", e)
