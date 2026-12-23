/**
 * ChordMini ChordNet（chordnet.onnx，170 类大词表和弦识别，MIT）
 * —— 音频 → 和弦段（带起止秒）。离线、CPU onnxruntime，不需要 Python。
 *
 * ⚠️ 这个模型只有**分类器**：输入是 log-CQT 特征窗 [16, 108, 144]，不是音频。
 *    特征必须按随模型的 `cqt-plan.bin`（librosa 0.11.0 生成的递归 CQT 计划）来算。
 *    我们在 CPU 上重实现了 musetric/cqt 的算法（用同一份 plan 的系数/偏移）：
 *      ① 22050 Hz 单声道（立体声 (L+R)/2 算术平均；README 特别提醒 ffmpeg 的能量保持下混会让特征 +0.2 偏移）
 *      ② 半带 FIR 降采样（tap 255 / delay 127 / gain √2 / 对称 halfCoefficients）
 *      ③ 每个 octave：以 frameIndex*hopLength 为中心取 512 点窗（越界补 0）→ FFT → 用 plan 的稀疏系数投影 → magnitude → ln(mag+1e-6)
 *      ④ 帧数 = min over octaves(1 + floor(octaveSamples / hopLength))；帧步长 frameDuration = 2048/22050 ≈ 0.09288 s
 *      ⑤ 按 16 windows × 108 帧喂模型 → logits [16,108,170]；窗口内 ±4 帧平滑后 argmax（窗口之间不互相平滑）
 *      ⑥ 连续同类帧合成和弦段（start/end 秒）
 *
 * 模型文件在 `server/models/chordnet/`：chordnet.onnx 16.3 MB + cqt-plan.bin 24 KB + config.json（170 类词表）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import { readMonoFromWav } from "./analyze.js";

const MODEL_DIR = resolve(fileURLToPath(new URL("../../models/chordnet/", import.meta.url)));
const FFT_SIZE = 512;
const SEQ_LEN = 108;
const WINDOWS_PER_RUN = 16;
const CHORD_COUNT = 170;
const CQT_SR = 22050;
const SMOOTH_RADIUS = 4; // kernel 9

export interface ChordNetConfig {
  modelType?: string;
  seqLen: number;
  sampleRate: number;
  hopLength: number;
  frameDuration: number;
  fmin: number;
  nBins: number;
  binsPerOctave: number;
  smoothingKernel: number;
  numChords: number;
  chordVocab: string[];
}

interface CqtOctave {
  index: number;
  sampleRate: number;
  hopLength: number;
  fftSize: number;
  binStart: number;
  binCount: number;
}

interface CqtPlan {
  config: { sampleRate: number; hopLength: number; fmin: number; nBins: number; binsPerOctave: number; output: string };
  earlyDownsampleCount: number;
  octaves: CqtOctave[];
  rowOffsets: Uint32Array;
  fftBins: Uint32Array;
  coefficients: Float32Array;
  binLengths: Float32Array;
  halfCoefficients: Float32Array;
  tapCount: number;
  delay: number;
  gain: number;
}

/** 解 cqt-plan.bin（格式见 musetric/cqt planDecode.es.ts） */
export function decodeCqtPlan(buf: Uint8Array): CqtPlan {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u32 = (o: number) => dv.getUint32(o, true);
  const f32 = (o: number) => dv.getFloat32(o, true);
  const f64 = (o: number) => dv.getFloat64(o, true);
  if (u32(0) !== 0x5451434d) throw new Error("cqt-plan.bin 魔数不对（期望 MCQT）");
  const payloadStart = 128;
  const payloadSize = u32(60);
  if (payloadStart + payloadSize !== buf.byteLength) throw new Error("cqt-plan.bin payload 大小不对");
  const nBins = u32(28);
  const octaveCount = u32(48);
  const tapCount = u32(52);
  const coefficientCount = u32(56);
  const octavesOffset = u32(72);
  const rowOffsetsOffset = u32(76);
  const fftBinsOffset = u32(80);
  const coefficientsOffset = u32(84);
  const binLengthsOffset = u32(88);
  const downsampleOffset = u32(92);

  const octaves: CqtOctave[] = [];
  for (let i = 0; i < octaveCount; i++) {
    const b = octavesOffset + i * 32;
    octaves.push({
      index: u32(b),
      sampleRate: f64(b + 4),
      hopLength: u32(b + 12),
      fftSize: u32(b + 16),
      binStart: u32(b + 20),
      binCount: u32(b + 24),
    });
  }
  const rowOffsets = new Uint32Array(nBins + 1);
  for (let i = 0; i < nBins + 1; i++) rowOffsets[i] = u32(rowOffsetsOffset + i * 4);
  const fftBins = new Uint32Array(coefficientCount);
  for (let i = 0; i < coefficientCount; i++) fftBins[i] = u32(fftBinsOffset + i * 4);
  const coefficients = new Float32Array(coefficientCount * 2);
  for (let i = 0; i < coefficientCount * 2; i++) coefficients[i] = f32(coefficientsOffset + i * 4);
  const binLengths = new Float32Array(nBins);
  for (let i = 0; i < nBins; i++) binLengths[i] = f32(binLengthsOffset + i * 4);
  const halfCount = (tapCount + 1) / 2;
  const halfCoefficients = new Float32Array(halfCount);
  for (let i = 0; i < halfCount; i++) halfCoefficients[i] = f32(downsampleOffset + i * 4);

  return {
    config: {
      sampleRate: f64(16),
      hopLength: u32(24),
      fmin: f64(40),
      nBins,
      binsPerOctave: u32(32),
      output: u32(12) === 0 ? "magnitude" : "logMagnitude",
    },
    earlyDownsampleCount: u32(36),
    octaves,
    rowOffsets,
    fftBins,
    coefficients,
    binLengths,
    halfCoefficients,
    tapCount,
    delay: (tapCount - 1) / 2,
    gain: Math.SQRT2,
  };
}

/** 半带 FIR 降采样（同 musetric downsample.wgsl）：out[i] = gain * Σ_tap in[2i + tap - delay] * half[|tap-delay|] */
export function downsampleHalf(input: Float32Array, plan: Pick<CqtPlan, "halfCoefficients" | "tapCount" | "delay" | "gain">): Float32Array {
  const outLen = Math.ceil(input.length / 2);
  const out = new Float32Array(outLen);
  const { halfCoefficients, tapCount, delay, gain } = plan;
  for (let i = 0; i < outLen; i++) {
    const center = i * 2;
    let v = 0;
    for (let tap = 0; tap < tapCount; tap++) {
      const src = center + tap - delay;
      if (src < 0 || src >= input.length) continue;
      v += input[src] * halfCoefficients[Math.abs(tap - delay)];
    }
    out[i] = v * gain;
  }
  return out;
}

function resampleLinear(input: Float32Array, fromSr: number, toSr: number): Float32Array {
  if (fromSr === toSr) return input;
  const n = Math.floor((input.length * toSr) / fromSr);
  const out = new Float32Array(n);
  const ratio = fromSr / toSr;
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const i0 = Math.min(input.length - 1, Math.floor(pos));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

/** 原地 radix-2 FFT（正变换，无归一化；与 librosa/scipy 同一约定） */
function fftInPlace(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uRe = re[i + k], uIm = im[i + k];
        const xRe = re[i + k + half], xIm = im[i + k + half];
        const vRe = xRe * curRe - xIm * curIm;
        const vIm = xRe * curIm + xIm * curRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
        const nRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nRe;
      }
    }
  }
}

/** 22050 Hz 单声道 → log-CQT 特征 [frameCount, nBins]（帧数算法同 getCqtFrameCount） */
export function computeCqtFeatures(samples: Float32Array, plan: CqtPlan): { features: Float32Array; frameCount: number } {
  const nBins = plan.config.nBins;
  const levelCount = plan.earlyDownsampleCount + plan.octaves.length - 1;
  const levels: Float32Array[] = [];
  let cur = samples;
  for (let l = 0; l < levelCount; l++) {
    cur = downsampleHalf(cur, plan);
    levels.push(cur);
  }
  const octaveSamples = (index: number): Float32Array => {
    const lv = plan.earlyDownsampleCount + index - 1;
    if (lv < 0 || lv >= levels.length) throw new Error(`cqt-plan 层级越界：octave ${index} → level ${lv}`);
    return levels[lv];
  };
  let frameCount = Infinity;
  for (const oct of plan.octaves) {
    const n = octaveSamples(oct.index).length;
    frameCount = Math.min(frameCount, 1 + Math.floor(n / oct.hopLength));
  }
  if (!Number.isFinite(frameCount) || frameCount <= 0) throw new Error("CQT 帧数为 0（音频太短）");

  const features = new Float32Array(frameCount * nBins);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const half = FFT_SIZE / 2;
  for (const oct of plan.octaves) {
    const src = octaveSamples(oct.index);
    for (let f = 0; f < frameCount; f++) {
      const base = f * oct.hopLength - half;
      for (let k = 0; k < FFT_SIZE; k++) {
        const idx = base + k;
        re[k] = idx >= 0 && idx < src.length ? src[idx] : 0;
        im[k] = 0;
      }
      fftInPlace(re, im);
      for (let g = oct.binStart; g < oct.binStart + oct.binCount; g++) {
        let sumRe = 0;
        let sumIm = 0;
        const c0 = plan.rowOffsets[g];
        const c1 = plan.rowOffsets[g + 1];
        for (let c = c0; c < c1; c++) {
          const bin = plan.fftBins[c];
          const cr = plan.coefficients[c * 2];
          const ci = plan.coefficients[c * 2 + 1];
          const sr = re[bin];
          const si = im[bin];
          sumRe += cr * sr - ci * si;
          sumIm += cr * si + ci * sr;
        }
        const mag = Math.sqrt(sumRe * sumRe + sumIm * sumIm);
        features[f * nBins + g] = plan.config.output === "logMagnitude" ? Math.log(mag + 1e-6) : mag;
      }
    }
  }
  return { features, frameCount };
}

interface CqtLoaded {
  session: ort.InferenceSession;
  cfg: ChordNetConfig;
  plan: CqtPlan;
}

let loadedPromise: Promise<CqtLoaded> | null = null;

async function loadModel(): Promise<CqtLoaded> {
  if (!loadedPromise) {
    loadedPromise = (async () => {
      for (const f of ["chordnet.onnx", "cqt-plan.bin", "config.json"]) {
        if (!existsSync(join(MODEL_DIR, f))) {
          throw new Error(`ChordNet 模型缺文件：${join(MODEL_DIR, f)}（应包含 chordnet.onnx / cqt-plan.bin / config.json）`);
        }
      }
      const session = await ort.InferenceSession.create(join(MODEL_DIR, "chordnet.onnx"), {
        executionProviders: ["cpu"],
        intraOpNumThreads: 4,
      });
      const cfg = JSON.parse(readFileSync(join(MODEL_DIR, "config.json"), "utf8")) as ChordNetConfig;
      const plan = decodeCqtPlan(new Uint8Array(readFileSync(join(MODEL_DIR, "cqt-plan.bin"))));
      return { session, cfg, plan };
    })().catch((e) => {
      loadedPromise = null;
      throw e;
    });
  }
  return loadedPromise;
}

export interface ChordNetSegment {
  start: number;
  end: number;
  chord: string;
  root: string;
  quality?: string;
}

export interface ChordNetResult {
  engine: "chordnet";
  segments: ChordNetSegment[];
  frameDuration: number;
  frameCount: number;
  sampleRate: number;
  timing: { cqtMs: number; modelMs: number; argmaxMs: number };
}

export interface ChordNetOptions {
  startSec?: number;
  endSec?: number;
}

const round3 = (v: number): number => Math.round(v * 1000) / 1000;

function splitLabel(label: string): { root: string; quality?: string } {
  if (label === "N" || label === "X") return { root: label };
  const i = label.indexOf(":");
  if (i >= 0) return { root: label.slice(0, i), quality: label.slice(i + 1) };
  return { root: label, quality: "maj" };
}

export async function analyzeChordNet(inputPath: string, opts: ChordNetOptions = {}): Promise<ChordNetResult> {
  const input = resolve(inputPath);
  if (!existsSync(input)) throw new Error(`input file not found: ${input}`);
  const { signal, sr } = readMonoFromWav(input, opts.startSec ?? 0, opts.endSec);
  if (signal.length < 2048) throw new Error("audio too short");

  const { session, cfg, plan } = await loadModel();

  // 输入重采样到 22050：44.1k 用 plan 的半带 FIR（正好 2:1）；其它线性。
  // ⚠️ 这里用 gain=1（振幅保持）而不是 plan.downsample.gain=√2 ——
  //    √2 是 CQT **内部**逐 octave 降采样用的（内部那套我们已核对与 librosa 峰值一致）；
  //    音频输入应当像 librosa.load(sr=22050) 一样保持振幅，否则每个特征会整体 +ln(√2)=+0.347，
  //    正是 ChordMini README 警告的那种会让判决翻转的偏移。
  let mono: Float32Array;
  if (sr === CQT_SR) mono = signal;
  else if (sr === 44100) mono = downsampleHalf(signal, { ...plan, gain: 1 });
  else mono = resampleLinear(signal, sr, CQT_SR);

  const t0 = Date.now();
  const { features, frameCount } = computeCqtFeatures(mono, plan);
  const t1 = Date.now();

  const windowCount = Math.ceil(frameCount / SEQ_LEN);
  const runCount = Math.ceil(windowCount / WINDOWS_PER_RUN);
  const paddedWindowCount = runCount * WINDOWS_PER_RUN;
  const nBins = plan.config.nBins;
  const runFrames = WINDOWS_PER_RUN * SEQ_LEN;

  const logitsAll = new Float32Array(frameCount * CHORD_COUNT);
  for (let run = 0; run < runCount; run++) {
    const inputBuf = new Float32Array(WINDOWS_PER_RUN * SEQ_LEN * nBins);
    const frameStart = run * runFrames;
    const frameEnd = Math.min(frameCount, frameStart + runFrames);
    inputBuf.set(features.subarray(frameStart * nBins, frameEnd * nBins), 0);
    const out = await session.run({
      features: new ort.Tensor("float32", inputBuf, [WINDOWS_PER_RUN, SEQ_LEN, nBins]),
    });
    const logits = out.logits as ort.Tensor;
    const data = logits.data as Float32Array;
    const nLocal = frameEnd - frameStart;
    // 只取本 run 真实帧的 logits；[16,108,170] 展平后前 nLocal 帧正好是连续的
    logitsAll.set(data.subarray(0, nLocal * CHORD_COUNT), frameStart * CHORD_COUNT);
  }
  const t2 = Date.now();

  // 窗口内 ±SMOOTH_RADIUS 帧平滑 → argmax（跨窗口不互相平滑）
  const indices = new Int16Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    const windowIndex = Math.floor(f / SEQ_LEN);
    const localFrame = f % SEQ_LEN;
    let best = 0;
    let bestValue = -Infinity;
    for (let c = 0; c < CHORD_COUNT; c++) {
      let total = 0;
      for (let off = -SMOOTH_RADIUS; off <= SMOOTH_RADIUS; off++) {
        const nb = localFrame + off;
        if (nb < 0 || nb >= SEQ_LEN) continue;
        total += logitsAll[(windowIndex * SEQ_LEN + nb) * CHORD_COUNT + c];
      }
      if (total > bestValue) {
        bestValue = total;
        best = c;
      }
    }
    indices[f] = best;
  }
  const t3 = Date.now();

  const frameDuration = cfg.frameDuration || cfg.hopLength / cfg.sampleRate || 2048 / 22050;
  const vocab = cfg.chordVocab ?? [];
  const segments: ChordNetSegment[] = [];
  if (frameCount > 0) {
    let prev = indices[0];
    let start = 0;
    for (let i = 1; i < frameCount; i++) {
      if (indices[i] !== prev) {
        const label = vocab[prev] ?? "?";
        const { root, quality } = splitLabel(label);
        segments.push({ start: round3(start * frameDuration), end: round3(i * frameDuration), chord: label, root, quality });
        start = i;
        prev = indices[i];
      }
    }
    const label = vocab[prev] ?? "?";
    const { root, quality } = splitLabel(label);
    segments.push({ start: round3(start * frameDuration), end: round3(frameCount * frameDuration), chord: label, root, quality });
  }

  return {
    engine: "chordnet",
    segments,
    frameDuration: round3(frameDuration),
    frameCount,
    sampleRate: CQT_SR,
    timing: { cqtMs: t1 - t0, modelMs: t2 - t1, argmaxMs: t3 - t2 },
  };
}
