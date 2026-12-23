// mixer-merge.cjs — SV 保存后会丢 scriptData → host 把 scriptData 合并回去
//   node mixer-merge.cjs backup <svp>        # 把当前 svp 的 scriptData 存到 mixer-scriptdata-backup.json
//   node mixer-merge.cjs check  <svp>        # 若 svp 的 scriptData 少了 → 从备份合并写入
//   node mixer-merge.cjs watch  <svp> [ms]   # 轮询：发现被 SV 保存（scriptData 缺失）就合并回去
const fs=require('fs'), path=require('path');
const D=__dirname, BK=path.join(D,'mixer-scriptdata-backup.json');
const [, ,cmd,svp,msArg]=process.argv;
function rj(f,d){try{return JSON.parse(fs.readFileSync(f,'utf8'))}catch(e){return d}}
function readSvp(p){ const s=fs.readFileSync(p,'utf8'); const nul=/\u0000$/.test(s); return {j:JSON.parse(s.replace(/\u0000+$/,'')), nul}; }
function hasSD(j){ return !!(j.scriptData && (j.scriptData.mixer || j.scriptData.svdaw)); }
if(cmd==='backup'){ const {j}=readSvp(svp); const b=rj(BK,{}); b[path.resolve(svp)]={scriptData:j.scriptData||{}, t:new Date().toISOString()}; fs.writeFileSync(BK,JSON.stringify(b)); console.log('backup scriptData for', svp, Object.keys(j.scriptData||{}).join(',')); }
else if(cmd==='check'){
  const {j,nul}=readSvp(svp); const b=rj(BK,{}); const e=b[path.resolve(svp)]; if(!e) throw new Error('no backup for '+svp);
  if(hasSD(j)){ console.log('scriptData present — nothing to merge'); process.exit(0); }
  j.scriptData=Object.assign({}, j.scriptData||{}, e.scriptData); fs.writeFileSync(svp, JSON.stringify(j)+(nul?'\u0000':''),'utf8'); console.log('merged scriptData back into', svp, Object.keys(j.scriptData).join(','));
}
else if(cmd==='watch'){
  const f=path.resolve(svp), iv=+(msArg||2000); let last=0;
  console.log('watching', f, 'every', iv, 'ms');
  setInterval(()=>{ try{ const st=fs.statSync(f); if(st.mtimeMs===last) return; last=st.mtimeMs; const {j}=readSvp(f); if(hasSD(j)) return;
      const b=rj(BK,{}); const e=b[f]; if(!e||!e.scriptData) return;
      j.scriptData=Object.assign({}, e.scriptData); fs.writeFileSync(f, JSON.stringify(j),'utf8'); console.log(new Date().toISOString(), 'SV saved → merged scriptData back');
    }catch(err){} }, iv);
} else console.log('usage: mixer-merge.cjs backup|check|watch <svp> [ms]');
