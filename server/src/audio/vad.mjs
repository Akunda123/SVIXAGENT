// Silero VAD (v5 ONNX) — speech / singing activity detection in pure Node.
//   model: models/vad/silero_vad.onnx · inputs input[1,512], state[2,1,128], sr(int64=16000) → output[1,1] prob, stateN
//   window 512 samples @16k (32 ms); state carried window to window; threshold 0.5, minSpeech 50ms, minSilence 100ms, pad 30ms.
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ort from 'onnxruntime-node'
import { readWav } from './mdx-separate.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MODEL = join(__dirname, '..', '..', 'models', 'vad', 'silero_vad.onnx')
const SR = 16000, WIN = 512

function resampleMono(chs, sr) {
  const n = chs[0].length
  const m = new Float32Array(n); for (let c = 0; c < chs.length; c++) for (let i = 0; i < n; i++) m[i] += chs[c][i] / chs.length
  if (sr === SR) return m
  const outLen = Math.max(1, Math.round(n * SR / sr)); const out = new Float32Array(outLen); const ratio = sr / SR
  for (let i = 0; i < outLen; i++) { const x = i * ratio, i0 = Math.floor(x), i1 = Math.min(n - 1, i0 + 1), f = x - i0; out[i] = m[i0] * (1 - f) + m[i1] * f }
  return out
}

export async function vadSegments(inputWav, opts = {}) {
  const threshold = opts.threshold ?? 0.5, minSpeech = (opts.minSpeechMs ?? 50) / 1000, minSilence = (opts.minSilenceMs ?? 100) / 1000, pad = (opts.padMs ?? 30) / 1000
  const w = readWav(inputWav); const sig = resampleMono(w.channelData, w.sr); const duration = sig.length / SR
  const sess = await ort.InferenceSession.create(MODEL, { executionProviders: ['cpu'] })
  let state = new Float32Array(2 * 1 * 128)
  const probs = []
  for (let off = 0; off + WIN <= sig.length; off += WIN) {
    const inp = sig.subarray(off, off + WIN)
    const r = await sess.run({ input: new ort.Tensor('float32', inp, [1, WIN]), state: new ort.Tensor('float32', state, [2, 1, 128]), sr: new ort.Tensor('int64', BigInt64Array.from([BigInt(SR)]), []) })
    probs.push(r.output.data[0]); state = r.stateN.data
  }
  // segmentation: merge gaps < minSilence, drop < minSpeech, pad ends
  const segs = []; let st = -1, lastVoice = -1
  for (let i = 0; i < probs.length; i++) { const v = probs[i] >= threshold; const t = i * WIN / SR, te = (i + 1) * WIN / SR
    if (v) { if (st < 0) st = t; lastVoice = te }
    else if (st >= 0 && t - lastVoice >= minSilence) { if (lastVoice - st >= minSpeech) segs.push([Math.max(0, st - pad), Math.min(duration, lastVoice + pad)]); st = -1 }
  }
  if (st >= 0 && lastVoice - st >= minSpeech) segs.push([Math.max(0, st - pad), Math.min(duration, lastVoice + pad)])
  return { durationSec: Math.round(duration * 100) / 100, segments: segs.map(([s, e]) => ({ startSec: Math.round(s * 1000) / 1000, endSec: Math.round(e * 1000) / 1000 })), windows: probs.length, threshold, maxProb: probs.length ? Math.round(Math.max(...probs) * 1000) / 1000 : 0 }
}
