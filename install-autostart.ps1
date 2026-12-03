# KeyMusic 开机自启安装 / 修复脚本（幂等，可反复执行）
# 1. 清掉所有旧版遗留的重复自启项（HKCU Run 项会弹 node.exe 黑框，启动文件夹 .vbs 会再拉一个实例）
# 2. 用唯一计划任务「KeyMusic」注册静默启动（wscript + run-hidden.vbs，全程无窗口）
# 3. 结束残留实例后重新拉起一个

$ErrorActionPreference = 'Stop'
$Dir = $PSScriptRoot
if (-not $Dir) { $Dir = Split-Path -Parent $MyInvocation.MyCommand.Path }
$TaskName = 'KeyMusic'
$Startup  = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'
$RunKey   = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'

function Step($n, $msg) { Write-Host ("[{0}/5] {1}" -f $n, $msg) }

# --- 1. 清理重复自启：注册表 Run 项 ---
Step 1 '清理 HKCU Run 重复自启项 KeyMusic ...'
$runVal = (Get-ItemProperty -Path $RunKey -Name KeyMusic -ErrorAction SilentlyContinue).KeyMusic
if ($runVal) {
  Write-Host ("      删除: {0}" -f $runVal)
  Remove-ItemProperty -Path $RunKey -Name KeyMusic -Force
} else {
  Write-Host '      无（已是干净状态）'
}

# --- 2. 清理重复自启：启动文件夹 ---
Step 2 '清理启动文件夹里的 KeyMusic 快捷启动脚本 ...'
$removed = 0
foreach ($name in @('KeyMusic.vbs', 'KeyMusic.lnk', 'KeyMusic.cmd')) {
  $p = Join-Path $Startup $name
  if (Test-Path $p) { Remove-Item $p -Force; Write-Host ("      删除: {0}" -f $p); $removed++ }
}
if ($removed -eq 0) { Write-Host '      无（已是干净状态）' }

# --- 3. 注册唯一计划任务（从模板渲染本机绝对路径） ---
Step 3 '注册计划任务 KeyMusic（隐藏窗口 + 登录后 5 秒 + 忽略重复实例）...'
$tpl = Join-Path $Dir 'keymusic-task.template.xml'
if (-not (Test-Path $tpl)) { throw "缺少模板文件: $tpl" }
# 模板是 UTF-8；去掉 XML 声明里的 encoding 与 BOM，避免 Register-ScheduledTask 报“文档语法错误”
$xml = [System.IO.File]::ReadAllText($tpl, [System.Text.Encoding]::UTF8)
$xml = $xml.TrimStart([char]0xFEFF)
$xml = [regex]::Replace($xml, '^\s*<\?xml[^>]*\?>', '')
$xml = $xml.Replace('{{WORKDIR}}', $Dir)
$registered = $false
try {
  Register-ScheduledTask -TaskName $TaskName -Xml $xml -Force -ErrorAction Stop | Out-Null
  $registered = $true
} catch {
  Write-Host ("      Register-ScheduledTask 失败：{0}" -f $_.Exception.Message)
  Write-Host '      改用 schtasks 注册 ...'
  $tmpXml = Join-Path $env:TEMP 'keymusic-task.render.xml'
  [System.IO.File]::WriteAllText($tmpXml, $xml, [System.Text.Encoding]::Unicode)
  & schtasks.exe /create /tn $TaskName /xml $tmpXml /f | Out-Null
  if ($LASTEXITCODE -eq 0) { $registered = $true }
}
if (-not $registered) { throw '计划任务注册失败：请右键以管理员身份运行本脚本' }
if ((Get-ScheduledTask -TaskName $TaskName).State -eq 'Disabled') {
  Enable-ScheduledTask -TaskName $TaskName | Out-Null
}

# --- 4. 关闭残留实例（重复自启留下的僵尸进程） ---
Step 4 '结束残留的 KeyMusic 实例 ...'
$killed = 0
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Dir*app.js*" } |
  ForEach-Object {
    Write-Host ("      结束 PID {0}" -f $_.ProcessId)
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    $killed++
  }
if ($killed -eq 0) { Write-Host '      无残留实例' }
Start-Sleep -Milliseconds 600
Remove-Item (Join-Path $env:TEMP 'keymusic.lock') -Force -ErrorAction SilentlyContinue

# --- 5. 拉起并自检 ---
Step 5 '启动 KeyMusic ...'
Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 4

$inst = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Dir*app.js*" })
Write-Host ''
Write-Host ("完成：当前 KeyMusic 实例数 = {0}" -f $inst.Count)
foreach ($p in $inst) {
  $proc = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
  Write-Host ("      PID {0}  内存 {1} MB  MainWindowHandle {2}" -f $p.ProcessId, [math]::Round($proc.WorkingSet64 / 1MB, 1), $proc.MainWindowHandle)
}
Write-Host ("自启项：计划任务 {0}（{1}）；HKCU Run = {2}；启动文件夹 = {3}" -f `
  $TaskName, (Get-ScheduledTask -TaskName $TaskName).State, `
  $(if ((Get-ItemProperty -Path $RunKey -Name KeyMusic -ErrorAction SilentlyContinue).KeyMusic) { '仍有残留' } else { '已清空' }), `
  $(if (Get-ChildItem $Startup -Filter 'KeyMusic*' -ErrorAction SilentlyContinue) { '仍有残留' } else { '已清空' }))
