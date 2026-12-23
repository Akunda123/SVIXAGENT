---
name: sv-daw-mixer
description: 音频模式（Audio Mode）混音工程 + 混音台（不是独立 SV 进程）。音频模式命令行 --mix-project/--mix-dump/--offline-render/--capture-bus、scriptData.mixer（每轨 gain/pan/mute/solo、VST 链、sidechain、routes）、mixer-project.cjs / mixer-merge.cjs / mixer-vm-restore.cjs、独立混音台 :34569 与 API、ACE Bridge 2 挂载、音频模式→orb 状态灯。触发：混音、mixer、推子、pan、VST 链、sidechain、分轨渲染、scriptData.mixer、ACE Bridge 2、状态灯、音频模式。
version: 1.0.0
---


## 插入槽 VST 管理（2026-12-22）

- 数据源：`tools/automix/mixer-inserts.json` = `{ "<轨>": [{name}] }`（数组顺序 = 链顺序）
- 混音台每个 VST 条目有：**点名字=打开插件界面**、↑ / ↓ 调序、改（换插件）、× 删除、+ 插件（追加）
  - API：`POST /api/insert`（追加；DELETE 同路径删 `{t,k}`）、`POST /api/insert-set {t,k,name}`（改）、`POST /api/insert-move {t,k,dir}`（±1）、`POST /api/vst-editor {t,k}`（开界面）
- 混音台改完写 `tools/automix/mixer-cmd.json`：`{seq, op:'reload'}` 或 `{seq, op:'openEditor', t, k}`
- 音频模式（SVDaw）的 timer 轮询 mixer-cmd.json：`reload` → 清 trackFx 链 + 清实例 + 重新按 mixer-inserts.json 加载；`openEditor` → 给该轨第 k 个插入插件开它的 JUCE 编辑器窗口（DocumentWindow，独立窗口，关掉只是 hide）
- SVDaw 起动后（插件加载完）自动 `loadMixerInserts()`：读 mixer-inserts.json，按名字匹配 `C:\Program Files\Common Files\VST3` → `createPluginInstanceAsync` → `engine.addTrackFx(tr, inst)`（日志 `insert-vst loaded: track=0 FabFilter Pro-G hasEditor=1`）
- SVDaw 底栏「插件」按钮 → 弹出已加载插入插件菜单 → 选中 → 打开其编辑器窗口（`plugin editor opened: <名>`）
- 实测（21:59）：ACE Bridge 2 + FabFilter Pro-G 都 loaded；POST vst-editor t=0 k=1 → 窗口「Pro-G」开；insert-move → reload → 顺序变 `FabFilter Pro-G, ACE Bridge 2`；已还原原顺序
- ⚠️ 2026-12-22 末：改了 mixer.html 插入条的 CSS 后，重开的混音台 Electron 窗口是空白的——尚未排查（`mixer-electron/probe-main.js` 是 show:false 的 console 探针，可用它查）

## ⚠️ 术语（先读，别搞混）

- **音频模式**（英文 Audio Mode）——我们自己的 DAW 壳；可执行文件 `C:\Users\wujichao\Documents\sv-daw-shell\app\build\SVDaw_artefacts\Release\SVDaw.exe`（exe 文件名是历史遗留，**不要**把它当名字用），内嵌 SV 的 VST 插件。
- **独立 SV 宿主** = `synthv-studio.exe`（SV1，窗口标题「Synthesizer V Studio Pro …」）或 `Synthesizer V Studio 2.exe`（SV2）——**不是**音频模式；用户说「音频模式」时**不要**去杀/重启它。
- **SV 的 VST 插件**：`synthv-studio-plugin-x64.vst3` / `Synthesizer V Studio 2 Plugin.vst3` —— 宿主或音频模式加载的插件，不是独立进程。
- **桥** = AKDAgentBridge.lua，只在**独立 SV 宿主**里运行（音频模式的内嵌插件不跑 Lua 桥）。
- **起音频模式的正确方式**：`node C:\Users\wujichao\Documents\SVAgent\tools\automix\start-svdaw.cjs`（detached + stdio:'ignore'，不继承句柄、不会挂住 pwsh；默认 `--load synthv-studio-plugin`，**会**自动恢复上次工程状态 `svdaw-last-state.bin`）；或 设置 → VST 管理 →「启动音频模式」按钮。**不要**用 `Start-Process` 直接起（会挂住）。
- 用户说「测试音频模式」= 测 **SVDaw.exe** 这个程序（音频模式），不是独立 SV 进程。

# sv-daw-mixer —— 音频模式（混音工程）

> 对用户说「音频模式」（不要叫 音频模式）。

## 数据：`scriptData.mixer`（在 .svp 里）
```
scriptData.mixer = { v:1, savedAt, tracks:[ { i, name, uuid, vm, vst:[{name}], routes:["Bus 1"], sidechains:["源轨名"], mixer:{gainDecibel,pan,mute,solo} } ], automap }
```
- 读 / 写：`SVAgent\tools\automix\mixer-project.cjs save <in.svp> <out.svp>` | `load <svp>` | `restore <svp>`
  （save 读 `mixer-inserts.json` / `mixer-db-routes.json` / `mixer-db-sidechains.json` → 写 scriptData.mixer）
- SV 保存会丢 scriptData → `mixer-merge.cjs backup|check|watch <svp>`（缺失则从 `mixer-scriptdata-backup.json` 合回）
- `mixer-vm-restore.cjs <svp> [--dry]`：把 `tracks[].vm` 的 vocalMode 曲线经桥写回（只 dry-run 过）

## 音频模式（`sv-daw-shell\app\Source\Main.cpp`，build: `app\build.cmd`）
- `--mix-project <svp>`：读 scriptData.mixer →
  - `mixer.gainDecibel → setTrackGainDb`，`mute/solo`，`pan → setTrackPan`（±1 L/R，乘 1∓pan）
  - `vst[].name` → 匹配 `C:\Program Files\Common Files\VST3\*.vst3` → createPluginInstanceAsync（**多 VST 链 trackFx[32][8]，按 vst[] 顺序，最多 8 个**）
  - `sidechains[]`（源轨名）→ `sidechainSrc[]`；VST3 侧链总线：fxScBuf 4ch（ch0-1 本轨，ch2-3 源轨 bus）→ processBlock
  - `routes` 只认 `"Bus N"` → `setBusToTrack(N-1, ti)`
- `--mix-dump`：加载后把前 8 轨 gain/pan/mute/solo 打日志（`mix state track N …`）
- `--offline-render <fromSec> <toSec> [--offline-bus N|all] [--offline-delay ms]`（不播放，直出 wav → `svdaw-offline-bus-NN_<from>-<to>.wav`）
- 其它开关：--state --save-state --track-gain "0=3.18" --master-gain --track-eq/-comp/-vst --fx-set --capture-bus --silent-capture --play-from --play-delay --play-restart --quit-after --debug

### 实测要点
- 加载日志：`mix project loaded: <path> tracks=N`，`mix-vst loaded: track=0 <name>`，`mix-vst buses: in=… out=…`
- 慢：VST 加载 / offline render 需要几十秒（--quit-after 给足）
- **ACE Bridge 2**（`ACE Bridge 2.vst3`）是 VSTi：`in=0 out=3`，--mix-project 的 vst 名写 `ACE Bridge 2` 即可加载（无编辑器窗口 → 不会弹 UI）
- **状态灯**：音频模式 在音频回调 & MainComponent timer 写 `svdaw-status.json`（**在 SVDaw.exe 同目录**，`%TEMP%` 写入被拒）→ `{t,pid,peak,blocks}`；orb 读它点灯（见下）

## 混音台 UI / API（`SVAgent\tools\automix\mixer.cjs`，:34569）
- `GET /api/state`（读 svp tracks）、`/api/live`（桥 run_script 读 TrackMixer 实时值）
- `POST /api/native {t,what:'gain'|'pan'|'mute'|'solo',value}` → 桥 TrackMixer setter（setGainDecibel / setPan(−1..1) / setMuted / setSolo）
- `POST /api/set`（vocalMode 曲线）、`/api/insert`（mixer-inserts.json）、`/api/vstlist`（扫 VST3）、`/api/db/<name>`（routes/sidechains/automap…）、`POST /api/export`（mixer-project save → `Scores\vmtest-mixexport.svp`）
- 前端 `mixer.html`：SV 配色，Gain/PAN/M S 走原生 track.mixer；oninput 120ms 节流（scheduleNative），bridgeCall 轮询 20ms；路由/侧链走 /api/db

## orb 状态灯（AKDAgent electron）
- `main.js`：`ipcMain.handle('akdagent-daw-status')` 读候选路径（`os.tmpdir()`、exe 目录 `…\SVDaw_artefacts\Release\svdaw-status.json`、`~\.dsh-akdagent\`）→ `{alive, ageMs, peak, receiving}`（alive: age<2500ms；receiving: alive && peak>0.001）
- `orb-preload.js`：`dawStatus()`；`orb.html`：`#daw-dot`（绿=接收中，黄=活着，灰=没开），1s 轮询
- Electron main 改动要重启 AKDAgent 才生效

## 没做 / 注意
- VST 拖拽排序、vocalMode_<uuid> 命名 automap、VM 恢复真发桥、sidechain 听感 A/B 未做
- 桥心跳过期时不写（/api/native 会 timeout）

## UI 入口（不设固定按钮）
- **由 LLM 识别意图**（用户说混音 / 推子 / 分轨 / 音频模式…）→ 按需要的引擎打开：音频模式（音频模式）窗口 或 混音台 `http://127.0.0.1:34569`
