---
name: sv-f0-tune
description: F0 调声（音高线）流程：SV1 的 pitchDelta 锚点 + tF0 静态式、音头音尾锚点、量化拆音、权重 LLM（DeepSeek→wmul）、vibratoEnv；SV2 改 note.scriptData（tF0* + isManual）+ 音头音尾仍用 pitchDelta；ACE = 原生 vibrato + anchor 绝对音高。触发：F0、音高线、pitchDelta、锚点、音头音尾、颤音、vibratoEnv、tF0、dF0Vbr、拆音、量化、权重、音高线调到 SV2 / ACE。
version: 1.0.0
---

# sv-f0-tune —— 调声（F0 音高线）

## SV1：`SVAgent\electron\src\f0-compute.cjs`（electron 内部模块）+ `tools\automix\`
- 输入：取音符、渲染 F0、量 dev → 规则：
  - **量化拆音**：quant 1/16（0.25 拍）；短音符阈值（≤ 不拆；2×/4× 档）；two-part 拆、newPitch=round(pitch+mean dev/100)
  - **音头尖 / 音尾斜率**：音头按斜率法（尖）、音尾镜像；段尾峰在 end；`endQ−0.0005` 防撞；`-` 的**连接处**不写音头音尾（不是整个音符）：`-` 音符的音头不写；下一个音符是 `-` 且相连时，本音符的音尾也不写；`-` 的尾巴后面若是正常音符 → 照写音尾（vibratoEnv 照旧）
  - **权重**：DeepSeek(sv 语料 LLM) 给每个音 `weight` → `wmul = clamp(w/0.54, 0.6, 1.2)` 乘 4 处（音头/音尾/vibratoEnv/dF0Vbr）；**<4.5Hz 颤音不加权**
  - 写前先清 pitchDelta（removeAll）再写锚点
- 结果（烟火2 最终）：585 音符 · pitchDelta 2889 锚点 · vibratoEnv 9047 · scriptData 363

## 坑
- 权重索引：一次拆了 12 个 → 581→585 的 index 会错位（要对齐后重算）
- HTML 窗口（f0-style）：只传 {quant,minLen}，weights / split checkbox 没接线
- 心跳过期 / 桥忙时写会失败
- 先拆后算的次序（勾拆分要「先拆 → 重新取 notes/index → 后面全按拆后算」）尚未实现

## SV2（2026-12-21 计划 → `tunelab-router\src\sv2\pitch.mjs`）
- 结构：SV2 的 `tracks[].mainGroup.notes[].scriptData` 仍是同一批键
  `tF0Left tF0Right tF0VbrStart tF0VbrLeft tF0VbrRight dF0Left dF0Right dF0Vbr pF0Vbr fF0Vbr tF0Offset`
  - **必须 `isManual: true`**；`vbrMode:'pct'` → tF0Vbr* 是百分比（默认秒）
  - 项目级 `legacyD0Semantics`（SV.getProject().setScriptData）true = SV1(1210) 方向取负语义
  - SV2 还有 `library[*].parameters.pitchDelta = {mode:'cubic',points:[tick,val,…]}`（平铺）；`pitchControls` 是手绘曲线（不动）
- 分工：**scriptData 的 tF0 属性（含 vibrato）出音高线；音头音尾继续 pitchDelta**
  - `sv2NoteScriptData(attrs)` / `applySv2PitchAttrs(svp, items)`（按 onset+duration 匹配，遍历 tracks[].mainGroup + library）
  - `applySv2PitchDelta(svp, pts)` / `applySv2Pitch(svp, items, pts)`
  - `computeHeadTailPitchDelta(...)`：SV1 computePitchDelta 只保留音头/音尾窗口（默认各 50ms）
- 还没接：SV2 slice 生成器、pipeline 分支

## ACE（`tunelab-router\src\ace\vibrato-anchor.mjs`）
- **ACE 颤音 = ACE 原生 `note.vibrato`**：`{startPos, frequency(Hz), amplitude(峰峰值半音), phase, attackRatio, attackLevel, releaseRatio, releaseLevel}`（ratio×音符时长=斜坡秒）
- **音头音尾 = anchor 绝对音高**：`{type:'anchor', points:[tick, 绝对音高,…], pointsVUV:[0/1…]}`（不是 delta）
- `tlVibratoToAce(v, note)` / `anchorEntryHeadTail({...})` / `upsertAnchorEntry(entries, entry)`

## UI 入口
- 聊天框工具栏（导出记录 ⇩ 按钮旁边）新增 **F0** 按钮 → `orb.html #chat-f0` → `window.akdagent.openF0()` → `orb-preload.js` → `ipcRenderer.send('akdagent-open-f0')` → `main.js` → `f0StyleWindow.openF0StyleWindow({BrowserWindow})`；已开则 show/focus

## SV2：音符属性（scriptData）→ 静态式音高线（2026-12-21 搬完整套侧栏 JS）

- 原 `[SV2]音符属性侧栏.js` 的静态式搬在 `SVAgent\electron\src\sv2-static-pitch.cjs`（buildModel / pitchAt；dF0Left=Right=0、tF0Offset=0 的简化，因为音头音尾走 pitchDelta）。
- **写属性**（F0 窗口「计算」→ `f0-compute.compute`）：每个音符 `note:setScriptData("tF0VbrStart","tF0VbrLeft","tF0VbrRight","dF0Vbr","fF0Vbr")`，再 `setScriptData("isManual", true)`、`removeScriptData("vbrMode")`（秒制）、`setScriptData("pF0Vbr", 0)`。
- **写线**：同一 compute 分支，用刚写的属性 + 静态式逐音符算 curve → `addPitchControl(PitchControlCurve)`（x=相对 note onset 的 blick，y=相对音高半音；**要乘 vibratoEnv 自动化值**，同 svStaticPitchAt 的 `_p + _vb*_v`）。
- ~~**只重画（不重算 F0）**~~ ⛔ **2026-12-23 已删**（用户定：调试用，正式版不保留；F0 窗口「重画音高线」按钮 / ipc `akdagent-f0-redraw` / `redrawFromScriptData` 全删）。
- 已搬：完整 `RemovePitch`（left/middle/right 拆段 + 边界插值 + 无效曲线清理；Lua `_removePitch(g,b1,b2)`，写线前调）、`noParamRanges`（isManual!==true 的音符区间不写点）、`onlyNotes`（有选中就只渲染选中的）、`vbrMode='pct'`（百分比→秒）、`remove0`/非法 pos 清理。
- 没搬：小工具（switchVbrUnit、findPreviousNote/NextNote、onSelectionChanged 等）。


### ⚠️ SV1 与 SV2 是两条完全不同的路，别混
- **SV1**：**先** `note:setPitchAutoMode(false)`（手动音符）**再** `note:setAttributes({tF0VbrStart,…dF0Vbr,fF0Vbr})` 写音符属性（顺序不能反——auto 音符上属性写不进去）；**不需要主动画音高线**（没有 PitchControlCurve 这一步；音高线 = pitchDelta 自动化 + 引擎按属性算）。
- **SV2**：`note:setScriptData("tF0Vbr…"/"dF0Vbr"/"fF0Vbr")` + `setScriptData("isManual", true)` + `removeScriptData("vbrMode")`，**再由静态式算出 PitchControlCurve 写进音高线**（`addPitchControl`）；写前 `_removePitch` 清旧线。


### SV2 侧栏脚本：由 agent 负责安装（不打 zip）
- 源：`%APPDATA%\Dreamtonics\Synthesizer V Studio 2\scripts\AKD\[SV2]音符属性侧栏.js`（已装在 SV2 scripts\AKD）
- agent 安装 = 把脚本 copy 到 SV2 的 `scripts\AKD\` 目录（用户同意后再做）；装好/更新后请用户在 SV2 脚本面板 **刷新脚本** 即可，不打包 zip。
- 用户也可以在 SV2 侧栏手动改：选中音符 → 侧栏调 tF0 参数 → 应用 → 脚本按静态式重画该段音高线。


## ACE：F0 原封不动画到 drawn pitch（终稿 2026-12-21）
- ACE 工程音素：`acestudio-cli phoneme list --clip <uuid> --range-begin 0t --range-end <end>t --range-scope clip-local --json`（phonemes 是拼音声母/韵母）
- 近似映射到 SV mandarin token（声母同；韵母拆）：ai→a -i, an→a -n, ang→aa ng, ei→ee -i, en→e -n, eng→e/ ng, er→a -r, ian→iae -n, iang→iaa ng, ii→iz, iii→ir, in→i -n, ing→i ng, iou→iu, ong→o ng, uan→ua -n, uang→uaa ng, uei→ue -i, uen→ue/ -n, van→va -n；a e ao ou i ia iao ie u ua uo v ve 原样
- 拼 ExplicitScore（pos/1200=秒；无音素音符沿用前尾 token）→ `f0-synth.exe render-score … --voice …\205` → dump
- tick = round((k*0.005 − 0.5) * 1200)；值 = dump.pitch 绝对半音（原样，不做任何加工）
- `acestudio-cli vocalpitch write --clip-uuid <uuid> --points @pts.json --json -y`；**一次写 44k 点会超时 → 分 1500 点/段**（每段会在边界留 [tick,null] gap 标记，读回 44480 值点一致 + 29 个 null）
- 不要用 set-vibrato / 权重（用户：ACE 就原封 F0）
- 产物：SVAgent\tools\automix\ace-f0-test\；收尾：docs\ACE-F0-收尾-2026-12-21.md

### ACE F0 = 纯 agent（不要用 F0 网页窗口）
- 一条命令：`node C:\Users\wujichao\Documents\SVAgent\tools\automix\ace-f0.cjs [--track 0] [--clip <uuid>] [--dry]`
  做的事：`acestudio-cli clip list / clip note-content / phoneme list` → ACE→SV 音素近似映射 → ExplicitScore → f0-synth.exe → 原始 F0 → `vocalpitch write` 分 1500 点段 → 读回比对。
- F0 窗口（f0-style.html / f0-compute）只服务 SV1/SV2（pitchDelta / scriptData / PitchControlCurve），ACE 没有也不留入口。
- 不做 vibrato 属性 / 权重 / 音头音尾锚点（ACE 就原封 F0）。
