'use strict'
/**
 * 可选下载模型（**不进安装包**）：GAME 的 medium / large 人声扒谱模型。
 *
 * 背景（用户 2026-12-15 定）：安装包里只留 `server/models/game-small/`（48.7 MB）；
 *   medium（186.7 MB）/ large（375.6 MB）体积大 ⇒ 放「可选下载」页按需下，默认不占包体。
 *
 * 存放：`<userData>/optional-models/<id>/`（服务器端用 env `AKDAGENT_OPTIONAL_MODELS_DIR`
 *   指到这个根目录，`server/src/audio/game.ts` 的 `modelDir()` 先看它再看随包的 `server/models/`）。
 * 下载：复用 `stt-model.js` 的 `hfBases()`（官方 huggingface.co → hf-mirror.com，或 HF_ENDPOINT）
 *   与 `downloadFile()`（Electron net 传输层，跟随系统代理；多源兜底、成功源提到最前、失败换源）。
 */
const fs = require('node:fs')
const path = require('node:path')
const sttModel = require('./stt-model.js')

/** 可选模型定义（页面按这个顺序展示） */
const OPTIONAL_MODELS = [
  {
    id: 'game-medium',
    label: 'GAME medium（人声扒谱）',
    desc: 'GAME 1.0.3 medium ONNX —— 中间档，比随包的 small 准（CPU 推理）',
    repo: 'bdsqlsz/GAME-1.0-medium-ONNX',
    sizeMB: 186.7,
    license: 'CC BY-NC-SA 4.0（模型权重，非商用）',
    files: ['encoder.onnx', 'estimator.onnx', 'segmenter.onnx', 'bd2dur.onnx', 'dur2bd.onnx', 'config.json'],
  },
  {
    id: 'game-large',
    label: 'GAME large（人声扒谱）',
    desc: 'GAME 1.0.3 large ONNX —— 最准的一档（体积最大，默认不随包）',
    repo: 'aaatmy/game-large-onnx',
    sizeMB: 375.6,
    license: 'CC BY-NC-SA 4.0（模型权重，非商用）',
    files: ['encoder.onnx', 'estimator.onnx', 'segmenter.onnx', 'bd2dur.onnx', 'dur2bd.onnx', 'config.json', 'LICENSE'],
  },
  {
    id: 'rmvpe',
    label: 'RMVPE（人声 音高曲线→音符）',
    desc: 'RVC 的 RMVPE ONNX（Scicom-intl 导出，MIT）—— 比 CREPE 在带伴奏/脏人声上更稳（2026-12-15 加）',
    repo: 'Scicom-intl/rmvpe-onnx',
    sizeMB: 177.2,
    license: 'MIT（模型卡）',
    files: ['rmvpe.onnx'],
  },
  {
    id: 'sensevoice',
    target: 'stt',
    label: 'SenseVoice（STT，中英日韩粤）',
    desc: 'sherpa-onnx SenseVoice-Small int8 —— 语音识别更高精度（多语，2026-12-15 加）',
    repo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09',
    sizeMB: 226.1,
    license: '以上游仓库为准',
    files: ['model.int8.onnx', 'tokens.txt'],
  },
  {
    id: 'whisper-large-v3',
    target: 'stt',
    label: 'Whisper large-v3（STT，多语）',
    desc: 'sherpa-onnx Whisper large-v3 int8 —— 更准但更大更慢（2026-12-15 加）',
    repo: 'csukuangfj/sherpa-onnx-whisper-large-v3',
    sizeMB: 1693.2,
    license: 'MIT（Whisper）',
    files: ['large-v3-encoder.int8.onnx', 'large-v3-decoder.int8.onnx', 'large-v3-tokens.txt'],
  },
  {
    id: 'crepe',
    label: 'CREPE（音高曲线提取）',
    desc: 'CREPE ONNX 三档：full（84.9MB）/ medium（22.4MB）/ small（6.2MB）—— sv_extract_notes 音高提取模型（2026-12-24 移到可选）',
    repo: 'wok000/weights',
    remoteDir: 'crepe/onnx',
    sizeMB: 113.5,
    license: 'MIT（CREPE / torchcrepe）',
    files: ['full.onnx', 'medium.onnx', 'small.onnx'],
  },
  {
    id: 'beat',
    label: 'Beat This!（BPM / 节拍）',
    desc: 'Beat This! beat_this.onnx（79.3MB）—— sv_analyze_audio 高精度 BPM/beats（2026-12-24 移到可选；mel_spectrogram.onnx 仍随包）',
    repo: 'musetric/beat-this-onnx',
    sizeMB: 79.3,
    license: 'MIT（Beat This! / beat-this-rs）',
    files: ['beat_this.onnx'],
  },
  {
    id: 'mel-roformer-syhft',
    label: 'Mel-Band RoFormer SYHFT（人声分离）',
    desc: '人声/伴奏分离 —— sv_separate_vocals model=mel-roformer-syhft（最大一档；上游 license 未确认）',
    repo: 'musetric/vocal-separation-roformer-onnx',
    sizeMB: 717.0,
    license: '未确认（上游 license: unknown）',
    files: ['syhft_core_t1100.onnx', 'syhft_core_t1100.onnx.data'],
  },
  {
    id: 'mel-roformer-duality',
    label: 'Mel-Band RoFormer Duality（人声分离）',
    desc: '人声/伴奏分离 —— sv_separate_vocals model=mel-roformer-duality（Apache-2.0）',
    repo: 'musetric/aname-mel-band-roformer-duality-onnx',
    sizeMB: 442.1,
    license: 'Apache-2.0',
    files: ['duality_core_t1100.onnx', 'duality_core_t1100.onnx.data'],
  },
  {
    id: 'mel-roformer-duality-student',
    label: 'Mel-Band RoFormer Duality student（人声分离）',
    desc: '人声/伴奏分离 —— sv_separate_vocals model=mel-roformer-duality-student（最小的一档，Apache-2.0）',
    repo: 'musetric/mel-band-roformer-duality-student-onnx',
    sizeMB: 208.7,
    license: 'Apache-2.0',
    files: ['duality_student_core_t1100.onnx', 'duality_student_core_t1100.onnx.data'],
  },
  {
    id: 'htdemucs-drums',
    label: 'htdemucs_ft drums（鼓点分离）',
    desc: '鼓点 stem 提取 —— sv_separate_drums（htdemucs_ft drums ONNX，MIT）',
    repo: 'StemSplitio/htdemucs-ft-drums-onnx',
    sizeMB: 301.8,
    license: 'MIT',
    files: ['htdemucs_ft_drums.onnx'],
  },
]

const MODEL_IDS = OPTIONAL_MODELS.map((m) => m.id)

function rootDir(userDataPath) {
  return path.join(userDataPath, 'optional-models')
}

function modelDir(userDataPath, id) {
  const def = getModelDef(id)
  // STT 模型（SenseVoice / Whisper）放 stt-model.js 的目录（<userData>/stt-models/<id>），
  // 这样 STT 设置页 / STT 服务直接认；其余放 <userData>/optional-models/<id>。
  if (def && def.target === 'stt') return sttModel.modelDir(userDataPath, id)
  return path.join(rootDir(userDataPath), id)
}

function getModelDef(id) {
  return OPTIONAL_MODELS.find((m) => m.id === id) || null
}

/** 所有必需文件都在 → 已安装 */
function isInstalled(userDataPath, id) {
  const def = getModelDef(id)
  if (!def) return false
  const dir = modelDir(userDataPath, id)
  return def.files.every((f) => fs.existsSync(path.join(dir, f)))
}

function list(userDataPath) {
  return OPTIONAL_MODELS.map((m) => ({
    id: m.id,
    label: m.label,
    desc: m.desc,
    sizeMB: m.sizeMB,
    repo: m.repo,
    license: m.license,
    installed: isInstalled(userDataPath, m.id),
    dir: modelDir(userDataPath, m.id),
  }))
}

/**
 * 下载一个可选模型（缺哪个文件下哪个；已存在跳过）。
 * @param {string} userDataPath
 * @param {string} id
 * @param {(done:number,total:number,file:string)=>void} [onProgress]
 */
async function downloadModel(userDataPath, id, onProgress) {
  const def = getModelDef(id)
  if (!def) throw new Error('未知的可选模型：' + id)
  const dir = modelDir(userDataPath, id)
  fs.mkdirSync(dir, { recursive: true })
  const pending = def.files.filter((f) => !fs.existsSync(path.join(dir, f)))
  if (pending.length === 0) return dir
  let bases = sttModel.hfBases(process.env)
  let lastErr = null
  for (const remoteName of pending) {
    const dest = path.join(dir, remoteName)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    let okBase = null
    for (let i = 0; i < bases.length; i++) {
      const base = bases[i]
      try {
        const remotePath = (def.remoteDir ? String(def.remoteDir).replace(/\/+$/, '') + '/' : '') + remoteName;
        await sttModel.downloadFile(`${base}/${def.repo}/resolve/main/${remotePath}`, dest, (done, total) => {
          if (onProgress) onProgress(done, total, remoteName)
        })
        okBase = base
        break
      } catch (e) {
        lastErr = e
        if (i < bases.length - 1) console.log(`[akdagent] 可选模型下载源 ${base} 失败（${e.message}）⇒ 换下一个源`)
      }
    }
    if (!okBase) {
      throw new Error(`模型文件下载失败（已试 ${bases.length} 个源：${bases.join(' / ')}）：${remoteName} —— ${lastErr && lastErr.message}`)
    }
    if (bases[0] !== okBase) bases = [okBase, ...bases.filter((b) => b !== okBase)]
  }
  console.log(`[akdagent] 可选模型 ${id} 已就绪（${dir}）`)
  return dir
}

function removeModel(userDataPath, id) {
  const dir = modelDir(userDataPath, id)
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
}

module.exports = { OPTIONAL_MODELS, MODEL_IDS, rootDir, modelDir, getModelDef, isInstalled, list, downloadModel, removeModel }
