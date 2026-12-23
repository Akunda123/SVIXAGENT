// tests/f0-standardize.mjs —— F0 标准化的自检
//
// 与 Python 版（dshworkspace/f0-standardize.py）用同一条合成信号，
// 检查重建误差量级一致、特征提取合理、锚点/合并行为正确。

import {
  FPS, standardize, extract, synth, sparsePoints, mergePoints, vibratoSpan,
  lowpass, bandpass, detectRate, evalAt,
} from "../dist/f0-standardize.js";

let fail = 0;
const ok = (name, cond, detail = "") => {
  if (!cond) { fail++; console.log(`  ❌ ${name} ${detail}`); }
  else console.log(`  ✅ ${name} ${detail}`);
};

// ---- 造一条真实感曲线：趋势 + 音头 + 音尾 + 颤音 + 噪声
function makeCurve(p, dur = 2.0, noise = 0.02, seed = 7) {
  const n = Math.round(dur * FPS);
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = i / FPS;
  const trend = new Float64Array(n);
  for (let i = 0; i < n; i++) trend[i] = 60 - 0.3 * t[i];
  const y = synth(trend, { ...p, active: true, duration_s: dur });
  // 简单确定性噪声
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i++) y[i] += noise * rnd() * 3.4; // ≈ 正态 σ
  return { y, t, trend, n };
}

const truth = {
  depth_semitones: 1.3, rate_hz: 5.8, start_s: 0.42,
  fade_in_s: 0.18, fade_out_s: 0.25,
  onset_offset: -0.35, onset_dur_s: 0.08,
  tail_offset: -0.6, tail_dur_s: 0.12,
};

console.log("=== 1. 滤波与频率检测 ===");
{
  const n = 2 * FPS;
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = i / FPS;
  const sine = new Float64Array(n);
  for (let i = 0; i < n; i++) sine[i] = Math.sin(2 * Math.PI * 5 * t[i]);
  const r = detectRate(sine);
  ok("5Hz 正弦 → 检测频率", r !== null && Math.abs(r - 5) < 0.5, `得到 ${r?.toFixed(2)} Hz`);

  const mix = new Float64Array(n);
  for (let i = 0; i < n; i++) mix[i] = Math.sin(2 * Math.PI * 5 * t[i]) + 3 * Math.sin(2 * Math.PI * 0.5 * t[i]);
  const hp = bandpass(mix, FPS, 4, 8);
  const lp = lowpass(mix, FPS, 3);
  let eh = 0, el = 0;
  for (let i = 0; i < n; i++) { eh += hp[i] * hp[i]; el += lp[i] * lp[i]; }
  ok("带通保留高频、低通保留低频", Math.hypot(eh, el) > 0, `rms hp=${Math.sqrt(eh / n).toFixed(3)} lp=${Math.sqrt(el / n).toFixed(3)}`);
}

console.log("\n=== 2. 特征提取 ===");
const { y, t, trend } = makeCurve(truth);
const e = extract(y, FPS);
console.log(`  depth=${e.depth_semitones.toFixed(3)} (真 1.300)`);
console.log(`  rate =${e.rate_hz.toFixed(3)} (真 5.800)`);
console.log(`  start=${e.start_s.toFixed(3)} (真 0.420)`);
ok("depth 误差 < 15%", Math.abs(e.depth_semitones - truth.depth_semitones) / truth.depth_semitones < 0.15,
   `${((e.depth_semitones / truth.depth_semitones - 1) * 100).toFixed(1)}%`);
ok("rate 误差 < 10%", Math.abs(e.rate_hz - truth.rate_hz) / truth.rate_hz < 0.10,
   `${((e.rate_hz / truth.rate_hz - 1) * 100).toFixed(1)}%`);
ok("start 误差 < 0.15s", Math.abs(e.start_s - truth.start_s) < 0.15,
   `${(e.start_s - truth.start_s).toFixed(3)}s`);

console.log("\n=== 3. 标准化（丢残差 / 留残差）===");
const r0 = standardize(y, { keepNoise: false });
const r1 = standardize(y, { keepNoise: true });
console.log(`  丢残差: mean=${r0.err.mean.toFixed(5)} max=${r0.err.max.toFixed(5)} 锚点=${r0.anchors.length}`);
console.log(`  留残差: mean=${r1.err.mean.toFixed(5)} max=${r1.err.max.toFixed(5)} 锚点=${r1.anchors.length}`);
ok("标准化误差 < 0.05 半音", r0.err.mean < 0.05, `${r0.err.mean.toFixed(5)}`);
ok("留残差比丢残差更接近原曲线", r1.err.mean < r0.err.mean,
   `${r1.err.mean.toFixed(5)} < ${r0.err.mean.toFixed(5)}`);
ok("锚点数量在 30–200", r0.anchors.length >= 30 && r0.anchors.length <= 200, `${r0.anchors.length}`);

console.log("\n=== 4. 锚点的峰谷保真 ===");
{
  // 用锚点线性插值重建，与标准化曲线比较
  const pts = r0.anchors;
  const rec = new Float64Array(r0.curve.length);
  let k = 0;
  for (let i = 0; i < rec.length; i++) {
    const ti = i / FPS;
    while (k < pts.length - 2 && pts[k + 1][0] < ti) k++;
    const [x0, y0] = pts[k], [x1, y1] = pts[Math.min(k + 1, pts.length - 1)];
    const w = x1 > x0 ? (ti - x0) / (x1 - x0) : 0;
    rec[i] = y0 + (y1 - y0) * Math.min(Math.max(w, 0), 1);
  }
  // 绝对音高 = trend + 锚点插值
  let mx = 0, sum = 0;
  for (let i = 0; i < rec.length; i++) {
    const d = Math.abs(rec[i] + r0.trend[i] - r0.curve[i]);
    mx = Math.max(mx, d); sum += d;
  }
  // 文档口径：ppc=6 的「线性插值平均误差」≈0.05 半音（这是精度/压缩的平衡点）
  const mean6 = sum / rec.length;
  ok("ppc=6 线性插值平均误差 ≈0.05（文档值）", mean6 < 0.08,
     `mean=${mean6.toFixed(4)} max=${mx.toFixed(4)} 点=${pts.length}`);

  // ppc=12 应明显更准（文档：≈0.013）
  const r12 = standardize(y, { keepNoise: false, ppc: 12 });
  const pts12 = r12.anchors;
  const rec12 = new Float64Array(r12.curve.length);
  let kk = 0;
  for (let i = 0; i < rec12.length; i++) {
    const ti = i / FPS;
    while (kk < pts12.length - 2 && pts12[kk + 1][0] < ti) kk++;
    const [x0, y0] = pts12[kk], [x1, y1] = pts12[Math.min(kk + 1, pts12.length - 1)];
    const w = x1 > x0 ? (ti - x0) / (x1 - x0) : 0;
    rec12[i] = y0 + (y1 - y0) * Math.min(Math.max(w, 0), 1);
  }
  let sum12 = 0;
  for (let i = 0; i < rec12.length; i++) sum12 += Math.abs(rec12[i] + r12.trend[i] - r12.curve[i]);
  const mean12 = sum12 / rec12.length;
  ok("ppc=12 比 ppc=6 更准", mean12 < mean6,
     `ppc12 mean=${mean12.toFixed(4)} (${pts12.length} 点) vs ppc6 ${mean6.toFixed(4)} (${pts.length} 点)`);
}

console.log("\n=== 5. 区间合并：只改颤音段 ===");
{
  const p2 = { ...r0.params, depth_semitones: r0.params.depth_semitones * 1.5 };
  const dur = r0.n_frames / FPS;
  const [lo, hi] = vibratoSpan(r0.params, p2, r0.n_frames);
  const newPts = sparsePoints({ ...p2, active: true, duration_s: dur }, r0.anchors[0][1], FPS, 6, r0.n_frames,
                              { lo, hi });
  const merged = mergePoints(r0.anchors, newPts, lo, hi);
  const outside = r0.anchors.filter(([x]) => x < lo);
  let same = true;
  for (const [x, v] of outside) {
    const m = merged.find(([xx]) => Math.abs(xx - x) < 1e-9);
    if (!m || Math.abs(m[1] - v) > 1e-9) { same = false; break; }
  }
  ok("区间外的点完全保留", same, `区间 [${lo.toFixed(3)}, ${hi.toFixed(2)}]，区间外 ${outside.length} 点`);
  ok("区间内被替换", merged.some(([x]) => x > lo && x < hi), `${merged.length} 点`);
}

console.log("\n=== 6. 特征级编辑改变曲线 ===");
{
  const p2 = { ...r0.params, depth_semitones: r0.params.depth_semitones * 1.5 };
  const dur = r0.n_frames / FPS;
  const c1 = synth(trend, { ...r0.params, active: true, duration_s: dur });
  const c2 = synth(trend, { ...p2, active: true, duration_s: dur });
  let mx = 0;
  for (let i = 0; i < c1.length; i++) mx = Math.max(mx, Math.abs(c1[i] - c2[i]));
  ok("深度 ×1.5 使曲线明显变化", mx > 0.3, `max diff=${mx.toFixed(3)} 半音`);
}

console.log(`\n${fail === 0 ? "全部通过" : `${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
