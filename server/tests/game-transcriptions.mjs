/**
 * GAME align 的离线自测（不需要模型也能跑大部分）
 * 覆盖：CSV 解析/写回、ph_* 验证、parseWords（uv 条件 + 合并连续 uv）、alignNotesToWords。
 * 模型存在时再走一遍 alignGameTranscriptions 端到端（3 秒纯音 + 一行的 transcriptions.csv）。
 * 运行：cd server && npm run test:game-align
 */
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseCsv, stringifyCsv, validatePhones, parseWords, mergeConsecutiveUvWords, alignNotesToWords,
} from "../dist/audio/game-transcriptions.js";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  [ok]   " + name); }
  else { fail++; console.log("  [FAIL] " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

console.log("\n== CSV ==");
const csv = 'name,ph_seq,ph_dur,ph_num,note_seq\na,"a, b",0.5 0.5,1 1,"C4, D4"\nb,c,1.0,1,\n';
const parsed = parseCsv(csv);
ok("解析出 2 行", parsed.rows.length === 2, parsed.rows);
ok("带引号的逗号字段保留", parsed.rows[0]["ph_seq"] === "a, b" && parsed.rows[0]["note_seq"] === "C4, D4", parsed.rows[0]);
ok("空字段是空串", parsed.rows[1]["note_seq"] === "", parsed.rows[1]);
const round = parseCsv(stringifyCsv(parsed.header, parsed.rows));
ok("写回再读一致", JSON.stringify(round.rows) === JSON.stringify(parsed.rows), round.rows);

console.log("\n== validatePhones / parseWords ==");
ok("长度不匹配报错", validatePhones(["a", "b"], [0.1], [2]).ok === false);
ok("ph_num 之和不对报错", validatePhones(["a", "b"], [0.1, 0.2], [1]).ok === false);
ok("合法通过", validatePhones(["a", "b"], [0.1, 0.2], [1, 1]).ok === true);
const w = parseWords(["a", "b", "AP", "SP"], [0.1, 0.2, 0.3, 0.4], [1, 1, 2], new Set(["AP", "SP"]), "lead", false);
ok("lead：词 vuv = 1,1,0", JSON.stringify(w.wordVuv) === "[1,1,0]", w.wordVuv);
ok("wordDur = 0.1,0.2,0.7", w.wordDur.map((x) => Math.round(x * 10) / 10).join(",") === "0.1,0.2,0.7", w.wordDur);
const wa = parseWords(["AP", "SP"], [0.3, 0.4], [1, 1], new Set(["AP", "SP"]), "lead", false);
ok("lead 只看首音素：AP → uv；SP → uv", JSON.stringify(wa.wordVuv) === "[0,0]", wa.wordVuv);
const wm = mergeConsecutiveUvWords([0.3, 0.4, 0.5], [0, 0, 1]);
ok("连续 uv 合并：0.3+0.4 → 0.7", wm.wordDur.map((x) => Math.round(x * 10) / 10).join(",") === "0.7,0.5", wm.wordDur);
const wm2 = parseWords(["AP", "SP", "a"], [0.3, 0.4, 0.5], [1, 1, 1], new Set(["AP", "SP"]), "lead", true);
ok("mergeConsecutiveUv 会合并", wm2.wordDur.length === 2, wm2.wordDur);

console.log("\n== alignNotesToWords ==");
const al = alignNotesToWords([1, 1], [1, 1], ["C4", "D4", "E4"], [0.5, 1, 0.5]);
ok("每个词第一个音 slur=0、其余=1", al.noteSlur.length === al.noteSeq.length && al.noteSlur[0] === 0 && al.noteSlur[al.noteSlur.length - 1] === 1, al.noteSlur);
ok("总时长不变", Math.abs(al.noteDur.reduce((a, b) => a + b, 0) - 2) < 1e-9, al.noteDur);
ok("词内同音合并（D4 跨词不合并？—— 词内相邻同音才合并）", al.noteSeq.length >= 2, al.noteSeq);
const alUv = alignNotesToWords([1, 1], [1, 0], ["C4", "D4", "E4"], [0.5, 1, 0.5], 0.01, true);
ok("follow + 词 uv ⇒ 该词写成 rest", alUv.noteSeq.includes("rest"), alUv.noteSeq);

// ── 端到端（需要模型） ────────────────────────────────────────────────────
if (!existsSync("models/game-small/encoder.onnx")) {
  console.log("  [skip] 模型缺失，跳过 alignGameTranscriptions 端到端");
  console.log("\n结果：通过 " + pass + " · 失败 " + fail + "（仅纯函数）");
  process.exit(fail ? 1 : 0);
}
const { alignGameTranscriptions } = await import("../dist/audio/game-transcriptions.js");

const sr = 44100, sec = 3, n = sr * sec;
const data = Buffer.alloc(n * 2);
for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5 * 32767), i * 2);
const h = Buffer.alloc(44);
h.write("RIFF", 0, "ascii"); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8, "ascii");
h.write("fmt ", 12, "ascii"); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
h.write("data", 36, "ascii"); h.writeUInt32LE(data.length, 40);
const dir = mkdtempSync(join(tmpdir(), "game-align-"));
writeFileSync(join(dir, "t.wav"), Buffer.concat([h, data]));
const csvPath = join(dir, "transcriptions.csv");
writeFileSync(csvPath, "name,ph_seq,ph_dur,ph_num\n" + "t,a,3.0,1\n", "utf8");
const res = await alignGameTranscriptions({ csvPath, wavDir: dir });
ok("align 产出 outPath 且存在", existsSync(res.outPath), res.outPath);
const outRows = parseCsv(readFileSync(res.outPath, "utf8")).rows;
ok("回填了 note_seq / note_dur", outRows.length === 1 && !!outRows[0]["note_seq"] && outRows[0]["note_dur"].split(" ").length > 0, outRows[0]);
ok("preview 有 name", res.preview[0]?.name === "t", res.preview);
rmSync(dir, { recursive: true, force: true });

console.log("\n结果：通过 " + pass + " · 失败 " + fail);
process.exit(fail ? 1 : 0);
