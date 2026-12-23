// f0-style-window.cjs —— 「F0 风格向量」窗口 + IPC 接线（2026-12-18）
//
// 数据源：electron/src/f0-style-vectors/（= tools/f0-style-vectors 的产品拷贝）
//   风格 → F0 的 **fixed_style**：f0 F0Stage.fixed_style（F0 树 children[2] 张量）
//   = 32 × f32，F0 实现逐帧拼进 F0 输入的 `style` 通道。
//   10 个风格，各有 32 维向量（只留风格；2026-12-23 新增「流行抒情」）。
//
// main.js 只用两行：
//     const f0StyleWindow = require('./f0-style-window.cjs')
//     f0StyleWindow.registerF0StyleIpc({ ipcMain })
// 带 --f0-style 启动时打开窗口（与旧 --pitch-curve 开关同一形状）。
'use strict'

const path = require('path')
const styleVec = require('./f0-style-vectors/index.js')

const CHANNELS = [
  'akdagent-f0-style-list',
  'akdagent-f0-style-get',
  'akdagent-f0-style-nearest',
  'akdagent-f0-style-close',
]

/**
 * 注册 4 个通道（按「风格」取向量）。
 * @param {object} o
 * @param {object} o.ipcMain  Electron 的 ipcMain
 * @param {Function} [o.closeWindow] close 通道要关的窗口
 * @returns {{ channels: string[], dispose: Function }}
 */
function registerF0StyleIpc(o) {
  const opts = o || {}
  const ipcMain = opts.ipcMain
  if (!ipcMain || typeof ipcMain.handle !== 'function') {
    throw new Error('registerF0StyleIpc 需要 ipcMain')
  }
  const closeWindow = typeof opts.closeWindow === 'function' ? opts.closeWindow : () => {}
  const registered = []
  const handle = (ch, fn) => { ipcMain.handle(ch, fn); registered.push(ch) }

    handle('akdagent-f0-style-list', () => ({
      ok: true,
      dim: styleVec.F0_STYLE_DIM,
      styles: styleVec.STYLES.slice(),
    }))

    handle('akdagent-f0-style-get', (_e, style) => {
      try {
        if (!styleVec.STYLES.includes(style)) return { ok: false, error: 'not-found', style: String(style) }
        return { ok: true, style, dim: styleVec.F0_STYLE_DIM, vector: styleVec.getF0Style(style) }
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) }
      }
    })

    handle('akdagent-f0-style-nearest', (_e, style, k) => {
      try {
        return { ok: true, style, list: styleVec.nearest(style, typeof k === 'number' && k > 0 ? k : 3) }
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) }
      }
    })

  ipcMain.on('akdagent-f0-style-close', () => { try { closeWindow() } catch { /* 忽略关闭异常 */ } })
  registered.push('akdagent-f0-style-close')

  return {
    channels: registered,
    dispose() {
      for (const ch of registered) {
        try { if (typeof ipcMain.removeHandler === 'function') ipcMain.removeHandler(ch) } catch { /* 忽略 */ }
        try { if (typeof ipcMain.removeAllListeners === 'function') ipcMain.removeAllListeners(ch) } catch { /* 忽略 */ }
      }
    },
  }
}

/**
 * 开（或聚焦）「F0 风格向量」窗口。
 * @param {object} o
 * @param {Function} o.BrowserWindow  Electron 的 BrowserWindow 构造器
 * @param {string} [o.preloadPath]    默认同目录 f0-style-preload.js
 * @param {string} [o.htmlPath]       默认同目录 f0-style.html
 * @param {object} [o.windowOptions]
 */
function openF0StyleWindow(o) {
  const opts = o || {}
  const BrowserWindow = opts.BrowserWindow
  if (typeof BrowserWindow !== 'function') throw new Error('openF0StyleWindow 需要 BrowserWindow')
  const preloadPath = opts.preloadPath || path.join(__dirname, 'f0-style-preload.js')
  const htmlPath = opts.htmlPath || path.join(__dirname, 'f0-style.html')

  const win = new BrowserWindow(Object.assign({
    width: 1000,
    height: 700,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
    },
  }, opts.windowOptions || {}))

  win.loadFile(htmlPath)
  if (typeof win.once === 'function') win.once('ready-to-show', () => { try { win.show() } catch { /* 忽略 */ } })
  return win
}

module.exports = { CHANNELS, registerF0StyleIpc, openF0StyleWindow }
