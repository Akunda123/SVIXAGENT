#!/usr/bin/env node
// write-envelopes.cjs — 在导出的 svp 里给轨 0 写 3 条 vocalModes 包络 → 另存为可 import 的文件
'use strict';
const fs = require('fs');
const SRC = 'C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-fx-export.svp';
const DST = 'C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-fx-env-import.svp';
const BPM = 150, BLICK = 705600000;
const s2b = s => Math.round(s * BPM / 60 * BLICK);

const j = JSON.parse(fs.readFileSync(SRC, 'utf8'));
console.log('mixer in svp:', JSON.stringify(j.scriptData.mixer));
const t = j.tracks[0];
if (!t.mainGroup.vocalModes) t.mainGroup.vocalModes = {};
const before = Object.keys(t.mainGroup.vocalModes).length;

// 值域 0..150（applyVmAutos 用 v/150 归一化后喂给 plug param）
const envs = {
  // Pro-R 的湿声 Mix：20s 起起伏，28s 推到最大
  FabFilterProR_Mix: [[19.0, 20], [22.0, 90], [25.0, 40], [28.0, 115], [30.5, 25]],
  // Pro-C 2 的阈值：慢慢推低再抬高
  FabFilterProC2_Threshold: [[19.0, 105], [23.0, 75], [27.0, 110], [30.5, 85]],
  // Pro-Q 3 的 Output Level：小幅呼吸
  FabFilterProQ3_OutputLevel: [[19.0, 75], [21.0, 84], [25.0, 75], [27.0, 88], [30.5, 75]],
};

for (const [name, pts] of Object.entries(envs)) {
  const flat = [];
  for (const [sec, v] of pts) flat.push(s2b(sec), v);
  t.mainGroup.vocalModes[name] = { mode: 'cubic', points: flat };
}

fs.writeFileSync(DST, JSON.stringify(j), 'utf8');
console.log(`wrote ${Object.keys(envs).length} envelopes (before ${before}) -> ${DST} (${fs.statSync(DST).size} B)`);
for (const [name, v] of Object.entries(t.mainGroup.vocalModes)) {
  console.log('  ' + name + ' : ' + v.points.length / 2 + ' pts  first=' + JSON.stringify(v.points.slice(0, 4)));
}
// 自检：key 必须与 refreshVmAutosFromState 拼出的 vmn 匹配
function vmSanitize(s) { return String(s).replace(/[^A-Za-z0-9]/g, ''); }
for (const [name, plug, param] of [['FabFilterProR_Mix', 'FabFilter Pro-R', 'Mix'], ['FabFilterProC2_Threshold', 'FabFilter Pro-C 2', 'Threshold'], ['FabFilterProQ3_OutputLevel', 'FabFilter Pro-Q 3', 'Output Level']]) {
  const vmn = 'vocalMode_' + vmSanitize(plug) + '_' + vmSanitize(param);
  console.log('  expect vmn=' + vmn + ' | substring10=' + vmn.substring(10) + ' | match=' + (vmn.substring(10) === name));
}
console.log('tracks:', j.tracks.length, '| t0 notes:', t.mainGroup.notes.length, '| t1 notes:', j.tracks[1].mainGroup.notes.length);
