/**
 * GAME `align`（DiffSinger transcriptions.csv）—— 把 GAME 输出的音符对齐到**词**，
 * 回填 `note_seq` / `note_dur` / `note_slur` 三列（其它列原样保留）。
 *
 * 完全照 openvpi/GAME 的语义（v1.0.3，inference/data.py + callbacks.py + utils.py）：
 *   1. 读 `ph_seq` / `ph_dur` / `ph_num` → `parseWords` 得词时长+词 v/uv
 *      · 喂给模型的 known_durations 用**合并连续 uv 词**后的 word_dur（uv_vocab 非空就合并，同 data.py）
 *      · 词对齐用**不合并**的 word_dur（同 callbacks.py）
 *   2. GAME 在 known_boundaries（用 dur2bd 从 known_durations 得来）下切音符（align 模式，见 game.ts）
 *   3. `alignNotesToWords` 把 note 序列对到词（词内同音合并；note_slur 标记词内后续音）
 *   4. uv 语义：`uvNoteCond:"predict"` = 音符自己的 presence 决定 rest；
 *      `"follow"` = 音符 v/uv 跟着词（词 uv → 整词写成 rest）；`useWb:false` = 不做词对齐，presence 直接写 rest
 *
 * ⚠️ 输入 wav 只支持 WAV（flac 请先转 wav）；wav 约定放在 `<csv 同目录>/wavs/<name>.wav`（可用 wavDir 覆盖）。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { runGameSlots, midiToNoteName, type GameModelSize } from "./game.js";

/* ───────────────────────── CSV（RFC4180 子集） ───────────────────────── */

export interface ParsedCsv {
  header: string[];
  rows: Record<string, string>[];
}

export function parseCsv(text: string): ParsedCsv {
  const raw: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    if (row.length > 0 || field.length > 0) {
      pushField();
      raw.push(row);
    }
    row = [];
    field = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") pushField();
    else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      pushRow();
    } else if (ch === "\n") pushRow();
    else field += ch;
  }
  if (field.length > 0 || row.length > 0) pushRow();
  const header = raw.shift() ?? [];
  const rows: Record<string, string>[] = raw.map((r) => {
    const o: Record<string, string> = {};
    header.forEach((h, i) => (o[h] = r[i] ?? ""));
    return o;
  });
  return { header, rows };
}

export function stringifyCsv(header: string[], rows: Record<string, string>[]): string {
  const esc = (v: string): string => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines: string[] = [header.map(esc).join(",")];
  for (const r of rows) lines.push(header.map((h) => esc(r[h] ?? "")).join(","));
  return lines.join("\n") + "\n";
}

/* ───────────────────────── 词 / v/uv / 音符对齐（GAME utils.py 的移植） ───────────────────────── */

export interface PhoneValidation {
  ok: boolean;
  error?: string;
}

export function validatePhones(phSeq: string[], phDur: number[], phNum: number[]): PhoneValidation {
  if (phSeq.length !== phDur.length) {
    return { ok: false, error: `ph_seq 长度 ${phSeq.length} 与 ph_dur 长度 ${phDur.length} 不一致` };
  }
  const sum = phNum.reduce((a, b) => a + b, 0);
  if (sum !== phSeq.length) {
    return { ok: false, error: `ph_num 之和 ${sum} 应等于音素数 ${phSeq.length}` };
  }
  return { ok: true };
}

export function parseWords(
  phSeq: string[],
  phDur: number[],
  phNum: number[],
  uvVocab: Set<string> | null,
  uvCond: "lead" | "all" = "all",
  mergeConsecutiveUv = false,
): { wordDur: number[]; wordVuv: number[] } {
  const wordDur: number[] = [];
  const wordVuv: number[] = [];
  let idx = 0;
  for (const num of phNum) {
    let durSum = 0;
    for (let k = idx; k < idx + num; k++) durSum += phDur[k] ?? 0;
    wordDur.push(durSum);
    let vuv = 1;
    if (uvVocab) {
      if (uvCond === "lead") {
        if (uvVocab.has(phSeq[idx])) vuv = 0;
      } else if (uvCond === "all") {
        if (phSeq.slice(idx, idx + num).every((p) => uvVocab.has(p))) vuv = 0;
      }
    }
    wordVuv.push(vuv);
    idx += num;
  }
  if (mergeConsecutiveUv) return mergeConsecutiveUvWords(wordDur, wordVuv);
  return { wordDur, wordVuv };
}

export function mergeConsecutiveUvWords(wordDur: number[], wordVuv: number[]): { wordDur: number[]; wordVuv: number[] } {
  if (wordDur.length === 0) return { wordDur: [], wordVuv: [] };
  const dur = [wordDur[0]];
  const vuv = [wordVuv[0]];
  for (let i = 1; i < wordDur.length; i++) {
    if (wordVuv[i] === 0 && vuv[vuv.length - 1] === 0) dur[dur.length - 1] += wordDur[i];
    else {
      dur.push(wordDur[i]);
      vuv.push(wordVuv[i]);
    }
  }
  return { wordDur: dur, wordVuv: vuv };
}

export function alignNotesToWords(
  wordDur: number[],
  wordVuv: number[],
  noteSeq: string[],
  noteDur: number[],
  tol = 0.01,
  applyWordUv = false,
): { noteSeq: string[]; noteDur: number[]; noteSlur: number[] } {
  const cumsum = (arr: number[]): number[] => {
    const out: number[] = [];
    let s = 0;
    for (const v of arr) {
      s += v;
      out.push(s);
    }
    return out;
  };
  const wordStart = wordDur.map((_, i) => (i === 0 ? 0 : cumsum(wordDur.slice(0, i))[i - 1]));
  const wordEnd = cumsum(wordDur);
  const noteStart = noteDur.map((_, i) => (i === 0 ? 0 : cumsum(noteDur.slice(0, i))[i - 1]));
  const noteEnd = cumsum(noteDur);
  const newNoteSeq: string[] = [];
  const newNoteDur: number[] = [];
  const noteSlur: number[] = [];

  const argminAbs = (startIdx: number, target: number, offset = 0): number => {
    let best = startIdx;
    let bestVal = Infinity;
    for (let i = startIdx; i < noteEnd.length; i++) {
      const v = Math.abs(noteEnd[i] - target);
      if (v < bestVal) {
        bestVal = v;
        best = i;
      }
    }
    return best + offset;
  };

  for (let wi = 0; wi < wordDur.length; wi++) {
    if (applyWordUv && wordVuv[wi] === 0) {
      newNoteSeq.push("rest");
      newNoteDur.push(wordDur[wi]);
      noteSlur.push(0);
      continue;
    }
    if (noteSeq.length === 0) break;
    // 最近的 note 起点
    let noteStartIdx = 0;
    {
      let bestVal = Infinity;
      for (let i = 0; i < noteStart.length; i++) {
        const v = Math.abs(noteStart[i] - wordStart[wi]);
        if (v < bestVal) {
          bestVal = v;
          noteStartIdx = i;
        }
      }
    }
    if (wordStart[wi] < noteStart[noteStartIdx] - tol) noteStartIdx = Math.max(0, noteStartIdx - 1);
    // 最近的 note 终点（从 noteStartIdx 起）
    let noteEndIdx = noteStartIdx;
    {
      let bestVal = Infinity;
      for (let i = noteStartIdx; i < noteEnd.length; i++) {
        const v = Math.abs(noteEnd[i] - wordEnd[wi]);
        if (v < bestVal) {
          bestVal = v;
          noteEndIdx = i;
        }
      }
    }
    if (wordEnd[wi] > noteEnd[noteEndIdx] + tol) noteEndIdx = Math.min(noteEnd.length - 1, noteEndIdx + 1);

    const wordNoteSeq: string[] = [];
    const wordNoteDur: number[] = [];
    for (let ni = noteStartIdx; ni <= noteEndIdx; ni++) {
      const start = ni === noteStartIdx ? wordStart[wi] : noteStart[ni];
      const end = ni === noteEndIdx ? wordEnd[wi] : noteEnd[ni];
      if (wordNoteSeq.length > 0 && wordNoteSeq[wordNoteSeq.length - 1] === noteSeq[ni]) {
        wordNoteDur[wordNoteDur.length - 1] += end - start;
      } else {
        wordNoteSeq.push(noteSeq[ni]);
        wordNoteDur.push(end - start);
      }
    }
    newNoteSeq.push(...wordNoteSeq);
    newNoteDur.push(...wordNoteDur);
    noteSlur.push(0, ...new Array(Math.max(0, wordNoteSeq.length - 1)).fill(1));
  }
  return { noteSeq: newNoteSeq, noteDur: newNoteDur, noteSlur };
}

/* ───────────────────────── align（transcriptions.csv → 回填 note_*） ───────────────────────── */

export interface GameAlignOptions {
  csvPath: string;
  /** wav 目录（默认 <csv 同目录>/wavs） */
  wavDir?: string;
  /** 输出 csv 路径；省略时：overwrite=true → 原地，否则写 <name>.aligned.csv */
  outPath?: string;
  overwrite?: boolean;
  model?: GameModelSize;
  language?: string;
  samplingSteps?: number;
  boundaryThreshold?: number;
  boundaryRadius?: number;
  scoreThreshold?: number;
  /** 是否做词-音符对齐（对应 --no-wb 的反面；默认 true） */
  useWb?: boolean;
  /** 未发声音素表（默认 AP,SP,br,sil；空数组 = 不做 uv 判定） */
  uvVocab?: string[];
  /** 词 v/uv 判据：lead（只看首音素）/ all（全部音素 uv） */
  uvWordCond?: "lead" | "all";
  /** 音符 v/uv：predict（模型 presence）/ follow（跟词） */
  uvNoteCond?: "predict" | "follow";
  tol?: number;
}

export interface GameAlignRowResult {
  name: string;
  note_seq: string;
  note_dur: string;
  note_slur?: string;
}

export interface GameAlignResult {
  ok: true;
  model: GameModelSize;
  csvPath: string;
  outPath: string;
  rowCount: number;
  params: { useWb: boolean; uvVocab: string[]; uvWordCond: string; uvNoteCond: string };
  preview: GameAlignRowResult[];
}

function splitInts(s: string): number[] {
  return s.trim().split(/\s+/).filter(Boolean).map((x) => Number(x));
}
function splitFloats(s: string): number[] {
  return s.trim().split(/\s+/).filter(Boolean).map((x) => Number(x));
}

export async function alignGameTranscriptions(opts: GameAlignOptions): Promise<GameAlignResult> {
  const csvPath = resolve(opts.csvPath);
  if (!existsSync(csvPath)) throw new Error(`transcriptions.csv 不存在：${csvPath}`);
  const text = readFileSync(csvPath, "utf8").replace(/^\uFEFF/, "");
  const { header, rows } = parseCsv(text);
  for (const col of ["name", "ph_dur"]) {
    if (!header.includes(col)) throw new Error(`CSV 缺列 ${col}（需要 DiffSinger transcriptions 的 name/ph_dur）`);
  }
  const model = opts.model ?? "small";
  const useWb = opts.useWb !== false;
  if (useWb) {
    for (const col of ["ph_seq", "ph_num"]) {
      if (!header.includes(col)) throw new Error(`CSV 缺列 ${col}（useWb 需要 ph_seq / ph_num；要跳过词对齐传 useWb:false）`);
    }
  }
  const uvVocab = opts.uvVocab ?? ["AP", "SP", "br", "sil"];
  const uvVocabSet = uvVocab.length ? new Set(uvVocab) : null;
  const uvWordCond = opts.uvWordCond ?? "lead";
  const uvNoteCond = opts.uvNoteCond ?? "predict";
  const tol = opts.tol ?? 0.01;
  const wavDir = opts.wavDir ? resolve(opts.wavDir) : join(dirname(csvPath), "wavs");

  // 输出路径
  let outPath: string;
  if (opts.outPath) {
    outPath = resolve(opts.outPath);
    if (outPath === csvPath && !opts.overwrite) {
      throw new Error("outPath 与输入相同但没给 overwrite:true（in-place 需要显式 overwrite）");
    }
  } else if (opts.overwrite) outPath = csvPath;
  else outPath = join(dirname(csvPath), basename(csvPath, extname(csvPath)) + ".aligned.csv");

  const newRows: Record<string, string>[] = [];
  for (const row of rows) {
    const name = row["name"];
    if (!name) throw new Error("CSV 有一行缺 name");
    const phDur = splitFloats(row["ph_dur"] ?? "");
    const wav = join(wavDir, `${name}.wav`);
    if (!existsSync(wav)) throw new Error(`找不到 wav：${wav}（约定 <csv 同目录>/wavs/<name>.wav；可用 wavDir 覆盖）`);

    let wordDurModel: number[];
    let wordDurAlign: number[] = [];
    let wordVuvAlign: number[] = [];
    if (useWb) {
      const phSeq = (row["ph_seq"] ?? "").trim().split(/\s+/).filter(Boolean);
      const phNum = splitInts(row["ph_num"] ?? "");
      const v = validatePhones(phSeq, phDur, phNum);
      if (!v.ok) throw new Error(`行 ${name} 的 ph_* 不合法：${v.error}`);
      // 喂模型：合并连续 uv 词（同 GAME data.py：uv_vocab 非空就合并）
      wordDurModel = parseWords(phSeq, phDur, phNum, uvVocabSet, uvWordCond, uvVocabSet !== null).wordDur;
      // 词对齐：不合并（同 GAME callbacks.py）
      const wAlign = parseWords(phSeq, phDur, phNum, uvVocabSet, uvWordCond, false);
      wordDurAlign = wAlign.wordDur;
      wordVuvAlign = wAlign.wordVuv;
    } else {
      wordDurModel = [phDur.reduce((a, b) => a + b, 0)];
    }

    const r = await runGameSlots(wav, {
      model,
      language: opts.language,
      samplingSteps: opts.samplingSteps,
      boundaryThreshold: opts.boundaryThreshold,
      boundaryRadius: opts.boundaryRadius,
      scoreThreshold: opts.scoreThreshold,
      knownDurationsSec: wordDurModel,
    });

    // GAME callbacks：只取 duration>0 的槽位
    const valid = r.slots.filter((s) => s.durationSec > 0);
    const noteDur = valid.map((s) => s.durationSec);
    const noteMidi = valid.map((s) => s.midi);
    const noteVuv = valid.map((s) => s.present);

    let noteSeq: string[];
    let noteDurOut: number[];
    let noteSlur: number[] | null = null;
    if (useWb) {
      noteSeq =
        uvNoteCond === "follow"
          ? // follow：音符 v/uv 交给词对齐；先全用原始音高
            noteMidi.map((m) => midiToNoteName(m, true))
          : noteMidi.map((m, i) => (noteVuv[i] ? midiToNoteName(m, true) : "rest"));
      const aligned = alignNotesToWords(wordDurAlign, wordVuvAlign, noteSeq, noteDur, tol, uvNoteCond === "follow");
      noteSeq = aligned.noteSeq;
      noteDurOut = aligned.noteDur;
      noteSlur = aligned.noteSlur;
    } else {
      noteSeq = noteMidi.map((m, i) => (noteVuv[i] ? midiToNoteName(m, true) : "rest"));
      noteDurOut = noteDur;
    }

    const out: Record<string, string> = { ...row };
    out["note_seq"] = noteSeq.join(" ");
    out["note_dur"] = noteDurOut.map((d) => d.toFixed(3)).join(" ");
    if (noteSlur === null) delete out["note_slur"];
    else out["note_slur"] = noteSlur.join(" ");
    delete out["note_glide"];
    newRows.push(out);
  }

  let outHeader = [...header];
  for (const col of ["note_seq", "note_dur", ...(useWb ? ["note_slur"] : [])]) {
    if (!outHeader.includes(col)) outHeader.push(col);
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, stringifyCsv(outHeader, newRows), "utf8");

  return {
    ok: true,
    model,
    csvPath,
    outPath,
    rowCount: newRows.length,
    params: { useWb, uvVocab, uvWordCond, uvNoteCond },
    preview: newRows.slice(0, 3).map((r) => ({
      name: r["name"],
      note_seq: r["note_seq"],
      note_dur: r["note_dur"],
      ...(useWb ? { note_slur: r["note_slur"] } : {}),
    })),
  };
}
