#!/usr/bin/env node
'use strict'
/**
 * f0-glide-separate.cjs —— 从（已去颤音的）F0 曲线里摘出「转音/滑音」段，**不误伤音头音尾**。
 *
 * 用户 2026-12-18 定的口径：
 *   「非音头音尾、偏差 > 100 音分的部分」= 音符之间的连奏滑音
 *   （相前段 / 透后段 / 晴前端 那种大幅滑音），要能单独摘出来。
 *
 * 输入：一条 **vibrato=0** 的 F0 dump（{frame_seconds, pitch}，f0 的 F0 输出，单位 MIDI 半音）
 *       + 音符表（startSec / endSec / pitch）。
 *       （也可以直接给 f0 ExplicitScore JSON：--score，音符按 duration_seconds 顺序铺，起始 = --lead 秒）
 *
 * 算法（4 步）：
 *   1. 归属：每个 5 ms 帧归给其所属音符（[startSec,endSec)），owner=-1 是前导/尾部 context
 *   2. 候选段：|dev| = |pitch − 所属音符 pitch| × 100 > thresholdCents（默认 100）的连续帧
 *      （小缝 ≤2 帧合并）
 *   3. 分类：
 *      · **glide（转音）**：候选段挨着某条**音符交界**（|边界 − run| ≤ boundaryTol），
 *        且边界帧的 pitch 更靠近**前一个音**的 pitch（|p−prevPitch| < |p−curPitch|）或 run 跨过边界。
 *        ⇒ 这是从前音滑进本音 / 从本音滑向后音的连奏过渡。
 *      · **onset（音头）**：不是 glide、且从所属音的起点起 ≤ onsetWindowSec ⇒ 保留（音头坑/起音）
 *      · **tail（音尾）**：不是 glide、且落在所末音之后 / 最后 tailWindowSec ⇒ 保留
 *      · **other**：其余（比如音内的小摆动）⇒ 保留
 *   4. 输出：glides[]（带时间/峰值/斜率/方向）+ 其余 kept[] + cleanF0（把 glide 段替换成目标音高）
 *      + glideResidual = 原曲线 − cleanF0（要加回时直接加）。
 *
 * 用法：
 *   node tools/f0-glide-separate.cjs --dump dump-vib0.json --score score.json [--lead 0.5]
 *                                    [--threshold 100] [--out glide-sep.json] [--quiet]
 */

const fs = require('fs')
const path = require('path')

const DEFAULTS = {
  stepSec: 0.005,
  thresholdCents: 100,
  boundaryTolSec: 0.03,
  onsetWindowSec: 0.3,
  mergeGapFrames: 2,
}

/** f0 ExplicitScore → 音符表（顺序铺：start = 上一个 end；从 leadSec 起） */
function notesFromScore(score, leadSec) {
  let t = Number(leadSec) || 0
  const out = []
  for (const n of (score.notes || [])) {
    const dur = Number(n.duration_seconds) || 0
    if (!(dur > 0)) continue
    const tokens = (n.phones || []).map((p) => String(p.token || ''))
    const isRest = tokens.length === 1 && (tokens[0] === 'sil' || tokens[0] === 'pau' || tokens[0] === 'br')
    out.push({ startSec: t, endSec: t + dur, pitch: Number(n.pitch), rest: isRest })
    t += dur
  }
  return out
}

/**
 * @param {number[]} f0   每帧 MIDI 半音
 * @param {{startSec:number,endSec:number,pitch:number}[]} notes
 * @param {object} [o]
 */
function separate(f0, notes, o) {
  const opt = Object.assign({}, DEFAULTS, o || {})
  const step = opt.stepSec
  const n = f0.length
  const th = opt.thresholdCents

  /* 1) owner */
  const owner = new Int32Array(n).fill(-1)
  for (let i = 0; i < notes.length; i++) {
    const a = Math.round(notes[i].startSec / step)
    const b = Math.round(notes[i].endSec / step)
    for (let k = Math.max(0, a); k < Math.min(n, b); k++) owner[k] = i
  }
  const dev = new Array(n).fill(null)
  for (let i = 0; i < n; i++) if (owner[i] >= 0) dev[i] = (f0[i] - notes[owner[i]].pitch) * 100

  /* 2) candidate runs (|dev| > th, in-note frames only) */
  let runs = []
  let i = 0
  while (i < n) {
    if (owner[i] >= 0 && Math.abs(dev[i]) > th) {
      let j = i
      while (j + 1 < n && owner[j + 1] >= 0 && Math.abs(dev[j + 1]) > th) j++
      runs.push({ a: i, b: j })
      i = j + 1
    } else i++
  }
  // merge runs separated by tiny gaps (<= mergeGapFrames) — same-note flickers
  const merged = []
  for (const r of runs) {
    const last = merged[merged.length - 1]
    if (last && r.a - last.b - 1 <= opt.mergeGapFrames) last.b = r.b
    else merged.push({ a: r.a, b: r.b })
  }
  runs = merged

  /* boundaries: between note i-1 and note i (startSec of note i) */
  const tolF = Math.max(1, Math.round(opt.boundaryTolSec / step))
  const boundaries = []
  for (let k = 1; k < notes.length; k++) {
    const prev = notes[k - 1], cur = notes[k]
    if (prev.rest || cur.rest) continue
    const tf = Math.round(cur.startSec / step)
    boundaries.push({ k, tf, prevPitch: prev.pitch, curPitch: cur.pitch })
  }

  const out = []
  for (const r of runs) {
    let isGlide = false
    let boundaryHit = null
    for (const bd of boundaries) {
      if (bd.tf < r.a - tolF || bd.tf > r.b + tolF) continue
      const atStart = Math.abs(bd.tf - r.a) <= tolF
      const atEnd = Math.abs(bd.tf - r.b) <= tolF
      const crosses = bd.tf > r.a && bd.tf < r.b
      const pt = f0[Math.min(Math.max(bd.tf, 0), n - 1)]
      const nearPrev = Math.abs(pt - bd.prevPitch) < Math.abs(pt - bd.curPitch)
      //  (i)  跨过边界 → 一定是过渡
      //  (ii) 挨着 run 的**尾部**（滑出去的那一段）→ 过渡
      //  (iii) 挨着 run 的**头部**：只有 pitch 贴着前音 pitch 才算滑进来；
      //        否则是音头坑（onset scoop）→ 不碰它
      if (crosses || (atEnd && !atStart) || (atStart && nearPrev)) { isGlide = true; boundaryHit = bd; break }
    }
    // stats
    let mn = Infinity, mx = -Infinity
    for (let x = r.a; x <= r.b; x++) { mn = Math.min(mn, dev[x]); mx = Math.max(mx, dev[x]) }
    const peak = Math.max(Math.abs(mn), Math.abs(mx))
    // max slope (semitone/s) inside run
    let maxSlope = 0
    for (let x = r.a; x < r.b; x++) maxSlope = Math.max(maxSlope, Math.abs(f0[x + 1] - f0[x]) / step)
    const seg = {
      startFrame: r.a, endFrame: r.b,
      startSec: +(r.a * step).toFixed(4), endSec: +((r.b + 1) * step).toFixed(4),
      durSec: +((r.b - r.a + 1) * step).toFixed(3),
      minCents: Math.round(mn), maxCents: Math.round(mx), peakCents: Math.round(peak),
      maxSlopeSemitonePerSec: +maxSlope.toFixed(1),
    }
    if (isGlide) {
      seg.kind = 'glide'
      seg.fromPitch = boundaryHit.prevPitch
      seg.toPitch = boundaryHit.curPitch
      seg.boundaryFrame = boundaryHit.tf
      seg.direction = boundaryHit.curPitch > boundaryHit.prevPitch ? 'up' : (boundaryHit.curPitch < boundaryHit.prevPitch ? 'down' : 'same')
      seg.targetPitch = boundaryHit.curPitch   // clean 时替换成这个
      // 滑音实际走到目标音高的时刻（识别用；run 只是 >100¢ 的部分）
      let ext = r.b
      while (ext + 1 < n && Math.abs(f0[ext] - boundaryHit.curPitch) > 0.15) ext++
      seg.extentEndSec = +(ext * step).toFixed(3)
      seg.extentDurSec = +( (ext * step) - seg.startSec ).toFixed(3)
    } else {
      const ow = owner[r.a]
      const note = ow >= 0 ? notes[ow] : null
      if (note && r.a - Math.round(note.startSec / step) <= Math.round(opt.onsetWindowSec / step)) seg.kind = 'onset'
      else if (note && note.rest === false && r.b >= Math.round(notes[notes.length - 1].endSec / step)) seg.kind = 'tail'
      else if (ow >= 0) seg.kind = 'other'
      else seg.kind = 'context'
    }
    out.push(seg)
  }

  const glides = out.filter((s) => s.kind === 'glide')
  const kept = out.filter((s) => s.kind !== 'glide')

  /* 4) cleanF0 = replace glide frames with target pitch；residual = 原−clean */
  const cleanF0 = f0.slice()
  const glideResidual = new Array(n).fill(0)
  for (const g of glides) {
    for (let x = g.startFrame; x <= g.endFrame; x++) {
      glideResidual[x] = f0[x] - g.targetPitch
      cleanF0[x] = g.targetPitch
    }
  }

  return { ok: true, stepSec: step, thresholdCents: th, frameCount: n, notes, glides, kept, cleanF0, glideResidual }
}

/* ───────────────────────── CLI ───────────────────────── */
function main() {
  const argv = process.argv.slice(2)
  const get = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
  const has = (name) => argv.includes(name)
  const dumpPath = get('--dump')
  if (!dumpPath) { console.error('usage: node tools/f0-glide-separate.cjs --dump <dump.json> (--score <score.json> [--lead 0.5] | --notes <notes.json>) [--threshold 100] [--out file]'); process.exit(2) }
  const dump = JSON.parse(fs.readFileSync(dumpPath, 'utf8'))
  const f0 = dump.pitch || dump.f0
  const step = dump.frame_seconds || 0.005
  let notes
  if (get('--notes')) notes = JSON.parse(fs.readFileSync(get('--notes'), 'utf8'))
  else if (get('--score')) notes = notesFromScore(JSON.parse(fs.readFileSync(get('--score'), 'utf8')), get('--lead') !== undefined ? Number(get('--lead')) : 0.5)
  else { console.error('need --score or --notes'); process.exit(2) }
  const res = separate(f0, notes, { stepSec: step, thresholdCents: get('--threshold') ? Number(get('--threshold')) : 100 })
  if (get('--out')) fs.writeFileSync(get('--out'), JSON.stringify(res))
  if (!has('--quiet')) {
    console.log('frames', res.frameCount, '| notes', notes.length, '| threshold', res.thresholdCents, '¢')
    for (const s of res.glides) console.log(`  GLIDE  f${s.startFrame}..${s.endFrame}  ${s.startSec}–${s.endSec}s (${s.durSec}s)  ${s.minCents}..${s.maxCents}¢  slope ${s.maxSlopeSemitonePerSec}/s  ${s.fromPitch}→${s.toPitch} (${s.direction})`)
    for (const s of res.kept) console.log(`  keep(${s.kind})  f${s.startFrame}..${s.endFrame}  ${s.startSec}–${s.endSec}s  ${s.minCents}..${s.maxCents}¢`)
  }
  return res
}

if (require.main === module) {
  try { main() } catch (e) { console.error(e && e.stack || e); process.exit(1) }
} else module.exports = { separate, notesFromScore, DEFAULTS }
