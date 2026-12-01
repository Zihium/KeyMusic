' KeyMusic 静默启动器（无窗口）
' 通过计划任务启动，避免与已有实例抢 HID 设备
Set sh = CreateObject("WScript.Shell")
sh.Run "schtasks /run /tn KeyMusic", 0, False
