#!/usr/bin/env node
'use strict'
/**
 * f0-quantize.cjs —— 把（无颤音）F0 量化成每个音符的 6 个锚点数值 + 拆音判定（2026-12-19 用户口径）
 *
 *  音头强度 / 音头时长 / 音头偏移      音尾强度 / 音尾时长 / 音尾偏移
 *  · 连续「平均 |dev| > 100 音分」的部分 ⇒ 判定为 **拆音**（不写锚点，交拆音）
 *  · 必要时给出一个 **过渡时长**（拆音段 = 过渡段时长；或离音高稳定点的过渡 ms）
 *
 * 输入：_f0_f0dump.json（{frame_seconds,pitch}，5ms/帧）+ 音符表（bridge get_melody_notes 存 notes.json）
 * 输出：f0-quantized.json  [{i,lyric,pitch,onset:{strengthC,durMs,offsetC},tail:{...},split:{ms,avgC,peakC}|null,transitionMs}]
 */
const fs = require('fs')
const path = require('path')

const F = 0.005
const SETTLE = 50      // 音高稳定判据：|dev| ≤ 50 音分
const SPLIT = 100      // 拆音判据：连续段平均 |dev| > 100 音分
const MAXWIN = 60      // 音头/尾窗口上限 = 60 帧 = 300ms
const MINRUN = 4       // 拆音段最短 4 帧 = 20ms

function findSettleFromStart(dev) {
  let bad = 0
  for (let k = 0; k < Math.min(dev.length, MAXWIN); k++) {
    if (Math.abs(dev[k]) > SETTLE) bad++
    if (k >= 2 && bad === 0) return k + 1        // 从 0 起一直稳定 → 音头很短
    if (k >= 2 && Math.abs(dev[k]) <= SETTLE && Math.abs(dev[k - 1]) <= SETTLE) return k + 1
  }
  return -1
}

function quantize(dev) {
  const n = dev.length
  const a = dev.map(Math.abs)
  const SLOPE = 30   // 音分/帧 (5ms)：小于它就认为「尖」结束 → 之后算修饰音

  // 音头「尖」：从起点起 |dev| 快速回落（每帧降幅 ≥ SLOPE）的那一段 —— 2026-12-19 用户：只有尖才算音头
  let onsetEnd = 0
  while (onsetEnd < n - 1 && a[onsetEnd] > SETTLE && (a[onsetEnd] - a[onsetEnd + 1]) >= SLOPE) onsetEnd++
  if (a[0] <= SETTLE) onsetEnd = 0
  const onset = { strengthC: onsetEnd ? +(a.slice(0, onsetEnd).reduce((x, y) => x + y, 0) / onsetEnd).toFixed(1) : 0,
    durMs: onsetEnd * 5, offsetC: +dev[0].toFixed(1) }

  // 全音符扫描：连续 |dev|>100 音分的段（≥4 帧）= 修饰音 → 拆音（2026-12-19 用户：如 53 的长段 −600 也算）
  let orn = null
  for (let s0 = onsetEnd; s0 < n; ) {
    if (a[s0] <= 100) { s0++; continue }
    let e0 = s0; while (e0 < n && a[e0] > 100) e0++
    if (e0 - s0 >= MINRUN) {
      orn = { fromMs: s0 * 5, toMs: e0 * 5, ms: (e0 - s0) * 5,
        avgC: +(a.slice(s0, e0).reduce((x, y) => x + y, 0) / (e0 - s0)).toFixed(1),
        peakC: +Math.max(...a.slice(s0, e0)).toFixed(1) }
    }
    s0 = e0
  }

  // 音尾：从末尾往前连续 |dev|>SETTLE 的帧（上限 300ms）
  let tailStart = n
  for (let k = n - 1; k >= Math.max(0, n - MAXWIN); k--) { if (Math.abs(dev[k]) <= SETTLE) { tailStart = k + 1; break } tailStart = k }
  const tail = orn ? { strengthC: 0, durMs: 0, offsetC: +dev[n - 1].toFixed(1) } : { strengthC: tailStart < n ? +(a.slice(tailStart).reduce((x, y) => x + y, 0) / (n - tailStart)).toFixed(1) : 0,
    durMs: (n - tailStart) * 5, offsetC: +dev[n - 1].toFixed(1) }

  // 拆音判定：修饰音段 avg |dev| > 100 音分 ⇒ split
  const split = orn && orn.avgC > SPLIT ? { fromMs: orn.fromMs, toMs: orn.toMs, ms: orn.ms, avgC: orn.avgC, peakC: orn.peakC } : null
  return { onset, tail, orn, split, transitionMs: split ? split.ms : 0 }
}

function main() {
  const dump = JSON.parse(fs.readFileSync(process.argv[2] || 'C:/Users/wujichao/Documents/dshworkspace/_f0_f0dump.json', 'utf8'))
  const notesFile = process.argv[3] || path.join(__dirname, 'automix', 'notes-573.json')
  const notes = JSON.parse(fs.readFileSync(notesFile, 'utf8'))
  const p = dump.pitch, Fs = dump.frame_seconds || F
  const base = notes[0].onsetQuarter, q2s = 0.4
  const out = []
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i], sf = Math.round((0.5 + (n.onsetQuarter - base) * q2s) / Fs), ef = Math.round((0.5 + (n.onsetQuarter - base + n.durationQuarter) * q2s) / Fs)
    const dev = p.slice(sf, ef).map((x) => (x - n.pitch) * 100)
    if (!dev.length) continue
    const q = quantize(dev)
    out.push({ i, lyric: n.lyrics, pitch: n.pitch, br: n.lyrics === 'br', ...q })
  }
  fs.writeFileSync(path.join(__dirname, 'automix', 'f0-quantized.json'), JSON.stringify(out))
  const nonbr = out.filter((x) => !x.br)
  const cnt = (f) => nonbr.filter(f).length
  console.log('notes', out.length, 'br', out.length - nonbr.length)
  console.log('onset durMs: median', nonbr.map((x) => x.onset.durMs).sort((a, b) => a - b)[Math.floor(nonbr.length / 2)], ' p90', nonbr.map((x) => x.onset.durMs).sort((a, b) => a - b)[Math.floor(nonbr.length * .9)])
  console.log('tail  durMs: median', nonbr.map((x) => x.tail.durMs).sort((a, b) => a - b)[Math.floor(nonbr.length / 2)], ' p90', nonbr.map((x) => x.tail.durMs).sort((a, b) => a - b)[Math.floor(nonbr.length * .9)])
  console.log('onset>0:', cnt((x) => x.onset.durMs > 0), ' tail>0:', cnt((x) => x.tail.durMs > 0), ' splits:', cnt((x) => x.split))
  console.log('split ex:', JSON.stringify(nonbr.filter((x) => x.split).slice(0, 5)))
}

if (require.main === module) main()
module.exports = { quantize, findSettleFromStart }
