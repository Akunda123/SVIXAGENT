// sv2-static-pitch.cjs — port of 《[SV2]音符属性侧栏.js》`_svStatic*` (SigmoidGaussianPitchModel).
// 仅用于 SV2 把 scriptData 的 tF0 属性 → 音高线 (PitchControlCurve) 的采样：
//   简化（用户 2026-12-21）：音头音尾走 pitchDelta ⇒ dF0Left = dF0Right = 0；不写 tF0Offset ⇒ off = 0
//   patch_k(t) = P_k + (P_nx−P_k)·σ(10x/(TL_nx+TR_k))    x = t − end_k
//   out_k(t)   = w_up·patch_k + (1−w_up)·patch_{k−1},  w_up = 0.5−0.5cos(π(t−onset_k)/dur_k)
//   最后音：TL = 6.25/bpm, P_nx = P_k
//   vibrato: 0.5·dF0Vbr·sin(2π f dt + p)·min(1, dt/L, (end−t)/R), L/R ≥ floorT = 0.46875/bpm
//   linked[k] = |onset_k − end_{k−1}| ≤ 1e-5
'use strict';
function sig(x) { if (x <= -10) return 0; if (x >= 10) return 1; return 1 / (1 + Math.exp(-x)); }
function gauss(z) { return Math.exp(-0.5 * z * z); }

/** items: [{onset, end, dur, pitch, tF0Left, tF0Right, tF0VbrStart, tF0VbrLeft, tF0VbrRight, dF0Vbr, fF0Vbr, pF0Vbr, linked}] (seconds) */
function buildModel(items, bpm) {
  const its = items.map(x => ({ tF0Left: 0.07, tF0Right: 0.07, tF0VbrStart: 0, tF0VbrLeft: 0, tF0VbrRight: 0, dF0Vbr: 0, fF0Vbr: 5, pF0Vbr: 0, ...x }));
  for (let i = 1; i < its.length; i++) its[i].linked = Math.abs(its[i].onset - its[i - 1].end) <= 1e-5;
  if (its.length) its[0].linked = false;
  return { items: its, bpm: bpm || 120, floorT: 0.46875 / (bpm || 120) };
}

function patch(M, k, t) {
  const it = M.items[k];
  const cont = (k + 1 < M.items.length) && M.items[k + 1].linked;
  let TL, TR = it.tF0Right, Pn;
  if (cont) { const nx = M.items[k + 1]; TL = nx.tF0Left; Pn = nx.pitch; }
  else { TL = 6.25 / M.bpm; Pn = it.pitch; }
  const x = t - it.end;
  return it.pitch + (Pn - it.pitch) * sig(10 * x / (TL + TR));
}

function vib(it, t, floorT) {
  const st = Math.max(it.tF0VbrStart || 0, 0);
  if (it.dur <= st) return 0;
  const vs = it.onset + st;
  if (t < vs || t >= it.end) return 0;
  const dt = t - vs;
  const L = Math.max(it.tF0VbrLeft || 0, floorT), R = Math.max(it.tF0VbrRight || 0, floorT);
  const env = Math.min(1, dt / L, (it.end - t) / R);
  return 0.5 * (it.dF0Vbr || 0) * Math.sin(2 * Math.PI * dt * (it.fF0Vbr || 0) + (it.pF0Vbr || 0)) * env;
}

function inNote(M, k, t) {
  const it = M.items[k];
  const pk = patch(M, k, t);
  if (k === 0 || !it.linked) return pk;
  const u = (t - it.onset) / it.dur;
  const wUp = 0.5 - 0.5 * Math.cos(Math.PI * u);
  return wUp * pk + (1 - wUp) * patch(M, k - 1, t);
}

function pitchAt(M, t, vibScale) {
  const items = M.items, N = items.length;
  if (N === 0) return 0;
  if (t < items[0].onset) return items[0].pitch;
  let k = 0, lo = 0, hi = N - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (items[mid].onset <= t) { k = mid; lo = mid + 1; } else hi = mid - 1; }
  const it = items[k];
  let base;
  if (t < it.end) base = inNote(M, k, t);
  else if (k === N - 1 && t < it.end + it.dur) base = patch(M, k, t);
  else base = inNote(M, k, it.end);
  return base + vib(it, t, M.floorT) * (vibScale == null ? 1 : vibScale);
}

module.exports = { buildModel, pitchAt };
