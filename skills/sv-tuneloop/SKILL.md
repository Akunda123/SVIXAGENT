---
name: sv-tuneloop
description: AKDAgent 模型自驱调声闭环（tuneloop）：goal / snapshot / restore / render / listen / log / inbox / pause / resume / check。每轮 check → snapshot → 改 → render → listen（qwen 等音频模型听）→ 不满意 restore。位于 SVAgent\tools\automix\tuneloop\。触发：tuneloop、自驱调声、自动调声循环、goal、snapshot、render、listen、听感评估。
version: 1.0.0
---

# sv-tuneloop —— 自驱调声闭环

目录：`C:\Users\wujichao\Documents\SVAgent\tools\automix\tuneloop\`
- `tuneloop.cjs`：`goal` / `snapshot` / `restore` / `render` / `listen` / `say` / `inbox` / `pause` / `resume` / `check`
- `listen-adapters.cjs`：音频听感适配器（qwen 用 `tools\automix\qwen-listen.cjs`）
- `f0-compute.cjs`（上一级）做音高线改动

## 一轮
1. `check`：看托管状态 / 是否暂停 / 有无 inbox 消息
2. `snapshot`：存当前工程快照（可回滚）
3. 改（例如 f0-compute / 写 automation）
4. `render`：音频模式 `--offline-render` 出音频（或分轨）
5. `listen`：把音频交给音频模型听 → 文本反馈
6. 不满意 → `restore` → 再来

## 注意
- 写状态在 `SVAgent\tools\automix\tuneloop\` 下（goal/snapshot/inbox…）
- `listen` 目前只有 qwen adapter（其他模型 adapter 没写）；`restore` 的 Lua `add` 未实测
- 不要抢用户焦点；每步都要可回滚

## 用户可能会怎么说（触发语）
- 你听听看 / 帮我听一下 / 听听这句 / 听感怎么样 / 这个好听吗 / 唱得像不像 / 有没有跑调 / 哪里怪 / 再调调 / 调到我满意 / 自动调一下 / 你自己看着办 / 反复改到好听
⚠️ **前提：只有「当前对话模型支持音频输入」时才提一句**（“我这边能听，要不要我听一下/调到你满意”）。识别不到 / 不支持 → **不要主动提及**，只用数值/规则判据。
