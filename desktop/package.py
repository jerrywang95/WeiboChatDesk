"""Build the Windows x64 desktop preview with an isolated Python runtime."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
OUT = HERE / "out"
VERSION = json.loads((HERE / "tauri.conf.json").read_text())["version"]


def copy(src, dest):
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(src, dest)


def build():
    if sys.platform != "win32" or sys.prefix == sys.base_prefix:
        raise SystemExit("Use .venv\\Scripts\\python.exe on Windows")
    subprocess.run(["cargo", "build", "--release", "--locked", "-j", "6"], cwd=HERE, check=True)
    stage = OUT / "WeiboChatDesk"
    if stage.exists():
        # Never distribute stale content from a previous build.
        stage.rename(OUT / ("old-" + os.urandom(6).hex()))
    runtime = stage / "runtime"
    base = Path(sys.base_prefix)
    tag = f"python{sys.version_info.major}{sys.version_info.minor}"
    for file in ("python.exe", "python3.dll", tag + ".dll", "LICENSE.txt", "vcruntime140.dll", "vcruntime140_1.dll"):
        copy(base / file, runtime / file)
    for file in (base / "DLLs").iterdir():
        if file.suffix.lower() in {".pyd", ".dll"} and not file.name.startswith(("_test", "_tkinter")):
            copy(file, runtime / "DLLs" / file.name)
    shutil.copytree(base / "Lib", runtime / "Lib",
                    ignore=shutil.ignore_patterns("site-packages", "__pycache__", "test", "tests", "ensurepip", "idlelib", "tkinter", "turtledemo"))
    # Only ship distributions required by this project, never global site-packages.
    import importlib.metadata as md
    import re
    packages = Path(sys.prefix) / "Lib/site-packages"
    todo = [line.split(">")[0] for line in (ROOT / "requirements.txt").read_text().splitlines() if line and not line.startswith("#")]
    done = set()
    while todo:
        name = todo.pop().lower().replace("_", "-")
        if name in done:
            continue
        done.add(name)
        dist = md.distribution(name)
        for requirement in dist.requires or []:
            if "extra ==" in requirement or "extra==" in requirement:
                continue
            dep = re.match(r"[\w.-]+", requirement)[0]
            try:
                md.distribution(dep)
            except md.PackageNotFoundError:
                if ";" in requirement:
                    continue
                raise
            todo.append(dep)
        for item in dist.files or []:
            src = Path(dist.locate_file(item)).resolve()
            if src.is_relative_to(packages.resolve()) and src.is_file() and src.suffix != ".pyc" and src.name != "direct_url.json":
                copy(src, runtime / "Lib/site-packages" / src.relative_to(packages.resolve()))
    (runtime / (tag + "._pth")).write_text("Lib\nDLLs\nLib/site-packages\n.\n", encoding="ascii")
    for dirname in ("backend", "weibo_im"):
        for f in (ROOT / dirname).glob("*.py"):
            copy(f, stage / dirname / f.name)
    for name in ("backend/emoji_categories.json", "backend/emoji_extra.json", "frontend/index.html",
                 "frontend/app.js", "frontend/style.css", "demo-config.json", "LICENSE",
                 "scripts/make_demo_db.py", "scripts/first_setup.py", "desktop/service.py"):
        copy(ROOT / name, stage / name)
    copy(HERE / "target/release/weibo-chat-desk.exe", stage / "WeiboChatDesk.exe")
    os.link(stage / "WeiboChatDesk.exe", stage / "WeiboChatDesk-Demo.exe")
    nsis = shutil.which("makensis") or HERE / "target/tools/nsis-3.13/makensis.exe"
    subprocess.run([str(nsis), "/V2", "/DVERSION=" + VERSION, "installer.nsi"], cwd=HERE, check=True)
    print("Built", OUT, "packages:", sorted(done))


if __name__ == "__main__":
    build()
