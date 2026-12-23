# @akdagent/dsh-plugin

**AKDAgent 的 DeepSeek Harness（DSH）插件** —— 把 AKDAgent 的能力（MCP 工具 + 技能 + SV/IX 桥脚本部署）
打包成可直接装进 DSH 的插件。装好后在 DSH 里对话就能操作 **Synthesizer V Studio / Instrument X / ACE Studio**。

> 本项目（AKDAgent）原本以 Electron 悬浮球客户端交付；这个插件是**额外的 DSH 原生形态**：
> 不含 Electron 窗口，只装 DSH 插件即可用同一套 MCP server 与技能。

## 装了什么

| 部分 | 说明 |
|---|---|
| **MCP 工具（`mcp__sv__*`）** | 由插件内置的 MCP server 运行时（`vendor/server/`）提供，serverName = `sv`。含 `sv_ping`、音符/歌词/音高线/参数读写、和弦/音频分析、分离/转码、GAME/CREPE/RMVPE/Basic Pitch 扒谱、ChordNet 和弦、MusicXML、ACE 工具等（完整清单见 `docs/MCP工具清单.md` 上游仓库） |
| **技能** | 同步到 `$DSH_HOME/skills/`：`akdagent-playbook`、`akdagent-protocol`、`sv-scripting`、`sv-lyricist`、`sv-pit-art`、`sv-texture`、`sv-project-format`、`sv-bridge`、`sv-ix`、`ace*` 等 |
| **SV 桥脚本** | `sv/AKDAgentBridge.lua`（+ SV2/IX 用 `sv/AKDAgentPanel.js`）—— 用 `akdagent_bridge_install` 工具或手工拷到官方的 scripts 目录 |
| **插件工具** | `akdagent_bridge_status`（检测 SV/IX scripts 目录与桥脚本状态）、`akdagent_bridge_install`（部署桥脚本，幂等） |
| **公告段** | 告诉模型本机有 AKDAgent 的 MCP 工具与技能 |

**不含**（体积大、按需另装）：GAME medium / large、RMVPE、SenseVoice、Whisper large-v3 等可选模型；
它们不随包（见 `tools/build-server-runtime.cjs` 的 `OPTIONAL_MODEL_DIRS`）。需要时放到
`<插件>/vendor/server/models/<目录>/` 或设环境变量 `AKDAGENT_OPTIONAL_MODELS_DIR` 指到别处
（如 Electron 客户端「可选下载」页下到的 `userData/optional-models/`）。

## 前置条件

- DSH（带 `dsh plugin` 命令；web / acp 等带 `tools`/`systemPrompt` 服务的 profile）；
- **Node ≥ 20.10**（MCP 子进程运行时）；
- Windows / macOS；用户自备合法的 **Synthesizer V Studio Pro**（1.x/2.x，Basic 版无脚本 API）、
  **Instrument X** 或 **ACE Studio**；
- 桥脚本要用官方「脚本」菜单启动（脚本 API 的机制，无法由插件代替）。

## 安装

```bash
# 方式 A：用构建产物 tgz（每次 `cd electron && npm run dist` / `dist:msi` / `dist:mac`
#   （或 mac 的 build-mac.sh）以及 CI 的 win/mac 构建都会自动顺手打这个包，和 exe/dmg 并列）
dsh plugin --profile web add electron/release/AKDAgent-dsh-plugin-<版本>-<arch>.tgz

# 方式 B：手工组装（生成 vendor/server 与 skills）
node tools/build-dsh-plugin.cjs
dsh plugin --profile web add dsh-plugin/akdagent

# 单独重打 tgz（不跑 electron-builder）：electron/ 下
npm run pack:dsh-plugin
# 或在 server/ 下：npm run pack:dsh-plugin（输出到 ../electron/release）
```

> 自动化钩子（可复用脚本 `tools/pack-dsh-plugin.cjs`）：
> - `cd server && npm run build` → `postbuild` 以 `--refresh` 刷新插件资产（`vendor/server/dist`、skills、sv、版本号），**不打 tgz**（快）
> - `cd electron && npm run dist|dist:msi|dist:mac`（`npm run build` 等同 `dist`）→ 先出 exe/dmg，再打 `AKDAgent-dsh-plugin-<版本>-<arch>.tgz` 到 `electron/release/`
> - `node tools/build-dsh-plugin.cjs` → 全量组装（server 运行时 + skills + 桥脚本）

1. **装包**：`dsh plugin --profile web add …`（会把包写进 profile 的 `dsh.profile.bundles`，因为
   包声明了 `dsh.bundle.patch`）；
2. **重启 DSH 一次**：装配时加载本插件的 host 半部 → 同步技能、并把 MCP 条目
   （`id: mcp-akdagent`）写进该 profile 的 `cordis.patch.yml`；
3. **再重启一次**：MCP 条目生效，新会话里出现 `mcp__sv__*` 工具；
4. **部署桥脚本**：对话里让 agent 调 `akdagent_bridge_install`（或手工把 `sv/AKDAgentBridge.lua`
   拷到 `…/scripts/Agent/AKDAgentBridge.lua`）；
5. **在 SV/IX 里启动桥**：`脚本 → 重新检查脚本 → AKDAgentBridge → Start`（每次打开宿主点一次）；
6. 验证：`sv_ping`（`mcp__sv__sv_ping`）返回 `online: true`。

### 验证是否装配

```bash
# host 插件装配（第一次重启后应能列出 profile 里出现 mcp-akdagent）
grep -n "mcp-akdagent" ~/.dsh/profiles/web/cordis.patch.yml
# 装配后的工具（第二次重启后）
dsh --profile web --dump-config 2>&1 | grep -c "mcp-akdagent"
```

## 卸载

```bash
dsh plugin --profile web remove @akdagent/dsh-plugin
```

卸载后**手动**从 `~/.dsh/profiles/web/cordis.patch.yml` 删掉 `id: mcp-akdagent` 那一条
（插件无法在卸载后自清理）；`~/.dsh/skills/` 下的技能可留可删；宿主 `scripts/Agent/` 里的
桥脚本可留可删。

## 可配置项（`cordis.patch.yml` 里本插件那一行的 `config`）

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉=不同步、不公告（MCP 条目已写入的仍会加载） |
| `announceToAgent` | `true` | 是否给模型加公告段 |

## 文件结构

```
dsh-plugin/akdagent/
├── package.json            # dsh.bundle.patch 元数据
├── cordis.patch.yml        # bundle patch：插 host 插件行
├── lib/index.js            # host 半部（技能同步 / MCP 自动注册 / 桥脚本工具 / 公告）
├── skills/                 # 由 tools/build-dsh-plugin.cjs 同步
├── sv/                     # AKDAgentBridge.lua + AKDAgentPanel.js（由构建同步）
├── vendor/server/          # MCP server 运行时（dist + node_modules + models；由构建生成）
└── README.md
```

重新生成（改 server / 换模型后）：`node tools/build-dsh-plugin.cjs`。

## 已知限制

- 需要**重启两次**才生效（MCP 条目在 host 插件 apply 时才写入 profile patch；原因见
  `cordis.patch.yml` 注释）。
- 不含 Electron 的悬浮球/可选下载页：可选模型需要手动放置或设 `AKDAGENT_OPTIONAL_MODELS_DIR`。
- MCP 工具在 DSH 里的名字带前缀 `mcp__sv__`（如 `mcp__sv__sv_ping`），技能文档里提到的
  `sv_ping` 等是工具本名。
- ACE 工具需要用户自备 `acestudio-cli`（或设 `AKDAGENT_ACE_CLI`）。
