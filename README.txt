KeyMusic —— VGN S99 音乐律动常驻推流器
====================================

一、它是什么
  独立进程，直接通过 2.4G 接收器的厂商 HID 通道向键盘推送 16 段频谱彩色帧，
  不需要打开 ATK HUB。托盘图标与主进程在同一个 Node 里（koffi 直调 Win32），
  不额外起进程。

二、静默启动（无控制台窗口）
  计划任务「KeyMusic」执行的是 wscript.exe → run-hidden.vbs → node.exe，
  窗口样式 0，全程不创建控制台。
  实测 `Get-Process -Id <pid> | Select MainWindowHandle` 返回 0，确认无窗口。
  启动：schtasks /run /tn KeyMusic
        或双击「启动.cmd」/ start-hidden.vbs（都是走计划任务，无窗口）
  停止：schtasks /end /tn KeyMusic
        或托盘右键 → 退出 KeyMusic
  控制台网页：http://127.0.0.1:7331/

三、托盘（keymusic.ico 深底 + 四根彩色电平条）
  右键菜单：
    律动：开 / 关        —— 带勾选，实时反映状态
    主色                 —— 红 / 橙黄 / 绿 / 青 / 蓝 / 紫 / 粉 / 白
    底色                 —— 黑（全灭）/ 暗红 / 暗蓝 / 暗绿 / 暗紫
    亮度                 —— 30% / 50% / 75% / 100%
    刷新率               —— 6 / 10 / 14 / 20 fps
    键位范围             —— 仅主键区 85 槽 / 全键区 131 槽
    测试                 —— 全红、索引梯度、只点 85-99、100-115、116-131、全灭
    打开控制台
    开机自启             —— 写 HKCU\...\Run，勾选表示已开
    退出 KeyMusic
  悬停提示：设备状态 / 音频状态 / 当前槽位 / 实际帧率。

四、开机自启
  计划任务自带 LogonTrigger（登录后延迟 5 秒），已生效，且 <Hidden>true</Hidden>。
  关闭：schtasks /change /tn KeyMusic /disable
  开启：schtasks /change /tn KeyMusic /enable

五、性能参数（实测数据）
  无线单包能装多少数据由固件决定。实测 56 字节/包 与 24 字节/包 的应答率一致
  （acks/frame ≈ 0.66 × 包数），说明 56 可用。

  | 槽位 | chunk | 包数 | gapMs | 实测 fps | acks/frame |
  |------|-------|------|-------|----------|------------|
  | 131  | 24    | 17   | 3     | 7        | 12.3       |
  | 131  | 40    | 10   | 3     | 12       | 6.6        |
  | 131  | 56    | 8    | 3     | 15       | 5.4        |
  | 131  | 56    | 8    | 0     | 15(丢包) | 1.2        |

  - gapMs 不能设 0：同步连发会让接收器来不及处理，acks/frame 从 5.4 掉到 1.2，
    灯效滞后。3ms 是实测稳定值。
  - 链路吞吐上限约 110 包/秒，帧率 = 110 / 包数。
    要更高帧率就把槽位降到 85（5 包），可跑到 20fps 以上，但小键盘不参与。
  - 写入必须用 Array 而不是 Buffer：node-hid 对 Buffer 的 reportId 处理不同，
    会让 acks/frame 从 5.4 掉到 2.7。

  内存：55.5 MB（RSS）。启动参数 --max-semi-space-size=2 --max-old-space-size=96
  把新生代堆从默认 16 MB 压到 2 MB。
  每帧零分配：帧缓冲双池轮换、报文缓冲与写入数组全部复用。

六、键位范围（小键盘）
  85 槽 = 255 字节，与 ATK HUB 的音乐律动完全一致，只覆盖主键区。
  131 槽 = 393 字节，多出的 46 个槽位覆盖副键区（小键盘/侧灯），
  这些槽位跟随主区平均电平做整体明暗。
  定位小键盘索引：托盘 → 测试 → 「只点 85-99」，看小键盘是否亮红；
  不亮再试 100-115（绿）、116-131（蓝）。

七、数据通路
  1. music-rhythm-node 回调参数是逗号分隔字符串 "0.7,0.8,...,10"，
     约 149 个 0~10 的频段值，必须按 ',' 解析后再分段。
  2. 分段与 ATK 的 CTt(data,16,"average") 一致：全部 bin 线性均分 16 段取平均。
  3. 渲染：行高 6，need <= level 刷主色，否则刷底色；第 85 槽（255 哨兵）固定底色。
  4. 报文 [reqLo,reqHi,0x12,len,offLo,offHi,0] + 数据，落盘为 64 字节报告
     （reportId=4），requestCode 恒 0。

八、已知边界
  1. 键盘必须处于「音乐律动 / 宿主控制」灯效模式（固件 254）。这个模式由 ATK HUB
     点一次「音乐律动」写入，掉电或换模式后需要再用 ATK HUB 设一次。
  2. 与 ATK HUB 同时运行会互相抢帧，用本工具时退出 ATK HUB。
  3. 依赖本机已安装的 ATK HUB 提供的原生模块（node-hid / music-rhythm-node / koffi），
     卸载 ATK HUB 会导致本工具无法运行。

九、目录结构
  node.exe                 内置 Node 22 运行时
  app.js                   守护进程（HID 推流 + 音频采集 + HTTP 控制台 + 托盘装载）
  tray.js                  托盘（koffi 调 user32/shell32，Shell_NotifyIcon + 弹出菜单）
  run-hidden.vbs           静默启动器（wscript → node，窗口样式 0）
  keymusic-task.xml        计划任务定义（注册用）
  keymusic.ico             托盘图标（make-icon.js 生成）
  ui.html                  控制台页面
  node_modules/            node-hid、music-rhythm-node、koffi
  config.json              运行时配置
  app.log                  滚动日志（上限 1MB，含 30 秒心跳与内存占用）
