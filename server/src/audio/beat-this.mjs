// Beat This! beat/downbeat tracking — Node port of danigb/beat-this-rs (ONNX: mel_spectrogram.onnx → beat_this.onnx)
//   22050 Hz mono → mel front-end onnx (audio_pcm → mel_spectrogram [1,T,128], hop 441 = 50 fps)
//   beat_this.onnx(spectrogram) → beat, downbeat logits; chunk 1500 frames, border 6, stride 1488, keep_first (run reversed)
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ort from 'onnxruntime-node'
import { readWav } from './mdx-separate.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DIR = join(__dirname, '..', '..', 'models', 'beat')
const SR = 22050, HOP = 441, CHUNK = 1500, BORDER = 6, STRIDE = CHUNK - 2 * BORDER

function mono22k(chs, sr) {
  const n = chs[0].length; const m = new Float32Array(n); for (let c = 0; c < chs.length; c++) for (let i = 0; i < n; i++) m[i] += chs[c][i] / chs.length
  if (sr === SR) return m
  const outLen = Math.max(1, Math.round(n * SR / sr)); const out = new Float32Array(outLen); const r = sr / SR
  for (let i = 0; i < outLen; i++) { const x = i * r, i0 = Math.floor(x), i1 = Math.min(n - 1, i0 + 1), f = x - i0; out[i] = m[i0] * (1 - f) + m[i1] * f }
  return out
}

export async function beatThis(inputWav, opts = {}) {
  const thr = opts.threshold ?? 0.5
  const w = readWav(inputWav); const pcm = mono22k(w.channelData, w.sr)
  const melS = await ort.InferenceSession.create(join(DIR, 'mel_spectrogram.onnx'), { executionProviders: ['cpu'] })
  const mr = await melS.run({ audio_pcm: new ort.Tensor('float32', pcm, [1, pcm.length]) })
  const mel = mr.mel_spectrogram; const T = mel.dims[1]
  const _bopt = process.env.AKDAGENT_OPTIONAL_MODELS_DIR
  const _bf = _bopt ? join(_bopt, 'beat', 'beat_this.onnx') : ''
  const beatS = await ort.InferenceSession.create((_bf && existsSync(_bf)) ? _bf : join(DIR, 'beat_this.onnx'), { executionProviders: ['cpu'] })
  const beat = new Float32Array(T).fill(-1000), down = new Float32Array(T).fill(-1000)
  const starts = []; for (let s = 0; s < T; s += STRIDE) starts.push(s)
  for (let k = starts.length - 1; k >= 0; k--) {
    const s = starts[k]; const chunk = new Float32Array(CHUNK * 128)
    for (let i = 0; i < CHUNK; i++) { const ti = s + i; if (ti < T) chunk.set(mel.data.subarray(ti * 128, ti * 128 + 128), i * 128) }
    const r = await beatS.run({ spectrogram: new ort.Tensor('float32', chunk, [1, CHUNK, 128]) })
    const bl = r.beat.data, dl = r.downbeat.data
    for (let i = 0; i < CHUNK; i++) { const ti = s + i; if (ti >= T) break; if ((k === starts.length - 1 ? i : i >= BORDER) && i < CHUNK - BORDER) { beat[ti] = bl[i]; down[ti] = dl[i] } }
  }
  const sig = (x) => 1 / (1 + Math.exp(-x))
  const prob = beat.map ? null : null
  const bp = Array.from(beat, sig); const dp = Array.from(down, sig)
  const peaks = []; for (let i = 1; i < T - 1; i++) if (bp[i] >= thr && bp[i] >= bp[i - 1] && bp[i] > bp[i + 1]) { const t = i * HOP / SR; if (!peaks.length || t - peaks[peaks.length - 1].t > 0.15) peaks.push({ t: Math.round(t * 1000) / 1000, p: Math.round(bp[i] * 100) / 100 }) }
  const beats = peaks.map(p => p.t)
  let bpm = null
  if (beats.length >= 4) { const d = []; for (let i = 1; i < beats.length; i++) d.push(beats[i] - beats[i - 1]); d.sort((a, b) => a - b); bpm = Math.round((60 / d[Math.floor(d.length / 2)]) * 10) / 10 }
  const downbeats = []; for (let i = 1; i < T - 1; i++) if (dp[i] >= thr && dp[i] > dp[i - 1] && dp[i] >= dp[i + 1]) downbeats.push(Math.round(i * HOP / SR * 1000) / 1000)
  return { bpm, beats, count: beats.length, downbeats: downbeats.slice(0, 200), durationSec: Math.round(pcm.length / SR * 10) / 10, frames: T }
}
