"""Build the Windows x64 desktop preview with an isolated Python runtime."""
import json
import argparse
import hashlib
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


def manifest(stage):
    # Only remove files we actually shipped. Never recursively delete a user-selected path.
    entries = sorted(stage.rglob("*"), key=lambda p: len(p.parts), reverse=True)
    lines = []
    for p in entries:
        rel = str(p.relative_to(stage)).replace("$", "$$")
        op = "RMDir" if p.is_dir() else "Delete"
        lines.append(f'{op} "$INSTDIR\\{rel}"')
    path = stage.parent / "remove-files.nsh"
    path.write_text("\n".join(lines), encoding="utf-8-sig")


def build(compact=False):
    if sys.platform != "win32" or sys.prefix == sys.base_prefix:
        raise SystemExit("Use .venv\\Scripts\\python.exe on Windows")
    subprocess.run(["cargo", "build", "--release", "--locked", "-j", "6"], cwd=HERE, check=True)
    subprocess.run(["cargo", "build", "--release", "--locked", "-j", "6", "--bin", "native"], cwd=HERE / "core", check=True)
    subprocess.run(["cargo", "build", "--release", "--locked", "-j", "6", "--lib", "--features", "bridge"], cwd=HERE / "core", check=True)
    output = OUT / "compact" if compact else OUT
    stage = output / "WeiboChatDesk"
    codec = HERE / "target/codec"
    if compact:
        wheel = codec / "pi_heif-1.4.0-cp314-cp314-win_amd64.whl"
        if hashlib.sha256(wheel.read_bytes()).hexdigest() != "743b971b9c0d35be8435702443596e3e9280084e68fc8d5c4de4b31fb12a1417":
            raise RuntimeError("Unexpected HEIF wheel")
        ffmpeg = codec / "ffmpeg-7.1.3/ffmpeg.exe"
        subprocess.run([ffmpeg, "-version"], stdout=subprocess.DEVNULL, check=True)
    if stage.exists():
        # Never distribute stale content from a previous build.
        stage.rename(output / ("old-" + os.urandom(6).hex()))
    runtime = stage / "runtime"
    copy(HERE / "core/target/release/wcd_core.dll", runtime / "wcd_core.pyd")
    base = Path(sys.base_prefix)
    tag = f"python{sys.version_info.major}{sys.version_info.minor}"
    for file in ("python.exe", "python3.dll", tag + ".dll", "LICENSE.txt", "vcruntime140.dll", "vcruntime140_1.dll"):
        copy(base / file, runtime / file)
    for file in (base / "DLLs").iterdir():
        if compact and file.name.lower().startswith(("tcl", "tk")):
            continue  # Tkinter is not bundled.
        if file.suffix.lower() in {".pyd", ".dll"} and not file.name.startswith(("_test", "_tkinter")):
            copy(file, runtime / "DLLs" / file.name)
    shutil.copytree(base / "Lib", runtime / "Lib",
                    ignore=shutil.ignore_patterns("site-packages", "__pycache__", "test", "tests", "ensurepip", "idlelib", "tkinter", "turtledemo",
                                                 *(["venv", "pydoc_data", "_pyrepl"] if compact else [])))
    # Only ship distributions required by this project, never global site-packages.
    import importlib.metadata as md
    import re
    packages = Path(sys.prefix) / "Lib/site-packages"
    todo = [line.split(">")[0] for line in (ROOT / "requirements.txt").read_text().splitlines() if line and not line.startswith("#")]
    done = set()
    if compact:
        todo.remove("pillow-heif")
        todo.remove("imageio-ffmpeg")
        subprocess.run([sys.executable, "-m", "pip", "install", "--no-index", "--no-deps",
                        "--no-compile", "--target", runtime / "Lib/site-packages", wheel], check=True)
        # pip uses a machine-local file URL in direct_url.json.
        for metadata in (runtime / "Lib/site-packages").glob("pi_heif-*.dist-info/direct_url.json"):
            metadata.unlink()
        copy(ffmpeg, runtime / "media/ffmpeg.exe")
        copy(codec / "ffmpeg-7.1.3/COPYING.GPLv2", runtime / "media/COPYING.GPLv2")
        for notice in ("COPYING", "PATENTS"):
            copy(codec / "ucrt64/share/licenses/dav1d" / notice, runtime / "media" / ("dav1d-" + notice))
        copy(HERE / "build-media.sh", runtime / "media/build-media.sh")
        copy(HERE / "media-packages.sha256", runtime / "media/media-packages.sha256")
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
    copy(HERE / "target/release/storage.exe", stage / "storage.exe")
    copy(HERE / "core/target/release/native.exe", stage / "native.exe")
    copy(HERE / "target/release/weibo-chat-desk.exe", stage / "WeiboChatDesk.exe")
    if not compact:
        os.link(stage / "WeiboChatDesk.exe", stage / "WeiboChatDesk-Demo.exe")
    else:
        # Refuse to produce a compact installer if local codecs or the isolated service fail.
        subprocess.run([sys.executable, "-m", "unittest", "desktop.test_desktop", "desktop.test_media"],
                       env={**os.environ, "WCD_TEST_COMPACT": "1"}, cwd=ROOT, check=True)
    manifest(stage)
    nsis = shutil.which("makensis") or HERE / "target/tools/nsis-3.13/makensis.exe"
    subprocess.run([str(nsis), "/V2", "/DVERSION=" + VERSION,
                    *(["/DCOMPACT"] if compact else []), "installer.nsi"], cwd=HERE, check=True)
    print("Built", output, "packages:", sorted(done))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--compact", action="store_true")
    build(parser.parse_args().compact)
