const fs=require('fs');
const dir='C:/Program Files/Common Files/VST3/';
for (const fname of ['FabFilter Pro-C 2.vst3','FabFilter Pro-R.vst3']) {
  const b=fs.readFileSync(dir+fname);
  console.log('==== '+fname);
  const cnt={};
  for (const kw of ['Threshold','Ratio','Attack','Release','Knee','Space','Decay','Brightness','Mix','Amount','Style','Lookahead','Distance','Character','Balance','Input','Output','Gain','Side Chain']) {
    let idx=-1,n=0; const shown=new Set();
    while((idx=b.indexOf(Buffer.from(kw,'ascii'), idx+1))>=0 && n<4){
      let s=idx,e=idx; while(s>0 && b[s-1]>=32 && b[s-1]<127) s--; while(e<b.length && b[e]>=32 && b[e]<127) e++;
      const t=b.toString('ascii',s,e);
      if(t.length<70 && !shown.has(t)){ shown.add(t); console.log('   ['+kw+'] '+JSON.stringify(t)); n++; }
    }
  }
}
