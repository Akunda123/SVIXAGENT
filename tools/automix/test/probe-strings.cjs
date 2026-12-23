const fs=require('fs');
const dir='C:/Program Files/Common Files/VST3/';
for (const fname of ['FabFilter Pro-C 2.vst3','FabFilter Pro-R.vst3']) {
  const b=fs.readFileSync(dir+fname);
  console.log('==== '+fname+' size '+b.length);
  const hit=(kw)=>{ const s=b.indexOf(Buffer.from(kw,'ascii')); const u=b.indexOf(Buffer.from(kw,'utf16le')); return s+':'+u; };
  for (const kw of ['Threshold','Ratio','Attack','Release','Knee','Space','Decay','Brightness','Wet','Dry','Mix','Amount','Style','Lookahead','Distance','Balance','Character']) console.log('  '+kw+' asciiIdx:utf16Idx = '+hit(kw));
  // dump some UTF-16 strings containing key terms
  for (const kw of ['Threshold','Ratio','Space','Decay']) {
    const buf=Buffer.from(kw,'utf16le'); let idx=-1, n=0;
    while((idx=b.indexOf(buf, idx+1))>=0 && n<6){ let s=idx, e=idx; while(s>0 && b[s-1]!==0 && b[s-1]>=32) s--; while(e<b.length-1 && b[e]!==0 && b[e]>=32) e++; console.log('   ctx['+kw+'] ' + JSON.stringify(b.toString('utf16le', s, Math.min(e+1, s+200)))); n++; }
  }
}
