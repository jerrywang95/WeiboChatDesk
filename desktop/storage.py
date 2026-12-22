"""Installer-only storage migration. No network or access to login credentials."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import stat
import sys
import tempfile

LOCATION = "desktop-location.json"
MARK = ".wcd-data"


def ensure_plain(path):
    if path.is_symlink() or path.is_junction():
        raise ValueError("linked directory")
    if path.exists() and getattr(path.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise ValueError("reparse point")


def check_path(path):
    if not path.is_absolute() or path == Path(path.anchor) or ".." in path.parts or str(path).startswith("\\\\"):
        raise ValueError("unsafe path")
    for part in (*path.parents, path):
        ensure_plain(part)


def current(base):
    ptr = base / LOCATION
    ensure_plain(ptr)
    if not ptr.exists():
        return base, None
    cfg = json.loads(ptr.read_text("utf8"))
    root = Path(cfg["path"])
    check_path(root)
    ensure_plain(root / MARK)
    if not re.fullmatch("[a-f0-9]{32}", cfg["id"]) or (root / MARK).read_text("ascii") != cfg["id"]:
        raise ValueError("unrecognized data directory")
    return root, cfg["id"]


def owned(root):
    if not root.is_dir():
        return []
    folders = []
    ensure_plain(root / "offline")
    candidates = [p for p in root.iterdir() if re.fullmatch(r"account-[0-9]+|login-webview|preview", p.name)]
    candidates.extend(p for p in (root / "offline/preview", root / "offline/shell") if p.exists())
    for path in candidates:
        ensure_plain(path)
        if not path.is_dir():
            raise ValueError("unexpected file")
        if path.name.startswith("account-") and not (path / "config.json").exists() and not (path / "messages.db").exists():
            if any(x.name != "webview" for x in path.iterdir()):
                raise ValueError("unrecognized account")
        for parent, dirs, files in path.walk(on_error=raise_error):
            for child in dirs + files:
                ensure_plain(parent / child)
        folders.append(path)
    return folders


def raise_error(error):
    raise error


def digest(p):
    with p.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").digest()


def verified_copy(src, dst):
    shutil.copy2(src, dst)
    if digest(Path(src)) != digest(Path(dst)):
        raise OSError("copy mismatch")
    return dst


def configure(base, program, dest):
    for path in (base, program, dest):
        check_path(path)
    old, token = current(base)
    if any(program.is_relative_to(x) or x.is_relative_to(program) for x in (base, old, dest)):
        raise ValueError("overlapping program and data")
    if dest == old and token:
        return
    if dest != old:
        for x in (base, old):
            if dest == base and x == base:
                continue
            if dest.is_relative_to(x) or x.is_relative_to(dest):
                raise ValueError("nested storage")
        if dest.exists() and (owned(dest) if dest == base else any(dest.iterdir())):
            raise ValueError("choose an empty directory")
    base.mkdir(parents=True, exist_ok=True)
    dest.mkdir(parents=True, exist_ok=True)
    ensure_plain(dest / MARK)
    if (dest / MARK).exists():
        raise ValueError("existing marker")
    key = secrets.token_hex(16)
    data = json.dumps({"path": str(dest), "id": key}, ensure_ascii=False)
    with tempfile.TemporaryDirectory(dir=dest, prefix=".wcd-copy-") as tmp:
        stage = Path(tmp)
        originals = owned(old) if dest != old else []
        if originals:
            for folder in originals:
                shutil.copytree(folder, stage / folder.relative_to(old), copy_function=verified_copy)
        moved = []
        created = []
        archived = []
        backup = old / ("WeiboChatDesk-backup-" + key[:10])
        temp_ptr = base / (LOCATION + "." + key)
        try:
            temp_ptr.write_text(data, encoding="utf8")
            for folder in originals:
                child = stage / folder.relative_to(old)
                new = dest / folder.relative_to(old)
                if not new.parent.exists():
                    new.parent.mkdir()
                    created.append(new.parent)
                child.rename(new)
                moved.append(new)
            (dest / MARK).write_text(key, encoding="ascii")
            if originals or token:
                backup.mkdir()
                for source in originals + ([old / MARK] if token else []):
                    archive = backup / source.relative_to(old)
                    archive.parent.mkdir(exist_ok=True)
                    source.rename(archive)
                    archived.append(source)
            temp_ptr.replace(base / LOCATION)
        except Exception:
            for source in reversed(archived):
                (backup / source.relative_to(old)).rename(source)
            temp_ptr.unlink(missing_ok=True)
            (dest / MARK).unlink(missing_ok=True)
            for child in moved:
                child.rename(stage / child.relative_to(dest))
            for parent in created:
                parent.rmdir()
            raise


def purge(base, expected):
    check_path(base)
    root, key = current(base)
    if not key or root != expected:
        raise ValueError("wrong directory")
    for folder in owned(root):
        shutil.rmtree(folder)
    (base / LOCATION).unlink()
    (root / MARK).unlink()


def main():
    action, anchor, directory = sys.argv[1:4]
    base = Path(anchor)
    check_path(base)
    with ExitStack() as stack:
        import msvcrt
        for name in ("instance.lock", "offline/instance.lock"):
            p = base / name
            if p.is_file():
                f = stack.enter_context(p.open("r+b"))
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
        if action == "configure":
            configure(base, Path(__file__).resolve().parents[1], Path(directory))
        elif action == "purge":
            purge(base, Path(directory))
        else:
            raise ValueError("unknown action")


if __name__ == "__main__":
    main()
