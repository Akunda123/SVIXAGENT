# f0-style-vectors — 风格 → F0 的固定风格向量（+ 声库级数据）

`f0_style_vectors.json`：**10 个风格 → 32 × f32** 的 `fixed_style`（RynthV `F0Stage.fixed_style`）。
（2026-12-23 新增「流行抒情」；键序末尾。）
`index.js` / `index.mjs` 是 **风格 key** 的入口：

```js
const sv = require('./tools/f0-style-vectors');
sv.STYLES;                 // ['流行','民族','日摇','欧美摇滚','美声','K-pop','爵士','戏剧','童声']
sv.F0_STYLE_DIM;           // 32
sv.getF0Style('流行');      // number[32]（拷贝；未知风格抛错）
sv.styleMap(); sv.cosine(a,b); sv.cosineMatrix(); sv.nearest('美声',3);
```

（顺序 = 用户 2026-12-19 定的顺序，与 electron 的 f0-style 窗口一致。）

## 还有（声库级，dev-only，含声库名）

- `data.json` — **16 条声库**（`name/alias/style/rate_hz/depth_cents/.../uuid/ver/status/f0_fixed_style`），**15 条有向量**
  （缺 1：101 代走 SV1-compatible F0 路，没有 `fixed_style`）。
  16 = docs/35 §4.3 的 14 条 + 补的「戏曲代表」+「美声代表」。
- `f0_style_vectors_by_voice.json` — 声库名 → 32 float（15 条）。
- `phoneme_map_230_to_200.json` — 普通话 2.3.0→2.0.0 音素别名（55 条；RynthV `phones.rs` 里也有一份）。

## 来源

- `fixed_style` = RynthV `F0Stage.prepare` 的 `tree.tensor(children[2])`（32 f32，`style_channels=32`），
  逐帧作为 `style` 通道进 F0 特征。
- 200/201 声库：跑 `render-score` 时打的 `F0STYLE`（debug print）拿的；
  205 声库：`VoiceInventory::peek_f0_fixed_style()` 直接从 dnni module tree 的 f0 root children[2] 读
  （205 的 affine 是 fp16 新张量，`stylevec.exe <voice dir>` 也能出 `STYLEVEC [...]`）。
- `rate_hz` / `depth_cents` = `sv-daw-shell/docs/35` §4.3 的颤音表（140 组 音高×种子 混合中位）—— 另一个来源。
- 背景 / 验证：`docs/F0风格向量-交接-2026-12-18.md`（仓库外）· `docs/F0-205代与音素-交接-2026-12-19.md`
  以及 `sv-daw-shell/docs/39` §1484–§1522。
