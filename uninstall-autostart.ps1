# KeyMusic 开机自启卸载脚本（清得干净，不留第二个入口）
# 结束进程 + 删除计划任务 + 删除 HKCU Run 项 + 删除启动文件夹脚本

$ErrorActionPreference = 'SilentlyContinue'
$Dir = $PSScriptRoot
if (-not $Dir) { $Dir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$TaskName = 'KeyMusic'
$Startup = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

Write-Host '[1/4] 停止计划任务并结束进程 ...'
Stop-ScheduledTask -TaskName $TaskName
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Dir*app.js*" } |
  ForEach-Object {
    Write-Host ("      结束 PID {0}" -f $_.ProcessId)
    Stop-Process -Id $_.ProcessId -Force
  }
Start-Sleep -Milliseconds 600
Remove-Item (Join-Path $env:TEMP 'keymusic.lock') -Force

Write-Host '[2/4] 删除计划任务 ...'
if (Get-ScheduledTask -TaskName $TaskName) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host '      已删除'
} else {
  Write-Host '      无'
}

Write-Host '[3/4] 删除 HKCU Run 项 ...'
if ((Get-ItemProperty -Path $RunKey -Name KeyMusic).KeyMusic) {
  Remove-ItemProperty -Path $RunKey -Name KeyMusic -Force
  Write-Host '      已删除'
} else {
  Write-Host '      无'
}

Write-Host '[4/4] 删除启动文件夹脚本 ...'
$found = 0
foreach ($name in @('KeyMusic.vbs', 'KeyMusic.lnk', 'KeyMusic.cmd')) {
  $p = Join-Path $Startup $name
  if (Test-Path $p) { Remove-Item $p -Force; Write-Host ("      删除: {0}" -f $p); $found++ }
}
if ($found -eq 0) { Write-Host '      无' }

Write-Host ''
Write-Host '已卸载开机自启。程序文件与配置保留，可随时双击「安装开机启动.cmd」重新注册。'
