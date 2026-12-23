/**
 * F0 风格向量窗口（f0-style.html）的 preload —— 只做转发。
 *
 *   window.f0style.list()                → { ok, dim:32, styles:[风格…] }
 *   window.f0style.get(style)            → { ok, style, dim, vector:number[32] } 或 { ok:false, error:'not-found' }
 *   window.f0style.nearest(style, k)     → { ok, style, list:[{style,cosine}] }
 *   window.f0style.getNotes()            → { ok, current, groupName, noteCount, notes:[…], selected:[indexInParent…] }
 *                                          或 { ok:false, error }（桥离线时如实报错）
 *   window.f0style.bridgeState()         → { ok, fresh, ageSec, hostName, isSV2, reason }（只读心跳）
 *   window.f0style.close()               → 无返回（ipcRenderer.send）
 *
 * 数据 = 风格 → F0 网络的 fixed_style（f0 F0Stage.fixed_style）：32 × f32（只留风格，不带声库信息）。
 */
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('f0style', {
  list: () => ipcRenderer.invoke('akdagent-f0-style-list'),
  get: (name) => ipcRenderer.invoke('akdagent-f0-style-get', name),
  nearest: (name, k) => ipcRenderer.invoke('akdagent-f0-style-nearest', name, k),
  getNotes: () => ipcRenderer.invoke('akdagent-f0-notes'),
  bridgeState: () => ipcRenderer.invoke('akdagent-f0-bridge'),
  compute: (style, opts) => ipcRenderer.invoke('akdagent-f0-compute', style, opts),
  close: () => ipcRenderer.send('akdagent-f0-style-close'),
})
