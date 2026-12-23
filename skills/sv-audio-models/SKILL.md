---
name: sv-audio-models
description: AKDAgent 的本地音频 ONNX 模型（Node/onnxruntime-node，不装 Python）：人声分离 Mel-Band RoFormer 3 个（mel-roformer-syhft/duality/duality-student）、htdemucs 鼓点分离、Silero VAD、Beat This! 高精度 BPM、ITU-R BS.1770 LUFS。含模型文件位置、工具名、协议/参数、坑。触发：人声分离、RoFormer、鼓点分离、VAD、BPM 高精度 Beat This、LUFS、separation、audio model。
version: 1.0.0
---

# sv-audio-models —— 本地音频 ONNX 模型

模型目录：`SVAgent\server\models\`（`roformer/` `drums/` `vad/` `beat/` …）；推理在 `server\src\audio\*.mjs`（onnxruntime-node）。

## 人声分离（Mel-Band RoFormer，SV1 的 MDX 之外的高精度选项）
- `sv_separate_vocals` model enum 增加：`mel-roformer-syhft` / `mel-roformer-duality` / `mel-roformer-duality-student`
  → `audio.ts separateVocals()` 里 `model.startsWith('mel-roformer')` → `audio/roformer-separate.mjs`
- ONNX core：input `stft_repr` `[1, 2050(=2ch×1025 bins), 1100, 2(re/im)]` → `masks` 同形
- 宿主侧：n_fft 2048 / hop 441 / hann / center reflect / 44.1k stereo；chunk 1100 帧；mask 复数乘 → iSTFT(WOLA/Σw²) → vocal.wav + accompaniment.wav
- 文件：`server\models\roformer\syhft_core_t1100.onnx(.data)` 等（707+435+203MB）
- ⚠️ `syhft` 的 license 未确认；duality/student Apache-2.0
- ⚠️ 只做过正弦 smoke（vocal≈0/acc≈原/err 1e-6）；真实人声质量未验证；STFT 通道排布（ch-major）是按 “freq×2” 猜的

## 鼓点分离 htdemucs_ft drums
- `sv_separate_drums {input, outDir}` → `audio/demucs-drums.mjs` → `drums.wav`
- input `mix` `[1,2,343980]`（7.8s）→ `stems` `[1,4,2,N]`（行0=drums 才有意义）；25% overlap；首尾 25% 线性 fade 窗 OLA（照 infer.py）
- `server\models\drums\htdemucs_ft_drums.onnx` 302MB；只能吃 44.1k wav

## VAD Silero v5
- `sv_audio_vad {input, threshold, minSpeechMs, minSilenceMs, padMs}` → `audio/vad.mjs` → segments `[{startSec,endSec}]`
- input [1,512] @16k；state [2,1,128] 传递；sr int64 16000；阈值默认 .5
- `server\models\vad\silero_vad.onnx` 2MB

## 高精度 BPM Beat This!
- `sv_analyze_audio {input, bpmModel:"dsp"|"beat-this"}`；beat-this → `audio/beat-this.mjs`
- mel_spectrogram.onnx（audio_pcm 22050 mono → [1,T,128]，hop441=50fps）+ beat_this.onnx（1500 帧 chunk / border 6 / stride 1488 / 反向 keep_first）→ sigmoid → 峰值 → `{bpm,beats,downbeats}`
- 模型 `server\models\beat\beat_this.onnx` 79MB + `mel_spectrogram.onnx` 270KB（来自 danigb/beat-this-rs）

## LUFS（不是模型，算法）
- `audio/lufs.ts`：ITU-R BS.1770-4 集成响度（K-weighting + 400ms/75% gate）
- `sv_analyze_audio` 返回 `integratedLufs`、`lufsMethod`、`precisionNotes`（粗测标注 + 更准替代：key→sv_analyze_chord engine=chordnet，音高→sv_extract_notes）
- 验证：−20dBFS 997Hz 单声道 → −23.0 LUFS ✓

## 其它
- 下载走 `hf-mirror.com`（huggingface 直连不通）；GitHub API 可用
- 全部 build：`server` 下 `npm run build`（tsc + pack-dsh-plugin --refresh）
- 没做：RoFormer 真实人声 A/B；beat-this 真曲 BPM 对的数未比过；气声/谐波分离（无现成模型）

## 用户可能会怎么说（触发语）
- 人声分离：分一下人声 / 人声伴奏分开 / 把人声提出来 / 只要伴奏 / 去掉人声 / 去伴奏 / 提取纯人声 / 分离唱的部分 / 要干声 / 拿个干净的 vocal / 伴奏扒一下 / stem 分离 / 给我 stems
- 鼓点分离：把鼓分出来 / 只要鼓 / 鼓轨拆出来 / 扒鼓 / 鼓组提取 / 去掉鼓 / 鼓点单独导出
- VAD：哪里在唱 / 哪些地方是人声 / 找唱段 / 哪里有唱 / 静音段在哪 / 哪里有气口 / 怎么断句 / 人声从哪开始到哪
- 高精度 BPM：帮我测一下 BPM / 这歌多少拍 / 准确点的拍速 / 节拍对不对 / downbeat 在哪 / 拍点出来 / 小节的拍子
- LUFS：响度多少 / 这歌多响 / LUFS 多少 / 响度匹配一下 / 会不会太响 / 要压到 -14 LUFS

⚠️ **前提：只有「当前对话模型支持音频输入」时才提一句**（例如“我这边也能直接听音频，要不要我听听看”）。识别不到 / 不支持音频输入 → **不要主动提及**（不说“我可以听”，不推荐听感/听感分析），只走数值工具（sv_analyze_audio 等）；用户明确要求时也只走工具路径。
