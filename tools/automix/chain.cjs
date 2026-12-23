#!/usr/bin/env node
'use strict'
/**
 * automix/chain.cjs —— 自动混音「模拟链」：measure → (audio_analyze 的"听" → 这里是模拟建议) → plan → 试算 → verify
 *
 * 用户 2026-12-19：「先用当前的 audio_analyze 模拟出来，就假设你有音频能力了，然后把整个链搭出来，设定目标」
 *
 * 输入：SVDaw 的 per-bus capture wav（-…/svdaw-bus-NN.wav）
 * 步骤：
 *   1. measure.cjs  —— DSP 量：peak/rms/crest/频段占比/立体声相关
 *   2. advice      —— 这是「audio_analyze（Astra 那种带音频的 LLM）」该给的东西；现在没有 key ⇒ advice.simulated.json 作为替身
 *   3. plan        —— 把建议+目标折算成可执行的 gains（dB）—— 现阶段 SVDaw 只有 track gain，所以只做 gain staging
 *   4. render      —— 把各 bus 按 gain 相加（离线）→ 量总和
 *   5. verify      —— 对照 goals.json 的每一项 ⇒ PASS/FAIL 报告
 *
 * 用法: node tools/automix/chain.cjs <busdir> [--out out.json]
 */
const fs = require('fs')
const path = require('path')
const { measure, readWav } = require('./measure.cjs')

const HERE = __dirname
const GOALS = JSON.parse(fs.readFileSync(path.join(HERE, 'goals.json'), 'utf8'))

function decodeMono(file) {
  const w = readWav(file), { buf, fmt, data } = w
  const ch = fmt.channels, bytes = fmt.bits >> 3
  const n = Math.floor(data.size / fmt.blockAlign)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    let s = 0
    for (let c = 0; c < ch; c++) {
      const off = data.start + i * fmt.blockAlign + c * bytes
      let v = 0
      if (bytes === 3) v = buf.readIntLE(off, 3) / 8388608
      else if (bytes === 2) v = buf.readInt16LE(off) / 32768
      else if (bytes === 4) v = buf.readInt32LE(off) / 2147483648
      s += v
    }
    out[i] = s / ch
  }
  return out
}

const dbToLin = (d) => Math.pow(10, d / 20)
const linToDb = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity)
const r2 = (x) => +(Math.round(x * 100) / 100)

function main() {
  const dir = process.argv[2] || 'C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release'
  const files = fs.readdirSync(dir).filter((f) => /^svdaw-bus-\d+\.wav$/i.test(f)).sort().map((f) => path.join(dir, f))
  const all = files.map((f) => measure(f))
  const active = all.filter((m) => Number.isFinite(m.rmsDb) && m.rmsDb > -70)
  const silent = all.filter((m) => !active.includes(m)).map((m) => m.file)
  if (!active.length) { console.error('no active bus'); process.exit(1) }

  // ── 模拟 audio_analyze 的"听"：advice.simulated.json 是"Astra 的回话"（这里由我们按测量事实写出来的）
  let advice = null
  try { advice = JSON.parse(fs.readFileSync(path.join(HERE, 'advice.simulated.json'), 'utf8')) } catch { /* 没写就跳过 */ }

  // ── plan（只做 gain staging —— SVDaw 目前只有 track gain）
  const lead = active[0]                                   // 约定：第一个有信号的 bus = 主唱
  const gLead = r2(GOALS.track.leadPeakDb - lead.peakDb)   // 主唱峰抬到目标
  const leadRmsAfter = lead.rmsDb + gLead
  const gains = {}
  gains[lead.file] = gLead
  for (const m of active.slice(1)) {
    const target = leadRmsAfter - GOALS.track.supportBelowLeadDb
    gains[m.file] = r2(target - m.rmsDb)
  }

  // ── render：按 gain 相加（离线），再算 master 缩放
  const n = Math.min(...active.map((m) => decodeMono(path.join(dir, m.file)).length))
  const sum = new Float32Array(n)
  for (const m of active) {
    const s = decodeMono(path.join(dir, m.file)), g = dbToLin(gains[m.file])
    for (let i = 0; i < n; i++) sum[i] += s[i] * g
  }
  let pk = 0, s2 = 0
  for (let i = 0; i < n; i++) { const a = Math.abs(sum[i]); if (a > pk) pk = a; s2 += sum[i] * sum[i] }
  const masterGain = r2(GOALS.master.peakDb - linToDb(pk))       // 把总和峰落到目标
  const finalPeak = r2(linToDb(pk) + masterGain)
  const finalRms = r2(linToDb(Math.sqrt(s2 / n)) + masterGain)

  // ── verify
  const checks = []
  const add = (name, target, actual, pass) => checks.push({ name, target, actual, pass: !!pass })
  add('lead vs support (RMS 差 dB)', `+${GOALS.track.leadOverSupportDb}±1`, r2(lead.rmsDb + gains[lead.file] - (active[1] ? active[1].rmsDb + gains[active[1].file] : 0)),
    active[1] ? Math.abs((lead.rmsDb + gains[lead.file]) - (active[1].rmsDb + gains[active[1].file]) - GOALS.track.leadOverSupportDb) <= 1 : true)
  add('master peak (dBFS)', `≤ ${GOALS.master.peakDb}`, finalPeak, finalPeak <= GOALS.master.peakDb + 0.01)
  add('master RMS (dBFS)', `${GOALS.master.rmsDb}±${GOALS.master.rmsTol}`, finalRms, Math.abs(finalRms - GOALS.master.rmsDb) <= GOALS.master.rmsTol)
  add('lead peak (dBFS)', `≤ ${GOALS.track.leadPeakDb}`, r2(lead.peakDb + gLead), r2(lead.peakDb + gLead) <= GOALS.track.leadPeakDb + 0.01)
  const leadLow = lead.bands.low
  add('lead 150–500Hz 占比 %', `≤ ${GOALS.track.lowBandMaxPct}`, leadLow, leadLow <= GOALS.track.lowBandMaxPct)
  add('lead crest (dB)', `≤ ${GOALS.track.crestMaxDb}`, lead.crestDb, lead.crestDb <= GOALS.track.crestMaxDb)

  const report = {
    at: new Date().toISOString(), dir, activeBuses: active.map((m) => m.file), silentBuses: silent,
    measure: all.map((m) => ({ file: m.file, peakDb: m.peakDb, rmsDb: m.rmsDb, crestDb: m.crestDb, bands: m.bands, activeRatio: m.activeRatio, stereoCorr: m.stereoCorr })),
    advice, gains, masterGain, final: { peakDb: finalPeak, rmsDb: finalRms },
    checks, pass: checks.every((c) => c.pass),
  }
  const out = process.argv.includes('--out') ? process.argv[process.argv.indexOf('--out') + 1] : path.join(HERE, 'last-report.json')
  fs.writeFileSync(out, JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 2))
}

if (require.main === module) main()
module.exports = { decodeMono }
