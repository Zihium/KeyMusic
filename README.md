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
- **零分配高帧率流水线**：
  - 帧缓冲采用 `poolA / poolB` 双池轮换（`subarray` 复用，每帧零内存分配）；
  - 复用单个 64 字节 HID 报告缓冲与写入数组；
  - 自适应 `setTimeout` 调度链 + 单包 56 字节合包优化，131 槽位下可稳定 **15 fps**（相比初始 24 字节 7 fps 提升 2 倍+）。
- **完整 16 段频谱算法对齐**：
  - 精确适配 `music-rhythm-node` 逗号分隔字符串回调；
  - 复刻 ATK HUB 的 `CTt(data, 16, "average")` 线性均分算法，16 列灯柱响应均衡；
  - 支持 **85 槽**（主键区，与 ATK 一致）与 **131 槽**（含副键区/小键盘整体明暗联动）实时切换。
- **原生 Win32 托盘（`tray.js`）**：
  - 悬停提示实时显示：`设备状态 · 音频状态 · 槽位 · 实际 fps`；
  - 右键菜单快速切换：开关律动、8 种预设主色、5 种底色、亮度（30%~100%）、刷新率（6/10/14/20 fps）、键位范围、槽位探测测试、开机自启（`HKCU\...\Run`）、打开控制台、退出。
- **无窗口静默常驻**：通过 `run-hidden.vbs` + Windows 计划任务（`LogonTrigger` 延迟 5 秒，`Hidden = true`）启动，实测 `MainWindowHandle == 0`。

---

## 硬件协议与实测结论

协议逆向自 **ATK HUB 3.2.34** 渲染层与实测抓包，适用于 VGN S99 2.4G 接收器：

| 参数 | 实测值 | 说明 |
|---|---|---|
| 设备 VID / PID | `0x320F / 0x5088` | 2.4G 无线接收器 |
| HID Collection | `usagePage = 65308 (0xFF1C)`, `usage = 146 (0x92)` | 对应 Windows `MI_01&Col04` |
| 输出报告 ID / 总长 | `reportId = 4`，总长 **64 字节** | 含 ID 字节；63 字节及以下会被驱动拒绝（Error 87） |
| 报文结构 | `[4, reqLo, reqHi, 0x12, len, offLo, offHi, 0, data...]` | `0x12 (18)` = `start_sync_music`，`requestCode` 恒为 `0` |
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
├── ui.html                    # 本地 Web 控制台（127.0.0.1:7331）
├── make-icon.js               # 生成 32x32 32bpp 托盘图标
├── keymusic.ico               # 托盘图标文件
├── config.example.json        # 配置文件模板
├── run-hidden.vbs             # WScript 无窗口启动器（注入 V8 内存上限参数）
├── start-hidden.vbs           # 通过计划任务静默拉起 KeyMusic
├── keymusic-task.template.xml # Windows 计划任务 XML 模板（登录自启 + 隐藏执行）
├── 启动.cmd                   # 拉起任务并打开 Web 控制台
├── 安装开机启动.cmd           # 查看/提示计划任务自启状态
├── 卸载开机启动.cmd           # 停止任务并清理旧启动项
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

1. 将 `keymusic-task.template.xml` 复制为 `keymusic-task.xml`，把其中的 `{{WORKDIR}}` 替换为你的实际目录（例如 `C:\Tools\KeyMusic`），注意保存为 **UTF-16** 或使用 PowerShell 注册：
   ```powershell
   $dir = (Get-Location).Path
   $xml = (Get-Content .\keymusic-task.template.xml -Raw -Encoding UTF8).Replace('{{WORKDIR}}', $dir)
   Register-ScheduledTask -TaskName 'KeyMusic' -Xml $xml -Force
   Start-ScheduledTask -TaskName 'KeyMusic'
   ```
2. 日常控制命令：
   ```powershell
   Start-ScheduledTask -TaskName 'KeyMusic'             # 静默启动
   Stop-ScheduledTask  -TaskName 'KeyMusic'             # 停止运行
   Disable-ScheduledTask -TaskName 'KeyMusic'           # 关闭开机自启
   Enable-ScheduledTask  -TaskName 'KeyMusic'           # 开启开机自启
   ```
3. 或直接运行 `wscript //nologo run-hidden.vbs` 静默启动单实例。

---

## 本地 HTTP 接口

服务监听 `http://127.0.0.1:7331`：

| 方法与路径 | 说明 |
|---|---|
| `GET /` | 打开 Web 控制台界面 |
| `GET /api/state` | 返回当前配置与实时状态（设备连接、音频采集、`fps`、累计帧数、应答数 `acks`、16 段电平） |
| `POST /api/config` | 局部更新配置并立即写入 `config.json`（支持 `enabled` / `fore` / `back` / `brightness` / `gain` / `smooth` / `fps` / `gapMs` / `slots` / `chunk`） |
| `GET /api/probe` | 发送覆盖测试帧：`?mode=solid\|rainbow\|index\|range\|off&slots=131&color=%23ff0000&from=85&to=99` |

---

## 已知边界

1. **固件模式前提**：KeyMusic 仅负责持续下发音乐频谱帧，不改写键盘灯效模式寄存器。键盘必须先处于「音乐律动 / 应用控制（`254`）」模式（可先通过配合 [`atk-hub-patch/`](./atk-hub-patch) 的 ATK HUB 点一次「音乐律动」写入固件，之后完全退出 ATK HUB 即可；键盘断电重启或手动切换过其他灯效后需重新切回一次）。
2. **互斥运行**：请勿与 ATK HUB 同时运行，两者同时写同一 HID 端点会导致互相抢帧。
3. **托盘弹出菜单阻塞**：由于 Win32 `TrackPopupMenu` 为模态消息循环，右键菜单展开期间会短暂停顿推流，收起菜单后立即恢复。
