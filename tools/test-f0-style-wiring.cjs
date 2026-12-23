#!/usr/bin/env node
/**
 * `test-f0-style-wiring.cjs` —— F0 风格向量（style-only）接线模块的单元测试
 *
 * 2026-12-19：数据/源码/electron 都脱去声库信息，只留「风格 → 32 维向量」。
 * 用假 ipcMain 跑，**不启动 Electron、不碰 SV**。
 */
'use strict'

const path = require('path')
const fs = require('fs')
const SRC = path.join(__dirname, '..', 'electron', 'src')
const W = require(path.join(SRC, 'f0-style-window.cjs'))
const SV = require(path.join(SRC, 'f0-style-vectors', 'index.js'))
const TOOLS = path.join(__dirname, 'f0-style-vectors')

let pass = 0
let fail = 0
function ok(cond, msg) {
  if (cond) { pass++; console.log('  ✅ ' + msg) } else { fail++; console.log('  ❌ ' + msg) }
}
function head(t) { console.log('\n' + t) }

function fakeIpc() {
  const handlers = new Map()
  const listeners = new Map()
  return {
    handlers, listeners,
    handle(ch, fn) { handlers.set(ch, fn) },
    on(ch, fn) { listeners.set(ch, fn) },
    removeHandler(ch) { handlers.delete(ch) },
    removeAllListeners(ch) { listeners.delete(ch) },
  }
}

/* ① 风格字典：只有风格 */
head('① 风格字典（style-only）')
{
  const styles = SV.STYLES
  ok(Array.isArray(styles) && styles.length === 10, '10 个风格（实际 ' + styles.length + '）')
  ok(styles.includes('美声') && styles.includes('戏剧') && styles.includes('K-pop'), '含 美声/戏剧/K-pop')
  ok(styles.includes('流行抒情'), '含 2026-12-23 新增的 流行抒情')
  ok(!styles.includes('美声低音'), '美声低音已去掉')
  ok(styles.every((s) => Array.isArray(SV.getF0Style(s)) && SV.getF0Style(s).length === 32), '每个风格 32 维')
  let threw = false
  try { SV.getF0Style('不存在') } catch (e) { threw = true }
  ok(threw, '未知风格抛错')
  const a = SV.getF0Style('美声'); a[0] = 999
  ok(SV.getF0Style('美声')[0] !== 999, 'getF0Style 返回拷贝')
  const nr = SV.nearest('美声', 3)
  ok(nr.length === 3 && nr.every((x) => x.style !== '美声'), 'nearest 返回 3 个别的风格')
  ok(nr[0].cosine >= nr[1].cosine && nr[1].cosine >= nr[2].cosine, 'nearest 按余弦降序')
  const cm = SV.cosineMatrix()
  ok(cm.styles.length === 10 && cm.matrix.length === 10 && Math.abs(cm.matrix[0][0] - 1) < 1e-9, 'cosineMatrix 10×10 对角 1')
}

/* ② 文件一致 + 无声音线索 */
head('② 文件一致 / 脱去声库信息')
{
  const a = fs.readFileSync(path.join(TOOLS, 'f0_style_vectors.json'), 'utf8')
  const b = fs.readFileSync(path.join(SRC, 'f0-style-vectors', 'f0_style_vectors.json'), 'utf8')
  ok(a === b, 'tools 与 electron 的 f0_style_vectors.json 一致')
  ok(!fs.existsSync(path.join(SRC, 'f0-style-vectors', 'data.json')), 'electron 里没有 data.json（声库级）')
  ok(!fs.existsSync(path.join(SRC, 'f0-style-vectors', 'f0_style_vectors_by_voice.json')), 'electron 里没有 f0_style_vectors_by_voice.json（声库级）')
  ok(!fs.existsSync(path.join(SRC, 'f0-style-vectors', 'data.json')) && !fs.existsSync(path.join(SRC, 'f0-style-vectors', 'f0_style_vectors_by_voice.json')), 'electron 产品面只剩风格（tools 的 data.json 等是 dev-only）')
  const keys = Object.keys(JSON.parse(a))
  ok(keys.length === 10 && keys.every((k) => SV.STYLES.includes(k)), 'JSON 顶层键全是风格名')
  ok(!a.includes('声库'), 'JSON 不含「声库」')
}

/* ③ IPC 通道 */
head('③ IPC（list / get / nearest / close）')
{
  const ipc = fakeIpc(); let closed = 0
  const reg = W.registerF0StyleIpc({ ipcMain: ipc, closeWindow: () => { closed++ } })
  ok(ipc.handlers.has('akdagent-f0-style-list') && ipc.handlers.has('akdagent-f0-style-get') && ipc.handlers.has('akdagent-f0-style-nearest'), '3 个 handle 已注册')
  ok(ipc.listeners.has('akdagent-f0-style-close'), 'close 监听已注册')
  const list = ipc.handlers.get('akdagent-f0-style-list')()
  ok(list.ok && list.dim === 32 && list.styles.length === 10, 'list: dim 32 / 10 styles')
  ok(!('voices' in list), 'list 不再返回 voices')
  const g = ipc.handlers.get('akdagent-f0-style-get')(null, '美声')
  ok(g.ok && Array.isArray(g.vector) && g.vector.length === 32, 'get 美声 → 32 维')
  ok(!('uuid' in g) && !('name' in g) && !('rateHz' in g), 'get 不再带声库字段')
  const g2 = ipc.handlers.get('akdagent-f0-style-get')(null, 'nope')
  ok(g2.ok === false && g2.error === 'not-found', '未知风格 → not-found')
  const n = ipc.handlers.get('akdagent-f0-style-nearest')(null, '美声', 3)
  ok(n.ok && n.list.length === 3, 'nearest → 3 条')
  ipc.listeners.get('akdagent-f0-style-close')()
  ok(closed === 1, 'close 调 closeWindow')
  reg.dispose()
  ok(ipc.handlers.size === 0, 'dispose 清掉 handlers')
}

console.log('\n' + (fail ? '❌' : '✅') + ' test-f0-style-wiring：通过 ' + pass + ' · 失败 ' + fail)
process.exit(fail ? 1 : 0)
