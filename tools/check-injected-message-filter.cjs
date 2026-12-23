#!/usr/bin/env node
/**
 * 守卫：AKDAgent 客户端的三处「注入消息过滤」必须同一口径
 *   · electron/src/panel-bridge.js  isSystemInjectedUserMessage(text, msg)   —— 侧栏面板镜像
 *   · electron/src/main.js          isSystemInjectedUserMessage(text, msg)   —— 会话导出
 *   · electron/src/orb.html         isInjectedUserMessage(text, msg)         —— 悬浮球聊天窗
 *
 * 背景（2026-12-16）：
 *   DSH 把运行时注入的内容也记成 user/message（source.kind: skill-catalog / agent-instructions /
 *   skill-invocation / plugin / plugin:ide-context-injector / session-reference …）。客户端若只靠
 *   文本特征过滤会漏（如 `<skill_content …>`、`# IDE 实时上下文`），或漏在没有过滤的路径上。
 *   这里钉住：**三处函数行为一致**，且 `source.kind !== 'user'` 一律判注入。
 *
 * 用法：node tools/check-injected-message-filter.cjs
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '..')
const TARGETS = [
  { file: 'electron/src/panel-bridge.js', fn: 'isSystemInjectedUserMessage' },
  { file: 'electron/src/main.js', fn: 'isSystemInjectedUserMessage' },
  { file: 'electron/src/orb.html', fn: 'isInjectedUserMessage' },
]

const CASES = [
  ['user 正常消息', { source: { kind: 'user' } }, 'hello', false],
  ['user 正常消息（中文）', { source: { kind: 'user' } }, '你好', false],
  ['skill-catalog（技能目录）', { source: { kind: 'skill-catalog' } }, '<system-reminder>\nA skill…', true],
  ['skill-invocation（<skill_content>）', { source: { kind: 'skill-invocation', name: 'sv-vocal-tuning' } }, '<skill_content name="sv-vocal-tuning">\n# …\n</skill_content>', true],
  ['plugin:ide-context-injector（IDE 上下文）', { source: { kind: 'plugin:ide-context-injector' } }, '# IDE 实时上下文\n\n…', true],
  ['plugin 通用', { source: { kind: 'plugin' } }, 'whatever', true],
  ['agent-instructions', { source: { kind: 'agent-instructions' } }, '<system-reminder>…', true],
  ['session-reference', { source: { kind: 'session-reference' } }, 'recalled…', true],
  ['user 但文本是 reminder（兜底）', { source: { kind: 'user' } }, '<system-reminder>x</system-reminder>', true],
  ['user 但文本是 skill_content（兜底）', { source: { kind: 'user' } }, '<skill_content name="x">…', true],
  ['无 source + IDE 上下文（兜底）', {}, '# IDE 实时上下文\n…', true],
  ['无 source + 正常文本', {}, '正常消息', false],
]

function extractFunction(source, name) {
  const i = source.indexOf('function ' + name)
  if (i < 0) throw new Error('找不到函数 ' + name)
  let depth = 0
  const open = source.indexOf('{', i)
  for (let k = open; k < source.length; k++) {
    if (source[k] === '{') depth += 1
    else if (source[k] === '}') { depth -= 1; if (depth === 0) return source.slice(i, k + 1) }
  }
  throw new Error('函数体括号不配对 ' + name)
}

let failed = 0
for (const { file, fn } of TARGETS) {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
  let code
  try {
    code = extractFunction(source, fn)
  } catch (e) {
    console.log('  [FAIL] ' + file + '：' + e.message)
    failed += 1
    continue
  }
  const ctx = { __cases: CASES, result: [] }
  vm.createContext(ctx)
  try {
    vm.runInContext(code + '\nresult = __cases.map(([name, msg, text]) => [name, ' + fn + '(text, msg)])', ctx)
  } catch (e) {
    console.log('  [FAIL] ' + file + '：函数执行出错 ' + e.message)
    failed += 1
    continue
  }
  let bad = 0
  for (const [name, got] of ctx.result) {
    const want = CASES.find((c) => c[0] === name)[3]
    if (got !== want) { bad += 1; console.log('  [FAIL] ' + file + ' · ' + name + '：got ' + got + '，want ' + want) }
  }
  if (bad === 0) console.log('  [ok]   ' + file + '（' + fn + '）· ' + CASES.length + ' 个用例')
  else failed += bad
}

if (failed > 0) {
  console.log('\n❌ 注入消息过滤不一致 / 漏判：' + failed + ' 处')
  process.exit(1)
}
console.log('\n✅ 三处注入消息过滤一致（' + CASES.length + ' 个用例）')
