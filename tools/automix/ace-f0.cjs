#!/usr/bin/env node
// ace-f0.cjs —— ACE F0 调声：纯 agent（acestudio-cli）流程，不经过 F0 网页窗口。
// 用法: node ace-f0.cjs [--track 0] [--clip <uuid>] [--dry]
//   1) acestudio-cli phoneme list + clip note-content  （ACE 拼音声母/韵母）
//   2) ACE → SV mandarin 音素近似映射 → ExplicitScore
//   3) f0-synth.exe render-score → dump（5ms 帧，前导 0.5s）
//   4) F0 原封不动 → [tick, 绝对半音] → vocalpitch write 分 1500 点/段
//   5) 读回 user 层比对
'use strict';
const fs = require('fs'), path = require('path'), { execFileSync, spawnSync } = require('child_process');

const CLI = 'C:/Program Files/ACE Studio/acestudio-cli.exe';
const EXE = 'C:/Users/wujichao/Documents/dshworkspace/_rynthv_src/cubeww-rynthv-45efc7e/target/release/f0-synth.exe';
const VOICE = 'C:/Users/wujichao/AppData/Roaming/Dreamtonics/Synthesizer V Studio 2/databases/967b6ade-567e-4b64-a529-a5fc4b6a732d/205';
const DIR = path.join(__dirname, 'ace-f0-test');
const TPS = 1200; // ACE tick / sec
const CHUNK = 1500;

// ACE 音素(拼音声母/韵母) → SV mandarin token（声母同；韵母拆）
const FIN = { a: 'a', ai: 'a -i', an: 'a -n', ang: 'aa ng', ao: 'ao', e: 'e', ei: 'ee -i', en: 'e -n', eng: 'e/ ng', er: 'a -r', i: 'i', ia: 'ia', ian: 'iae -n', iang: 'iaa ng', iao: 'iao', ie: 'ie', ii: 'iz', iii: 'ir', in: 'i -n', ing: 'i ng', iou: 'iu', ong: 'o ng', ou: 'ou', u: 'u', ua: 'ua', uan: 'ua -n', uang: 'uaa ng', uei: 'ue -i', uen: 'ue/ -n', uo: 'uo', v: 'v', van: 'va -n', ve: 've' };
const INIT = new Set('b p m f d t n l g k h j q x zh ch sh r z c s y w'.split(' '));

function cli(args, opts = {}) {
  return execFileSync(CLI, args, { maxBuffer: 1e9, timeout: opts.timeout || 120000 }).toString();
}
function main() {
  const argv = process.argv.slice(2);
  const dry = argv.includes('--dry');
  const ti = argv.indexOf('--track'); const track = ti >= 0 ? argv[ti + 1] : '0';
  let clip = argv.includes('--clip') ? argv[argv.indexOf('--clip') + 1] : null;
  fs.mkdirSync(DIR, { recursive: true });

  // 1) clip + notes + phonemes
  const clipsJ = JSON.parse(cli(['clip', 'list', '--track-index', track, '--json']));
  if (!clip) { const c = (clipsJ.clips || [])[0]; clip = c && c.clipUuid; }
  if (!clip) throw new Error('no clip on track ' + track);
  const clipInfo = (clipsJ.clips || []).find(x => x.clipUuid === clip) || {};
  const endTick = clipInfo.clipEnd || 266880;
  const nc = JSON.parse(cli(['clip', 'note-content', '--track-index', track, '--clip-index', '0', '--json']));
  const ph = JSON.parse(cli(['phoneme', 'list', '--clip', clip, '--range-begin', '0t', '--range-end', endTick + 't', '--range-scope', 'clip-local', '--json']));
  fs.writeFileSync(path.join(DIR, 'phonemes.json'), JSON.stringify(ph));
  fs.writeFileSync(path.join(DIR, 'note-content.json'), JSON.stringify(nc));
  const notes = (nc.notes || []).slice().sort((a, b) => a.pos - b.pos);
  const phBy = {}; for (const n of ph.notes || []) phBy[n.noteUuid] = n;
  console.log('[ace-f0] clip', clip, 'notes', notes.length, 'phoneme rows', (ph.notes || []).length);

  // 2) score
  const out = []; let cur = 0, last = ['a'], bad = new Set(), miss = 0;
  for (const n of notes) {
    const onset = n.pos / TPS, dur = n.dur / TPS;
    if (onset - cur > 1e-4) out.push({ duration_seconds: +(onset - cur).toFixed(6), pitch: n.pitch, phones: [{ language: 'mandarin', token: 'sil' }] });
    const pn = phBy[n.noteUuid];
    let sv = [];
    if (pn && pn.phonemes && pn.phonemes.length) for (const t of pn.phonemes) { if (INIT.has(t)) sv.push(t); else if (FIN[t]) sv.push(...FIN[t].split(' ')); else bad.add(t); }
    if (!sv.length) { miss++; sv = [last[last.length - 1]]; } else last = sv;
    out.push({ duration_seconds: +dur.toFixed(6), pitch: n.pitch, phones: sv.map(t => ({ language: 'mandarin', token: t })) });
    cur = onset + dur;
  }
  const scorePath = path.join(DIR, 'score-ace-sv.json');
  fs.writeFileSync(scorePath, JSON.stringify({ start_seconds: 0, visible_begin_seconds: 0, notes: out }));
  console.log('[ace-f0] score notes', out.length, 'missPhonemes', miss, 'unknown', [...bad].join(',') || '(none)');

  // 3) f0-synth
  const wav = path.join(DIR, 'ace.wav'), report = path.join(DIR, 'report.json');
  const r = spawnSync(EXE, ['render-score', '--input', scorePath, '--wav', wav, '--voice', VOICE, '--duration-identity', '1', '--output', report], { encoding: 'utf8', timeout: 300000 });
  console.log('[ace-f0] f0-synth rc', r.status, (r.stderr || '').slice(-200));
  if (r.status !== 0) process.exit(1);
  const dump = JSON.parse(fs.readFileSync('C:/Users/wujichao/Documents/dshworkspace/_f0_f0dump.json', 'utf8'));
  fs.writeFileSync(path.join(DIR, 'f0dump.json'), JSON.stringify(dump));

  // 4) raw F0 → points
  const P = dump.pitch, F = dump.frame_seconds || 0.005, LEAD = 0.5;
  const pts = [];
  for (let k = 0; k < P.length; k++) { const tick = Math.round((k * F - LEAD) * TPS); if (tick < 0 || tick >= endTick) continue; const v = P[k]; if (typeof v === 'number' && isFinite(v) && v >= 10) pts.push([tick, +v.toFixed(3)]); }
  fs.writeFileSync(path.join(DIR, 'f0-raw-points.json'), JSON.stringify(pts));
  console.log('[ace-f0] raw points', pts.length);
  if (dry) { console.log('[ace-f0] --dry: not writing'); return; }

  // 5) vocalpitch write in chunks
  let ok = 0;
  for (let i = 0; i < pts.length; i += CHUNK) {
    const chunk = pts.slice(i, i + CHUNK); const fn = path.join(DIR, 'chunk-write.json'); fs.writeFileSync(fn, JSON.stringify(chunk));
    const o = JSON.parse(cli(['vocalpitch', 'write', '--clip-uuid', clip, '--points', '@' + fn, '--json', '-y'], { timeout: 60000 }));
    ok++;
  }
  console.log('[ace-f0] vocalpitch write chunks ok', ok);
  // 6) readback
  const rb = JSON.parse(cli(['vocalpitch', 'read', '--clip-uuid', clip, '--level', 'user', '--range-begin', '0', '--range-end', String(endTick), '--json'], { timeout: 120000 }));
  const nn = (rb.points || []).filter(p => p[1] !== null);
  const nulls = (rb.points || []).length - nn.length;
  let same = nn.length === pts.length;
  if (same) for (let i = 0; i < pts.length; i++) { if (nn[i][0] !== pts[i][0] || Math.abs(nn[i][1] - pts[i][1]) > 0.0005) { same = false; console.log('  mismatch at', i, JSON.stringify(nn[i]), JSON.stringify(pts[i])); break; } }
  fs.writeFileSync(path.join(DIR, 'readback-user.json'), JSON.stringify(rb));
  console.log('[ace-f0] readback points', (rb.points || []).length, 'nulls', nulls, 'value points equal raw:', same);
}
main();
