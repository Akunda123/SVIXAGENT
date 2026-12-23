// mixer.cjs — 独立混音台 UI（http://127.0.0.1:34569）+ SV 桥
// 数据: svp 的 mainGroup.vocalModes（MixGain/MixPan… 即混音自动化字段，同 Cute/Dark 形状）
// 写: 桥 run_script → g:getParameter("vocalMode_<name>") → removeAll + add(points)
const fs=require('fs'), http=require('http');
const SVP='C:/Users/wujichao/Documents/Image-Line/FL Studio/Presets/Scores/vmtest.svp';
const IPC='C:/Users/wujichao/AKDAgent/ipc/';
const PORT=34569;
function cmdSend(o){ try{ fs.writeFileSync(__dirname+'/mixer-cmd.json', JSON.stringify(Object.assign({seq:Date.now()},o))); }catch(e){} }
function sleep(ms){ Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms); }
function readState(){ let s=fs.readFileSync(SVP,'utf8').replace(/\u0000+$/,''); const j=JSON.parse(s); return j.tracks.map((t,i)=>({i,name:t.name, color:t.dispColor||'#7db235', uuid:(t.mainGroup&&t.mainGroup.uuid)||(t.mainRef&&t.mainRef.groupID)||'', vm:(t.mainGroup||{}).vocalModes||{}, mixer:t.mixer||null})); }
// 2026-12-24: 混音台的轨道跟 SV live 同步（原来只读磁盘 svp 快照 → 新建/改名的轨看不到）。
//   live API 枚举不出 vocalMode 名：候选 = 快照里见过的 + mixer-vm-names.json + MixGain/MixPan，
//   逐个 getParameter() 探、getAllPoints() 有数据的才算（getParameter 对任意名字都返回对象）。
function liveTrackState(){
  let cand=['MixGain','MixPan']; const seen=new Set(cand);
  try{ const st=readState(); for(const t of st) for(const k of Object.keys(t.vm||{})){ const s=String(k).replace(/^vocalMode_/,''); if(!seen.has(s)){seen.add(s);cand.push(s);} } }catch(e){}
  try{ const a=JSON.parse(fs.readFileSync(__dirname+'/mixer-vm-names.json','utf8')); if(Array.isArray(a)) for(const x of a){ if(!seen.has(x)){seen.add(x);cand.push(x);} } }catch(e){}
  const C='{'+cand.map(function(x){return JSON.stringify(x);}).join(',')+'}';
  const code=[
   'local p=SV:getProject(); local out={}; local C='+C,
   'for i=1,p:getNumTracks() do',
   ' local t=p:getTrack(i); local m=t:getMixer(); local r={name=t:getName(),color=t:getDisplayColor(),gain=m:getGainDecibel(),pan=m:getPan(),mute=m:isMuted(),solo=m:isSolo(),groups=t:getNumGroups(),vm={}}',
   ' if r.groups>0 then local ref=t:getGroupReference(1); local g=ref:getTarget(); r.uuid=g:getUUID(); r.instr=ref:isInstrumental(); r.gname=g:getName()',
   '  for ci=1,#C do local nm=C[ci]; local ok,a=pcall(function() return g:getParameter("vocalMode_"..nm) end)',
   '   if ok and a~=nil then local ok2,pts=pcall(function() return a:getAllPoints() end)',
   '    if ok2 and pts~=nil and #pts>0 then local f={}; for j=1,#pts do f[#f+1]=pts[j][1]; f[#f+1]=pts[j][2] end; r.vm["vocalMode_"..nm]={mode="cubic",points=f} end end end',
   ' end',
   ' out[#out+1]=r',
   'end',
   'return out'
  ].join('\n');
  const r=bridgeCall('run_script',{code,readonly:true});
  let arr=r && r.result && (r.result.result!==undefined?r.result.result:r.result);
  if(!Array.isArray(arr)) throw new Error('live state failed');
  return arr.map(function(r,i){ return {i:i,name:r.name,color:r.color,uuid:r.uuid||'',vm:r.vm||{},mixer:{gainDecibel:r.gain,pan:r.pan,mute:r.mute,solo:r.solo},instr:!!r.instr,groups:r.groups}; });
}

function bridgeCall(op,args){ const id='mx'+Date.now()+Math.floor(Math.random()*1000); fs.writeFileSync(IPC+'akdagent-req-sv.json', JSON.stringify({v:1,seq:Date.now()*1000,id,op,args})); for(let i=0;i<1600;i++){ sleep(20); try{ const s=JSON.parse(fs.readFileSync(IPC+'akdagent-res-sv.json','utf8')); if(s.id===id) return s; }catch(e){} } throw new Error('bridge timeout'); }
const html = `<!doctype html><html><head><meta charset="utf-8"><title>混音台</title><style>
body{margin:0;background:#1b1b1f;color:#e8e8ec;font:13px/1.4 "Microsoft YaHei",Segoe UI}
header{padding:10px 16px;background:#24242a;display:flex;gap:12px;align-items:center}
header b{font-size:15px} button{background:#2f6feb;color:#fff;border:0;border-radius:5px;padding:6px 12px;cursor:pointer}
button.ghost{background:#3a3a44}
main{display:flex;gap:14px;padding:14px;overflow-x:auto}
.strip{width:230px;background:#24242a;border-radius:8px;padding:12px;flex:none}
.strip h2{font-size:14px;margin:0 0 8px}
.field{display:flex;justify-content:space-between;padding:3px 6px;border-radius:4px;cursor:pointer}
.field:hover{background:#33333c}.field.sel{background:#2f6feb55}
.ctl{margin-top:8px}.ctl label{display:block;color:#9a9aa6;font-size:11px;margin-top:6px}
input[type=range]{width:100%}.val{float:right;color:#79d825}
.points{margin-top:8px;font:11px monospace;color:#9a9aa6;white-space:pre-wrap;word-break:break-all}
#msg{padding:0 16px;color:#79d825}
</style></head><body>
<header><b>混音台</b><span id="fname"></span><button onclick="load()">刷新 (svp)</button><button class="ghost" onclick="push()">写入桥 (当前轨/字段)</button><span id="msg"></span></header>
<main id="main"></main>
<script>
let ST=[], cur=null;
const FM={MixGain:{unit:'dB',lo:-15,hi:15},MixPan:{unit:'pan',lo:-100,hi:100}};
function FMof(n){return FM[n]||{unit:'',lo:0,hi:150}}
function vm2v(n,v){const f=FMof(n);return f.lo+v*(f.hi-f.lo)/150}
function v2vm(n,v){const f=FMof(n);return Math.round((v-f.lo)*150/(f.hi-f.lo)*10)/10}
async function load(){ const r=await fetch('/api/state'); ST=await r.json(); document.getElementById('fname').textContent=ST.svp; render(); }
function render(){ const m=document.getElementById('main'); m.innerHTML='';
  for(const t of ST.tracks){ const d=document.createElement('div'); d.className='strip';
    d.innerHTML='<h2>'+t.name+'</h2>';
    for(const name of Object.keys(t.vm)){ const el=document.createElement('div'); el.className='field'+(cur&&cur.t===t.i&&cur.name===name?' sel':''); const pts=t.vm[name].points||[];
      const last=pts.length?pts[pts.length-1]:null;
      el.innerHTML='<span>'+name+'</span><span class="val">'+(last!==null?vm2v(name,last).toFixed(2)+' '+FMof(name).unit:'—')+'</span>';
      el.onclick=()=>{ cur={t:t.i,name, pts}; render(); }; d.appendChild(el); }
    if(cur&&cur.t===t.i){ const c=document.createElement('div'); c.className='ctl';
      c.innerHTML='<label>待写入值（该字段最后一点）: <span class="val" id="v2"></span></label><input type="range" id="rng" min="-100" max="150" step="0.5"><div class="points" id="pts"></div>';
      d.appendChild(c); setTimeout(()=>{ const rng=document.getElementById('rng'); const f=FMof(cur.name); rng.min=f.lo; rng.max=f.hi; rng.step=0.1; const last=cur.pts.length?cur.pts[cur.pts.length-1]:0; rng.value=vm2v(cur.name,last); document.getElementById('v2').textContent=(+rng.value).toFixed(2)+' '+f.unit; document.getElementById('pts').textContent=JSON.stringify(cur.pts); rng.oninput=()=>{ document.getElementById('v2').textContent=(+rng.value).toFixed(2)+' '+f.unit; }; },0); }
    m.appendChild(d); } }
async function push(){ if(!cur){ msg('先点一个字段'); return } const rng=document.getElementById('rng'); const pts=cur.pts.length?cur.pts.slice():[[2557800000,0]]; pts[pts.length-1]=[pts[pts.length-1][0], v2vm(cur.name,+rng.value)];
  const r=await fetch('/api/set',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({t:cur.t,name:cur.name,points:pts})}); const j=await r.json(); msg(j.ok?'已写入 '+cur.name:'失败 '+JSON.stringify(j).slice(0,200)); if(j.ok) load(); }
function msg(s){ document.getElementById('msg').textContent=s; }
load();
</script></body></html>`;
const srv=http.createServer((req,res)=>{
 if(req.method==='GET'&&req.url==='/'){ res.writeHead(200,{'content-type':'text/html; charset=utf-8'}); res.end(fs.readFileSync(__dirname+'/mixer.html','utf8')); return; }
 if(req.url==='/api/state'){
   let st=null, live=false;
   try{ st=liveTrackState(); live=true; }catch(e){ try{ st=readState(); }catch(e2){ st=[]; } }
   let ins={}; try{ins=JSON.parse(fs.readFileSync(__dirname+'/mixer-inserts.json','utf8'))}catch(e){}
   st.forEach(function(t){t.inserts=ins[t.i]||[]});
   res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({svp:SVP,tracks:st,live:live})); return; }
 if(req.method==='POST'&&req.url==='/api/insert'){ let bb=''; req.on('data',c=>bb+=c); req.on('end',()=>{ try{ const {t:tt,name}=JSON.parse(bb); let ins={}; try{ins=JSON.parse(fs.readFileSync(__dirname+'/mixer-inserts.json','utf8'))}catch(e){} const arr=ins[tt]||(ins[tt]=[]); if(name) arr.push({name}); fs.writeFileSync(__dirname+'/mixer-inserts.json', JSON.stringify(ins)); cmdSend({op:'reload'}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true,inserts:arr})); }catch(e){ res.writeHead(500); res.end('{}'); } }); return; }
 if(req.method==='POST'&&req.url==='/api/set'){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const {t,name,points}=JSON.parse(b); const P=JSON.stringify(points); const L=points.map(p=>'{'+p[0]+','+p[1]+'}').join(',');
   const code='local p=SV:getProject() local g=p:getTrack('+(t+1)+'):getGroupReference(1):getTarget() p:newUndoRecord() local a=g:getParameter("vocalMode_'+name+'") if a==nil then return {err="nil param"} end a:removeAll() local P = {'+L+'} for i=1,#P do a:add(P[i][1],P[i][2]) end return {n=#P}';
   const r=bridgeCall('run_script',{code}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:r.ok!==false && !(r.result&&r.result.err), r:r.result||r})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }

 const dbm=req.url.match(/^\/api\/db\/([A-Za-z0-9_-]+)$/);
 if(dbm){ const f=__dirname+'/mixer-db-'+dbm[1]+'.json';
   if(req.method==='GET'){ let d={}; try{d=JSON.parse(fs.readFileSync(f,'utf8'))}catch(e){} res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify(d)); return; }
   let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const j=JSON.parse(b); fs.writeFileSync(f, JSON.stringify(j)); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true})); }catch(e){ res.writeHead(400); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }
 if(req.url.startsWith('/api/vstlist')){ try{ const q=(function(){ try{ return decodeURIComponent(((req.url.split('?')[1]||'').match(/(?:^|&)q=([^&]*)/)||[])[1]||'' ).trim().toLowerCase(); }catch(e){ return '' } })(); const dirs=[]; try{ const yml=require(__dirname+'/../../electron/node_modules/js-yaml'); const y=yml.load(fs.readFileSync((process.env.USERPROFILE||'')+'/.dsh-akdagent/akdagent.yaml','utf8'))||{}; const tg=(y.vst&&Array.isArray(y.vst.targets))?y.vst.targets:[]; for(const tt of tg){ for(const d of (tt.dirs||[])){ if(typeof d==='string'&&d&&!dirs.includes(d)) dirs.push(d); } } }catch(e){} try{ const ex=JSON.parse(fs.readFileSync(__dirname+'/mixer-vst-dirs.json','utf8')); if(Array.isArray(ex)) for(const d of ex){ if(d&&!dirs.includes(d)) dirs.push(d); } }catch(e){} if(!dirs.length) dirs.push('C:/Program Files/Common Files/VST3'); const seen=new Set(), svace=[], effects=[], skipped=[], hidden=[], araList=[]; const isInstr=(n)=>/kontakt|komplete kontrol|^vital$|fabfilter one|fabfilter twin 2|vocaloid vsti/i.test(n); const isSvAce=(n)=>/synthesizer v|synthv|ace bridge|instrument x|xstudio|vocaloid|vocoflex|flat/i.test(n); const walk=(d)=>{ let ents; try{ ents=fs.readdirSync(d,{withFileTypes:true}); }catch(e){ return; } for(const e of ents){ const fp=d+'/'+e.name; if(e.isDirectory()){ walk(fp); continue; } if(!/\.vst3$/i.test(e.name)) continue; const nm=e.name.replace(/\.vst3$/i,''); const low=nm.toLowerCase(); if(/ara/i.test(low)){ araList.push({name:nm,file:fp}); continue; } if(seen.has(low)) continue; seen.add(low); const it={name:nm,file:fp}; if(isInstr(low)){ skipped.push(nm); continue; } if(isSvAce(low)) svace.push(it); else effects.push(it); } }; for(const d of dirs) walk(d); for(const it of araList){ const nrm=(s)=>s.toLowerCase().replace(/ara\s*plugin|araplugin|-ara|\bara\b/g,'').replace(/[^a-z0-9]/g,''); const bn=nrm(it.name); const has=(svace.concat(effects)).some(x=>{ const xn=nrm(x.name); return xn.indexOf(bn)>=0 || bn.indexOf(xn)>=0; }); if(has) hidden.push(it); else if(isSvAce(it.name.toLowerCase())) svace.push(it); else effects.push(it); } svace.sort((a,b)=>a.name.localeCompare(b.name)); effects.sort((a,b)=>a.name.localeCompare(b.name)); const fl=(arr)=> q ? arr.filter(x=>x.name.toLowerCase().indexOf(q)>=0) : arr; res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true, dirs, q, svace:fl(svace), effects:fl(effects), skipped, hidden})); return; }catch(e){ res.writeHead(500,{'content-type':'application/json'}); res.end(JSON.stringify({ok:false,error:String(e.message)})); return; } }
 if(req.method==='DELETE'&&req.url.startsWith('/api/insert')){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const {t:tt,k}=JSON.parse(b); let ins={}; try{ins=JSON.parse(fs.readFileSync(__dirname+'/mixer-inserts.json','utf8'))}catch(e){} const arr=ins[tt]||[]; arr.splice(k,1); ins[tt]=arr; fs.writeFileSync(__dirname+'/mixer-inserts.json', JSON.stringify(ins)); cmdSend({op:'reload'}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true,inserts:arr})); }catch(e){ res.writeHead(500); res.end('{}'); } }); return; }

 if(req.method==='POST'&&req.url==='/api/insert-set'){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const {t:tt,k,name}=JSON.parse(b); let ins={}; try{ins=JSON.parse(fs.readFileSync(__dirname+'/mixer-inserts.json','utf8'))}catch(e){} const arr=ins[tt]||(ins[tt]=[]); if(!(k>=0&&k<arr.length)) throw new Error('bad k'); arr[k]={name}; ins[tt]=arr; fs.writeFileSync(__dirname+'/mixer-inserts.json', JSON.stringify(ins)); cmdSend({op:'reload'}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true,inserts:arr})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }
if(req.method==='POST'&&req.url==='/api/insert-move'){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const {t:tt,k,dir}=JSON.parse(b); let ins={}; try{ins=JSON.parse(fs.readFileSync(__dirname+'/mixer-inserts.json','utf8'))}catch(e){} const arr=ins[tt]||[]; const j=k+(dir<0?-1:1); if(!(k>=0&&k<arr.length&&j>=0&&j<arr.length)) throw new Error('bad move'); const tmp=arr[k]; arr[k]=arr[j]; arr[j]=tmp; ins[tt]=arr; fs.writeFileSync(__dirname+'/mixer-inserts.json', JSON.stringify(ins)); cmdSend({op:'reload'}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true,inserts:arr})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }
if(req.method==='POST'&&req.url==='/api/vst-editor'){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const {t:tt,k}=JSON.parse(b); cmdSend({op:'openEditor',t:tt,k:k}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }
if(req.method==='POST'&&req.url==='/api/native'){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{ const {t:tt,what,value}=JSON.parse(b); let call=''; if(what==='gain') call='m:setGainDecibel('+Number(value)+')'; else if(what==='pan') call='m:setPan('+Number(value)+')'; else if(what==='mute') call='m:setMuted('+(value?'true':'false')+')'; else if(what==='solo') call='m:setSolo('+(value?'true':'false')+')'; else throw new Error('what? '+what);
   const code='local p=SV:getProject() local tr=p:getTrack('+(tt+1)+') local m=tr:getMixer() p:newUndoRecord() '+call+' return {gain=m:getGainDecibel(),pan=m:getPan(),mute=m:isMuted(),solo=m:isSolo()}';
   const r=bridgeCall('run_script',{code}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:r.ok!==false&&!r.error, r:r.result||r.error})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }
 if(req.method==='POST'&&req.url==='/api/export'){ try{ const cp=require('child_process'), pm=require('path'); const out=pm.join(pm.dirname(SVP),'vmtest-mixexport.svp'); cp.execFileSync(process.execPath,[__dirname+'/mixer-project.cjs','save',SVP,out]); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true,out})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } return; }

 if(req.method==='POST'&&req.url==='/api/vm-create'){ let b=''; req.on('data',c=>b+=c); req.on('end',()=>{ try{
   const {t:tt,name}=JSON.parse(b); if(!/^[A-Za-z0-9_]+$/.test(String(name||''))) throw new Error('bad name');
   const code=[
    'local p=SV:getProject(); local ti='+(tt+1),
    'local tr=p:getTrack(ti); local ng=tr:getNumGroups(); local instr=false',
    'if ng>0 then local ref=tr:getGroupReference(1); local okI,iv=pcall(function() return ref:isInstrumental() end); if okI then instr=iv end end',
    'local mi=ti',
    'if instr then',
    ' for i=1,p:getNumTracks() do if i~=ti then local t2=p:getTrack(i); local n2=t2:getName(); if n2=="混音管理" and t2:getNumGroups()>0 then local r2=t2:getGroupReference(1); local ok2,i2=pcall(function() return r2:isInstrumental() end); if not(ok2 and i2) and mi==ti then mi=i end end end end',
    ' if mi==ti then p:newUndoRecord(); local nt=SV:create("Track"); local idx=p:addTrack(nt); local ni=idx; if type(ni)~="number" or ni<1 or ni>p:getNumTracks() then ni=p:getNumTracks() end; p:getTrack(ni):setName("混音管理"); mi=ni end',
    'end',
    'p:newUndoRecord()',
    'local g=p:getTrack(mi):getGroupReference(1):getTarget()',
    'local a=g:getParameter("vocalMode_"..'+JSON.stringify(String(name))+')',
    'if a==nil then return {err="nil param"} end',
    'a:removeAll(); a:add(0,75)',
    'return {ok=true,track=mi-1,created=(mi~=ti)}'
   ].join('\n');
   const r=bridgeCall('run_script',{code}); const rr=r&&r.result&&(r.result.result!==undefined?r.result.result:r.result);
   const good=r.ok!==false && rr && rr.ok===true;
   if(good){ let a=[]; try{a=JSON.parse(fs.readFileSync(__dirname+'/mixer-vm-names.json','utf8'))}catch(e){} if(!Array.isArray(a))a=[]; if(!a.includes(name)){a.push(name);fs.writeFileSync(__dirname+'/mixer-vm-names.json',JSON.stringify(a));} }
   res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:!!good,r:rr||r.error||r}));
 }catch(e){ res.writeHead(500,{'content-type':'application/json'}); res.end(JSON.stringify({ok:false,error:String(e.message)})); } }); return; }
 if(req.url==='/api/live'){ try{ const code='local p=SV:getProject() local out={} for ti=1,p:getNumTracks() do local m=p:getTrack(ti):getMixer() out[#out+1]={i=ti-1,gain=m:getGainDecibel(),pan=m:getPan(),mute=m:isMuted(),solo=m:isSolo()} end return out'; const r=bridgeCall('run_script',{code, readonly:true}); res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:r.ok!==false&&!r.error, tracks:(r.result&&(r.result.result||r.result))||r.error||r})); }catch(e){ res.writeHead(500); res.end(JSON.stringify({ok:false,error:String(e.message)})); } return; }
 res.writeHead(404); res.end(); });
srv.listen(PORT,'127.0.0.1',()=>console.log('mixer on http://127.0.0.1:'+PORT));
