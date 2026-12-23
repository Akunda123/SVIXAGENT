const fs=require('fs');
const Q=705600000;
const j=JSON.parse(fs.readFileSync('C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-live-export.svp','utf8'));
const bpm=j.time.tempo[0].bpm, bpb=j.time.meter[0].numerator, spq=60/bpm;
const bOf=s=>Math.round(s/spq*Q), secOf=b=>b/Q*spq, mOf=b=>Math.floor(b/(bpb*Q))+1, btOf=b=>(b%(bpb*Q))/Q+1;
const NN=['C','C#','D','D#','E','F','F#','G','G#','A','A#','B']; const nm=p=>NN[p%12]+(Math.floor(p/12)-1);
const beg=bOf(20), end=bOf(30);
console.log(`${bpm} BPM 4/4 | 20-30s => blick [${beg}, ${end}) | 第${mOf(beg)}小节拍${btOf(beg).toFixed(2)} ~ 第${mOf(end-1)}小节拍${btOf(end).toFixed(2)}`);
for(const [ti,tr] of j.tracks.entries()){
  const ns=[...tr.mainGroup.notes].sort((a,b)=>a.onset-b.onset);
  const inW=ns.filter(n=>n.onset<end && n.onset+n.duration>beg);
  console.log(`\n=== 轨 ${ti} "${tr.name}" | ${tr.mainRef.database.name||'(未设声库)'} | 总 ${ns.length} 音 | 20-30s 内(含跨界) ${inW.length} 个`);
  inW.forEach((n,i)=>console.log(`  ${String(i+1).padStart(2)} | 第${mOf(n.onset)}小节 拍${btOf(n.onset).toFixed(2)} | ${nm(n.pitch)}(${n.pitch}) | ${n.duration/Q}拍 | ${secOf(n.onset).toFixed(3)}~${secOf(n.onset+n.duration).toFixed(3)}s | "${n.lyrics}"`));
  console.log(`  连读: ${inW.map(n=>n.lyrics).join('')}`);
}
