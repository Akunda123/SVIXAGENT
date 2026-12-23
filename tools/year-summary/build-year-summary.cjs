#!/usr/bin/env node
// build-year-summary.cjs — 年度总结数据生成：扫 .svp/.acep → 统计 → (LLM) → year-summary-data.json
//   node tools/year-summary/build-year-summary.cjs [folder ...] [--year 2026] [--out <json>] [--llm] [--no-llm]
// 口径（见 docs/年度总结-菜单页-设计-2026-12-21.md）:
//   · 只收 mtime 在「今年」的 .svp / .acep；SV1+SV2 都收；跳过 .bak
//   · 歌手按轨道数排名；语种按工程数（每工程占比最多的语种）；词 2–4 字（LLM）
'use strict';
const fs = require('fs'), path = require('path'), cp = require('child_process'), crypto = require('crypto');
const QUARTER = 705600000;
const HERE = __dirname;
const OUT_DEFAULT = path.join(HERE, '..', '..', 'electron', 'src', 'year-summary', 'year-summary-data.json');
const ACEP = path.join(process.env.USERPROFILE || '', '.dsh', 'skills', 'acep', 'scripts', 'acep.cjs');

const argv = process.argv.slice(2);
let year = new Date().getFullYear(), out = OUT_DEFAULT, useLlm = true, folders = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--year') year = parseInt(argv[++i], 10);
  else if (a === '--out') out = argv[++i];
  else if (a === '--no-llm') useLlm = false;
  else if (a === '--llm') useLlm = true;
  else if (!a.startsWith('--')) folders.push(a);
}

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').replace(/\u0000+$/, '')); }
function walk(dir, acc) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (/^(node_modules|\.git|autosave)$/i.test(e.name)) continue; walk(p, acc); }
    else if (/\.(svp|acep)$/i.test(e.name) && !/\.bak/i.test(e.name)) {
      try { const st = fs.statSync(p); if (new Date(st.mtimeMs).getFullYear() === year) acc.push({ path: p, ext: path.extname(e.name).toLowerCase(), mtime: Math.round(st.mtimeMs) }); } catch {}
    }
  }
}

// ---------- SVP (SV1 version<=153 / SV2 >153 都一样：tracks[].mainGroup.notes) ----------
function parseSvp(file) {
  const j = readJson(file);
  const tracks = j.tracks || [];
  let notes = 0, lyricChars = 0, minPitch = null, maxPitch = null, longestBeats = 0, maxEnd = 0;
  const singers = []; const lyrics = []; const singerTrackCounts = {};
  for (const t of tracks) {
    const g = t.mainGroup || {};
    const ns = g.notes || [];
    const sname = (t.mainRef && t.mainRef.database && t.mainRef.database.name) || '';
    // 该轨歌手名（database.name）；同一工程多条轨同一歌手只记一次（用 Set 去重）
    if (ns.length) { if (!singers.includes(sname)) singers.push(sname); singerTrackCounts[sname] = (singerTrackCounts[sname] || 0) + 1; }
    for (const n of ns) {
      notes++;
      if (n.pitch < minPitch || minPitch === null) minPitch = n.pitch;
      if (n.pitch > maxPitch || maxPitch === null) maxPitch = n.pitch;
      if (n.duration > longestBeats) longestBeats = n.duration;
      const e = (n.onset || 0) + (n.duration || 0); if (e > maxEnd) maxEnd = e;
      const ly = (n.lyrics || '').trim();
      if (ly && ly !== '-' && !/^[.a-z]+$/i.test(ly)) { lyricChars += ly.length; lyrics.push(ly); } // '.' 开头的音素 lyric 丢掉
    }
  }
  const tempo0 = (j.time && j.time.tempo && j.time.tempo[0] && j.time.tempo[0].bpm) || 120;
  const m0 = (j.time && j.time.meter && j.time.meter[0]) || { numerator: 4, denominator: 4 };
  const seconds = Math.round((maxEnd / QUARTER) * (60 / tempo0) * 10) / 10;
  const barBlicks = QUARTER * m0.numerator * 4 / m0.denominator;
  return { kind: 'svp', ver: j.version, tracks: tracks.length, notes, lyricChars, minPitch, maxPitch,
    longestBeats: Math.round((longestBeats / QUARTER) * 100) / 100, bars: Math.round((maxEnd / barBlicks) * 100) / 100,
    seconds, bpm: tempo0, singers, singerTrackCounts, lyrics, title: path.basename(file).replace(/\.svp$/i, '') };
}

// ---------- ACE .acep ----------
function parseAcep(file) {
  const tmp = path.join(require('os').tmpdir(), 'ys-acep-' + process.pid + '-' + Math.random().toString(36).slice(2) + '.json');
  cp.execFileSync(process.execPath, [ACEP, 'unpack', file, tmp], { stdio: 'ignore' });
  let j; try { j = JSON.parse(fs.readFileSync(tmp, 'utf8')); } finally { try { fs.unlinkSync(tmp); } catch {} }
  const tracks = j.tracks || [];
  const bpm = (j.tempos && j.tempos[0] && j.tempos[0].bpm) || 120, bpb = j.beatsPerBar || 4;
  let notes = 0, lyricChars = 0, minPitch = null, maxPitch = null, longestMs = 0, maxEndMs = j.duration || 0;
  const singers = []; const lyrics = []; const singerTrackCounts = {};
  for (const t of tracks) {
    const s = t.singer || {}; const sname = s.name || (s.id != null && s.id >= 0 ? ('voice#' + s.id) : '');
    let trackNotes = 0;
    for (const p of t.patterns || []) {
      const cp0 = p.clipPos || 0;
      for (const n of p.notes || []) {
        trackNotes++; notes++;
        if (n.pitch < minPitch || minPitch === null) minPitch = n.pitch;
        if (n.pitch > maxPitch || maxPitch === null) maxPitch = n.pitch;
        if ((n.dur || 0) > longestMs) longestMs = n.dur || 0;
        const e = cp0 + (p.pos || 0) + (n.pos || 0) + (n.dur || 0); if (e > maxEndMs) maxEndMs = e;
        const ly = (n.lyric || '').trim(); if (ly && ly !== '-' && !/^[.a-z]+$/i.test(ly)) { lyricChars += ly.length; lyrics.push(ly); }
      }
    }
    if (trackNotes && sname) { if (!singers.includes(sname)) singers.push(sname); singerTrackCounts[sname] = (singerTrackCounts[sname] || 0) + 1; }
  }
  const seconds = Math.round((maxEndMs / 1000) * 10) / 10;
  const bars = Math.round((seconds * bpm / 60 / bpb) * 100) / 100;
  return { kind: 'acep', ver: j.version, tracks: tracks.length, notes, lyricChars, minPitch, maxPitch,
    longestBeats: Math.round(((longestMs / 1000) * bpm / 60) * 100) / 100, bars, seconds, bpm, singers, singerTrackCounts, lyrics,
    title: path.basename(file).replace(/\.acep$/i, '') };
}

// ---------- 语种（每工程占比最多） ----------
function langOf(lyrics) {
  let zh = 0, ja = 0, ko = 0, en = 0;
  for (const s of lyrics) for (const ch of s) {
    if (/[\u3040-\u30ff]/.test(ch)) ja++; else if (/[\uac00-\ud7af]/.test(ch)) ko++;
    else if (/[\u4e00-\u9fff]/.test(ch)) zh++; else if (/[a-z]/i.test(ch)) en++;
  }
  const m = { zh, ja, ko, en }; const k = Object.keys(m).reduce((a, b) => m[a] >= m[b] ? a : b);
  return m[k] === 0 ? null : k;
}

(async () => {
  // folders: args 优先，否则用上一版 data.folders
  let prev = null; try { prev = readJson(out); } catch {}
  if (!folders.length && prev && prev.folders) folders = prev.folders;
  if (!folders.length) { console.error('no folders (pass folders or existing data.folders)'); process.exit(1); }
  folders = folders.map(f => path.resolve(f)).filter(f => fs.existsSync(f));
  if (!folders.length) { console.error('no existing folders: ' + JSON.stringify(argv)); process.exit(1); }
  const files = []; for (const f of folders) walk(f, files);
  files.sort((a, b) => a.path.localeCompare(b.path));

  const projects = [];
  const warn = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    try {
      const s = f.ext === '.svp' ? parseSvp(f.path) : parseAcep(f.path);
      const id = 'p' + (i + 1);
      projects.push({ id, path: f.path, mtime: f.mtime, lang: langOf(s.lyrics), ...s, lyrics: undefined });
      projects[projects.length - 1]._lyrics = s.lyrics;
    } catch (e) { warn.push('skip ' + path.basename(f.path) + ': ' + e.message); }
  }

  // ---- overview ----
  const sum = (a, k) => a.reduce((x, p) => x + (p[k] || 0), 0);
  const overview = { projects: projects.length, svp: projects.filter(p => p.kind === 'svp').length, acep: projects.filter(p => p.kind === 'acep').length,
    notes: sum(projects, 'notes'), tracks: sum(projects, 'tracks'), hours: Math.round(sum(projects, 'seconds') / 360 * 100) / 100,
    lyricChars: sum(projects, 'lyricChars') };

  // ---- singers: 按轨道数 ----
  // 用 notes 无法精确得每歌手轨数；这里按「有音符的 track」计数（parse 时每 track 若 ≥1 note 计入）
  // 在 parse 中暂未保留每歌手轨数 → 近似：重新从 singer 数组（每 track 已 push 一次）？？？
  const singerMap = new Map();
  for (const p of projects) { for (const s of p.singers) { if (!singerMap.has(s)) singerMap.set(s, { name: s, tracks: 0, projects: [] }); const o = singerMap.get(s); o.projects.push(p.id); o.tracks += (p.singerTrackCounts && p.singerTrackCounts[s]) || 0; } }
  const singers = [...singerMap.values()];
  // partners: 同工程共现
  const pair = new Map();
  for (const p of projects) { const ss = p.singers.filter(Boolean).slice().sort(); for (let i = 0; i < ss.length; i++) for (let j = i + 1; j < ss.length; j++) { const k = ss[i] + ' & ' + ss[j]; pair.set(k, (pair.get(k) || 0) + 1); } }
  grabPreviews(singers, path.join(path.dirname(out), 'images'));
  // 2026-12-23: 歌手显示名用 SV1 的 zh-cn.txt 翻译（MEDIUM5·Minus → 五维介质·永夜；Stardust Minus → 星尘 Minus）。
  //   必须放在 grabPreviews 之后（它用原名去匹配 sv1 database 目录名）；「XXX PLUS」→ 原名去 PLUS 的翻译 + ' PLUS'。
  try {
    const trPath = path.join(process.env.USERPROFILE || '', 'Documents', 'Dreamtonics', 'Synthesizer V Studio', 'translations', 'zh-cn.txt');
    const trMap = new Map();
    for (const line of fs.readFileSync(trPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*"(.+?)"\s*=\s*"(.*?)"\s*$/);
      if (m) trMap.set(m[1], m[2]);
    }
    for (const s of singers) {
      let zh = trMap.get(s.name);
      if (!zh && / PLUS$/.test(s.name)) { const b = trMap.get(s.name.replace(/ PLUS$/, '')); if (b) zh = b + ' PLUS'; }
      if (zh) s.name = zh;
    }
  } catch (e) { /* 翻译表读不到就算了 */ }
  const partners = [...pair.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => ({ pair: k, projects: n }));

  // ---- rankings ----
  const byKey = (k) => projects.slice().sort((a, b) => (b[k] || 0) - (a[k] || 0)).map(p => p.id).slice(0, 5);
  const rankings = { longestProject: byKey('seconds'), mostTracks: byKey('tracks'), topSingers: singers.slice().sort((a, b) => b.tracks - a.tracks).slice(0, 5).map(s => s.name) };

  // ---- lyrics: languages by project majority ----
  const langCount = {}; for (const p of projects) if (p.lang) langCount[p.lang] = (langCount[p.lang] || 0) + 1;
  const languages = Object.entries(langCount).sort((a, b) => b[1] - a[1]).map(([lang, projects_]) => ({ lang, projects: projects_ }));
  // 歌名用字
  const tc = {}; for (const p of projects) for (const ch of p.title) if (/[\u4e00-\u9fff]/.test(ch)) tc[ch] = (tc[ch] || 0) + 1;
  const titleChars = Object.entries(tc).sort((a, b) => b[1] - a[1]).slice(0, 20).map(([ch, count]) => ({ ch, count }));
  // 最长一句歌词
  let longestLine = null;
  // 一句 = 该工程所有歌词音节按序拼起来（SV 的 lyric 是单音节）；按标点断句，取最长
  for (const p of projects) { const joined = (p._lyrics || []).join(''); for (const s of joined.split(/[，。！？,.!?\s]+/)) { if ((s.match(/[\u4e00-\u9fff]/g) || []).length < 2) continue; if (!longestLine || s.length > longestLine.chars) longestLine = { text: s, chars: s.length, project: p.id }; } }

  let lyrics = { languages, words: [], titleChars, longestLine, ai: null };
  if (useLlm) {
    try { const r = await llmWords(projects); if (r) lyrics = { ...lyrics, ...r }; }
    catch (e) { warn.push('llm: ' + e.message); }
  }

  for (const p of projects) delete p._lyrics;
  const data = { v: 1, generatedAt: new Date().toISOString(), year, folders, overview, projects, singers, partners, rankings, lyrics, warnings: warn };
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(data, null, 1), 'utf8');
  console.log('wrote', out, '| projects', projects.length, '| notes', overview.notes, '| warnings', warn.length);
})();

// ---- LLM: 歌词 → 归一（汉字/拼音统一）+ 2–4 字高频词 + 出现在哪些工程 + AI 评语 ----
async function llmWords(projects) {
  let key = process.env.BAILIAN_API_KEY || process.env.DEEPSEEK_API_KEY; let base = process.env.BAILIAN_BASE_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1'; let model = process.env.BAILIAN_MODEL || 'qwen-plus';
  if (!key) { try { const c = fs.readFileSync(path.join(process.env.USERPROFILE || '', '.dsh-akdagent', '.credentials.yaml'), 'utf8'); key = ((c.match(/^\s+BAILIAN_API_KEY:\s*(.+)$/m) || [])[1] || '').trim(); } catch {} }
  if (!key) throw new Error('no BAILIAN_API_KEY');
  const lines = [];
  for (const p of projects) if (p._lyrics && p._lyrics.length) lines.push('[' + p.id + '] ' + p._lyrics.join(' '));
  const corpus = lines.join('\n').slice(0, 120000);
  const prompt = '以下是 **' + year + ' 年** 的若干中文/拼音歌词（按工程 id 标注）。请：1) 把拼音写成汉字、去延音/衬词，按"词"（2–4 字）统计高频词（只输出 2–4 字**完整独立的词**，不要单字，**不要跨词截断的碎片**如“我依旧/不再像”这种）；2) 给出词→出现工程 id 列表；3) 给一句中文的"' + year + ' 年度歌词气质"简评（评语里要写 ' + year + ' 年，不要写错年份）。只输出 JSON：{"words":[{"word":"..","count":n,"projects":["p1"]}],"ai":"..."}，words 取 top 30。\n' + corpus;
  const body = { model, messages: [{ role: 'user', content: prompt }], temperature: 0.3 };
  const url = base + '/chat/completions';
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key }, body: JSON.stringify(body) });
  const j = await r.json();
  const text = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content || '';
  const m = text.match(/\{[\s\S]*\}/); if (!m) throw new Error('llm no json');
  const o = JSON.parse(m[0]);
  const wf = (o.words || []).filter(w => w && typeof w.word === 'string' && w.word.length >= 2 && w.word.length <= 4);
  return { words: wf, ai: o.ai || null, tokenization: 'llm/' + model };
}

// ---------- preview：声库立绘 → year-summary/images/singer-<hash>.png ----------
// 2026-12-23: 补 MEDIUM5 等（SV2 databases/meta/<uuid>.json 的 name + <uuid>.png）；
//   匹配用归一化 key（去 · 空格 下划线 连字符，并去掉尾部 PLUS，「Shian PLUS」→ Shian、「Stardust Minus PLUS」→ Stardust Minus）。
function grabPreviews(singers, imgDir) {
  try {
    const up = process.env.USERPROFILE || '';
    const ap = process.env.APPDATA || path.join(up, 'AppData', 'Roaming');
    const keyOf = (s) => String(s || '').toLowerCase().replace(/[\s_·.\-()（）]+/g, '').replace(/plus$/i, '');
    const cand = new Map();   // key -> 图片路径
    const addCand = (nm, f) => { const k = keyOf(nm); if (k && fs.existsSync(f) && !cand.has(k)) cand.set(k, f); };
    const addDirRoot = (root) => {
      try {
        for (const d of fs.readdirSync(root, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const dir = path.join(root, d.name);
          for (const fn of ['profile.png', 'background.png']) {
            const f = path.join(dir, fn);
            if (fs.existsSync(f)) { addCand(d.name, f); break; }
          }
        }
      } catch {}
    };
    addDirRoot(path.join(up, 'Documents', 'Dreamtonics', 'Synthesizer V Studio', 'databases'));
    addDirRoot(path.join(up, 'Documents', 'Dreamtonics', 'Synthesizer V Studio 2', 'databases'));
    addDirRoot(path.join(ap, 'Dreamtonics', 'Synthesizer V Studio', 'databases'));
    addDirRoot(path.join(ap, 'Dreamtonics', 'Synthesizer V Studio 2', 'databases'));
    // SV2: databases/meta/<uuid>.json { name } + <uuid>.png
    try {
      const meta = path.join(ap, 'Dreamtonics', 'Synthesizer V Studio 2', 'databases', 'meta');
      for (const f of fs.readdirSync(meta)) {
        if (!/\.json$/i.test(f)) continue;
        try {
          const j = JSON.parse(fs.readFileSync(path.join(meta, f), 'utf8'));
          const png = path.join(meta, f.replace(/\.json$/i, '.png'));
          if (j && j.name && fs.existsSync(png)) addCand(j.name, png);
        } catch {}
      }
    } catch {}
    fs.mkdirSync(imgDir, { recursive: true });
    const used = new Set();
    for (const s of singers) {
      const key = keyOf(s.name); if (!key) continue;
      const img = cand.get(key); if (!img) continue;
      // 2026-12-23: 旧命名取 name hex 前 16 字符 → 「MEDIUM5·xxx」全都撞名（同图）；
      //   改用 sha1(name) 前 12 位，保证每个歌手一张。
      const outFile = 'singer-' + crypto.createHash('sha1').update(String(s.name)).digest('hex').slice(0, 12) + path.extname(img);
      fs.copyFileSync(img, path.join(imgDir, outFile));
      used.add(outFile);
      s.preview = 'images/' + outFile;
    }
    // 清掉上一轮留下、这轮没用到的 singer-*（避免旧图堆积 / 撞名残留）
    for (const f of fs.readdirSync(imgDir)) {
      if (/^singer-/i.test(f) && !used.has(f)) { try { fs.unlinkSync(path.join(imgDir, f)); } catch {} }
    }
  } catch (e) { /* preview 失败不影响数据 */ }
}
