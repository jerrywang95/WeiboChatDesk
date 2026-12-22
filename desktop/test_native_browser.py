"""Launch Chromium against the unmodified embedded offline page."""
import json
import subprocess
import tempfile
import re
from pathlib import Path

def main():
    root = Path(__file__).resolve().parent
    exe = root / "core/target/release/native.exe"
    chrome = subprocess.check_output(["node","-e","console.log(require('./tests/_chrome').findChrome())"], cwd=root.parent, encoding="utf8").strip()
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as temp:
        with subprocess.Popen([exe, temp],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as proc:
            proc.stdin.write(b'{"action":"demo"}\n')
            proc.stdin.flush()
            url=json.loads(proc.stdout.readline())["url"]
            try:
                page=subprocess.run([chrome,"--headless","--disable-gpu","--disable-background-networking",
                    "--no-first-run","--no-default-browser-check","--user-data-dir="+str(Path(temp)/"browser"),
                    "--virtual-time-budget=6500","--dump-dom",url],stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=35,check=True)
                html=page.stdout.decode("utf8")
                count=len(re.findall(r'class="msg(?: |")',html))
                print("Rendered messages",count)
                assert count>5 and "示例群 · 产品部" in html and "示例群 · 闲聊" in html,html[:480]
            finally:
                proc.stdin.close()
                proc.wait(timeout=8)

if __name__=="__main__":
    main()
