const fs=require('fs');
const Q=705600000;
const j=JSON.parse(fs.readFileSync('C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-live-export.svp','utf8'));
const ns=[...j.tracks[0].mainGroup.notes].sort((a,b)=>a.onset-b.onset);
const END=10*4*Q;
const i=ns.findIndex(n=>n.onset>=END);
const prev=ns[i-1], nx=ns[i];
console.log('window end blick='+END+' (第11小节 拍1)');
console.log('窗口内最后一个 :', JSON.stringify({onset:prev.onset,end:prev.onset+prev.duration,lyric:prev.lyrics,pitch:prev.pitch,durQ:prev.duration/Q}));
console.log('窗口后第一个 :', JSON.stringify({onset:nx.onset,end:nx.onset+nx.duration,lyric:nx.lyrics,pitch:nx.pitch,durQ:nx.duration/Q}));
console.log('重叠?', (prev.onset+prev.duration)>nx.onset, ' 缝(拍)=', ((nx.onset-(prev.onset+prev.duration))/Q).toFixed(3));
const g=j.tracks[0].mainGroup;
console.log('mainGroup keys:', Object.keys(g).join(','));
const nonEmpty=[];
function scan(o,path){ if(Array.isArray(o)){ if(o.length&&/^points$/.test(path.split('.').pop())) nonEmpty.push(path+' ['+o.length+']'); return; } if(o&&typeof o==='object') for(const k of Object.keys(o)) scan(o[k],path?path+'.'+k:k); }
scan(g,'');
console.log('非空 points 车道:', nonEmpty.length?nonEmpty.join(' | '):'(无 — 全部参数车道为空)');
console.log('vocalModes:', JSON.stringify(Object.keys(g)));
