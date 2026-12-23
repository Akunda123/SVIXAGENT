// htdemucs_ft drums specialist — ONNX node run (port of infer.py from StemSplitio/htdemucs-ft-drums-onnx, MIT)
//   input: stereo float32 @44.1k; model input "mix" [1,2,343980] → "stems" [1,4,2,N]; only stem 0 (drums) is meaningful
//   chunk 343980 (7.8 s), stride = N - N/4 (25% overlap), window = linear fades over first/last 25% (flat middle), out/weight
import { mkdirSync, existsSync } from 'node:fs'
import { join, dirname, basename, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import ort from 'onnxruntime-node'
import { readWav, writeWav } from './mdx-separate.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
function modelFile() {
  const opt = process.env.AKDAGENT_OPTIONAL_MODELS_DIR
  if (opt) { const p = join(opt, 'htdemucs-drums', 'htdemucs_ft_drums.onnx'); if (existsSync(p)) return p }
  return join(__dirname, '..', '..', 'models', 'drums', 'htdemucs_ft_drums.onnx')
}
const SR = 44100, N = 343980, CH = 2

function makeWindow() {
  const w = new Float32Array(N).fill(1); const tr = Math.floor(N / 4)
  for (let i = 0; i < tr; i++) { const v = i / tr; w[i] = v; w[N - 1 - i] = v }
  return w
}

export async function separateDrums(inputWav, outDir) {
  const w = readWav(inputWav)
  if (w.sr !== SR) throw new Error(`unexpected sample rate ${w.sr} (need 44100; convert first)`)
  const L = w.channelData[0], R = w.channelData[1] || w.channelData[0]
  const total = w.n
  const out = outDir || join(dirname(inputWav), basename(inputWav, extname(inputWav)) + '_drums')
  mkdirSync(out, { recursive: true })
  const sess = await ort.InferenceSession.create(modelFile(), { executionProviders: ['cpu'] })
  const win = makeWindow(); const stride = N - Math.floor(N / 4)
  const outL = new Float32Array(total), outR = new Float32Array(total), weight = new Float32Array(total)
  const nChunks = Math.max(1, Math.ceil((total + stride - 1) / stride))
  for (let ci = 0; ci < nChunks; ci++) {
    const start = ci * stride, end = Math.min(start + N, total), len = end - start
    const x = new Float32Array(2 * N)
    for (let i = 0; i < len; i++) { x[i] = L[start + i]; x[N + i] = R[start + i] }
    const t = new ort.Tensor('float32', x, [1, 2, N])
    const res = await sess.run({ mix: t })
    const d = res.stems.data, base = 0   // stem 0 = drums → offset 0; layout [1,4,2,N]
    for (let i = 0; i < len; i++) { const wt = win[i]; outL[start + i] += d[base + i] * wt; outR[start + i] += d[base + N + i] * wt; weight[start + i] += wt }
    process.stderr.write(`  drums chunk ${ci + 1}/${nChunks}\n`)
  }
  for (let i = 0; i < total; i++) { const wt = Math.max(weight[i], 1e-8); outL[i] /= wt; outR[i] /= wt }
  const drumsPath = join(out, 'drums.wav'); writeWav(drumsPath, SR, [outL, outR])
  return { drums: drumsPath, seconds: Math.round(total / SR * 10) / 10, chunks: nChunks }
}
