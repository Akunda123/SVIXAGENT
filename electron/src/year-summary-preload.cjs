// 年度总结页 preload（2026-12-23）：第一页填/选工程文件夹 → 扫描
// 只暴露两个方法：window.yearSummary.pickFolders() → Promise<string[]>
//               window.yearSummary.scan(folders) → Promise<{ok, code?, out?, err?, error?}>
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('yearSummary', {
  pickFolders: () => ipcRenderer.invoke('akdagent-ys-pick-folders'),
  scan: (folders) => ipcRenderer.invoke('akdagent-ys-scan', folders),
})
