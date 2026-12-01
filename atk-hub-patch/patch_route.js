// 最终修复：音乐数据路由按「设备是否具备 startSyncMusic」判断，不再限定 S$
// 原因：S99 的 2.4G 接收器在 App 里被识别为 Zc（evision 协议类），
//       原判断 `api instanceof S$` 为 false → 走 handleMusicData() → 查 kTt 表（无此 vid/pid）→ 返回 null → 一帧都不发。
// 用法：node patch_route.js [useDevice-xxx.js 的路径]
'use strict';

const fs = require('fs');
const path = require('path');

function findUseDeviceJs(baseDir) {
  const staticDir = path.join(baseDir, 'static');
  if (!fs.existsSync(staticDir)) return null;
  const hit = fs.readdirSync(staticDir).find((f) => /^useDevice-.*\.js$/.test(f));
  return hit ? path.join(staticDir, hit) : null;
}

const srcPath = process.argv[2] || findUseDeviceJs(path.resolve('./unpacked'));
if (!srcPath || !fs.existsSync(srcPath)) {
  console.error('usage: node patch_route.js <path-to-useDevice-xxx.js>');
  process.exit(1);
}

const FROM = 'a.deviceHid.api instanceof S$?this.handleMusicDataEvision(a,e,t):this.handleMusicData(a,e)';
const TO   = 'typeof a.deviceHid.api.startSyncMusic==="function"?this.handleMusicDataEvision(a,e,t):this.handleMusicData(a,e)';

const s = fs.readFileSync(srcPath, 'utf8');
if (s.includes(TO)) {
  console.log('[SKIP] 路由修复已存在:', srcPath);
  process.exit(0);
}
const n = s.split(FROM).length - 1;
if (n !== 1) {
  console.error('命中 ' + n + ' 次（预期 1 次），版本可能已变化，终止');
  process.exit(1);
}
fs.writeFileSync(srcPath, s.replace(FROM, TO), 'utf8');
console.log('[OK] 路由修复已写入:', srcPath);
