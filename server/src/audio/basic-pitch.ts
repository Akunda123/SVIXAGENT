/**
 * Basic Pitch（Spotify，Apache-2.0）—— **多音高**乐器扒谱（polyphonic）
 * 模型：`server/models/nmp.onnx`（225 KB，ICASSP 2022；波形直接进图，前端在模型内）
 *
 * 管线照 basic_pitch 1.0 的 `inference.py` + `note_creation.py`：
 *   · 22050 Hz 单声道；window = **43844** samples（= 2s×22050 − 256），overlap = 30×256 = 7680
 *     （每窗输出 172 帧，去掉前后各 15 帧 → 保留 142 帧）
 *   · hop = 43844 − 7680 = **36164**；开头垫 overlap/2 = 3840 个 0
 *   · 每窗 feed [B, 43844, 1] → note/onset **[B,172,88]**、contour [B,172,264]
 *   · 总帧数 = floor(原样本数 / hop × 142)
 *   · 后处理（output_to_notes_polyphonic）：
 *       - 频率约束（可选 minFreq/maxFreq，默认全频）
 *       - infer_onsets：onset = max(onset, 帧幅度的正向差分，n=1..2)
 *       - 峰值（沿时间轴严格局部极大）、≥ onset_threshold（默认 0.5）
 *       - 从后往前按 onset 取音：往后找 frames 低于 frame_threshold（0.3）连续 11 帧即结束；
 *         抹掉起止区间的 freq 与相邻 freq±1 的剩余能量；短于 min_note_len（127.7ms≈11 帧）丢弃
 *       - melodia_trick：剩余能量 > frame_threshold 时按 argmax 补音（双向扫描，同上规则）
 *   · 时间：t = f×256/22050 − windowOffset×floor(f/172)，windowOffset =
 *     (256/22050)×(172 − 43844/256) + 0.0018（MAGIC_ALIGNMENT_OFFSET）
 *
 * 输出 `notes: [{midi, onsetSec, durationSec, amplitude}]`（midi 是整数音级；未做 pitch bend）。
 * 适用：钢琴/吉他/贝斯/铺底等多音轨；**不适用于人声单旋律**（人声走 GAME / CREPE）。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import { readMonoFromWav } from "./analyze.js";

const MODEL_FILE = resolve(fileURLToPath(new URL("../../models/nmp.onnx", import.meta.url)));

const SR = 22050;
const FFT_HOP = 256;
const AUDIO_N_SAMPLES = SR * 2 - FFT_HOP; // 43844
const ANNOT_N_FRAMES = 172;
const N_OVERLAP_FRAMES = 30;
const N_OLAP = N_OVERLAP_FRAMES / 2; // 15
const OVERLAP_LEN = N_OVERLAP_FRAMES * FFT_HOP; // 7680
const HOP_SIZE = AUDIO_N_SAMPLES - OVERLAP_LEN; // 36164
const FRAMES_PER_WINDOW = ANNOT_N_FRAMES - N_OVERLAP_FRAMES; // 142
const N_PITCH_BINS = 88;
const MIDI_OFFSET = 21;
const MAX_FREQ_IDX = 87;
const ENERGY_TOL = 11;
const MAGIC_ALIGNMENT_OFFSET = 0.0018;

const INPUT_NAME = "serving_default_input_2:0";
const OUT_NOTE = "StatefulPartitionedCall:1";
const OUT_ONSET = "StatefulPartitionedCall:2";

export interface BasicPitchOptions {
  /** onset 阈值（默认 0.5） */
  onsetThreshold?: number;
  /** frame 阈值（默认 0.3） */
  frameThreshold?: number;
  /** 最短音符（毫秒，默认 127.7） */
  minimumNoteLengthMs?: number;
  /** 最低频率（Hz，可选；默认不限） */
  minFreq?: number;
  /** 最高频率（Hz，可选；默认不限） */
  maxFreq?: number;
  /** melodia trick（默认 true） */
  melodiaTrick?: boolean;
  /** 用帧幅度差分补 onset（默认 true） */
  inferOnsets?: boolean;
  startSec?: number;
  endSec?: number;
}

export interface BasicPitchNote {
  /** MIDI 音级（整数 + 21 偏移） */
  midi: number;
  onsetSec: number;
  durationSec: number;
  /** 帧幅度均值（0..1） */
  amplitude: number;
}

export interface BasicPitchResult {
  engine: "basic_pitch";
  notes: BasicPitchNote[];
  frameCount: number;
  durationSec: number;
  sampleRate: number;
  params: {
    onsetThreshold: number;
    frameThreshold: number;
    minNoteLenFrames: number;
    melodiaTrick: boolean;
    inferOnsets: boolean;
  };
}

let sessionPromise: Promise<ort.InferenceSession> | null = null;

async function getSession(): Promise<ort.InferenceSession> {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      if (!existsSync(MODEL_FILE)) throw new Error(`Basic Pitch 模型缺失：${MODEL_FILE}（nmp.onnx 应从 spotify/basic-pitch 的 saved_models/icassp_2022/ 放入 server/models/）`);
      return ort.InferenceSession.create(MODEL_FILE, { executionProviders: ["cpu"], intraOpNumThreads: 4 });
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

const hzToMidi = (hz: number): number => 69 + 12 * Math.log2(hz / 440);
const round3 = (v: number): number => Math.round(v * 1000) / 1000;

/** 后处理：帧/onset 矩阵 → 音符事件（照 output_to_notes_polyphonic） */
export function framesToNoteEvents(
  frames: Float32Array,
  onsets: Float32Array,
  nFrames: number,
  nFreqs: number,
  opts: { onsetThreshold: number; frameThreshold: number; minNoteLenFrames: number; minFreq?: number; maxFreq?: number; inferOnsets: boolean; melodiaTrick: boolean },
): { start: number; end: number; pitch: number; amplitude: number }[] {
  const { onsetThreshold, frameThreshold, minNoteLenFrames } = opts;
  // 频率约束：把起止频段外的激活清零
  const minFreqIdx = opts.minFreq !== undefined ? Math.round(hzToMidi(opts.minFreq) - MIDI_OFFSET) : 0;
  const maxFreqIdx = opts.maxFreq !== undefined ? Math.round(hzToMidi(opts.maxFreq) - MIDI_OFFSET) : nFreqs;
  const zeroBins = (arr: Float32Array, lo: number, hi: number): void => {
    for (let t = 0; t < nFrames; t++) for (let f = lo; f < Math.min(hi, nFreqs); f++) arr[t * nFreqs + f] = 0;
  };
  if (minFreqIdx > 0) zeroBins(frames, 0, minFreqIdx);
  if (maxFreqIdx < nFreqs) zeroBins(frames, maxFreqIdx, nFreqs);
  if (minFreqIdx > 0) zeroBins(onsets, 0, minFreqIdx);
  if (maxFreqIdx < nFreqs) zeroBins(onsets, maxFreqIdx, nFreqs);

  // infer_onsets：onsets = max(onsets, frame_diff)
  if (opts.inferOnsets) {
    const frameDiff = new Float32Array(nFrames * nFreqs);
    let fdMax = 0;
    for (let t = 0; t < nFrames; t++) {
      for (let f = 0; f < nFreqs; f++) {
        const cur = frames[t * nFreqs + f];
        let d = Infinity;
        for (let n = 1; n <= 2; n++) {
          const prev = t - n >= 0 ? frames[(t - n) * nFreqs + f] : 0;
          d = Math.min(d, cur - prev);
        }
        if (t < 2) d = 0;
        if (d < 0) d = 0;
        frameDiff[t * nFreqs + f] = d;
        if (d > fdMax) fdMax = d;
      }
    }
    let maxOnset = 0;
    for (let i = 0; i < onsets.length; i++) if (onsets[i] > maxOnset) maxOnset = onsets[i];
    if (fdMax > 0) {
      const scale = maxOnset / fdMax;
      for (let i = 0; i < frameDiff.length; i++) {
        const v = frameDiff[i] * scale;
        if (v > onsets[i]) onsets[i] = v;
      }
    }
  }

  // 峰值（沿时间轴严格局部极大；scipy argrelmax 边界不算）
  const peakMat = new Float32Array(nFrames * nFreqs);
  for (let t = 1; t < nFrames - 1; t++) {
    for (let f = 0; f < nFreqs; f++) {
      const v = onsets[t * nFreqs + f];
      if (v > onsets[(t - 1) * nFreqs + f] && v > onsets[(t + 1) * nFreqs + f]) peakMat[t * nFreqs + f] = v;
    }
  }

  // 按 onset >= 阈值收集，倒序（时间降序、同时间频率降序）
  const startIdx: number[] = [];
  const freqIdx: number[] = [];
  for (let t = 0; t < nFrames; t++) {
    for (let f = 0; f < nFreqs; f++) {
      if (peakMat[t * nFreqs + f] >= onsetThreshold) {
        startIdx.push(t);
        freqIdx.push(f);
      }
    }
  }
  startIdx.reverse();
  freqIdx.reverse();

  const remaining = new Float32Array(frames); // copy
  const notes: { start: number; end: number; pitch: number; amplitude: number }[] = [];

  const zeroNeighbors = (start: number, end: number, f: number): void => {
    for (let t = start; t < end; t++) {
      const base = t * nFreqs;
      remaining[base + f] = 0;
      if (f < MAX_FREQ_IDX) remaining[base + f + 1] = 0;
      if (f > 0) remaining[base + f - 1] = 0;
    }
  };

  for (let k = 0; k < startIdx.length; k++) {
    const noteStart = startIdx[k];
    const f = freqIdx[k];
    if (noteStart >= nFrames - 1) continue;
    let i = noteStart + 1;
    let kk = 0;
    while (i < nFrames - 1 && kk < ENERGY_TOL) {
      if (remaining[i * nFreqs + f] < frameThreshold) kk++;
      else kk = 0;
      i++;
    }
    i -= kk;
    if (i - noteStart <= minNoteLenFrames) continue;
    zeroNeighbors(noteStart, i, f);
    let amp = 0;
    for (let t = noteStart; t < i; t++) amp += frames[t * nFreqs + f];
    amp = amp / (i - noteStart);
    notes.push({ start: noteStart, end: i, pitch: f + MIDI_OFFSET, amplitude: amp });
  }

  // melodia trick
  if (opts.melodiaTrick) {
    for (;;) {
      let best = -1;
      let bestVal = frameThreshold;
      for (let t = 0; t < nFrames; t++) {
        for (let f = 0; f < nFreqs; f++) {
          const v = remaining[t * nFreqs + f];
          if (v > bestVal) {
            bestVal = v;
            best = t * nFreqs + f;
          }
        }
      }
      if (best < 0) break;
      const iMid = Math.floor(best / nFreqs);
      const f = best % nFreqs;
      remaining[best] = 0;
      // forward
      let i = iMid + 1;
      let kk = 0;
      while (i < nFrames - 1 && kk < ENERGY_TOL) {
        if (remaining[i * nFreqs + f] < frameThreshold) kk++;
        else kk = 0;
        remaining[i * nFreqs + f] = 0;
        if (f < MAX_FREQ_IDX) remaining[i * nFreqs + f + 1] = 0;
        if (f > 0) remaining[i * nFreqs + f - 1] = 0;
        i++;
      }
      const iEnd = i - 1 - kk;
      // backward
      i = iMid - 1;
      kk = 0;
      while (i > 0 && kk < ENERGY_TOL) {
        if (remaining[i * nFreqs + f] < frameThreshold) kk++;
        else kk = 0;
        remaining[i * nFreqs + f] = 0;
        if (f < MAX_FREQ_IDX) remaining[i * nFreqs + f + 1] = 0;
        if (f > 0) remaining[i * nFreqs + f - 1] = 0;
        i--;
      }
      const iStart = i + 1 + kk;
      if (iEnd - iStart <= minNoteLenFrames) continue;
      let amp = 0;
      for (let t = iStart; t < iEnd; t++) amp += frames[t * nFreqs + f];
      amp = amp / (iEnd - iStart);
      notes.push({ start: iStart, end: iEnd, pitch: f + MIDI_OFFSET, amplitude: amp });
    }
  }

  return notes;
}

export async function extractNotesBasicPitch(inputPath: string, opts: BasicPitchOptions = {}): Promise<BasicPitchResult> {
  const input = resolve(inputPath);
  if (!existsSync(input)) throw new Error(`input file not found: ${input}`);
  const session = await getSession();
  const { signal, sr } = readMonoFromWav(input, opts.startSec ?? 0, opts.endSec);
  if (signal.length === 0) throw new Error("empty audio");
  const mono = resampleLinear(signal, sr, SR);
  const originalLength = mono.length;

  const onsetThreshold = opts.onsetThreshold ?? 0.5;
  const frameThreshold = opts.frameThreshold ?? 0.3;
  const minNoteLenFrames = Math.max(1, Math.round(((opts.minimumNoteLengthMs ?? 127.7) / 1000) * (SR / FFT_HOP)));
  const melodiaTrick = opts.melodiaTrick ?? true;
  const inferOnsets = opts.inferOnsets ?? true;

  // 窗口：开头垫 overlap/2，然后按 hop 取 43844，末窗补零
  const pad = OVERLAP_LEN / 2;
  const padded = new Float32Array(pad + originalLength);
  padded.set(mono, pad);
  const windowCount = Math.max(1, Math.floor((padded.length - 1) / HOP_SIZE) + 1);

  // 分批推理（每批最多 4 窗；模型 input [B, 43844, 1]）
  const BATCH = 4;
  const noteChunks: Float32Array[] = [];
  const onsetChunks: Float32Array[] = [];
  let windowsDone = 0;
  while (windowsDone < windowCount) {
    const b = Math.min(BATCH, windowCount - windowsDone);
    const inBuf = new Float32Array(b * AUDIO_N_SAMPLES);
    for (let w = 0; w < b; w++) {
      const start = (windowsDone + w) * HOP_SIZE;
      const avail = Math.min(AUDIO_N_SAMPLES, Math.max(0, padded.length - start));
      if (avail > 0) inBuf.set(padded.subarray(start, start + avail), w * AUDIO_N_SAMPLES);
    }
    const out = await session.run({
      [INPUT_NAME]: new ort.Tensor("float32", inBuf, [b, AUDIO_N_SAMPLES, 1]),
    });
    const noteData = (out[OUT_NOTE] as ort.Tensor).data as Float32Array; // [b,172,88]
    const onsetData = (out[OUT_ONSET] as ort.Tensor).data as Float32Array;
    // 每窗去掉前 15 帧与后 15 帧（保留 142 帧）
    const nKeep = FRAMES_PER_WINDOW;
    for (let w = 0; w < b; w++) {
      const keep = new Float32Array(nKeep * N_PITCH_BINS);
      const oKeep = new Float32Array(nKeep * N_PITCH_BINS);
      for (let t = 0; t < nKeep; t++) {
        const srcBase = ((w * ANNOT_N_FRAMES) + t + N_OLAP) * N_PITCH_BINS;
        keep.set(noteData.subarray(srcBase, srcBase + N_PITCH_BINS), t * N_PITCH_BINS);
        oKeep.set(onsetData.subarray(srcBase, srcBase + N_PITCH_BINS), t * N_PITCH_BINS);
      }
      noteChunks.push(keep);
      onsetChunks.push(oKeep);
    }
    windowsDone += b;
  }

  // 拼接 + 截到 floor(originalLength / hop * 142) 帧
  const totalFrames = Math.min(
    noteChunks.length * FRAMES_PER_WINDOW,
    Math.floor((originalLength / HOP_SIZE) * FRAMES_PER_WINDOW),
  );
  const frames = new Float32Array(totalFrames * N_PITCH_BINS);
  const onsets = new Float32Array(totalFrames * N_PITCH_BINS);
  for (const [arr, dst] of [
    [noteChunks, frames],
    [onsetChunks, onsets],
  ] as const) {
    let written = 0;
    for (const chunk of arr) {
      if (written >= totalFrames) break;
      const take = Math.min(chunk.length, (totalFrames - written) * N_PITCH_BINS);
      dst.set(chunk.subarray(0, take), written * N_PITCH_BINS);
      written += take / N_PITCH_BINS;
    }
  }

  const events = framesToNoteEvents(frames, onsets, totalFrames, N_PITCH_BINS, {
    onsetThreshold,
    frameThreshold,
    minNoteLenFrames,
    minFreq: opts.minFreq,
    maxFreq: opts.maxFreq,
    inferOnsets,
    melodiaTrick,
  });

  // 帧 → 秒（model_frames_to_time）
  const windowOffset = (FFT_HOP / SR) * (ANNOT_N_FRAMES - AUDIO_N_SAMPLES / FFT_HOP) + MAGIC_ALIGNMENT_OFFSET;
  const frameTime = (f: number): number => (f * FFT_HOP) / SR - windowOffset * Math.floor(f / ANNOT_N_FRAMES);

  const notes: BasicPitchNote[] = events
    .map((e) => {
      const onsetSec = frameTime(e.start);
      const endSec = frameTime(e.end);
      return {
        midi: e.pitch,
        onsetSec: round3(onsetSec),
        durationSec: round3(Math.max(0, endSec - onsetSec)),
        amplitude: round3(e.amplitude),
      };
    })
    .sort((a, b) => a.onsetSec - b.onsetSec || a.midi - b.midi);

  return {
    engine: "basic_pitch",
    notes,
    frameCount: totalFrames,
    durationSec: round3(originalLength / SR),
    sampleRate: SR,
    params: { onsetThreshold, frameThreshold, minNoteLenFrames, melodiaTrick, inferOnsets },
  };
}
