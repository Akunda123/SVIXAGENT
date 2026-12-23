// Mel-Band RoFormer (musetric ONNX "core") host-side pipeline — Node port.
//   STFT: n_fft=2048, hop=441, hann, center=True (reflect), 44.1k stereo
//   input  stft_repr [1, 2050(=2ch*1025 bins), T=1100, 2(re/im)] float32 → masks same shape
//   mask = stft * mask; iSTFT (window*WOLA, /sum w²); vocal = out; accompaniment = mix − vocal
import { mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import ort from 'onnxruntime-node'
import { readWav, writeWav } from './mdx-separate.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MDIR = join(__dirname, '..', '..', 'models', 'roformer')
const NFFT = 2048, HOP = 441, NB = NFFT / 2 + 1, TCH = 1100, SR = 44100
export const ROFORMER_MODELS = {
  'mel-roformer-syhft': 'syhft_core_t1100.onnx',
  'mel-roformer-duality': 'duality_core_t1100.onnx',
  'mel-roformer-duality-student': 'duality_student_core_t1100.onnx',
}

const W = new Float64Array(NFFT); for (let i = 0; i < NFFT; i++) W[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / NFFT))

function fft(re, im, inv) {
  const n = re.length
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t } }
  for (let len = 2; len <= n; len <<= 1) { const ang = 2 * Math.PI / len * (inv ? 1 : -1); const wr = Math.cos(ang), wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0
      for (let j = 0; j < len / 2; j++) { const ur = re[i + j], ui = im[i + j]; const vr = re[i + j + len / 2] * cr - im[i + j + len / 2] * ci, vi = re[i + j + len / 2] * ci + im[i + j + len / 2] * cr
        re[i + j] = ur + vr; im[i + j] = ui + vi; re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi
        const ncr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = ncr } } }
  if (inv) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n }
}

function reflect(i, len) { if (i < 0) i = -i; if (i >= len) i = 2 * len - 2 - i; return i < 0 ? 0 : i >= len ? len - 1 : i }

export async function roformerSeparate(inputWav, outDir, modelKey) {
  const mf = ROFORMER_MODELS[modelKey]; if (!mf) throw new Error('unknown roformer model ' + modelKey)
  const w = readWav(inputWav); if (w.sr !== SR) throw new Error('need 44.1k wav, got ' + w.sr)
  const L = w.channelData[0], R = w.channelData[1] || w.channelData[0], n = w.n
  const T = 1 + Math.floor(n / HOP)
  const out = outDir; mkdirSync(out, { recursive: true })
  const _opt = process.env.AKDAGENT_OPTIONAL_MODELS_DIR
  const _optFile = _opt ? join(_opt, modelKey, mf) : ''
  const _mp = (_optFile && existsSync(_optFile)) ? _optFile : join(MDIR, mf)
  const sess = await ort.InferenceSession.create(_mp, { executionProviders: ['cpu'] })
  const reL = new Float32Array(T * NB), imL = new Float32Array(T * NB), reR = new Float32Array(T * NB), imR = new Float32Array(T * NB)
  const fr = new Float64Array(NFFT), fi = new Float64Array(NFFT)
  for (let t = 0; t < T; t++) { const base = t * HOP - (NFFT >> 1)
    for (const [sig, re, im] of [[L, reL, imL], [R, reR, imR]]) { for (let i = 0; i < NFFT; i++) { fr[i] = sig[reflect(base + i, n)] * W[i]; fi[i] = 0 }
      fft(fr, fi, false); for (let f = 0; f < NB; f++) { re[t * NB + f] = fr[f]; im[t * NB + f] = fi[f] } } }
  const mreL = new Float32Array(T * NB), mimL = new Float32Array(T * NB), mreR = new Float32Array(T * NB), mimR = new Float32Array(T * NB)
  for (let t0 = 0; t0 < T; t0 += TCH) {
    const x = new Float32Array(2050 * TCH * 2)
    for (let ch = 0; ch < 2; ch++) { const re = ch ? reR : reL, im = ch ? imR : imL
      for (let f = 0; f < NB; f++) { const d1 = ch * NB + f
        for (let t = 0; t < TCH; t++) { const tt = t0 + t; const o = (d1 * TCH + t) * 2; if (tt < T) { x[o] = re[tt * NB + f]; x[o + 1] = im[tt * NB + f] } } } }
    const r = await sess.run({ stft_repr: new ort.Tensor('float32', x, [1, 2050, TCH, 2]) })
    const m = r.masks.data
    for (let ch = 0; ch < 2; ch++) { const re = ch ? reR : reL, im = ch ? imR : imL, mr = ch ? mreR : mreL, mi = ch ? mimR : mimL
      for (let f = 0; f < NB; f++) { const d1 = ch * NB + f
        for (let t = 0; t < TCH; t++) { const tt = t0 + t; if (tt >= T) break; const o = (d1 * TCH + t) * 2; const a = re[tt * NB + f], b = im[tt * NB + f], c = m[o], d = m[o + 1]
          mr[tt * NB + f] = a * c - b * d; mi[tt * NB + f] = a * d + b * c } } }
    process.stderr.write(`  roformer chunk ${Math.floor(t0 / TCH) + 1}/${Math.ceil(T / TCH)} (frames ${t0}..${Math.min(T, t0 + TCH)})\n`)
  }
  // iSTFT per channel with window*WOLA and divide by sum w²
  const den = new Float64Array(n)
  const outL = new Float32Array(n), outR = new Float32Array(n)
  const tre = new Float64Array(NFFT), tim = new Float64Array(NFFT)
  for (let t = 0; t < T; t++) { const base = t * HOP - (NFFT >> 1)
    const chans = [[mreL, mimL, outL], [mreR, mimR, outR]]
    for (const [re, im, o] of chans) { for (let k = 0; k < NFFT; k++) { if (k < NB) { tre[k] = re[t * NB + k]; tim[k] = im[t * NB + k] } else { tre[k] = re[t * NB + (NFFT - k)]; tim[k] = -im[t * NB + (NFFT - k)] } }
      fft(tre, tim, true)
      for (let i = 0; i < NFFT; i++) { const idx = base + i; if (idx >= 0 && idx < n) o[idx] += tre[i] * W[i] } }
    for (let i = 0; i < NFFT; i++) { const idx = base + i; if (idx >= 0 && idx < n) den[idx] += W[i] * W[i] } }
  for (let i = 0; i < n; i++) { const d = den[i] > 1e-8 ? den[i] : 1; outL[i] /= d; outR[i] /= d }
  const vocPath = join(out, 'vocal.wav'), accPath = join(out, 'accompaniment.wav')
  writeWav(vocPath, SR, [outL, outR])
  const aL = new Float32Array(n), aR = new Float32Array(n); for (let i = 0; i < n; i++) { aL[i] = L[i] - outL[i]; aR[i] = R[i] - outR[i] }
  writeWav(accPath, SR, [aL, aR])
  return { vocal: vocPath, accompaniment: accPath, seconds: Math.round(n / SR * 10) / 10, chunks: Math.ceil(T / TCH), model: modelKey, frames: T }
}
