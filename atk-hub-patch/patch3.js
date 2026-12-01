// 第三阶段补丁：无线下让「音乐律动」真正进入 254（应用控制）通道
// 原理：Pt() 里原条件是 Zc 设备 && connectType !== 0（仅有线）才 setLightConfig(mode:254) + runMusic。
//       而 startSyncMusic() 内部有 if(254 !== evisionConfig.ledMode) return; —— 无线永远拿不到 254，
//       所以音频帧根本不会下发。这里把该条件改成恒真（有线本来就是真，行为不变）。
// 用法： node patch3.js            -> 打补丁
//        node patch3.js --revert   -> 还原
const fs = require('fs');

const ASAR = 'C:\\Program Files\\ATK HUB\\resources\\main\\app.asar';
const BAK  = 'C:\\Program Files\\ATK HUB\\resources\\main\\app.asar.bak2';

const FROM = '0!==b.connectType';
const TO   = '!0' + ' '.repeat(FROM.length - 2);   // 等长：!0 后面补空格

const revert = process.argv.includes('--revert');

if (revert) {
  if (!fs.existsSync(BAK)) { console.error('未找到备份:', BAK); process.exit(1); }
  fs.copyFileSync(BAK, ASAR);
  console.log('已还原到三阶段补丁前状态:', ASAR);
  process.exit(0);
}

if (!fs.existsSync(BAK)) { fs.copyFileSync(ASAR, BAK); console.log('已备份 ->', BAK); }

const buf = fs.readFileSync(ASAR);
const size0 = buf.length;
const from = Buffer.from(FROM, 'utf8');
const to = Buffer.from(TO, 'utf8');

const off = buf.indexOf(from);
if (off === -1) {
  if (buf.indexOf(to) !== -1) { console.log('已打过补丁，无需重复'); process.exit(0); }
  console.error('未找到锚点，版本可能已变化'); process.exit(1);
}
if (buf.indexOf(from, off + 1) !== -1) { console.error('锚点不唯一，终止'); process.exit(1); }

to.copy(buf, off);
if (buf.length !== size0) { console.error('长度变化，终止'); process.exit(1); }
fs.writeFileSync(ASAR, buf);
console.log(`[OK] 音乐律动无线通道 @0x${off.toString(16)} (${off})，文件大小不变 ${buf.length}`);
console.log('重启 ATK HUB 生效。');
