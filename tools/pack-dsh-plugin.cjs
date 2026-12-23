#!/usr/bin/env node
/**
 * 打 **DSH 插件包**（`@akdagent/dsh-plugin`）→ 一个独立的 `.tgz`，与 exe / dmg 并列放在发布目录。
 *
 * 用法（**可复用**：`npm run build`（server）/ `npm run dist`（electron）/ CI / mac-build.sh 都调它）：
 *   node tools/pack-dsh-plugin.cjs               # 同步资产 + 镜像 runtime + 打 .tgz（默认 out=electron/release）
 *   node tools/pack-dsh-plugin.cjs --refresh     # 只刷新插件资产、**不打 tgz**（很快；`npm run build` 用这个）
 *   AKDAGENT_PACK_PLUGIN=1 node tools/pack-dsh-plugin.cjs --refresh   # 刷新后**也打 tgz**
 *   node tools/pack-dsh-plugin.cjs --out <dir>   # 改 tgz 输出目录
 *   node tools/pack-dsh-plugin.cjs --runtime <现有的 server runtime 目录>   # 用指定 runtime（与 exe 同一份）
 *   node tools/pack-dsh-plugin.cjs --no-runtime  # 不碰 vendor（直接把现有 dsh-plugin/akdagent 打包）
 *
 * 行为：
 *   - 同步 `skills/` → `dsh-plugin/akdagent/skills/`、`sv/{AKDAgentBridge.lua,AKDAgentPanel.js}` → `dsh-plugin/akdagent/sv/`
 *   - `vendor/server`：
 *       · `--refresh`：只把 `server/dist` 与 `server/package.json` 拷进去（快；依赖集合变了或 vendor 不存在 ⇒ 自动回退全量组装）
 *       · 否则：`--runtime` 给了就镜像它（与 exe/dmg 同一份运行时），没给就镜像 `dist/server-runtime`，
 *         都没有 ⇒ 调 `build-dsh-plugin.cjs` 现场全量组装
 *   - 插件 version 跟 `electron/package.json`；架构取自 runtime 的 `STAGING.json`
 *   - 产物：`<out>/AKDAgent-dsh-plugin-<版本>-<arch>.tgz`
 *       （`dsh plugin --profile web add <tgz>` 即可安装）
 */
'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const PLUGIN = path.join(ROOT, 'dsh-plugin', 'akdagent')

function opt(name, def) {
  const i = process.argv.indexOf(name)
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def
}
const hasFlag = (name) => process.argv.includes(name)

const OUT = path.resolve(process.cwd(), opt('--out', path.join(ROOT, 'electron', 'release')))
const RUNTIME = opt('--runtime', path.join(ROOT, 'dist', 'server-runtime'))
const REFRESH = hasFlag('--refresh')
const NO_RUNTIME = hasFlag('--no-runtime')

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }) } catch { /* 忽略 */ }
}
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true })
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name)
    const d = path.join(dst, e.name)
    if (e.isDirectory()) copyDir(s, d)
    else if (e.isFile()) fs.copyFileSync(s, d)
  }
}
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch { return null }
}
function sameJson(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

if (!fs.existsSync(PLUGIN)) {
  console.log('· 没有 dsh-plugin/akdagent（跳过 DSH 插件）')
  process.exit(0)
}

console.log('== DSH 插件包' + (REFRESH ? '（刷新）' : '') + ' ==')

// ① 同步 skills / sv（与 build-dsh-plugin.cjs 同一份真源）
const skillsSrc = path.join(ROOT, 'skills')
if (fs.existsSync(skillsSrc)) {
  rmrf(path.join(PLUGIN, 'skills'))
  copyDir(skillsSrc, path.join(PLUGIN, 'skills'))
}
const svDst = path.join(PLUGIN, 'sv')
rmrf(svDst)
fs.mkdirSync(svDst, { recursive: true })
for (const [src, name] of [
  [path.join(ROOT, 'sv', 'lua', 'AKDAgentBridge.lua'), 'AKDAgentBridge.lua'],
  [path.join(ROOT, 'sv', 'panel', 'AKDAgentPanel.js'), 'AKDAgentPanel.js'],
]) {
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(svDst, name))
}

// ② vendor/server
const vendorServer = path.join(PLUGIN, 'vendor', 'server')
const serverPkg = readJson(path.join(ROOT, 'server', 'package.json')) || {}
const vendorPkg = readJson(path.join(vendorServer, 'package.json')) || {}
const serverDeps = serverPkg.dependencies || {}
const vendorDeps = vendorPkg.dependencies || {}
const depsSame = sameJson(serverDeps, vendorDeps)
const vendorReady = fs.existsSync(path.join(vendorServer, 'dist', 'index.js'))
const vendorModelsReady = fs.existsSync(path.join(vendorServer, 'models'))

function fullAssemble() {
  console.log('  全量组装（build-dsh-plugin.cjs）…')
  const r = spawnSync(process.execPath, [path.join(__dirname, 'build-dsh-plugin.cjs')], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error('✗ build-dsh-plugin.cjs 失败')
    process.exit(r.status ?? 1)
  }
}

let runtimeDir = vendorServer
if (NO_RUNTIME) {
  if (!vendorReady) {
    console.error('✗ --no-runtime 但 vendor/server 里没有 dist/index.js（先跑 build-dsh-plugin.cjs）')
    process.exit(1)
  }
} else if (REFRESH) {
  // 快路：只换 server/dist + package.json。依赖变了 / vendor 不存在 ⇒ **只警告不重建**（postbuild 钩子不许背 500MB 重建）
  if (!vendorReady || !vendorModelsReady || !depsSame) {
    const why = !vendorReady ? 'vendor 不存在（还没跑过 build-dsh-plugin.cjs）' : (!vendorModelsReady ? 'vendor 里没有 models' : 'server 依赖集合变了（先跑 build-dsh-plugin.cjs）')
    console.log('  ' + why + ' ⇒ 跳过刷新（不影响 server 构建本身）')
    process.exit(0)
  }
  rmrf(path.join(vendorServer, 'dist'))
  copyDir(path.join(ROOT, 'server', 'dist'), path.join(vendorServer, 'dist'))
  fs.copyFileSync(path.join(ROOT, 'server', 'package.json'), path.join(vendorServer, 'package.json'))
  console.log('  vendor/server/dist ← server/dist')
} else if (fs.existsSync(RUNTIME) && fs.existsSync(path.join(RUNTIME, 'dist', 'index.js'))) {
  rmrf(vendorServer)
  copyDir(RUNTIME, vendorServer)
  console.log('  vendor/server ← ' + path.relative(ROOT, RUNTIME))
} else {
  console.log('  没有现成的 server runtime ⇒ 全量组装')
  fullAssemble()
}

// ③ 版本号跟 electron/package.json（发布物以那为准）
const electronPkg = readJson(path.join(ROOT, 'electron', 'package.json')) || {}
const version = String(electronPkg.version || '0.0.0')
const pluginPkgFile = path.join(PLUGIN, 'package.json')
const pluginPkg = readJson(pluginPkgFile)
if (!pluginPkg) {
  console.error('✗ 插件 package.json 读不了：' + pluginPkgFile)
  process.exit(1)
}
if (pluginPkg.version !== version) {
  pluginPkg.version = version
  fs.writeFileSync(pluginPkgFile, JSON.stringify(pluginPkg, null, 2) + '\n')
  console.log('  version → ' + version)
}

if (REFRESH) {
  if (process.env.AKDAGENT_PACK_PLUGIN !== '1') {
    console.log('✓ 插件资产已刷新（未打 tgz；要 tgz：去掉 --refresh，或设 AKDAGENT_PACK_PLUGIN=1）')
    process.exit(0)
  }
  console.log('  AKDAGENT_PACK_PLUGIN=1 ⇒ 刷新后继续打 tgz')
}

// ④ 架构（取 runtime 的台账；没有就 x64）
const staging = readJson(path.join(runtimeDir, 'STAGING.json')) || {}
const arch = String(staging.arch || 'x64')

// ⑤ npm pack → 改名
fs.mkdirSync(OUT, { recursive: true })
const npmCli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
const npmArgs = ['pack', '--pack-destination', OUT]
const pack = fs.existsSync(npmCli)
  ? spawnSync(process.execPath, [npmCli, ...npmArgs], { cwd: PLUGIN, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
  : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', npmArgs, { cwd: PLUGIN, shell: process.platform === 'win32', stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
if (pack.status !== 0) {
  console.error('✗ npm pack 失败')
  console.error(pack.stderr || pack.stdout || '')
  process.exit(pack.status ?? 1)
}
const packedName = String(pack.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop()
const packedPath = packedName ? path.join(OUT, packedName) : null
if (!packedPath || !fs.existsSync(packedPath)) {
  console.error('✗ npm pack 没产出文件（输出：' + String(pack.stdout || '').slice(-300) + '）')
  process.exit(1)
}
const target = path.join(OUT, `AKDAgent-dsh-plugin-${version}-${arch}.tgz`)
if (path.resolve(packedPath) !== path.resolve(target)) {
  rmrf(target)
  fs.renameSync(packedPath, target)
}
const mb = (fs.statSync(target).size / 1048576).toFixed(1)
console.log('✓ ' + target + '（' + mb + ' MB）')
console.log('  安装：dsh plugin --profile web add ' + target)
