// ATK HUB 无线音乐律动解锁：字节级等长补丁（不改变 asar 偏移、不改变文件大小）
// node patch.js            -> 打补丁
// node patch.js --revert   -> 还原
const fs = require('fs');

const ASAR = 'C:\\Program Files\\ATK HUB\\resources\\main\\app.asar';
const BAK  = 'C:\\Program Files\\ATK HUB\\resources\\main\\app.asar.bak';

// 两个守卫的唯一锚点；把锚点首字节 '_'（无线标志）改成 '0'，条件恒为 false
const ANCHORS = [
  { name: '灯光模式切换守卫 (vt / 音乐律动入口)', anchor: '_&&n&&0===(null==b?void 0:b.connectType)' },
  { name: '点阵屏音乐同步守卫 (Bt)',              anchor: '_&&e&&0===(null==b?void 0:b.connectType)' }
];

const revert = process.argv.includes('--revert');

if (revert) {
  if (!fs.existsSync(BAK)) { console.error('未找到备份:', BAK); process.exit(1); }
  fs.copyFileSync(BAK, ASAR);
  console.log('已还原:', ASAR);
  process.exit(0);
}

if (!fs.existsSync(BAK)) { fs.copyFileSync(ASAR, BAK); console.log('已备份 ->', BAK); }
else console.log('备份已存在:', BAK);

const buf = fs.readFileSync(ASAR);
const size0 = buf.length;
let total = 0;

for (const { name, anchor } of ANCHORS) {
  const a = Buffer.from(anchor, 'utf8');
  const off = buf.indexOf(a);
  const dup = off === -1 ? -1 : buf.indexOf(a, off + 1);
  if (off === -1) {
    const patched = Buffer.from('0' + anchor.slice(1), 'utf8');
    if (buf.indexOf(patched) !== -1) { console.log(`[SKIP] 已打过补丁: ${name}`); continue; }
    console.error('未找到锚点，版本可能已变化:', name); process.exit(1);
  }
  if (dup !== -1) { console.error('锚点不唯一，终止:', name); process.exit(1); }

  if (buf[off] !== 0x5f) { console.error('首字节不是 "_"，终止:', name, buf[off].toString(16)); process.exit(1); }

  buf[off] = 0x30; // '_' -> '0'
  console.log(`[OK] ${name} @0x${off.toString(16)} (${off})`);
  total++;
}

if (buf.length !== size0) { console.error('文件长度变化，终止'); process.exit(1); }
fs.writeFileSync(ASAR, buf);
console.log(`完成：修改 ${total} 处，文件大小 ${buf.length} 字节不变`);
