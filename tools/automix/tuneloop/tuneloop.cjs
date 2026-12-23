#!/usr/bin/env node
// tuneloop.cjs — AKDAgent 模型自驱的「改 → 听 → 反馈 → 再改」循环：工具集
// 子命令: goal | snapshot | restore | show | render | listen | log
const fs = require('fs'), path = require('path');
const ROOT = __dirname, STATE = path.join(ROOT, 'state'), SNAP = path.join(STATE, 'snapshots');
fs.mkdirSync(SNAP, { recursive: true });
const A = process.argv.slice(2), cmd = A[0];
const arg = (n, d) => { const i = A.indexOf('--' + n); return i >= 0 ? A[i + 1] : d };
const bridge = () => require('C:/Users/wujichao/Documents/SVAgent/electron/src/sv-bridge-client.js');
const now = () => new Date().toISOString();
function rj(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')) } catch (e) { return null } }
async function readSnap() {
  const c = bridge();
  const m = await c.svCall('get_melody_notes', {}, { timeoutMs: 9000 });
  const q = await c.svCall('run_script', { code: 'local g=SV:getProject():getTrack(1):getGroupReference(1):getTarget() local a=g:getParameter("pitchDelta") local p=a:getAllPoints() local o={} for i=1,#p do o[#o+1]={p[i][1],p[i][2]} end return {n=#p, pts=o}', readonly: true, allowCrashApi: true }, { timeoutMs: 20000 });
  return { t: now(), notes: m.notes, pitchDelta: (q.result && q.result.pts) || [] };
}
(async () => {
 if (cmd === 'goal') { const g = { text: arg('text', ''), from: +arg('from', 0), to: +arg('to', 0), bus: +arg('bus', 1), maxRounds: +arg('max-rounds', 6), t: now() }; fs.writeFileSync(path.join(STATE, 'goal.json'), JSON.stringify(g, null, 2)); console.log('goal set', JSON.stringify(g)); }
 else if (cmd === 'show') { console.log('goal:', JSON.stringify(rj(path.join(STATE,'goal.json')))); console.log('snapshots:', fs.readdirSync(SNAP)); }
 else if (cmd === 'snapshot') { const tag = A[1] || ('r' + Date.now()); const s = await readSnap(); fs.writeFileSync(path.join(SNAP, tag + '.json'), JSON.stringify(s)); console.log('snapshot', tag, 'notes', s.notes.length, 'pd', s.pitchDelta.length); }
 else if (cmd === 'restore') { const s = rj(path.join(SNAP, (A[1] || '') + '.json')); if (!s) throw new Error('no snapshot'); const c = bridge(); const P = JSON.stringify(s.pitchDelta);
   await c.svCall('run_script', { code: 'SV:getProject():newUndoRecord()\nlocal g=SV:getProject():getTrack(1):getGroupReference(1):getTarget()\nlocal a=g:getParameter("pitchDelta")\na:removeAll()\nlocal P=' + P + '\nfor i=1,#P do a:add(P[i][1],P[i][2]) end\nreturn {n=#P}' }, { timeoutMs: 30000 }); console.log('restored pitchDelta points', s.pitchDelta.length); }
 else if (cmd === 'render') { const from = +arg('from', 0), to = +arg('to', 0), bus = arg('bus', 'all'); const exe = 'C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release/SVDaw.exe'; const cp = require('child_process');
   const args = ['--load', 'Synthesizer V Studio (SV1)', '--state', 'C:/Users/wujichao/Documents/sv-daw-shell/states/sv1-yanhuo2.state.bin', '--offline-render', String(from), String(to), '--offline-bus', String(bus), '--offline-delay', '15000', '--quit-after', '90000', '--debug'];
   cp.execFileSync(exe, args, { cwd: path.dirname(exe), timeout: 120000 });
   const f = path.dirname(exe) + '/svdaw-offline-bus-' + String(bus === 'all' ? 1 : bus).padStart(2, '0') + '_' + from + '-' + to + '.wav'; console.log('rendered', f); }
 else if (cmd === 'listen') { const wav = A[1]; const prompt = arg('ask', '请听这段人声，简短说说问题。'); const { listen } = require('./listen-adapters.cjs'); const t = await listen(arg('provider', 'qwen'), { wavPath: wav, prompt }); console.log(t); fs.appendFileSync(path.join(STATE, 'rounds.jsonl'), JSON.stringify({ t: now(), wav, prompt, reply: t }) + '\n'); }
 else if (cmd === 'log') { fs.appendFileSync(path.join(STATE, 'rounds.jsonl'), JSON.stringify({ t: now(), note: A.slice(1).join(' ') }) + '\n'); console.log('logged'); }

 else if (cmd === 'say') { const text = A.slice(1).join(' '); fs.appendFileSync(path.join(STATE,'inbox.jsonl'), JSON.stringify({t: now(), text})+String.fromCharCode(10)); console.log('said:', text); }
 else if (cmd === 'inbox') { const f=path.join(STATE,'inbox.jsonl'); const lines=fs.existsSync(f)?fs.readFileSync(f,'utf8').split(/\r?\n/).filter(Boolean):[]; const seen=rj(path.join(STATE,'inbox.seen.json'))||{n:0}; const todo=lines.slice(seen.n); console.log(JSON.stringify({pending:todo.map(x=>JSON.parse(x)),seen:seen.n,total:lines.length})); if(A.includes('--consume')){fs.writeFileSync(path.join(STATE,'inbox.seen.json'),JSON.stringify({n:lines.length}));console.log('consumed',todo.length)} }
 else if (cmd === 'pause') { fs.writeFileSync(path.join(STATE,'pause'), now()); console.log('PAUSED'); }
 else if (cmd === 'resume') { try{fs.unlinkSync(path.join(STATE,'pause'))}catch(e){} console.log('resumed'); }
 else if (cmd === 'check') { const paused=fs.existsSync(path.join(STATE,'pause')); const f=path.join(STATE,'inbox.jsonl'); const lines=fs.existsSync(f)?fs.readFileSync(f,'utf8').split(/\r?\n/).filter(Boolean):[]; const seen=rj(path.join(STATE,'inbox.seen.json'))||{n:0}; const todo=lines.slice(seen.n); console.log(JSON.stringify({paused,pending:todo.length,pendingItems:todo.map(x=>JSON.parse(x).text)})); if(paused) process.exitCode=3; } else console.log('usage: tuneloop.cjs goal|snapshot|restore|show|render|listen|log');
})().catch(e => { console.error('ERR ' + e.message); process.exit(1); });
