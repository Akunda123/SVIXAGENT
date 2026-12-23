#!/usr/bin/env node
// start-svdaw.cjs —— 用 detached + stdio:'ignore' 启动 SVDaw（不继承句柄 → DSH pwsh 不会挂住）
// 用法: node start-svdaw.cjs [--args "..."]   （默认 --load synthv-studio-plugin --no-restore）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const REL = 'C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release';
const exe = path.join(REL, 'SVDaw.exe');
if (!fs.existsSync(exe)) { console.log('SVDaw.exe not found: ' + exe); process.exit(1); }

const args = process.argv.includes('--args')
  ? String(process.argv[process.argv.indexOf('--args') + 1] || '').split(/\s+/).filter(Boolean)
  : ['--load', 'synthv-studio-plugin'];

const child = spawn(exe, args, { cwd: REL, detached: true, stdio: 'ignore', windowsHide: false });
child.unref();
console.log('spawned SVDaw pid=' + child.pid + ' args=' + args.join(' '));
