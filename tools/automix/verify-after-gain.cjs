#!/usr/bin/env node
'use strict'
/**
 * verify-after-gain.cjs —— 把 gain plan 写回 SVDaw 之后（--track-gain / --master-gain）的复测验收。
 *
 * 输入：
 *   - measure-after-gain.json（刚量完的 svdaw-capture / bus-01 / bus-02）
 *   - 应用的 gains：lead +3.18 dB，support +0.89 dB，master +4.26 dB
 * 约定：capture 有前导/尾部静音 → 比较用 **activeRmsDb**（活动段 RMS），不用整段 RMS。
 */
const fs = require('fs')
const path = require('path')

const APPLIED = { lead: 3.08, support: 0.89, master: 4.26 }
const ms = JSON.parse(fs.readFileSync(path.join(__dirname, 'measure-after-gain.json'), 'utf8'))
const cap = ms.find((x) => x.file === 'svdaw-capture.wav')
const b1 = ms.find((x) => x.file === 'svdaw-bus-01.wav')
const b2 = ms.find((x) => x.file === 'svdaw-bus-02.wav')
const r2 = (x) => Math.round(x * 100) / 100

const leadRms = r2(b1.activeRmsDb + APPLIED.lead)
const supRms = r2(b2.activeRmsDb + APPLIED.support)
const leadPeak = r2(b1.peakDb + APPLIED.lead)
const checks = [
  { name: 'master peak ≤ −1 dBFS', target: '≤ -1', actual: cap.peakDb, pass: cap.peakDb <= -1 },
  { name: 'master active RMS −18±1.5 dBFS', target: '-18±1.5', actual: cap.activeRmsDb, pass: Math.abs(cap.activeRmsDb + 18) <= 1.5 },
  { name: '主唱比二声部 RMS 高 4±1 dB', target: '+4±1', actual: r2(leadRms - supRms), pass: Math.abs((leadRms - supRms) - 4) <= 1 },
  { name: '主唱峰 ≤ −6 dBFS', target: '≤ -6', actual: leadPeak, pass: leadPeak <= -6 },
  { name: '主唱 150–500Hz 占比 ≤45%', target: '≤ 45', actual: b1.bands.low, pass: b1.bands.low <= 45 },
  { name: '主唱 crest ≤18 dB', target: '≤ 18', actual: b1.crestDb, pass: b1.crestDb <= 18 },
]
const out = { at: new Date().toISOString(), applied: APPLIED, measured: { cap: cap.activeRmsDb, capPeak: cap.peakDb, leadRms, supRms, leadPeak }, checks, pass: checks.filter((c) => c.pass).length + '/' + checks.length }
fs.writeFileSync(path.join(__dirname, 'after-gain-report.json'), JSON.stringify(out, null, 2))
console.log(JSON.stringify(out, null, 2))
