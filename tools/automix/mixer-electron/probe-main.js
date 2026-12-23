// 临时探针：show:false 的隐藏窗口加载混音台页面，抓 console 错误（不抢前台）
'use strict';
const { app, BrowserWindow } = require('electron');
const fs = require('fs'), path = require('path');
const LOG = path.join(__dirname, 'probe.log');
try { fs.writeFileSync(LOG, ''); } catch (e) {}
const W = (s) => { try { fs.appendFileSync(LOG, new Date().toTimeString().slice(0, 8) + ' ' + s + '\n'); } catch (e) {} };
app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false, width: 1200, height: 800 });
  win.webContents.on('console-message', (e, level, message, line, sourceId) => W('console[' + level + '] ' + message + ' @' + line + ' ' + sourceId));
  win.webContents.on('did-fail-load', (e, code, desc) => W('did-fail-load ' + code + ' ' + desc));
  win.webContents.on('did-finish-load', () => W('did-finish-load'));
  win.loadURL('http://127.0.0.1:34569/');
  setTimeout(async () => {
    try { const t = await win.webContents.executeJavaScript('document.body.innerText.slice(0,300)'); W('BODY: ' + String(t).replace(/\n/g, ' | ')); } catch (e) { W('BODY ERR ' + e.message); }
    app.quit();
  }, 6000);
});
