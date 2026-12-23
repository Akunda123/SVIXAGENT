#!/usr/bin/env node
/**
 * `svp-write-pitch.cjs` —— 把**音高曲线**写进一个 `.svp`（只写新文件，绝不改你的源工程）
 *
 * 为什么需要：SV2 上音符级那 12 个音高属性（`tF0Left`/`dF0Left`/`dF0Vbr`…）**静默无效**
 *   （Note.md「Properties only available in version 1」，实测 17 个变体逐帧完全相同）；
 *   SV2 的音高只在 **`pitchControls`** 里。桥的 `write_pit` 能写，但要么开 SV、要么跑 Lua。
 *   本工具**不开 SV、不跑桥**，直接改文件 —— 2026-12-10 从恢复快照实测出磁盘格式：
 *
 *     library[i].pitchControls[] = {
 *       pos: <blick, 组内局部>, pitch: <anchor 半音>, id: <字符串>, type: "curve",
 *       points: [x0, y0, x1, y1, …]      // ⚠️ **扁平交错数组**，不是 [[x,y],…]
 *     }
 *     x 相对 pos；y = **相对 anchor 的半音偏移**（不是绝对音高）
 *     另有 type:"point" 的单点形态：{pos, pitch(绝对音高), id, type:"point"}，无 points
 *
 * 用法：
 *   # ① 列出组与已有曲线（不改文件）
 *   node tools/svp-write-pitch.cjs --base <工程.svp> --list
 *
 *   # ② 把抽出来的逐帧 F0「烤」成曲线（可只改一段，其余逐帧原样保留）
 *   node tools/svp-write-pitch.cjs --base <工程.svp> --from-f0 <pitch.jsonl> \
 *        --out <新.svp> [--flatten-head 80] [--flatten-tail 60] [--scale 1.0] [--add 0] \
 *        [--group <名字子串>] [--force] [--dry-run]
 *
 *   # ③ 直接给点：JSON 里可以是 [[x,y],…] 也可以是扁平 [x,y,x,y,…]
 *   node tools/svp-write-pitch.cjs --base <工程.svp> --points <points.json> \
 *        --group <名字子串> --anchor 58 --out <新.svp>
 *
 * `--from-f0` 的输入就是桥抽出来的 jsonl（每行 `{track, frames, notes, pitch[]}`）：
 *   · `track` 用来匹配组名（容忍 SV 自动加的 " 1"/" 2" 后缀）
 *   · `pitch[]` 是**绝对 MIDI 半音**、5 ms 等距；写进曲线时转成 `pitch[i] - anchor`
 *   · 0.0 与偏离 anchor 超过 3 半音的帧视为无效，**线性插值补掉**（直接减 anchor 会
 *     写出 -58 这种把整条曲线打到地板上的点 —— 实测踩过）
 *
 * ⛔ 安全纪律（与 `svp-write-tempo.cjs` / `svp-inject-audio.cjs` 同款）：
 *   · **只写 `--out`**，且 `--out` 不得等于 `--base`；目标已存在要显式 `--force`
 *   · 源文件**只读**（跑完比对 sha256，变了就报错退出）
 *   · 保留底板其他一切字段，**并保留文件尾部的非 JSON 字节**（SV1 的 `.svp` 尾部有 `\0`）
 *   · 不猜不静默：匹配到哪个组、写了多少点、x/y 范围、条数全部打印
 *   · 写完**重新解析自检**，条数/首末点/尾部字节三项不过就退出码 1
 */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const A = process.argv.slice(2);
const opt = (n, d) => { const i = A.indexOf(n); return i >= 0 && A[i + 1] ? A[i + 1] : d; };
const has = (n) => A.includes(n);

const BASE = opt('--base');
const OUT = opt('--out');
const FROM_F0 = opt('--from-f0');
const POINTS = opt('--points');
const GROUP = opt('--group');
const ANCHOR = opt('--anchor') !== undefined ? Number(opt('--anchor')) : null;
const FLATTEN_HEAD = Number(opt('--flatten-head', '0')) || 0;   // 毫秒
const FLATTEN_TAIL = Number(opt('--flatten-tail', '0')) || 0;   // 毫秒
const SCALE = opt('--scale') !== undefined ? Number(opt('--scale')) : 1;
const ADD = opt('--add') !== undefined ? Number(opt('--add')) : 0;
const FORCE = has('--force');
const DRY = has('--dry-run');
const LIST = has('--list');

/** 1 个四分音符 = 705600000 blick；抽帧间隔是 Q/100 = 5 ms @120BPM */
const QUARTER = 705600000;
const FRAME_BLICK = Math.floor(QUARTER / 100);
const FRAME_MS = 5;

/** 读文本并剥掉 BOM —— PowerShell 的 Set-Content -Encoding UTF8 会加 BOM，
 *  直接 JSON.parse 会报 Unexpected token '\uFEFF'（本仓库 check-no-bom 记过这个坑）。 */
function readText(p) {
  const s = fs.readFileSync(p, 'utf8');
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}
function die(msg) { console.error('✗ ' + msg); process.exit(2); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function num(v) { return typeof v === 'number' && Number.isFinite(v); }

if (!BASE) die('必须给 --base <工程.svp>');
if (!fs.existsSync(BASE)) die('读不到工程：' + BASE);

// ── 读底板：保留尾部非 JSON 字节 ───────────────────────────
const baseBuf = fs.readFileSync(BASE);
const baseSha = sha(baseBuf);
const text = baseBuf.toString('utf8');
const end = text.lastIndexOf('}');
if (end < 0) die('底板不是 JSON（找不到 `}`）：' + BASE);
const tail = Buffer.from(text.slice(end + 1), 'utf8');
let doc;
try { doc = JSON.parse(text.slice(0, end + 1)); } catch (e) { die('底板 JSON 解析失败：' + e.message); }

// ── 收集「组定义」：SV 归一回写时会挪到 library[]，生成器写的在 tracks[].mainGroup ──
//    ⚠️ 生成器给的 `mainGroup.name` 往往是 `"Part <轨名>"`（不是轨名本身），
//       所以每条组定义都带上**别名**（轨名 / 去掉编号后缀的名字）以便匹配 jsonl 的 track 字段。
function collectGroups(d) {
  const out = [];
  (d.library || []).forEach((g, i) => {
    if (!g || typeof g !== 'object') return;
    out.push({ where: `library[${i}]`, group: g, aliases: [g.name] });
  });
  (d.tracks || []).forEach((tr, i) => {
    const mg = tr && tr.mainGroup;
    const trName = tr && tr.name;
    if (mg && typeof mg === 'object') out.push({ where: `tracks[${i}].mainGroup`, group: mg, aliases: [trName, mg.name] });
    (tr && tr.groups || []).forEach((g, j) => {
      if (g && typeof g === 'object') out.push({ where: `tracks[${i}].groups[${j}]`, group: g, aliases: [trName, g.name] });
    });
  });
  return out;
}
const liveGroups = collectGroups(doc);
if (!liveGroups.length) die('工程里没有任何组定义（library/tracks.mainGroup/tracks.groups 都是空）');

/** 名字容忍：SV 自动加的 " 1"/" 2" 后缀、生成器的 "Part " 前缀 */
function nameMatches(name, want) {
  if (!want) return true;
  if (!name) return false;
  const clean = (s) => String(s).replace(/\s+\d+$/, '').replace(/^Part\s+/, '').trim();
  return name === want || clean(name) === clean(want) || name.includes(want) || clean(name).includes(clean(want));
}
function groupMatches(entry, want) {
  return (entry.aliases || [entry.group.name]).some((n) => nameMatches(n, want));
}

if (LIST) {
  console.log(`工程：${path.basename(BASE)}  version=${doc.version}  组定义=${liveGroups.length}  尾部字节=${tail.length}`);
  console.log('');
  liveGroups.forEach(({ where, group }) => {
    const pcs = Array.isArray(group.pitchControls) ? group.pitchControls : [];
    const notes = Array.isArray(group.notes) ? group.notes.length : 0;
    console.log(`${where}`);
    console.log(`  name="${group.name || ''}"  音符=${notes}  曲线=${pcs.length}`);
    pcs.forEach((pc, k) => {
      const n = Array.isArray(pc.points) ? pc.points.length / 2 : 0;
      let yr = '-';
      if (n > 0) {
        const ys = [];
        for (let i = 1; i < pc.points.length; i += 2) if (num(pc.points[i])) ys.push(pc.points[i]);
        if (ys.length) yr = `${Math.min(...ys).toFixed(3)} … ${Math.max(...ys).toFixed(3)}`;
      }
      console.log(`    曲线[${k}] type=${pc.type} pos=${pc.pos} pitch=${pc.pitch} 点数=${n} y范围=${yr}`);
    });
  });
  process.exit(0);
}

if (!OUT) die('要给 --out <新.svp>（源文件只读）');
if (path.resolve(BASE) === path.resolve(OUT)) die('--out 不能等于 --base（源文件只读；请另给一个新文件名）');
if (fs.existsSync(OUT) && !FORCE) die(`--out 已存在：${OUT}（确认要覆盖就加 --force）`);
if (!FROM_F0 && !POINTS) die('要给 --from-f0 <pitch.jsonl> 或 --points <points.json>');
if (!Number.isFinite(SCALE) || SCALE === 0) die('--scale 必须是非零数字');
if (!Number.isFinite(ADD)) die('--add 必须是数字');

// ── 组匹配 ────────────────────────────────────────────────
function pickGroup(name) {
  const hits = liveGroups.filter((e) => groupMatches(e, name));
  if (!hits.length) die(`找不到名字匹配 "${name}" 的组`);
  if (hits.length > 1) {
    // 优先 library[]（SV 归一后的权威位置）
    const lib = hits.filter((h) => h.where.startsWith('library['));
    if (lib.length === 1) return lib[0];
    die(`名字 "${name}" 匹配到多个组：${hits.map((h) => h.where + '(' + h.group.name + ')').join(' / ')}——请用 --group 给更精确的名字`);
  }
  return hits[0];
}

/** 把一维绝对 F0 变成扁平曲线点；只在必要时插值修复无效帧 */
function bake(rec, anchor) {
  const pitch = Array.isArray(rec.pitch) ? rec.pitch : [];
  if (!pitch.length) return null;
  const n = pitch.length;
  const ok = pitch.map((v) => num(v) && v > 0 && Math.abs(v - anchor) <= 3);
  const validCount = ok.filter(Boolean).length;
  if (validCount < 2) return null;
  // 线性插值补无效帧（端点用最近的有效值）
  const vals = pitch.slice();
  let firstOk = ok.indexOf(true);
  let lastOk = ok.lastIndexOf(true);
  for (let i = 0; i < firstOk; i++) vals[i] = pitch[firstOk];
  for (let i = lastOk + 1; i < n; i++) vals[i] = pitch[lastOk];
  for (let i = firstOk; i <= lastOk; i++) {
    if (ok[i]) continue;
    let a = i - 1;
    while (a >= 0 && !ok[a]) a--;
    let b = i + 1;
    while (b < n && !ok[b]) b++;
    if (a < 0 || b >= n) { vals[i] = vals[a < 0 ? b : a]; continue; }
    const t = (i - a) / (b - a);
    vals[i] = pitch[a] + (pitch[b] - pitch[a]) * t;
  }
  const nHead = Math.min(n, Math.round(FLATTEN_HEAD / FRAME_MS));
  const nTail = Math.min(n, Math.round(FLATTEN_TAIL / FRAME_MS));
  const pts = [];
  for (let i = 0; i < n; i++) {
    let y = (vals[i] - anchor) * SCALE + ADD;
    if (nHead > 0 && i < nHead) y = ADD;           // 抹平头部（= anchor 处）
    if (nTail > 0 && i >= n - nTail) y = ADD;      // 抹平尾部
    pts.push(i * FRAME_BLICK, Math.round(y * 1e6) / 1e6);
  }
  return { pts, n, validCount, nHead, nTail };
}

// ── 生成要写入的计划 ───────────────────────────────────────
/** id：SV 内部编号、不连续、别当索引用 ⇒ 这里取一个当前最大值+1 的数字串，避免撞号 */
function nextCurveId(group) {
  let max = 0;
  for (const { group: g } of liveGroups) {
    for (const pc of (g.pitchControls || [])) {
      const v = Number(pc && pc.id);
      if (Number.isFinite(v) && v > max) max = v;
    }
  }
  return String(Math.max(max + 1, 1));
}

const plan = [];   // { where, group, name, anchor, pts, n, nHead, nTail, validCount }
if (FROM_F0) {
  if (!fs.existsSync(FROM_F0)) die('读不到 --from-f0：' + FROM_F0);
  const lines = readText(FROM_F0).split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) die('--from-f0 是空文件');
  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (!rec || !rec.track) continue;
    if (GROUP && !rec.track.includes(GROUP)) continue;
    const hit = liveGroups.find((e) => groupMatches(e, rec.track));
    if (!hit) { console.warn(`  · 跳过（工程里没有同名组）：${rec.track}`); continue; }
    const notePitch = Array.isArray(rec.notes) && rec.notes[0] ? Number(rec.notes[0][2]) : null;
    const anchor = Number.isFinite(ANCHOR) && ANCHOR !== null ? ANCHOR
      : (Number.isFinite(notePitch) ? notePitch : (typeof hit.group.pitchControls?.[0]?.pitch === 'number' ? hit.group.pitchControls[0].pitch : null));
    if (!Number.isFinite(anchor)) { console.warn(`  · 跳过（定不出 anchor）：${rec.track}`); continue; }
    const b = bake(rec, anchor);
    if (!b) { console.warn(`  · 跳过（有效帧不足）：${rec.track}`); continue; }
    plan.push({ where: hit.where, group: hit.group, name: rec.track, anchor, ...b });
  }
} else {
  if (!fs.existsSync(POINTS)) die('读不到 --points：' + POINTS);
  let raw;
  try { raw = JSON.parse(readText(POINTS)); } catch (e) { die('--points 解析失败：' + e.message); }
  const anchor = Number.isFinite(ANCHOR) ? ANCHOR : null;
  if (anchor === null) die('--points 模式必须给 --anchor <anchor 半音>');
  if (!GROUP) die('--points 模式必须给 --group <名字子串>');
  const hit = pickGroup(GROUP);
  let flat = [];
  if (Array.isArray(raw) && Array.isArray(raw[0])) {
    for (const p of raw) { flat.push(Number(p[0]), Number(p[1])); }
  } else if (Array.isArray(raw)) {
    flat = raw.map(Number);
  } else if (raw && Array.isArray(raw.points)) {
    flat = raw.points.map(Number);
  } else {
    die('--points 认不出形状（给 [[x,y],…] 或扁平 [x,y,…] 或 {points:[…]}）');
  }
  if (flat.length < 2 || flat.length % 2 !== 0) die('--points 元素个数必须是偶数且 ≥2');
  for (let i = 0; i < flat.length; i++) if (!Number.isFinite(flat[i])) die(`--points 第 ${i + 1} 个不是数字`);
  for (let i = 2; i < flat.length; i += 2) {
    if (flat[i] <= flat[i - 2]) die('--points 的 x 必须严格递增');
  }
  plan.push({ where: hit.where, group: hit.group, name: hit.group.name, anchor,
    pts: flat.map((v, i) => (i % 2 ? Math.round(v * 1e6) / 1e6 : v)),
    n: flat.length / 2, nHead: 0, nTail: 0, validCount: flat.length / 2 });
}
if (!plan.length) die('没有任何组被写入（检查 --group / jsonl 与工程是否对得上）');

// ── 写 ────────────────────────────────────────────────────
let totalPts = 0;
for (const p of plan) {
  const curve = { pos: 0, pitch: p.anchor, id: nextCurveId(p.group), type: 'curve', points: p.pts };
  if (!Array.isArray(p.group.pitchControls)) p.group.pitchControls = [];
  p.group.pitchControls.push(curve);
  totalPts += p.n;
}

const outJson = JSON.stringify(doc);
const outBuf = Buffer.concat([Buffer.from(outJson, 'utf8'), tail]);

console.log(`底板   ：${path.basename(BASE)}  version=${doc.version}  组定义=${liveGroups.length}  尾部字节=${tail.length}`);
console.log(`写入   ：${plan.length} 条曲线 / ${totalPts} 点${FLATTEN_HEAD ? `（头部抹平 ${FLATTEN_HEAD}ms）` : ''}${FLATTEN_TAIL ? `（尾部抹平 ${FLATTEN_TAIL}ms）` : ''}`);
for (const p of plan) {
  const ys = [];
  for (let i = 1; i < p.pts.length; i += 2) ys.push(p.pts[i]);
  console.log(`  · ${p.where}  name="${p.group.name}"  轨名="${p.name}"`);
  console.log(`    anchor=${p.anchor}  点数=${p.n}（有效帧 ${p.validCount}/${p.n}）  y=${Math.min(...ys).toFixed(3)}…${Math.max(...ys).toFixed(3)} 半音`);
}
if (DRY) { console.log('--dry-run：没有写任何文件'); process.exit(0); }

fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
fs.writeFileSync(OUT, outBuf);
if (sha(fs.readFileSync(BASE)) !== baseSha) die('源文件在本次运行中被改动了（不该发生）——请检查');

// ── 自检：能解回来、曲线条数与首末点对得上、尾部字节没丢 ──
{
  const back = fs.readFileSync(OUT);
  const bt = back.toString('utf8');
  const be = bt.lastIndexOf('}');
  const bj = JSON.parse(bt.slice(0, be + 1));
  let okCurves = 0;
  const want = new Map(plan.map((p) => [p.group.name + '|' + p.where, p]));
  for (const { where, group } of collectGroups(bj)) {
    const p = want.get((group.name || '') + '|' + where);
    if (!p) continue;
    const last = (group.pitchControls || [])[group.pitchControls.length - 1];
    if (last && Array.isArray(last.points) && last.points.length === p.pts.length
      && last.points[0] === p.pts[0] && last.points[last.points.length - 1] === p.pts[p.pts.length - 1]) okCurves++;
  }
  const okTail = tail.length === 0 ? true : back.slice(-tail.length).equals(tail);
  console.log(`写好了 ：${OUT}  ${back.length} 字节`);
  console.log(`自检   ：曲线 ${okCurves}/${plan.length} ${okCurves === plan.length ? '✓' : '✗'} · 尾部 ${okTail ? '✓' : '✗'}`);
  if (okCurves !== plan.length || !okTail) process.exit(1);
}
