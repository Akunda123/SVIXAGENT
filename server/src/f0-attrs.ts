/**
 * f0-attrs.ts —— 9 特征 ⇄ SV1 的 12 个音高属性
 *
 * 权威依据（全部来自真机实测，不是猜的）：
 *   · skills/sv-scripting/references/08-pit-drawing.md（2580 行，§1–§12）
 *   · sv-daw-shell/docs/19-两代F0对照-SV1与SV2.md
 *   · svp-studio/src/vocoder/f0gen.js（23/23 自检通过的交付模块）
 *
 * ============================ 四条最容易被搞错的语义 ============================
 *
 * ① `dF0Vbr` 是【峰峰值】，不是单边幅度
 *    §8.3(B) 实测：dF0Vbr=1.5 → 读回 ±0.75 ⇒ 曲线单边幅度 = dF0Vbr/2
 *    有效幅度还要乘 `vibratoEnv`（automation，线性倍数，1=默认）
 *    ⇒ dF0Vbr = 2 × depth_semitones / vibratoEnv
 *
 * ② `pF0Vbr` 在 SV1 属性里单位是【弧度】(−π~π)；SV2 侧栏脚本是归一化 −1~1
 *    且脚本读取时【取负】：有效相位 = −pF0Vbr × π
 *    ⇒ 给定曲线的相位 φ（sin(2πrt + φ)）：SV1 属性 pF0Vbr = −φ（弧度）
 *
 * ③ `dF0Left` / `dF0Right` 的【符号只表示"是否反向"】，基准方向由相邻音决定：
 *      baseL = (无前音) ? −1 : (本音 > 前音 ? +1 : −1)     +1 = 上
 *      baseR = (无后音) ? +1 : (后音 > 本音 ? −1 : +1)
 *    §4 方向表（以 dF0>0 为基准）：
 *      前音 高/相同/低 → 左过渡 下/下/上
 *      后音 高/相同/低 → 右过渡 下/上/上
 *    ⇒ SV1 编码：dF0 = (想要的方向 === base) ? +幅度 : −幅度
 *
 * ④ SV1 的过渡是【三角凸起】(O−t,0)→(O+0.45t, d)→(O+t,0)；
 *    而 9 特征模型里的 onset 是"从某个偏移衰减回 0"的斜坡 ⇒ **形状不等价**，
 *    换算只能近似。想完全保真就走 SV2 曲线 / SV1 的 pitchDelta 通道（§1.4）。
 *
 * ============================ 另外两条写入纪律 ============================
 *  · SV1 属性是【稀疏】的：只写与默认不同的字段；恢复默认要写 NaN（不是 0）
 *  · `setPitchAutoMode(false)` 只能在"确实要写属性"时调 —— 否则会把自动音符
 *    静默改成手动，等于凭空改变演唱（§8.6「模式误切」）
 */

export interface NineFeatures {
  depth_semitones: number;
  rate_hz: number;
  start_s: number;
  fade_in_s: number;
  fade_out_s: number;
  onset_offset: number;
  onset_dur_s: number;
  tail_offset: number;
  tail_dur_s: number;
  /** 颤音相位（弧度），模型 = env·sin(2πr(t−s) + phase) */
  phase?: number;
}

/** SV1 的 12 个音高属性（Note#getAttributes 的字段） */
export interface Sv1PitchAttrs {
  tF0Offset: number;
  tF0Left: number;
  tF0Right: number;
  dF0Left: number;
  dF0Right: number;
  tF0VbrStart: number;
  tF0VbrLeft: number;
  tF0VbrRight: number;
  dF0Vbr: number;
  fF0Vbr: number;
  /** 弧度（−π ~ π） */
  pF0Vbr: number;
  /** 不是 Note 属性，是 NoteGroup 的 automation（线性倍数，1 = 默认） */
  vibratoEnv: number;
}

/** 相邻音上下文：决定 dF0Left/dF0Right 的基准方向 */
export interface NeighborContext {
  /** 前音音高（MIDI）；null = 句首 */
  prevPitch: number | null;
  /** 本音音高（MIDI） */
  curPitch: number;
  /** 后音音高（MIDI）；null = 句尾 */
  nextPitch: number | null;
}

export const MEASURED = {
  /** SV1 发声音高 = note.pitch + 1 半音（docs/19 §2） */
  SEMITONE_OFFSET: 1,
  /** 常数音分偏移（docs/19 §2：pitch63 → +43.6、pitch60 → +42.2） */
  OFFSET_CENTS: 43,
  /** dF0Vbr=1.0 → 单边幅度 48.5 音分 ⇒ 0.485 半音/单位（docs/19 §2 + f0gen.js） */
  DVBR_SCALE: 0.485,
  /** dF0Left=1.0 → 峰 +90.5 音分 ⇒ 0.905 半音/单位（§101） */
  DLEFT_SCALE: 0.905,
  /** dF0Right=1.0 → 峰 +90.5 音分 ⇒ 0.905 半音/单位（§107，2.0→190.4 ⇒ 0.952） */
  DRIGHT_SCALE: 0.905,
  /** 默认颤音（真机实测 ref-a63） */
  VIB_RATE_DEFAULT: 5.6,
  VIB_DEPTH_DEFAULT: 0.47,   // 单边幅度（半音）
  VIB_START_DEFAULT: 0.10,
  VIB_IN_DEFAULT: 0.40,
  VIB_OUT_DEFAULT: 0.20,
  /** 转音窗口实测表 [tF0Left, t10, t90]（§97.3 / §102.2） */
  GLIDE_TABLE: [
    [0.00, -0.066, -0.011],
    [0.10, -0.108, 0.002],
    [0.30, -0.135, 0.057],
    [0.60, -0.147, 0.085],
  ] as [number, number, number][],
} as const;

/** 脚本侧默认值（§5.1）—— 稀疏写入时"等于它就跳过" */
export const SCRIPT_DEFAULTS: Sv1PitchAttrs = {
  tF0Offset: 0,
  tF0Left: 0.07,
  tF0Right: 0.07,
  dF0Left: 0.15,
  dF0Right: 0.15,
  tF0VbrStart: 0.25,
  tF0VbrLeft: 0.20,
  tF0VbrRight: 0.20,
  dF0Vbr: 1,
  fF0Vbr: 5.5,
  pF0Vbr: 0,
  vibratoEnv: 1,
};

/** UI 范围（§2.1）；API 不 clamp，所以要我们自己在写入前夹 */
export const UI_RANGE: Record<string, [number, number]> = {
  tF0Offset: [-0.5, 0.5],
  tF0Left: [0.01, 0.5],
  tF0Right: [0.01, 0.5],
  dF0Left: [-6, 6],
  dF0Right: [-6, 6],
  tF0VbrStart: [0, 1],
  tF0VbrLeft: [0.02, 0.5],
  tF0VbrRight: [0.02, 0.5],
  dF0Vbr: [0, 2],
  fF0Vbr: [1, 10],
  pF0Vbr: [-Math.PI, Math.PI],
};

const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);

/** tF0Left 档位 → 该档的 90% 转音时长（秒） */
export function dur90Of(tF0Left: number): number {
  const T = MEASURED.GLIDE_TABLE;
  const n = T.length;
  if (tF0Left <= T[0][0]) return T[0][2] - T[0][1];
  if (tF0Left >= T[n - 1][0]) {
    const [t0, a0, b0] = T[n - 2];
    const [t1, a1, b1] = T[n - 1];
    const k = (tF0Left - t1) / (t1 - t0);
    return (b1 + (b1 - b0) * k) - (a1 + (a1 - a0) * k);
  }
  let i = 0;
  while (i + 1 < n && T[i + 1][0] < tF0Left) i++;
  const [t0, a0, b0] = T[i];
  const [t1, a1, b1] = T[i + 1];
  const u = (tF0Left - t0) / (t1 - t0);
  return (b0 + (b1 - b0) * u) - (a0 + (a1 - a0) * u);
}

/** 反查：想要 dur90 秒的转音 ⇒ tF0Left（表内二分，表尾线性外推） */
export function tF0LeftFromDur(dur90: number): number {
  if (!(dur90 > 0)) return 0;
  const top = dur90Of(0.6);
  if (dur90 > top) {
    return 0.6 + 0.3 * ((dur90 - top) / Math.max(top - dur90Of(0.3), 1e-6));
  }
  let lo = 0, hi = 0.6;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (dur90Of(mid) < dur90) lo = mid; else hi = mid;
  }
  return (lo + hi) / 2;
}

/** dF0Left 的基准方向（+1 = 上，−1 = 下）—— §2.1c 换算表 */
export function baseDirLeft(ctx: NeighborContext): 1 | -1 {
  if (ctx.prevPitch === null) return -1;
  return ctx.curPitch > ctx.prevPitch ? 1 : -1;
}

/** dF0Right 的基准方向（+1 = 上，−1 = 下） */
export function baseDirRight(ctx: NeighborContext): 1 | -1 {
  if (ctx.nextPitch === null) return 1;
  return ctx.nextPitch > ctx.curPitch ? -1 : 1;
}

export interface ConvertOptions {
  /** 颤音包络倍数（automation vibratoEnv）。默认 1 */
  vibratoEnv?: number;
  /** 过渡时间偏移 tF0Offset（秒）。默认 0；常用 −0.035（把峰点提前到两音之间） */
  tF0Offset?: number;
  /** 只做「属性模型能表达」的部分；超纲的形状进 warnings（默认 true） */
  strict?: boolean;
}

export interface ConvertResult {
  attrs: Sv1PitchAttrs;
  warnings: string[];
  /** 哪些部分超出 SV1 属性模型的可达区间（应改走 pitchDelta / SV2 曲线） */
  outOfModel: ("onset" | "tail" | "vibrato" | "none")[];
}

/**
 * 9 特征 → SV1 的 12 属性。
 *
 * ⚠️ 这是**有损**映射（SV1 属性模型只能表达）
 *     「每音一个左凸起 + 一个右凸起 + 一条恒定颤音 + 一个 offset」。
 */
export function nineToSv1Attrs(
  p: NineFeatures,
  ctx: NeighborContext,
  opts: ConvertOptions = {},
): ConvertResult {
  const strict = opts.strict ?? true;
  const env = opts.vibratoEnv ?? 1;
  const warnings: string[] = [];
  const outOfModel: ConvertResult["outOfModel"] = [];

  // ---- 颤音 6 项 ----
  // dF0Vbr 是峰峰值：曲线单边幅度 = dF0Vbr/2 × vibratoEnv
  let dF0Vbr = (2 * p.depth_semitones) / Math.max(env, 1e-6);
  if (dF0Vbr > UI_RANGE.dF0Vbr[1]) {
    warnings.push(
      `dF0Vbr 需要 ${dF0Vbr.toFixed(2)}，超 UI 上限 2；` +
      `可接受但偏大（API 不 clamp），或用 vibratoEnv 放大`);
    if (strict && dF0Vbr > 4) { dF0Vbr = 4; outOfModel.push("vibrato"); }
  }
  const fF0Vbr = clamp(p.rate_hz || MEASURED.VIB_RATE_DEFAULT, 1, 10);
  const tF0VbrStart = clamp(Math.max(p.start_s, 0), 0, 1);
  const tF0VbrLeft = clamp(Math.max(p.fade_in_s, 0.02), 0.02, 0.5);
  const tF0VbrRight = clamp(Math.max(p.fade_out_s, 0.02), 0.02, 0.5);
  // SV1 属性是【弧度】；有效相位 = −pF0Vbr ⇒ pF0Vbr = −phase
  const pF0Vbr = clamp(-(p.phase ?? 0), -Math.PI, Math.PI);

  // ---- 音头 ----
  // 方向：onset_offset > 0（从上方下来）= 上音头；< 0（从下方上来）= 下音头
  let dF0Left = 0;
  if (Math.abs(p.onset_offset) > 1e-6) {
    const mag = Math.abs(p.onset_offset) / MEASURED.DLEFT_SCALE;
    const wantDir: 1 | -1 = p.onset_offset > 0 ? 1 : -1;
    const base = baseDirLeft(ctx);
    // 同向写正、反向写负（SV1 语义：符号 = 是否反向）
    dF0Left = (wantDir === base ? 1 : -1) * mag;
    if (mag > 6) {
      warnings.push(`音头幅度 ${mag.toFixed(2)} 超 dF0Left 上限 6`);
      if (strict) { dF0Left = Math.sign(dF0Left) * 6; outOfModel.push("onset"); }
    }
  }

  // ---- 音尾 ----
  let dF0Right = 0;
  if (Math.abs(p.tail_offset) > 1e-6) {
    const mag = Math.abs(p.tail_offset) / MEASURED.DRIGHT_SCALE;
    const wantDir: 1 | -1 = p.tail_offset > 0 ? 1 : -1;
    const base = baseDirRight(ctx);
    dF0Right = (wantDir === base ? 1 : -1) * mag;
    if (mag > 6) {
      warnings.push(`音尾幅度 ${mag.toFixed(2)} 超 dF0Right 上限 6`);
      if (strict) { dF0Right = Math.sign(dF0Right) * 6; outOfModel.push("tail"); }
    }
    // 后音是自动模式/无音头参数时，不该为了挪峰点给后音写 tF0Offset（§12.5）
  }

  // ---- 转音时长 → tF0Left / tF0Right ----
  const tF0Left = clamp(tF0LeftFromDur(p.onset_dur_s), 0.01, 0.5);
  const tF0Right = clamp(tF0LeftFromDur(p.tail_dur_s), 0.01, 0.5);
  if (p.onset_dur_s > dur90Of(0.5) && p.onset_dur_s > 0) {
    warnings.push(
      `onset_dur ${p.onset_dur_s.toFixed(3)}s 超过实测表上限 ` +
      `(${dur90Of(0.5).toFixed(3)}s) ⇒ tF0Left 被夹到 0.5`);
  }

  // ---- tF0Offset（耦合旋钮：同时移动 pit1/pit2/pit3，§2.4-A）----
  const tF0Offset = clamp(opts.tF0Offset ?? 0, -0.5, 0.5);
  if (tF0Offset !== 0) {
    warnings.push(
      `tF0Offset=${tF0Offset} 会同时移动「前音音尾 / 左连接 / 本音音头」三段（跨段耦合）`);
  }

  // ---- 形状提醒：SV1 是三角凸起，不是衰减斜坡 ----
  if (Math.abs(p.onset_offset) > 1e-6) {
    warnings.push(
      "SV1 的音头是「三角凸起」(O−t,0)→(O+0.45t,d)→(O+t,0)；" +
      "9 特征的 onset 是「从偏移衰减回 0」的斜坡 ⇒ 形状有偏（近似换算）");
  }

  return {
    attrs: {
      tF0Offset, tF0Left, tF0Right, dF0Left, dF0Right,
      tF0VbrStart, tF0VbrLeft, tF0VbrRight,
      dF0Vbr, fF0Vbr, pF0Vbr, vibratoEnv: env,
    },
    warnings,
    outOfModel: [...new Set(outOfModel)] as ConvertResult["outOfModel"],
  };
}

/** 12 属性 → 9 特征（反向；用于把已有工程读成特征） */
export function sv1AttrsToNine(a: Partial<Sv1PitchAttrs>): {
  features: NineFeatures; warnings: string[];
} {
  const env = Number.isFinite(Number(a.vibratoEnv)) ? Number(a.vibratoEnv) : 1;
  const num = (v: unknown, d: number) => (Number.isFinite(Number(v)) ? Number(v) : d);
  const warnings: string[] = [];

  // dF0Vbr 峰峰值 → 单边幅度 = dF0Vbr/2 × env
  const depth = (num(a.dF0Vbr, 0) / 2) * env;

  // dF0Left/Right 的【绝对值】就是幅度；方向由相邻音决定 ⇒ 反向换算需要 ctx，
  // 这里只给幅度（带符号保留原始值，供调用方结合 ctx 解释）
  const f: NineFeatures = {
    depth_semitones: depth,
    rate_hz: num(a.fF0Vbr, MEASURED.VIB_RATE_DEFAULT),
    start_s: num(a.tF0VbrStart, 0),
    fade_in_s: num(a.tF0VbrLeft, MEASURED.VIB_IN_DEFAULT),
    fade_out_s: num(a.tF0VbrRight, MEASURED.VIB_OUT_DEFAULT),
    onset_offset: num(a.dF0Left, 0) * MEASURED.DLEFT_SCALE,
    onset_dur_s: dur90Of(num(a.tF0Left, 0)),
    tail_offset: num(a.dF0Right, 0) * MEASURED.DRIGHT_SCALE,
    tail_dur_s: dur90Of(num(a.tF0Right, 0)),
    // SV1 弧度，有效相位 = −pF0Vbr
    phase: -num(a.pF0Vbr, 0),
  };
  if (Math.abs(env - 1) > 1e-9) {
    warnings.push(`vibratoEnv=${env} 按线性倍数折进 depth（§101.1 实测 2.0→×1.97，近似线性）`);
  }
  warnings.push(
    "onset_offset / tail_offset 的【符号】在 SV1 里表示「是否反向」而不是方向本身；" +
    "要还原真实方向请看相邻音（baseDirLeft/baseDirRight）");
  return { features: f, warnings };
}

/**
 * 生成 SV1 的稀疏写入补丁：只保留与默认值不同的字段。
 * 恢复默认的字段写 `NaN`（§1.2 推论 3）。
 *
 * @param current 该音符当前的属性（可能为 {} 或含 NaN）
 */
export function sparsePatch(
  desired: Sv1PitchAttrs,
  current: Partial<Sv1PitchAttrs> = {},
  defaults: Partial<Sv1PitchAttrs> = SCRIPT_DEFAULTS,
): Record<string, number> {
  const patch: Record<string, number> = {};
  const eps = 1e-6;
  for (const k of Object.keys(desired) as (keyof Sv1PitchAttrs)[]) {
    if (k === "vibratoEnv") continue; // 这是 automation，不是 Note 属性
    const want = desired[k];
    const def = defaults[k] ?? 0;
    const cur = current[k];
    if (Math.abs(want - def) < eps) {
      // 目标等于默认：只有音符上残留了非默认值时才需要写 NaN 清掉
      if (cur !== undefined && Number.isFinite(Number(cur)) && Math.abs(Number(cur) - def) > eps) {
        patch[k] = NaN;
      }
      continue;
    }
    patch[k] = want;
  }
  return patch;
}

/** 「默认」SV1 行为（9 特征全 0 时的等价属性） */
export function defaultAttrs(): Sv1PitchAttrs {
  return {
    tF0Offset: 0, tF0Left: 0, tF0Right: 0, dF0Left: 0, dF0Right: 0,
    tF0VbrStart: MEASURED.VIB_START_DEFAULT,
    tF0VbrLeft: MEASURED.VIB_IN_DEFAULT,
    tF0VbrRight: MEASURED.VIB_OUT_DEFAULT,
    // 单边幅度 0.47 半音 ⇒ 峰峰值 = 2×0.47/0.485
    dF0Vbr: (2 * MEASURED.VIB_DEPTH_DEFAULT) / MEASURED.DVBR_SCALE,
    fF0Vbr: MEASURED.VIB_RATE_DEFAULT,
    pF0Vbr: 0,
    vibratoEnv: 1,
  };
}
