const fs=require('fs');
const p='C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-live-export-2.svp';
const j=JSON.parse(fs.readFileSync(p,'utf8'));
console.log('top keys',Object.keys(j).join(','));
console.log('tracks',j.tracks.length);
for(const [i,t] of j.tracks.entries()){
  console.log('track',i,t.name,'| keys:',Object.keys(t).join(','));
  console.log('  mainGroup keys:',Object.keys(t.mainGroup||{}).join(','));
  const vm=t.mainGroup&&t.mainGroup.vocalModes;
  console.log('  vocalModes:', JSON.stringify(vm).slice(0,300));
  console.log('  groups:', (t.groups||[]).length, 'library:', (j.library||[]).length);
  if(t.groups) for(const g of t.groups) console.log('   group',JSON.stringify(Object.keys(g)).slice(0,200), 'groupID',g.groupID);
}
const lib=j.library||[];
for(const l of lib.slice(0,5)) console.log('lib',l.uuid,Object.keys(l).join(','),'vocalModes keys',Object.keys(l.vocalModes||{}).slice(0,20));
console.log('num lib',lib.length);
