@echo off
chcp 65001 >nul
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
if exist "%STARTUP%\KeyMusic.vbs" del /q "%STARTUP%\KeyMusic.vbs"
echo 停止 KeyMusic ...
schtasks /end /tn KeyMusic >nul 2>&1
echo 已停止。开机自启仍然保留（登录后会自动启动）。
echo 要彻底关掉自启：schtasks /change /tn KeyMusic /disable
pause
