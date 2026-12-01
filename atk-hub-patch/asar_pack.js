// asar 打包器（无外部依赖），与 Electron asar 头部格式一致
// 用法: node asar_pack.js <srcDir> <outAsar>
const fs = require('fs');
const path = require('path');

const [,, srcDir, outAsar] = process.argv;
if (!srcDir || !outAsar) { console.error('usage: node asar_pack.js <srcDir> <outAsar>'); process.exit(1); }

const files = [];
function walk(dir, rel) {
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const r = rel ? rel + '/' + name : name;
    const st = fs.statSync(abs);
    if (st.isDirectory()) walk(abs, r);
    else files.push({ rel: r, abs, size: st.size });
  }
}
walk(srcDir, '');

// 构建 header 树
const root = { files: {} };
function ensure(dirRel) {
  let cur = root;
  if (!dirRel) return cur;
  for (const seg of dirRel.split('/')) {
    cur.files[seg] = cur.files[seg] || { files: {} };
    cur = cur.files[seg];
  }
  return cur;
}

// 计算数据区偏移（4 字节对齐）
let dataSize = 0;
const entries = [];
for (const f of files) {
  const pad = (4 - (dataSize % 4)) % 4;
  dataSize += pad;
  const dir = path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel);
  const base = path.posix.basename(f.rel);
  const parent = ensure(dir);
  parent.files[base] = { size: f.size, offset: String(dataSize) };
  entries.push({ ...f, offset: dataSize });
  dataSize += f.size;
}

const json = Buffer.from(JSON.stringify(root), 'utf8');
const padJ = (4 - ((16 + json.length) % 4)) % 4;
const alignedJsonLen = json.length + padJ;
const headerSize = 8 + alignedJsonLen;      // 写入 offset 4
const out = Buffer.alloc(16 + alignedJsonLen + dataSize);

out.writeUInt32LE(4, 0);
out.writeUInt32LE(headerSize, 4);
out.writeUInt32LE(4 + alignedJsonLen, 8);
out.writeUInt32LE(json.length, 12);
json.copy(out, 16);
// 16..16+json.length 之后到 16+alignedJsonLen 为 0 填充

const dataStart = 16 + alignedJsonLen;
for (const e of entries) {
  const buf = fs.readFileSync(e.abs);
  if (buf.length !== e.size) throw new Error('size changed: ' + e.rel);
  buf.copy(out, dataStart + e.offset);
}

fs.writeFileSync(outAsar, out);
console.log(`packed ${entries.length} files -> ${outAsar} (${out.length} bytes, data ${dataSize})`);
