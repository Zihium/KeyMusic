@echo off
REM Remove KeyMusic autostart (Scheduled Task, HKCU Run, Startup folder)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall-autostart.ps1"
echo.
pause
