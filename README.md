# KeyMusic

针对 **VGN S99（仅在该型号测试，其他VGN/ATK键盘可自测或尝试在此基础上修改）** 的独立轻量级键盘音乐律动常驻推流器，脱离约 500 MB 的 ATK HUB Electron 客户端运行，提供原生 Windows 系统托盘菜单、Web 实时调色控制台与无窗口静默开机自启。

同时在 [`atk-hub-patch/`](./atk-hub-patch) 中附带了 **ATK HUB 3.2.34 无线音乐律动解锁与路由修复补丁**（用于解除官方客户端的「该模式不支持无线」弹窗及无线不下发灯效帧的 Bug）。

---

## 为什么做这个项目

1. **官方软件强行屏蔽无线音乐律动**：ATK HUB 在 2.4G 无线模式下会弹出「该模式不支持无线」，且渲染层 `reporting()` 存在 `instanceof S$` 路由缺陷导致实际不发帧。
2. **宿主推流机制必须常驻**：音乐律动不是键盘固件独立动画，而是主机通过 WASAPI Loopback 采集系统音频 → 切分 16 段频谱 → 转为 RGB888 矩阵分包持续写入 HID。官方客户端一退出灯光就停在最后一帧，常驻则需占用约 400~600 MB 内存（5 个 Electron 进程）。

**KeyMusic** 直接接管音频采集与 HID 推流链路：
- 单进程运行，实测内存仅 **~43 MB RSS / ~58 MB WorkingSet**；
- 通过 `wscript.exe` + 计划任务实现**无控制台黑框静默启动**；
- 内建 **Win32 原生托盘图标与右键菜单**（`koffi` 直调 `user32.dll` / `shell32.dll`，不额外拉起进程）；
- 内建 **本地 Web 控制台**（`http://127.0.0.1:7331/`），实时调节主色、底色、亮度、灵敏度、平滑度、刷新率、键位槽位与分包大小，并提供键位覆盖探针。

---

## 核心特性

- **完全脱离 ATK HUB 推流**：无需打开官方软件即可实时跟随系统声音（WASAPI Loopback，无需开启“立体声混音”）驱动键盘灯效。
- **零分配与无线防掉线流控**：
  - **Stop-and-Wait 逐包 ACK 背压**：每次分包分配递增 `requestCode (1..65535)`，收到对应 HID 回包再发下一包，彻底杜绝超越接收器物理上限（~80–110 包/秒）导致的缓冲区溢出死锁；
  - **熔断退避与自愈**：解析返回状态字节，遇到 `0xff` 错误或超时立即中止本帧剩余分包，退避至 2–5 秒单包 `cmd=26 (power_info)` 轻探活；若连续 3 次 USB 无任何回包则自动重置 HID 句柄；
  - **同帧去重 + 静音归零**：无音频输入时自动衰减归零并停止发包（0 包/秒），保障键盘正常进入省电休眠；
  - 帧缓冲双池轮换（`poolA / poolB`）、复用 64 字节发送缓冲与 JS 写入数组，稳态零内存分配；
  - 默认 `chunk=56`、`fps=12`、`gapMs=1`，在流畅度与 2.4G 射频稳定性间取得最佳平衡。
- **完整 16 段频谱算法对齐**：
  - 精确适配 `music-rhythm-node` 逗号分隔字符串回调；
  - 复刻 ATK HUB 的 `CTt(data, 16, "average")` 线性均分算法，16 列灯柱响应均衡；
  - 支持 **85 槽**（主键区，与 ATK 一致）与 **131 槽**（含副键区/小键盘整体明暗联动）实时切换。
- **原生 Win32 托盘（`tray.js`）**：
  - 悬停提示实时显示：`设备状态 · 音频状态 · 槽位 · 实际 fps`；
  - 右键菜单快速切换：开关律动、8 种预设主色、5 种底色、亮度（30%~100%）、刷新率（6/10/12/15/20 fps）、键位范围、槽位探测测试、开机自启（启用/禁用计划任务 `KeyMusic`，并自动清理旧 `HKCU\...\Run` 项）、打开控制台、退出。
- **按键点亮（typing highlight）**：
  - 轮询 `user32!GetAsyncKeyState`（不装全局键盘钩子，不给系统输入加延迟），把按下的 VK 映射到 S99 的 LED 槽位，在每帧推流前覆盖该键颜色；
  - LED 槽位表取自 ATK HUB 的机型布局 `keymaps/kb_s99.json`（99 键，`layouts.keymap` 的 `index` 即固件 LED 下标），默认覆盖字母 / 数字 / 符号 / 修饰键 / 方向键 / 小键盘 / F 区共 92 个 VK；
  - 余晖可调（60–800 ms，末尾线性压暗到 35%），颜色独立于律动主色；
  - **两个模式完全独立**：`tick()` 里 `rhythmOn || keyOn` 即出帧，律动开启时按键走 `Math.max` 叠加，不压暗频谱；
  - **静音时全灭**（`keyIdleBlack`）：律动开着但没有音频（16 段电平全 0）时不铺底色，整块键盘全黑，只亮按下的键 + 涟漪；音乐一响立刻回到频谱底。把「启用律动」关掉则始终全黑底；
  - **涟漪扩散**（`keyHalo`）：按下时按 `keyHaloRadius`（键宽单位，默认 1.7）把周围键一起点亮，亮度按 `strength × (1 - d/r)^1.6` 递减，外圈最亮处由 `keyHaloStrength`（默认 0.55）控制，随余晖同步淡出；坐标表由 `keymaps/kb_s99.json` 的键宽/边距换算而来，模块加载时预计算邻居表；
  - 单核开销约 **1.3%**（12 ms 轮询周期），关闭后立即归零；
  - 控制台与托盘均有开关；个别键若亮错位置，建 `keymap.json` 覆盖（`{"0x2C": 31}`，左 VK 右槽位），配合 `/api/flash?slot=N` 逐槽试灯校准。
- **无窗口静默常驻**：通过 `run-hidden.vbs` + Windows 计划任务（`LogonTrigger` 延迟 5 秒，`Hidden = true`）启动，实测 `MainWindowHandle == 0`；`%TEMP%\keymusic.lock` PID 锁 + 端口占用检测保证全局单实例。

---

## 硬件协议与实测结论

协议逆向自 **ATK HUB 3.2.34** 渲染层与实测抓包，适用于 VGN S99 2.4G 接收器：

| 参数 | 实测值 | 说明 |
|---|---|---|
| 设备 VID / PID | `0x320F / 0x5088` | 2.4G 无线接收器 |
| HID Collection | `usagePage = 65308 (0xFF1C)`, `usage = 146 (0x92)` | 对应 Windows `MI_01&Col04` |
| 输出报告 ID / 总长 | `reportId = 4`，总长 **64 字节** | 含 ID 字节；63 字节及以下会被驱动拒绝（Error 87） |
| 报文结构 | `[4, reqLo, reqHi, cmd, len, offLo, offHi, 0, data...]` | `cmd=0x12 (18)` 为 `start_sync_music`，`cmd=0x1A (26)` 为 `power_info` 探活；`requestCode` 递增匹配 ACK，回包 `[3] == 0xff` 表示无线超时/失败 |
| 颜色编码 | RGB888（每键 3 字节） | 85 槽 = 255 字节；131 槽 = 393 字节 |
| 矩阵布局 | 6 行 × 16 列，`255` 为空位哨兵 | 行 `r` 阈值 `6 - r`，满足 `need <= level[c]` 点亮主色 |

### 无线分包与吞吐实测（131 槽 / 393 字节）

| 单包数据 (`chunk`) | 每帧包数 | 包间延迟 (`gapMs`) | 实测帧率 (`fps`) | 每帧应答 (`acks/frame`) | 结论 |
|---|---|---|---|---|---|
| 24 字节 | 17 | 3 ms | 7 fps | 12.3 | ATK 默认保守值，包数多帧率低 |
| 40 字节 | 10 | 3 ms | 12 fps | 6.6 | 稳定 |
| **56 字节** | **8** | **3 ms** | **15 fps** | **5.4** | **推荐默认值**，应答率与 24B 一致（≈0.66×包数） |
| 56 字节 | 8 | 0 ms | 15 fps（丢包） | 1.2 | 同步连发导致接收器溢出丢包 |

> 链路物理上限约为 **110 包/秒**。如不需要小键盘联动，切到 **85 槽**（5 包/帧）可跑到 **20+ fps**。

---

## 目录结构

```text
KeyMusic/
├── app.js                     # 主守护进程（HID 推流 + WASAPI 采集 + HTTP API + 装载托盘）
├── tray.js                    # 原生 Win32 托盘（koffi 调用 user32/shell32）
├── keylight.js                # 按键点亮：GetAsyncKeyState 轮询 + VK→LED 槽位映射
├── keymap.json                # （可选）按键映射覆盖表，默认无此文件
├── ui.html                    # 本地 Web 控制台（127.0.0.1:7331）
├── make-icon.js               # 生成 32x32 32bpp 托盘图标
├── keymusic.ico               # 托盘图标文件
├── config.example.json        # 配置文件模板
├── run-hidden.vbs             # WScript 无窗口启动器（注入 V8 内存上限参数）
├── start-hidden.vbs           # 通过计划任务静默拉起 KeyMusic
├── keymusic-task.template.xml # Windows 计划任务 XML 模板（登录自启 + 隐藏执行）
├── install-autostart.ps1      # 幂等注册自启：清重复入口 + 渲染并注册计划任务
├── uninstall-autostart.ps1    # 彻底移除自启：任务 + HKCU Run + 启动文件夹
├── 启动.cmd                   # 拉起任务并打开 Web 控制台
├── 安装开机启动.cmd           # 调用 install-autostart.ps1（可重复执行，自动去重）
├── 卸载开机启动.cmd           # 调用 uninstall-autostart.ps1（清干净所有入口）
├── package.json
└── atk-hub-patch/             # ATK HUB 3.2.34 无线解锁与路由修复补丁工具集
```

---

## 安装与部署（Windows 10 / 11 x64）

### 1. 准备运行时与原生模块

本项目依赖的原生二进制模块可直接从本机已安装的 **ATK HUB** 复用（或自行准备 Node.js >= 20 环境编译）：

1. 准备 Node.js v20/v22（可将便携版 `node.exe` 放入项目根目录）。
2. 安装/复制以下依赖至 `node_modules/`：
   - `node-hid`（含对应 Node N-API 版本的 `prebuilds`）
   - `music-rhythm-node`（含 `index.node` 及 `@neon-rs`）
   - `koffi`（含 `win32_x64/koffi.node`）
   - *若本机已安装 ATK HUB，上述三个模块均位于 `C:\Program Files\ATK HUB\resources\app.asar.unpacked\node_modules\` 与 `app.asar\node_modules\`。*
3. 复制 `config.example.json` 为 `config.json`（首次启动也会自动以默认值运行）。

### 2. 配置无窗口静默自启（推荐：计划任务）

1. 双击 `安装开机启动.cmd` 即可（调用 `install-autostart.ps1`，幂等，可反复执行）。它会：
   - 删除旧版遗留的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\KeyMusic` 项（那是黑框与双实例的根源）；
   - 删除启动文件夹里的 `KeyMusic.vbs` / `.lnk` / `.cmd`；
   - 从 `keymusic-task.template.xml` 渲染本机绝对路径并注册唯一计划任务 `KeyMusic`（`Hidden = true`、`LogonTrigger` 延迟 5 秒、`MultipleInstancesPolicy = IgnoreNew`）；
   - 结束残留实例后重新拉起一个。
2. 手动注册等价写法（模板是 UTF-8，必须去掉 XML 声明里的 `encoding`，否则 `Register-ScheduledTask` 会报「不正确的文档语法」）：
   ```powershell
   $dir = (Get-Location).Path
   $xml = [System.IO.File]::ReadAllText((Join-Path $dir 'keymusic-task.template.xml'), [System.Text.Encoding]::UTF8)
   $xml = [regex]::Replace($xml.TrimStart([char]0xFEFF), '^\s*<\?xml[^>]*\?>', '').Replace('{{WORKDIR}}', $dir)
   Register-ScheduledTask -TaskName 'KeyMusic' -Xml $xml -Force
   Start-ScheduledTask -TaskName 'KeyMusic'
   ```
3. 日常控制命令：
   ```powershell
   Start-ScheduledTask -TaskName 'KeyMusic'             # 静默启动
   Stop-ScheduledTask  -TaskName 'KeyMusic'             # 停止运行
   Disable-ScheduledTask -TaskName 'KeyMusic'           # 关闭开机自启
   Enable-ScheduledTask  -TaskName 'KeyMusic'           # 开启开机自启
   ```
4. 或直接运行 `wscript //nologo run-hidden.vbs` 静默启动单实例。
5. 彻底移除自启：双击 `卸载开机启动.cmd`（任务 + Run 项 + 启动文件夹全清）。

### 3. 单实例约束

`app.js` 启动时先检查 `%TEMP%\keymusic.lock` 中的 PID，进程仍存活则直接 `exit(0)`；端口 `7331` 的 `EADDRINUSE` 同样视为已有实例并退出。因此计划任务、`启动.cmd`、手动 `node app.js` 可以随便点，永远不会出现两个实例抢 HID 或两个黑框。

---

## 本地 HTTP 接口

服务监听 `http://127.0.0.1:7331`：

| 方法与路径 | 说明 |
|---|---|
| `GET /` | 打开 Web 控制台界面 |
| `GET /api/state` | 返回当前配置与实时状态（设备连接、链路状态 `linkState`、音频采集、`fps`、累计帧数、应答数 `acks`、省流跳过帧 `skippedFrames`、16 段电平、按键点亮状态 `keyLight`） |
| `POST /api/config` | 局部更新配置并立即写入 `config.json`（支持 `enabled` / `fore` / `back` / `brightness` / `gain` / `smooth` / `fps` / `gapMs` / `slots` / `chunk` / `keyLight` / `keyIdleBlack` / `keyHalo` / `keyHaloRadius` / `keyHaloStrength` / `keyColor` / `keyFade`） |
| `GET /api/probe` | 发送覆盖测试帧：`?mode=solid\|rainbow\|index\|range\|off&slots=131&color=%23ff0000&from=85&to=99` |
| `GET /api/flash` | 单槽位试灯（查键位映射）：`?slot=49&ms=800&color=%23ffffff`，同时设置按键点亮的余晖，便于肉眼核对槽位号 |

---

## 常见问题

### 开机弹出 node.exe 黑框

旧版托盘「开机自启」开关写的是 `HKCU\...\Run` 里的 `"node.exe" "app.js"`，由 Explorer 直接拉起控制台程序，必然带窗口。现在该开关改为操作计划任务 `KeyMusic`（`wscript` + `run-hidden.vbs`，`Hidden = true`），并且每次切换都会先删除 Run 项。修复已生效的机器执行一次 `安装开机启动.cmd` 即可彻底清掉旧入口。

### 同时存在两个 KeyMusic 开机自启

Run 项与计划任务各拉一个：先到的占住 `7331` 端口并打开 HID，后到的留个黑框空转。现已三层消除：
1. 自启入口唯一（仅计划任务）；
2. `app.js` PID 锁 + 端口占用即退出；
3. `安装开机启动.cmd` 每次都会清 Run 项与启动文件夹，可安全重复执行。

排查当前状态：

```powershell
(Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run").KeyMusic   # 应为空
Get-ScheduledTask -TaskName KeyMusic | Select-Object TaskName, State                # 应只有一条
Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*KeyMusic*app.js*' } |
  Select-Object ProcessId, CreationDate                                             # 应只有一个
```

---

## 已知边界

1. **固件模式前提**：KeyMusic 仅负责持续下发音乐频谱帧，不改写键盘灯效模式寄存器。键盘必须先处于「音乐律动 / 应用控制（`254`）」模式（可先通过配合 [`atk-hub-patch/`](./atk-hub-patch) 的 ATK HUB 点一次「音乐律动」写入固件，之后完全退出 ATK HUB 即可；键盘断电重启或手动切换过其他灯效后需重新切回一次）。
2. **互斥运行**：请勿与 ATK HUB 同时运行，两者同时写同一 HID 端点会导致互相抢帧。
3. **托盘弹出菜单阻塞**：由于 Win32 `TrackPopupMenu` 为模态消息循环，右键菜单展开期间会短暂停顿推流，收起菜单后立即恢复。

---

## 更新日志（Changelog）

### v1.1.0
- **2.4G 无线防掉线与流控重构（`app.js` / `tray.js` / `ui.html`）**：
  - 实现 **Stop-and-Wait 逐包 ACK 背压**：递增 `requestCode (1..65535)` 与 `PACKET_TIMEOUT_MS=350` 匹配回包，杜绝灌爆接收器缓冲；
  - 新增四态无线链路状态机（`DISCONNECTED / COOLDOWN / DEGRADED / ONLINE`）：收到 `0xff` 或超时立即熔断本帧，退避至 2–5 秒单包 `cmd=26 (power_info)` 轻探活；连续 3 次 USB 无回包自动重置 HID 句柄；
  - 新增静音 600 ms 自动归零与同帧去重（0 包/秒静默省流），并在 Web 控制台与托盘悬停提示实时显示 `2.4G 在线 / 休眠保护 / 超时冷却` 及超时/省流计数；
  - 默认参数调优为 `fps=12`、`gapMs=1`、`chunk=56`。
- **按键点亮与涟漪扩散（`keylight.js` / `app.js` / `tray.js` / `ui.html`）**：
  - 新增独立按键点亮模块：通过 `koffi` 以 12 ms 周期轮询 `user32!GetAsyncKeyState`（无全局键盘钩子），覆盖 S99 92 个常用按键并支持 `keymap.json` 自定义覆盖及 `/api/flash` 单槽试灯校准；
  - 实现**涟漪扩散**（`keyHalo`）：基于 `kb_s99.json` 坐标预计算邻居表，支持调节扩散半径（`keyHaloRadius`）、外圈亮度（`keyHaloStrength`）与余晖时长（`keyFade`），修复外圈亮度被残留系数拉满的衰减问题；
  - **律动与按键点亮解耦共存**：两者可独立开关或叠加（`Math.max` 叠加提亮），并新增**静音时全灭**（`keyIdleBlack`）开关，无音频时自动切换全黑底仅点亮按下的键及涟漪。
- **单实例与无窗口自启修复（`app.js` / `tray.js` / `install-autostart.ps1` / `uninstall-autostart.ps1`）**：
  - 增加 `%TEMP%\keymusic.lock` PID 锁与端口 `7331` `EADDRINUSE` 退出双保险；
  - 托盘「开机自启」统一改为操作隐藏计划任务 `KeyMusic` 并自动清理旧 `HKCU\...\Run` 项；
  - 新增幂等自启安装/卸载 PowerShell 脚本与批处理封装，彻底消除开机黑框与双自启实例冲突。

### v1.0.0
- 初始版本：独立 WASAPI 音频采集与 VGN S99 2.4G HID 16 段音乐律动推流器、原生 Win32 托盘、Web 控制台、无窗口计划任务启动模板及 ATK HUB 3.2.34 无线解锁补丁。
