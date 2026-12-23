/**
 * f0-standardize.ts —— F0 曲线 → 9 特征 → 标准化重建（Node/TS 版）
 *
 * 与 Python 版（dshworkspace/vib-param.py + f0-standardize.py）同算法：
 *   extract()       曲线 → 9 个连续特征
 *   synth()         特征 → 曲线
 *   sparsePoints()  特征 → 稀疏锚点（相位对齐，峰谷不丢）
 *   mergePoints()   只覆盖指定区间，区间外保留原点
 *   standardize()   上面三步的组合（可丢弃/保留高频残差）
 *
 * 零新依赖：FFT 自带实现（radix-2）。
 *
 * 特征（与 SV1 的 9 个音高字段一一对应）：
 *   depth_semitones  颤音深度（半音，峰峰/2）
 *   rate_hz          颤音频率
 *   start_s          颤音起振时刻（相对音符起点）
 *   fade_in_s        颤音渐入
 *   fade_out_s       颤音渐出
 *   onset_offset     音头偏移（半音）
 *   onset_dur_s      音头过渡时长
 *   tail_offset      音尾偏移（半音）
 *   tail_dur_s       音尾过渡时长
 */

export const FPS = 200;

export interface VibParams {
  depth_semitones: number;
  rate_hz: number;
  start_s: number;
  fade_in_s: number;
  fade_out_s: number;
  onset_offset: number;
  onset_dur_s: number;
  tail_offset: number;
  tail_dur_s: number;
  /** 颤音相位（弧度）。不是 SV 的 9 个字段之一，但重建必须带上 —— 漏掉它 = 颤音反相 */
  phase?: number;
}

export const PARAM_KEYS: (keyof VibParams)[] = [
  "depth_semitones", "rate_hz", "start_s", "fade_in_s", "fade_out_s",
  "onset_offset", "onset_dur_s", "tail_offset", "tail_dur_s",
];

// ---------------------------------------------------------------- FFT
/** 原位 radix-2 复数 FFT（n 必须是 2 的幂）。 */
function fft(re: Float64Array, im: Float64Array, inverse = false): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len >> 1; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + (len >> 1)] * cr - im[i + k + (len >> 1)] * ci;
        const vi = re[i + k + (len >> 1)] * ci + im[i + k + (len >> 1)] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + (len >> 1)] = ur - vr; im[i + k + (len >> 1)] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** 升余弦软掩码：0 截止处平滑，避免砖墙振铃。 */
function softMask(n: number, fps: number, lo?: number, hi?: number, roll = 0.25): Float64Array {
  const m = new Float64Array(n);
  const df = fps / n;
  for (let i = 0; i < n; i++) {
    const f = i * df;
    let v = 1;
    if (hi !== undefined) {
      const hiIn = hi * (1 - roll);
      if (f >= hi) v = 0;
      else if (f > hiIn) v = 0.5 * (1 + Math.cos((Math.PI * (f - hiIn)) / Math.max(hi - hiIn, 1e-9)));
    }
    if (lo !== undefined) {
      const loOut = lo * (1 + roll);
      if (f <= lo) v = 0;
      else if (f < loOut) v = Math.min(v, 0.5 * (1 - Math.cos((Math.PI * (f - lo)) / Math.max(loOut - lo, 1e-9))));
    }
    m[i] = v;
  }
  return m;
}


function filt(x: Float64Array, fps: number, lo?: number, hi?: number, _padSec = 0.5): Float64Array {
  const n = x.length;
  if (n < 8) return x.slice();
  // 关键：把「原长 n + 两侧填充」凑成恰好 2 的幂，这样 FFT 里没有零填充区，
  // 等价于对填充后的信号做环形滤波（与 Python 的 rfft(长度=len(xp)) 行为一致）。
  // 曾经直接 nextPow2 零填充 ⇒ 边界尖断产生宽带泄漏 ⇒ 低通边缘偏 0.5 半音、
  // 斜坡带通出 0.33 rms 的假信号，进而把趋势拟合带偏。
  let N = nextPow2(n);
  if ((N - n) % 2 !== 0) N <<= 1;
  const p = (N - n) >> 1;
  const xp = new Float64Array(N);
  xp.fill(x[0], 0, p);
  xp.set(x, p);
  xp.fill(x[n - 1], p + n, N);

  const re = new Float64Array(N), im = new Float64Array(N);
  re.set(xp);
  fft(re, im);
  const mask = softMask(N, fps, lo, hi);
  for (let i = 0; i < N; i++) {
    const k = i < N / 2 ? i : N - i;
    const m = mask[Math.min(k, mask.length - 1)];
    re[i] *= m; im[i] *= m;
  }
  fft(re, im, true);
  const out = new Float64Array(n);
  out.set(re.subarray(p, p + n));
  return out;
}

export function lowpass(x: Float64Array, fps = FPS, cutoff = 3): Float64Array {
  return filt(x, fps, undefined, cutoff);
}

export function bandpass(x: Float64Array, fps = FPS, lo = 4, hi = 8): Float64Array {
  return filt(x, fps, lo, hi);
}

/** Hilbert 解析信号（返回包络与相位用的复数序列） */
export function analytic(x: Float64Array): { re: Float64Array; im: Float64Array } {
  const n = x.length;
  const N = nextPow2(n);
  const re = new Float64Array(N), im = new Float64Array(N);
  re.set(x);
  fft(re, im);
  // 正频率 ×2，负频率归零
  for (let i = 1; i < N / 2; i++) { re[i] *= 2; im[i] *= 2; }
  for (let i = Math.floor(N / 2) + 1; i < N; i++) { re[i] = 0; im[i] = 0; }
  fft(re, im, true);
  return { re: re.subarray(0, n), im: im.subarray(0, n) };
}

/** 检测颤音主频（Hz）；找不到合理峰返回 null */
export function detectRate(resid: Float64Array, fps = FPS, loF = 3, hiF = 10): number | null {
  const n = resid.length;
  if (n < Math.floor((2 * fps) / loF)) return null;
  const N = nextPow2(n);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < n; i++) re[i] = resid[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1))); // hann
  fft(re, im);
  let best = -1, bestMag = -1;
  const mags: number[] = [];
  for (let i = 1; i < N / 2; i++) {
    const f = (i * fps) / N;
    const mag = Math.hypot(re[i], im[i]);
    if (f >= loF && f <= hiF) { mags.push(mag); if (mag > bestMag) { bestMag = mag; best = f; } }
  }
  if (best < 0 || bestMag <= 0) return null;
  const sorted = mags.slice().sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)] || 0;
  if (med > 0 && bestMag < 5 * med) return null;
  return best;
}

// ---------------------------------------------------------------- 拟合
function modelVec(t: Float64Array, p: number[], T: number): Float64Array {
  const [c0, c1, c2, oo, od, to, td, d, s, fi, fo, ph, r] = p;
  const y = new Float64Array(t.length);
  for (let i = 0; i < t.length; i++) {
    const ti = t[i];
    let v = c0 + c1 * ti + c2 * ti * ti;
    if (od > 1e-6) v += oo * Math.min(Math.max(1 - ti / od, 0), 1);
    if (td > 1e-6) v += to * Math.min(Math.max((ti - (T - td)) / td, 0), 1);
    if (d > 1e-9) {
      let env = ti < s ? 0 : d;
      if (fi > 1e-6 && ti >= s && ti < s + fi) env = (d * (ti - s)) / fi;
      if (fo > 1e-6 && ti > T - fo) env = (d * Math.max(T - ti, 0)) / fo;
      if (ti < s) env = 0;
      v += env * Math.sin(2 * Math.PI * r * Math.max(ti - s, 0) + ph);
    }
    y[i] = v;
  }
  return y;
}

function bounds(p: number[], T: number): number[] {
  const c = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);
  const [c0, c1, c2, oo, od, to, td, d, s, fi, fo, ph, r] = p;
  return [c0, c(c1, -20, 20), c(c2, -20, 20),
    c(oo, -6, 6), c(od, 0, T * 0.6), c(to, -6, 6), c(td, 0, T * 0.6),
    c(d, 0, 3), c(s, 0, T * 0.9), c(fi, 0, T * 0.6), c(fo, 0, T * 0.6),
    ph, c(r, 2, 12)];
}

/** 二次多项式拟合（3×3 正规方程） */
function polyfit2(x: Float64Array, y: Float64Array): [number, number, number] {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
  let t0 = 0, t1 = 0, t2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i], yi = y[i];
    s0 += 1; s1 += xi; s2 += xi * xi; s3 += xi ** 3; s4 += xi ** 4;
    t0 += yi; t1 += yi * xi; t2 += yi * xi * xi;
  }
  // 解 [s0 s1 s2; s1 s2 s3; s2 s3 s4] [a b c] = [t0 t1 t2]
  const A = [[s0, s1, s2], [s1, s2, s3], [s2, s3, s4]];
  const b = [t0, t1, t2];
  for (let i = 0; i < 3; i++) {
    let piv = i;
    for (let k = i + 1; k < 3; k++) if (Math.abs(A[k][i]) > Math.abs(A[piv][i])) piv = k;
    [A[i], A[piv]] = [A[piv], A[i]];
    [b[i], b[piv]] = [b[piv], b[i]];
    const d = A[i][i] || 1e-12;
    for (let k = 0; k < 3; k++) { A[i][k] /= d; }
    b[i] /= d;
    for (let r2 = 0; r2 < 3; r2++) {
      if (r2 === i) continue;
      const f = A[r2][i];
      for (let k = 0; k < 3; k++) A[r2][k] -= f * A[i][k];
      b[r2] -= f * b[i];
    }
  }
  return [b[0], b[1], b[2]];
}

/** 从「去掉颤音」的信号量音头/音尾的 (偏移, 时长) —— 与 synth 的模型严格互逆。
 *  头: offset·clip(1−t/dur,0,1)；尾: offset·clip((t−(T−dur))/dur,0,1)
 *  ⇒ 偏移读端点值，时长读「归位」时刻。
 *  这是拟合初值的关键：不给它，坐标下降出不了 (0,0) 的简并点
 *  （单独动 offset 没效果，要 dur>0 才生效）。
 */
function edgeEvent(signal: Float64Array, fps: number, which: "head" | "tail",
                   winS = 0.30, settleRatio = 0.10, minOff = 0.03): [number, number] {
  const n = signal.length;
  if (n < Math.floor(0.2 * fps)) return [0, 0];
  const mid = Array.from(signal.subarray(Math.floor(n / 3), Math.floor((2 * n) / 3) + 1))
    .sort((a, b) => a - b);
  const steady = mid[Math.floor(mid.length / 2)] ?? 0;
  const w = Math.min(Math.floor(winS * fps), Math.floor(n / 2));
  if (which === "head") {
    let off = signal[0] - steady;
    if (Math.abs(off) < minOff) return [0, 0];
    const thr = Math.abs(off) * settleRatio;
    let j = 0;
    while (j < w && Math.abs(signal[j] - steady) > thr) j++;
    return [off, Math.max(j / fps, 1 / fps)];
  }
  let off = signal[n - 1] - steady;
  if (Math.abs(off) < minOff) return [0, 0];
  const thr = Math.abs(off) * settleRatio;
  let j = n - 1;
  const lo = n - w;
  while (j >= lo && Math.abs(signal[j] - steady) > thr) j--;
  return [off, Math.max((n - 1 - j) / fps, 1 / fps)];
}

/** 坐标下降最小二乘拟合 13 参数（后 9 个才是特征） */
function fitParams(f0: Float64Array, fps: number): { p: number[]; rmse: number; trend: Float64Array } {
  const n = f0.length;
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = i / fps;
  const T = n / fps;

  const tr = lowpass(f0, fps, 3);
  const m0 = Math.floor(0.2 * n), m1 = Math.min(Math.floor(0.8 * n) + 1, n);
  const trend = new Float64Array(n);
  if (m1 - m0 >= 8) {
    // x 必须是时间轴（曾经手误把 tr 同时当 x 和 y，等价于拟合 y=f(y)，趋势直接退化成 t）
    const xs = t.subarray(m0, m1), ys = tr.subarray(m0, m1);
    const [c0, c1, c2] = polyfit2(xs, ys);
    for (let i = 0; i < n; i++) trend[i] = c0 + c1 * t[i] + c2 * t[i] * t[i];
  } else {
    trend.set(tr);
  }
  const target = new Float64Array(n);
  for (let i = 0; i < n; i++) target[i] = f0[i] - trend[i];

  const resid = target;
  const r0 = detectRate(resid, fps) ?? 5.5;

  // 粗估
  let steady = 0;
  {
    const seg = Array.from(tr.subarray(Math.floor(n / 3), Math.floor((2 * n) / 3) + 1)).sort((a, b) => a - b);
    steady = seg[Math.floor(seg.length / 2)] ?? 0;
  }
  const vb = bandpass(resid, fps, Math.max(r0 - 2, 1), r0 + 2);
  const an = analytic(vb);
  const env = new Float64Array(n);
  {
    const w = Math.max(Math.floor(fps / 20), 3);
    for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      for (let k = -Math.floor(w / 2); k <= Math.floor(w / 2); k++) {
        const j = Math.min(Math.max(i + k, 0), n - 1);
        s += Math.hypot(an.re[j], an.im[j]); c++;
      }
      env[i] = s / c;
    }
  }
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, env[i]);
  peak = peak || 1e-9;
  let s0 = 0;
  for (let i = 0; i < n; i++) if (env[i] > peak * 0.2) { s0 = i / fps; break; }
  let sum2 = 0;
  for (let i = 0; i < n; i++) sum2 += vb[i] * vb[i];
  const d0 = Math.sqrt(2 * (sum2 / n));
  const fi0 = Math.min(Math.max(s0 * 0.5, 0.05), 0.4);
  let ph0 = 0;
  for (let i = 0; i < n; i++) if (env[i] > peak * 0.2) { ph0 = Math.atan2(an.im[i], an.re[i]); break; }

  // 关键：音头/音尾的初值来自 edgeEvent（在「去掉颤音」的信号上量），
  // 而不是 0 ——否则坐标下降会卡在 (offset=0, dur=0) 的简并点，静音头尾完全丢了。
  const edges = new Float64Array(n);
  for (let i = 0; i < n; i++) edges[i] = f0[i] - vb[i];
  const [oo0, od0] = edgeEvent(edges, fps, "head");
  const [to0, td0] = edgeEvent(edges, fps, "tail");

  let p = [0, 0, 0, oo0, od0, to0, td0, d0, s0, fi0, 0.15, ph0, r0];
  const step = [0, 0, 0, 0.25, 0.04, 0.25, 0.04, 0.2, 0.06, 0.05, 0.05, 0.4, 0.15];

  const cost = (q: number[]) => {
    const y = modelVec(t, q, T);
    let c = 0;
    for (let i = 0; i < n; i++) { const d = target[i] - y[i]; c += d * d; }
    return c;
  };
  let best = cost(p);
  for (let round = 0; round < 150; round++) {
    let improved = false;
    for (let i = 0; i < p.length; i++) {
      if (step[i] === 0) continue;
      for (const sgn of [1, -1]) {
        const q = p.slice();
        q[i] += sgn * step[i];
        const qb = bounds(q, T);
        const c = cost(qb);
        if (c < best - 1e-12) { best = c; p = qb; improved = true; }
      }
    }
    if (!improved) {
      for (let i = 0; i < step.length; i++) step[i] *= 0.5;
      if (Math.max(...step) < 1e-4) break;
    }
  }
  p = bounds(p, T);
  return { p, rmse: Math.sqrt(best / n), trend };
}

// ---------------------------------------------------------------- 对外 API
export interface ExtractResult extends VibParams {
  active: boolean;
  phase: number;
  n_frames: number;
  duration_s: number;
  fit_rmse: number;
  trend: Float64Array;
}

export function extract(f0: Float64Array, fps = FPS): ExtractResult {
  const { p, rmse, trend } = fitParams(f0, fps);
  const [, , , oo, od, to, td, d, s, fi, fo, , r] = p;
  return {
    depth_semitones: d, rate_hz: r, start_s: s, fade_in_s: fi, fade_out_s: fo,
    onset_offset: oo, onset_dur_s: od, tail_offset: to, tail_dur_s: td,
    phase: p[11], active: d > 0.05, n_frames: f0.length, duration_s: f0.length / fps,
    fit_rmse: rmse, trend,
  };
}

/** 在任意时间点求模型值 */
export function evalAt(p: VibParams & { active?: boolean; duration_s?: number }, t: Float64Array): Float64Array {
  const T = p.duration_s ?? 0;
  const y = new Float64Array(t.length);
  for (let i = 0; i < t.length; i++) {
    const ti = t[i];
    let v = 0;
    if (p.onset_offset !== 0 && p.onset_dur_s > 0) v += p.onset_offset * Math.min(Math.max(1 - ti / p.onset_dur_s, 0), 1);
    if (p.tail_offset !== 0 && p.tail_dur_s > 0) v += p.tail_offset * Math.min(Math.max((ti - (T - p.tail_dur_s)) / p.tail_dur_s, 0), 1);
    if (p.active && p.depth_semitones > 0) {
      let env = ti < p.start_s ? 0 : p.depth_semitones;
      if (p.fade_in_s > 0 && ti >= p.start_s && ti < p.start_s + p.fade_in_s)
        env = (p.depth_semitones * (ti - p.start_s)) / p.fade_in_s;
      if (p.fade_out_s > 0 && ti > T - p.fade_out_s)
        env = (p.depth_semitones * Math.max(T - ti, 0)) / p.fade_out_s;
      if (ti < p.start_s) env = 0;
      v += env * Math.sin(2 * Math.PI * p.rate_hz * Math.max(ti - p.start_s, 0) + (p.phase ?? 0));
    }
    y[i] = v;
  }
  return y;
}

/** 特征 → 整条曲线（叠加到 trend 上） */
export function synth(trend: Float64Array, p: VibParams & { active?: boolean; duration_s?: number }): Float64Array {
  const n = trend.length;
  const t = new Float64Array(n);
  for (let i = 0; i < n; i++) t[i] = i / FPS;
  const add = evalAt({ ...p, duration_s: p.duration_s ?? n / FPS }, t);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = trend[i] + add[i];
  return out;
}

/** 特征 → 稀疏锚点（相位对齐；ppc = 每周期点数） */
export function sparsePoints(
  p: VibParams & { active?: boolean; duration_s?: number },
  anchorPitch = 0, fps = FPS, ppc = 6, nFrames?: number,
  range?: { lo?: number; hi?: number },
): [number, number][] {
  const nf = nFrames ?? Math.round((p.duration_s ?? 0) * fps);
  const T = nf / fps;
  const ts: number[] = [0, T];
  if (p.onset_offset !== 0 && p.onset_dur_s > 0) ts.push(Math.min(p.onset_dur_s, T));
  if (p.active && p.depth_semitones > 0 && p.rate_hz > 0) {
    const period = 1 / p.rate_hz;
    // 相位对齐：让第一个采样点落在「峰」上。必须减掉 phase，
    // 否则采样点整体偏一个相位、线性插值就会削峰。
    const tw0 = (Math.PI / 2 - (p.phase ?? 0)) / (2 * Math.PI * p.rate_hz);
    const tw = ((tw0 % period) + period) % period;
    const step = period / ppc;
    let tt = p.start_s + tw;
    ts.push(p.start_s);
    while (tt <= T + 1e-9) { if (tt >= p.start_s) ts.push(tt); tt += step; }
  }
  if (p.tail_offset !== 0 && p.tail_dur_s > 0) ts.push(Math.max(T - p.tail_dur_s, 0));

  const lo = range?.lo ?? 0, hi = range?.hi ?? T;
  const uniq = [...new Set(ts.map((x) => Math.round(x * 1e6) / 1e6))]
    .filter((x) => x >= lo - 1e-9 && x <= hi + 1e-9);
  uniq.push(lo, hi);
  const sorted = [...new Set(uniq)].sort((a, b) => a - b);
  const ta = Float64Array.from(sorted);
  const y = evalAt({ ...p, duration_s: T }, ta);
  return sorted.map((x, i) => [x, y[i] - anchorPitch] as [number, number]);
}

/** 只替换 [t0,t1] 区间，区间外保留原点 */
export function mergePoints(
  oldPts: [number, number][], newPts: [number, number][], t0: number, t1: number,
): [number, number][] {
  const kept = oldPts.filter(([x]) => x < t0 - 1e-9 || x > t1 + 1e-9);
  const inner = newPts.filter(([x]) => x >= t0 - 1e-9 && x <= t1 + 1e-9);
  const all = [...kept, ...inner].sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const pt of all) {
    if (out.length && Math.abs(pt[0] - out[out.length - 1][0]) < 1e-6) out[out.length - 1] = pt;
    else out.push(pt);
  }
  return out;
}

/** 只改颤音时要重写的区间 = [min(旧start, 新start) − guard, T] */
export function vibratoSpan(
  oldP: { start_s: number; active?: boolean; depth_semitones?: number },
  newP: { start_s: number; active?: boolean; depth_semitones?: number },
  nFrames: number, fps = FPS, guard = 0.01,
): [number, number] {
  const T = nFrames / fps;
  // active 没显式给时，用 depth>0 推断（否则调用方漏传 active 会让区间塌到尾部）
  const isOn = (o: { active?: boolean; depth_semitones?: number }) =>
    o.active ?? ((o.depth_semitones ?? 0) > 0.05);
  const so = isOn(oldP) ? oldP.start_s : T;
  const sn = isOn(newP) ? newP.start_s : T;
  return [Math.max(Math.min(so, sn) - guard, 0), T];
}

export interface StandardizeResult {
  params: VibParams;
  /** 趋势（低通/二次），锚点是「相对它」的修正量 ⇒ 绝对音高 = trend + 锚点插值 */
  trend: Float64Array;
  curve: Float64Array;
  anchors: [number, number][];
  err: { mean: number; max: number; rms: number };
  n_frames: number;
}

/** 完整标准化：曲线 → 特征 → 标准化曲线 + 锚点 */
export function standardize(
  f0: Float64Array, opts?: { fps?: number; keepNoise?: boolean; ppc?: number; anchorPitch?: number },
): StandardizeResult {
  const fps = opts?.fps ?? FPS;
  const keepNoise = opts?.keepNoise ?? false;
  const ppc = opts?.ppc ?? 6;
  const anchorPitch = opts?.anchorPitch ?? 0;
  const n = f0.length;

  const e = extract(f0, fps);
  const params: VibParams = {
    depth_semitones: e.depth_semitones, rate_hz: e.rate_hz, start_s: e.start_s,
    fade_in_s: e.fade_in_s, fade_out_s: e.fade_out_s,
    onset_offset: e.onset_offset, onset_dur_s: e.onset_dur_s,
    tail_offset: e.tail_offset, tail_dur_s: e.tail_dur_s,
    phase: e.phase,
  };
  let clean = synth(e.trend, { ...params, active: e.active, duration_s: n / fps });

  if (keepNoise) {
    // 只加「与原曲线之差」的高频部分
    const resid = new Float64Array(n);
    for (let i = 0; i < n; i++) resid[i] = f0[i] - clean[i];
    const fast = new Float64Array(n);
    const lp = lowpass(resid, fps, 3);
    for (let i = 0; i < n; i++) fast[i] = resid[i] - lp[i];
    for (let i = 0; i < n; i++) clean[i] += fast[i];
  }

  const anchors = sparsePoints({ ...params, active: e.active, duration_s: n / fps }, anchorPitch, fps, ppc, n);
  let sum = 0, mx = 0, sq = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(clean[i] - f0[i]);
    sum += d; mx = Math.max(mx, d); sq += d * d;
  }
  return { params, trend: e.trend, curve: clean, anchors, err: { mean: sum / n, max: mx, rms: Math.sqrt(sq / n) }, n_frames: n };
}
