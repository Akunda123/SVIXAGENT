/**
 * RMVPE（RVC 的 RMVPE，Scicom-intl/rmvpe-onnx 导出，MIT）
 * —— 人声 **F0（逐帧音高）→ 音符**，比 CREPE 在带伴奏/脏人声上更稳。
 *
 * 模型：`rmvpe.onnx`（177 MB；**前端在模型里**，喂 16 kHz mono 波形即可）。
 *   - 输入 `audio` float32 [1, N]（16 kHz mono）
 *   - 输出 `salience` float32 [1, T, 360]，T = N // 160 + 1（每 10 ms 一帧，第 i 帧中心 = i×10ms）
 * 解码照 Scicom-intl 的 `pitch_onnx.py`：
 *   - 峰值 bin 附近 ±4 个 bin 做 salience 加权平均，cents 网格 = 1997.3794084376191 + 20×i
 *   - f0 = 10 × 2^(cents/1200)；置信度 = 该帧 salience 最大值
 *   - 声发音阈值（默认 0.35，对 PTDB-TUG 调过；RVC 上游默认 0.03 会多判很多清音）
 * 再把逐帧 f0 聚合成音符（同 CREPE 的聚合思路：同音 ±1 半音、允许 60ms 以内空隙、最短 50ms）。
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import { readMonoFromWav } from "./analyze.js";

const SR = 16000;
const HOP = 160;

function modelFile(): string {
  const opt = process.env.AKDAGENT_OPTIONAL_MODELS_DIR;
  if (opt) {
    const p = join(opt, "rmvpe", "rmvpe.onnx");
    if (existsSync(p)) return p;
  }
  return resolve(fileURLToPath(new URL("../../models/rmvpe/rmvpe.onnx", import.meta.url)));
}

export interface RmvpeOptions {
  /** 声发音阈值（默认 0.35） */
  voicingThreshold?: number;
  startSec?: number;
  endSec?: number;
}

export interface RmvpeNote {
  midi: number;
  onsetSec: number;
  durationSec: number;
  confidence: number;
  freqHz: number;
}

export interface RmvpeResult {
  engine: "rmvpe";
  notes: RmvpeNote[];
  frameCount: number;
  durationSec: number;
  sampleRate: number;
  params: { voicingThreshold: number };
}

let sessionPromise: Promise<ort.InferenceSession> | null = null;

async function getSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const f = modelFile();
      if (!existsSync(f)) {
        throw new Error(`RMVPE 模型缺失：${f}（rmvpe.onnx 可从 Scicom-intl/rmvpe-onnx 下载，放到 server/models/rmvpe/rmvpe.onnx，或在客户端「可选下载」页下载）`);
      }
      return ort.InferenceSession.create(f, { executionProviders: ["cpu"], intraOpNumThreads: 4 });
    })().catch((e) => {
      sessionPromise = null;
      throw e;
    });
  }
  return sessionPromise;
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

const binCents = (i: number): number => 1997.3794084376191 + 20 * i;

const round2 = (v: number): number => Math.round(v * 100) / 100;

export async function extractNotesRmvpe(inputPath: string, opts: RmvpeOptions = {}): Promise<RmvpeResult> {
  const input = resolve(inputPath);
  if (!existsSync(input)) throw new Error(`input file not found: ${input}`);
  const session = await getSession();
  const { signal, sr } = readMonoFromWav(input, opts.startSec ?? 0, opts.endSec);
  if (signal.length === 0) throw new Error("empty audio");
  const mono = resampleLinear(signal, sr, SR);
  if (mono.length < HOP) throw new Error("audio too short");

  const threshold = opts.voicingThreshold ?? 0.35;
  const out = await session.run({ audio: new ort.Tensor("float32", mono, [1, mono.length]) });
  const salT = out.salience as ort.Tensor;
  const sal = salT.data as Float32Array;
  const T = Number(salT.dims[1]);
  const K = Number(salT.dims[2]) || 360;

  // 逐帧解码 f0
  const f0 = new Float64Array(T);
  const conf = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    const base = t * K;
    let peak = 0;
    let peakVal = -Infinity;
    for (let b = 0; b < K; b++) {
      const v = sal[base + b];
      if (v > peakVal) {
        peakVal = v;
        peak = b;
      }
    }
    conf[t] = peakVal;
    if (!(peakVal > threshold)) {
      f0[t] = 0;
      continue;
    }
    let wsum = 0;
    let csum = 0;
    for (let d = -4; d <= 4; d++) {
      const b = Math.min(K - 1, Math.max(0, peak + d));
      const w = Math.max(0, sal[base + b]);
      wsum += w;
      csum += w * binCents(b);
    }
    const cents = wsum > 1e-12 ? csum / wsum : binCents(peak);
    f0[t] = 10 * 2 ** (cents / 1200);
  }

  // 聚合成音符（同 CREPE 的聚合：±1 半音连续、允许 ≤60ms 空隙、≥50ms）
  const CONF_THRESH = threshold;
  const MIN_NOTE_SEC = 0.05;
  const MAX_GAP_SEC = 0.06;
  const frameSec = HOP / SR;
  const notes: RmvpeNote[] = [];
  let cur: { start: number; end: number; lastMidi: number; freq: number; sum: number; n: number } | null = null;
  const finalize = (): void => {
    if (!cur) return;
    const dur = cur.end - cur.start;
    if (dur >= MIN_NOTE_SEC) {
      notes.push({
        midi: Math.round(cur.lastMidi),
        onsetSec: round2(cur.start),
        durationSec: round2(dur),
        confidence: round2(cur.sum / cur.n),
        freqHz: Math.round(cur.freq * 10) / 10,
      });
    }
    cur = null;
  };
  for (let t = 0; t < T; t++) {
    if (f0[t] > 0 && conf[t] > CONF_THRESH) {
      const midi = 69 + 12 * Math.log2(f0[t] / 440);
      const time = t * frameSec;
      if (cur && Math.abs(midi - cur.lastMidi) < 1 && time - cur.end <= MAX_GAP_SEC + frameSec) {
        cur.end = time + frameSec;
        cur.lastMidi = midi;
        cur.freq = f0[t];
        cur.sum += conf[t];
        cur.n++;
      } else {
        finalize();
        cur = { start: time, end: time + frameSec, lastMidi: midi, freq: f0[t], sum: conf[t], n: 1 };
      }
    } else {
      finalize();
    }
  }
  finalize();

  return {
    engine: "rmvpe",
    notes,
    frameCount: T,
    durationSec: round2(mono.length / SR),
    sampleRate: SR,
    params: { voicingThreshold: threshold },
  };
}
