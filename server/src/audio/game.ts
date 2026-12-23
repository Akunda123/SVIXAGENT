/**
 * GAME（openvpi/GAME v1.0.3 ONNX，small/medium/large）
 * —— 歌声 → 音符（浮点音高 + 时值 + presence），离线，CPU onnxruntime，不需要 Python/torch。
 *
 * 模型在 `server/models/game-<size>/`（5 个 onnx + config.json）：
 *   small ≈ 51 MB · medium ≈ 171 MB · large ≈ 345 MB（解压后略小）
 * 管线（照 openvpi/GAME ONNX.md + OpenUtau GameOnnxBackend.cs 的 ONNX 流程）：
 *   encoder(waveform[1,L]@44.1k, duration[1])            → x_seg/x_est [1,T,128], maskT [1,T]
 *   segmenter D3PM 循环（默认 8 步，t=i/steps，i=0..steps-1）
 *                                                        → boundaries [1,T] (bool)
 *   bd2dur(boundaries, maskT)                            → durations [1,N] (秒), maskN [1,N]
 *   estimator(x_est, boundaries, maskT, maskN, threshold) → presence [1,N] (bool), scores [1,N]（MIDI 半音，浮点）
 *
 * 配置（config.json）：samplerate 44100 / timestep 0.01 / loop true / languages en:1, ja:2, yue:3, zh:4。
 * 语言是**可选的先验**（0 = 通用）；同一段音频换语言会改变切分结果。
 *
 * **align 模式**（上游 `known_durations`）：传 `knownDurationsSec`（已知区域时长，例如 DiffSinger 的词时长）
 *   → 用 `dur2bd.onnx` 变成 `known_boundaries` 喂给 segmenter（D3PM 循环里 prev 初值 = known_boundaries，
 *   已知边界作为 barriers 不会被去掉）→ 在已知区域内再切音符并估音高。
 *
 * 另有导出（`outDir` + `outputFormats`：mid / txt / csv，格式照 GAME 的 callbacks）：
 *   txt = 每行 `onset\toffset\tpitch`；csv = `onset,offset,pitch` 表头；mid = 120 BPM / 480 PPQ 单轨。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as ort from "onnxruntime-node";
import { writeMidi } from "midi-file";
import { readMonoFromWav } from "./analyze.js";

/** 编译后位于 server/dist/audio/ → ../../models/ = server/models/ */
const MODELS_ROOT = resolve(fileURLToPath(new URL("../../models/", import.meta.url)));

export type GameModelSize = "small" | "medium" | "large";
export const GAME_MODEL_SIZES: readonly GameModelSize[] = ["small", "medium", "large"];

export interface GameConfig {
  samplerate: number;
  timestep: number;
  languages?: Record<string, number>;
  loop?: boolean;
  embedding_dim?: number;
}

export interface GameNote {
  /** MIDI 音高（浮点；A4 = 69） */
  midi: number;
  onsetSec: number;
  durationSec: number;
}

/** 内部槽位：含 unvoiced（presence=0）——对齐/词对齐需要 */
export interface GameSlot extends GameNote {
  present: boolean;
}

export interface GameRunOptions {
  model?: GameModelSize;
  /** en / ja / yue / zh；不传 = 通用（0） */
  language?: string;
  /** D3PM 采样步数（默认 8） */
  samplingSteps?: number;
  /** 边界解码阈值（默认 0.2） */
  boundaryThreshold?: number;
  /** 边界局部极大半径（帧，默认 2） */
  boundaryRadius?: number;
  /** 音符 presence 阈值（默认 0.2） */
  scoreThreshold?: number;
  /** 只分析这一段（秒） */
  startSec?: number;
  endSec?: number;
  /** align 模式：已知区域时长（秒，例如 DiffSinger 词时长） */
  knownDurationsSec?: number[];
}

export interface GameOptions extends GameRunOptions {
  /** 导出目录（默认与输入同目录） */
  outDir?: string;
  /** 导出格式：mid / txt / csv（默认不导出） */
  outputFormats?: ("mid" | "txt" | "csv")[];
  /** MIDI 导出速度（BPM，默认 120） */
  tempo?: number;
  /** 文本导出的音高写法（默认 name） */
  pitchFormat?: "number" | "name";
  /** 文本导出音高取整（默认 false） */
  roundPitch?: boolean;
}

export interface GameResult {
  engine: "game";
  model: GameModelSize;
  notes: GameNote[];
  /** 未发声的音符槽位数（presence=0，不放进 notes；时间轴仍占位） */
  unvoicedCount: number;
  totalSlots: number;
  durationSec: number;
  sampleRate: number;
  language: string | null;
  params: {
    samplingSteps: number;
    boundaryThreshold: number;
    boundaryRadius: number;
    scoreThreshold: number;
  };
  alignedWith: "none" | "knownDurations";
  /** 导出文件（outDir + outputFormats 时才有） */
  outputs?: string[];
}

interface Loaded {
  encoder: ort.InferenceSession;
  segmenter: ort.InferenceSession;
  estimator: ort.InferenceSession;
  bd2dur: ort.InferenceSession;
  dur2bd: ort.InferenceSession;
  cfg: GameConfig;
}

const loadedMap = new Map<GameModelSize, Promise<Loaded>>();

function modelDir(model: GameModelSize): string {
  // 可选下载的模型（medium/large）不进包：客户端「可选下载」页把它们放到
  // userData/optional-models/game-<size>/，并把该根目录用 AKDAGENT_OPTIONAL_MODELS_DIR 传进来。
  // 先看那里（存在 config.json 才算），没有再看随包的 server/models/。
  const opt = process.env.AKDAGENT_OPTIONAL_MODELS_DIR;
  if (opt) {
    const p = join(opt, `game-${model}`);
    if (existsSync(join(p, "config.json"))) return p;
  }
  return join(MODELS_ROOT, `game-${model}`);
}

async function loadModels(model: GameModelSize): Promise<Loaded> {
  let p = loadedMap.get(model);
  if (!p) {
    p = (async () => {
      const dir = modelDir(model);
      for (const f of ["encoder.onnx", "segmenter.onnx", "estimator.onnx", "bd2dur.onnx", "dur2bd.onnx", "config.json"]) {
        if (!existsSync(join(dir, f))) {
          throw new Error(`GAME-${model} 模型缺文件：${join(dir, f)}（应从 openvpi/GAME v1.0.3 对应档的 onnx 包放入 server/models/game-${model}/）`);
        }
      }
      const opts = { executionProviders: ["cpu"], intraOpNumThreads: 4 };
      const [encoder, segmenter, estimator, bd2dur, dur2bd] = await Promise.all([
        ort.InferenceSession.create(join(dir, "encoder.onnx"), opts),
        ort.InferenceSession.create(join(dir, "segmenter.onnx"), opts),
        ort.InferenceSession.create(join(dir, "estimator.onnx"), opts),
        ort.InferenceSession.create(join(dir, "bd2dur.onnx"), opts),
        ort.InferenceSession.create(join(dir, "dur2bd.onnx"), opts),
      ]);
      const cfg = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as GameConfig;
      return { encoder, segmenter, estimator, bd2dur, dur2bd, cfg };
    })().catch((e) => {
      loadedMap.delete(model);
      throw e;
    });
    loadedMap.set(model, p);
  }
  return p;
}

/** 线性重采样（仅用于 sr ≠ config.samplerate 的情况；简单够用） */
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

const round = (v: number, d = 3): number => Math.round(v * 10 ** d) / 10 ** d;

export interface GameSlotsResult {
  model: GameModelSize;
  slots: GameSlot[];
  durationSec: number;
  sampleRate: number;
  params: GameResult["params"];
  alignedWith: "none" | "knownDurations";
}

/** 跑一遍 GAME，返回**所有槽位**（含 unvoiced，供对齐/词对齐用） */
export async function runGameSlots(inputPath: string, opts: GameRunOptions = {}): Promise<GameSlotsResult> {
  const input = resolve(inputPath);
  if (!existsSync(input)) throw new Error(`input file not found: ${input}`);
  const model = opts.model ?? "small";
  if (!GAME_MODEL_SIZES.includes(model)) throw new Error(`不支持的 GAME 模型档位：${model}（可选 small / medium / large）`);
  const { signal, sr } = readMonoFromWav(input, opts.startSec ?? 0, opts.endSec);
  if (signal.length === 0) throw new Error("empty audio");
  if (signal.length < 1024) throw new Error("audio too short (需要至少 ~0.02 秒)");

  const { encoder, segmenter, estimator, bd2dur, dur2bd, cfg } = await loadModels(model);
  const SR = cfg.samplerate ?? 44100;
  const timestep = cfg.timestep ?? 0.01;
  const audio = resampleLinear(signal, sr, SR);
  const known = opts.knownDurationsSec && opts.knownDurationsSec.length > 0 ? opts.knownDurationsSec : null;
  const durationSec = known ? known.reduce((a, b) => a + b, 0) : audio.length / SR;

  // 1. encoder
  const enc = await encoder.run({
    waveform: new ort.Tensor("float32", audio, [1, audio.length]),
    duration: new ort.Tensor("float32", new Float32Array([durationSec]), [1]),
  });
  const xSeg = enc.x_seg as ort.Tensor;
  const xEst = enc.x_est as ort.Tensor;
  const maskT = enc.maskT as ort.Tensor;
  const T = (xSeg.dims[1] as number) ?? Math.max(1, Math.round(durationSec / timestep));

  // 2. align：knownDurations → dur2bd → known_boundaries
  let knownBoundaries: ort.Tensor | null = null;
  if (known) {
    const durs = new Float32Array(known.length);
    for (let i = 0; i < known.length; i++) durs[i] = known[i];
    const bd = await dur2bd.run({ durations: new ort.Tensor("float32", durs, [1, known.length]), maskT });
    knownBoundaries = bd.boundaries as ort.Tensor;
  }

  // 3. segmenter（D3PM 循环）
  const steps = Math.max(1, Math.round(opts.samplingSteps ?? 8));
  const boundaryThreshold = opts.boundaryThreshold ?? 0.2;
  const boundaryRadius = opts.boundaryRadius ?? 2;
  const scoreThreshold = opts.scoreThreshold ?? 0.2;
  const langId = opts.language && cfg.languages && cfg.languages[opts.language] !== undefined ? cfg.languages[opts.language] : 0;
  const languageT = new ort.Tensor("int64", new BigInt64Array([BigInt(langId)]), [1]);
  const zerosT = new ort.Tensor("bool", new Uint8Array(T), [1, T]);
  const knownT = knownBoundaries ?? zerosT;
  const thresholdT = new ort.Tensor("float32", new Float32Array([boundaryThreshold]), []);
  const radiusT = new ort.Tensor("int64", new BigInt64Array([BigInt(boundaryRadius)]), []);

  // 上游语义：D3PM 循环的 prev 初值 = known_boundaries（extract 时就是全 false）
  let boundaries: ort.Tensor = knownT;
  if (cfg.loop === false) {
    const seg = await segmenter.run({
      x_seg: xSeg,
      language: languageT,
      known_boundaries: knownT,
      maskT,
      threshold: thresholdT,
      radius: radiusT,
    });
    boundaries = seg.boundaries as ort.Tensor;
  } else {
    const step = 1 / steps;
    for (let i = 0; i < steps; i++) {
      const seg = await segmenter.run({
        x_seg: xSeg,
        language: languageT,
        known_boundaries: knownT,
        prev_boundaries: boundaries,
        t: new ort.Tensor("float32", new Float32Array([i * step]), [1]),
        maskT,
        threshold: thresholdT,
        radius: radiusT,
      });
      boundaries = seg.boundaries as ort.Tensor;
    }
  }

  // 4. bd2dur
  const bd = await bd2dur.run({ boundaries, maskT });
  const durations = bd.durations as ort.Tensor;
  const maskN = bd.maskN as ort.Tensor;

  // 5. estimator
  const est = await estimator.run({
    x_est: xEst,
    boundaries,
    maskT,
    maskN,
    threshold: new ort.Tensor("float32", new Float32Array([scoreThreshold]), []),
  });
  const presence = est.presence as ort.Tensor;
  const scores = est.scores as ort.Tensor;

  const dur = durations.data as Float32Array;
  const sc = scores.data as Float32Array;
  const pres = presence.data as Uint8Array;
  const maskNData = maskN.data as Uint8Array;
  const N = dur.length;

  const slots: GameSlot[] = [];
  let t = 0;
  for (let i = 0; i < N; i++) {
    if (maskNData[i] === 0) break; // maskN 的 padding 只出现在尾部
    const d = Math.max(0, dur[i]);
    slots.push({ midi: round(sc[i], 3), onsetSec: round(t, 3), durationSec: round(d, 3), present: pres[i] !== 0 });
    t += d;
  }

  return {
    model,
    slots,
    durationSec: round(durationSec, 3),
    sampleRate: SR,
    params: { samplingSteps: steps, boundaryThreshold, boundaryRadius, scoreThreshold },
    alignedWith: known ? "knownDurations" : "none",
  };
}

/* ───────────────────────── 音高写法 / 导出（照 GAME callbacks） ───────────────────────── */

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

/** MIDI → 音名（librosa 风格：C4 / C#4；cents=true 且非整数音高时带 ± 音分，如 E3-3、G3+17） */
export function midiToNoteName(midi: number, cents = true): string {
  const nearest = Math.round(midi);
  const name = NOTE_NAMES[((nearest % 12) + 12) % 12];
  const octave = Math.floor(nearest / 12) - 1;
  if (!cents) return `${name}${octave}`;
  const c = Math.round((midi - nearest) * 100);
  if (c === 0) return `${name}${octave}`;
  return `${name}${octave}${c > 0 ? "+" : ""}${c}`;
}

export interface PitchFormatOptions {
  pitchFormat?: "number" | "name";
  roundPitch?: boolean;
}

export function formatPitch(midi: number, opts: PitchFormatOptions = {}): string {
  const roundPitch = opts.roundPitch === true;
  const pitchFormat = opts.pitchFormat ?? "name";
  if (roundPitch) {
    const r = Math.round(midi);
    return pitchFormat === "name" ? midiToNoteName(r, false) : String(r);
  }
  if (pitchFormat === "name") return midiToNoteName(midi, true);
  return midi.toFixed(3);
}

/** 文本导出（GAME 的 txt 格式）：每行 `onset\toffset\tpitch` */
export function notesToTxt(notes: GameNote[], opts: PitchFormatOptions = {}): string {
  return (
    notes
      .map((n) => `${n.onsetSec.toFixed(3)}\t${(n.onsetSec + n.durationSec).toFixed(3)}\t${formatPitch(n.midi, opts)}`)
      .join("\n") + (notes.length ? "\n" : "")
  );
}

/** 文本导出（GAME 的 csv 格式）：`onset,offset,pitch` */
export function notesToCsv(notes: GameNote[], opts: PitchFormatOptions = {}): string {
  const lines = ["onset,offset,pitch"];
  for (const n of notes) {
    const pitch = formatPitch(n.midi, opts);
    const needQuote = /[",\n]/.test(pitch);
    lines.push(`${n.onsetSec.toFixed(3)},${(n.onsetSec + n.durationSec).toFixed(3)},${needQuote ? `"${pitch.replace(/"/g, '""')}"` : pitch}`);
  }
  return lines.join("\n") + "\n";
}

/** MIDI 导出（GAME 的 mid 格式：120 BPM、480 PPQ、单轨；ticks = 秒 × BPM × 8） */
export function notesToMidiBytes(notes: GameNote[], tempo = 120): Uint8Array {
  const events: any[] = [];
  events.push({ deltaTime: 0, meta: true, type: "trackName", text: "GAME" });
  events.push({ deltaTime: 0, meta: true, type: "setTempo", microsecondsPerBeat: Math.round(60000000 / tempo) });
  let last = 0;
  for (const n of notes) {
    const on = Math.round(n.onsetSec * tempo * 8);
    const off = Math.round((n.onsetSec + n.durationSec) * tempo * 8);
    const pitch = Math.round(n.midi);
    if (off <= on) continue;
    events.push({ deltaTime: on - last, channel: 0, noteNumber: pitch, velocity: 100, type: "noteOn" });
    events.push({ deltaTime: off - on, channel: 0, noteNumber: pitch, velocity: 0, type: "noteOff" });
    last = off;
  }
  // 事件按绝对时间排好：上面逐个 note 的 on/off 已按时间顺序（notes 按 onset 排序）
  events.push({ deltaTime: 0, meta: true, type: "endOfTrack" });
  const data = {
    header: { format: 0, numTracks: 1, ticksPerBeat: 480 },
    tracks: [events],
  };
  return new Uint8Array(writeMidi(data as any));
}

function exportNotes(input: string, notes: GameNote[], opts: GameOptions): string[] {
  const formats = opts.outputFormats ?? [];
  if (formats.length === 0) return [];
  const outDir = opts.outDir ? resolve(opts.outDir) : dirname(resolve(input));
  mkdirSync(outDir, { recursive: true });
  const base = basename(input, extname(input));
  const written: string[] = [];
  const pOpts: PitchFormatOptions = { pitchFormat: opts.pitchFormat, roundPitch: opts.roundPitch };
  for (const f of formats) {
    if (f === "txt") {
      const p = join(outDir, `${base}.txt`);
      writeFileSync(p, notesToTxt(notes, pOpts), "utf8");
      written.push(p);
    } else if (f === "csv") {
      const p = join(outDir, `${base}.csv`);
      writeFileSync(p, notesToCsv(notes, pOpts), "utf8");
      written.push(p);
    } else if (f === "mid") {
      const p = join(outDir, `${base}.mid`);
      writeFileSync(p, notesToMidiBytes(notes, opts.tempo ?? 120));
      written.push(p);
    }
  }
  return written;
}

export async function extractNotesGame(inputPath: string, opts: GameOptions = {}): Promise<GameResult> {
  const r = await runGameSlots(inputPath, opts);
  const notes: GameNote[] = r.slots
    .filter((s) => s.present && s.durationSec > 0)
    .map((s) => ({ midi: s.midi, onsetSec: s.onsetSec, durationSec: s.durationSec }));
  const unvoicedCount = r.slots.filter((s) => !s.present).length;
  const outputs = exportNotes(inputPath, notes, opts);
  return {
    engine: "game",
    model: r.model,
    notes,
    unvoicedCount,
    totalSlots: r.slots.length,
    durationSec: r.durationSec,
    sampleRate: r.sampleRate,
    language: opts.language ?? null,
    params: r.params,
    alignedWith: r.alignedWith,
    ...(outputs.length ? { outputs } : {}),
  };
}
