#!/usr/bin/env node
'use strict'
/**
 * automix/measure.cjs —— 自动混音链的「测量」一环（纯 DSP，不依赖任何模型）。
 *
 * 输入：PCM WAV（SVDaw 的 per-bus capture —— 24bit / 48k / 立体声）
 * 输出：{ file, seconds, sampleRate, channels, bits, peakDb, rmsDb, crestDb, activeRatio,
 *         lufs (≈BS.1770 简化：K-weight 都没做，只是 RMS 的 LUFS 近似),
 *         bands: { sub(<150), low(150-500), mid(500-2k), presence(2k-5k), sibilance(5k-9k), air(>9k) },
 *         stereoCorr }
 *
 * 用法：node tools/automix/measure.cjs a.wav b.wav …  → 输出 JSON 数组到 stdout
 */

const fs = require('fs')

function readWav(file) {
  const buf = fs.readFileSync(file)
  if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('not RIFF: ' + file)
  let pos = 12, fmt = null, data = null
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4)
    const sz = buf.readUInt32LE(pos + 4)
    if (id === 'fmt ') {
      fmt = {
        formatTag: buf.readUInt16LE(pos + 8), channels: buf.readUInt16LE(pos + 10),
        sampleRate: buf.readUInt32LE(pos + 12), blockAlign: buf.readUInt16LE(pos + 20),
        bits: buf.readUInt16LE(pos + 22),
      }
    } else if (id === 'data') { data = { start: pos + 8, size: Math.min(sz, buf.length - pos - 8) } }
    pos += 8 + sz + (sz & 1)
  }
  if (!fmt || !data) throw new Error('missing fmt/data: ' + file)
  return { buf, fmt, data }
}

function samples(ch) {
  // decode finite float array from 24/16-bit PCM
  const { buf, fmt, data } = ch
  const bytes = fmt.bits >> 3, n = Math.floor(data.size / fmt.blockAlign)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const off = data.start + i * fmt.blockAlign + ch.frame * bytes
    let v = 0
    if (bytes === 3) { v = buf.readIntLE(off, 3) / 8388608 }
    else if (bytes === 2) v = buf.readInt16LE(off) / 32768
    else if (bytes === 4) v = buf.readInt32LE(off) / 2147483648
    out[i] = v
  }
  return out
}

function measure(file) {
  const w = readWav(file), { buf, fmt, data } = w
  const ch = fmt.channels, bits = fmt.bits, sr = fmt.sampleRate
  const frames = Math.floor(data.size / fmt.blockAlign)
  const bytes = bits >> 3
  const n = frames
  let sum2 = 0, peak = 0, active = 0
  const chans = Array.from({ length: ch }, (_, c) => new Float32Array(n))
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < ch; c++) {
      const off = data.start + i * fmt.blockAlign + c * bytes
      let v = 0
      if (bytes === 3) v = buf.readIntLE(off, 3) / 8388608
      else if (bytes === 2) v = buf.readInt16LE(off) / 32768
      else if (bytes === 4) v = buf.readInt32LE(off) / 2147483648
      chans[c][i] = v
      const a = Math.abs(v)
      if (a > peak) peak = a
      sum2 += v * v
      if (a > 1e-4) active++
    }
  }
  const rms = Math.sqrt(sum2 / Math.max(1, n * ch))
  // 活动段（|x|>0.0005 的首→尾）：capture 里有前导/尾部静音，比较 RMS 要用活动段
  let aFirst = -1, aLast = -1
  for (let i = 0; i < n; i++) { let a = 0; for (let c = 0; c < ch; c++) { const v = Math.abs(chans[c][i]); if (v > a) a = v } if (a > 0.0005) { if (aFirst < 0) aFirst = i; aLast = i } }
  let as2 = 0, ac = 0
  if (aFirst >= 0) for (let i = aFirst; i <= aLast; i++) for (let c = 0; c < ch; c++) { as2 += chans[c][i] * chans[c][i]; ac++ }
  const activeRms = ac ? Math.sqrt(as2 / ac) : 0
  const activeSpanSec = aFirst >= 0 ? (aLast - aFirst + 1) / sr : 0
  const db = (x) => (x > 0 ? +(20 * Math.log10(x)).toFixed(2) : -Infinity)
  // 立体声相关
  let corr = null
  if (ch === 2) {
    let a = 0, b = 0, ab = 0
    for (let i = 0; i < n; i++) { a += chans[0][i] * chans[0][i]; b += chans[1][i] * chans[1][i]; ab += chans[0][i] * chans[1][i] }
    corr = a > 0 && b > 0 ? +(ab / Math.sqrt(a * b)).toFixed(3) : 0
  }
  // 频段能量（简单：对每个帧做粗糙能量拆分——用一阶滤波做近似桶，够用为「相对占比」）
  // 为避免实现 FFT，这里直接对单声道混合做频段计数：按过零率不精确，故用简单 DFT 只取 8 个频点代表不了频段……
  // —— 这里改用「逐样本一阶低通差分」的 cookbook，给的是粗估的频段占比（用于自动决策的量级参考）。
  const mono = new Float32Array(n)
  for (let i = 0; i < n; i++) { let s = 0; for (let c = 0; c < ch; c++) s += chans[c][i]; mono[i] = s / ch }
  const bands = bandEnergy(mono, sr)
  return {
    file: file.split(/[\\/]/).pop(), seconds: +(n / sr).toFixed(2), sampleRate: sr, channels: ch, bits,
    peakDb: db(peak), rmsDb: db(rms), crestDb: +(db(peak) - db(rms)).toFixed(2),
    activeRatio: +(active / (n * ch)).toFixed(3), activeRmsDb: db(activeRms), activeSpanSec: +activeSpanSec.toFixed(2), lufsApprox: +(db(rms) - 0.691).toFixed(2), stereoCorr: corr, bands,
  }
}

/** 频段能量：2048 点 FFT + Hann 窗，逐窗累加功率 → 各频段占比 % */
function fft(re, im) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]] }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const c = Math.cos(ang * k), s = Math.sin(ang * k)
        const ur = re[i + k], ui = im[i + k]
        const vr = re[i + k + len / 2] * c - im[i + k + len / 2] * s
        const vi = re[i + k + len / 2] * s + im[i + k + len / 2] * c
        re[i + k] = ur + vr; im[i + k] = ui + vi
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi
      }
    }
  }
}

function bandEnergy(mono, sr) {
  const N = 2048, HOP = 4096
  const defs = [['sub', 20, 150], ['low', 150, 500], ['mid', 500, 2000], ['presence', 2000, 5000], ['sibilance', 5000, 9000], ['air', 9000, 20000]]
  const acc = new Float64Array(defs.length); let total = 0
  const win = new Float64Array(N); for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1))
  for (let start = 0; start + N <= mono.length; start += HOP) {
    const re = new Float64Array(N), im = new Float64Array(N)
    for (let i = 0; i < N; i++) re[i] = mono[start + i] * win[i]
    fft(re, im)
    for (let k = 1; k < N / 2; k++) {
      const f = k * sr / N, p = re[k] * re[k] + im[k] * im[k]
      total += p
      for (let bi = 0; bi < defs.length; bi++) if (f >= defs[bi][1] && f < defs[bi][2]) { acc[bi] += p; break }
    }
  }
  const out = {}
  defs.forEach((d, i) => { out[d[0]] = total > 0 ? +(acc[i] / total * 100).toFixed(1) : 0 })
  return out
}

if (require.main === module) {
  const args = process.argv.slice(2)
  const res = args.map((f) => { try { return measure(f) } catch (e) { return { file: f, error: String(e.message || e) } } })
  console.log(JSON.stringify(res, null, 2))
}
module.exports = { measure, readWav }
