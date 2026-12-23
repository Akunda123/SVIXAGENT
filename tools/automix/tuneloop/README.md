# TuneLoop —— AKDAgent 模型自驱的调声循环（工具集）

**谁在操作**：AKDAgent 当前加载的对话模型（`agent-default-model`，deepseek-account/deepseek-flash）。
**听审**：可插拔 adapter（`listen-adapters.cjs`，qwen 已实装；其它声音模型同接口）。

## 命令（cwd: 本目录）
```
node tuneloop.cjs goal --text "修前20小节音高线" --from 0 --to 40 --bus 1 --max-rounds 6
node tuneloop.cjs snapshot r1            # 存 notes + pitchDelta 快照 → state/snapshots/r1.json
node tuneloop.cjs restore r1             # 回滚 pitchDelta 到快照
node tuneloop.cjs show
node tuneloop.cjs render --from 42 --to 50 --bus 1     # SVDaw 离线渲染（不播放）→ 打印 wav 路径
node tuneloop.cjs listen <wav> --ask "颤音自然吗？"      # 送听审 → 打印回复，并记 rounds.jsonl
node tuneloop.cjs log "第2轮：…"          # 追加记录
```

## 一圈怎么走（模型自己做）
1. `goal` 定目标范围（拍范围 / 轨）
2. `snapshot rN` 存快照
3. 改 pitchDelta（经 SV 桥 run_script；改动要落在 --from/--to 范围内）
4. `render --from --to --bus` → 得 wav
5. `listen wav --ask ...` → 反馈
6. 反馈好 → 进入下一轮/结束；不好 → `restore rN` 回滚再改
7. `log` 记录；直到达标或到 max-rounds

state: `state/goal.json`, `state/snapshots/<tag>.json`, `state/rounds.jsonl`

## 人插话 / 暂停（inbox）
```
node tuneloop.cjs say "这句尾不要加颤音"   # 人插话 → state/inbox.jsonl
node tuneloop.cjs inbox [--consume]          # 看有没有新话（--consume 标记已读）
node tuneloop.cjs pause | resume             # 暂停 / 继续（state/pause 文件）
node tuneloop.cjs check                      # 每轮开始模型先跑：{paused,pending}；paused→exit 3（停下等人）
```
规则：每轮开始先 check → 有新话就先照做；paused 就停在轮次之间等（人删掉 pause / resume 才继续）。
