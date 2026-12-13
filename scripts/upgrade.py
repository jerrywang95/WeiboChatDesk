# -*- coding: utf-8 -*-
"""升级助手：把新版程序文件替换到旧版安装目录，保留配置和聊天数据。

运行方式（在新版分享包目录里）：
  * Windows：双击 ``upgrade.bat``
  * macOS：双击 ``upgrade.command``
  * 命令行：``python scripts/upgrade.py --install-dir D:\\WeiboChatDesk --yes``

安全边界：
  * 只替换新版分享包 ``upgrade-manifest.json`` 清单里的程序文件，清单外的文件
    （config.json、data/、profiles/、.venv 等）一律不动；
  * 拒绝源码仓库（含 .git）、拒绝不像安装目录的文件夹、拒绝旧版不在运行的端口；
  * 替换前把将被覆盖的文件和 config.json 备份到 ``.upgrade-backup-<时间>/``；
  * 替换后复用 ``scripts/check_ready.py`` 做启动自检，不通过自动回滚。

退出码：0=成功；1=失败（已尝试回滚）；2=检查未通过/用户取消；3=旧版服务仍在运行。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path, PurePosixPath

PKG_ROOT = Path(__file__).resolve().parent.parent
if str(PKG_ROOT) not in sys.path:
    sys.path.insert(0, str(PKG_ROOT))

from backend import version as version_mod  # noqa: E402  (路径先就位)

MANIFEST_NAME = "upgrade-manifest.json"
VERSION_NAME = "version.json"
PENDING_NAME = ".upgrade-pending.json"
BACKUP_PREFIX = ".upgrade-backup-"
KEEP_BACKUPS = 3

# 清单里出现这些顶层名字一律拒绝：它们属于用户数据，不属于程序文件
PROTECTED_TOP = {"config.json", "data", "profiles", ".venv", ".git", "dist",
                 ".snapshots", "media", "node_modules"}

# 旧版分享包没有 version.json 时，用 RELEASE.txt 里的提交号识别版本
LEGACY_COMMITS = {
    "daea693eae3ab74caed5fe1ea3d5cd5df522122f": "0.2.0",
    "78e4e13c44dfe69c3a9817f268869df6d64c6a3c": "0.1.0",
}
# 各版本 config 缺少 send_enabled 时实际生效的默认值（升级时物化到 config.json）
LEGACY_SEND_DEFAULT = {"0.1.0": False, "0.2.0": True}


class UpgradeError(Exception):
    """可以展示给用户的失败原因。"""


# ── 基础工具 ─────────────────────────────────────────────────

def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 256), b""):
            h.update(chunk)
    return h.hexdigest()


def _read_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


def _write_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def _copy_atomic(src: Path, dst: Path, mode: int | None = None) -> None:
    """先写临时文件再替换；替换前把权限（macOS 可执行位）设好。"""
    tmp = dst.with_name(dst.name + ".upgrade-tmp")
    shutil.copyfile(src, tmp)
    try:
        os.chmod(tmp, _target_mode(src, dst) if mode is None else mode)
    except OSError:
        pass
    os.replace(tmp, dst)


EXEC_SUFFIXES = (".command", ".sh")


def _target_mode(src: Path, dst: Path) -> int:
    """替换后的文件权限：普通文件跟随源文件，.command/.sh 必须可执行。"""
    try:
        mode = src.stat().st_mode & 0o777
    except OSError:
        mode = 0o644
    if dst.suffix.lower() in EXEC_SUFFIXES:
        mode |= 0o755
    if not mode:
        mode = 0o644
    return mode


def _safe_relative(rel: str) -> PurePosixPath:
    """清单里的相对路径必须是包内路径，且不能落进用户数据目录。"""
    p = PurePosixPath(str(rel).replace("\\", "/"))
    if not p.parts or p.is_absolute() or ".." in p.parts:
        raise UpgradeError(f"清单里有非法路径：{rel}")
    if p.parts[0].lower() in PROTECTED_TOP:
        raise UpgradeError(f"清单试图改写用户数据：{rel}")
    return p


def _resolve_within(root: Path, rel: str) -> Path:
    """把清单路径解析成真实路径，确认仍在 root 内（挡住符号链接 / Windows 目录联接）。"""
    safe = _safe_relative(rel)
    root_res = Path(root).resolve()
    target = root_res.joinpath(*safe.parts)
    resolved = target.resolve(strict=False)
    if resolved != root_res and root_res not in resolved.parents:
        raise UpgradeError(
            f"路径越界：{rel} 实际指向 {resolved}，不在 {root_res} 内"
            "（可能是符号链接或目录联接）。已停止，未写入任何文件。")
    return resolved


# ── 版本 ─────────────────────────────────────────────────────

def read_install_version(install: Path) -> str:
    """读旧版版本号：优先 version.json，其次按 RELEASE.txt 的提交号识别。"""
    data = _read_json(install / VERSION_NAME)
    v = version_mod.normalize(data.get("version"))
    if version_mod.parse(v) is not None:
        return v

    release_txt = install / "RELEASE.txt"
    try:
        text = release_txt.read_text(encoding="utf-8", errors="replace")
    except Exception:
        text = ""
    m = re.search(r"源码提交：([0-9a-fA-F]{7,40})", text) or \
        re.search(r"短提交：\s*([0-9a-fA-F]{7,40})", text)
    if m:
        sha = m.group(1).lower()
        for full, ver in LEGACY_COMMITS.items():
            if full.startswith(sha) or sha.startswith(full[:7]):
                return ver
    return ""


# ── 新版包校验 ───────────────────────────────────────────────

def load_manifest(pkg_root: Path = PKG_ROOT) -> dict:
    path = Path(pkg_root) / MANIFEST_NAME
    if not path.is_file():
        raise UpgradeError(
            "这个目录不是新版分享包：缺少 upgrade-manifest.json。\n"
            "请先解压刚刚下载的 WeiboChatDesk-share-*.zip，再双击其中的 upgrade 入口。")
    data = _read_json(path)
    if data.get("format") != 1:
        raise UpgradeError("升级清单格式不支持（可能包已损坏），请重新下载。")
    files = data.get("files")
    if not isinstance(files, dict) or not files:
        raise UpgradeError("升级清单里没有程序文件，包可能不完整。")
    if version_mod.parse(data.get("version")) is None:
        raise UpgradeError(f"升级包版本号无法识别：{data.get('version')!r}")
    return data


def verify_package(pkg_root: Path, manifest: dict) -> list[str]:
    """按清单逐文件校验大小和 sha256；返回问题列表（空=通过）。"""
    problems: list[str] = []
    root = Path(pkg_root)
    for rel, meta in manifest.get("files", {}).items():
        try:
            safe = _safe_relative(rel)
        except UpgradeError as e:
            problems.append(str(e))
            continue
        path = root / safe
        if not path.is_file():
            problems.append(f"缺少文件：{rel}")
            continue
        size = path.stat().st_size
        if int(meta.get("size", -1)) != size:
            problems.append(f"大小不符：{rel}（{size} != {meta.get('size')}）")
            continue
        if sha256_file(path) != str(meta.get("sha256") or ""):
            problems.append(f"内容校验失败：{rel}")
    return problems


# ── 旧版目录 ─────────────────────────────────────────────────

def inspect_install(install: Path) -> list[str]:
    """确认这是一个分享包安装目录，而不是源码仓库、磁盘根目录或其他文件夹。"""
    install = Path(install)
    if not install.exists():
        return [f"目录不存在：{install}"]
    if not install.is_dir():
        return [f"不是文件夹：{install}"]
    errs: list[str] = []
    if (install / ".git").exists():
        errs.append("这看起来是源码仓库（含 .git），升级助手只处理解压后的分享包目录。")
    missing = [m for m in ("backend/main.py", "weibo_im/__init__.py",
                           "config.example.json")
               if not (install / m).is_file()]
    if missing:
        errs.append("不像 WeiboChatDesk 安装目录，缺少：" + "、".join(missing))
    if not ((install / "start.bat").is_file() or (install / "start.command").is_file()):
        errs.append("缺少启动入口 start.bat / start.command")
    return errs


def _normalize_host(host: str) -> str:
    """配置里的监听地址 → 真正能连的地址。

    与 backend/settings.normalize_host 保持一致：通配地址落到本机回环，
    `::` 实际监听在 `::1`；`[::1]` 要去掉方括号（socket 不认方括号，IPv6
    字面量只在 URL 里才加）。
    """
    h = str(host or "").strip()
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1].strip()
    if h in ("", "*", "0.0.0.0"):
        return "127.0.0.1"
    if h == "::":
        return "::1"
    return h


def service_endpoint(install: Path) -> tuple[str, int]:
    cfg = _read_json(Path(install) / "config.json")
    host = _normalize_host(cfg.get("host") or "127.0.0.1")
    try:
        port = int(cfg.get("port") or 8766)
    except (TypeError, ValueError):
        port = 8766
    return host, port


def service_running(install: Path, timeout: float = 0.6) -> tuple[bool, tuple[str, int]]:
    host, port = service_endpoint(install)
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, (host, port)
    except OSError:
        return False, (host, port)


# ── 配置 ─────────────────────────────────────────────────────

def ensure_send_setting(install: Path, old_version: str) -> bool | None:
    """保留用户原有的发送设置。

    - 配置里明确写了 send_enabled（true/false）：原样保留；
    - 旧版配置缺这个键：按**旧版实际生效的默认值**补上，避免升级后行为悄悄变化。
    返回写入的值；没有改动返回 None。
    """
    path = Path(install) / "config.json"
    if not path.is_file():
        return None
    raw = _read_json(path)
    if not raw:
        raise UpgradeError("config.json 不是有效的 JSON 对象，升级已停止。请先修好配置再试。")
    if "send_enabled" in raw:
        return None
    default = LEGACY_SEND_DEFAULT.get(old_version)
    if default is None:
        return None
    raw["send_enabled"] = default
    _write_json(path, raw)
    return default


# ── 备份 / 回滚 ──────────────────────────────────────────────

def _new_backup_dir(install: Path) -> Path:
    stamp = time.strftime("%Y%m%d-%H%M%S")
    base = install / f"{BACKUP_PREFIX}{stamp}"
    path, n = base, 1
    while path.exists():
        path = install / f"{BACKUP_PREFIX}{stamp}-{n}"
        n += 1
    (path / "files").mkdir(parents=True)
    return path


def _prune_backups(install: Path) -> None:
    dirs = sorted((p for p in install.iterdir()
                   if p.is_dir() and p.name.startswith(BACKUP_PREFIX)),
                  key=lambda p: p.stat().st_mtime, reverse=True)
    for old in dirs[KEEP_BACKUPS:]:
        shutil.rmtree(old, ignore_errors=True)


def rollback(install: Path, backup: Path, state: dict, reason: str = "") -> dict:
    """把程序文件和 config.json 恢复成升级前的样子；恢复不完整时保留恢复记录。"""
    install, backup = Path(install).resolve(), Path(backup).resolve()
    restored, removed, errors = [], [], []
    for rel, meta in (state.get("files") or {}).items():
        try:
            dst = _resolve_within(install, rel)
            src = _resolve_within(backup / "files", rel)
        except UpgradeError as e:
            errors.append(str(e))
            continue
        try:
            if meta.get("existed"):
                if src.is_file():
                    dst.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src, dst)
                    mode = meta.get("mode")
                    if mode:
                        try:
                            os.chmod(dst, int(str(mode), 8))
                        except OSError:
                            pass
                    restored.append(rel)
                else:
                    errors.append(f"备份缺失：{rel}")
            elif dst.exists():
                dst.unlink()
                removed.append(rel)
        except Exception as e:
            errors.append(f"{rel}: {type(e).__name__}: {e}")
    cfg_backup = backup / "config.json"
    if state.get("config_existed") and cfg_backup.is_file():
        try:
            shutil.copy2(cfg_backup, install / "config.json")
            restored.append("config.json")
        except Exception as e:
            errors.append(f"config.json: {type(e).__name__}: {e}")

    pending = install / PENDING_NAME
    if errors:
        # 保留/补写恢复记录：下次 --recover 还能继续，也阻止直接启动混合版本
        data = _read_json(pending)
        data.update({"backup": backup.name, "reason": reason, "at": time.strftime("%Y-%m-%d %H:%M:%S"),
                     "rollback_errors": errors})
        _write_json(pending, data)
    else:
        try:
            if pending.exists():
                pending.unlink()
        except OSError:
            pass
    return {"rolled_back": True, "reason": reason, "restored": restored,
            "removed": removed, "errors": errors, "backup": str(backup),
            "recovery_required": bool(errors)}


# ── 自检 ─────────────────────────────────────────────────────

def _python_for(install: Path) -> Path:
    for rel in (".venv/Scripts/python.exe", ".venv/bin/python"):
        p = install / rel
        if p.is_file():
            return p
    return Path(sys.executable)


def self_check(install: Path, timeout: int = 90) -> tuple[int, str]:
    """复用启动自检。尚未完成首次配置时跳过（此时没有可验证的配置）。"""
    install = Path(install)
    if not (install / "config.json").is_file():
        return 0, "还没有 config.json（首次配置未完成），跳过启动自检。"
    script = install / "scripts" / "check_ready.py"
    if not script.is_file():
        return 2, "新版缺少 scripts/check_ready.py，无法执行启动自检。"
    env = os.environ.copy()
    env.pop("WEIBOCHATDESK_DEMO", None)
    env["WEIBOCHATDESK_CONFIG"] = str(install / "config.json")
    env["PYTHONUTF8"] = "1"
    # 升级过程中本就存在 pending 标记：自检不能被它拦住
    env["WEIBOCHATDESK_IGNORE_PENDING"] = "1"
    try:
        r = subprocess.run(
            [str(_python_for(install)), str(script)], cwd=str(install), env=env,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=timeout,
            text=True, encoding="utf-8", errors="replace")
    except Exception as e:
        return 3, f"无法运行启动自检：{type(e).__name__}: {e}"
    return r.returncode, (r.stdout or "").strip()


# ── 主流程 ───────────────────────────────────────────────────

def apply_upgrade(install: Path, pkg_root: Path = PKG_ROOT, manifest: dict | None = None,
                  *, run_check: bool = True, writer=None, checker=None) -> dict:
    """执行升级；任何失败（含 Ctrl+C）都会回滚并返回 ok=False。"""
    install = Path(install).resolve()
    pkg_root = Path(pkg_root).resolve()
    manifest = manifest or load_manifest(pkg_root)
    files = manifest["files"]
    old_version = read_install_version(install)
    new_version = version_mod.normalize(manifest.get("version"))

    # 先把每个目标路径解析一遍：越界（符号链接 / 目录联接）必须在写入前停止
    targets: dict[str, Path] = {}
    for rel in list(files) + [MANIFEST_NAME]:
        targets[rel] = _resolve_within(install, rel)

    backup = _new_backup_dir(install)
    _resolve_within(install, backup.name)
    state = {
        "from_version": old_version,
        "to_version": new_version,
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "files": {},
        "deleted": [],
        "config_existed": (install / "config.json").is_file(),
    }
    cfg = install / "config.json"
    try:
        for rel, target in targets.items():
            existed = target.is_file()
            state["files"][rel] = {"existed": existed}
            if existed:
                state["files"][rel]["mode"] = oct(target.stat().st_mode & 0o777)
                dst = _resolve_within(backup / "files", rel)
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(target, dst)
        if cfg.is_file():
            shutil.copy2(cfg, backup / "config.json")
        _write_json(backup / "state.json", state)
        _write_json(install / PENDING_NAME, {
            "backup": backup.name, "to_version": new_version, "status": "applying",
            "created_at": state["created_at"]})
    except UpgradeError:
        raise
    except BaseException as e:
        return {"ok": False, "error": f"备份失败，未做任何替换：{type(e).__name__}: {e}",
                "rolled_back": False, "backup": str(backup),
                "from_version": old_version, "to_version": new_version}

    written: list[str] = []
    send_value = None
    try:
        for rel in files:
            src = pkg_root / PurePosixPath(rel)
            dst = targets[rel]
            dst.parent.mkdir(parents=True, exist_ok=True)
            (writer or _copy_atomic)(src, dst)
            written.append(rel)
        # 清单文件本身也换新：下次升级用它识别“哪些文件是程序文件”
        (writer or _copy_atomic)(pkg_root / MANIFEST_NAME, targets[MANIFEST_NAME])

        send_value = ensure_send_setting(install, old_version)

        rc, out = (checker or self_check)(install) if run_check else (0, "已跳过自检")
        if rc != 0:
            raise UpgradeError(f"启动自检未通过（退出码 {rc}）：{out or '无输出'}")
    except BaseException as e:
        interrupted = isinstance(e, KeyboardInterrupt)
        reason = "用户中断（Ctrl+C）" if interrupted else (str(e) or type(e).__name__)
        result = rollback(install, backup, state, reason=reason)
        result.update({"ok": False, "error": reason, "from_version": old_version,
                       "to_version": new_version, "written": len(written),
                       "send_enabled": send_value, "interrupted": interrupted})
        return result

    try:
        (install / PENDING_NAME).unlink()
    except OSError:
        pass
    _prune_backups(install)
    return {"ok": True, "from_version": old_version, "to_version": new_version,
            "backup": str(backup), "files": len(files) + 1,
            "send_enabled": send_value, "check": out, "written": len(written)}


def recover_pending(install: Path) -> dict | None:
    """按上次未完成的备份恢复；恢复前确认旧服务已停止。"""
    install = Path(install).resolve()
    pending = install / PENDING_NAME
    if not pending.is_file():
        return None
    # 没有 config.json 的目录不可能启动过服务（start 会先跑配置向导），跳过端口检查
    if (install / "config.json").is_file():
        running, (host, port) = service_running(install)
        if running:
            raise UpgradeError(
                f"旧版服务仍在运行（{host}:{port}）。请先停止服务，再恢复上次未完成的升级。")
    data = _read_json(pending)
    name = str(data.get("backup") or "")
    backup = install / name
    if not name or not backup.is_dir():
        raise UpgradeError(
            "恢复记录指向的备份目录不存在，无法自动恢复。\n"
            f"请手动检查 {install} 下的 .upgrade-backup-* 目录。")
    state = _read_json(backup / "state.json")
    if not state:
        raise UpgradeError(
            f"备份目录里缺少 state.json：{backup}\n"
            "无法确定要恢复哪些文件，请按备份目录里的 files/ 手动恢复。")
    return rollback(install, backup, state, reason="恢复上次未完成的升级")


def run_upgrade(install: Path, pkg_root: Path = PKG_ROOT, *, yes: bool = False,
                dry_run: bool = False, run_check: bool = True,
                confirm=None, out=print) -> dict:
    """带校验和交互的升级入口；返回结构化结果（CLI 与测试共用）。"""
    install = Path(install).expanduser().resolve()
    pkg_root = Path(pkg_root).resolve()

    manifest = load_manifest(pkg_root)
    new_version = version_mod.normalize(manifest.get("version"))
    commit = str(manifest.get("commit") or "")
    out(f"[检查] 新版分享包：v{new_version}（提交 {commit[:7] or '未知'}）")
    problems = verify_package(pkg_root, manifest)
    if problems:
        for p in problems:
            out(f"  ✗ {p}")
        raise UpgradeError("新版程序文件校验失败，已停止；请重新下载分享包。")

    errs = inspect_install(install)
    if errs:
        for e in errs:
            out(f"  ✗ {e}")
        raise UpgradeError("旧版目录检查未通过，未做任何修改。")

    if (install / PENDING_NAME).is_file():
        raise UpgradeError(
            "检测到上次升级未完成（.upgrade-pending.json 仍在）。\n"
            "请先运行 upgrade.bat --recover（macOS：upgrade.command --recover）恢复旧版，"
            "再重新执行升级；不要直接覆盖。")

    old_version = read_install_version(install)
    if not old_version:
        raise UpgradeError(
            "无法识别旧版版本号（目录里没有 version.json，也读不到 RELEASE.txt 的提交号）。\n"
            "如果这是很早的分享包，请先确认它确实是 WeiboChatDesk 的安装目录。")
    cmp = version_mod.compare(new_version, old_version)
    if cmp is None:
        raise UpgradeError(f"版本号无法比较：旧版 {old_version} → 新版 {new_version}")
    if cmp <= 0:
        raise UpgradeError(f"新版 {new_version} 不高于旧版 {old_version}，不需要升级。")

    running, (host, port) = service_running(install)
    if running:
        raise UpgradeError(
            f"旧版服务仍在运行（{host}:{port}）。请先在旧版窗口按 Ctrl+C 停止服务，再重新运行升级。")

    summary = {
        "install": str(install), "from_version": old_version, "to_version": new_version,
        "files": len(manifest["files"]) + 1, "backup": "(执行时创建)",
    }
    out("")
    out("升级摘要")
    out(f"  旧版目录：{install}")
    out(f"  版本变化：{old_version} → {new_version}")
    out(f"  程序文件：{summary['files']} 个（按清单校验后替换）")
    out("  保留不动：config.json、data/、profiles/、.venv，以及配置里引用的外部数据库/媒体/Cookie 文件")
    out("")

    if dry_run:
        return {"ok": True, "dry_run": True, **summary}

    if not yes:
        ask = confirm or _ask_confirm
        if not ask("确认升级？旧版程序会被替换（可在 .upgrade-backup-* 里找回）。[y/N] "):
            return {"ok": False, "cancelled": True, **summary}

    result = apply_upgrade(install, pkg_root, manifest, run_check=run_check)
    result.update({k: result.get(k, v) for k, v in summary.items()})
    return result


def _ask_confirm(prompt: str) -> bool:
    try:
        return input(prompt).strip().lower() in ("y", "yes", "是")
    except (EOFError, KeyboardInterrupt):
        return False


def _strip_wrapping_quotes(text: str) -> str:
    """去掉用户粘进来的一对首尾引号（Windows 拖入常见，macOS 也兼容）。"""
    raw = text.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ("'", '"'):
        return raw[1:-1].strip()
    return raw


def _as_existing_dir(text: str) -> Path | None:
    if not text:
        return None
    try:
        path = Path(text)
        return path if path.is_dir() else None
    except (OSError, ValueError):
        return None


def _parse_dragged_path(text: str) -> Path | None:
    """macOS 终端拖入会把空格转义成 ``Weibo\\ Chat``。

    只在原文找不到目录时使用；必须解析出唯一路径且该目录真实存在，否则不采用。
    """
    try:
        parts = shlex.split(text, posix=True)
    except ValueError:
        return None
    if len(parts) != 1:
        return None
    return _as_existing_dir(parts[0])


def _prompt_install_dir() -> Path | None:
    print("请把旧版 WeiboChatDesk 文件夹拖进这个窗口（或直接输入完整路径），回车继续：")
    try:
        raw = input("> ")
    except (EOFError, KeyboardInterrupt):
        return None
    text = _strip_wrapping_quotes(raw)
    if not text:
        return None

    # 先按完整原文找：直接粘贴、Windows 拖入（含空格/中文）都能命中；
    # 目录名本身带反斜杠时也不会被误当成转义。
    direct = _as_existing_dir(text)
    if direct is not None:
        return direct

    # macOS 终端拖入：/Users/wang/Weibo\ Chat → 按 shell 规则还原空格
    if sys.platform == "darwin":
        parsed = _parse_dragged_path(text)
        if parsed is not None:
            return parsed

    # 找不到时仍按原文返回：交给 run_upgrade 里现有的目录检查给出一致报错
    return Path(text)


def main(argv=None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = argparse.ArgumentParser(description="WeiboChatDesk 升级助手（保留配置与聊天数据）")
    parser.add_argument("--install-dir", help="旧版所在目录（缺省时交互输入）")
    parser.add_argument("--yes", "-y", action="store_true", help="不再询问，直接执行")
    parser.add_argument("--dry-run", action="store_true", help="只校验并显示摘要，不改动任何文件")
    parser.add_argument("--no-selfcheck", action="store_true", help="跳过升级后的启动自检（不推荐）")
    parser.add_argument("--recover", action="store_true", help="按上次未完成的备份直接回滚")
    args = parser.parse_args(argv)

    print("=" * 58)
    print(" WeiboChatDesk 升级助手")
    print(" 只替换程序文件；聊天记录、配置、画像和外部数据库都会保留。")
    print("=" * 58)
    try:
        if args.recover:
            install = Path(args.install_dir).expanduser().resolve() if args.install_dir else _prompt_install_dir()
            if install is None:
                print("[取消] 没有选择旧版目录。")
                return 2
            result = recover_pending(install)
            if not result:
                print("[提示] 没有发现未完成的升级。")
                return 0
            if result["errors"]:
                print(f"[未完成] 恢复时仍有 {len(result['errors'])} 个文件失败：")
                for e in result["errors"]:
                    print("  ✗ " + e)
                print("         恢复记录已保留，请修复后再次运行 --recover。")
                return 1
            print(f"[完成] 已按备份恢复：{len(result['restored'])} 个文件，"
                  f"删除 {len(result['removed'])} 个新增文件。")
            return 0

        if args.install_dir:
            install = Path(args.install_dir)
        else:
            install = _prompt_install_dir()
        if install is None or not str(install).strip():
            print("[取消] 没有选择旧版目录。")
            return 2

        pending_exists = (install / PENDING_NAME).is_file()
        if args.dry_run and pending_exists:
            print("[未升级] 检测到上次升级未完成；--dry-run 不会恢复或覆盖任何文件。")
            print("         请先运行 upgrade.bat --recover（macOS：upgrade.command --recover）。")
            return 2
        if not args.dry_run:
            recovered = recover_pending(install)
            if recovered:
                if recovered["errors"]:
                    print(f"[未升级] 上次升级恢复不完整：{len(recovered['errors'])} 个文件失败。")
                    for e in recovered["errors"]:
                        print("  ✗ " + e)
                    print("         恢复记录已保留；请再次运行 --recover 重试。")
                    return 1
                print(f"[恢复] 发现上次未完成的升级，已回滚：{len(recovered['restored'])} 个文件。")

        result = run_upgrade(install, yes=args.yes, dry_run=args.dry_run,
                             run_check=not args.no_selfcheck)
    except UpgradeError as e:
        print(f"\n[未升级] {e}")
        return 2
    except KeyboardInterrupt:
        print("\n[取消] 用户中断。")
        return 2

    if result.get("cancelled"):
        print("[取消] 没有做任何修改。")
        return 2
    if result.get("dry_run"):
        print("[预演] 校验通过，未改动任何文件。去掉 --dry-run 即可执行。")
        return 0
    if not result.get("ok"):
        if result.get("interrupted"):
            print("\n[中断] 已按 Ctrl+C 停止，正在恢复旧版…")
        else:
            print(f"\n[失败] {result.get('error')}")
        rb = result
        if rb.get("rolled_back"):
            print(f"[回滚] 已恢复 {len(rb.get('restored') or [])} 个文件，"
                  f"删除本次新增 {len(rb.get('removed') or [])} 个文件。")
            print(f"        备份保留在：{rb.get('backup')}")
            if rb.get("errors"):
                print("[注意] 以下文件恢复失败：")
                for e in rb["errors"]:
                    print("  ✗ " + e)
            if rb.get("recovery_required"):
                print("[未完成] 回滚没有全部成功，恢复记录已保留（.upgrade-pending.json）。")
                print("         请运行 upgrade.bat --recover 重试；恢复完成前启动自检会拒绝启动。")
        else:
            print("[提示] 未做任何替换，旧版保持原样。")
        return 1

    print("")
    print(f"[完成] 已从 {result['from_version']} 升级到 {result['to_version']}。")
    if result.get("send_enabled") is not None:
        state = "开启" if result["send_enabled"] else "关闭"
        print(f"        配置里原本没有 send_enabled，已按旧版默认值保持发送{state}。")
    print("        聊天记录、配置、画像和外部数据库都没有改动。")
    print(f"        升级备份：{result.get('backup')}")
    print("        接下来双击 start.bat（Windows）或 start.command（macOS）启动。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
