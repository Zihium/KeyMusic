# ATK HUB 无线音乐律动解锁补丁（基于 ATK HUB 3.2.34）

本目录包含针对 **ATK HUB** 渲染层（`resources\main\app.asar`）的逆向定位结果与补丁脚本，用于解除 **VGN S99（2.4G 无线）** 切换「音乐律动」时的软件拦截与路由缺陷。

## 问题根因拆解

ATK HUB 3.2.34 中，2.4G 无线不能开音乐律动并不是硬件或固件不支持，而是软件侧存在 **三道缺陷**：

1. **前端 UI 强行弹窗拦截（一阶段）**
   - 位置：`static/useDevice-*.js` 中切换灯效 `vt()` 与点阵屏音乐同步 `Bt()`。
   - 代码：`if (_ && n && 0 === (null == b ? void 0 : b.connectType)) return kM({ ..., message: l(yl.modeNotSupportWireless) })`
   - 其中 `_` 为无线设备标志，`connectType === 0` 表示 2.4G 接收器。
2. **无线无法进入 `254` 应用控制模式（三阶段）**
   - 位置：`Pt()` 中仅允许有线（`0 !== b.connectType`）调用 `setLightConfig({ mode: 254 })`。
   - 无线时 `ledMode` 停留在固件模式，导致部分设备路径不接收主机推流。
3. **音乐帧分发路由判断错误（四阶段 / 核心病灶）**
   - 位置：`reporting()` 中的事件分发：
     ```js
     a.deviceHid.api instanceof S$
       ? this.handleMusicDataEvision(a, e, t)
       : this.handleMusicData(a, e)
     ```
   - 实测 VGN S99 2.4G 接收器在程序内实例类型为 `Zc` 而非 `S$`，导致所有频谱帧落入 `handleMusicData()`，按 VID/PID 查表 `xTt` 返回 `null` 后静默丢弃（甚至有线连接部分型号也会受此影响）。
   - 而 `Zc` 类自身完整实现了 `startSyncMusic(e)`（84 键映射 + RGB888 分包下发），只要把判断改成 `typeof a.deviceHid.api.startSyncMusic === "function"` 即可正常出光。

## 文件说明

| 文件 | 作用 |
|---|---|
| `extract.js` | 无外部依赖的 `.asar` 解包脚本 |
| `asar_pack.js` | 无外部依赖的 `.asar` 重打包脚本（4 字节对齐，实测 454 文件往返哈希 0 差异） |
| `patch.js` | 一阶段字节级等长补丁：去掉「该模式不支持无线」弹窗（支持 `--revert`） |
| `patch3.js` | 三阶段字节级等长补丁：放行无线进入 `254` 模式（支持 `--revert`） |
| `toggle254.js` | 等长切换无线是否强制写入 `254` 模式（`--on` / `--off`，无需重打包） |
| `patch_route.js` | 四阶段路由修复：将 `instanceof S$` 改为 `typeof ...startSyncMusic === "function"` |

## 使用顺序（需管理员权限写入 `Program Files`）

> 操作前请完全退出 ATK HUB（含托盘图标与 `atk-hub-service`）。

1. **一阶段去弹窗 + 三阶段放行 254**（字节级原地替换，自动备份 `.bak` / `.bak2`）：
   ```powershell
   node patch.js
   node patch3.js
   ```
2. **解包 → 修复路由 → 重打包**（四阶段，需替换 `app.asar`）：
   ```powershell
   Copy-Item "C:\Program Files\ATK HUB\resources\main\app.asar" ".\app.asar.bak3"
   node extract.js "C:\Program Files\ATK HUB\resources\main\app.asar" .\unpacked
   node patch_route.js .\unpacked\static\useDevice-B_rXwMUa.js
   node asar_pack.js .\unpacked .\app.asar.patched
   Copy-Item ".\app.asar.patched" "C:\Program Files\ATK HUB\resources\main\app.asar" -Force
   ```
3. **回滚原版**：
   ```powershell
   Copy-Item "C:\Program Files\ATK HUB\resources\main\app.asar.bak" "C:\Program Files\ATK HUB\resources\main\app.asar" -Force
   ```

> 注：若希望彻底脱离 500 MB 的 Electron 主程序后台常驻，请使用仓库根目录的 **KeyMusic** 独立推流器。
