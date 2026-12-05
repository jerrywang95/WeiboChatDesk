#!/bin/bash
# macOS 升级入口：与 Windows 的 upgrade.bat 共用 scripts/upgrade.py。
# 只替换旧版目录里的程序文件；聊天记录、配置、画像和外部数据库都会保留。
set -e
ROOT="$(cd -- "$(dirname -- "$0")" && pwd)"
cd -- "$ROOT"
export PYTHONUTF8=1
unset WEIBOCHATDESK_DEMO
unset WEIBOCHATDESK_CONFIG

python_bin=""
for candidate in python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 \
    /Library/Frameworks/Python.framework/Versions/Current/bin/python3; do
    if command -v "$candidate" >/dev/null 2>&1 && \
        "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' >/dev/null 2>&1; then
        python_bin="$candidate"
        break
    fi
done
if [ -z "$python_bin" ]; then
    echo "[错误] 未找到 Python 3.10+。请从 https://www.python.org/downloads/macos/ 安装后重试。"
    echo "       也可以先运行旧版的 start.command 安装依赖后再试。"
    exit 1
fi

rc=0
"$python_bin" scripts/upgrade.py "$@" || rc=$?
echo
if [ -t 0 ] && [ -t 1 ]; then
    read -r -p "按回车关闭此窗口…" _ || true
fi
exit "$rc"
