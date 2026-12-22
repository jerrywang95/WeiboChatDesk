"""Build a portable offline demo without a Python runtime."""
from pathlib import Path
import hashlib
import subprocess
import zipfile
import tempfile
import shutil

HERE = Path(__file__).resolve().parent
OUT = HERE / "out/native"
DEMO = "WeiboChatDesk-Demo.exe"

def package():
    for root, name in [(HERE, "weibo-chat-desk"), (HERE/"core", "native")]:
        subprocess.run(["cargo","build","--locked","--release","--bin",name],cwd=root,check=True)
    OUT.mkdir(parents=True,exist_ok=True)
    archive=OUT/"WeiboChatDesk-0.6.0-Rust-Demo-x64.zip"
    with tempfile.TemporaryDirectory(dir=OUT) as tmp:
        folder=Path(tmp)
        shutil.copy2(HERE/"target/release/weibo-chat-desk.exe",folder/DEMO)
        shutil.copy2(HERE/"core/target/release/native.exe",folder/"native.exe")
        shutil.copy2(HERE.parent/"LICENSE",folder/"LICENSE")
        (folder/"说明.txt").write_text("解压后打开 WeiboChatDesk-Demo.exe，保留同目录的 native.exe。\n"
          "此版本只包含本地示例消息，没有扫码登录、真实收发和联网功能。需要 Windows x64 和 WebView2。\n",encoding="utf-8-sig")
        with zipfile.ZipFile(archive,"w",zipfile.ZIP_DEFLATED,compresslevel=9) as z:
            for file in sorted(folder.iterdir()):
                z.write(file,file.name)
        with zipfile.ZipFile(archive) as z:
            assert z.testzip() is None
            assert set(z.namelist())=={DEMO,"native.exe","LICENSE","说明.txt"}
    (OUT/"SHA256SUMS.txt").write_text(hashlib.sha256(archive.read_bytes()).hexdigest()+"  "+archive.name+"\n",encoding="ascii")
    print(archive,archive.stat().st_size)

if __name__=="__main__":
    package()
