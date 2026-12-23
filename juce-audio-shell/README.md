# AudioToLlm · JUCE 壳（音频 → 模型）

> 2026-12-17 · 参考 `sv-daw-shell/app`（SVDaw）的 JUCE 骨架写的**独立小项目**。
> 作用：选音频文件（整首歌 **或** SV 分轨）→ 写一条请求 → AKDAgent 调 MCP 工具 `audio_analyze`
> （GPT-6.3 Astra / Gemini 的**原生音频输入**，不转写）。**不播放**、不需要实时渲染。

## 构建 / 运行

```powershell
cd C:\Users\wujichao\Documents\SVAgent\juce-audio-shell
.\build.cmd                       # cmake + ninja + MSVC（路径照抄 SVDaw 的 build.cmd）
.\build\AudioToLlm_artefacts\Release\AudioToLlm.exe
```

- JUCE 复用本机已有的 `C:/Users/wujichao/Documents/SVMultiCollab/host/build/_deps/juce-src`（见 CMakeLists）。
- 依赖模块：`juce_audio_formats`（只读 AudioFormatReader 拿时长/采样率/声道/位深）+ `juce_gui_basics` + `juce_gui_extra`。
- 界面：`选择音频文件 / SV 分轨…`（可多选；多选 = 分轨 → 每文件一轨，标签「轨 1」「轨 2」…）→ ① 看信息 ② 写问题（可选）→ ③ 「发送给模型」或「复制给模型的指令」。

## 接口（文件通道）

壳写：`%USERPROFILE%\.dsh-akdagent\audio-requests\req-<ms>.json`

```json
{
  "v": 1,
  "at": "2026-12-17T17:40:00.000Z",
  "source": "juce-audio-shell",
  "files": ["D:/…/轨1.wav", "D:/…/轨2.wav"],
  "labels": ["轨 1", "轨 2"],
  "question": "哪条轨的音准有问题？"
}
```

AKDAgent（`electron/src/main.js` 的 `watchAudioRequests()`，800ms 轮询；启动前就有的文件不重放）：

1. 读到新 `*.json` → 组提示词：「请调用 audio_analyze 工具听这些音频（原样传 files/labels/question）」；
2. `session/prompt` 发给当前 orb 会话 → 模型调 `audio_analyze`；
3. 工具（`server/src/tools-audio.ts`）直接 POST：
   - **OpenAI Responses**：`{ model:'gpt-6.3-astra', input:[{role:'user',content:[{type:'input_text',text}, {type:'input_audio', audio_url:'data:audio/wav;base64,…'}]}]}`
   - **Gemini**：`{ contents:[{role:'user', parts:[{text}, {inline_data:{mime_type,data}}]}] }`
   返回文字 → 模型读 tool 结果 → 回答。

## SV 分轨

- 分轨的来源是 **SVDaw**（`sv-daw-shell`）：SV2 的「合并/分轨」= 状态块 JSON 的 `sessionConfiguration.channelLayout`（`0x20000012` = 输出各音轨；SVDaw 的 `--sv-layout separate` / `patchStateChannelLayout`）——**第 N 轨 → 第 N 条总线**（16 bus）。
- 用法：把分轨存成多个 wav（一个文件一轨），在 AudioToLlm 里一次多选 → 自动标「轨 1…N」→ 发送。
- 限制（2026-12 文档）：OpenAI inline data URL ≤ **50 MiB**（含 base64，整体约 37.5 MB 原始音频）、单段 ≤ **20 分钟**；Gemini inline ≤ **20 MB**。
  超了先在 SVDaw / 转码里截短、降成 mono 16-bit 或分段。

## 凭据 / 模型

- 读 `~/.dsh-akdagent/.credentials.yaml` 的 `refs.OPENAI_API_KEY` / `refs.GEMINI_API_KEY`（或 env `OPENAI_API_KEY` / `GEMINI_API_KEY` / `GOOGLE_API_KEY`）。
- 默认模型：`gpt-6.3-astra`（可 `model` 参数或 env `AKDAGENT_AUDIO_OPENAI_MODEL` 覆盖）；`gemini-4-neon`（env `AKDAGENT_AUDIO_GEMINI_MODEL`）。
- 测试用 base URL 覆盖：`AKDAGENT_AUDIO_OPENAI_BASE_URL` / `AKDAGENT_AUDIO_GEMINI_BASE_URL`。
