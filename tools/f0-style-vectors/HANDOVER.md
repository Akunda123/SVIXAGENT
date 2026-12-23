# 交接：F0 风格向量 + 205 代修复（2026-12-19）

## 1. 这个包里有什么

| 文件 | 内容 |
|---|---|
| `f0_style_vectors.json` + `index.js/.mjs` | **风格 → 32f 向量**（10 个风格，按用户定的顺序：流行・民族・日摇・欧美摇滚・美声・K-pop・爵士・戏剧・童声・流行抒情〔2026-12-23 新增，末尾〕）|
| `data.json` | **声库级 16 条**（15 条有 f0_fixed_style；缺 MEDIUM5·Minus 101）|
| `f0_style_vectors_by_voice.json` | 声库名 → 32f（15 条）|
| `phoneme_map_230_to_200.json` | 普通话 2.3.0→2.0.0 音素别名 55 条 |

风格字典里：美声→Lang Chuan，戏剧→Cheng Xiao 2（用户指定），民族→Zhao Tang，日摇→AVER AI 2，
流行→Muxin AI 2，K-pop→Shimon Topaz AI 2，爵士→Thiago，欧美摇滚→Ninezero 2，童声→Yun Quan 2。

## 2. 本轮（12-19）做的两件事

### 2.1 205 代声库的 F0 修好了

- **fp16 矩阵张量**（`tensor.rs`）：205 的 affine 权重 16B type id `3af790fd2c5bd8404834481cf6113401`，
  载荷 `rows:u32 | cols:u32 | fp16×rows*cols` → load 时转 f32 → FloatMatrix。
- **Conditional 配置 16 字节**（`conditional.rs`）：`[256,256,256,6]`；取前 3 个，第 4 个(6)忽略（语义未知）。
- 验证：Zhao Tang / Ting Yue / Thiago / Lang Chuan 205 全部 render-score rc=0（此前 prepare 挂 Affine）。
- ⚠️ 未跟 SV2 输出逐位对（fp16 假设 + 忽略的第 4 字）。

### 2.2 音素：205 的 phone set 原生就是 2.3.0 新命名

- resolve-phone 205：mandarin `sh` → local 51 fricative · `ir` → 15 vowel · french `an` → 17 vowel/`A~`
  （都是 native，fallback false）；旧拼法 `s\`` / `i\`` 在 205 本地表里**查不到**。
- 新语种（法/德/意/葡）token 在 205 声库直接 render 通过：`eu- an ue dz -a`。
- 200 代声库（旧命名）→ 走 `phones.rs` 里的 55 条别名兜底（`MANDARIN_2_3_ALIASES`；
  3 个特例 `ir→i\``、`r→z\``、`-r→r\``）。
- 详见 `docs/F0-205代与音素-交接-2026-12-19.md`。

## 3. 背景 / 验证（前情）

- RynthV（github.com/cubeww/rynthv，commit 45efc7e）= SV2 2.3.1 的 F0 实现（常量级 + 同声库数值级验证）。
- 验证数字（同声库 Mo Xu、identity、对齐后）：baseline .988/.986 · 改 pitch .985/.991 ·
  改 duration .976/.991 · vibratoEnv=0 .998/.997 · retake .959/.995 · li .983；ma .708 / na .821 ✗（鼻音 onset 未解）。
- 详见 `docs/F0风格向量-交接-2026-12-18.md`、`sv-daw-shell/docs/39` §1484–§1522。
