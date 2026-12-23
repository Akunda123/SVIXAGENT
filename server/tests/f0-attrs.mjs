// tests/f0-attrs.mjs —— 9 特征 ⇄ SV1 12 属性的换算
//
// 判据全部来自 skills/sv-scripting/references/08-pit-drawing.md 的实测结论。

import {
  nineToSv1Attrs, sv1AttrsToNine, sparsePatch, defaultAttrs,
  baseDirLeft, baseDirRight, dur90Of, tF0LeftFromDur,
  MEASURED, SCRIPT_DEFAULTS,
} from "../dist/f0-attrs.js";

let fail = 0;
const ok = (name, cond, detail = "") => {
  if (!cond) { fail++; console.log(`  ❌ ${name} ${detail}`); }
  else console.log(`  ✅ ${name} ${detail}`);
};
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

console.log("=== 1. 基准方向（§2.1c / §4 方向表）===");
{
  // 前音低（本音更高）→ baseL = +1（上）
  ok("前音低 → 左基准向上", baseDirLeft({ prevPitch: 60, curPitch: 64, nextPitch: null }) === 1);
  // 前音高（本音更低）→ baseL = -1（下）
  ok("前音高 → 左基准向下", baseDirLeft({ prevPitch: 68, curPitch: 64, nextPitch: null }) === -1);
  // 前音相同 → 下
  ok("前音相同 → 左基准向下", baseDirLeft({ prevPitch: 64, curPitch: 64, nextPitch: null }) === -1);
  // 无前音 → -1
  ok("无前音 → 左基准向下", baseDirLeft({ prevPitch: null, curPitch: 64, nextPitch: null }) === -1);

  // 后音低（本音更高）→ baseR = +1（上）
  ok("后音低 → 右基准向上", baseDirRight({ prevPitch: null, curPitch: 64, nextPitch: 60 }) === 1);
  // 后音高 → -1（下）
  ok("后音高 → 右基准向下", baseDirRight({ prevPitch: null, curPitch: 64, nextPitch: 68 }) === -1);
  // 后音相同 → +1（上）
  ok("后音相同 → 右基准向上", baseDirRight({ prevPitch: null, curPitch: 64, nextPitch: 64 }) === 1);
  // 无后音 → +1
  ok("无后音 → 右基准向上", baseDirRight({ prevPitch: null, curPitch: 64, nextPitch: null }) === 1);
}

console.log("\n=== 2. dF0Vbr 是峰峰值（§8.3B：1.5 → ±0.75）===");
{
  const p = {
    depth_semitones: 0.75, rate_hz: 6, start_s: 0, fade_in_s: 0.2, fade_out_s: 0.2,
    onset_offset: 0, onset_dur_s: 0, tail_offset: 0, tail_dur_s: 0, phase: 0,
  };
  const r = nineToSv1Attrs(p, { prevPitch: null, curPitch: 60, nextPitch: null });
  ok("单边 0.75 → dF0Vbr ≈ 1.5", near(r.attrs.dF0Vbr, 1.5, 1e-6), `得到 ${r.attrs.dF0Vbr.toFixed(4)}`);

  // 带 vibratoEnv：幅度要除以包络
  const r2 = nineToSv1Attrs(p, { prevPitch: null, curPitch: 60, nextPitch: null }, { vibratoEnv: 2 });
  ok("vibratoEnv=2 时 dF0Vbr 减半", near(r2.attrs.dF0Vbr, 0.75, 1e-6), `得到 ${r2.attrs.dF0Vbr.toFixed(4)}`);
}

console.log("\n=== 3. pF0Vbr 是弧度且取负 ===");
{
  const mk = (ph) => ({
    depth_semitones: 0.5, rate_hz: 6, start_s: 0, fade_in_s: 0.2, fade_out_s: 0.2,
    onset_offset: 0, onset_dur_s: 0, tail_offset: 0, tail_dur_s: 0, phase: ph,
  });
  const r = nineToSv1Attrs(mk(0.6), { prevPitch: null, curPitch: 60, nextPitch: null });
  ok("phase=0.6 → pF0Vbr=−0.6（弧度）", near(r.attrs.pF0Vbr, -0.6, 1e-9), `${r.attrs.pF0Vbr}`);
  const r2 = nineToSv1Attrs(mk(Math.PI), { prevPitch: null, curPitch: 60, nextPitch: null });
  ok("phase=π → pF0Vbr=−π", near(r2.attrs.pF0Vbr, -Math.PI, 1e-9), `${r2.attrs.pF0Vbr.toFixed(4)}`);
  // 往返
  const back = sv1AttrsToNine({ pF0Vbr: -0.6 });
  ok("往返：pF0Vbr=−0.6 → phase=0.6", near(back.features.phase, 0.6, 1e-9), `${back.features.phase}`);
}

console.log("\n=== 4. 符号 = 「是否反向」（不是方向本身）===");
{
  const mk = (off) => ({
    depth_semitones: 0, rate_hz: 6, start_s: 0, fade_in_s: 0.2, fade_out_s: 0.2,
    onset_offset: off, onset_dur_s: 0.07, tail_offset: 0, tail_dur_s: 0,
  });
  // 前音低（基准上），想要"上音头"（offset>0）⇒ 同向 ⇒ 正
  let r = nineToSv1Attrs(mk(2.0), { prevPitch: 60, curPitch: 64, nextPitch: null });
  ok("基准上 + 上音头 → dF0Left>0", r.attrs.dF0Left > 0, `${r.attrs.dF0Left.toFixed(3)}`);
  // 前音高（基准下），想要"上音头" ⇒ 反向 ⇒ 负
  r = nineToSv1Attrs(mk(2.0), { prevPitch: 68, curPitch: 64, nextPitch: null });
  ok("基准下 + 上音头 → dF0Left<0", r.attrs.dF0Left < 0, `${r.attrs.dF0Left.toFixed(3)}`);
  // 前音低（基准上），想要"下音头" ⇒ 反向 ⇒ 负
  r = nineToSv1Attrs(mk(-2.0), { prevPitch: 60, curPitch: 64, nextPitch: null });
  ok("基准上 + 下音头 → dF0Left<0", r.attrs.dF0Left < 0, `${r.attrs.dF0Left.toFixed(3)}`);
  // 幅度：2.0 半音 / 0.905 ≈ 2.21
  ok("幅度 = |offset| / 0.905", near(Math.abs(r.attrs.dF0Left), 2.0 / MEASURED.DLEFT_SCALE, 1e-6),
     `${Math.abs(r.attrs.dF0Left).toFixed(4)}`);
}

console.log("\n=== 5. 转音时长表（§97.3 实测表）===");
{
  ok("tF0Left=0 → dur90≈55ms", near(dur90Of(0), 0.055, 1e-9), `${dur90Of(0).toFixed(4)}`);
  ok("tF0Left=0.1 → dur90≈110ms", near(dur90Of(0.1), 0.110, 1e-9), `${dur90Of(0.1).toFixed(4)}`);
  ok("tF0Left=0.3 → dur90≈192ms", near(dur90Of(0.3), 0.192, 1e-9), `${dur90Of(0.3).toFixed(4)}`);
  ok("tF0Left=0.6 → dur90≈232ms", near(dur90Of(0.6), 0.232, 1e-9), `${dur90Of(0.6).toFixed(4)}`);
  // 往返
  const t = tF0LeftFromDur(0.14);
  ok("dur90=0.14 → tF0Left 往返", near(dur90Of(t), 0.14, 1e-4), `t=${t.toFixed(4)} dur90=${dur90Of(t).toFixed(5)}`);
  // 常见工程值 0.07 秒 ≈ 93.5ms
  ok("tF0Left=0.07 → dur90≈93.5ms", near(dur90Of(0.07), 0.0935, 0.002), `${dur90Of(0.07).toFixed(4)}`);
}

console.log("\n=== 6. 往返：9 → 属性 → 9 ===");
{
  const p = {
    depth_semitones: 0.65, rate_hz: 6.2, start_s: 0.3, fade_in_s: 0.25, fade_out_s: 0.2,
    onset_offset: -1.4, onset_dur_s: 0.07, tail_offset: 0.9, tail_dur_s: 0.068, phase: 0.4,
  };
  const r = nineToSv1Attrs(p, { prevPitch: 62, curPitch: 64, nextPitch: 60 });
  const back = sv1AttrsToNine(r.attrs);
  const f = back.features;
  ok("depth 往返", near(f.depth_semitones, p.depth_semitones, 1e-6),
     `${p.depth_semitones} → ${f.depth_semitones.toFixed(6)}`);
  ok("rate 往返（1~10 内）", near(f.rate_hz, p.rate_hz, 1e-6), `${f.rate_hz}`);
  ok("phase 往返", near(f.phase, p.phase, 1e-6), `${f.phase.toFixed(6)}`);
  ok("onset 幅度往返（方向靠 ctx 解释，比较绝对值）",
     near(Math.abs(f.onset_offset), Math.abs(p.onset_offset), 1e-4),
     `${Math.abs(p.onset_offset)} → ${Math.abs(f.onset_offset).toFixed(4)}`);
  ok("onset 时长往返（表内近似）", Math.abs(f.onset_dur_s - p.onset_dur_s) < 0.02,
     `${p.onset_dur_s} → ${f.onset_dur_s.toFixed(4)}`);
}

console.log("\n=== 7. 稀疏写入（§1.2 推论 3）===");
{
  const desired = { ...defaultAttrs(), dF0Left: -2.0, tF0Offset: 0 };
  // 默认值就是默认 ⇒ 不写
  const curClean = {};
  const patch1 = sparsePatch(desired, curClean);
  ok("与默认相同的字段不进补丁", !("tF0Left" in patch1) || Math.abs((patch1.tF0Left ?? 0) - 0) < 1e-9,
     `补丁键: ${Object.keys(patch1).join(",")}`);
  ok("非默认字段进补丁", "dF0Left" in patch1, `dF0Left=${patch1.dF0Left}`);

  // 音符上有残留旧值、目标回到默认 ⇒ 写 NaN
  const curDirty = { tF0Offset: -0.2 };
  const patch2 = sparsePatch(desired, curDirty);
  ok("目标=默认但音符有残留 ⇒ 写 NaN", Number.isNaN(patch2.tF0Offset), `tF0Offset=${patch2.tF0Offset}`);
  ok("vibratoEnv 不进 Note 属性补丁", !("vibratoEnv" in patch1));
}

console.log("\n=== 8. 夹取与告警 ===");
{
  const p = {
    depth_semitones: 1.6, rate_hz: 20, start_s: 1.7, fade_in_s: 0.01, fade_out_s: 3.0,
    onset_offset: 8.0, onset_dur_s: 2.0, tail_offset: -8.0, tail_dur_s: 0.001,
  };
  const r = nineToSv1Attrs(p, { prevPitch: 60, curPitch: 64, nextPitch: 68 });
  ok("fF0Vbr 夹到 10", r.attrs.fF0Vbr <= 10, `${r.attrs.fF0Vbr}`);
  ok("tF0VbrStart 夹到 ≤1", r.attrs.tF0VbrStart <= 1, `${r.attrs.tF0VbrStart}`);
  ok("tF0VbrLeft 夹到 ≥0.02", r.attrs.tF0VbrLeft >= 0.02, `${r.attrs.tF0VbrLeft}`);
  ok("dF0Left 夹到 ≤6", Math.abs(r.attrs.dF0Left) <= 6, `${r.attrs.dF0Left.toFixed(3)}`);
  ok("产生告警", r.warnings.length > 0, `${r.warnings.length} 条`);
  ok("标记超纲（onset/tail）", r.outOfModel.includes("onset") && r.outOfModel.includes("tail"),
     r.outOfModel.join(","));
}

console.log("\n=== 9. 形状不等价的告警（不许静默）===");
{
  const p = {
    depth_semitones: 0.5, rate_hz: 6, start_s: 0, fade_in_s: 0.2, fade_out_s: 0.2,
    onset_offset: -1.0, onset_dur_s: 0.07, tail_offset: 0, tail_dur_s: 0,
  };
  const r = nineToSv1Attrs(p, { prevPitch: 66, curPitch: 64, nextPitch: null });
  const hasShapeWarn = r.warnings.some((w) => w.includes("三角凸起"));
  ok("明确告警：SV1 是三角凸起、9 特征是斜坡", hasShapeWarn);
}

console.log(`\n${fail === 0 ? "全部通过" : `${fail} 项失败`}`);
process.exit(fail === 0 ? 0 : 1);
