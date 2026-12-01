@echo off
chcp 65001 >nul
echo 正在启动 KeyMusic ...
schtasks /run /tn KeyMusic >nul 2>&1
timeout /t 3 >nul
start "" "http://127.0.0.1:7331/"
