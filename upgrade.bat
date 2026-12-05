@echo off
chcp 65001 >nul
setlocal
set "PYTHONUTF8=1"
cd /d "%~dp0"

REM 升级助手在“新版分享包”里运行，只改用户指定的旧版目录；这里不读取本目录配置。
set "WEIBOCHATDESK_DEMO="
set "WEIBOCHATDESK_CONFIG="

if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" scripts\upgrade.py %*
  goto done
)

where python >nul 2>nul
if errorlevel 1 goto no_python
python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)" >nul 2>nul
if errorlevel 1 goto old_python
python scripts\upgrade.py %*

:done
set RC=%ERRORLEVEL%
echo.
pause
exit /b %RC%

:no_python
echo [错误] 没有找到 Python。
echo         升级助手需要 Python 3.10 或更高版本：https://www.python.org/downloads/
echo         如果旧版已经能用 start.bat 启动，也可以先安装 Python 再运行本文件。
pause
exit /b 1

:old_python
echo [错误] 当前 Python 版本低于 3.10。
echo         请安装 Python 3.10 或更高版本后重试：https://www.python.org/downloads/
pause
exit /b 1
