#!/usr/bin/env node
/**
 * diff-midi —— 对比「半成品 MIDI」与「成品 MIDI」，输出修正过程
 *
 * 用法：
 *   node tools/diff-midi.cjs <half.mid> <final.mid> [--out <dir>] [--tol-beats 0.0625] [--tol-semi 0.5]
 *
 * 输出（默认与 final.mid 同目录、`<final名>.diff.json` + `.diff.md`）：
 *   - 两侧音符数、BPM、tick 分辨率
 *   - 差异分类：added（成品新增）/ removed（成品删除）/ pitch（改音高）/ time（改起止）/ lyric（改词）
 *   - 每条差异：原值 → 新值、位置（拍）
 */
const fs = require('fs')
const path = require('path')

function readVLQ(buf, pos) {
  let v = 0
  for (let i = 0; i < 4; i++) {
    const b = buf[pos++]
    v = (v << 7) | (b & 0x7f)
    if (!(b & 0x80)) break
  }
  return { v, pos }
}

function parseMidi(file) {
  const buf = fs.readFileSync(file)
  if (buf.toString('ascii', 0, 4) !== 'MThd') throw new Error('不是 MIDI: ' + file)
  const hlen = buf.readUInt32BE(4)
  const ntrks = buf.readUInt16BE(10)
  const ticks = buf.readUInt16BE(12)
  let pos = 8 + hlen
  const notes = []   // {pitch, start, dur, vel}
  const lyricEvents = [] // {tick, text}
  const tempos = []
  for (let t = 0; t < ntrks && pos + 8 <= buf.length; t++) {
    const id = buf.toString('ascii', pos, pos + 4)
    const len = buf.readUInt32BE(pos + 4)
    if (id !== 'MTrk') { pos += 8 + len; continue }
    let p = pos + 8
    const end = p + len
    let tick = 0
    let status = 0
    const active = new Map()
    while (p < end) {
      const d = readVLQ(buf, p); p = d.pos
      tick += d.v
      let b = buf[p]
      if (b === 0xff) {
        p++
        const type = buf[p++]
        const dl = readVLQ(buf, p); p = dl.pos
        const data = buf.slice(p, p + dl.v)
        p += dl.v
        if (type === 0x05) lyricEvents.push({ tick, text: data.toString('utf8') })
        else if (type === 0x51 && dl.v === 3) tempos.push({ tick, bpm: 60000000 / ((data[0] << 16) | (data[1] << 8) | data[2]) })
      } else if (b === 0xf0 || b === 0xf7) {
        const dl = readVLQ(buf, p + 1); p = dl.pos + dl.v
      } else {
        if (b & 0x80) { status = b; p++ }
        const hi = status & 0xf0
        if (hi === 0x90 || hi === 0x80) {
          const pitch = buf[p]; const vel = buf[p + 1]; p += 2
          if (hi === 0x90 && vel > 0) active.set(pitch, { tick, vel })
          else if (active.has(pitch)) {
            const st = active.get(pitch); active.delete(pitch)
            notes.push({ pitch, start: st.tick, dur: tick - st.tick, vel: st.vel })
          }
        } else if (hi === 0xc0 || hi === 0xd0) p += 1
        else p += 2
      }
    }
    pos = end
  }
  // 给每个音符挂最近的歌词事件（按 tick 顺序）
  const lyrics = lyricEvents.map((l) => l.text)
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch)
  return { file, ticks, notes, lyricEvents, lyrics, tempos, bpm: tempos.length ? tempos[0].bpm : null }
}

function beat(t, ticks) { return Math.round((t / ticks) * 10000) / 10000 }

function matchNotes(a, b, tolBeats, tolSemi) {
  // 时间轴对齐：用两侧首音符 onset 差（中性估计）平移 b
  const aFirst = a.notes.length ? a.notes[0].start : 0
  const bFirst = b.notes.length ? b.notes[0].start : 0
  const shift = bFirst - aFirst
  const midsA = a.notes.map((n) => ({ ...n, used: false }))
  const midsB = b.notes.map((n) => ({ ...n, used: false, alignedStart: n.start - shift }))
  const pairs = []
  for (const na of midsA) {
    let best = null
    let bestD = Infinity
    for (const nb of midsB) {
      if (nb.used) continue
      const dt = Math.abs(na.start - nb.alignedStart) / a.ticks
      const dp = Math.abs(na.pitch - nb.pitch)
      if (dt > tolBeats || dp > tolSemi) continue
      const d = dt * 10 + dp
      if (d < bestD) { bestD = d; best = nb }
    }
    if (best) { best.used = true; na.used = true; pairs.push([na, best]) }
  }
  const added = midsB.filter((n) => !n.used)
  const removed = midsA.filter((n) => !n.used)
  return { pairs, added, removed, shift }
}

function diffMidi(halfFile, finalFile, opts = {}) {
  const tolBeats = opts.tolBeats || 0.0625
  const tolSemi = opts.tolSemi || 0.5
  const a = parseMidi(halfFile)
  const b = parseMidi(finalFile)
  const { pairs, added, removed, shift } = matchNotes(a, b, tolBeats, tolSemi)
  const changes = { pitch: [], time: [], lyric: [], dur: [] }
  for (const [na, nb] of pairs) {
    if (na.pitch !== nb.pitch) changes.pitch.push({ at: beat(na.start, a.ticks), from: na.pitch, to: nb.pitch })
    const nbStartAligned = nb.start - (shift || 0)
    if (Math.abs(na.start - nbStartAligned) > 1) changes.time.push({ at: beat(na.start, a.ticks), from: beat(na.start, a.ticks), to: beat(nbStartAligned, a.ticks) })
    if (Math.abs(na.dur - nb.dur) > 1) changes.dur.push({ at: beat(na.start, a.ticks), from: beat(na.dur, a.ticks), to: beat(nb.dur, b.ticks) })
  }
  // 歌词对比（按事件序列）
  const la = a.lyrics.filter((x) => x && x.trim())
  const lb = b.lyrics.filter((x) => x && x.trim())
  if (la.join(' ') !== lb.join(' ')) {
    changes.lyric.push({ from: la.slice(0, 40).join(' '), to: lb.slice(0, 40).join(' ') })
  }
  return {
    half: { file: halfFile, notes: a.notes.length, bpm: a.bpm, ticks: a.ticks, lyricEvents: a.lyrics.length },
    final: { file: finalFile, notes: b.notes.length, bpm: b.bpm, ticks: b.ticks, lyricEvents: b.lyrics.length },
    summary: {
      added: added.length,
      removed: removed.length,
      pitch: changes.pitch.length,
      time: changes.time.length,
      dur: changes.dur.length,
      lyric: changes.lyric.length
    },
    added: added.slice(0, 100).map((n) => ({ pitch: n.pitch, at: beat(n.start, a.ticks), dur: beat(n.dur, a.ticks) })),
    removed: removed.slice(0, 100).map((n) => ({ pitch: n.pitch, at: beat(n.start, a.ticks), dur: beat(n.dur, a.ticks) })),
    changes
  }
}

function toMarkdown(d) {
  const lines = []
  lines.push('# MIDI 修正记录')
  lines.push('')
  lines.push('| | 半成品 | 成品 |')
  lines.push('|---|---|---|')
  lines.push('| 文件 | `' + path.basename(d.half.file) + '` | `' + path.basename(d.final.file) + '` |')
  lines.push('| 音符 | ' + d.half.notes + ' | ' + d.final.notes + ' |')
  lines.push('| BPM | ' + (d.half.bpm || '?') + ' | ' + (d.final.bpm || '?') + ' |')
  lines.push('| 歌词事件 | ' + d.half.lyricEvents + ' | ' + d.final.lyricEvents + ' |')
  lines.push('')
  lines.push('## 差异汇总')
  lines.push('')
  lines.push('| 类型 | 数量 |')
  lines.push('|---|---|')
  for (const [k, v] of Object.entries(d.summary)) lines.push('| ' + k + ' | ' + v + ' |')
  lines.push('')
  if (d.added.length) {
    lines.push('## 成品新增（前 100）')
    lines.push('')
    for (const n of d.added) lines.push('- ' + n.at + ' 拍 · 音高 ' + n.pitch + ' · 时值 ' + n.dur + ' 拍')
    lines.push('')
  }
  if (d.removed.length) {
    lines.push('## 成品删除（前 100）')
    lines.push('')
    for (const n of d.removed) lines.push('- ' + n.at + ' 拍 · 音高 ' + n.pitch + ' · 时值 ' + n.dur + ' 拍')
    lines.push('')
  }
  for (const [k, arr] of Object.entries(d.changes)) {
    if (!arr.length) continue
    lines.push('## ' + k + '（前 50）')
    lines.push('')
    for (const c of arr.slice(0, 50)) lines.push('- ' + JSON.stringify(c))
    lines.push('')
  }
  return lines.join('\n')
}

if (require.main === module) {
  const args = process.argv.slice(2)
  if (args.length < 2) {
    console.log('用法: node tools/diff-midi.cjs <half.mid> <final.mid> [--out <dir>]')
    process.exit(1)
  }
  const half = args[0]
  const final = args[1]
  const outIdx = args.indexOf('--out')
  const outDir = outIdx >= 0 ? args[outIdx + 1] : path.dirname(final)
  const d = diffMidi(half, final)
  fs.mkdirSync(outDir, { recursive: true })
  const base = path.basename(final, path.extname(final))
  const jsonPath = path.join(outDir, base + '.diff.json')
  const mdPath = path.join(outDir, base + '.diff.md')
  fs.writeFileSync(jsonPath, JSON.stringify(d, null, 2), 'utf8')
  fs.writeFileSync(mdPath, toMarkdown(d), 'utf8')
  console.log('  半成品：' + d.half.notes + ' 音符 · 成品：' + d.final.notes + ' 音符')
  console.log('  差异：' + JSON.stringify(d.summary))
  console.log('  ✅ ' + jsonPath)
  console.log('  ✅ ' + mdPath)
}

module.exports = { parseMidi, diffMidi, toMarkdown }
