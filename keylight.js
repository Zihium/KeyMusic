/**
 * KeyMusic 按键点亮（typing highlight）
 *
 * 方案：轮询 user32!GetAsyncKeyState（无钩子、不注入、不给全系统键盘加延迟），
 * 把按下的 VK 映射到 VGN S99 的 LED 槽位索引，在每一帧推流前覆盖该槽位颜色。
 *
 * LED 槽位索引取自 ATK HUB 的机型布局文件 keymaps/kb_s99.json（99 键，
 * layouts.keymap 逐键 index 即固件 LED 下标）。默认映射覆盖字母/数字/符号/
 * 修饰键/方向键/小键盘/F 区；未覆盖的少数键保持不点亮，可在 keymap.json 里补：
 *   { "0x2C": 31, "65": 49 }   // 键可以是 "0x41" 或十进制 "65"
 *
 * 依赖：koffi（与托盘共用），无需额外原生模块。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const koffi = require('koffi');

const user32 = koffi.load('user32.dll');
const GetAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int vKey)');

const KEYMAP_PATH = path.join(__dirname, 'keymap.json');

/* ---------- VK → S99 LED 槽位（0..110） ---------- */
const DEFAULT_MAP = {
  /* F 区 + 顶部 */
  0x1B: 0,                                  // Esc
  0x70: 1, 0x71: 2, 0x72: 3, 0x73: 4,       // F1-F4
  0x74: 5, 0x75: 6, 0x76: 7, 0x77: 8,       // F5-F8
  0x78: 9, 0x79: 10, 0x7A: 11, 0x7B: 12,    // F9-F12
  0x2C: 31,                                 // PrintScreen
  /* 数字行 */
  0xC0: 16,                                 // `
  0x31: 17, 0x32: 18, 0x33: 19, 0x34: 20, 0x35: 21,
  0x36: 22, 0x37: 23, 0x38: 24, 0x39: 25, 0x30: 26,
  0xBD: 27, 0xBB: 28, 0x08: 29,             // - = Backspace
  /* Tab 行 */
  0x09: 32,                                 // Tab
  0x51: 33, 0x57: 34, 0x45: 35, 0x52: 36, 0x54: 37,
  0x59: 38, 0x55: 39, 0x49: 40, 0x4F: 41, 0x50: 42,
  0xDB: 43, 0xDD: 44, 0xDC: 45,             // [ ] \
  /* Caps 行 */
  0x14: 48,                                 // CapsLock
  0x41: 49, 0x53: 50, 0x44: 51, 0x46: 52, 0x47: 53,
  0x48: 54, 0x4A: 55, 0x4B: 56, 0x4C: 57,
  0xBA: 58, 0xDE: 59, 0x0D: 61,             // ; ' Enter
  /* Shift 行 */
  0xA0: 64,                                 // LShift
  0x5A: 66, 0x58: 67, 0x43: 68, 0x56: 69, 0x42: 70,
  0x4E: 71, 0x4D: 72, 0xBC: 73, 0xBE: 74, 0xBF: 75,
  0xA1: 77,                                 // RShift
  0x26: 78,                                 // ↑
  /* 底行 */
  0xA2: 80, 0x5B: 81, 0xA4: 82,             // LCtrl LWin LAlt
  0x20: 85,                                 // Space
  0xA5: 89,                                 // RAlt
  0xA3: 92,                                 // RCtrl
  0x25: 93, 0x28: 94, 0x27: 95,             // ← ↓ →
  /* 小键盘 */
  0x90: 96, 0x6F: 97, 0x6A: 98, 0x6D: 99,   // NumLock / * -
  0x67: 100, 0x68: 101, 0x69: 102,          // 7 8 9
  0x6B: 106,                                // +
  0x64: 103, 0x65: 104, 0x66: 105,          // 4 5 6
  0x61: 107, 0x62: 108,                     // 1 2
  0x60: 109, 0x6E: 110                      // 0 .
};

let map = Object.assign({}, DEFAULT_MAP);

/* 允许 keymap.json 覆盖/补充（写错也不致命，忽略非法项） */
(function loadOverride() {
  try {
    const raw = JSON.parse(fs.readFileSync(KEYMAP_PATH, 'utf8'));
    for (const k of Object.keys(raw)) {
      const vk = String(k).toLowerCase().startsWith('0x') ? parseInt(k, 16) : parseInt(k, 10);
      const slot = Number(raw[k]);
      if (Number.isFinite(vk) && vk > 0 && vk < 256 && Number.isFinite(slot) && slot >= 0 && slot < 131) {
        map[vk] = slot;
      }
    }
  } catch (e) { /* 无覆盖文件 */ }
})();

/* 预展开成两个平行数组，轮询时零分配 */
const VK_LIST = Object.keys(map).map(Number).sort((a, b) => a - b);
const SLOT_LIST = VK_LIST.map((vk) => map[vk]);
const N = VK_LIST.length;

/* ---------- S99 键位坐标（由 ATK HUB keymaps/kb_s99.json 的宽度/边距换算，单位 = 1U 键宽） ---------- */
const LAYOUT = [
  [0, 0.50, 0.50], [1, 1.80, 0.50], [2, 2.80, 0.50], [3, 3.80, 0.50], [4, 4.80, 0.50],
  [5, 6.10, 0.50], [6, 7.10, 0.50], [7, 8.10, 0.50], [8, 9.10, 0.50], [9, 10.40, 0.50],
  [10, 11.40, 0.50], [11, 12.40, 0.50], [12, 13.40, 0.50], [13, 16.60, 0.50], [14, 17.60, 0.50],
  [15, 18.60, 0.50], [30, 19.60, 0.50], [31, 15.00, 0.50],
  [16, 0.50, 1.50], [17, 1.50, 1.50], [18, 2.50, 1.50], [19, 3.50, 1.50], [20, 4.50, 1.50],
  [21, 5.50, 1.50], [22, 6.50, 1.50], [23, 7.50, 1.50], [24, 8.50, 1.50], [25, 9.50, 1.50],
  [26, 10.50, 1.50], [27, 11.50, 1.50], [28, 12.50, 1.50], [29, 14.40, 1.50],
  [96, 16.70, 1.50], [97, 17.70, 1.50], [98, 18.70, 1.50], [99, 19.70, 1.50],
  [32, 0.70, 2.50], [33, 1.90, 2.50], [34, 2.90, 2.50], [35, 3.90, 2.50], [36, 4.90, 2.50],
  [37, 5.90, 2.50], [38, 6.90, 2.50], [39, 7.90, 2.50], [40, 8.90, 2.50], [41, 9.90, 2.50],
  [42, 10.90, 2.50], [43, 11.90, 2.50], [44, 12.90, 2.50], [45, 14.50, 2.50],
  [100, 16.50, 2.50], [101, 17.50, 2.50], [102, 18.50, 2.50], [106, 19.50, 3.02],
  [48, 0.80, 3.50], [49, 2.10, 3.50], [50, 3.10, 3.50], [51, 4.10, 3.50], [52, 5.10, 3.50],
  [53, 6.10, 3.50], [54, 7.10, 3.50], [55, 8.10, 3.50], [56, 9.10, 3.50], [57, 10.10, 3.50],
  [58, 11.10, 3.50], [59, 12.10, 3.50], [61, 14.10, 3.50],
  [103, 16.50, 3.50], [104, 17.50, 3.50], [105, 18.50, 3.50],
  [64, 1.20, 4.50], [66, 2.90, 4.50], [67, 3.90, 4.50], [68, 4.90, 4.50], [69, 5.90, 4.50],
  [70, 6.90, 4.50], [71, 7.90, 4.50], [72, 8.90, 4.50], [73, 9.90, 4.50], [74, 10.90, 4.50],
  [75, 11.90, 4.50], [77, 13.45, 4.50], [78, 15.20, 4.50], [79, 16.40, 4.50],
  [107, 17.40, 4.50], [108, 18.40, 4.50],
  [80, 0.60, 5.50], [81, 1.80, 5.50], [82, 3.00, 5.50], [85, 7.20, 5.50],
  [89, 11.30, 5.50], [90, 12.30, 5.50], [92, 13.30, 5.50],
  [93, 14.50, 5.50], [94, 15.50, 5.50], [95, 16.50, 5.50],
  [109, 17.70, 5.50], [110, 18.70, 5.50]
];

/* 每个槽位的邻居（按中心距排序），只在半径内保留，模块加载时算一次 */
const MAX_SLOT = 131;
const NEIGHBORS = new Array(MAX_SLOT).fill(null);

function buildNeighbors(radius) {
  const pts = LAYOUT;
  for (let i = 0; i < pts.length; i++) {
    const [s, x, y] = pts[i];
    const list = [];
    for (let j = 0; j < pts.length; j++) {
      if (i === j) continue;
      const [s2, x2, y2] = pts[j];
      const d = Math.hypot(x - x2, y - y2);
      if (d <= radius && d > 0.001) list.push([s2, d]);
    }
    NEIGHBORS[s] = { d: list };
  }
}

/* ---------- 状态 ---------- */
const expireAt = new Float64Array(MAX_SLOT);   // 每个槽位的熄灭时刻
const ampMap = new Float32Array(MAX_SLOT);     // 每个槽位的亮度系数（中心 1，外圈递减）
let timer = null;
let enabled = false;
let fadeMs = 260;
let color = [255, 255, 255];
let brightness = 1;
let halo = false;            // 涟漪：按下时周围扩散
let haloRadius = 1.7;        // 扩散半径（键宽单位）
let haloStrength = 0.55;     // 外圈最亮处的相对亮度
let lastActive = 0;                             // 当前点亮的槽位数
const lastRender = [];                          // 最近一帧 [槽位, 亮度]（诊断）
let pollCount = 0;                              // 轮询次数（诊断用）
let hitCount = 0;                               // 命中次数（诊断用）

buildNeighbors(haloRadius);

function setConfig(cfg) {
  if (typeof cfg.keyFade === 'number') fadeMs = Math.max(60, Math.min(1500, Math.round(cfg.keyFade)));
  if (typeof cfg.keyColor === 'string') color = hexToRgb(cfg.keyColor);
  if (typeof cfg.brightness === 'number') brightness = Math.max(0.05, Math.min(1, cfg.brightness));
  if (typeof cfg.keyHalo === 'boolean') halo = cfg.keyHalo;
  if (typeof cfg.keyHaloRadius === 'number') {
    const r = Math.max(1, Math.min(4, cfg.keyHaloRadius));
    if (Math.abs(r - haloRadius) > 0.01) { haloRadius = r; buildNeighbors(r); }
  }
  if (typeof cfg.keyHaloStrength === 'number') haloStrength = Math.max(0, Math.min(1, cfg.keyHaloStrength));
}

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
  if (!m) return [255, 255, 255];
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

/** 点亮中心键，并按距离把外圈邻居一起点亮（幂次衰减，外圈更暗） */
function ignite(slot, now) {
  expireAt[slot] = now + fadeMs;
  ampMap[slot] = 1;
  if (!halo) return;
  const nb = NEIGHBORS[slot];
  if (!nb) return;
  for (let i = 0; i < nb.d.length; i++) {
    const s2 = nb.d[i][0];
    const d = nb.d[i][1];
    const a = haloStrength * Math.pow(1 - d / haloRadius, 1.6);
    if (a <= 0.02) continue;
    if (now >= expireAt[s2]) {
      // 该键上一轮已经熄灭：直接覆盖，避免残留的旧满亮度把渐变拉平
      ampMap[s2] = a;
      expireAt[s2] = now + fadeMs;
    } else if (a > ampMap[s2]) {
      ampMap[s2] = a;
      if (now + fadeMs > expireAt[s2]) expireAt[s2] = now + fadeMs;
    }
  }
}

function poll() {
  const now = Date.now();
  pollCount++;
  for (let i = 0; i < N; i++) {
    const st = GetAsyncKeyState(VK_LIST[i]);
    if (st & 0x8000) {
      hitCount++;
      const slot = SLOT_LIST[i];
      if (slot >= 0 && slot < MAX_SLOT) ignite(slot, now);
    }
  }
}

function start() {
  if (enabled) return;
  enabled = true;
  expireAt.fill(0);
  ampMap.fill(0);
  timer = setInterval(poll, 12);
  if (timer.unref) timer.unref();
}

function stop() {
  enabled = false;
  if (timer) { clearInterval(timer); timer = null; }
  expireAt.fill(0);
  ampMap.fill(0);
  lastActive = 0;
}

function setEnabled(on) {
  if (on) start(); else stop();
}

/**
 * 把点亮结果写进帧缓冲（RGB888，按槽位 × 3）。
 * 返回本次实际点亮的槽位数；0 表示帧未被改动。
 */
function overlay(buf, slots, now) {
  const bytes = slots * 3;
  let count = 0;
  lastRender.length = 0;
  for (let s = 0; s < slots && s < MAX_SLOT; s++) {
    const t = expireAt[s];
    if (t <= now) {
      if (ampMap[s] !== 0) ampMap[s] = 0;   // 熄灭即清系数，防止下一轮被旧值拉满
      continue;
    }
    const o = s * 3;
    if (o + 2 >= bytes) break;
    // 前 70% 时间保持，最后 30% 线性压暗到 0
    const left = (t - now) / fadeMs;
    const timeF = left > 0.7 ? 1 : Math.max(0, left / 0.7);
    const k = ampMap[s] * timeF * brightness;
    // 叠加式：律动模式下只提亮、不压暗已有频谱
    buf[o] = Math.max(buf[o], Math.round(color[0] * k));
    buf[o + 1] = Math.max(buf[o + 1], Math.round(color[1] * k));
    buf[o + 2] = Math.max(buf[o + 2], Math.round(color[2] * k));
    if (lastRender.length < 40) lastRender.push([s, buf[o], buf[o + 1], buf[o + 2]]);
    count++;
  }
  lastActive = count;
  return count;
}

/* 供 /api/state 与托盘显示 */
function info() {
  return {
    enabled,
    color: '#' + color.map((v) => v.toString(16).padStart(2, '0')).join(''),
    fadeMs,
    keys: N,
    active: lastActive,
    polls: pollCount,
    hits: hitCount,
    halo,
    haloRadius,
    haloStrength,
    render: lastRender
  };
}

/** 单键测试：点亮某个槽位 ms 毫秒（UI 校准用） */
function flash(slot, ms) {
  if (!Number.isFinite(slot) || slot < 0 || slot >= MAX_SLOT) return false;
  expireAt[slot] = Date.now() + Math.max(60, Math.min(3000, Number(ms) || 400));
  ampMap[slot] = 1;
  return true;
}

module.exports = { setConfig, setEnabled, start, stop, overlay, info, flash, DEFAULT_MAP, LAYOUT };
