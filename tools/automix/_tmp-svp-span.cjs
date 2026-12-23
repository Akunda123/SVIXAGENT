// 临时：读 .svp 的速度/拍号/音符分布，把「第 N–M 小节」换算成秒
'use strict';
const fs = require('fs');
const p = process.argv[2];
const fromM = parseInt(process.argv[3] || '4', 10);
const toM = parseInt(process.argv[4] || '12', 10);
const BLICK = 705600000;                 // 1 四分音符

const raw = fs.readFileSync(p, 'utf8');
const j = JSON.parse(raw);
const tempo = ((j.time || {}).tempo || []).slice().sort((a, b) => a.position - b.position);
const meter = ((j.time || {}).meter || []).slice().sort((a, b) => a.index - b.index);
console.log('file=' + p + '  bytes=' + raw.length + '  version=' + j.version);
console.log('tempo=' + JSON.stringify(tempo));
console.log('meter=' + JSON.stringify(meter));

// 拍 -> 秒（考虑 tempo 变化）
function beatsToSec(b) {
  let sec = 0, pos = 0, bpm = tempo.length ? tempo[0].bpm : 120;
  let i = 0;
  if (tempo.length && tempo[0].position === 0) { bpm = tempo[0].bpm; i = 1; }
  for (; i < tempo.length; i++) {
    const t = tempo[i];
    if (t.position >= b) break;
    sec += (t.position - pos) * 60 / bpm;
    pos = t.position; bpm = t.bpm;
  }
  return sec + (b - pos) * 60 / bpm;
}
// 每小节拍数（按 meter 表）
function beatsPerBar(bar) {
  let cur = meter.length ? meter[0] : { numerator: 4, denominator: 4 };
  for (const m of meter) if (m.index <= bar) cur = m;
  return 4 * cur.numerator / cur.denominator;
}
function barStartBeat(bar) { let b = 0; for (let i = 1; i < bar; i++) b += beatsPerBar(i); return b; }

const sb = barStartBeat(fromM), eb = barStartBeat(toM + 1);
console.log('\nbar ' + fromM + ' starts at beat ' + sb + ' -> ' + beatsToSec(sb).toFixed(4) + ' s');
console.log('bar ' + (toM + 1) + ' starts at beat ' + eb + ' -> ' + beatsToSec(eb).toFixed(4) + ' s');
console.log('=> --offline-render ' + beatsToSec(sb).toFixed(3) + ' ' + beatsToSec(eb).toFixed(3));

let total = 0;
for (const t of j.tracks || []) {
  const notes = ((t.mainGroup || {}).notes || []).concat(
    ...((t.groups || []).map(g => (g.notes || []))));
  const all = ((t.mainGroup || {}).notes || []);
  const grp = (t.groups || []).reduce((a, g) => a + ((g.notes || []).length), 0);
  total += all.length + grp;
  let minB = Infinity, maxB = -Infinity;
  for (const n of all.concat(...(t.groups || []).map(g => g.notes || []))) {
    const b = n.onset / BLICK, e = (n.onset + n.duration) / BLICK;
    if (b < minB) minB = b; if (e > maxB) maxB = e;
  }
  console.log('track "' + t.name + '" main=' + all.length + ' groups=' + grp
    + ' renderEnabled=' + t.renderEnabled + ' mixer=' + JSON.stringify(t.mixer || null)
    + (isFinite(minB) ? '  beats ' + minB.toFixed(2) + '-' + maxB.toFixed(2)
         + '  sec ' + beatsToSec(minB).toFixed(2) + '-' + beatsToSec(maxB).toFixed(2)
         + '  bars ~' + (minB / beatsPerBar(1) + 1).toFixed(1) + '-' + (maxB / beatsPerBar(1) + 1).toFixed(1)
         : '  (no notes)'));
  const db = (t.mainRef || {}).database;
  if (db) console.log('   voice=' + db.name + ' lang=' + db.language + ' backend=' + db.backendType);
}
console.log('\ntotal notes=' + total);
