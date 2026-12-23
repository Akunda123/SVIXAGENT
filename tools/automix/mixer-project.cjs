// mixer-project.cjs — 把混音台信息存进 .svp 的 scriptData（可原样恢复）
//   node mixer-project.cjs save <in.svp> <out.svp>      # 导出带混音信息的 svp
//   node mixer-project.cjs load <svp>                   # 读回 scriptData.mixer
const fs=require('fs'), path=require('path');
const D=__dirname;
const [, ,cmd, src, dst]=process.argv;
function rj(f,d){ try{return JSON.parse(fs.readFileSync(f,'utf8'))}catch(e){return d} }
function loadSvp(p){ const s=fs.readFileSync(p,'utf8'); const nul=/\u0000$/.test(s); return {j:JSON.parse(s.replace(/\u0000+$/,'')), nul}; }
if(cmd==='save'){
  const {j,nul}=loadSvp(src);
  const inserts=rj(path.join(D,'mixer-inserts.json'),{});
  const db={}; for(const f of fs.readdirSync(D)){ const m=f.match(/^mixer-db-(.+)\\.json$/); if(m) db[m[1]]=rj(path.join(D,f),{}); }
  const tracks=(j.tracks||[]).map(function(t,i){
    const uuid=(t.mainGroup&&t.mainGroup.uuid)||(t.mainRef&&t.mainRef.groupID)||'';
    const vm=(t.mainGroup&&t.mainGroup.vocalModes)||{};
    return {i, uuid, name:t.name, vm:Object.keys(vm).filter(k=>['Cold','Cute','Dark','Emotional','Light','Power','Solid','Sorrow'].indexOf(k)<0).map(k=>({field:k,points:vm[k].points||[]})),
      vst:(inserts[i]||inserts[String(i)]||[]), routes:(db.routes&&(db.routes[i]||db.routes[String(i)]))||[], sidechains:(db.sidechains&&(db.sidechains[i]||db.sidechains[String(i)]))||[], mixer:t.mixer||null};
  });
  j.scriptData = j.scriptData || {};
  j.scriptData.mixer = {v:1, savedAt:new Date().toISOString(), tracks, automap:(db.automap||{})};
  fs.writeFileSync(dst, JSON.stringify(j)+(nul?'\u0000':''),'utf8');
  console.log('saved', dst, 'tracks', tracks.length, '| scriptData.mixer bytes', JSON.stringify(j.scriptData.mixer).length);
} else if(cmd==='restore'){
  const {j}=loadSvp(src); const mx=j.scriptData&&j.scriptData.mixer; if(!mx) throw new Error('no scriptData.mixer');
  const inserts={}; const routes={}; const sidechains={};
  for(const tr of mx.tracks||[]){ inserts[String(tr.i)]=tr.vst||[]; routes[String(tr.i)]=tr.routes||[]; sidechains[String(tr.i)]=tr.sidechains||[]; }
  fs.writeFileSync(path.join(D,'mixer-inserts.json'), JSON.stringify(inserts));
  fs.writeFileSync(path.join(D,'mixer-db-routes.json'), JSON.stringify(routes));
  fs.writeFileSync(path.join(D,'mixer-db-sidechains.json'), JSON.stringify(sidechains));
  fs.writeFileSync(path.join(D,'mixer-db-automap.json'), JSON.stringify(mx.automap||{}));
  console.log('restored mixer state: tracks', (mx.tracks||[]).length, '-> mixer-inserts.json / mixer-db-routes/sidechains/automap.json');
} else if(cmd==='load'){
  const {j}=loadSvp(src); console.log(JSON.stringify(j.scriptData&&j.scriptData.mixer||null).slice(0,2000));
} else console.log('usage: mixer-project.cjs save <in.svp> <out.svp> | load <svp> | restore <svp>');
