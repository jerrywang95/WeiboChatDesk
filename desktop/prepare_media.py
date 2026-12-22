"""Build-time only. Nothing here runs in the installer or the desktop app."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
from urllib.request import urlopen

HERE = Path(__file__).resolve().parent
CACHE = HERE / "target/codec"


def fetch(url, name, digest):
    path = CACHE / name
    if not path.exists():
        print("Fetching", name, flush=True)
        part = path.with_suffix(".partial")
        with urlopen(url, timeout=120) as src, part.open("wb") as out:
            shutil.copyfileobj(src, out)
        if hashlib.sha256(part.read_bytes()).hexdigest() != digest:
            raise ValueError(name)
        part.replace(path)
    elif hashlib.sha256(path.read_bytes()).hexdigest() != digest:
        raise ValueError(f"Unexpected checksum for {path}")
    return path


def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    git_bash = Path(os.environ.get("PROGRAMFILES", "C:/Program Files")) / "Git/bin/bash.exe"
    for line in (HERE / "media-packages.sha256").read_text().splitlines():
        digest, relative = line.split()
        make = relative.startswith("msys/")
        name = "make.pkg.tar.zst" if make else Path(relative).name
        archive = fetch("https://repo.msys2.org/" + relative, name, digest)
        subprocess.run(["tar", "-xf", archive, *(["usr/bin/make.exe"] if make else [])],
                       cwd=CACHE, check=True)
    shutil.copy2(CACHE / "usr/bin/make.exe", CACHE / "ucrt64/bin/make.exe")
    archive = fetch("https://ffmpeg.org/releases/ffmpeg-7.1.3.tar.xz", "ff.tar.xz",
                    "f0bf043299db9e3caacb435a712fc541fbb07df613c4b893e8b77e67baf3adbe")
    subprocess.run(["tar", "-xf", archive], cwd=CACHE, check=True)
    subprocess.run([sys.executable, "-m", "pip", "download", "--no-deps", "--only-binary=:all:",
                    "pi-heif==1.4.0", "-d", CACHE], check=True)
    script = CACHE / "build.sh"
    script.write_text((HERE / "build-media.sh").read_text(), newline="\n")
    subprocess.run([git_bash, "./build.sh"], cwd=CACHE, check=True)


if __name__ == "__main__":
    main()
