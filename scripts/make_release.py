# -*- coding: utf-8 -*-
"""从**已提交的 Git 树**打包分享包（不读工作区未跟踪文件，也不读本机配置）。

安全约束：
  * 只打包 `git ls-tree` 里明确允许的路径（白名单目录/文件）；
  * 命中数据库/凭证/密钥/抓包等敏感路径或扩展名时直接报错，不静默跳过；
  * 不读取 config.json、data/、profiles/、.snapshots/，也不回落外部爬虫源码；
  * ZIP 根目录固定为 WeiboChatDesk/，并写入 RELEASE.txt 说明所基于的 commit。

运行：
  .venv\\Scripts\\python.exe scripts\\make_release.py            # 默认 HEAD
  .venv\\Scripts\\python.exe scripts\\make_release.py --ref v1.0 # 指定 tag/branch/commit
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import zipfile
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "dist"
ZIP_ROOT = "WeiboChatDesk"

INCLUDE_DIRS = {"backend", "frontend", "weibo_im", "docs", "scripts", "tests"}
INCLUDE_FILES = {
    "start.command", "setup.command", "demo.command",
    "start.bat", "setup.bat", "demo.bat", "demo-config.json",
    "start-background.vbs", "stop.bat",
    "upgrade.bat", "upgrade.command",
    "backfill.py", "config.example.json", "requirements.txt",
    "README.md", "LICENSE", ".gitignore", ".gitattributes",
}
REQUIRED = {
    "backend/tlschain.py",
    "start.command", "setup.command", "demo.command", "scripts/launch_macos.sh",
    "start.bat", "setup.bat", "demo.bat", "demo-config.json",
    "start-background.vbs", "stop.bat",
    "upgrade.bat", "upgrade.command", "scripts/upgrade.py",
    "backfill.py", "config.example.json", "requirements.txt", "README.md",
    "LICENSE", "backend/main.py", "weibo_im/__init__.py",
    "scripts/first_setup.py", "scripts/check_ready.py", "scripts/check_deps.py",
    # 后台启动/停止 + 官方收藏：入口脚本依赖的模块必须一起进包，否则解压后点开就报 ImportError
    "scripts/launch_background.py", "scripts/stop_background.py",
    "scripts/_procutil.py",
    "backend/stickers.py", "backend/official_stickers.py", "backend/videofix.py",
    "docs/CHANGELOG.md", "tests/test_onboarding.py", "tests/_env.py",
    "tests/test_official_stickers.py", "tests/test_background_scripts.py",
    "tests/test_shutdown_e2e.py", "tests/official_ui.test.js", "tests/unread_race.test.js",
    "tests/narrow_panel.browser.test.js", "tests/restart_identity.browser.test.js",
    "tests/final_state.browser.test.js", "tests/test_cred_snapshot.py",
    "tests/test_live_video_rotate.py",
}
# 打包时生成、不来自 Git 树：升级助手靠它们识别版本并校验程序文件
VERSION_ENTRY = "version.json"
MANIFEST_ENTRY = "upgrade-manifest.json"
RELEASE_ENTRY = "RELEASE.txt"
HELP_ENTRY = "首次使用说明.txt"


DENY_PARTS = {"data", "dist", "profiles", ".venv", ".snapshots", "__pycache__",
              ".git", ".idea", ".vscode", "media"}
DENY_NAMES = {"config.json", "config.local.json", ".env", ".netrc", "cookies.txt",
              "cookie.env", "weibo_im.db"}
DENY_SUFFIXES = (
    ".db", ".db-wal", ".db-shm", ".db-journal", ".sqlite", ".sqlite3",
    ".sqlite-wal", ".sqlite-shm", ".sqlite3-wal", ".sqlite3-shm",
    ".env", ".pem", ".key", ".pfx", ".p12", ".har", ".log", ".pyc", ".pyo",
    ".zip", ".part", ".cookie", ".cookies", ".token",
)
DENY_NAME_PARTS = ("cookie", "secret", "private-key")
# 拼接成两段，避免本脚本自身的源码被内容自检误判为私钥
PRIVATE_KEY_MARKERS = (
    b"BEGIN RSA " + b"PRIVATE KEY",
    b"BEGIN DSA " + b"PRIVATE KEY",
    b"BEGIN EC " + b"PRIVATE KEY",
    b"BEGIN OPENSSH " + b"PRIVATE KEY",
    b"BEGIN PGP " + b"PRIVATE KEY",
    b"BEGIN ENCRYPTED " + b"PRIVATE KEY",
    b"BEGIN PRIVATE " + b"KEY",
)

# 账号会话/凭证的内容特征：命中即拒绝打包（只打印文件路径，不打印命中的内容）。
# 阈值按真实凭证的长度定（微博移动端 gsid 通常 80~110 字符），
# 测试夹具用明显更短的合成值，不会被误判。
_SECRET_PATTERNS: tuple[tuple[str, re.Pattern], ...] = (
    ("移动端会话 gsid（_2A…）", re.compile(rb"_2A[0-9A-Za-z_\-]{40,}")),
    ("gsid 赋值", re.compile(rb"(?i)\bgsid\b\s*[:=]\s*[\"'][0-9A-Za-z_.\-]{32,}[\"']")),
    ("会话签名赋值", re.compile(rb"(?i)\b(?:signature|sign|sig)\b\s*[:=]\s*[\"'][0-9a-fA-F]{16,}[\"']")),
)
_SUB_COOKIE_RE = re.compile(rb"SUB[=:][\"']?([0-9A-Za-z_%\-]{12,})")


def _secret_hits(data: bytes) -> list[str]:
    """返回命中的凭证特征名；空列表表示没发现问题。"""
    hits: list[str] = []
    for label, pat in _SECRET_PATTERNS:
        if pat.search(data):
            hits.append(label)
    for m in _SUB_COOKIE_RE.finditer(data):
        val = m.group(1)
        # 真实微博 Cookie 的值是大小写+数字混合；测试夹具（test_cookie_value）是小写+下划线
        if re.search(rb"[A-Z]", val) and re.search(rb"[0-9]", val):
            hits.append("微博登录 Cookie（SUB=…）")
            break
    return hits

HELP_TEXT = """WeiboChatDesk · 微博群聊本地工具（分享包）
====================================================

这是什么？
  把你加入的微博群聊消息归档到本机，并用一个网页界面浏览：历史秒开、
  实时接收新消息、搜索、引用跳转、撤回存档等。完全本地运行，数据不上传；
  新装默认开启真实发送（config.json 里 send_enabled=true，不想用可改成 false）。

使用步骤
  macOS：安装 Python 3.10+，双击 setup.command 配置、start.command 启动；
  无账号预览双击 demo.command。具体权限与终端操作见 docs/WEB.md。
  以下 .bat 步骤适用于 Windows。
  1. 安装 Python 3.10+（安装时勾选「Add python.exe to PATH」）。
  2. 双击 setup.bat：粘贴你自己的微博 Cookie，并选择想监控的群。
     选 2 个群可解锁「合并时间线」双栏视图。
     Cookie 是你账号的登录凭证：只保存在本机，请勿发给任何人。
  3. 双击 start.bat 启动，浏览器访问窗口里打印的地址
     （默认 http://127.0.0.1:8766/；按 Ctrl+C 停止服务）。

  想先不登录看看界面：双击 demo.bat（独立示例数据，不联网、不读写真实配置）。

说明
  * start/setup/demo 会先检查依赖是否已装齐，已装齐不会重复安装。
  * 配置损坏或未完成时，启动前自检会提示重新运行 setup.bat（Windows）或 setup.command（macOS）。
  * 升级到新版：解压新分享包后，双击 upgrade.bat（Windows）或 upgrade.command（macOS）；
    按提示选择旧版目录。只替换程序文件，聊天记录、配置和外部数据库都会保留，失败自动回滚。
  * 数据都在本目录 data/ 下；删除该目录即清空（请先确认不再需要）。
  * 详细功能与配置见 README.md 与 docs/。
"""


def _git(*args: str, binary: bool = False):
    cmd = ["git", "-C", str(ROOT), *args]
    try:
        r = subprocess.run(cmd, check=True, stdout=subprocess.PIPE,
                           stderr=subprocess.PIPE)
    except FileNotFoundError:
        raise SystemExit("[错误] 找不到 git，无法从已提交的 Git 树打包。")
    except subprocess.CalledProcessError as e:
        msg = (e.stderr or b"").decode("utf-8", "replace").strip()
        raise SystemExit(f"[错误] git 命令失败：{' '.join(args)}\n{msg}")
    return r.stdout if binary else r.stdout.decode("utf-8", "replace")


def resolve_commit(ref: str) -> tuple[str, int]:
    sha = _git("rev-parse", "--verify", f"{ref}^{{commit}}").strip()
    if not sha:
        raise SystemExit(f"[错误] 无法解析 Git 引用：{ref}")
    ts = int(_git("show", "-s", "--format=%ct", sha).strip())
    return sha, ts


def tree_paths(commit: str) -> list[str]:
    raw = _git("ls-tree", "-r", "-z", "--name-only", commit)
    return [p for p in raw.split("\0") if p]


def _is_config_backup(name: str) -> bool:
    """config.json 的本地备份/临时变体（config.example.json 是模板，必须放行）。"""
    low = (name or "").lower()
    if low == "config.example.json":
        return False
    if low == "config.json":
        return True
    if any(low.startswith("config.json" + sep) for sep in (".", "-", "_", "~")):
        return True
    # config.bak.json / config.backup.old.json / config_local.json ...
    return bool(re.fullmatch(r"config[._\-\s].*\.json", low))


def _is_sensitive(path: str) -> bool:
    """任何路径组件一律按小写比较：Windows/大小写混写的目录同样拦截。"""
    p = PurePosixPath(path)
    parts = [part.lower() for part in p.parts]
    low = p.name.lower()
    if any(part in DENY_PARTS for part in parts):
        return True
    if low in DENY_NAMES or _is_config_backup(low):
        return True
    # .env 及其变体：.env.local / .env.production / cookie.env.bak ...
    if any(part == ".env" or part.startswith(".env.") for part in parts):
        return True
    # 数据库与 SQLite sidecar：*.db-wal / *.db-backup / *.sqlite3-shm / sqlite* 等
    if ".db-" in low or ".db." in low or ".sqlite" in low or low.startswith("sqlite"):
        return True
    if low.endswith(DENY_SUFFIXES):
        return True
    if any(k in low for k in DENY_NAME_PARTS):
        return True
    return False


def _allowed(path: str) -> bool:
    if path in INCLUDE_FILES:
        return True
    parts = PurePosixPath(path).parts
    return bool(parts) and parts[0] in INCLUDE_DIRS


BAT_SUFFIXES = (".bat", ".cmd")
_EOL_RE = re.compile(rb"\r\n|\r|\n")


def _crlf(data: bytes) -> bytes:
    """批处理文件统一成 CRLF 行尾。

    Git blob 是 LF（.gitattributes 的 eol=crlf 只在 checkout 时生效），
    而 cmd.exe 解析 LF 结尾的 .bat 会把命令行截断/吞字符，
    因此打包时对 .bat/.cmd 的原始字节做换行规范化：只动换行，不改编码、不加 BOM。
    """
    return _EOL_RE.sub(b"\r\n", data)


def _needs_crlf(path: str) -> bool:
    return path.lower().endswith(BAT_SUFFIXES)


def _zip_info(arc: str, timestamp: int) -> zipfile.ZipInfo:
    dt = time.gmtime(max(timestamp, 315532800))[:6]      # ZIP 最早 1980-01-01
    zi = zipfile.ZipInfo(arc, date_time=dt)
    zi.compress_type = zipfile.ZIP_DEFLATED
    zi.create_system = 3  # Unix permissions, including double-clickable Mac launchers
    mode = 0o755 if arc.endswith((".command", ".sh")) else 0o644
    zi.external_attr = (0o100000 | mode) << 16
    return zi


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


_RELEASE_TAG_RE = re.compile(r"^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.\-]+)?)$")


def resolve_release_version(commit: str, override: str = "") -> tuple[str, str]:
    """发布版本来自 tag（v0.2.0 → 0.2.0）；没有 tag 时打成开发版，不参与升级比较。"""
    if override:
        raw = override.strip()
        tag = raw if raw[:1] in ("v", "V") else "v" + raw
        m = _RELEASE_TAG_RE.match(tag)
        if not m:
            raise SystemExit(f"[错误] 版本号格式不正确：{override}（示例：v0.3.0）")
        return m.group(1), tag
    try:
        tags = _git("tag", "--points-at", commit).split()
    except Exception:
        tags = []          # 没有 git tag（或测试用的假 git）：按开发版打包
    for tag in tags:
        m = _RELEASE_TAG_RE.match(tag)
        if m:
            return m.group(1), tag
    return "0.0.0-dev", ""


def _missing_hint(missing) -> list[str]:
    """把「缺哪些必需文件」翻译成可操作的提示：是没提交，还是根本不存在。"""
    out = []
    for p in sorted(missing):
        exists = (ROOT / p).is_file()
        out.append(f"{p}（{'工作区有，但不在所选提交里 —— 先提交再打包' if exists else '仓库里没有这个文件'}）")
    return out


_IMPORT_STMT_RE = re.compile(
    rb"^[ \t]*from[ \t]+(\.*)([A-Za-z_][\w.]*)?[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)",
    re.MULTILINE)
_PLAIN_IMPORT_RE = re.compile(rb"^[ \t]*import[ \t]+([A-Za-z_][\w.]*)", re.MULTILINE)


def _import_names(blob: bytes) -> list[str]:
    """``(a, b as c, *)`` → ["a", "b"]（丢掉别名、星号）。"""
    text = blob.decode("ascii", "ignore").strip().strip("()")
    out = []
    for part in text.split(","):
        name = part.strip().split(" as ")[0].strip()
        if not name or name == "*" or not re.fullmatch(r"[A-Za-z_]\w*", name):
            continue
        out.append(name)
    return out


def _module_exists(target: str, packaged: set) -> bool:
    return f"{target}.py" in packaged or f"{target}/__init__.py" in packaged


def _module_gaps(entries) -> list[str]:
    """包内模块的 import 完整性：``backend.main`` 引用的本地模块必须也在包里。

    只检查包内（``backend`` / ``weibo_im`` / ``scripts`` …）的绝对导入和 ``from . import x``
    形式的相对导入。目的是拦住「新加的模块没进白名单 / 没提交」导致的解压后
    ImportError（``official_stickers`` 就是这样漏掉的）。
    """
    packaged = {p for p, _d in entries if p.endswith(".py")}
    tops = {PurePosixPath(p).parts[0] for p in packaged if "/" in p}
    gaps: dict[str, set] = {}

    def gap(path, msg):
        gaps.setdefault(path, set()).add(msg)

    for path, data in entries:
        if not path.endswith(".py") or "/" not in path:
            continue
        text = data.replace(b"\r\n", b"\n") if isinstance(data, bytes) else data
        here = PurePosixPath(path).parent

        for m in _IMPORT_STMT_RE.finditer(text):
            dots = m.group(1).count(b".")
            mod = (m.group(2) or b"").decode("ascii", "ignore")
            names = _import_names(m.group(3) or b"")
            if dots:
                base = here
                for _ in range(max(0, dots - 1)):
                    base = base.parent
                prefix = str(base) if str(base) != "." else ""
                modpath = f"{prefix}/{mod.replace('.', '/')}" if mod else prefix
            else:
                if not mod or mod.split(".")[0] not in tops:
                    continue                      # 标准库 / 第三方
                modpath = mod.replace(".", "/")
            if not modpath:
                continue
            if not _module_exists(modpath, packaged):
                # `from backend import main`：backend 是命名空间包，没有 __init__.py
                if not any(p.startswith(modpath.rstrip("/") + "/") for p in packaged):
                    gap(path, f"import {modpath} 在包里没有对应文件")
                    continue
                pkg_dir = True
            else:
                pkg_dir = f"{modpath}/__init__.py" in packaged
            if not pkg_dir or not names:
                continue
            for name in names:
                target = f"{modpath}/{name}"
                if not _module_exists(target, packaged) and \
                        not any(p.startswith(target + "/") for p in packaged):
                    gap(path, f"from {modpath} import {name}：包里没有 {target}.py")

        for m in _PLAIN_IMPORT_RE.finditer(text):
            mod = m.group(1).decode("ascii", "ignore")
            if mod.split(".")[0] not in tops:
                continue
            target = mod.replace(".", "/")
            if not _module_exists(target, packaged) and \
                    not any(p.startswith(target + "/") for p in packaged):
                gap(path, f"import {mod} 在包里没有对应文件")

    return [f"{p} → {'；'.join(sorted(msgs))}" for p, msgs in sorted(gaps.items())]


def build(ref: str = "HEAD", version_override: str = "",
          *, verify: bool = True, check_only: bool = False) -> Path | None:
    commit, commit_ts = resolve_commit(ref)
    short = commit[:7]
    release_version, release_tag = resolve_release_version(commit, version_override)
    paths = tree_paths(commit)
    # 先对**整棵 Git 树**做敏感检查（不限于白名单），这样即使 config.json / data/
    # 等原本就不会被收录，只要它们被误提交了也会明确报错，而不是静默跳过。
    sensitive = [p for p in paths if _is_sensitive(p)]
    if sensitive:
        raise SystemExit("[错误] 已提交的 Git 树里出现敏感路径/文件类型，拒绝打包：\n  "
                         + "\n  ".join(sensitive))

    chosen = [p for p in paths if _allowed(p)]

    missing = sorted(REQUIRED - set(chosen))
    if missing:
        raise SystemExit("[错误] 发布包缺少必要文件：\n  " + "\n  ".join(_missing_hint(missing))
                         + "\n  提示：打包只读所选提交，工作区里未提交的新文件不会进包。")

    OUT_DIR.mkdir(exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M")
    zip_path = OUT_DIR / f"WeiboChatDesk-share-{stamp}-{short}.zip"
    # 先全部读出并校验，再创建 ZIP：避免中途失败留下半截包
    entries: list[tuple[str, bytes]] = []
    for p in chosen:
        data = _git("show", f"{commit}:{p}", binary=True)
        if any(m in data for m in PRIVATE_KEY_MARKERS):
            raise SystemExit(f"[错误] 文件内容疑似包含私钥，拒绝打包：{p}")
        hits = _secret_hits(data)
        if hits:
            # 只报告位置和类型，绝不把命中的凭证内容打到日志/终端
            raise SystemExit(f"[错误] 文件内容疑似包含账号凭证（{'、'.join(hits)}），拒绝打包：{p}")
        if _needs_crlf(p):
            data = _crlf(data)
        entries.append((p, data))

    gaps = _module_gaps(entries)
    if gaps:
        raise SystemExit("[错误] 包内模块引用不完整（解压后会 ImportError）：\n  "
                         + "\n  ".join(gaps))

    if check_only:
        print(f"[检查] 通过：{len(entries)} 个文件，基于 commit {commit}"
              f"（{release_version}{'/' + release_tag if release_tag else '/开发构建'}）")
        return None

    # 版本信息：正式包的版本号和提交号由打包脚本写入，升级助手据此比较
    version_info = {
        "version": release_version,
        "tag": release_tag,
        "commit": commit,
        "built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "source": "release" if release_tag else "dev",
    }
    entries.append((VERSION_ENTRY,
                    (json.dumps(version_info, ensure_ascii=False, indent=2) + "\n").encode("utf-8")))

    release = (
        f"WeiboChatDesk 分享包\n"
        f"版本：{release_version}{('（' + release_tag + '）') if release_tag else '（开发构建）'}\n"
        f"源码提交：{commit}\n"
        f"短提交：{short}\n"
        f"打包时间：{time.strftime('%Y-%m-%d %H:%M:%S')}\n"
        f"内容来源：git ls-tree 白名单（不包含工作区未跟踪文件/本地配置）\n"
        f"升级入口：upgrade.bat（Windows）/ upgrade.command（macOS）\n"
        f"文件数：{len(entries)}\n"
    )
    entries.append((RELEASE_ENTRY, release.encode("utf-8")))
    entries.append((HELP_ENTRY, HELP_TEXT.encode("utf-8")))

    # 文件清单：升级助手按它校验新版程序文件（不含清单自身）
    manifest = {
        "format": 1,
        "version": release_version,
        "tag": release_tag,
        "commit": commit,
        "files": {p: {"size": len(data), "sha256": _sha256(data)} for p, data in entries},
    }
    entries.append((MANIFEST_ENTRY,
                    (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8")))

    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for p, data in entries:
            z.writestr(_zip_info(f"{ZIP_ROOT}/{p}", commit_ts), data)

    if verify:
        _verify_package(zip_path)

    print(f"[完成] 打包完成：{zip_path}")
    print(f"  版本 {release_version}（{release_tag or '开发构建'}）基于 commit {commit}")
    print(f"  文件数 {len(entries)} | 压缩包 {zip_path.stat().st_size / 1024:.0f} KB")
    print("  校验：解压后可运行 start.bat / demo.bat（Windows）或 start.command / demo.command（macOS）；"
          "升级入口 upgrade.bat / upgrade.command；测试见 docs/WEB.md。")
    return zip_path


_VERIFY_CFG = {
    "db_path": "",            # 由 _verify_package 填成临时路径
    "crawler_project_dir": "",
    "host": "127.0.0.1",
    "port": 8766,
    "watched_gids": [],
    "live_enabled": False,
    "download_media": False,
    "send_enabled": False,
}


def _verify_package(zip_path: Path) -> None:
    """解压到临时目录做真机校验：清单哈希、语法、``import backend.main``。

    分享包最常见的「解压后打不开」就是少了一个模块（或 .py 损坏）。
    这里不启动服务、不联网、不读用户数据，只在临时目录里导入一次。
    """
    import tempfile

    problems: list[str] = []
    with zipfile.ZipFile(zip_path) as z:
        names = z.namelist()
        try:
            manifest = json.loads(z.read(f"{ZIP_ROOT}/{MANIFEST_ENTRY}").decode("utf-8"))
        except Exception as e:
            raise SystemExit(f"[错误] 发布包里的 {MANIFEST_ENTRY} 读不出来：{e}")
        files = manifest.get("files") or {}
        for rel, meta in files.items():
            arc = f"{ZIP_ROOT}/{rel}"
            if arc not in names:
                problems.append(f"{rel}：清单里有、压缩包缺")
                continue
            if _sha256(z.read(arc)) != meta.get("sha256"):
                problems.append(f"{rel}：内容与清单哈希不一致")
        for rel in REQUIRED:
            if f"{ZIP_ROOT}/{rel}" not in names:
                problems.append(f"{rel}：必需文件缺失")
    if problems:
        raise SystemExit("[错误] 发布包自检失败：\n  " + "\n  ".join(problems))

    with tempfile.TemporaryDirectory(prefix="wcd-verify-") as tmp:
        root = Path(tmp)
        with zipfile.ZipFile(zip_path) as z:
            z.extractall(root)
        pkg = root / ZIP_ROOT
        # 1) 语法：所有 .py 都必须能编译（截断/编码问题在这里就会暴露）
        bad = []
        for p in pkg.rglob("*.py"):
            try:
                compile(p.read_bytes(), str(p), "exec")
            except SyntaxError as e:
                bad.append(f"{p.relative_to(pkg)}: {e.msg}（第 {e.lineno} 行）")
        if bad:
            raise SystemExit("[错误] 发布包里的 Python 文件无法编译：\n  " + "\n  ".join(bad))

        # 2) 导入：真的用随包的模块把 backend.main 导一遍
        cfg = dict(_VERIFY_CFG)
        cfg["db_path"] = str(root / "verify.db")
        cfg["media_root"] = str(root / "media")
        cfg["cache_root"] = str(root / "cache")
        cfg["read_state_db"] = str(root / "read_state.db")
        cfg["cookie_env_path"] = str(root / "cookie.env")
        (root / "verify-config.json").write_text(json.dumps(cfg), encoding="utf-8")
        env = {k: v for k, v in os.environ.items()
               if not k.startswith("WEIBOCHATDESK_")}
        env.update({"PYTHONUTF8": "1", "PYTHONPATH": str(pkg),
                    "WEIBOCHATDESK_CONFIG": str(root / "verify-config.json"),
                    "WEIBOCHATDESK_NO_UPDATE_CHECK": "1",
                    "WEIBOCHATDESK_OPEN_BROWSER": "0"})
        try:
            r = subprocess.run([sys.executable, "-c", "import backend.main"],
                               cwd=str(pkg), env=env, capture_output=True,
                               text=True, encoding="utf-8", errors="replace", timeout=120)
        except Exception as e:
            raise SystemExit(f"[错误] 发布包导入自检无法执行：{type(e).__name__}: {e}")
        if r.returncode != 0:
            tail = (r.stderr or r.stdout or "").strip().splitlines()[-8:]
            raise SystemExit("[错误] 发布包解压后 import backend.main 失败：\n  "
                             + "\n  ".join(tail))
    print("[检查] 解压自检通过：清单哈希、语法、import backend.main")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="从已提交的 Git 树打包分享包")
    ap.add_argument("--ref", default="HEAD", help="要打包的提交/tag/分支（默认 HEAD）")
    ap.add_argument("--version", default="",
                    help="覆盖版本号（默认取提交上的 vX.Y.Z 标签；没有标签则为开发版）")
    ap.add_argument("--check", action="store_true",
                    help="只做打包前检查（敏感路径/凭证/必需文件/模块完整性），不生成 ZIP")
    ap.add_argument("--no-verify", action="store_true",
                    help="跳过解压自检（默认会解压并 import backend.main）")
    args = ap.parse_args(argv)
    build(args.ref, args.version, verify=not args.no_verify, check_only=args.check)
    return 0


if __name__ == "__main__":
    sys.exit(main())
