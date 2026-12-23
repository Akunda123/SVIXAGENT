#!/usr/bin/env node
// cmp-offline-vs-capture.cjs — 离线导出(挂FX+包络后) vs 之前的实时 capture(挂FX前) 逐样本比对
'use strict';
const fs = require('fs');
const REL = 'C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release';
function readWav(p) {
  const b = fs.readFileSync(p);
  let off = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4), sz = b.readUInt32LE(off + 4), body = off + 8;
    if (id === 'fmt ') fmt = { af: b.readUInt16LE(body), ch: b.readUInt16LE(body + 2), sr: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    else if (id === 'data') { dataOff = body; dataLen = Math.min(sz, b.length - body); }
    off = body + sz + (sz % 2);
  }
  const by = fmt.bits / 8, fb = fmt.ch * by, frames = Math.floor(dataLen / fb);
  const sample = (f, c) => fmt.bits === 24 ? b.readIntLE(dataOff + f * fb + c * by, 3) / 8388608 : fmt.bits === 16 ? b.readInt16LE(dataOff + f * fb + c * by) / 32768 : b.readInt32LE(dataOff + f * fb + c * by) / 2147483648;
  return { fmt, frames, sample };
}
const db = v => v <= 0 ? '-inf' : (20 * Math.log10(v)).toFixed(1);
function st(w, f0, f1) { let pk = 0, s = 0, n = (f1 - f0) * w.fmt.ch; for (let f = f0; f < f1; f++) for (let c = 0; c < w.fmt.ch; c++) { const v = w.sample(f, c); pk = Math.max(pk, Math.abs(v)); s += v * v; } return { pk, rms: Math.sqrt(s / Math.max(1, n)) }; }

console.log('== offline render 20-30s 各 bus 电平 ==');
let live = [];
for (let b = 1; b <= 16; b++) {
  const w = readWav(REL + `/svdaw-offline-bus-${String(b).padStart(2, '0')}_20-30.wav`);
  const s = st(w, 0, w.frames);
  console.log(`  bus-${String(b).padStart(2, '0')}  ${w.frames} fr ${(w.frames / w.fmt.sr).toFixed(3)}s ${w.fmt.sr}Hz ${w.fmt.bits}bit ch${w.fmt.ch}  pk=${db(s.pk)}dB rms=${db(s.rms)}dB${s.pk > 0.0005 ? '   <== 有信号' : ''}`);
  if (s.pk > 0.0005) live.push(b);
}
console.log('有信号: ' + live.map(x => 'bus-' + x).join(','));

console.log('\n== 对比：离线 bus-01 (FX后) vs 之前 capture master 20-30s (FX前) ==');
const o1 = readWav(REL + '/svdaw-offline-bus-01_20-30.wav');
const cap = readWav(REL + '/svdaw-listen-20s.wav'); // master, 20.0s -> 30.87s
const N = Math.min(o1.frames, cap.frames);
let maxDiff = 0, sumDiff = 0, corrN = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
for (let i = 0; i < N; i++) { const a = o1.sample(i, 0), b = cap.sample(i, 0); const d = Math.abs(a - b); if (d > maxDiff) maxDiff = d; sumDiff += d; sx += a; sy += b; sxx += a * a; syy += b * b; sxy += a * b; }
const corr = (sxy - sx * sy / N) / Math.sqrt((sxx - sx * sx / N) * (syy - sy * sy / N));
console.log(`  N=${N}  max|diff|=${maxDiff.toExponential(3)} (${db(maxDiff)} dB)  mean|diff|=${(sumDiff / N).toExponential(3)}  corr=${corr.toFixed(6)}`);
const so = st(o1, 0, o1.frames), sc = st(cap, 0, N);
console.log(`  offline: pk=${db(so.pk)}dB rms=${db(so.rms)}dB   |   capture: pk=${db(sc.pk)}dB rms=${db(sc.rms)}dB`);

console.log('\n== 对比：离线 bus-01 vs 之前 capture bus-01 20-30s ==');
const cb = readWav(REL + '/svdaw-bus-01.wav');
let md = 0, sd = 0, n2 = N;
let ax = 0, ay = 0, axx = 0, ayy = 0, axy = 0;
for (let i = 0; i < N; i++) { const a = o1.sample(i, 0), b = cb.sample(20 * 48000 + i, 0); const d = Math.abs(a - b); if (d > md) md = d; sd += d; ax += a; ay += b; axx += a * a; ayy += b * b; axy += a * b; }
const c2 = (axy - ax * ay / n2) / Math.sqrt((axx - ax * ax / n2) * (ayy - ay * ay / n2));
console.log(`  max|diff|=${md.toExponential(3)}  mean|diff|=${(sd / n2).toExponential(3)}  corr=${c2.toFixed(6)}`);
