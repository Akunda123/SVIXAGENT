// 临时：解 SVDaw 的 VC2! 状态块（JUCE MemoryBlock::toBase64Encoding 的旋转字母表 / LSB-first）
'use strict';
const fs = require('fs');
const SRC = process.argv[2] || 'C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release/svdaw-last-state.bin';
const OUT = process.argv[3] || 'C:/Users/wujichao/Documents/SVAgent/tools/automix/_tmp-state-copy.bin';

const buf = fs.readFileSync(SRC);
fs.writeFileSync(OUT, buf);                     // 先留一份副本，不碰原文件
console.log('file=' + SRC + ' bytes=' + buf.length);
console.log('magic=' + buf.slice(0, 4).toString('latin1'));
const xmlLen = buf.readUInt32LE(4);
console.log('xmlLen=' + xmlLen + '  tailBytes=' + (buf.length - 8 - xmlLen));

const xml = buf.slice(8, 8 + xmlLen).toString('utf8');
const open = xml.indexOf('<IComponent>'), close = xml.indexOf('</IComponent>');
const b64 = xml.slice(open + 12, close).replace(/[\r\n\t ]/g, '');
console.log('xml=\n' + xml.slice(0, open + 12) + ' … (' + b64.length + ' chars) …' + xml.slice(close));

// JUCE 字母表：'.' + A-Z + a-z + 0-9 + '+'   （'/' 被换成 '.' 并放到 0 位）
const ALPHA = '.ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+';
const dot = b64.indexOf('.');
const declared = parseInt(b64.slice(0, dot), 10);
let stream = b64.slice(dot + 1);
console.log('declaredBytes=' + declared + '  streamChars=' + stream.length + '  expect=' + Math.ceil(declared * 8 / 6));

let acc = 0, bits = 0;
const out = [];
for (const ch of stream) {
  const v = ALPHA.indexOf(ch);
  if (v < 0) { console.log('!! illegal char ' + JSON.stringify(ch)); break; }
  acc |= v << bits;
  bits += 6;
  while (bits >= 8) { out.push(acc & 0xff); acc >>= 8; bits -= 8; }
}
const blob = Buffer.from(out);
console.log('decoded=' + blob.length + ' bytes (declared ' + declared + ')');

// 拆：JSON 文本 + NUL 填充 + 尾巴
let end = blob.indexOf(0);
if (end < 0) end = blob.length;
const text = blob.slice(0, end).toString('utf8');
console.log('\n--- text (' + end + ' bytes) ---\n' + text);
console.log('\n--- after NULs ---');
let k = end; while (k < blob.length && blob[k] === 0) k++;
console.log('nulPad=' + (k - end));
console.log('tail=' + JSON.stringify(blob.slice(k).toString('latin1')) + ' (' + (blob.length - k) + ' bytes)');
console.log('tailHex=' + blob.slice(k).toString('hex'));

try {
  const j = JSON.parse(text);
  console.log('\n--- parsed keys: ' + Object.keys(j).join(', '));
  const pc = j.projectContent;
  console.log('projectPath=' + JSON.stringify(j.projectPath));
  console.log('channelLayout=0x' + (j.sessionConfiguration && j.sessionConfiguration.channelLayout || 0).toString(16));
  console.log('araBridgeEnabled=' + j.araBridgeEnabled);
  console.log('projectContent type=' + typeof pc + ' length=' + (typeof pc === 'string' ? pc.length : JSON.stringify(pc || '').length));
  if (typeof pc === 'string' && pc.length > 2) {
    fs.writeFileSync(OUT + '.svp.json', pc, 'utf8');
    console.log('projectContent saved -> ' + OUT + '.svp.json');
    try {
      const svp = JSON.parse(pc);
      console.log('svp version=' + svp.version + ' tracks=' + (svp.tracks || []).length
        + ' tempo=' + JSON.stringify(((svp.time || {}).tempo || []))
        + ' meter=' + JSON.stringify(((svp.time || {}).meter || [])));
      for (const t of svp.tracks || [])
        console.log('  track "' + t.name + '" notes=' + ((t.mainGroup && t.mainGroup.notes) || []).length
          + ' groups=' + ((t.groups || []).length) + ' mainRef.blickAbsoluteBegin=' + (t.mainRef || {}).blickAbsoluteBegin);
    } catch (e) { console.log('svp parse fail: ' + e.message); }
  }
} catch (e) { console.log('text is not pure JSON: ' + e.message); }
