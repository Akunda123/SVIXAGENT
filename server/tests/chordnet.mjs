/**
 * ChordNet 的 CQT 特征自测（跑在编译产物上，**不需要 onnx 模型**，只需要 models/chordnet/cqt-plan.bin）
 * 参考值来自 musetric/cqt 测试（librosa 0.11.0 算出的峰值幅度）：4 秒、0.5 振幅纯音的 CQT 峰值幅度。
 * 运行：cd server && npm run test:chordnet
 */
import { readFileSync, existsSync } from "node:fs";
import { decodeCqtPlan, computeCqtFeatures, downsampleHalf } from "../dist/audio/chordnet.js";

const planFile = "models/chordnet/cqt-plan.bin";
if (!existsSync(planFile)) {
  console.log("  [skip] 缺 " + planFile + "（ChordNet 模型没放进来）");
  process.exit(0);
}

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log("  [ok]   " + name); }
  else { fail++; console.log("  [FAIL] " + name + (extra !== undefined ? "  -> " + JSON.stringify(extra) : "")); }
};

const plan = decodeCqtPlan(new Uint8Array(readFileSync(planFile)));
ok("plan 解出 6 个 octave / 144 bins", plan.octaves.length === 6 && plan.config.nBins === 144, { octaves: plan.octaves.length, nBins: plan.config.nBins });
ok("早期降采样 = 1、tap = 255", plan.earlyDownsampleCount === 1 && plan.tapCount === 255, { early: plan.earlyDownsampleCount, tap: plan.tapCount });

const sr = plan.config.sampleRate;
const fmin = plan.config.fmin;
const bpo = plan.config.binsPerOctave;
const refs = [
  [0, 38.211262], [12, 32.11541], [23, 27.398172], [24, 27.019209],
  [47, 19.373188], [48, 19.105656], [71, 13.699096], [72, 13.50953],
  [95, 9.686647], [96, 9.552778], [119, 6.849493], [120, 6.754834], [143, 4.843322],
];
let cqtOk = 0;
for (const [bin, ref] of refs) {
  const freq = fmin * 2 ** (bin / bpo);
  const n = Math.round(sr * 4);
  const samples = new Float32Array(n);
  for (let i = 0; i < n; i++) samples[i] = 0.5 * Math.sin((2 * Math.PI * freq * i) / sr);
  const { features, frameCount } = computeCqtFeatures(samples, plan);
  const f = Math.floor(frameCount / 2);
  const mag = Math.exp(features[f * plan.config.nBins + bin]) - 1e-6;
  if (Math.abs(mag - ref) / ref < 0.01) cqtOk++;
  else console.log("  peak mismatch bin " + bin + ": ref=" + ref + " got=" + mag);
}
ok("13 个纯音的 CQT 峰值幅度与 librosa 参考一致（±1%）", cqtOk === refs.length, { cqtOk });

// 半带降采样：440 Hz 正弦降采样后仍是 440 Hz 正弦；gain=√2 时幅度 ×√2，gain=1 时幅度不变
{
  const n = 44100;
  const tone = new Float32Array(n);
  for (let i = 0; i < n; i++) tone[i] = Math.sin((2 * Math.PI * 440 * i) / 44100);
  const out = downsampleHalf(tone, plan);
  const outUnit = downsampleHalf(tone, { ...plan, gain: 1 });
  let maxErr = 0, maxErrUnit = 0;
  for (let i = 100; i < out.length - 100; i++) {
    const expect = Math.sin((2 * Math.PI * 440 * i) / 22050);
    maxErr = Math.max(maxErr, Math.abs(out[i] - expect * Math.SQRT2));
    maxErrUnit = Math.max(maxErrUnit, Math.abs(outUnit[i] - expect));
  }
  ok("半带 FIR 44.1k→22.05k 保留 440 Hz 正弦（plan gain=√2）", out.length === Math.ceil(n / 2) && maxErr < 0.05, { len: out.length, maxErr });
  ok("同一 FIR 用 gain=1 时振幅保持（输入重采样用这个）", maxErrUnit < 0.05, { maxErrUnit });
}

console.log("\n结果：通过 " + pass + " · 失败 " + fail);
process.exit(fail ? 1 : 0);
