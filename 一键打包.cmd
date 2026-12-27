@echo off
setlocal
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0desktop\package-local.ps1" %*
if errorlevel 1 (
    echo Build failed. See details above.
    pause
    exit /b 1
)
exit /b 0
