@echo off
chcp 65001 >nul
setlocal
set "PYTHONUTF8=1"
cd /d "%~dp0"

REM 正式启动固定使用本目录 config.json，并清掉可能从父进程继承的演示/自定义配置变量。
set "WEIBOCHATDESK_DEMO="
set "WEIBOCHATDESK_CONFIG=%~dp0config.json"

if not exist ".venv\Scripts\python.exe" (
  where python >nul 2>nul
  if errorlevel 1 goto no_python
  python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
  if errorlevel 1 goto old_python
  echo [环境] 第一次运行：正在创建虚拟环境 .venv ...
  python -m venv .venv
  if errorlevel 1 (
    echo [错误] 创建虚拟环境失败。请确认 Python 3.10+ 安装完整，并且目录可写。
    pause
    exit /b 1
  )
)

".venv\Scripts\python.exe" scripts\check_deps.py
if errorlevel 1 (
  echo [环境] 正在安装依赖（第一次约 1-2 分钟）...
  ".venv\Scripts\python.exe" -m pip install --upgrade pip
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo [错误] 依赖安装失败。检查网络后再次双击 start.bat 即可重试。
    echo         国内网络可以改用镜像：
    echo         .venv\Scripts\python.exe -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple
    pause
    exit /b 1
  )
  ".venv\Scripts\python.exe" scripts\check_deps.py
  if errorlevel 1 (
    echo [错误] 依赖安装后仍无法导入（可能安装不完整）。检查网络/杀毒软件后再次运行。
    pause
    exit /b 1
  )
)

if not exist "config.json" (
  echo [配置] 还没有 config.json，先启动首次配置向导...
  ".venv\Scripts\python.exe" scripts\first_setup.py
  if errorlevel 1 (
    echo [错误] 配置没有完成，服务不会启动。请重新双击 setup.bat 完成配置。
    pause
    exit /b 1
  )
)

".venv\Scripts\python.exe" scripts\check_ready.py
if errorlevel 1 (
  echo.
  echo [错误] 配置不完整（缺少 Cookie 或监控群），服务没有启动。
  echo         Run setup.bat to fix the config, or demo.bat for a UI-only demo.
  pause
  exit /b 1
)

echo.
echo [start] Run mode:
echo        1. Foreground window (default) - keep it open; closing it stops the service.
echo        2. Background, no window - stop with stop.bat.
choice /c 12 /n /t 10 /d 1 /m "Select 1 or 2: "
if errorlevel 2 goto background
echo [启动] 正在启动 WeiboChatDesk（端口来自 config.json，实际地址见下方提示）。
echo        Keep this window open/minimized; closing it stops the service.
echo.
".venv\Scripts\python.exe" -u -m backend.main
set RC=%ERRORLEVEL%
echo.
echo [退出] 服务进程已结束，实际退出码：%RC%。
if not "%RC%"=="0" echo [error] Start/run failed; see the log above.
pause
exit /b %RC%

:background
echo.
echo [start] Started in background. Double-click stop.bat to stop.
start "" wscript.exe "%~dp0start-background.vbs"
timeout /t 2 >nul
exit /b 0

:no_python
echo [错误] 没有找到 Python。
echo         请安装 Python 3.10 或更高版本：https://www.python.org/downloads/
echo         安装时务必勾选 "Add python.exe to PATH"。
pause
exit /b 1

:old_python
echo [错误] 当前 Python 版本低于 3.10。
echo         请安装 Python 3.10 或更高版本：https://www.python.org/downloads/
pause
exit /b 1
