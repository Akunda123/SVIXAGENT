/**
 * ITU-R BS.1770-4 integrated loudness (LUFS) — pure TS, no deps.
 * K-weighting (high-shelf 1681.97 Hz +4 dB, RLB high-pass 38.14 Hz) via pyloudnorm's
 * analog-prototype bilinear design (works at any sample rate).
 * Gating: 400 ms blocks, 75% overlap (100 ms hop), absolute -70 LUFS, relative -10 LU.
 */
export interface LufsResult { integratedLufs: number | null; lufsMethod: string; lufsBlocks: number }

function kWeightCoeffs(sr: number) {
  // ---- stage 1: high shelf (G=4 dB, Q=0.7071752369554196, fc=1681.974450955533)
  let G = 4.0, Q = 0.7071752369554196, fc = 1681.974450955533;
  let K = Math.tan(Math.PI * fc / sr);
  const Vh = Math.pow(10, G / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const hs_b0 = (Vh + Vb * K / Q + K * K) / a0, hs_b1 = 2 * (K * K - Vh) / a0, hs_b2 = (Vh - Vb * K / Q + K * K) / a0;
  const hs_a1 = 2 * (K * K - 1) / a0, hs_a2 = (1 - K / Q + K * K) / a0;
  // ---- stage 2: high pass (Q=0.5003270373238773, fc=38.13547087602444)
  Q = 0.5003270373238773; fc = 38.13547087602444;
  K = Math.tan(Math.PI * fc / sr);
  a0 = 1 + K / Q + K * K;
  const hp_b0 = 1, hp_b1 = -2, hp_b2 = 1;
  const hp_a1 = 2 * (K * K - 1) / a0, hp_a2 = (1 - K / Q + K * K) / a0;
  return { hs_b0, hs_b1, hs_b2, hs_a1, hs_a2, hp_b0, hp_b1, hp_b2, hp_a1, hp_a2 };
}

function filter(x: Float32Array, b0: number, b1: number, b2: number, a1: number, a2: number): Float32Array {
  const y = new Float32Array(x.length); let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) { const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v; }
  return y;
}

export function integratedLufs(signal: Float32Array, sr: number): LufsResult {
  const c = kWeightCoeffs(sr);
  const a = filter(signal, c.hs_b0, c.hs_b1, c.hs_b2, c.hs_a1, c.hs_a2);
  const y = filter(a, c.hp_b0, c.hp_b1, c.hp_b2, c.hp_a1, c.hp_a2);
  const block = Math.round(0.4 * sr), hop = Math.round(0.1 * sr);
  if (y.length < block) return { integratedLufs: null, lufsMethod: 'ITU-R BS.1770-4 (block<0.4s)', lufsBlocks: 0 };
  const zs: number[] = [];
  for (let s = 0; s + block <= y.length; s += hop) { let sum = 0; for (let i = s; i < s + block; i++) sum += y[i] * y[i]; zs.push(sum / block); }
  const toL = (z: number) => -0.691 + 10 * Math.log10(z + 1e-20);
  const abs = zs.filter(z => toL(z) > -70);
  if (!abs.length) return { integratedLufs: null, lufsMethod: 'ITU-R BS.1770-4', lufsBlocks: 0 };
  const relThr = toL(abs.reduce((x, z) => x + z, 0) / abs.length) - 10;
  const keep = abs.filter(z => toL(z) > relThr);
  const lufs = keep.length ? toL(keep.reduce((x, z) => x + z, 0) / keep.length) : null;
  return { integratedLufs: lufs === null ? null : Math.round(lufs * 10) / 10, lufsMethod: 'ITU-R BS.1770-4 (K-weighting, 400ms/75% gate, mono)', lufsBlocks: keep.length };
}
