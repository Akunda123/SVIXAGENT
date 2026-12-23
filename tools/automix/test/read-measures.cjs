const fs=require('fs');
const Q=705600000, BPS=Q/150/1000000; // blick->sec at 150bpm: Q blick per quarter, 0.4s per quarter
const j=JSON.parse(fs.readFileSync('C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-live-export.svp','utf8'));
const bpm=j.time.tempo[0].bpm, bpb=j.time.meter[0].numerator, spq=60/bpm;
const sec=b=>b/Q*spq, mOf=b=>Math.floor(b/(bpb*Q))+1, beatOf=b=>(b%(bpb*Q))/Q+1;
const beg=3*bpb*Q, end=10*bpb*Q;
console.log(`4/4 @ ${bpm} BPM | 1小节=${bpb*spq}s | 第4-10小节 => blick[${beg},${end}) = 秒[${sec(beg).toFixed(3)}s, ${sec(end).toFixed(3)}s]`);
const NN=['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];
const name=p=>NN[p%12]+(Math.floor(p/12)-1);
for(const [ti,tr] of j.tracks.entries()){
  const ns=tr.mainGroup.notes||[]; const sorted=[...ns].sort((a,b)=>a.onset-b.onset);
  const inWin=sorted.filter(n=>n.onset>=beg&&n.onset<end);
  const last=sorted[sorted.length-1];
  console.log(`\n=== 轨 ${ti} "${tr.name}" | 声库 ${tr.mainRef.database.name||'(未设)'} / ${tr.mainRef.database.language||'-'} | 音符 ${ns.length} | 跨度 第${mOf(sorted[0].onset)}小节 ~ 第${mOf(last.onset+last.duration)}小节 | 第4-10小节内 ${inWin.length} 个`);
  if(!inWin.length){ console.log('   （该区间内没有音符）'); continue; }
  let prevEnd=null;
  inWin.forEach((n,i)=>{
    const gap = prevEnd!==null ? (n.onset-prevEnd)/Q : 0;
    const tail = (n.lyrics==='br'||n.lyrics==='SP'||n.lyrics==='AP') ? '  ⟵ 气口' : '';
    console.log(`   ${String(i+1).padStart(2)} | 第${mOf(n.onset)}小节 拍${beatOf(n.onset).toFixed(2)} | ${name(n.pitch)}(${n.pitch}) | ${n.duration/Q}拍 | ${sec(n.onset).toFixed(3)}s | "${n.lyrics}"${gap>0?` | 缝 ${gap}拍`:''}${tail}`);
    prevEnd=n.onset+n.duration;
  });
  const text=inWin.map(n=>n.lyrics).join('');
  const ps=inWin.map(n=>n.pitch);
  console.log(`   歌词连读: ${text}`);
  console.log(`   音域: ${name(Math.min(...ps))}(${Math.min(...ps)}) ~ ${name(Math.max(...ps))}(${Math.max(...ps)})  跨度 ${Math.max(...ps)-Math.min(...ps)} 半音`);
  console.log(`   末尾越过第10小节线: ${(prevEnd>end)?`是 (+${((prevEnd-end)/Q).toFixed(3)}拍)`: '否'}`);
}
