// mixer-electron —— 音频模式「混音台」的 Electron 窗口（不再开浏览器网页）
// 只负责开一个 BrowserWindow 装 http://127.0.0.1:34569/ （页面/接口仍由 mixer.cjs 提供）
'use strict';
const { app, BrowserWindow, Menu } = require('electron');
const fs = require('fs'), path = require('path');
const LOGF = path.join(__dirname, 'mixer-electron.log');
function logl(s){ try{ fs.appendFileSync(LOGF, new Date().toTimeString().slice(0,8)+' '+s+'\n'); }catch(e){} }

const MIXER_URL = 'http://127.0.0.1:34569/';

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;

  function createWindow() {
    win = new BrowserWindow({
      width: 1320,
      height: 860,
      minWidth: 760,
      minHeight: 480,
      title: '混音台 · 音频模式',
      backgroundColor: '#1b1b1f',
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    win.setMenuBarVisibility(false);
    win.webContents.on('console-message', (e, level, message, line, sourceId) => logl('console['+level+'] '+message+' @'+line+' '+sourceId));
    win.webContents.on('did-fail-load', (e, code, desc) => logl('did-fail-load '+code+' '+desc));
    win.webContents.on('did-finish-load', () => logl('did-finish-load'));
    win.loadURL(MIXER_URL);
    win.on('closed', () => { win = null; });
  }

  app.whenReady().then(() => { Menu.setApplicationMenu(null); createWindow(); });

  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); }
  });
  app.on('window-all-closed', () => app.quit());
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}
