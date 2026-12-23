// mixer-vm.cjs — 轨道级混音参数 → 写进 SV 轨道的 mainGroup.vocalModes，每条自动化一个字段（同 Cute/Dark 的形状）
//   node mixer-vm.cjs list  <svp>
//   node mixer-vm.cjs write <svp> <trackIdx> <fieldName> "<beat=value,beat=value,...>" [--mode cubic]
// 值 = 该 vocalMode 的 0..150 量纲（同 Cute/Dark 的 points 值）
const fs = require('fs');
const BLICK = 705600000;
const [, , cmd, svp, ...rest] = process.argv;
function load(p) { let s = fs.readFileSync(p, 'utf8'); const nul = /\u0000+$/.test(s); s = s.replace(/\u0000+$/, ''); return { j: JSON.parse(s), nul }; }
if (cmd === 'list') { const { j } = load(svp); j.tracks.forEach((t, i) => console.log(i, t.name, Object.keys((t.mainGroup || {}).vocalModes || {}).join(','))); }
else if (cmd === 'write') {
  const ti = +rest[0], name = rest[1], spec = rest[2];
  const { j, nul } = load(svp);
  const t = j.tracks[ti]; if (!t) throw new Error('no track ' + ti);
  const vm = (t.mainGroup.vocalModes ||= {});
  const pts = []; for (const pair of spec.split(',')) { const [b, v] = pair.split('=').map(Number); pts.push(Math.round(b * BLICK), v); }
  vm[name] = { mode: 'cubic', points: pts };
  fs.writeFileSync(svp, JSON.stringify(j) + (nul ? '\u0000' : ''), 'utf8');
  console.log('wrote vocalModes.' + name + ' on track ' + ti + ': ' + pts.length / 2 + ' pts');
  console.log(Object.keys(vm).join(', '));
} else console.log('usage: mixer-vm.cjs list <svp> | write <svp> <trackIdx> <fieldName> "<beat=value,...>"');
