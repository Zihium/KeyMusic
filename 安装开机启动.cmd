@echo off
chcp 65001 >nul
echo KeyMusic 已通过计划任务「KeyMusic」注册开机自启（登录后延迟 5 秒启动）。
echo.
echo 需要关闭：schtasks /change /tn KeyMusic /disable
echo 需要开启：schtasks /change /tn KeyMusic /enable
echo 手动启动：schtasks /run /tn KeyMusic
echo 手动停止：schtasks /end /tn KeyMusic
echo.
schtasks /query /tn KeyMusic /fo LIST | findstr /i "TaskName Status Scheduled"
pause
