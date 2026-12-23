#!/usr/bin/env node
// audio-path-test.cjs —— 验「音频通路」：测 capture/bus WAV 的真实电平 + 裁出听音窗口
'use strict';
const fs = require('fs');
const REL = 'C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release';

function readWav(p) {
  const b = fs.readFileSync(p);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') throw new Error('not RIFF/WAVE: ' + p);
  let off = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const sz = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') fmt = { af: b.readUInt16LE(body), ch: b.readUInt16LE(body + 2), sr: b.readUInt32LE(body + 4), bits: b.readUInt16LE(body + 14) };
    else if (id === 'data') { dataOff = body; dataLen = Math.min(sz, b.length - body); }
    off = body + sz + (sz % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('no fmt/data: ' + p);
  const bytes = fmt.bits / 8;
  const frameBytes = fmt.ch * bytes;
  const frames = Math.floor(dataLen / frameBytes);
  function sample(f, c) {
    const o = dataOff + f * frameBytes + c * bytes;
    if (fmt.af === 3 && fmt.bits === 32) return b.readFloatLE(o);
    if (fmt.bits === 16) return b.readInt16LE(o) / 32768;
    if (fmt.bits === 24) return b.readIntLE(o, 3) / 8388608;
    if (fmt.bits === 32) return b.readInt32LE(o) / 2147483648;
    throw new Error('unsupported bits ' + fmt.bits);
  }
  return { path: p, fmt, frames, sample, buf: b, dataOff, frameBytes, bytes };
}

// 逐帧扫描：每 ch 的 peak / rms，以及整体
function stats(w, f0, f1) {
  const a = Math.max(0, f0 | 0), z = Math.min(w.frames, f1 | 0);
  const peak = new Array(w.fmt.ch).fill(0), sum = new Array(w.fmt.ch).fill(0);
  let clipped = 0;
  for (let f = a; f < z; ++f) for (let c = 0; c < w.fmt.ch; ++c) {
    const v = w.sample(f, c); const av = Math.abs(v);
    if (av > peak[c]) peak[c] = av;
    if (av >= 0.999) clipped++;
    sum[c] += v * v;
  }
  const n = Math.max(1, z - a);
  return { frames: z - a, peak, rms: sum.map(s => Math.sqrt(s / n)), clipped };
}
const db = v => (v <= 0 ? '-inf' : (20 * Math.log10(v)).toFixed(1));

// ---- 1) 主混音：逐秒电平（看人声到底在不在）----
const cap = readWav(REL + '/svdaw-capture.wav');
const sr = cap.fmt.sr;
console.log(`capture.wav  fmt=${cap.fmt.af}(1=PCM,3=float) ch=${cap.fmt.ch} sr=${sr} bits=${cap.fmt.bits} frames=${cap.frames} dur=${(cap.frames / sr).toFixed(3)}s  size=${cap.buf.length}`);
console.log('\n逐秒电平（主混音，peak 取两声道较大者）:');
const rows = [];
for (let s = 0; s * sr < cap.frames; s++) {
  const st = stats(cap, s * sr, (s + 1) * sr);
  const pk = Math.max(...st.peak);
  rows.push(`${String(s).padStart(2)}s pk=${db(pk).padStart(6)}dB  ch1=${db(st.peak[0]).padStart(6)} ch2=${db(st.peak[1] ?? 0).padStart(6)}  ${'#'.repeat(Math.round(pk * 60))}`);
}
console.log(rows.join('\n'));
const all = stats(cap, 0, cap.frames);
console.log(`\n全程 peak=${all.peak.map(db).join('/')} dB  clipped=${all.clipped}`);

// ---- 2) 16 条 bus：20-30s 窗口里谁真的有信号 ----
console.log('\n各总线 20.0-30.0s 窗口电平（找人声在哪条 bus）:');
const f0 = Math.round(20 * sr), f1 = Math.min(Math.round(30 * sr), 0 + 30 * sr);
const hits = [];
for (let b = 1; b <= 16; b++) {
  const p = REL + `/svdaw-bus-${String(b).padStart(2, '0')}.wav`;
  if (!fs.existsSync(p)) { console.log(`  bus-${String(b).padStart(2, '0')}  (missing)`); continue; }
  const w = readWav(p);
  const st = stats(w, f0, Math.min(f1, w.frames));
  const pk = Math.max(...st.peak);
  const line = `  bus-${String(b).padStart(2, '0')}  dur=${(w.frames / w.fmt.sr).toFixed(2)}s  pk=${db(pk).padStart(6)}dB  rms=${db(st.rms[0]).padStart(6)}dB`;
  if (pk > 0.0005) { hits.push(b); console.log(line + '   <== 有信号'); }
  else console.log(line);
}
console.log(`\n有信号的 bus: ${hits.length ? hits.map(x => 'bus-' + String(x).padStart(2, '0')).join(', ') : '（全无 ⇒ 通路没出声）'}`);

// ---- 3) 裁 20s -> 文件尾，原格式落一份给音频模型 ----
const from = Math.round(20 * sr), to = cap.frames;
const nFrames = to - from;
const bytesPer = cap.bytes, frameBytes = cap.frameBytes;
const dataLen = nFrames * frameBytes;
const out = Buffer.alloc(44 + dataLen);
out.write('RIFF', 0); out.writeUInt32LE(36 + dataLen, 4); out.write('WAVE', 8);
out.write('fmt ', 12); out.writeUInt32LE(16, 16);
out.writeUInt16LE(cap.fmt.af, 20); out.writeUInt16LE(cap.fmt.ch, 22);
out.writeUInt32LE(cap.fmt.sr, 24); out.writeUInt32LE(cap.fmt.sr * frameBytes, 28);
out.writeUInt16LE(frameBytes, 32); out.writeUInt16LE(cap.fmt.bits, 34);
out.write('data', 36); out.writeUInt32LE(dataLen, 40);
cap.buf.copy(out, 44, cap.dataOff + from * frameBytes, cap.dataOff + to * frameBytes);
const outPath = REL + '/svdaw-listen-20s.wav';
fs.writeFileSync(outPath, out);
const st2 = stats(readWav(outPath), 0, nFrames);
console.log(`\n裁剪产物: ${outPath}`);
console.log(`  ${nFrames} frames = ${(nFrames / sr).toFixed(3)}s  [20.000s -> ${(to / sr).toFixed(3)}s]  size=${out.length}  peak=${st2.peak.map(db).join('/')} dB`);

// ---- 4) 同窗口裁 bus-01（纯轨 0 干声），与主混音对照 master 链有无处理 ----
function crop(src, dst, a, z) {
  const w = readWav(src);
  const nf = z - a, dl = nf * w.frameBytes;
  const o = Buffer.alloc(44 + dl);
  o.write('RIFF', 0); o.writeUInt32LE(36 + dl, 4); o.write('WAVE', 8);
  o.write('fmt ', 12); o.writeUInt32LE(16, 16);
  o.writeUInt16LE(w.fmt.af, 20); o.writeUInt16LE(w.fmt.ch, 22);
  o.writeUInt32LE(w.fmt.sr, 24); o.writeUInt32LE(w.fmt.sr * w.frameBytes, 28);
  o.writeUInt16LE(w.frameBytes, 32); o.writeUInt16LE(w.fmt.bits, 34);
  o.write('data', 36); o.writeUInt32LE(dl, 40);
  w.buf.copy(o, 44, w.dataOff + a * w.frameBytes, w.dataOff + z * w.frameBytes);
  fs.writeFileSync(dst, o);
  const st = stats(readWav(dst), 0, nf);
  console.log(`  ${dst}\n    ${nf} frames = ${(nf / w.fmt.sr).toFixed(3)}s  size=${o.length}  peak=${st.peak.map(db).join('/')} dB  rms=${st.rms.map(db).join('/')} dB`);
}
console.log('\nbus-01 同窗口裁剪（20.0s -> 30.0s，bus 上限 30s）:');
crop(REL + '/svdaw-bus-01.wav', REL + '/svdaw-listen-bus01-20s.wav', f0, Math.min(f1, 30 * sr));
