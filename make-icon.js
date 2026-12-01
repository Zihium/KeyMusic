// 生成 32x32 32bpp 的 keymusic.ico（深底 + 四根彩色电平条）
const fs = require('fs');
const path = require('path');

const S = 32;
const px = Buffer.alloc(S * S * 4);           // BGRA，自下而上
function set(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= S || y >= S) return;
  const row = S - 1 - y;                      // BMP 是 bottom-up
  const o = (row * S + x) * 4;
  px[o] = b; px[o + 1] = g; px[o + 2] = r; px[o + 3] = a;
}
// 背景
for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) set(x, y, 18, 20, 26, 255);

const bars = [
  { x: 3, h: 12, c: [255, 59, 48] },
  { x: 10, h: 22, c: [255, 204, 0] },
  { x: 17, h: 16, c: [52, 199, 89] },
  { x: 24, h: 26, c: [10, 132, 255] }
];
for (const b of bars) {
  for (let x = b.x; x < b.x + 5; x++) {
    for (let y = 29 - b.h + 1; y <= 29; y++) set(x, y, b.c[0], b.c[1], b.c[2], 255);
  }
}

const andMask = Buffer.alloc((S * S) / 8, 0);   // 全不透明

const bih = Buffer.alloc(40);
bih.writeUInt32LE(40, 0);
bih.writeInt32LE(S, 4);
bih.writeInt32LE(S * 2, 8);          // 高度 = XOR + AND
bih.writeUInt16LE(1, 12);
bih.writeUInt16LE(32, 14);
bih.writeUInt32LE(0, 16);
bih.writeUInt32LE(S * S * 4, 20);

const image = Buffer.concat([bih, px, andMask]);

const dir = Buffer.alloc(6);
dir.writeUInt16LE(0, 0);
dir.writeUInt16LE(1, 2);
dir.writeUInt16LE(1, 4);

const entry = Buffer.alloc(16);
entry.writeUInt8(S, 0);
entry.writeUInt8(S, 1);
entry.writeUInt8(0, 2);
entry.writeUInt8(0, 3);
entry.writeUInt16LE(1, 4);
entry.writeUInt16LE(32, 6);
entry.writeUInt32LE(image.length, 8);
entry.writeUInt32LE(6 + 16, 12);

const out = Buffer.concat([dir, entry, image]);
const p = path.join(__dirname, 'keymusic.ico');
fs.writeFileSync(p, out);
console.log('wrote', p, out.length, 'bytes');
