const fs=require('fs');
const p='C:/Users/wujichao/Documents/sv-daw-shell/app/build/SVDaw_artefacts/Release/svdaw-offline-bus-01_42-50.wav';
try{
const b=fs.readFileSync(p); let o=12,doff=-1,dlen=0,bits=0,ch=0,sr=0;
while(o+8<=b.length){const id=b.toString('ascii',o,o+4),sz=b.readUInt32LE(o+4),body=o+8; if(id==='fmt '){ch=b.readUInt16LE(body+2);sr=b.readUInt32LE(body+4);bits=b.readUInt16LE(body+14);} else if(id==='data'){doff=body;dlen=Math.min(sz,b.length-body);} o=body+sz+(sz%2);}
const by=bits/8, fb=ch*by, fr=Math.floor(dlen/fb); let pk=0,s=0;
for(let f=0;f<fr;f++)for(let c=0;c<ch;c++){const v=bits===24?b.readIntLE(doff+f*fb+c*by,3)/8388608:0; pk=Math.max(pk,Math.abs(v)); s+=v*v;}
console.log('old offline bus-01_42-50:', {sr,bits,ch,frames:fr,dur:fr/sr,pk,db:20*Math.log10(pk||1e-9),rmsdb:20*Math.log10(Math.sqrt(s/(fr*ch))||1e-9)});
}catch(e){console.log('ERR',e.message)}
