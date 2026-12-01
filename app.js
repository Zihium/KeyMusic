/**
 * KeyMusic —— VGN S99（evision 协议 / 2.4G 接收器）音乐律动常驻推流器
 * 不依赖 ATK HUB 运行；协议来自对 ATK HUB 3.2.34 的实测抓包。
 *
 * 无线音乐帧报文（HID 输出报告 ID = 4，报告总长 64）
 *   [0]      reportId = 4
 *   [1..2]   requestCode（ATK HUB 实测恒为 0）
 *   [3]      commandId = 18 (start_sync_music)
 *   [4]      本包数据长度
 *   [5..6]   数据在整帧中的字节偏移 (LE)
 *   [7]      保留 0
 *   [8..]    数据（每键 3 字节 RGB888）
 *
 * 整帧 = slots × 3 字节；85 槽 = 255 字节 = 11 包（每包 24 字节，抓包实测上限）。
 * 131 槽 = 393 字节 = 17 包，覆盖副键区（小键盘/侧灯）。
 *
 * 性能要点：
 *   - 帧缓冲与报文缓冲全局复用，每帧零分配；
 *   - 同一次事件循环内连发整帧（gapMs=0），避免 setTimeout 调度开销；
 *   - 自适应 setTimeout 链，一帧发完立刻排下一帧，不空转。
 */
'use strict';

const fs = require('fs');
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

const DEFAULTS = {
  enabled: true,
  fore: '#ff0000',
  back: '#2e0000',
  gain: 1.0,
  smooth: 0.35,
  fps: 15,
  brightness: 1.0,
  gapMs: 3,
  slots: 131,
  chunk: 56,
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
const REQ_CODE = 0;

function frameSlots() {
  const v = Number(config.slots);
  if (!Number.isFinite(v)) return 85;
  return Math.max(85, Math.min(MAX_SLOTS, Math.round(v)));
}

function chunkSize() {
  const v = Number(config.chunk);
  if (!Number.isFinite(v)) return 24;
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

/* ---------- 报文（复用 64 字节 buffer + 复用写入数组） ---------- */
const pktBuf = Buffer.alloc(REPORT_LEN);
const writeArr = new Array(REPORT_LEN).fill(0);

function buildPacket(frame, offset, len) {
  const out = pktBuf;
  out[0] = REPORT_ID;
  out[1] = REQ_CODE & 0xff;
  out[2] = (REQ_CODE >> 8) & 0xff;
  out[3] = 18;
  out[4] = len;
  out[5] = offset & 0xff;
  out[6] = (offset >> 8) & 0xff;
  out[7] = 0;
  frame.copy(out, 8, offset, offset + len);
  const tail = 8 + len;
  for (let i = tail; i < REPORT_LEN; i++) out[i] = 0;
  return out;
}

/* ---------- HID 设备 ---------- */
let dev = null;
let devPath = null;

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

let acks = 0;
function openDevice() {
  const info = findDevice();
  if (!info) { if (dev) closeDevice(); return false; }
  if (dev && devPath === info.path) return true;
  closeDevice();
  try {
    dev = new HID.HID(info.path);
    devPath = info.path;
    dev.on('data', () => { acks++; });
    dev.on('error', () => { closeDevice(); });
    console.log('[hid] opened ' + info.path);
    return true;
  } catch (e) {
    console.log('[hid] open failed: ' + e.message);
    dev = null;
    devPath = null;
    return false;
  }
}

function closeDevice() {
  if (dev) {
    try { dev.close(); } catch (e) { /* ignore */ }
  }
  dev = null;
  devPath = null;
}

function writePacket(pkt) {
  if (!dev) return false;
  try {
    dev.write(Array.prototype.slice.call(pkt));
    return true;
  } catch (e) {
    lastErr = 'HID 写入失败: ' + e.message;
    closeDevice();
    return false;
  }
}

/* ---------- 发送：同循环连发整帧 ---------- */
let sending = false;
let queued = null;
let sentFrames = 0;

function pump() {
  if (sending || !queued) return;
  const frame = queued;
  queued = null;
  const total = frame.length;
  const chunk = chunkSize();
  const chunks = Math.ceil(total / chunk);
  const gap = Math.max(0, Math.min(20, config.gapMs | 0));

  if (gap === 0) {
    for (let i = 0; i < chunks; i++) {
      const off = i * chunk;
      const len = Math.min(chunk, total - off);
      if (!writePacket(buildPacket(frame, off, len))) return;
    }
    sentFrames++;
    return;
  }

  // 带间隔：拷贝一份，避免异步期间被下一帧覆盖
  const owned = Buffer.from(frame);
  sending = true;
  let i = 0;
  const step = () => {
    if (i >= chunks) { sending = false; sentFrames++; pump(); return; }
    const off = i * chunk;
    const len = Math.min(chunk, total - off);
    const ok = writePacket(buildPacket(owned, off, len));
    i++;
    if (!ok) { sending = false; return; }
    setTimeout(step, gap);
  };
  step();
}

function pushFrame(frame) {
  queued = frame;
  if (!sending) pump();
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
    // 与 ATK 的 CTt(data, 16, "average") 一致：全部 bin 线性均分 16 段取平均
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
  lastRaw = Array.from(out);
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

/* ---------- 电平（原生模块给 0..10 的 16 段，直接平滑） ---------- */
const smoothLevels = new Float32Array(16);
let levelOut = new Array(16).fill(0);

function updateLevels() {
  const keep = Math.max(0, Math.min(0.95, config.smooth));
  const gain = Math.max(0.1, Math.min(4, config.gain));
  for (let i = 0; i < 16; i++) {
    const rv = Number.isFinite(rawLevels[i]) ? rawLevels[i] : 0;
    const v = rv * gain > 10 ? 10 : (rv * gain < 0 ? 0 : rv * gain);
    let s = smoothLevels[i] * keep + v * (1 - keep);
    if (!Number.isFinite(s)) s = 0;
    smoothLevels[i] = s;
    levelOut[i] = Math.round(s);
  }
  return levelOut;
}

/* ---------- 主循环：自适应 setTimeout 链 ---------- */
let timer = null;
let nextFrameAt = 0;
let fpsAt = Date.now();
let fpsMarkFrames = 0;
let currentFps = 0;
let lastErr = '';

function periodMs() {
  return Math.max(16, Math.round(1000 / Math.max(1, Math.min(60, config.fps))));
}

function scheduleNext() {
  const p = periodMs();
  const now = Date.now();
  if (nextFrameAt < now - p) nextFrameAt = now;   // 落后太多就重置，避免追赶爆发
  const wait = Math.max(1, nextFrameAt - now);
  nextFrameAt += p;
  timer = setTimeout(tick, wait);
}

function tick() {
  if (config.enabled && dev) {
    lastErr = '';
    const fore = scaleRgb(hexToRgb(config.fore), config.brightness);
    const back = scaleRgb(hexToRgb(config.back), config.brightness);
    pushFrame(makeFrame(updateLevels(), fore, back));
    const now = Date.now();
    if (now - fpsAt >= 1000) {
      currentFps = Math.round((sentFrames - fpsMarkFrames) * 1000 / (now - fpsAt));
      fpsMarkFrames = sentFrames;
      fpsAt = now;
    }
  } else if (!dev) {
    lastErr = '设备未连接（检查 2.4G 接收器）';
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
      devicePath: devPath || '',
      audio: audioOn && (Date.now() - lastAudioAt < 1500),
      frames: sentFrames,
      acks,
      fps: currentFps,
      error: lastErr,
      slots: frameSlots(),
      bytes: frameSlots() * 3,
      chunk: chunkSize(),
      levels: levelOut,
      raw: lastRaw
    }
  };
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function applyConfig(patch) {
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
  saveConfig();
  if (config.enabled) startAudio(); else stopAudio();
  return state();
}

function runProbe(opts) {
  const o = opts || {};
  if (!dev && !openDevice()) return { ok: false, error: '设备未连接' };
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
    frame = Buffer.alloc(slots * 3);
  } else {
    frame = makeSolidFrame(solid, slots);
  }
  const owned = Buffer.from(frame);
  pushFrame(owned);
  setTimeout(() => pushFrame(Buffer.from(owned)), 80);
  setTimeout(() => pushFrame(Buffer.from(owned)), 160);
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
server.listen(PORT, '127.0.0.1', () => {
  console.log('[ui] http://127.0.0.1:' + PORT + '/');
});

/* ---------- 启动 ---------- */
startAudio();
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
  if (!dev) openDevice();
}, 3000);

const heartbeat = setInterval(() => {
  console.log('[hb] frames=' + sentFrames + ' acks=' + acks + ' dev=' + !!dev +
    ' audio=' + audioOn + ' fps=' + currentFps + ' slots=' + frameSlots() +
    ' chunk=' + chunkSize() + ' mem=' + Math.round(process.memoryUsage().rss / 1048576) + 'MB');
}, 30000);

function shutdown() {
  try { stopAudio(); } catch (e) { /* ignore */ }
  try { if (tray && tray.destroy) tray.destroy(); } catch (e) { /* ignore */ }
  try { closeDevice(); } catch (e) { /* ignore */ }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('exit', () => {
  try { audio.stopCollecting(); } catch (e) { /* ignore */ }
  clearInterval(heartbeat);
});
