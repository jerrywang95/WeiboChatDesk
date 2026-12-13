@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo [stop] Missing .venv. Run start.bat first.
  pause
  exit /b 1
)
".venv\Scripts\python.exe" scripts\stop_background.py
pause
exit /b 0
