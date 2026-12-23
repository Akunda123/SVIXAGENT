/**
 * @akdagent/dsh-plugin — AKDAgent 的 DSH 插件（host 半部）。
 *
 * 职责：
 * 1. 把 AKDAgent 的 MCP 条目（serverName: sv → 工具名 mcp__sv__*）幂等写进「声明了本插件」的
 *    profile 的 cordis.patch.yml —— MCP 子进程 = 本包内置的 server 运行时
 *    （vendor/server/dist/index.js，由 tools/build-dsh-plugin.cjs 组装）。
 * 2. 资产同步：本包 skills/ → $DSH_HOME/skills（akdagent-playbook / sv-scripting / sv-lyricist …）。
 * 3. 工具：akdagent_bridge_status（检测 SV/IX scripts 目录与桥脚本安装情况）、
 *    akdagent_bridge_install（把本包 sv/AKDAgentBridge.lua（+ SV2/IX 的 AKDAgentPanel.js）
 *    部署到官方 scripts 目录，幂等）。
 * 4. systemPrompt 公告段：告诉模型本机有 AKDAgent 的 MCP 工具与技能。
 *
 * 为什么是「装完要重启两次」：MCP 条目需要插件包内 server 的绝对路径，bundle patch 的 !!js 求值
 * 环境没有 require ⇒ 只能在 host 插件 apply() 时展开路径写进 profile patch；重启一次才会加载
 * 该 MCP 条目。与 @xklmy/dsh-synthv-bridge 同一做法。
 *
 * 许可：MIT（AKDAgent）。第三方组件许可见 NOTICE.md / vendor 内各 LICENSE。
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  appendFileSync,
  copyFileSync,
} from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import z from 'schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'akdagent'
/** 装配顺序依赖：工具注册需要 tools；公告段需要 systemPrompt。 */
export const inject = ['tools', 'systemPrompt']
export const Config = z.object({
  enabled: z.boolean().default(true),
  announceToAgent: z.boolean().default(true),
})

const PKG_NAME = '@akdagent/dsh-plugin'
const SECTION_ORDER = 162

/** DSH_HOME（支持 ~ 展开；默认 ~/.dsh） */
export function dshHome() {
  const raw = process.env.DSH_HOME || join(homedir(), '.dsh')
  const expanded = raw.startsWith('~/') || raw === '~' ? join(homedir(), raw.slice(1)) : raw
  return resolve(expanded)
}

/** 本包根目录（lib/index.js 的上一级） */
function pkgRoot() {
  return resolve(fileURLToPath(new URL('..', import.meta.url)))
}

function serverEntry() {
  return join(pkgRoot(), 'vendor', 'server', 'dist', 'index.js')
}

function bundledSkillsRoot() {
  return join(pkgRoot(), 'skills')
}

function bundledBridgeLua() {
  return join(pkgRoot(), 'sv', 'AKDAgentBridge.lua')
}

function bundledPanelJs() {
  return join(pkgRoot(), 'sv', 'AKDAgentPanel.js')
}

/** 模型可见公告：插件存在、工具与技能在哪。 */
export const AKDAGENT_GUIDANCE =
  '本机已安装 @akdagent/dsh-plugin（AKDAgent：用对话操作 Synthesizer V Studio / Instrument X / ACE Studio）。' +
  '它提供两组 MCP 工具（前缀 mcp__sv__*，如 mcp__sv__sv_ping / sv_get_selected_notes / sv_apply_lyrics / sv_write_pit / ' +
  'sv_analyze_chord / sv_extract_notes / sv_separate_vocals / sv_convert_audio …），以及 ~/.dsh/skills 下的技能：' +
  'akdagent-playbook / akdagent-protocol / sv-scripting / sv-lyricist / sv-pit-art / sv-texture / sv-project-format / ' +
  'sv-bridge / sv-ix / ace* 等。动手改 SV/IX/ACE 工程前先 mcp__sv__sv_ping（或 sv_ping）确认桥在线；' +
  '写操作按技能里的铁律：先读后写、建撤销点、写完回读；用户提到「SV / Synthesizer V / 工程 / 音符 / 歌词 / 音高线 / ACE」时即指本插件。' +
  '若桥没起来：先让用户看 tools 里的 akdagent_bridge_status / akdagent_bridge_install（或在 SV 里运行 AKDAgentBridge 脚本）。'

/* ───────────────────────── 资产同步：skills → $DSH_HOME/skills ───────────────────────── */

function sameFile(a, b) {
  try {
    const sa = statSync(a)
    const sb = statSync(b)
    if (sa.size !== sb.size) return false
    return readFileSync(a).equals(readFileSync(b))
  } catch {
    return false
  }
}

function copyTree(srcDir, dstDir) {
  let copied = 0
  for (const e of readdirSync(srcDir, { withFileTypes: true })) {
    const s = join(srcDir, e.name)
    const d = join(dstDir, e.name)
    if (e.isDirectory()) {
      copied += copyTree(s, d)
    } else if (e.isFile()) {
      if (!existsSync(d) || !sameFile(s, d)) {
        mkdirSync(dirname(d), { recursive: true })
        copyFileSync(s, d)
        copied++
      }
    }
  }
  return copied
}

/** 把随包 skills/ 同步到 $DSH_HOME/skills/（同名技能按内容覆盖；返回拷了几个文件） */
export function syncSkills() {
  const src = bundledSkillsRoot()
  if (!existsSync(src)) return 0
  return copyTree(src, join(dshHome(), 'skills'))
}

/* ───────────────────────── MCP 条目：写进 profile 的 cordis.patch.yml ───────────────────────── */

function profileDeclaresPlugin(profileDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    const deps = manifest.dependencies ?? {}
    const bundles = [
      ...(Array.isArray(manifest.dsh?.profile?.bundles) ? manifest.dsh.profile.bundles : []),
      ...(Array.isArray(manifest.bundles) ? manifest.bundles : []),
    ]
    return PKG_NAME in deps || bundles.includes(PKG_NAME)
  } catch {
    return false
  }
}

/** 把 MCP 条目写进「声明了本插件」的 profile 的 cordis.patch.yml（幂等，重启后由装配加载）。 */
export function ensureMcpEntryInProfilePatch() {
  const results = []
  const profilesRoot = join(dshHome(), 'profiles')
  let names = []
  try {
    names = readdirSync(profilesRoot)
  } catch {
    return results
  }
  const server = serverEntry().replace(/\\/g, '/')
  const serverDir = dirname(server).replace(/\\/g, '/')
  const entryText = [
    '',
    '# AKDAgent MCP（@akdagent/dsh-plugin 自动注册，重启 DSH 生效；卸载后请手删该条目）',
    '- insert:',
    '    - id: mcp-akdagent',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: sv',
    '        transport: stdio',
    '        command: node',
    '        args:',
    `          - ${JSON.stringify(server)}`,
    `        cwd: ${JSON.stringify(serverDir)}`,
    '        toolCallTimeoutMs: 900000',
    '',
  ].join('\n')

  for (const profile of names) {
    const profileDir = join(profilesRoot, profile)
    const patchFile = join(profileDir, 'cordis.patch.yml')
    if (!existsSync(patchFile)) continue
    if (!profileDeclaresPlugin(profileDir)) continue
    const current = readFileSync(patchFile, 'utf8')
    if (current.includes('id: mcp-akdagent')) {
      results.push({ profile, added: false })
      continue
    }
    appendFileSync(patchFile, entryText)
    results.push({ profile, added: true })
  }
  return results
}

/* ───────────────────────── SV / IX scripts 目录与桥脚本部署 ───────────────────────── */

function userHome() {
  return process.env.AKDAGENT_HOME_DIR || process.env.USERPROFILE || homedir()
}

/** 常见 SV / IX scripts 目录候选（照 electron/src/main.js 的 svScriptsDirCandidates）。 */
export function svScriptsDirCandidates() {
  const user = userHome()
  const appdata = process.env.APPDATA || join(user, 'AppData', 'Roaming')
  const extra = (process.env.AKDAGENT_SV_SCRIPTS_DIRS || '')
    .split(/[;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
  return [
    join(user, 'Documents', 'Dreamtonics', 'Synthesizer V Studio', 'scripts'),
    join(appdata, 'Dreamtonics', 'Synthesizer V Studio 2', 'scripts'),
    join(user, 'Documents', 'Dreamtonics', 'Synthesizer V Studio 2', 'scripts'),
    join(user, 'Documents', 'OPSV', 'Dreamtonics', 'Synthesizer V Studio', 'scripts'),
    join(appdata, 'Dreamtonics', 'Instrument X', 'scripts'),
    ...extra,
  ]
}

/** 从一个 scripts 目录认宿主（同 electron 的 hostKindOfScriptsDir）：'sv1' | 'sv2' | 'ix' | 'opsv' | null */
export function hostKindOfScriptsDir(dir) {
  const p = String(dir || '').replace(/[\\/]+/g, '/').toLowerCase()
  if (!p) return null
  if (p.includes('/instrument x/')) return 'ix'
  if (p.includes('/synthesizer v studio 2/')) return 'sv2'
  if (p.includes('/opsv/')) return 'opsv'
  if (p.includes('/synthesizer v studio/')) return 'sv1'
  return null
}

export function detectSvInstalls() {
  const seen = new Set()
  const out = []
  for (const dir of svScriptsDirCandidates()) {
    if (seen.has(dir) || !existsSync(dir)) continue
    seen.add(dir)
    const kind = hostKindOfScriptsDir(dir)
    out.push({
      kind,
      label: kind === 'sv2' ? 'Synthesizer V Studio 2 Pro' : kind === 'sv1' ? 'Synthesizer V Studio Pro' : kind === 'ix' ? 'Instrument X' : kind === 'opsv' ? 'OPSV (SV1 引擎)' : 'unknown',
      scriptsDir: dir,
      bridgeInstalled: existsSync(join(dir, 'Agent', 'AKDAgentBridge.lua')),
      panelInstalled: existsSync(join(dir, 'Agent', 'AKDAgentPanel.js')),
    })
  }
  return out
}

/** 把桥脚本（+ SV2/IX 的面板）部署到给定 scripts 目录；幂等。 */
export function installBridgeScripts(scriptsDir) {
  const lua = bundledBridgeLua()
  if (!existsSync(lua)) throw new Error(`插件内缺桥脚本：${lua}（请重跑 tools/build-dsh-plugin.cjs）`)
  const targetDir = join(scriptsDir, 'Agent')
  mkdirSync(targetDir, { recursive: true })
  const steps = []
  copyFileSync(lua, join(targetDir, 'AKDAgentBridge.lua'))
  steps.push(join(targetDir, 'AKDAgentBridge.lua'))
  const kind = hostKindOfScriptsDir(scriptsDir)
  if (kind === 'sv2' || kind === 'ix') {
    const panel = bundledPanelJs()
    if (existsSync(panel)) {
      copyFileSync(panel, join(targetDir, 'AKDAgentPanel.js'))
      steps.push(join(targetDir, 'AKDAgentPanel.js'))
    }
  }
  return { scriptsDir, kind, files: steps }
}

/** 状态汇总（给 akdagent_bridge_status 用） */
export function fullStatus() {
  let mcpEntry = false
  let skills = 0
  try {
    const profilesRoot = join(dshHome(), 'profiles')
    for (const profile of readdirSync(profilesRoot)) {
      const f = join(profilesRoot, profile, 'cordis.patch.yml')
      if (!existsSync(f)) continue
      if (readFileSync(f, 'utf8').includes('id: mcp-akdagent')) mcpEntry = true
    }
  } catch { /* ignore */ }
  try {
    const src = bundledSkillsRoot()
    if (existsSync(src)) skills = readdirSync(src).filter((n) => existsSync(join(src, n, 'SKILL.md'))).length
  } catch { /* ignore */ }
  return {
    plugin: PKG_NAME,
    version: '1.2.0',
    dshHome: dshHome(),
    serverEntry: serverEntry(),
    serverEntryExists: existsSync(serverEntry()),
    mcpEntryInProfilePatch: mcpEntry,
    bundledSkills: skills,
    bridgeLua: existsSync(bundledBridgeLua()),
    installs: detectSvInstalls(),
  }
}

/* ───────────────────────── apply ───────────────────────── */

export function apply(ctx, config) {
  const cfg = () => ({
    enabled: config?.enabled ?? true,
    announceToAgent: config?.announceToAgent ?? true,
  })

  // 1. 资产同步（skills + MCP 条目）
  const syncAssets = () => {
    try {
      const n = syncSkills()
      ctx.logger?.info?.(`[akdagent] skills synced: ${n} files`)
    } catch (error) {
      ctx.logger?.warn?.(`[akdagent] skill sync failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      const patches = ensureMcpEntryInProfilePatch()
      for (const p of patches) {
        if (p.added) ctx.logger?.info?.(`[akdagent] MCP entry added to profile "${p.profile}" cordis.patch.yml（重启 DSH 生效）`)
      }
    } catch (error) {
      ctx.logger?.warn?.(`[akdagent] MCP patch ensure failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  syncAssets()

  // 2. 工具：状态
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: 'akdagent_bridge_status',
          description:
            'AKDAgent 状态：插件版本/MCP 条目是否已在 profile patch、内置 server 路径、随包技能数、检测到的 Synthesizer V / Instrument X scripts 目录与桥脚本（AKDAgentBridge.lua）安装情况。',
          parameters: {},
          output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
          },
          async execute() {
            return fullStatus()
          },
        }),
      ),
    'akdagent: status tool',
  )

  // 3. 工具：部署 SV 桥脚本
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: 'akdagent_bridge_install',
          description:
            '把 AKDAgent 的桥脚本（AKDAgentBridge.lua；SV2/IX 另加 AKDAgentPanel.js）部署到检测到的 Synthesizer V Studio / Instrument X 官方 scripts 目录（幂等）。target 可选：all（默认，所有检测到的目录）/ sv1 / sv2 / ix / opsv。装完让用户在宿主里「脚本 → 重新检查脚本 → 运行 AKDAgentBridge」。',
          parameters: {
            target: {
              type: 'string',
              enum: ['all', 'sv1', 'sv2', 'ix', 'opsv'],
              description: '目标宿主（默认 all）',
            },
          },
          output: {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
          },
          async execute(args) {
            const target = args?.target || 'all'
            const installs = detectSvInstalls()
            const picked = target === 'all' ? installs : installs.filter((i) => i.kind === target)
            if (picked.length === 0) {
              return { ok: false, error: `没有检测到 ${target} 的 scripts 目录（SV Basic 版无脚本目录；非默认安装可设 AKDAGENT_SV_SCRIPTS_DIRS 覆盖）`, installs }
            }
            const results = []
            for (const it of picked) {
              try {
                results.push({ ...it, ...installBridgeScripts(it.scriptsDir), ok: true })
              } catch (e) {
                results.push({ ...it, ok: false, error: e instanceof Error ? e.message : String(e) })
              }
            }
            return {
              ok: results.some((r) => r.ok),
              results,
              hint: '在宿主里「脚本 → 重新检查脚本」后运行 AKDAgentBridge（Start）；桥在线后用 sv_ping / mcp__sv__sv_ping 确认。',
            }
          },
        }),
      ),
    'akdagent: install tool',
  )

  // 4. 公告段
  let disposeSection
  const refresh = () => {
    disposeSection?.()
    disposeSection = undefined
    if (!cfg().enabled) return
    if (cfg().announceToAgent) {
      disposeSection = ctx.systemPrompt.section({
        name: 'plugin:akdagent',
        order: SECTION_ORDER,
        text: AKDAGENT_GUIDANCE,
      })
    }
  }
  refresh()
  ctx.effect(() => () => {
    disposeSection?.()
    disposeSection = undefined
  }, 'akdagent: announcement')
}
