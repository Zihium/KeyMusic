/**
 * KeyMusic —— VGN S99（evision 协议 / 2.4G 接收器）音乐律动常驻推流器
 * 不依赖 ATK HUB 运行；协议来自对 ATK HUB 3.2.34 源码与实测抓包。
 *
 * 无线 HID 报文（reportId = 4，总长 64 字节）
 *   [0]      reportId = 4
 *   [1..2]   requestCode (LE, 1..65535 递增，用于匹配 ACK)
 *   [3]      commandId: 18 = start_sync_music, 26 = power_info (探活)；回包为 0xff 表示无线超时/失败
 *   [4]      本包数据长度
 *   [5..6]   数据在整帧中的字节偏移 (LE)
 *   [7]      保留 0
 *   [8..]    RGB888 数据（每包最多 56 字节，对应 ATK HUB Bt._maxdataLen = 56）
 *
 * 防掉线核心机制：
 *   1. 逐包 Stop-and-Wait ACK 背压：发一包等对应 requestCode 回包再发下一包，绝不灌爆接收器队列；
 *   2. 熔断退避与冷却：收到 0xff 或单包超时立刻中止本帧剩余分包，进入冷却/低频 cmd=26 探活，避免锁死接收器；
 *   3. 同帧去重 + 静音归零：音频静止后衰减归零发一帧即进入 0 包/秒静默，让键盘可正常省电休眠；
 *   4. 全链路零分配：复用帧池、写入数组与发送缓冲。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const HID = require('node-hid');
const { AudioModule } = require('music-rhythm-node');

const DIR = __dirname;
const CFG_PATH = path.join(DIR, 'config.json');
const LOG_PATH = path.join(DIR, 'app.log');

/* ---------- 日志落盘（静默启动时没有控制台） ---------- */
(function initLog() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > 1024 * 1024) fs.writeFileSync(LOG_PATH, '');
  } catch (e) {
    try { fs.writeFileSync(LOG_PATH, ''); } catch (e2) { /* ignore */ }
  }
  const origLog = console.log.bind(console);
  const origErr = console.error.bind(console);
  const write = (line) => {
    try { fs.appendFileSync(LOG_PATH, new Date().toISOString() + ' ' + line + '\n'); } catch (e) { /* ignore */ }
  };
  console.log = (...a) => {
    const l = a.join(' ');
    try { origLog(l); } catch (e) { /* 无控制台时忽略 */ }
    write(l);
  };
  console.error = (...a) => {
    const l = a.join(' ');
    try { origErr(l); } catch (e) { /* ignore */ }
    write('ERR ' + l);
  };
  process.on('uncaughtException', (e) => {
    write('UNCAUGHT ' + (e && e.stack ? e.stack : String(e)));
  });
  process.on('unhandledRejection', (e) => {
    write('UNHANDLED ' + (e && e.stack ? e.stack : String(e)));
  });
})();

/* ---------- 单实例保护：端口 + PID 锁双保险，避免开机自启/手动启动并存 ----------
 * 旧版遗留的 HKCU Run 项与计划任务会各拉一个进程，两个实例抢同一个 HID 句柄
 * 和 7331 端口，先到的占端口、后到的留一个黑框空转。这里在一切初始化之前拦住。
 */
(function singleInstance() {
  const LOCK = path.join(os.tmpdir(), 'keymusic.lock');
  try {
    const pid = parseInt(fs.readFileSync(LOCK, 'utf8'), 10);
    if (pid && pid !== process.pid) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = (e && e.code === 'EPERM'); }
      if (alive) {
        console.log('[lock] 已有实例 PID ' + pid + ' 在运行，本进程退出');
        process.exit(0);
      }
    }
  } catch (e) { /* 无锁文件或不可读 */ }
  try { fs.writeFileSync(LOCK, String(process.pid)); } catch (e) { /* ignore */ }
  const release = () => {
    try {
      if (parseInt(fs.readFileSync(LOCK, 'utf8'), 10) === process.pid) fs.unlinkSync(LOCK);
    } catch (e) { /* ignore */ }
  };
  process.on('exit', release);
  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGHUP', () => process.exit(0));
})();

const DEFAULTS = {
  enabled: true,
  fore: '#1443ff',
  back: '#000000',
  gain: 0.75,
  smooth: 0.64,
  fps: 12,
  brightness: 1.0,
  gapMs: 1,
  slots: 131,
  chunk: 56,
  keyLight: false,
  keyColor: '#ffffff',
  keyFade: 260,
  keyLightOnly: false,
  keyIdleBlack: true,
  keyHalo: true,
  keyHaloRadius: 1.7,
  keyHaloStrength: 0.55,
  vid: 0x320f,
  pid: 0x5088,
  usagePage: 65308,
  usage: 146
};

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
    return Object.assign({}, DEFAULTS, raw);
  } catch (e) {
    return Object.assign({}, DEFAULTS);
  }
}
let config = loadConfig();

/* ---------- 按键点亮（可选模块，koffi 缺失时静默降级） ---------- */
let keylight = null;
try {
  keylight = require('./keylight.js');
  keylight.setConfig(config);
  if (config.keyLight) keylight.setEnabled(true);
} catch (e) {
  keylight = null;
  console.log('[keylight] 不可用: ' + (e && e.message ? e.message : e));
}

function saveConfig() {
  const tmp = CFG_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CFG_PATH);
}

/* ---------- 颜色 ---------- */
function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return [0, 0, 0];
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}
function scaleRgb(rgb, k) {
  k = Math.max(0, Math.min(1, k));
  return [Math.round(rgb[0] * k), Math.round(rgb[1] * k), Math.round(rgb[2] * k)];
}

/* ---------- 键位矩阵（evision 固件映射，255 = 空位；84 = 255 哨兵槽） ---------- */
const MATRIX = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 255, 255],
  [30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 255],
  [45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 255, 255],
  [59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 255, 255],
  [255, 255, 255, 73, 74, 75, 255, 76, 255, 77, 78, 79, 80, 81, 82, 83]
];
const EXTRA_SLOTS = [84];
const MAX_SLOTS = 131;
const MAX_BYTES = MAX_SLOTS * 3;
const REPORT_ID = 4;
const REPORT_LEN = 64;
const CMD_MUSIC = 18;
const CMD_POWER = 26;
const CMD_ERR = 0xff;

const PACKET_TIMEOUT_MS = 350;
const COOLDOWN_MS = 1200;        // 给接收器释放内部 ~1018ms RF 超时事务的时间
const PROBE_TIMEOUT_MS = 1300;   // 探活窗口略大于接收器内部 ~1018ms 超时
const BACKOFF_MIN_MS = 2000;
const BACKOFF_MAX_MS = 5000;

function frameSlots() {
  const v = Number(config.slots);
  if (!Number.isFinite(v)) return 85;
  return Math.max(85, Math.min(MAX_SLOTS, Math.round(v)));
}

function chunkSize() {
  const v = Number(config.chunk);
  if (!Number.isFinite(v)) return 56;
  return Math.max(8, Math.min(56, Math.round(v)));
}

/* ---------- 复用缓冲 ---------- */
const poolA = Buffer.alloc(MAX_BYTES);
const poolB = Buffer.alloc(MAX_BYTES);
let poolFlip = false;

function takeFrame() {
  poolFlip = !poolFlip;
  return poolFlip ? poolA : poolB;
}

/* ---------- 帧构造（全部零分配） ---------- */
function makeFrame(levels, fore, back) {
  const slots = frameSlots();
  const bytes = slots * 3;
  const buf = takeFrame();
  buf.fill(0, 0, bytes);

  for (let r = 0; r < MATRIX.length; r++) {
    const need = MATRIX.length - r;
    const row = MATRIX[r];
    for (let c = 0; c < row.length; c++) {
      const key = row[c];
      if (key === 255) continue;
      const o = key * 3;
      if (o + 2 >= bytes) continue;
      const col = need <= (levels[c] || 0) ? fore : back;
      buf[o] = col[0];
      buf[o + 1] = col[1];
      buf[o + 2] = col[2];
    }
  }

  for (let e = 0; e < EXTRA_SLOTS.length; e++) {
    const o = EXTRA_SLOTS[e] * 3;
    if (o + 2 >= bytes) continue;
    buf[o] = back[0];
    buf[o + 1] = back[1];
    buf[o + 2] = back[2];
  }

  if (slots > 85) {
    let sum = 0;
    for (let i = 0; i < 16; i++) sum += (levels[i] || 0);
    const k = Math.max(0.15, Math.min(1, (sum / 16) / 10));
    const r0 = Math.round(back[0] + (fore[0] - back[0]) * k);
    const g0 = Math.round(back[1] + (fore[1] - back[1]) * k);
    const b0 = Math.round(back[2] + (fore[2] - back[2]) * k);
    for (let s = 85 * 3; s + 2 < bytes; s += 3) {
      buf[s] = r0;
      buf[s + 1] = g0;
      buf[s + 2] = b0;
    }
  }

  return buf.subarray(0, bytes);
}

function makeSolidFrame(rgb, slots) {
  const bytes = slots * 3;
  const buf = takeFrame();
  for (let i = 0; i < bytes; i += 3) {
    buf[i] = rgb[0];
    buf[i + 1] = rgb[1];
    buf[i + 2] = rgb[2];
  }
  return buf.subarray(0, bytes);
}

function makeRangeFrame(from, to, rgb, slots) {
  const bytes = slots * 3;
  const buf = takeFrame();
  buf.fill(0, 0, bytes);
  const a = Math.max(0, from) * 3;
  const b = Math.min(slots, to) * 3;
  for (let i = a; i + 2 < b; i += 3) {
    buf[i] = rgb[0];
    buf[i + 1] = rgb[1];
    buf[i + 2] = rgb[2];
  }
  return buf.subarray(0, bytes);
}

function makeIndexFrame(slots) {
  const bytes = slots * 3;
  const buf = takeFrame();
  buf.fill(0, 0, bytes);
  for (let k = 0; k < slots; k++) {
    buf[k * 3] = Math.min(255, k * 3);
    buf[k * 3 + 1] = 0;
    buf[k * 3 + 2] = 0;
  }
  return buf.subarray(0, bytes);
}

/* ---------- 报文与 requestCode 分配（复用 64 字节 buffer + 复用写入数组） ---------- */
const pktBuf = Buffer.alloc(REPORT_LEN);
const writeArr = new Array(REPORT_LEN).fill(0);
let reqSeq = 0;

function nextReqCode() {
  reqSeq = (reqSeq + 1) & 0xffff;
  if (reqSeq === 0) reqSeq = 1;
  return reqSeq;
}

function buildPacket(frame, offset, len, reqCode, cmdId) {
  const out = pktBuf;
  out[0] = REPORT_ID;
  out[1] = reqCode & 0xff;
  out[2] = (reqCode >> 8) & 0xff;
  out[3] = cmdId;
  out[4] = len;
  out[5] = offset & 0xff;
  out[6] = (offset >> 8) & 0xff;
  out[7] = 0;
  if (len > 0 && frame) frame.copy(out, 8, offset, offset + len);
  const tail = 8 + len;
  for (let i = tail; i < REPORT_LEN; i++) out[i] = 0;
  return out;
}

/* ---------- HID 设备与无线健康状态机 ---------- */
let dev = null;
let devPath = null;

// DISCONNECTED | COOLDOWN | DEGRADED | ONLINE
let linkState = 'DISCONNECTED';
let acks = 0;
let nacks = 0;
let timeouts = 0;
let skippedFrames = 0;
let sentFrames = 0;

let backoffMs = BACKOFF_MIN_MS;
let consecutiveTimeouts = 0;
let usbSilentCount = 0;
let sawLateNack = false;
let lastErr = '';

let inflight = null;       // { reqCode, cmd, timer, resolve }
let probeTimer = null;
let probing = false;

const lastSentFrame = Buffer.alloc(MAX_BYTES);
let lastSentLen = -1;
let forceRefresh = true;

function clearInflight(reason) {
  if (!inflight) return;
  const cur = inflight;
  inflight = null;
  try { clearTimeout(cur.timer); } catch (e) { /* ignore */ }
  cur.resolve({ ok: false, reason });
}

function clearProbeTimer() {
  if (probeTimer) {
    clearTimeout(probeTimer);
    probeTimer = null;
  }
}

function setLinkState(next, errMsg) {
  const prev = linkState;
  linkState = next;
  if (typeof errMsg === 'string') lastErr = errMsg;
  if (prev !== next) {
    console.log('[link] ' + prev + ' -> ' + next + (lastErr ? ' (' + lastErr + ')' : ''));
  }
}

function scheduleProbe(delayMs) {
  clearProbeTimer();
  if (!dev) return;
  probeTimer = setTimeout(() => {
    probeTimer = null;
    runHealthProbe();
  }, Math.max(50, delayMs));
}

function enterCooldown(reason) {
  pendingLen = 0;
  sawLateNack = false;
  setLinkState('COOLDOWN', '2.4G 响应超时，冷却等待 (' + reason + ')');
  scheduleProbe(COOLDOWN_MS);
}

function enterDegraded(reason) {
  pendingLen = 0;
  const wasDegraded = linkState === 'DEGRADED';
  setLinkState('DEGRADED', '键盘休眠或 2.4G 无应答（保护退避中）');
  scheduleProbe(backoffMs);
  const prevBackoff = backoffMs;
  backoffMs = Math.min(BACKOFF_MAX_MS, Math.round(backoffMs * 1.5));
  if (reason && (!wasDegraded || backoffMs !== prevBackoff)) {
    console.log('[link] degraded reason=' + reason + ' nextProbe=' + backoffMs + 'ms');
  }
}

function enterOnline() {
  backoffMs = BACKOFF_MIN_MS;
  consecutiveTimeouts = 0;
  usbSilentCount = 0;
  sawLateNack = false;
  lastSentLen = -1;
  forceRefresh = true;
  clearProbeTimer();
  setLinkState('ONLINE', '');
}

function findDevice() {
  const list = HID.devices();
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (d.vendorId === config.vid && d.productId === config.pid &&
        d.usagePage === config.usagePage && d.usage === config.usage) return d;
  }
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (d.vendorId === config.vid && d.productId === config.pid &&
        d.usagePage >= 0xff00) return d;
  }
  return null;
}

function handleInputReport(buf) {
  if (!buf || buf.length < 4 || buf[0] !== REPORT_ID) return;
  const rxReq = buf[1] | (buf[2] << 8);
  const rxCmd = buf[3];

  if (rxReq === 0) {
    if (rxCmd === CMD_ERR) {
      nacks++;
    } else if (linkState === 'DEGRADED' && !probing) {
      // 收到来自键盘的非错误主动报告（如唤醒），提前触发轻量探活
      scheduleProbe(150);
    }
    return;
  }

  if (inflight && rxReq === inflight.reqCode) {
    const cur = inflight;
    inflight = null;
    clearTimeout(cur.timer);
    if (rxCmd === CMD_ERR) {
      nacks++;
      usbSilentCount = 0;
      cur.resolve({ ok: false, reason: 'nack', cmd: rxCmd });
    } else {
      acks++;
      usbSilentCount = 0;
      cur.resolve({ ok: true, reason: 'ack', cmd: rxCmd });
    }
    return;
  }

  // 迟到包（通常是此前 350ms 超时中断后，接收器在 ~1018ms 吐出的状态包）
  if (rxCmd === CMD_ERR) {
    nacks++;
    usbSilentCount = 0;
    sawLateNack = true;
  } else {
    acks++;
    usbSilentCount = 0;
  }
}

function openDevice() {
  const info = findDevice();
  if (!info) {
    if (dev) closeDevice('device removed');
    return false;
  }
  if (dev && devPath === info.path) return true;
  closeDevice('reopen');
  try {
    dev = new HID.HID(info.path);
    devPath = info.path;
    dev.on('data', handleInputReport);
    dev.on('error', (e) => {
      console.log('[hid] error event: ' + (e && e.message ? e.message : e));
      closeDevice('hid error');
    });
    console.log('[hid] opened ' + info.path);
    backoffMs = BACKOFF_MIN_MS;
    consecutiveTimeouts = 0;
    usbSilentCount = 0;
    // 启动先走一次轻量 cmd=26 探活校验，键盘休眠时不盲打 8 包数据帧
    setLinkState('COOLDOWN', '正在校验 2.4G 键盘链路...');
    scheduleProbe(80);
    return true;
  } catch (e) {
    console.log('[hid] open failed: ' + e.message);
    dev = null;
    devPath = null;
    setLinkState('DISCONNECTED', 'HID 打开失败: ' + e.message);
    return false;
  }
}

function closeDevice(reason) {
  clearProbeTimer();
  clearInflight('closed');
  pendingLen = 0;
  if (dev) {
    try { dev.close(); } catch (e) { /* ignore */ }
    console.log('[hid] closed' + (reason ? ' (' + reason + ')' : ''));
  }
  dev = null;
  devPath = null;
  lastSentLen = -1;
  setLinkState('DISCONNECTED', '设备未连接（检查 2.4G 接收器）');
}

function writePacket(pkt) {
  if (!dev) return false;
  try {
    for (let i = 0; i < REPORT_LEN; i++) writeArr[i] = pkt[i];
    dev.write(writeArr);
    return true;
  } catch (e) {
    lastErr = 'HID 写入失败: ' + e.message;
    closeDevice('write error');
    return false;
  }
}

function sendPacketAndWait(pkt, reqCode, cmd, timeoutMs) {
  return new Promise((resolve) => {
    if (!dev) { resolve({ ok: false, reason: 'closed' }); return; }
    clearInflight('preempted');
    const timer = setTimeout(() => {
      if (inflight && inflight.reqCode === reqCode) {
        inflight = null;
        timeouts++;
        resolve({ ok: false, reason: 'timeout' });
      }
    }, timeoutMs);
    inflight = { reqCode, cmd, timer, resolve };
    if (!writePacket(pkt)) {
      if (inflight && inflight.reqCode === reqCode) {
        clearTimeout(inflight.timer);
        inflight = null;
        resolve({ ok: false, reason: 'write_err' });
      }
    }
  });
}

/* ---------- 轻量探活（单包 cmd=26 power_info） ---------- */
async function runHealthProbe() {
  if (probing || !dev || sending) return false;
  if (linkState === 'ONLINE') return true;
  probing = true;
  try {
    // 若刚才单包超时冷却期间已经收到迟到的 0xff，说明键盘处于离线/休眠，直接进入退避
    if (linkState === 'COOLDOWN' && sawLateNack) {
      sawLateNack = false;
      enterDegraded('late_nack');
      return false;
    }
    const req = nextReqCode();
    const res = await sendPacketAndWait(buildPacket(null, 0, 0, req, CMD_POWER), req, CMD_POWER, PROBE_TIMEOUT_MS);
    if (!dev) return false;
    if (res.ok) {
      enterOnline();
      return true;
    }
    if (res.reason === 'timeout') {
      usbSilentCount++;
      if (usbSilentCount >= 3) {
        console.log('[hid] receiver silent x' + usbSilentCount + ', resetting handle');
        closeDevice('usb silent x3');
        return false;
      }
    }
    enterDegraded(res.reason);
    return false;
  } finally {
    probing = false;
  }
}

/* ---------- 严格串行 Stop-and-Wait 推流队列（零分配） ---------- */
const pendingBuf = Buffer.alloc(MAX_BYTES);
let pendingLen = 0;
const txFrameBuf = Buffer.alloc(MAX_BYTES);
let sending = false;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function drainQueue() {
  if (sending) return;
  sending = true;
  try {
    while (pendingLen > 0 && dev && linkState === 'ONLINE') {
      const total = pendingLen;
      pendingBuf.copy(txFrameBuf, 0, 0, total);
      pendingLen = 0;

      const chunk = chunkSize();
      const chunks = Math.ceil(total / chunk);
      const gap = Math.max(0, Math.min(20, config.gapMs | 0));
      let frameOk = true;

      for (let i = 0; i < chunks; i++) {
        if (!dev || linkState !== 'ONLINE') { frameOk = false; break; }
        const off = i * chunk;
        const len = Math.min(chunk, total - off);
        const req = nextReqCode();
        const r = await sendPacketAndWait(
          buildPacket(txFrameBuf, off, len, req, CMD_MUSIC),
          req,
          CMD_MUSIC,
          PACKET_TIMEOUT_MS
        );
        if (!r.ok) {
          frameOk = false;
          if (r.reason === 'nack') {
            consecutiveTimeouts = 0;
            enterDegraded('music_nack');
          } else if (r.reason === 'timeout') {
            consecutiveTimeouts++;
            if (consecutiveTimeouts >= 2) {
              enterDegraded('timeout_x2');
            } else {
              enterCooldown('pkt_timeout');
            }
          }
          break;
        }
        consecutiveTimeouts = 0;
        if (gap > 0 && i + 1 < chunks) {
          await sleep(gap);
        }
      }

      if (frameOk) sentFrames++;
    }
  } finally {
    sending = false;
    if (pendingLen > 0 && dev && linkState === 'ONLINE') {
      setImmediate(drainQueue);
    }
  }
}

function pushFrame(frame) {
  if (!dev || linkState !== 'ONLINE') return false;
  const len = Math.min(MAX_BYTES, frame.length);
  frame.copy(pendingBuf, 0, 0, len);
  pendingLen = len;
  if (!sending) drainQueue();
  return true;
}

/* ---------- 音频 ---------- */
const audio = new AudioModule();
let rawLevels = new Float32Array(16);
let lastAudioAt = 0;
let lastRaw = new Array(16).fill(0);
let audioProbeLogged = 0;

function toNumberArray(evt) {
  if (evt == null) return null;
  if (typeof evt === 'number') return null;
  if (ArrayBuffer.isView(evt) && !(evt instanceof DataView)) return evt;
  if (Array.isArray(evt)) return evt;
  if (typeof evt === 'string') {
    const parts = evt.split(',');
    const out = new Float32Array(parts.length);
    for (let i = 0; i < parts.length; i++) {
      const v = parseFloat(parts[i]);
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return out;
  }
  if (typeof evt === 'object' && typeof evt.length === 'number') return evt;
  if (typeof evt === 'object' && typeof evt.data !== 'undefined') return toNumberArray(evt.data);
  return null;
}

const BANDS = 16;

function resampleToBands(evt) {
  const arr = toNumberArray(evt);
  if (!arr) return;
  const n = arr.length;
  if (!n) return;

  if (audioProbeLogged < 3) {
    audioProbeLogged++;
    let mn = Infinity, mx = -Infinity, sum = 0;
    for (let i = 0; i < n; i++) {
      const v = Number(arr[i]);
      if (Number.isFinite(v)) { if (v < mn) mn = v; if (v > mx) mx = v; sum += v; }
    }
    const head = [];
    for (let i = 0; i < Math.min(n, 8); i++) head.push(Math.round(Number(arr[i]) * 100) / 100);
    console.log('[audio] n=' + n + ' min=' + (Math.round(mn * 100) / 100) +
      ' max=' + (Math.round(mx * 100) / 100) + ' avg=' + (Math.round((sum / n) * 100) / 100) +
      ' head=' + JSON.stringify(head));
  }

  const out = new Float32Array(BANDS);

  if (n === BANDS) {
    for (let b = 0; b < BANDS; b++) {
      const v = Number(arr[b]);
      out[b] = Number.isFinite(v) ? v : 0;
    }
  } else if (n > BANDS) {
    const w = n / BANDS;
    for (let b = 0; b < BANDS; b++) {
      const s = Math.floor(b * w);
      const e = Math.min(n, Math.floor((b + 1) * w));
      let sum = 0, cnt = 0;
      for (let i = s; i < e; i++) {
        const v = Number(arr[i]);
        if (Number.isFinite(v)) { sum += v; cnt++; }
      }
      out[b] = cnt ? sum / cnt : 0;
    }
  } else {
    const step = (n - 1) / (BANDS - 1);
    for (let b = 0; b < BANDS; b++) {
      const p = b * step;
      const s = Math.floor(p);
      const c = Math.min(s + 1, n - 1);
      const f = p - s;
      const vs = Number(arr[s]);
      const vc = Number(arr[c]);
      out[b] = (Number.isFinite(vs) ? vs : 0) * (1 - f) + (Number.isFinite(vc) ? vc : 0) * f;
    }
  }

  rawLevels = out;
  for (let i = 0; i < BANDS; i++) lastRaw[i] = out[i];
  lastAudioAt = Date.now();
}

audio.addCallback((evt) => {
  try { resampleToBands(evt); } catch (e) { /* ignore */ }
});

let audioOn = false;
function startAudio() {
  if (audioOn) return;
  try {
    audio.startCollecting({ gravity: 20, volume: 0.7, resolution: 64, fft_resolution: 16384 });
    audioOn = true;
  } catch (e) {
    console.log('[audio] start failed: ' + e.message);
  }
}
function stopAudio() {
  if (!audioOn) return;
  try { audio.stopCollecting(); } catch (e) { /* ignore */ }
  audioOn = false;
}

/* ---------- 电平（无音频超时自动清零，配合帧去重进入零发包静默） ---------- */
const smoothLevels = new Float32Array(16);
const levelOut = new Array(16).fill(0);

function updateLevels(now) {
  if (lastAudioAt > 0 && now - lastAudioAt > 600) {
    rawLevels.fill(0);
    for (let i = 0; i < 16; i++) lastRaw[i] = 0;
  }
  const keep = Math.max(0, Math.min(0.95, config.smooth));
  const gain = Math.max(0.1, Math.min(4, config.gain));
  for (let i = 0; i < 16; i++) {
    const rv = Number.isFinite(rawLevels[i]) ? rawLevels[i] : 0;
    const v = rv * gain > 10 ? 10 : (rv * gain < 0 ? 0 : rv * gain);
    let s = smoothLevels[i] * keep + v * (1 - keep);
    if (s < 0.02) s = 0;
    if (!Number.isFinite(s)) s = 0;
    smoothLevels[i] = s;
    levelOut[i] = Math.round(s);
  }
  return levelOut;
}

/* ---------- 主循环：自适应 setTimeout 链 + 同帧去重 ---------- */
let timer = null;
let nextFrameAt = 0;
let fpsAt = Date.now();
let fpsMarkFrames = 0;
let currentFps = 0;
let idleNow = false;      // 上一帧是否判定为静音

function periodMs() {
  return Math.max(16, Math.round(1000 / Math.max(1, Math.min(60, config.fps))));
}

function scheduleNext() {
  const p = periodMs();
  const now = Date.now();
  if (nextFrameAt < now - p) nextFrameAt = now;
  const wait = Math.max(1, nextFrameAt - now);
  nextFrameAt += p;
  timer = setTimeout(tick, wait);
}

function tick() {
  const now = Date.now();
  /* 两个模式互相独立：
   *   律动开 + 按键点亮开 → 频谱底 + 按键覆盖（叠加，只提亮不压暗）
   *   律动开 + 按键点亮关 → 纯频谱
   *   律动关 + 按键点亮开 → 全黑底 + 按键（纯按键模式）
   *   都关              → 不发帧
   */
  const rhythmOn = !!config.enabled;
  const keyOn = !!(keylight && config.keyLight);
  if ((rhythmOn || keyOn) && dev && linkState === 'ONLINE') {
    if (!sending) {
      const slots = frameSlots();
      let frame;
      let idle = false;
      if (rhythmOn) {
        const levels = updateLevels(now);
        idle = true;
        for (let i = 0; i < levels.length; i++) { if (levels[i] !== 0) { idle = false; break; } }
        const fore = scaleRgb(hexToRgb(config.fore), config.brightness);
        const back = scaleRgb(hexToRgb(config.back), config.brightness);
        // 静音时全灭：没有音乐就不铺底色，只留按下的键
        if (config.keyIdleBlack && keyOn && idle) {
          frame = makeSolidFrame([0, 0, 0], slots);
        } else {
          frame = makeFrame(levels, fore, back);
        }
      } else {
        idle = true;
        frame = makeSolidFrame([0, 0, 0], slots);
      }
      idleNow = idle;
      if (keyOn) keylight.overlay(frame, slots, now);
      if (!forceRefresh && lastSentLen === frame.length && frame.equals(lastSentFrame.subarray(0, lastSentLen))) {
        skippedFrames++;
      } else {
        frame.copy(lastSentFrame, 0, 0, frame.length);
        lastSentLen = frame.length;
        forceRefresh = false;
        pushFrame(frame);
      }
    }
    if (now - fpsAt >= 1000) {
      currentFps = Math.round((sentFrames - fpsMarkFrames) * 1000 / (now - fpsAt));
      fpsMarkFrames = sentFrames;
      fpsAt = now;
    }
  } else {
    currentFps = 0;
    fpsMarkFrames = sentFrames;
    fpsAt = now;
    if (!dev) {
      lastErr = '设备未连接（检查 2.4G 接收器）';
    }
  }
  scheduleNext();
}

function restartLoop() {
  if (timer) { clearTimeout(timer); timer = null; }
  nextFrameAt = Date.now();
  fpsAt = Date.now();
  fpsMarkFrames = sentFrames;
  scheduleNext();
}

/* ---------- HTTP 控制界面 ---------- */
const UI = path.join(DIR, 'ui.html');

function state() {
  return {
    ok: true,
    config,
    status: {
      device: !!dev,
      linkState,
      devicePath: devPath || '',
      audio: audioOn && (Date.now() - lastAudioAt < 1500),
      frames: sentFrames,
      acks,
      nacks,
      timeouts,
      skippedFrames,
      idle: idleNow,
      fps: currentFps,
      error: lastErr,
      slots: frameSlots(),
      bytes: frameSlots() * 3,
      chunk: chunkSize(),
      levels: levelOut,
      raw: lastRaw,
      keyLight: keylight
        ? Object.assign(keylight.info(), { only: !!(config.keyLight && !config.enabled) })
        : { enabled: false, supported: false }
    }
  };
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function applyConfig(patch) {
  const prevEnabled = config.enabled;
  if (typeof patch.enabled === 'boolean') config.enabled = patch.enabled;
  if (typeof patch.fore === 'string') config.fore = patch.fore;
  if (typeof patch.back === 'string') config.back = patch.back;
  if (typeof patch.gain === 'number') config.gain = Math.max(0.1, Math.min(4, patch.gain));
  if (typeof patch.smooth === 'number') config.smooth = Math.max(0, Math.min(0.95, patch.smooth));
  if (typeof patch.brightness === 'number') config.brightness = Math.max(0.05, Math.min(1, patch.brightness));
  if (typeof patch.fps === 'number') config.fps = Math.max(1, Math.min(60, Math.round(patch.fps)));
  if (typeof patch.gapMs === 'number') config.gapMs = Math.max(0, Math.min(20, Math.round(patch.gapMs)));
  if (typeof patch.slots === 'number') config.slots = Math.max(85, Math.min(MAX_SLOTS, Math.round(patch.slots)));
  if (typeof patch.chunk === 'number') config.chunk = Math.max(8, Math.min(56, Math.round(patch.chunk)));
  if (typeof patch.keyLight === 'boolean') config.keyLight = patch.keyLight;
  if (typeof patch.keyColor === 'string') config.keyColor = patch.keyColor;
  if (typeof patch.keyFade === 'number') config.keyFade = Math.max(60, Math.min(1500, Math.round(patch.keyFade)));
  if (typeof patch.keyLightOnly === 'boolean') config.keyLightOnly = patch.keyLightOnly;   // 兼容旧配置，已由「律动开关」取代
  if (typeof patch.keyIdleBlack === 'boolean') config.keyIdleBlack = patch.keyIdleBlack;
  if (typeof patch.keyHalo === 'boolean') config.keyHalo = patch.keyHalo;
  if (typeof patch.keyHaloRadius === 'number') config.keyHaloRadius = Math.max(1, Math.min(4, patch.keyHaloRadius));
  if (typeof patch.keyHaloStrength === 'number') config.keyHaloStrength = Math.max(0, Math.min(1, patch.keyHaloStrength));

  if (keylight) {
    keylight.setConfig(config);
    keylight.setEnabled(!!config.keyLight);
  }
  saveConfig();

  forceRefresh = true;
  lastSentLen = -1;

  /* 音频只跟「律动」开关走；按键点亮不再影响音频，两个模式互不干扰 */
  if (config.enabled) {
    startAudio();
  } else {
    stopAudio();
    if (dev && linkState === 'ONLINE') {
      pushFrame(makeSolidFrame([0, 0, 0], frameSlots()));
    }
  }
  return state();
}

function runProbe(opts) {
  const o = opts || {};
  if (!dev && !openDevice()) return { ok: false, error: '设备未连接' };
  if (linkState !== 'ONLINE') {
    scheduleProbe(50);
    return { ok: false, error: lastErr || '键盘未就绪（已触发单包探活）' };
  }
  const mode = o.mode || 'solid';
  const slots = Math.max(85, Math.min(MAX_SLOTS, Math.round(Number(o.slots) || frameSlots())));
  const solid = scaleRgb(hexToRgb(o.color || '#ff0000'), config.brightness);
  const from = Math.max(0, Math.round(Number(o.from) || 0));
  const to = Math.max(from, Math.round(Number(o.to) || slots));
  let frame;
  if (mode === 'rainbow') {
    const bytes = slots * 3;
    const buf = takeFrame();
    for (let k = 0; k < slots; k++) {
      buf[k * 3] = (k * 3) & 255;
      buf[k * 3 + 1] = (255 - k * 3) & 255;
      buf[k * 3 + 2] = 128;
    }
    frame = buf.subarray(0, bytes);
  } else if (mode === 'index') {
    frame = makeIndexFrame(slots);
  } else if (mode === 'range') {
    frame = makeRangeFrame(from, to, solid, slots);
  } else if (mode === 'off') {
    frame = makeSolidFrame([0, 0, 0], slots);
  } else {
    frame = makeSolidFrame(solid, slots);
  }
  lastSentLen = -1;
  forceRefresh = true;
  pushFrame(frame);
  return {
    ok: true, mode, slots, bytes: frame.length,
    chunks: Math.ceil(frame.length / chunkSize()), from, to
  };
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    fs.readFile(UI, (err, buf) => {
      if (err) { res.writeHead(500); res.end('ui.html missing'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(buf);
    });
    return;
  }
  if (url === '/api/state') { sendJson(res, 200, state()); return; }

  /* 单槽位闪一下（校准 / 试灯）：/api/flash?slot=49&ms=600 */
  if (url === '/api/flash') {
    const p = new URLSearchParams(req.url.split('?')[1] || '');
    const slot = Math.max(0, Math.min(MAX_SLOTS - 1, Math.round(Number(p.get('slot')) || 0)));
    const ms = Math.max(100, Math.min(3000, Math.round(Number(p.get('ms')) || 600)));
    const slots = frameSlots();
    if (!dev && !openDevice()) { sendJson(res, 200, { ok: false, error: '设备未连接' }); return; }
    const buf = makeSolidFrame([0, 0, 0], slots);
    const rgb = hexToRgb(p.get('color') || config.keyColor || '#ffffff');
    const o = slot * 3;
    if (o + 2 < buf.length) { buf[o] = rgb[0]; buf[o + 1] = rgb[1]; buf[o + 2] = rgb[2]; }
    lastSentLen = -1;
    forceRefresh = true;
    pushFrame(buf);
    if (keylight) keylight.flash(slot, ms);
    sendJson(res, 200, { ok: true, slot, ms });
    return;
  }

  if (url === '/api/probe') {
    const p = new URLSearchParams(req.url.split('?')[1] || '');
    const r = runProbe({
      mode: p.get('mode') || 'solid',
      slots: p.get('slots'),
      color: p.get('color'),
      from: p.get('from'),
      to: p.get('to')
    });
    sendJson(res, r.ok ? 200 : 503, r);
    return;
  }

  if (url === '/api/config' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const patch = JSON.parse(body || '{}');
        sendJson(res, 200, applyConfig(patch));
      } catch (e) {
        sendJson(res, 400, { ok: false, error: String(e.message || e) });
      }
    });
    return;
  }
  res.writeHead(404); res.end('not found');
});

const PORT = 7331;
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.log('[ui] 端口 ' + PORT + ' 已被占用，视为已有实例在运行，本进程退出');
    process.exit(0);
  }
  console.log('ERR [ui] ' + (e && e.message ? e.message : String(e)));
});
server.listen(PORT, '127.0.0.1', () => {
  console.log('[ui] http://127.0.0.1:' + PORT + '/');
});

/* ---------- 启动 ---------- */
if (config.enabled) startAudio();
openDevice();
restartLoop();

/* ---------- 托盘（同进程，koffi 直调 Win32） ---------- */
let tray = null;
if (config.tray !== false) {
  try {
    tray = require('./tray.js').init({
      state,
      applyConfig,
      runProbe,
      getConfig: () => config,
      quit: () => { try { shutdown(); } catch (e) { /* ignore */ } }
    });
    console.log('[tray] ready');
  } catch (e) {
    console.log('[tray] init failed: ' + (e && e.stack ? e.stack : e));
    tray = null;
  }
}

const watch = setInterval(() => {
  if (!dev) {
    openDevice();
  } else if (linkState !== 'ONLINE') {
    // 异常态确认接收器是否仍在（未物理拔出）
    if (!findDevice()) closeDevice('receiver unplugged');
  }
}, 3000);

const heartbeat = setInterval(() => {
  console.log('[hb] state=' + linkState + ' frames=' + sentFrames + ' acks=' + acks +
    ' nacks=' + nacks + ' to=' + timeouts + ' skip=' + skippedFrames +
    ' dev=' + !!dev + ' audio=' + audioOn + ' fps=' + currentFps +
    ' slots=' + frameSlots() + ' chunk=' + chunkSize() +
    ' mem=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB');
}, 30000);

function shutdown() {
  try { clearInterval(watch); } catch (e) { /* ignore */ }
  try { clearInterval(heartbeat); } catch (e) { /* ignore */ }
  try { if (timer) clearTimeout(timer); } catch (e) { /* ignore */ }
  try { stopAudio(); } catch (e) { /* ignore */ }
  try { if (tray && tray.destroy) tray.destroy(); } catch (e) { /* ignore */ }
  try { closeDevice('shutdown'); } catch (e) { /* ignore */ }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  try { audio.stopCollecting(); } catch (e) { /* ignore */ }
  clearInterval(heartbeat);
});
