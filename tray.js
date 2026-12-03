/**
 * KeyMusic 托盘 —— 同进程，koffi 直调 Win32，不额外起进程。
 * 图标 + 右键菜单，命令通过回调直接改 config / 发测试帧。
 */
'use strict';

const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const shell32 = koffi.load('shell32.dll');
const kernel32 = koffi.load('kernel32.dll');

/* ---------- Win32 常量 ---------- */
const WM_DESTROY = 0x0002;
const WM_NULL = 0x0000;
const WM_RBUTTONUP = 0x0205;
const WM_LBUTTONDBLCLK = 0x0203;
const WM_CONTEXTMENU = 0x007B;
const WM_APP = 0x8000;
const WM_TRAY = WM_APP + 1;

const NIM_ADD = 0x0;
const NIM_MODIFY = 0x1;
const NIM_DELETE = 0x2;
const NIF_MESSAGE = 0x1;
const NIF_ICON = 0x2;
const NIF_TIP = 0x4;

const IMAGE_ICON = 1;
const LR_LOADFROMFILE = 0x0010;

const MF_STRING = 0x0000;
const MF_POPUP = 0x0010;
const MF_SEPARATOR = 0x0800;
const MF_CHECKED = 0x0008;
const MF_GRAYED = 0x0001;

const TPM_RETURNCMD = 0x0100;
const TPM_RIGHTBUTTON = 0x0002;
const TPM_NONOTIFY = 0x0080;

const PM_REMOVE = 0x0001;

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'KeyMusic';

/* ---------- 导入函数 ---------- */
const CreateWindowExW = user32.func('void *__stdcall CreateWindowExW(uint32 dwExStyle, str16 lpClassName, str16 lpWindowName, uint32 dwStyle, int X, int Y, int nWidth, int nHeight, void *hWndParent, void *hMenu, void *hInstance, void *lpParam)');
const DefWindowProcW = user32.func('intptr_t __stdcall DefWindowProcW(void *hWnd, uint32 Msg, uintptr_t wParam, intptr_t lParam)');
const DestroyWindow = user32.func('bool __stdcall DestroyWindow(void *hWnd)');
const LoadImageW = user32.func('void *__stdcall LoadImageW(void *hInst, str16 name, uint32 type, int cx, int cy, uint32 fuLoad)');
const CreatePopupMenu = user32.func('void *__stdcall CreatePopupMenu()');
const AppendMenuW = user32.func('bool __stdcall AppendMenuW(void *hMenu, uint32 uFlags, uintptr_t uIDNewItem, str16 lpNewItem)');
const DestroyMenu = user32.func('bool __stdcall DestroyMenu(void *hMenu)');
const TrackPopupMenu = user32.func('int __stdcall TrackPopupMenu(void *hMenu, uint32 uFlags, int x, int y, int nReserved, void *hWnd, void *prcRect)');
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(void *lpPoint)');
const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(void *hWnd)');
const PostMessageW = user32.func('bool __stdcall PostMessageW(void *hWnd, uint32 Msg, uintptr_t wParam, intptr_t lParam)');
const RegisterWindowMessageW = user32.func('uint32 __stdcall RegisterWindowMessageW(str16 lpString)');
const PeekMessageW = user32.func('bool __stdcall PeekMessageW(void *lpMsg, void *hWnd, uint32 wMsgFilterMin, uint32 wMsgFilterMax, uint32 wRemoveMsg)');
const TranslateMessage = user32.func('bool __stdcall TranslateMessage(void *lpMsg)');
const DispatchMessageW = user32.func('intptr_t __stdcall DispatchMessageW(void *lpMsg)');
const GetModuleHandleW = kernel32.func('void *__stdcall GetModuleHandleW(str16 lpModuleName)');
const GetLastError = kernel32.func('uint32 __stdcall GetLastError()');
const Shell_NotifyIconW = shell32.func('bool __stdcall Shell_NotifyIconW(uint32 dwMessage, void *lpData)');

/* ---------- 状态 ---------- */
let km = null;
let hwnd = null;
let hIcon = null;
let tickTimer = null;
let taskbarCreatedMsg = 0;
let lastConfig = {};

const classNameBuf = Buffer.from('KeyMusicTrayWnd\u0000', 'utf16le');
const windowTitle = 'KeyMusic';

/* ---------- 工具 ---------- */
function addr(p) {
  try { return BigInt(koffi.address(p)); } catch (e) { return 0n; }
}

function writePtr(buf, off, ptr) {
  buf.writeBigUInt64LE(addr(ptr), off);
}

function u32(v) {
  if (typeof v === 'bigint') return v;
  return BigInt(Math.round(Number(v)));
}

/* ---------- 托盘图标数据 ---------- */
const NID_SIZE = 976;

function buildNid(iconHandle, tip) {
  const b = Buffer.alloc(NID_SIZE);
  b.writeUInt32LE(NID_SIZE, 0);                 // cbSize
  b.writeBigUInt64LE(addr(hwnd), 8);            // hWnd
  b.writeUInt32LE(1, 16);                       // uID
  b.writeUInt32LE(NIF_MESSAGE | NIF_ICON | NIF_TIP, 20);
  b.writeUInt32LE(WM_TRAY, 24);                 // uCallbackMessage
  b.writeBigUInt64LE(addr(iconHandle), 32);     // hIcon
  const t = String(tip || 'KeyMusic').slice(0, 120);
  b.write(t, 40, 256, 'utf16le');               // szTip[128]
  return b;
}

function addIcon() {
  const nid = buildNid(hIcon, lastConfig.tip || 'KeyMusic');
  return Shell_NotifyIconW(NIM_ADD, nid);
}

function updateTip(tip) {
  lastConfig.tip = tip;
  const nid = buildNid(hIcon, tip);
  return Shell_NotifyIconW(NIM_MODIFY, nid);
}

/* ---------- 菜单 ---------- */
const FORES = [
  ['红', '#ff0000'], ['橙黄', '#ff6600'], ['绿', '#00ff44'], ['青', '#00e5ff'],
  ['蓝', '#0066ff'], ['紫', '#a020ff'], ['粉', '#ff2d8a'], ['白', '#ffffff']
];
const BACKS = [
  ['黑（全灭）', '#000000'], ['暗红', '#2e0000'], ['暗蓝', '#001a33'],
  ['暗绿', '#00220a'], ['暗紫', '#1a0030']
];
const BRIGHTS = [30, 50, 75, 100];
const FPSS = [6, 10, 12, 15, 20];

function buildMenu() {
  const cfg = km.getConfig();
  const h = CreatePopupMenu();

  const enabled = !!cfg.enabled;
  AppendMenuW(h, MF_STRING | (enabled ? MF_CHECKED : 0), u32(1), enabled ? '律动：开' : '律动：关');

  const hFore = CreatePopupMenu();
  FORES.forEach(([name, hex], i) => {
    const checked = String(cfg.fore).toLowerCase() === hex ? MF_CHECKED : 0;
    AppendMenuW(hFore, MF_STRING | checked, u32(10 + i), name + '   ' + hex);
  });
  AppendMenuW(h, MF_POPUP, u32(addr(hFore)), '主色');

  const hBack = CreatePopupMenu();
  BACKS.forEach(([name, hex], i) => {
    const checked = String(cfg.back).toLowerCase() === hex ? MF_CHECKED : 0;
    AppendMenuW(hBack, MF_STRING | checked, u32(20 + i), name + '   ' + hex);
  });
  AppendMenuW(h, MF_POPUP, u32(addr(hBack)), '底色');

  const hBright = CreatePopupMenu();
  BRIGHTS.forEach((p, i) => {
    const checked = Math.abs(cfg.brightness - p / 100) < 0.01 ? MF_CHECKED : 0;
    AppendMenuW(hBright, MF_STRING | checked, u32(30 + i), p + '%');
  });
  AppendMenuW(h, MF_POPUP, u32(addr(hBright)), '亮度');

  const hFps = CreatePopupMenu();
  FPSS.forEach((f, i) => {
    const checked = Number(cfg.fps) === f ? MF_CHECKED : 0;
    AppendMenuW(hFps, MF_STRING | checked, u32(40 + i), f + ' fps');
  });
  AppendMenuW(h, MF_POPUP, u32(addr(hFps)), '刷新率');

  AppendMenuW(h, MF_SEPARATOR, 0n, null);

  const hSlots = CreatePopupMenu();
  AppendMenuW(hSlots, MF_STRING | (Number(cfg.slots) === 85 ? MF_CHECKED : 0), u32(50), '仅主键区（85 槽，ATK 一致）');
  AppendMenuW(hSlots, MF_STRING | (Number(cfg.slots) === 131 ? MF_CHECKED : 0), u32(51), '全键区（131 槽，含小键盘）');
  AppendMenuW(h, MF_POPUP, u32(addr(hSlots)), '键位范围');

  const hTest = CreatePopupMenu();
  AppendMenuW(hTest, MF_STRING, u32(61), '全红（覆盖全部槽位）');
  AppendMenuW(hTest, MF_STRING, u32(62), '索引梯度（红由暗到亮）');
  AppendMenuW(hTest, MF_STRING, u32(63), '只点 85-99（红）');
  AppendMenuW(hTest, MF_STRING, u32(64), '只点 100-115（绿）');
  AppendMenuW(hTest, MF_STRING, u32(65), '只点 116-131（蓝）');
  AppendMenuW(hTest, MF_STRING, u32(66), '全灭');
  AppendMenuW(h, MF_POPUP, u32(addr(hTest)), '测试');

  AppendMenuW(h, MF_STRING, u32(60), '打开控制台');

  AppendMenuW(h, MF_SEPARATOR, 0n, null);

  AppendMenuW(h, MF_STRING | (cfg.keyLight ? MF_CHECKED : 0), u32(71), '按键点亮');
  AppendMenuW(h, MF_STRING | (cfg.keyIdleBlack !== false ? MF_CHECKED : 0), u32(72), '静音时全灭（只亮按下的键）');
  AppendMenuW(h, MF_STRING | (cfg.keyHalo !== false ? MF_CHECKED : 0), u32(73), '涟漪扩散（周围渐淡）');

  AppendMenuW(h, MF_STRING | (autoStartEnabled() ? MF_CHECKED : 0), u32(70), '开机自启');

  AppendMenuW(h, MF_SEPARATOR, 0n, null);

  AppendMenuW(h, MF_STRING, u32(90), '退出 KeyMusic');

  return { h, hFore, hBack, hBright, hFps, hSlots, hTest, children: [hFore, hBack, hBright, hFps, hSlots, hTest] };
}

function destroyMenuSet(m) {
  for (const c of m.children) { try { DestroyMenu(c); } catch (e) { /* ignore */ } }
  try { DestroyMenu(m.h); } catch (e) { /* ignore */ }
}

function showMenu() {
  try {
    const m = buildMenu();
    const pt = Buffer.alloc(8);
    GetCursorPos(pt);
    const x = pt.readInt32LE(0);
    const y = pt.readInt32LE(4);

    SetForegroundWindow(hwnd);
    const cmd = TrackPopupMenu(
      m.h,
      TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_NONOTIFY,
      x, y, 0, hwnd, null
    );
    PostMessageW(hwnd, WM_NULL, 0n, 0n);
    destroyMenuSet(m);

    if (cmd > 0) handleCommand(cmd);
  } catch (e) {
    console.log('[tray] showMenu failed: ' + (e && e.stack ? e.stack : e));
  }
}

function handleCommand(cmd) {
  try {
    if (cmd === 1) {
      km.applyConfig({ enabled: !km.getConfig().enabled });
    } else if (cmd >= 10 && cmd < 10 + FORES.length) {
      km.applyConfig({ fore: FORES[cmd - 10][1] });
    } else if (cmd >= 20 && cmd < 20 + BACKS.length) {
      km.applyConfig({ back: BACKS[cmd - 20][1] });
    } else if (cmd >= 30 && cmd < 30 + BRIGHTS.length) {
      km.applyConfig({ brightness: BRIGHTS[cmd - 30] / 100 });
    } else if (cmd >= 40 && cmd < 40 + FPSS.length) {
      km.applyConfig({ fps: FPSS[cmd - 40] });
    } else if (cmd === 50) {
      km.applyConfig({ slots: 85 });
    } else if (cmd === 51) {
      km.applyConfig({ slots: 131 });
    } else if (cmd === 60) {
      require('child_process').spawn('cmd', ['/c', 'start', '', 'http://127.0.0.1:7331/'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (cmd === 61) {
      km.runProbe({ mode: 'solid', color: '#ff0000', slots: 131 });
    } else if (cmd === 62) {
      km.runProbe({ mode: 'index', slots: 131 });
    } else if (cmd === 63) {
      km.runProbe({ mode: 'range', from: 85, to: 99, color: '#ff0000', slots: 131 });
    } else if (cmd === 64) {
      km.runProbe({ mode: 'range', from: 100, to: 115, color: '#00ff00', slots: 131 });
    } else if (cmd === 65) {
      km.runProbe({ mode: 'range', from: 116, to: 131, color: '#0000ff', slots: 131 });
    } else if (cmd === 66) {
      km.runProbe({ mode: 'off', slots: 131 });
    } else if (cmd === 71) {
      km.applyConfig({ keyLight: !km.getConfig().keyLight });
    } else if (cmd === 72) {
      km.applyConfig({ keyIdleBlack: km.getConfig().keyIdleBlack === false });
    } else if (cmd === 73) {
      km.applyConfig({ keyHalo: km.getConfig().keyHalo === false });
    } else if (cmd === 70) {
      setAutoStart(!autoStartEnabled());
    } else if (cmd === 90) {
      km.quit();
    }
  } catch (e) {
    console.log('[tray] command ' + cmd + ' failed: ' + (e && e.stack ? e.stack : e));
  }
}

/* ---------- 开机自启（统一走计划任务 KeyMusic，禁止 HKCU Run 第二入口） ----------
 * 旧实现用 reg add HKCU\...\Run 写 "node.exe" "app.js"：
 *   1) 直接起 node → 每次开机弹一个黑框控制台；
 *   2) 与计划任务并存 → 两个实例抢 HID 与 7331 端口。
 * 现在托盘开关只操作计划任务，并顺手删掉旧的 Run 项。
 */
const TASK_NAME = 'KeyMusic';
const TASK_XML = path.join(__dirname, 'keymusic-task.xml');
const TASK_TPL = path.join(__dirname, 'keymusic-task.template.xml');

function taskXmlText() {
  try {
    const buf = execFileSync('schtasks', ['/query', '/tn', TASK_NAME, '/xml'], {
      stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true
    });
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le');
    let text = buf.toString('utf8');
    // 无 BOM 的 UTF-16LE 会解成一堆 \u0000，退回 utf16le 再解一次
    if (text.indexOf('\u0000') !== -1) text = buf.toString('utf16le');
    return text;
  } catch (e) {
    return '';
  }
}

function autoStartEnabled() {
  const xml = taskXmlText();
  if (!xml) return false;
  const all = xml.match(/<Enabled>(true|false)<\/Enabled>/g);
  if (!all || !all.length) return true;
  return /true/.test(all[all.length - 1]);
}

function createTask() {
  let xml = '';
  try {
    // 模板是 UTF-8：去掉 BOM 与 XML 声明，schtasks 对 encoding 声明很挑剔
    xml = fs.readFileSync(TASK_TPL, 'utf8').replace(/^\uFEFF/, '');
    xml = xml.replace(/^\s*<\?xml[^>]*\?>/, '');
    xml = xml.replace(/\{\{WORKDIR\}\}/g, __dirname);
  } catch (e) {
    xml = '';
  }
  let xmlPath = TASK_XML;
  if (xml) {
    xmlPath = path.join(require('os').tmpdir(), 'keymusic-task.render.xml');
    fs.writeFileSync(xmlPath, '\ufeff' + xml, 'utf16le');
  }
  execFileSync('schtasks', ['/create', '/tn', TASK_NAME, '/xml', xmlPath, '/f'], {
    stdio: 'ignore', windowsHide: true
  });
}

function setAutoStart(on) {
  // 无条件清掉旧版 HKCU Run 第二入口（黑框 + 双实例的根源）
  try {
    execFileSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { stdio: 'ignore', windowsHide: true });
  } catch (e) { /* 本来就不存在 */ }

  if (on) {
    if (!taskXmlText()) createTask();
    try {
      execFileSync('schtasks', ['/change', '/tn', TASK_NAME, '/enable'], { stdio: 'ignore', windowsHide: true });
    } catch (e) {
      createTask();
      execFileSync('schtasks', ['/change', '/tn', TASK_NAME, '/enable'], { stdio: 'ignore', windowsHide: true });
    }
  } else {
    try {
      execFileSync('schtasks', ['/change', '/tn', TASK_NAME, '/disable'], { stdio: 'ignore', windowsHide: true });
    } catch (e) { /* ignore */ }
  }
}

/* ---------- 窗口过程 ---------- */
let wndProcRef = null;

const WndProcProto = koffi.proto('intptr_t __stdcall KeyMusicWndProc(void *hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)');

const WNDCLASSEXW = koffi.struct('WNDCLASSEXW', {
  cbSize: 'uint32_t',
  style: 'uint32_t',
  lpfnWndProc: koffi.pointer(WndProcProto),
  cbClsExtra: 'int32_t',
  cbWndExtra: 'int32_t',
  hInstance: 'void *',
  hIcon: 'void *',
  hCursor: 'void *',
  hbrBackground: 'void *',
  lpszMenuName: 'str16',
  lpszClassName: 'str16',
  hIconSm: 'void *'
});

const RegisterClassExW = user32.func('uint16 __stdcall RegisterClassExW(WNDCLASSEXW *lpWndClass)');

function createWindow() {
  wndProcRef = koffi.register((hW, msg, wParam, lParam) => {
    try {
      if (msg === WM_TRAY) {
        const ev = Number(lParam) & 0xffff;
        if (ev === WM_RBUTTONUP || ev === WM_CONTEXTMENU) {
          showMenu();
        } else if (ev === WM_LBUTTONDBLCLK) {
          handleCommand(60);
        }
        return 0;
      }
      if (taskbarCreatedMsg && msg === taskbarCreatedMsg) {
        addIcon();
        return 0;
      }
      if (msg === WM_DESTROY) {
        return 0;
      }
    } catch (e) {
      console.log('[tray] wndproc failed: ' + (e && e.stack ? e.stack : e));
      return 0;
    }
    return DefWindowProcW(hW, msg, wParam, lParam);
  }, koffi.pointer(WndProcProto));

  const hInst = GetModuleHandleW(null);
  const wc = {
    cbSize: koffi.sizeof(WNDCLASSEXW),
    style: 0,
    lpfnWndProc: wndProcRef,
    cbClsExtra: 0,
    cbWndExtra: 0,
    hInstance: hInst,
    hIcon: hIcon,
    hCursor: null,
    hbrBackground: null,
    lpszMenuName: null,
    lpszClassName: 'KeyMusicTrayWnd',
    hIconSm: hIcon
  };

  const atom = RegisterClassExW(wc);
  if (!atom) {
    const err = GetLastError();
    throw new Error('RegisterClassExW failed err=' + err + ' size=' + koffi.sizeof(WNDCLASSEXW));
  }
  const w = CreateWindowExW(0, 'KeyMusicTrayWnd', windowTitle, 0, 0, 0, 0, 0, null, null, hInst, null);
  if (!w) {
    const err = GetLastError();
    throw new Error('CreateWindowExW failed err=' + err);
  }
  return w;
}

/* ---------- 消息泵 ---------- */
const msgBuf = Buffer.alloc(48);

function pump() {
  try {
    while (PeekMessageW(msgBuf, null, 0, 0, PM_REMOVE)) {
      TranslateMessage(msgBuf);
      DispatchMessageW(msgBuf);
    }
  } catch (e) {
    console.log('[tray] pump error: ' + (e && e.message ? e.message : e));
  }
}

/* ---------- 状态同步 ---------- */
let tipAt = 0;
function refreshTip() {
  const now = Date.now();
  if (now - tipAt < 2500) return;
  tipAt = now;
  try {
    const s = km.state();
    const st = s.status;
    let dev = '设备未连';
    if (st.device) {
      if (st.linkState === 'ONLINE') dev = '在线';
      else if (st.linkState === 'DEGRADED') dev = '休眠保护';
      else if (st.linkState === 'COOLDOWN') dev = '冷却校准';
      else dev = '设备已连';
    }
    const aud = st.audio ? '音频正常' : '无音频';
    const tip = 'KeyMusic · ' + dev + ' · ' + aud + ' · ' + st.slots + '槽 · ' + st.fps + 'fps';
    updateTip(tip);
  } catch (e) { /* ignore */ }
}

/* ---------- 初始化 ---------- */
function init(api) {
  km = api;

  const iconPath = path.join(__dirname, 'keymusic.ico');
  if (fs.existsSync(iconPath)) {
    hIcon = LoadImageW(null, iconPath, IMAGE_ICON, 32, 32, LR_LOADFROMFILE);
  }
  if (!hIcon) {
    hIcon = LoadImageW(null, 'IDI_APPLICATION', IMAGE_ICON, 32, 32, 0);
  }

  taskbarCreatedMsg = RegisterWindowMessageW('TaskbarCreated');
  hwnd = createWindow();

  if (!addIcon()) {
    throw new Error('Shell_NotifyIcon(NIM_ADD) failed');
  }

  refreshTip();
  tickTimer = setInterval(() => {
    pump();
    refreshTip();
  }, 40);
  if (tickTimer.unref) tickTimer.unref();

  return {
    destroy() {
      try { updateTip('KeyMusic'); Shell_NotifyIconW(NIM_DELETE, buildNid(hIcon, '')); } catch (e) { /* ignore */ }
      try { if (tickTimer) clearInterval(tickTimer); } catch (e) { /* ignore */ }
      try { if (hwnd) DestroyWindow(hwnd); } catch (e) { /* ignore */ }
    }
  };
}

module.exports = { init };
