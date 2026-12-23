/**
 * Basic Pitch 自测（跑在编译产物上，需要 models/nmp.onnx 225 KB；缺了 skip）
 * 2.5 秒 C 大三和弦（261.63/329.63/392 Hz）→ 应出 3 个音：C4(60) E4(64) G4(67)。
 * 运行：cd server && npm run test:basic-pitch
 */
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractNotesBasicPitch } from "../dist/audio/basic-pitch.js";

if (!existsSync("models/nmp.onnx")) {
  console.log("  [skip] models/nmp.onnx 不在（Basic Pitch 模型没放进来）");
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  [ok]   " + name); }
  else { fail++; console.log("  [FAIL] " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

const sr = 44100, sec = 2.5, n = Math.round(sr * sec);
const data = Buffer.alloc(n * 2);
for (let i = 0; i < n; i++) {
  const t = i / sr;
  const s = 0.2 * (Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t) + Math.sin(2 * Math.PI * 392 * t));
  data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), i * 2);
}
const h = Buffer.alloc(44);
h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
h.write("data", 36); h.writeUInt32LE(data.length, 40);
const dir = mkdtempSync(join(tmpdir(), "bp-"));
const wav = join(dir, "triad.wav");
writeFileSync(wav, Buffer.concat([h, data]));

const t0 = Date.now();
const r = await extractNotesBasicPitch(wav, {});
const pitches = r.notes.map((x) => x.midi);
ok("engine = basic_pitch", r.engine === "basic_pitch", r.engine);
ok("输出 3 个音（C 大三和弦）", r.notes.length === 3, r.notes.length);
ok("音高 = 60/64/67", JSON.stringify([...new Set(pitches)].sort((a, b) => a - b)) === "[60,64,67]", pitches);
ok("onset 在同一时间附近（< 0.15s 差）", Math.max(...r.notes.map((x) => x.onsetSec)) - Math.min(...r.notes.map((x) => x.onsetSec)) < 0.15);
ok("时长接近 2.5 秒", r.notes.every((x) => x.durationSec > 1.5 && x.durationSec < 2.6), r.notes.map((x) => x.durationSec));
ok("有 amplitude 且 > 0", r.notes.every((x) => x.amplitude > 0));
console.log("  (耗时 " + (Date.now() - t0) + " ms, 帧 " + r.frameCount + ", 音符 " + r.notes.length + ")");
rmSync(dir, { recursive: true, force: true });

console.log("\n结果：通过 " + pass + " · 失败 " + fail);
process.exit(fail ? 1 : 0);
