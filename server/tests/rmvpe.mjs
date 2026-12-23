/**
 * RMVPE 自测（需要 models/rmvpe/rmvpe.onnx 177 MB；缺了 skip）
 * 2 秒 440 Hz 纯音 → 应出 1 个音，midi=69，confidence>0.35。
 * 运行：cd server && npm run test:rmvpe
 */
import { existsSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractNotesRmvpe } from "../dist/audio/rmvpe.js";

const cands = ["models/rmvpe/rmvpe.onnx"];
if (process.env.AKDAGENT_OPTIONAL_MODELS_DIR) cands.unshift(join(process.env.AKDAGENT_OPTIONAL_MODELS_DIR, "rmvpe", "rmvpe.onnx"));
if (!cands.some((f) => existsSync(f))) {
  console.log("  [skip] 没有 rmvpe.onnx（可选下载模型没放进来）");
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  [ok]   " + name); }
  else { fail++; console.log("  [FAIL] " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

const sr = 44100, sec = 2, n = sr * sec;
const data = Buffer.alloc(n * 2);
for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * 0.5 * 32767), i * 2);
const h = Buffer.alloc(44);
h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
h.write("data", 36); h.writeUInt32LE(data.length, 40);
const dir = mkdtempSync(join(tmpdir(), "rmvpe-"));
const wav = join(dir, "tone440.wav");
writeFileSync(wav, Buffer.concat([h, data]));

const t0 = Date.now();
const r = await extractNotesRmvpe(wav, {});
ok("engine = rmvpe", r.engine === "rmvpe", r.engine);
ok("输出 1 个音", r.notes.length === 1, r.notes.length);
ok("midi = 69（A4）", r.notes[0] && r.notes[0].midi === 69, r.notes[0]);
ok("confidence > 0.35", r.notes[0] && r.notes[0].confidence > 0.35, r.notes[0] && r.notes[0].confidence);
ok("时长 ≈ 2 秒", r.notes[0] && Math.abs(r.notes[0].durationSec - 2) < 0.2, r.notes[0] && r.notes[0].durationSec);
console.log("  (耗时 " + (Date.now() - t0) + " ms, 帧 " + r.frameCount + ")");
rmSync(dir, { recursive: true, force: true });

console.log("\n结果：通过 " + pass + " · 失败 " + fail);
process.exit(fail ? 1 : 0);
