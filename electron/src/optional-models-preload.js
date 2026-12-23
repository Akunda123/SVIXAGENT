'use strict'
/**
 * 「可选下载」页（optional-models/index.html）的 preload —— 只做转发，不含业务。
 * 主进程实现（ipcMain.handle）：
 *   akdagent-optional-models-list        → [{id,label,desc,sizeMB,license,installed,dir}]
 *   akdagent-optional-models-download id → {ok,id}|{ok:false,error}
 *   akdagent-optional-models-remove   id → {ok,id}|{ok:false,error}
 *   akdagent-optional-models-open-dir id → {ok,dir}|{ok:false,error}
 * 进度事件（ipcMain → renderer，send）：akdagent-optional-models-progress {id,done,total,file}
 */
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('optionalModels', {
  list: () => ipcRenderer.invoke('akdagent-optional-models-list'),
  download: (id) => ipcRenderer.invoke('akdagent-optional-models-download', id),
  remove: (id) => ipcRenderer.invoke('akdagent-optional-models-remove', id),
  openDir: (id) => ipcRenderer.invoke('akdagent-optional-models-open-dir', id),
  onProgress: (cb) => {
    const fn = (_e, data) => { try { cb(data) } catch { /* 忽略 */ } }
    ipcRenderer.on('akdagent-optional-models-progress', fn)
    return () => ipcRenderer.removeListener('akdagent-optional-models-progress', fn)
  },
})
