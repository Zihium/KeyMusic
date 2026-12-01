' KeyMusic 静默启动器 —— 全程无窗口
' wscript.exe 是 GUI 子系统程序，本身不创建控制台；
' 再用 WshShell.Run 的窗口样式 0 启动 node，node 也不会弹黑框。
Option Explicit
Dim sh, fso, base

Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
base = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = base

' --max-semi-space-size=2：新生代堆从默认 16MB 降到 2MB，降低常驻内存
' --max-old-space-size=96：老年代封顶，防止异常增长
sh.Run """" & base & "\node.exe"" --max-semi-space-size=2 --max-old-space-size=96 """ & base & "\app.js""", 0, False
