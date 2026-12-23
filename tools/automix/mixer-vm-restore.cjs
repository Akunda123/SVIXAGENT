// mixer-vm-restore.cjs — 从 svp 的 scriptData.mixer.tracks[].vm 恢复 vocalMode VM 曲线（走桥 run_script）
//   node mixer-vm-restore.cjs <svp> [--dry]
const fs=require('fs');
const IPC='C:/Users/wujichao/AKDAgent/ipc/';
const [, ,svp,flag]=process.argv; const dry=flag==='--dry';
function sleep(ms){ Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms); }
function bcall(op,args){ const id='vmm'+Date.now()+Math.floor(Math.random()*1000); fs.writeFileSync(IPC+'akdagent-req-sv.json', JSON.stringify({v:1,seq:Date.now()*1000,id,op,args})); for(let i=0;i<160;i++){ sleep(250); try{ const s=JSON.parse(fs.readFileSync(IPC+'akdagent-res-sv.json','utf8')); if(s.id===id) return s; }catch(e){} } throw new Error('bridge timeout'); }
const j=JSON.parse(fs.readFileSync(svp,'utf8').replace(/\u0000+$/,'')); const mx=j.scriptData&&j.scriptData.mixer;
if(!mx) throw new Error('no scriptData.mixer');
let code='local p=SV:getProject()\np:newUndoRecord()\n';
let count=0;
for(const tr of mx.tracks||[]){ for(const f of tr.vm||[]){ if(!f.points||!f.points.length) continue; const luaPts=[]; for(let k=0;k<f.points.length;k+=2) luaPts.push('{'+f.points[k]+','+f.points[k+1]+'}');
  code+='local g'+(count)+'=p:getTrack('+(tr.i+1)+'):getGroupReference(1):getTarget()\nlocal a'+(count)+'=g'+(count)+':getParameter("vocalMode_'+f.field+'")\nif a'+(count)+' then a'+(count)+':removeAll() local P'+count+'={'+luaPts.join(',')+'} for k=1,#P'+count+' do a'+(count)+':add(P'+count+'[k][1],P'+count+'[k][2]) end end\n';
  count++; } }
console.log('fields to restore', count, 'code chars', code.length);
if(dry){ console.log(code.slice(0,500)); process.exit(0); }
try{ const r=bcall('run_script',{code}); console.log('bridge', r.ok, JSON.stringify(r.result||r.error||'').slice(0,200)); }catch(e){ console.log('ERR', e.message); }
