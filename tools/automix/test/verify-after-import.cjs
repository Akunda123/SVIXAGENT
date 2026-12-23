const fs=require('fs');
const a=JSON.parse(fs.readFileSync('C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-fx-export.svp','utf8'));
const b=JSON.parse(fs.readFileSync('C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-fx-env-after.svp','utf8'));
console.log('after export size', fs.statSync('C:/Users/wujichao/Documents/SVAgent/tools/automix/test/svdaw-fx-env-after.svp').size);
for(let i=0;i<2;i++){
  const ta=a.tracks[i], tb=b.tracks[i];
  console.log('track',i, tb.name,'database', JSON.stringify(tb.mainRef), 'notes', tb.mainGroup.notes.length,'(before '+ta.mainGroup.notes.length+')', 'renderEnabled', tb.renderEnabled);
  console.log('  vocalModes after keys:', Object.keys(tb.mainGroup.vocalModes||{}).join(', '));
  console.log('  vocalModes before keys:', Object.keys(ta.mainGroup.vocalModes||{}).join(', '));
}
console.log('scriptData.mixer after:', JSON.stringify(b.scriptData.mixer));
console.log('tracks count', b.tracks.length);
console.log('same notes?', JSON.stringify(a.tracks[0].mainGroup.notes)===JSON.stringify(b.tracks[0].mainGroup.notes));
console.log('midi etc', JSON.stringify(b.time.tempo), JSON.stringify(b.time.meter));
