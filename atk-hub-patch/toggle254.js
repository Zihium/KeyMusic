// 切换「无线是否强制进入 254 应用控制模式」
// node toggle254.js          -> 显示当前状态
// node toggle254.js --on     -> 强制 254（当前默认）
// node toggle254.js --off    -> 不强制，保持固件模式（如 29），频谱帧照发
// 等长 17 字节替换，不改文件大小、无需重新打包
const fs = require('fs');

const ASAR = 'C:\\Program Files\\ATK HUB\\resources\\main\\app.asar';
const TAIL = '&&await lo("runMusicServer")';
const ON   = '!0' + ' '.repeat(15);
const OFF  = '0!==b.connectType';

const mode = process.argv.includes('--on') ? 'on' : process.argv.includes('--off') ? 'off' : null;
const buf = fs.readFileSync(ASAR);
const tail = Buffer.from(TAIL, 'utf8');

const ti = buf.indexOf(tail);
if (ti === -1) { console.error('未找到锚点'); process.exit(1); }
if (buf.indexOf(tail, ti + 1) !== -1) { console.error('锚点不唯一，终止'); process.exit(1); }

const off = ti - 17;
const cur = buf.slice(off, off + 17).toString('utf8');
const isOn = cur === ON, isOff = cur === OFF;
console.log('当前状态:', isOn ? 'ON（无线强制 254）' : isOff ? 'OFF（保持固件模式）' : JSON.stringify(cur));

if (!mode) process.exit(0);
if ((mode === 'on' && isOn) || (mode === 'off' && isOff)) { console.log('已是目标状态'); process.exit(0); }

Buffer.from(mode === 'on' ? ON : OFF, 'utf8').copy(buf, off);
fs.writeFileSync(ASAR, buf);
console.log('已切换为', mode === 'on' ? 'ON' : 'OFF', '，重启 ATK HUB 生效');
