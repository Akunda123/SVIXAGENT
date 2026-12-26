'use strict'
/**
 * f0-compute.cjs —— 「计算」按钮的后台：读 SV 当前组 → f0-synth 渲染 → 量音头/音尾/颤音。
 *
 * 2026-12-19 第一版：只做到 **量出来并回传**（还没写 pitchDelta / vibratoEnv / scriptData）。
 *
 * 流程：
 *   1. svCall get_melody_notes / get_phonemes / get_selected_notes
 *   2. 组 RynthV ExplicitScore：notes（onsetQuarter 差 → 秒，durationQuarter → 秒；用 1 个音符的 onsetSeconds/onsetQuarter 求 q→s 比）
 *      + 空隙补 sil；音素：205 代声库用 SV 原生 2.3.0 名(language 'mandarin')，200 代走 phoneme_map_230_to_200.json → 'mandarin-xsampa'
 *   3. spawn f0-synth render-score → 它把 F0 dump 写到 _f0_f0dump.json
 *   4. 对「选中（没有选中 = 整组）」的音符量：dev(t)= (pitch(t) − note.pitch)*100 音分
 *        音头：前 100ms / 音尾：后 100ms 的 mean|dev|、峰值、峰值时刻
 *        颤音：去趋势（100ms 移动平均）后的振荡 rms
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

// ── 路径解析（2026-12-26：不再写死开发机目录；打包后 f0-synth.exe 在 resources/assets/f0-synth.exe）──
const F0_TMP = (() => {
  const base = path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir(), 'AKDAgent', 'f0-tmp')
  try { fs.mkdirSync(base, { recursive: true }) } catch {}
  return base
})()
let DUMP = path.join(F0_TMP, 'f0dump.json')
function f0ExePath() {
  const cands = []
  if (process.resourcesPath) cands.push(path.join(process.resourcesPath, 'assets', 'f0-synth.exe'))
  cands.push(path.join(__dirname, '..', 'assets', 'f0-synth.exe'))
  cands.push('C:\\Users\\wujichao\\Documents\\dshworkspace\\_rynthv_src\\cubeww-rynthv-45efc7e\\target\\release\\f0-synth.exe')
  for (const c of cands) { try { if (fs.existsSync(c)) return c } catch {} }
  throw new Error('找不到 f0-synth.exe（应随包在 resources/assets/f0-synth.exe）')
}
const MAP_PATH = path.join(__dirname, 'f0-style-vectors', 'phoneme_map_230_to_200.json')
const LEAD_SEC = 0.5      // f0-synth 的 dump 前导（实测 100 帧）
const FRAME_SEC = 0.005
// 2026-12-26: 音头/音尾衰减段：至少 HT_MIN_SEC，但无论如何不超过音符时长的 HT_MAX_RATIO
const HT_MIN_SEC = 0.4
const HT_MAX_RATIO = 0.25

// 当前工程用的声库（205 代）。TODO: 从宿主/工程里拿声库身份（桥暂无 voice op）
/** 205 代声库目录：优先已知 uuid；别的机器没有时退回第一个带 205 子目录的声库 */
function resolveDefaultVoice() {
  const db = path.join(process.env.APPDATA || '', 'Dreamtonics', 'Synthesizer V Studio 2', 'databases')
  const pref = path.join(db, '967b6ade-567e-4b64-a529-a5fc4b6a732d', '205')
  if (fs.existsSync(pref)) return pref
  try { for (const d of fs.readdirSync(db)) { const p2 = path.join(db, d, '205'); if (fs.existsSync(p2)) return p2 } } catch {}
  return pref
}
const DEFAULT_VOICE = resolveDefaultVoice()

function getRatio(notes) {
  for (const n of notes) if (n.onsetQuarter > 0 && n.onsetSeconds > 0) return n.onsetSeconds / n.onsetQuarter
  return 0.3614457831325276
}

/** notes + phonemes → RynthV ExplicitScore */
function buildScore(notes, phonemes, voiceDir) {
  const q2s = getRatio(notes)
  const is205 = /[\\/]205$/.test(voiceDir)
  let map = null
  if (!is205) { try { map = JSON.parse(fs.readFileSync(MAP_PATH, 'utf8')) } catch { map = null } }
  const base = notes[0].onsetQuarter
  const out = []
  let cur = base
  let lastToks = ['a']
  for (let i = 0; i < notes.length; i++) {
    const n = notes[i]
    if (n.onsetQuarter - cur > 1e-4) {
      out.push({ duration_seconds: +((n.onsetQuarter - cur) * q2s).toFixed(6), pitch: n.pitch,
        phones: [{ language: is205 ? 'mandarin' : 'mandarin-xsampa', token: 'sil' }] })
    }
    let toks = String(phonemes[i] || '').trim().split(/\s+/).filter(Boolean)
    if (toks.length) lastToks = toks
    else toks = [lastToks[lastToks.length - 1]]   // '-' 延音/转音音符：无音素 → 用前一个音素的尾音素（否则 RynthV 报 empty phones）
    const phones = toks.map((t) => ({
      language: is205 ? 'mandarin' : 'mandarin-xsampa',
      token: is205 ? t : (map && map[t] !== undefined ? map[t] : t),
    }))
    out.push({ duration_seconds: +(n.durationQuarter * q2s).toFixed(6), pitch: n.pitch, phones })
    cur = n.onsetQuarter + n.durationQuarter
  }
  return { start_seconds: 0, visible_begin_seconds: 0, notes: out }
}

function runF0(scorePath, voiceDir, timeoutMs = 180000, styleVecPath) {
  return new Promise((resolve, reject) => {
    const stamp = Date.now()
    // 2026-12-26: wav/report/dump 都写 F0_TMP（当前用户可写；不再依赖开发机）
    const f0TmpDir = F0_TMP
    const wav = path.join(f0TmpDir, 'akd-f0-' + stamp + '.wav')
    const report = path.join(f0TmpDir, 'akd-f0-' + stamp + '-report.json')
    const env = Object.assign({}, process.env); if (styleVecPath) env.F0_STYLE_VEC_FILE = styleVecPath
    env.F0_SKIP_WAV = '1'   // 2026-12-23: 计算只取 F0 dump，不需要合成 WAV（跳过 save_wav，避免 temp 写 WAV 偶发拒绝访问）
    env.F0_DUMP_PATH = DUMP   // 2026-12-26: dump 从写死改 env
    const child = spawn(f0ExePath(), ['render-score', '--input', scorePath, '--wav', wav, '--voice', voiceDir,
      '--duration-identity', '1', '--output', report], { windowsHide: true, env })
    let err = ''
    child.stderr.on('data', (d) => { err += String(d) })
    const t = setTimeout(() => { try { child.kill() } catch {} }, timeoutMs)
    child.on('error', (e) => { clearTimeout(t); reject(e) })
    child.on('close', (code) => {
      clearTimeout(t)
      if (code !== 0) return reject(new Error('f0-synth rc=' + code + ': ' + err.slice(-400)))
      try { resolve(JSON.parse(fs.readFileSync(DUMP, 'utf8'))) } catch (e) { reject(e) }
    })
  })
}

function stats(a) {
  if (!a.length) return { meanAbsCents: 0, maxAbsCents: 0 }
  let s = 0, m = 0
  for (const x of a) { s += Math.abs(x); if (Math.abs(x) > Math.abs(m)) m = x }
  return { meanAbsCents: +(s / a.length).toFixed(1), peakCents: +m.toFixed(1) }
}

/** dev → 去趋势（100ms 滑动平均）后的振荡 rms（颤音量级） */
function oscRms(dev, win = 20) {
  let s = 0
  for (let i = 0; i < dev.length; i++) {
    let a = 0, c = 0
    for (let k = i - win; k <= i + win; k++) if (k >= 0 && k < dev.length) { a += dev[k]; c++ }
    const d = dev[i] - a / c
    s += d * d
  }
  return +Math.sqrt(s / dev.length).toFixed(1)
}

function movingAvg(dev, half) {
  const out = new Array(dev.length)
  for (let i = 0; i < dev.length; i++) {
    let s = 0, c = 0
    for (let k = i - half; k <= i + half; k++) if (k >= 0 && k < dev.length) { s += dev[k]; c++ }
    out[i] = s / c
  }
  return out
}

function luaRows(rows) {
  return '{' + rows.map((r) => '{index=' + r.index + ',dF0Vbr=' + r.dF0Vbr + ',fF0Vbr=' + r.fF0Vbr + ',tF0VbrStart=' + r.tF0VbrStart + ',tF0VbrLeft=' + r.tF0VbrLeft + ',tF0VbrRight=' + r.tF0VbrRight + '}').join(',') + '}'
}

function vibFreq(resid, F) {
  let best = 0, bestLag = 0
  for (let lag = 15; lag <= 70; lag++) {
    let s = 0, c = 0
    for (let i = 0; i + lag < resid.length; i++) { s += resid[i] * resid[i + lag]; c++ }
    if (!c) continue
    s /= c
    if (s > best) { best = s; bestLag = lag }
  }
  if (!bestLag || best <= 0) return 0
  const hz = 1 / (bestLag * F)
  return hz >= 1 && hz <= 10 ? +hz.toFixed(2) : 0
}

/**
 * @param {{svCall: Function, voiceDir?: string, write?: boolean}} o
 */
const LUA_REMOVE_PITCH = `
local function _removePitch(g,b1,b2)
  -- 2026-12-23 fix: SV 的 Lua 绑定是 1 起（桥 indexBase=1；桥自己也是 1..getNumPitchControls()）。
  --   之前写成 0 起 ⇒ 第一条就 getPitchControl(0) 越界（InvocationError: 索引为 0，大小为 1）。
  for i=g:getNumPitchControls(),1,-1 do
    local pc=g:getPitchControl(i)
    local pos=pc:getPosition()
    if pos~=pos or math.abs(pos)>1e15 then g:removePitchControl(i)
    else
      local raw=pc:getPoints()
      if raw==nil or #raw<2 then g:removePitchControl(i)
      else
        local lo=raw[1][1]; local hi=raw[1][1]
        for z=1,#raw do local zx=raw[z][1]; if zx<lo then lo=zx end; if zx>hi then hi=zx end end
        if not (lo+pos>=b2 or hi+pos<=b1) then
          local pts={}
          for a=1,#raw do local v1=raw[a][1]; local v2=raw[a][2]; if v1==v1 and v2==v2 then pts[#pts+1]={v1,v2} end end
          table.sort(pts,function(x,y) return x[1]<y[1] end)
          local left,right={},{}
          for j=1,#pts do local ab=pts[j][1]+pos; if ab<b1 then left[#left+1]=pts[j] elseif ab>b2 then right[#right+1]=pts[j] end end
          local function valAt(x)
            if #pts==0 then return 0 end
            if x<=pts[1][1] then return pts[1][2] end
            if x>=pts[#pts][1] then return pts[#pts][2] end
            for k=1,#pts-1 do local x0=pts[k][1]; local x1=pts[k+1][1]
              if x>=x0 and x<=x1 then if x1==x0 then return pts[k+1][2] end return pts[k][2]+(pts[k+1][2]-pts[k][2])*((x-x0)/(x1-x0)) end end
            return pts[#pts][2]
          end
          if #left>0 then local lx=b1-pos; if left[#left][1]<lx then left[#left+1]={lx,valAt(lx)} end end
          if #right>0 then local rx=b2-pos; if right[1][1]>rx then table.insert(right,1,{rx,valAt(rx)}) end end
          local lspan=0; local rspan=0
          if #left>0 then lspan=left[#left][1]-left[1][1] end
          if #right>0 then rspan=right[#right][1]-right[1][1] end
          local leftOk=(#left>=2 and lspan>1); local rightOk=(#right>=2 and rspan>1)
          if not leftOk and not rightOk then g:removePitchControl(i)
          else
            if rightOk then local p2=SV:create("PitchControlCurve"); p2:setPosition(pos); p2:setPitch(pc:getPitch()); p2:setPoints(right); g:addPitchControl(p2) end
            if leftOk then pc:setPoints(left) else g:removePitchControl(i) end
          end
        end
      end
    end
  end
end
`

async function compute(o) {
  console.log('[f0dbg] stage: start')
  const svCall = o.svCall
  const voiceDir = o && o.voiceDir || DEFAULT_VOICE
  const doWrite = o.write !== false
  const doHT = o.headTail !== false, doVib = o.vibrato !== false
  // 2026-12-23: F0 窗口「颤音强度」系数 —— 乘在 dF0Vbr 上（1=原样；0=不颤；>1 更强，仍夹到 0..2）
  const vibScaleRaw = (o && o.vibratoScale != null) ? +o.vibratoScale : 1
  const vibScale = Number.isFinite(vibScaleRaw) ? Math.max(0, Math.min(3, vibScaleRaw)) : 1
  // 2026-12-23: 「拆分修饰音符」复选框以前没接进 compute（state.split 没传）→ 不勾也照拆。
  //   现在：只有勾选（o.split === true）才拆；不勾就只写属性/线，不动音符。
  const doSplit = !!(o && o.split === true)
  const t0 = Date.now()
  const quant = +(o && o.quant) || 0.25          // HTML 量化（拍）：1/16=0.25
  // 短音符阈值（拍）：原长 <= minLen 不拆；「无」= 不限制（渲染端发 -1，2026-12-23 也接受 0 / null）
  const minLenRaw = o && o.minLen != null ? +o.minLen : NaN
  const minLen = Number.isFinite(minLenRaw) ? minLenRaw : quant * 2
  let wts = (o && o.weights) || null
  if (!wts) { try { const wj = JSON.parse(fs.readFileSync((fs.existsSync(path.join(__dirname, '..', '..', 'tools', 'automix', 'weights-llm.json')) ? path.join(__dirname, '..', '..', 'tools', 'automix', 'weights-llm.json') : path.join(__dirname, 'f0-style-vectors', 'weights-llm.json')), 'utf8')); const arr = Array.isArray(wj) ? wj.map(x => (x && typeof x === 'object') ? x.weight : x) : Object.keys(wj).map(k => (wj[k] && typeof wj[k] === 'object') ? wj[k].weight : wj[k]); if (arr.length) wts = arr } catch (e) {} }
  const wInfl = Math.max(0, Math.min(1, (o && (o.emotionStrength != null ? o.emotionStrength : o.wInfluence) != null) ? Number(o.emotionStrength != null ? o.emotionStrength : o.wInfluence) : 0.5));  // 情感强度 0..1 默认 0.5
  const wmul = (i) => { if (!wts) return 1; const r = Math.max(0.6, Math.min(1.2, (wts[i] == null ? 0.54 : wts[i]) / 0.54)); const d = r - 1; const k = d > 0 ? d * (wInfl * 2) : d * (wInfl * 2) * 0.5; return 1 + k }  // 双倍影响 + 以增强为主：增强 ×2·情感强度，减弱只走一半
  const melody = await svCall('get_melody_notes', {}, { timeoutMs: 9000 })
  const phon = await svCall('get_phonemes', {}, { timeoutMs: 9000 })
  const selectedRaw = await svCall('get_selected_notes', {}, { timeoutMs: 9000 })
  console.log('[f0dbg] stage: notes+phonemes ok')
  const notes = melody.notes || []
  if (!notes.length) return { ok: false, error: '当前组没有音符' }
  let targets = o.all ? [] : (selectedRaw.notes || []).map((n) => n.indexInParent).filter((x) => typeof x === 'number')
  const selected = targets.length > 0
  if (!targets.length) targets = notes.map((_, i) => i)

  const score = buildScore(notes, phon.phonemes || [], voiceDir)
  const scorePath = path.join(os.tmpdir(), 'akd-f0-score-' + Date.now() + '.json')
  fs.writeFileSync(scorePath, JSON.stringify(score))
  let styleVecPath = null
  if (o.style) { try { const sv = require('./f0-style-vectors/index.js'); if (sv.STYLES.includes(o.style)) { styleVecPath = path.join(os.tmpdir(), 'akd-f0-style-' + Date.now() + '.json'); fs.writeFileSync(styleVecPath, JSON.stringify(sv.getF0Style(o.style))) } } catch (e) { /* ignore */ } }
  const dump = o.reuseDump ? JSON.parse(fs.readFileSync(DUMP, 'utf8')) : await runF0(scorePath, voiceDir, 180000, styleVecPath)   // reuseDump: 用已有的 _f0_f0dump.json（刚才那次 573 音符的计算结果）
  console.log('[f0dbg] stage: f0 dump ready')
  const p = dump.pitch || []
  const F = dump.frame_seconds || FRAME_SEC
  // 渲染 40s 后桥心跳会过期（15s）→ 等它回来再写
  for (let k = 0; k < 20; k++) { try { await svCall('ping', {}, { timeoutMs: 3000 }); break } catch (e) { await new Promise((r) => setTimeout(r, 1500)) } }
  const q2s = getRatio(notes)
  const base = notes[0].onsetQuarter
  const qOfFrame = (fr) => base + (fr * F - LEAD_SEC) / q2s

  const samples = []
  const curves = []
  for (const i of targets) {
    const n = notes[i]
    const sf = Math.round((LEAD_SEC + (n.onsetQuarter - base) * q2s) / F)
    const ef = Math.round((LEAD_SEC + (n.onsetQuarter - base + n.durationQuarter) * q2s) / F)
    const seg = p.slice(Math.max(0, sf), Math.min(p.length, ef))
    const dev = seg.map((x) => (x - n.pitch) * 100)
    const VIBWIN = Math.max(10, Math.round(0.20 / F))   // 20ms 帧步 5ms → 40 帧 ≈ 200ms ≥1 个颤音周期（5.5Hz=182ms）；10 帧=50ms 只衰减 24% → 颤音漏进 pitchDelta
    const sm = movingAvg(dev, VIBWIN)
    const resid = dev.map((x, k) => x - sm[k])
    // 2026-12-23: 「颤音强度」系数 —— 乘在**输入 F0 的颤音残差**上：dev = sm + resid·k。
    //   后面的 vibratoDepthSemi → dF0Vbr、devMin/devMax 等都从这条 dev 走（vibratoEnv 是 env/mean 归一化的，不变）。
    if (vibScale !== 1) for (let k = 0; k < dev.length; k++) dev[k] = sm[k] + resid[k] * vibScale
    const head = dev.slice(0, Math.min(20, dev.length))
    const tail = dev.slice(Math.max(0, dev.length - 20))
    const freq = vibFreq(resid, F)
    samples.push({
      index: i, lyric: n.lyrics, pitch: n.pitch, durMs: Math.round(dev.length * F * 1000),
      devMin: Math.round(Math.min(...dev)), devMax: Math.round(Math.max(...dev)),
      onset: stats(head), tail: stats(tail), oscRmsCents: oscRms(dev),
      vibratoHz: freq, vibratoDepthSemi: +((oscRms(dev) * Math.SQRT2) / 100).toFixed(2),
    })
    curves.push({ i, n, sf, dev, sm, resid, freq })
  }

  /* ── 写回（2026-12-19 第一版）────────────────────────────────────────────
     pitchDelta : 每个目标音符的 dev 曲线（每 4 帧 = 20ms 一点，取整到 1 音分；首尾各补 0）
     vibratoEnv : 残余振幅包络（滑窗 rms，归一化到均值 1，clamp 0..2）
     SV2 scriptData : tF0VbrStart/Left/Right + dF0Vbr + fF0Vbr（从测量值估）
     SV1 → note:setAttributes（同样 5 个键）                                     */
  let applied = null, applied_clear = null
  let vibWritten = null
  let isSv2Host = false
  if (doWrite && (doHT || doVib)) {
    const pd = [], ve = []
    // 2026-12-23 fix: vibWritten 要到下面（scriptData 写完之后）才赋值。这里若提前建 _enSet，
    //   它在调用时永远是空集 → 所有音符被当成「没写颤音属性」→ _inNP 恒真 → 所有采样点被 skip → rows=0 → 一条线也不写。
    //   改成每次调用时按当前 vibWritten 计算。
    const _inNP = (q) => { const en = new Set((vibWritten || []).map(r => r.index)); return curves.some(c => !en.has(c.i) && q >= c.n.onsetQuarter - 1e-9 && q < c.n.onsetQuarter + c.n.durationQuarter - 1e-9); }
        for (const c of curves) {
      const vmul = (i) => (c.freq && c.freq < 4.5) ? 1 : wmul(i)   // 低频(<4.5Hz) 的弱颤音：不随权重放大
      const a = c.dev.map(Math.abs), nn = c.n, n0 = c.dev.length
      const Q = nn.onsetQuarter, endQ = Q + nn.durationQuarter
      // 2026-12-26: 音头/音尾最短 0.4s（短音符取 <= 一半时长），否则衰减段太短听起来突然
      const minHT = Math.max(1, Math.round(Math.min(HT_MIN_SEC, nn.durationQuarter * q2s * HT_MAX_RATIO) / 0.005))
      const dash = (nn.lyrics || '').trim() === '-'   // '-' 音符：不写音头音尾（vibratoEnv 照旧）
      // 音头：只算「尖」（|dev|>50 且每帧降幅≥30 音分）→ 锚点
      let oe = 0
      while (oe < n0 - 1 && a[oe] > 50 && (a[oe] - a[oe + 1]) >= 30) oe++
      if (a[0] <= 50) oe = 0
      if (dash) oe = 0
      if (!doHT) oe = 0
      if (oe > 0) oe = Math.min(n0 - 1, Math.max(oe, minHT))
      pd.push({ onsetQuarter: +(Q - 0.125).toFixed(4), value: 0 })
      if (oe > 0) { pd.push({ onsetQuarter: +Q.toFixed(4), value: Math.round(c.dev[0] * wmul(c.i)) }); pd.push({ onsetQuarter: +(Q + oe * 0.005 / q2s).toFixed(4), value: 0 }) }
      else pd.push({ onsetQuarter: +Q.toFixed(4), value: 0 })
      // 音尾：从末尾往前连续 |dev|>50 的帧 = td
      // 音尾（斜率法，镜像音头的「尖」）：从末尾向前，|dev|>50 且每帧上升(向前看)≥30 音分才继续
      let ts = n0 - 1
      while (ts > 0 && a[ts] > 50 && (a[ts] - a[ts - 1]) >= 30) ts--
      const _nx0 = notes[c.i + 1]; const _nextDash = !!_nx0 && (_nx0.lyrics || '').trim() === '-' && Math.abs(_nx0.onsetQuarter - endQ) <= 1e-4; let td = (!doHT || _nextDash) ? 0 : Math.max(0, n0 - ts)
      if (td > 0) td = Math.min(n0 - 1, Math.max(td, minHT))
      if (td > 0) {
        const nx = notes[c.i + 1]; const isBreak = !nx || Math.abs(nx.onsetQuarter - endQ) > 1e-4
        const tdq = td * 0.005 / q2s
        if (isBreak) { pd.push({ onsetQuarter: +(endQ - tdq).toFixed(4), value: 0 }); pd.push({ onsetQuarter: +endQ.toFixed(4), value: Math.round(c.dev[n0 - 1] * wmul(c.i)) }); pd.push({ onsetQuarter: +(endQ + tdq).toFixed(4), value: 0 }) }
        else { pd.push({ onsetQuarter: +(endQ - td * 2 * 0.005 / q2s).toFixed(4), value: 0 }); pd.push({ onsetQuarter: +(endQ - tdq).toFixed(4), value: Math.round(c.dev[n0 - 1] * wmul(c.i)) }); pd.push({ onsetQuarter: +(endQ - 0.0005).toFixed(4), value: 0 }) }
      } else pd.push({ onsetQuarter: +(endQ - 0.0005).toFixed(4), value: 0 })
      // vibrato env: 滑窗 rms over resid
      const w = 25
      const env = []
      for (let k = 0; k < c.dev.length; k++) {
        let s = 0, cnt = 0
        for (let j = k - w; j <= k + w; j++) if (j >= 0 && j < c.dev.length) { s += c.resid[j] * c.resid[j]; cnt++ }
        env.push(Math.sqrt(s / Math.max(1, cnt)))
      }
      const mean = env.reduce((a, b) => a + b, 0) / env.length || 1
      if (doVib) for (let k = 0; k < env.length; k += 4) {
        ve.push({ onsetQuarter: +qOfFrame(c.sf + k).toFixed(4), value: +Math.max(0, Math.min(2, env[k] / mean * vmul(c.i))).toFixed(2) })
      }
    }
    pd.sort((a, b) => a.onsetQuarter - b.onsetQuarter)
    // 去重（同刻取后者）
    { const m2 = new Map(); for (const pp of pd) m2.set(pp.onsetQuarter, pp); pd.length = 0; for (const pp of [...m2.values()].sort((x, y) => x.onsetQuarter - y.onsetQuarter)) pd.push(pp) }
    ve.sort((a, b) => a.onsetQuarter - b.onsetQuarter)
    try { fs.writeFileSync(path.join(os.tmpdir(), 'akd-f0-vibratoenv.json'), JSON.stringify(ve)) } catch (e) {}
    try {
      // pitchDeltaClear：set_automation 只 add 不清旧点 → 先 removeAll 再写锚点
if (doHT) try { const rc = await svCall('run_script', { code: 'SV:getProject():newUndoRecord()\nlocal g=SV:getProject():getTrack(1):getGroupReference(1):getTarget()\nlocal a=g:getParameter("pitchDelta")\na:removeAll()\nreturn {ok=true}' }, { timeoutMs: 20000 }); applied_clear = rc && rc.result ? rc.result : rc } catch (e) { applied_clear = { error: String((e && e.message) || e) } }
      const wp = doHT ? await svCall('set_automation', { parameter: 'pitchDelta', points: pd, dryRun: false }, { timeoutMs: 120000 }) : null
      const wv = ve.length ? await svCall('set_automation', { parameter: 'vibratoEnv', points: ve, dryRun: false }, { timeoutMs: 120000 }) : null
      applied = { pitchDelta: { points: pd.length, written: wp && wp.written, applied: wp && wp.applied ? wp.applied.length : null },
        vibratoEnv: { points: ve.length, written: wv && wv.written } }
    } catch (e) { applied = { error: String((e && e.message) || e) } }

    // SV2: scriptData（5 个 vibrato 键）—— 用 run_script 批量 setScriptData
    try {
      const g = await svCall('get_current_group', {}, { timeoutMs: 8000 })
      const isSv2 = !!g.hostIsSv2
      isSv2Host = isSv2
      const rows = []
      for (const c of curves) {
        if (!doVib) break
        if (!c.freq || samples.find((s) => s.index === c.i).vibratoDepthSemi < 0.1) continue
        // 振幅（半音）→ dF0Vbr；起/收时间从包络估
        const s = samples.find((x) => x.index === c.i)
        rows.push({ index: c.i, w: wts ? (wts[c.i] == null ? null : wts[c.i]) : null, dF0Vbr: Math.max(0, Math.min(2, s.vibratoDepthSemi * ((c.freq && c.freq < 4.5) ? 1 : wmul(c.i)))), fF0Vbr: c.freq,
          tF0VbrStart: 0.05, tF0VbrLeft: 0.1, tF0VbrRight: 0.1 })
      }
      vibWritten = rows
      if (rows.length) {
        try { applied.llmVet = await llmVetVibratoRows(rows, o.style) } catch (e) { applied.llmVet = { error: String((e && e.message) || e) } }
        let code
        if (isSv2) {
          code = 'SV:getProject():newUndoRecord()\nlocal g=SV:getMainEditor():getCurrentGroup():getTarget()\nlocal e=' + luaRows(rows) + '\nfor i=1,#e do local x=e[i] local n=g:getNote(x.index+1) if n~=nil then n:setScriptData("tF0VbrStart",x.tF0VbrStart) n:setScriptData("tF0VbrLeft",x.tF0VbrLeft) n:setScriptData("tF0VbrRight",x.tF0VbrRight) n:setScriptData("dF0Vbr",x.dF0Vbr) n:setScriptData("fF0Vbr",x.fF0Vbr) n:setScriptData("isManual",true) n:removeScriptData("vbrMode") n:setScriptData("pF0Vbr",0) end end\nreturn {ok=true,n=#e}'
        } else {
          code = 'SV:getProject():newUndoRecord()\nlocal g=SV:getMainEditor():getCurrentGroup():getTarget()\nlocal e=' + luaRows(rows) + '\nfor i=1,#e do local x=e[i] local n=g:getNote(x.index+1) if n~=nil then n:setPitchAutoMode(false) n:setAttributes({tF0VbrStart=x.tF0VbrStart,tF0VbrLeft=x.tF0VbrLeft,tF0VbrRight=x.tF0VbrRight,dF0Vbr=x.dF0Vbr,fF0Vbr=x.fF0Vbr}) end end\nreturn {ok=true,n=#e}'
        }
        const r = await svCall('run_script', { code }, { timeoutMs: 20000 })
        applied.scriptData = { ok: true, count: rows.length, isSv2, result: r && r.result ? r.result : r }
          console.log('[f0dbg] stage: scriptData write done count=', rows.length, JSON.stringify((r && r.result) || '').slice(0,300))
      } else applied.scriptData = { ok: true, count: 0, note: '颤音太弱，没写' }
    } catch (e) { applied.scriptData = { error: String((e && e.message) || e) } }

    // 「对应音符音高线」：把测到的颤音残余（dev−smoothed，半音）写成 PitchControlCurve（每 2 帧一点）
    try {
      const gsv = await svCall('get_current_group', {}, { timeoutMs: 8000 })
      if (!gsv.hostIsSv2) { applied.pitchCurves = { ok: true, skipped: 'SV1: no PitchControlCurve (音高线 = pitchDelta 自动化，已写)' } }
      else if (!doVib) { applied.pitchCurves = { ok: true, skipped: '颤音未勾选：不写 PitchControlCurve（它主要是画颤音的）' } }
      else {
      // SV2: 写完 scriptData 后，按《音符属性侧栏.js》的静态式 (_svStatic*) 逐音符算 curve → PitchControlCurve
      //   （dF0Left/Right=0、tF0Offset=0：音头音尾走 pitchDelta；不再用测量残差 c.resid）
      console.log('[f0dbg] stage: static curve start')
      const { buildModel, pitchAt } = require('./sv2-static-pitch.cjs')
      const vibByIdx = new Map((vibWritten || []).map(r => [r.index, r]))
      const items = curves.map(c => { const v = vibByIdx.get(c.i) || {}; return { onset: c.n.onsetQuarter * q2s, end: (c.n.onsetQuarter + c.n.durationQuarter) * q2s, dur: c.n.durationQuarter * q2s, pitch: c.n.pitch,
        tF0VbrStart: v.tF0VbrStart, tF0VbrLeft: v.tF0VbrLeft, tF0VbrRight: v.tF0VbrRight, dF0Vbr: v.dF0Vbr || 0, fF0Vbr: v.fF0Vbr || 0, pF0Vbr: 0 } })
      const SM = buildModel(items, 60 / q2s)
      // 侧栏 svStaticPitchAt: _p + _vb * _v（_v = vibratoEnv 自动化值）→ 我们的 pitchAt 也要乘 vibratoEnv
      const veSorted = ve.slice().sort((x, y) => x.onsetQuarter - y.onsetQuarter)
      const veAtQ = (q) => { if (!veSorted.length) return 1; let lo = 0, hi = veSorted.length - 1; while (lo < hi) { const mid = (lo + hi) >> 1; if (veSorted[mid].onsetQuarter < q) lo = mid + 1; else hi = mid } let best = veSorted[lo]; if (lo > 0 && Math.abs(veSorted[lo - 1].onsetQuarter - q) < Math.abs(best.onsetQuarter - q)) best = veSorted[lo - 1]; return best && typeof best.value === 'number' ? best.value : 1 }
      const rows = []
      for (const c of curves) {
        const pts = []
        for (let k = 0; k < c.dev.length; k += 2) {
          const tS = qOfFrame(c.sf + k) * q2s
          const qq = qOfFrame(c.sf + k); if (_inNP(qq)) continue
          pts.push([Math.round((qq - c.n.onsetQuarter) * 705600000), +(pitchAt(SM, tS, veAtQ(qq)) - c.n.pitch).toFixed(4)])
        }
        if (pts.length >= 2) rows.push('{index=' + c.i + ',pitch=' + c.n.pitch + ',pts={' + pts.map((x) => '{' + x[0] + ',' + x[1] + '}').join(',') + '}}')
      }
      if (rows.length) {
        const code = 'SV:getProject():newUndoRecord()\n' + LUA_REMOVE_PITCH + '\nlocal g=SV:getMainEditor():getCurrentGroup():getTarget()\nlocal e={' + rows.join(',') + '}\nfor i=1,#e do local x=e[i] local nt=g:getNote(x.index+1) if nt~=nil then local _on=nt:getOnset() local _en=nt:getEnd() _removePitch(g,_on,_en) local c=SV:create("PitchControlCurve") c:setPosition(nt:getOnset()) c:setPitch(x.pitch) local a={} for j=1,#x.pts do a[j]={x.pts[j][1],x.pts[j][2]} end c:setPoints(a) g:addPitchControl(c) end end\nreturn {ok=true,n=#e}'
        // 2026-12-23: 桥的 crash 清单闸是静态匹配 `getPoints(` —— 本段里是 PitchControlCurve#getPoints（合法 API，不是 Automation#getPoints）；
        //   桥自己也注明静态分不出接收者类型 → 本段显式 allowCrashApi（真 SV2，非 IX）。
        const r = await svCall('run_script', { code, allowCrashApi: true }, { timeoutMs: 30000 })
        applied.pitchCurves = { ok: true, count: rows.length, result: r && r.result ? r.result : r }
          console.log('[f0dbg] stage: pitchCurve write done count=', rows.length)
      } else { applied.pitchCurves = { ok: true, count: 0 }; console.log('[f0dbg] stage: pitchCurve rows=0（没有可写的点：noParamRanges 全跳过了？）') }
      }
    } catch (e) { applied.pitchCurves = { error: String((e && e.message) || e) } }
  }


  // ── 量化拆分：quant 网格量化分界 + 短音符阈值 minLen（原长 ≤ minLen 不拆）──
  const splitActions = []
  for (const c of curves) {
    const dev = c.dev, nn = c.n, durMs = Math.round(dev.length * 5)
    let orn = null
    for (let i0 = 0; i0 < dev.length; ) {
      if (Math.abs(dev[i0]) <= 100) { i0++; continue }
      let e0 = i0; while (e0 < dev.length && Math.abs(dev[e0]) > 100) e0++
      if (e0 - i0 >= 4) orn = { fromMs: i0 * 5, toMs: e0 * 5 }
      i0 = e0
    }
    if (!orn) continue
    const isFront = orn.fromMs <= 5, isBack = orn.toMs >= durMs - 5
    if (isFront === isBack) continue                 // middle / both → 不拆
    if (minLen > 0 && nn.durationQuarter <= minLen) continue       // 短音符阈值（≤ 不拆；「无」= 不限制）
    const Q = nn.onsetQuarter, endQ = Q + nn.durationQuarter
    const bnd = isFront ? Q + orn.toMs / 400 : Q + orn.fromMs / 400
    const bq = Math.round(bnd / quant) * quant
    if (!(bq > Q + 1e-9 && bq < endQ - 1e-9)) continue
    let sum = 0; const k0 = Math.round(orn.fromMs / 5), k1 = Math.round(orn.toMs / 5)
    for (let k = k0; k < k1; k++) sum += dev[k]
    const newPitch = Math.round(nn.pitch + (sum / Math.max(1, k1 - k0)) / 100)
    splitActions.push({ i: c.i, k: isFront ? 0 : 1, bq: +bq.toFixed(4), np: newPitch })
  }
  let splitResult = null
  if (doWrite && doSplit && splitActions.length) {
    const A = '{' + splitActions.map(a => '{' + a.i + ',' + a.k + ',' + a.bq + ',' + a.np + '}').join(',') + '}'
    // 2026-12-23 fix: SV1 的 setPitchAutoMode / setAttributes({dF0Vbr}) 在 SV2 上会被桥预检拒（dF0Vbr 不属于本宿主）。
    //   SV2 → setScriptData("dF0Vbr",0)+setScriptData("isManual",true)；组也改用 getCurrentGroup（与 compute 的 scriptData 写入一致）。
    const gExpr = isSv2Host ? 'SV:getMainEditor():getCurrentGroup():getTarget()' : 'p:getTrack(1):getGroupReference(1):getTarget()'
    const markNew = isSv2Host
      ? ' nn:setScriptData("dF0Vbr",0) nn:setScriptData("isManual",true) n:setScriptData("isManual",true) '
      : ' nn:setPitchAutoMode(false) nn:setAttributes({dF0Vbr=0}) n:setPitchAutoMode(false) '
    const scode = 'SV:getProject():newUndoRecord()\nlocal p=SV:getProject()\nlocal g=' + gExpr + '\nlocal A=' + A + '\nlocal q=705600000 local done=0\nfor k=#A,1,-1 do local a=A[k] local n=g:getNote(a[1]+1) if n~=nil then local ons=n:getOnset() local dur=n:getDuration() local bq=math.floor(a[3]*q+0.5) local nb=bq-ons if nb>0 and nb<dur then if a[2]==0 then local op=n:getPitch() n:setPitch(a[4]) n:setTimeRange(ons,nb) local nn=SV:create("Note") nn:setTimeRange(bq,dur-nb) nn:setPitch(op) nn:setLyrics("-") g:addNote(nn)' + markNew + 'done=done+1 else n:setTimeRange(ons,nb) local nn=SV:create("Note") nn:setTimeRange(bq,dur-nb) nn:setPitch(a[4]) nn:setLyrics("-") g:addNote(nn)' + markNew + 'done=done+1 end end end end\nreturn {done=done,notes=g:getNumNotes()}'
    try { const r = await svCall('run_script', { code: scode }, { timeoutMs: 120000 }); splitResult = r && r.result ? r.result : r } catch (e) { splitResult = { error: String((e && e.message) || e) } }
  }
  const avg = (k) => +(samples.reduce((a, s) => a + s[k], 0) / samples.length).toFixed(1)
  if (!doSplit && splitActions.length) splitResult = { skipped: '未勾选「拆分修饰音符」' }
  return {
    ok: true, ms: Date.now() - t0, selected, targetCount: samples.length, totalNotes: notes.length, applied_clear,
    scoreRecords: score.notes.length, frames: p.length, applied, quant, minLen,
    split: { planned: splitActions.length, result: splitResult },
    summary: { onsetMeanAbsCents: avg('oscRmsCents'), oscRmsCents: avg('oscRmsCents') },
    samples,
  }
}


// ── LLM 数值复审（写回编辑器前）：防异常值，例如「高深度 + 低频颤音」（fF0Vbr<4.5Hz 且 dF0Vbr 很大）──
async function llmVetVibratoRows(rows, style) {
  let key = process.env.BAILIAN_API_KEY || process.env.DEEPSEEK_API_KEY
  if (!key) { try { const c = require('node:fs').readFileSync(require('node:path').join(process.env.USERPROFILE || '', '.dsh-akdagent', '.credentials.yaml'), 'utf8'); key = ((c.match(/^\s+BAILIAN_API_KEY:\s*(.+)$/m) || [])[1] || '').trim() } catch {} }
  if (!key) return { skipped: 'no key' }
  const base = process.env.BAILIAN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1', model = process.env.BAILIAN_MODEL || 'qwen-plus'
  const prompt = '你是人声颤音参数审校。下面每行是一个音符将要写回的颤音属性：dF0Vbr=半音幅度(0..2)、fF0Vbr=频率Hz、tF0VbrStart/Left/Right=秒。当前风格：' + (style || '未知') + '。请检查异常值，重点是「高深度+低频颤音」(fF0Vbr < 4.5 且 dF0Vbr 偏大)、dF0Vbr>2、频率<1 或 >12、时间为负/过大；**还要检查颤音深度、频率与风格是否协调**（如流行抒情一般 5–6Hz、深度适中；民族/戏曲可更大；与技术风格不搭的过深/过慢要修正）。**例外：低权重（w 小，如 <0.4）且低深度、低频（fF0Vbr<4.5Hz）的颤音不重要 → 不要修改也不要 drop，保持原值**。只输出 JSON：{"rows":[{"index":原index,"dF0Vbr":修正值,"fF0Vbr":修正值,"tF0VbrStart":值,"tF0VbrLeft":值,"tF0VbrRight":值}]}，不要丢 index；要剔除的行把 index 写到 "drop":[index,…]。可用： '+JSON.stringify(rows.map(r=>({index:r.index,w:r.w,dF0Vbr:Math.round(r.dF0Vbr*1000)/1000,fF0Vbr:Math.round(r.fF0Vbr*100)/100,tF0VbrStart:r.tF0VbrStart,tF0VbrLeft:r.tF0VbrLeft,tF0VbrRight:r.tF0VbrRight})))
  const r = await fetch(base + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0 }), signal: AbortSignal.timeout(60000) })
  if (!r.ok) throw new Error('llm http ' + r.status)
  const j = await r.json(); const text = (j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || ''
  const m = text.match(/\{[\s\S]*\}/); if (!m) throw new Error('llm no json')
  const o = JSON.parse(m[0]); const drop = new Set((o.drop || []).map(Number)); let changed = 0
  const fixed = (o.rows || []).map(x => ({ ...x, index: Number(x.index) }))
  for (let i = rows.length - 1; i >= 0; i--) {
    const rr = rows[i]; const f = fixed.find(x => x.index === rr.index)
    if (drop.has(rr.index)) { rows.splice(i, 1); changed++; continue }
    if (f) { for (const k of ['dF0Vbr','fF0Vbr','tF0VbrStart','tF0VbrLeft','tF0VbrRight']) if (typeof f[k] === 'number' && Number.isFinite(f[k]) && f[k] !== rr[k]) { rr[k] = f[k]; changed++ } }
  }
  return { checked: rows.length, changed, model }
}

module.exports = { compute, buildScore, DEFAULT_VOICE, llmVetVibratoRows }
