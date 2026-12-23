/**
 * GAME 自测（跑在编译产物上，需要 models/game-small/ 里的 5 个 onnx + config.json）
 * 用一段 3 秒 440 Hz 纯音当输入：管线要跑通、槽位和音符结构正确；再测导出/音高写法/align 的 knownDurations。
 * 模型不在就 skip（exit 0）。
 * 运行：cd server && npm run test:game
 */
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractNotesGame, midiToNoteName, notesToTxt, notesToCsv, notesToMidiBytes, formatPitch } from "../dist/audio/game.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  [ok]   " + name); }
  else { fail++; console.log("  [FAIL] " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

// ── 纯函数（不需要模型也能测） ─────────────────────────────────────────────
ok("midiToNoteName(60) = C4", midiToNoteName(60) === "C4", midiToNoteName(60));
ok("midiToNoteName(52.03, cents) = E3+3", midiToNoteName(52.03, true) === "E3+3", midiToNoteName(52.03, true));
ok("midiToNoteName(52.97) = F3-3（就近取整）", midiToNoteName(52.97, true) === "F3-3", midiToNoteName(52.97, true));
ok("formatPitch name / number / round", formatPitch(60.12, { pitchFormat: "name" }) === "C4+12" && formatPitch(60.12, { pitchFormat: "number" }) === "60.120" && formatPitch(60.12, { pitchFormat: "name", roundPitch: true }) === "C4");
const sampleNotes = [{ midi: 60, onsetSec: 0, durationSec: 0.5 }, { midi: 67.5, onsetSec: 0.5, durationSec: 0.5 }];
ok("notesToTxt 两行、tab 分列", notesToTxt(sampleNotes).split("\n").filter(Boolean).length === 2 && notesToTxt(sampleNotes).includes("0.000\t0.500\tC4"));
ok("notesToCsv 带表头", notesToCsv(sampleNotes).startsWith("onset,offset,pitch"));
const midiBytes = notesToMidiBytes(sampleNotes, 120);
ok("notesToMidiBytes 是 MIDI (MThd)", Buffer.from(midiBytes.slice(0, 4)).toString("ascii") === "MThd", Buffer.from(midiBytes.slice(0, 4)).toString("ascii"));

// ── GAME 推理（需要模型） ─────────────────────────────────────────────────
const need = ["encoder.onnx", "segmenter.onnx", "estimator.onnx", "bd2dur.onnx", "dur2bd.onnx", "config.json"];
if (need.some((f) => !existsSync(join("models/game-small", f)))) {
  console.log("  [skip] models/game-small/ 不完整（GAME 模型没放进来）");
  console.log("\n结果：通过 " + pass + " · 失败 " + fail + "（模型缺失，仅跑了纯函数）");
  process.exit(fail ? 1 : 0);
}

// 3 秒 440 Hz 16bit mono WAV @44100
const sr = 44100, sec = 3;
const n = sr * sec;
const data = Buffer.alloc(n * 2);
for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5 * 32767), i * 2);
const header = Buffer.alloc(44);
header.write("RIFF", 0, "ascii"); header.writeUInt32LE(36 + data.length, 4); header.write("WAVE", 8, "ascii");
header.write("fmt ", 12, "ascii"); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
header.writeUInt32LE(sr, 24); header.writeUInt32LE(sr * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
header.write("data", 36, "ascii"); header.writeUInt32LE(data.length, 40);
const dir = mkdtempSync(join(tmpdir(), "game-"));
const wav = join(dir, "tone440.wav");
writeFileSync(wav, Buffer.concat([header, data]));

const t0 = Date.now();
const r = await extractNotesGame(wav, { model: "small", outputFormats: ["txt", "csv", "mid"], outDir: join(dir, "out") });
ok("engine = game / model = small", r.engine === "game" && r.model === "small", r.engine + "/" + r.model);
ok("时长 ≈ 3 秒", Math.abs(r.durationSec - 3) < 0.2, r.durationSec);
ok("槽位与音符合得上（voiced + unvoiced = slots）", r.notes.length + r.unvoicedCount === r.totalSlots, { n: r.notes.length, slots: r.totalSlots, unvoiced: r.unvoicedCount });
ok("notes 字段齐全", r.notes.every((x) => typeof x.midi === "number" && Number.isFinite(x.midi) && x.onsetSec >= 0 && x.durationSec >= 0));
ok("onset 单调不降", r.notes.every((x, i) => i === 0 || x.onsetSec >= r.notes[i - 1].onsetSec - 1e-6));
ok("alignedWith = none（没给 knownDurations）", r.alignedWith === "none", r.alignedWith);
ok("导出了 txt/csv/mid 三个文件", Array.isArray(r.outputs) && r.outputs.length === 3 && r.outputs.every((p) => existsSync(p)), r.outputs);
if (r.outputs) {
  const txt = readFileSync(r.outputs.find((p) => p.endsWith(".txt")), "utf8").trim();
  ok("txt 每行 tab 分列 3 列（没识别出音符时为空文件）", txt === "" || txt.split("\n").every((l) => l.split("\t").length === 3), txt.slice(0, 80));
}

// align：给 knownDurationsSec（两段各 1.5 秒）→ 至少不会崩，且 alignedWith=knownDurations
const r2 = await extractNotesGame(wav, { knownDurationsSec: [1.5, 1.5] });
ok("knownDurations → alignedWith", r2.alignedWith === "knownDurations", r2.alignedWith);
ok("槽位 >= 2（两段至少各 1 个）", r2.totalSlots >= 2, r2.totalSlots);

console.log("  (耗时 " + (Date.now() - t0) + " ms, 音符 " + r.notes.length + " / 槽位 " + r.totalSlots + ")");
rmSync(dir, { recursive: true, force: true });

console.log("\n结果：通过 " + pass + " · 失败 " + fail);
process.exit(fail ? 1 : 0);
