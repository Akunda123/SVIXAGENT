#!/usr/bin/env node
/**
 * 组装 @akdagent/dsh-plugin 的随包资产（dsh-plugin/akdagent/）：
 *   1) server 运行时 → dsh-plugin/akdagent/vendor/server/  （复用 tools/build-server-runtime.cjs --out）
 *   2) skills        → dsh-plugin/akdagent/skills/
 *   3) SV 桥脚本     → dsh-plugin/akdagent/sv/AKDAgentBridge.lua（+ SV2/IX 用的 AKDAgentPanel.js）
 *
 * 用法：
 *   node tools/build-dsh-plugin.cjs              # 全量（带模型：crepe / MDX / chordnet / nmp / game-small）
 *   node tools/build-dsh-plugin.cjs --no-models  # 不带模型（音频/模型类工具会报缺模型）
 *
 * 说明：
 *   - 可选下载的模型（game-medium / game-large / rmvpe）**不进包**（build-server-runtime 的
 *     OPTIONAL_MODEL_DIRS 已排除）；用户可把它们放到 <plugin>/vendor/server/models/ 对应目录
 *     （或设 AKDAGENT_OPTIONAL_MODELS_DIR 指到别处）。
 *   - vendor/ 体积大（≈ 500 MB），由本脚本生成；改 server 后重跑本脚本即可更新插件。
 */
'use strict'

const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const PLUGIN = path.join(ROOT, 'dsh-plugin', 'akdagent')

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

function sizeMB(p) {
  try {
    let total = 0
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name)
        if (e.isDirectory()) walk(f)
        else if (e.isFile()) total += fs.statSync(f).size
      }
    }
    walk(p)
    return total / 1048576
  } catch {
    return 0
  }
}

console.log('== 组装 @akdagent/dsh-plugin ==')
if (!fs.existsSync(PLUGIN)) {
  console.error('✗ 插件目录不存在：' + PLUGIN)
  process.exit(1)
}

// ① server 运行时（dist + node_modules + models，不含可选下载模型）
const runtimeOut = path.join(PLUGIN, 'vendor', 'server')
rmrf(runtimeOut)
console.log('① 构建 server 运行时 → ' + path.relative(ROOT, runtimeOut))
const args = [path.join(__dirname, 'build-server-runtime.cjs'), '--out', runtimeOut]
if (process.argv.includes('--no-models')) args.push('--no-models')
const r = spawnSync(process.execPath, args, { stdio: 'inherit' })
if (r.status !== 0) {
  console.error('✗ build-server-runtime 失败（exit ' + r.status + '）')
  process.exit(r.status ?? 1)
}

// ② skills
const skillsSrc = path.join(ROOT, 'skills')
const skillsDst = path.join(PLUGIN, 'skills')
if (fs.existsSync(skillsSrc)) {
  rmrf(skillsDst)
  copyDir(skillsSrc, skillsDst)
  console.log('② skills → ' + path.relative(ROOT, skillsDst) + '（' + fs.readdirSync(skillsDst).length + ' 个）')
} else {
  console.warn('② 没有 skills/ 目录，跳过')
}

// ③ SV 桥脚本 + 面板脚本
const svDst = path.join(PLUGIN, 'sv')
rmrf(svDst)
fs.mkdirSync(svDst, { recursive: true })
for (const [src, name] of [
  [path.join(ROOT, 'sv', 'lua', 'AKDAgentBridge.lua'), 'AKDAgentBridge.lua'],
  [path.join(ROOT, 'sv', 'panel', 'AKDAgentPanel.js'), 'AKDAgentPanel.js'],
]) {
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(svDst, name))
    console.log('③ sv/' + name + '（' + (fs.statSync(src).size / 1024).toFixed(1) + ' KB）')
  } else {
    console.warn('③ 缺 ' + path.relative(ROOT, src) + '，跳过')
  }
}

// ④ 汇总
const total = sizeMB(PLUGIN)
console.log('✓ 完成：' + path.relative(ROOT, PLUGIN) + '（' + total.toFixed(1) + ' MB）')
console.log('  安装：dsh plugin --profile web add ' + PLUGIN)
console.log('  （装完重启 DSH 两次：第一次 host 插件写 MCP 条目，第二次加载 mcp__sv__* 工具）')
