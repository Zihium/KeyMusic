// asar 解包器（无外部依赖）
const fs = require('fs');
const path = require('path');

const [,, asarPath, outDir] = process.argv;

function parseHeader(buf) {
  const headerSize = buf.readUInt32LE(12);
  const jsonLen = buf.readUInt32LE(4);
  // 新版 asar: pickle header: uint32 4 (size of size), uint32 headerSize, uint32 jsonLen ...
  const json = buf.slice(16, 16 + headerSize).toString('utf8');
  const baseOffset = 8 + buf.readUInt32LE(4);
  return { header: JSON.parse(json), baseOffset };
}

function walk(node, prefix, out) {
  for (const [name, entry] of Object.entries(node)) {
    const p = path.join(prefix, name);
    if (entry.files) {
      walk(entry.files, p, out);
    } else {
      out.push({ p, size: entry.size, offset: parseInt(entry.offset, 10), unpacked: entry.unpacked });
    }
  }
}

const buf = fs.readFileSync(asarPath);
const { header, baseOffset } = parseHeader(buf);
const list = [];
walk(header.files, '', list);
console.log('files:', list.length, 'baseOffset:', baseOffset, 'total:', buf.length);

let n = 0;
for (const f of list) {
  const target = path.join(outDir, f.p);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (f.unpacked) { fs.writeFileSync(target + '.unpacked.txt', 'UNPACKED'); continue; }
  const start = baseOffset + f.offset;
  fs.writeFileSync(target, buf.slice(start, start + f.size));
  n++;
}
console.log('extracted:', n, '->', outDir);
