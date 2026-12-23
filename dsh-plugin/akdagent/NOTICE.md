# NOTICE — @akdagent/dsh-plugin

本插件由 AKDAgent 项目（MIT）打包而成。随包的第三方组件与模型许可见：

- **server 运行时**（`vendor/server/`）：依赖与许可见 `vendor/server/node_modules/*/package.json` 与
  上游仓库的 `THIRD-PARTY-NOTICES.md`；其中 `onnxruntime-node`（MIT）、sherpa-onnx 相关（Apache-2.0）、
  `kuroshiro`/`kuromoji`（MIT）、`sharp`（Apache-2.0）、pdfjs-dist（Apache-2.0）等。
- **模型**（`vendor/server/models/`）：
  - CREPE（onnx，MIT）、MDX-Net `Kim_Vocal_2` / `UVR-MDX-NET-Inst_HQ_3`（各自上游许可）、
    ChordMini ChordNet（MIT；权重按其模型卡）、GAME v1.0.3 small（权重 **CC BY-NC-SA 4.0，非商用**）、
    Basic Pitch `nmp.onnx`（Apache-2.0）、Dolce-OMR 模型（见 vendor/dolce-omr 的 LICENSE）
  - 可选下载的 GAME medium/large、RMVPE、SenseVoice、Whisper 等**不在包内**，许可按各自上游。
- **桥脚本** `sv/AKDAgentBridge.lua`、`sv/AKDAgentPanel.js`：AKDAgent 项目代码（MIT）。

请遵守各自许可（尤其 GAME/TIFA 类权重的 **CC BY-NC-SA 4.0 非商用** 条款）。
