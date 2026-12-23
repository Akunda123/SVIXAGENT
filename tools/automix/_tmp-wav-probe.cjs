// 临时：零依赖 WAV 探针 —— 头信息 + peak/RMS + 首个非静音点（支持 16/24/32-bit PCM 与 float）
'use strict';
const fs = require('fs');

function readWav(path) {
  const b = fs.readFileSync(path);
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE')
    throw new Error('not RIFF/WAVE: ' + path);
  let o = 12, fmt = null, data = null;
  const chunks = [];
  while (o + 8 <= b.length) {
    const id = b.toString('latin1', o, o + 4);
    const sz = b.readUInt32LE(o + 4);
    chunks.push(id + '(' + sz + ')');
    if (id === 'fmt ') fmt = { o: o + 8, sz };
    else if (id === 'data') { data = { o: o + 8, sz }; break; }   // 只看第一个 data
    o += 8 + sz + (sz & 1);
  }
  if (!fmt || !data) throw new Error('missing fmt/data; chunks=' + chunks.join(','));
  const tag = fmt.o;
  const fmtCode = b.readUInt16LE(tag), ch = b.readUInt16LE(tag + 2), sr = b.readUInt32LE(tag + 4);
  const bits = b.readUInt16LE(tag + 14);
  return { b, fmtCode, ch, sr, bits, dataOff: data.o, dataLen: Math.min(data.sz, b.length - data.o),
           chunks: chunks.join(','), fileSize: b.length };
}

function sampleAt(w, i) {                       // i = 全局帧号（跨声道）
  const per = w.ch, bps = w.bits >> 3, off = w.dataOff + i * bps;
  if (off + bps > w.dataOff + w.dataLen) return null;
  const B = w.b;
  if (w.fmtCode === 3) {                        // IEEE float
    return bps === 4 ? B.readFloatLE(off) : B.readDoubleLE(off);
  }
  let v = 0;
  for (let k = bps - 1; k >= 0; k--) v = v * 256 + B[off + k];
  const half = 2 ** (w.bits - 1);
  if (v >= half) v -= 2 * half;
  return v / half;
}

function probe(path, thresh) {
  const w = readWav(path);
  const frames = Math.floor(w.dataLen / (w.bits >> 3) / w.ch);
  const secs = frames / w.sr;
  let peak = 0, sum2 = 0, n = 0, firstNZ = -1, lastNZ = -1;
  const step = Math.max(1, Math.floor(frames / 4000000));    // 巨文件时抽样，但仍扫全量找 first/last
  for (let f = 0; f < frames; f += step) {
    for (let c = 0; c < w.ch; c++) {
      const v = sampleAt(w, f * w.ch + c);
      if (v === null) continue;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      sum2 += v * v; n++;
      if (a > thresh) { if (firstNZ < 0) firstNZ = f; lastNZ = f; }
    }
  }
  const rms = n ? Math.sqrt(sum2 / n) : 0;
  return { file: path, bytes: w.fileSize, fmt: w.fmtCode, ch: w.ch, sr: w.sr, bits: w.bits,
           frames, secs: +secs.toFixed(4), chunks: w.chunks,
           peak: +peak.toFixed(6), peakDb: +(20 * Math.log10(peak || 1e-12)).toFixed(2),
           rms: +rms.toFixed(6), rmsDbfs: +(20 * Math.log10(rms || 1e-12)).toFixed(2),
           silent: peak <= thresh, thresh,
           firstAudibleSec: firstNZ < 0 ? null : +(firstNZ / w.sr).toFixed(4),
           lastAudibleSec: lastNZ < 0 ? null : +(lastNZ / w.sr).toFixed(4) };
}

const thresh = parseFloat(process.env.TH || '0.0005');       // ≈ -66 dBFS
for (const p of process.argv.slice(2)) {
  try { console.log(JSON.stringify(probe(p, thresh))); }
  catch (e) { console.log('FAIL ' + p + ' : ' + e.message); }
}
