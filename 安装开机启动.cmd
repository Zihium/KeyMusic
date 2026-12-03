@echo off
REM Register or repair KeyMusic autostart via Scheduled Task (silent, single-instance)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-autostart.ps1"
echo.
pause
