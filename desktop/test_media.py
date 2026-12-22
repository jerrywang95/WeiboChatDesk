"""Generate fixtures with development tools, then process them in the isolated application."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

from desktop.test_desktop import APP


class OfflineMedia(unittest.TestCase):
    @unittest.skipUnless((APP / "runtime/media/ffmpeg.exe").is_file(), "Build the compact installer first")
    def test_media(self):
        import imageio_ffmpeg
        import pillow_heif
        from PIL import Image
        pillow_heif.register_heif_opener()
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            Image.new("RGB", (128, 96), "teal").save(path / "照片.heic")
            (path / "语音.amr").write_bytes(b"#!AMR\n" + (b"\x3c" + bytes(31)) * 50)
            full = imageio_ffmpeg.get_ffmpeg_exe()
            for codec in ["libx264", "libx265"]:
                subprocess.run([full, "-v", "error", "-f", "lavfi", "-i",
                                "testsrc2=size=320x240:rate=10:duration=2", "-f", "lavfi",
                                "-i", "sine=frequency=440:duration=2", "-c:v", codec,
                                "-preset", "ultrafast", "-c:a", "aac", path / (codec + ".mov")],
                               check=True, timeout=60, capture_output=True)
            subprocess.run([full, "-v", "error", "-display_rotation:v:0", "90",
                            "-i", path / "libx265.mov", "-c", "copy", path / "实况.mp4"],
                           check=True, timeout=30)
            subprocess.run([APP / "runtime/python.exe", "-I", "-B", "-X", "utf8", "-c", CHECK,
                            str(APP), tmp], cwd=path, timeout=90, check=True,
                           env={**os.environ, "PATH": str(APP / "runtime/media")})
            for output in ("libx264.mp4", "libx265.mp4", "upright.mp4"):
                subprocess.run([full, "-v", "error", "-i", path / output, "-map", "0:v",
                                "-map", "0:a", "-f", "null", "-"], timeout=30, check=True)


CHECK = r"""
import io, os, sys, json
from pathlib import Path
root, tmp = map(Path, sys.argv[1:])
sys.path.insert(0, str(root))
cfg = tmp / "config.json"
cfg.write_text(json.dumps(dict(demo_mode=True, db_path=str(tmp/"test.db"), cache_root=str(tmp/"cache"))))
os.environ["WEIBOCHATDESK_CONFIG"] = str(cfg)
from backend import settings
settings.DATA_DIR = tmp
from backend import imaging, send, videofix, main
from PIL import Image
assert Path(main.FFMPEG_BIN).samefile(root / "runtime/media/ffmpeg.exe")
assert Image.open(io.BytesIO(imaging.heic_to_jpeg(Path("照片.heic").read_bytes()))).size == (128,96)
assert main._voice_transcode(Path("语音.amr"), Path("audio.mp3"))
assert Path("audio.mp3").stat().st_size > 1000
for name in ("libx264.mov", "libx265.mov"):
    assert send.probe_video(name)[:2] == (320,240)
    assert send._extract_frame(name, name + ".jpg")
    assert Image.open(name + ".jpg").size == (320,240)
    assert Path(send._to_mp4(name, str(tmp))).is_file()
assert videofix.rotation_of("实况.mp4") != 0
assert videofix.normalize("实况.mp4", "upright.mp4")
assert send.probe_video("upright.mp4")[:2] == (240,320)
assert videofix.rotation_of("upright.mp4") == 0
"""
