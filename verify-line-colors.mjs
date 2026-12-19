import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const source=await readFile(new URL('./site/line-colors.js',import.meta.url));
const {lineColor}=await import('data:text/javascript;base64,'+source.toString('base64'));

const rgb=hex=>hex.slice(1).match(/../g).map(x=>parseInt(x,16));
function luminance(channels){
  const values=channels.map(c=>c/255).map(c=>c<=.04045?c/12.92:((c+.055)/1.055)**2.4);
  return values.reduce((sum,value,i)=>sum+value*[.2126,.7152,.0722][i],0);
}
function contrast(fg,bg,tint){
  const ink=luminance(fg);
  const paper=luminance(bg.map((v,i)=>Math.round(v*(1-tint)+fg[i]*tint)));
  return (Math.max(ink,paper)+.05)/(Math.min(ink,paper)+.05);
}
function hue([r,g,b]){
  const max=Math.max(r,g,b),spread=max-Math.min(r,g,b);
  const segment=max===r?(g-b)/spread:max===g?(b-r)/spread+2:(r-g)/spread+4;
  return (360+segment*60)%360;
}
for(const dark of [false,true]){
  test('4,096 assignments on selected, hovered, card and receiving surfaces in '+(dark?'dark':'light')+' mode',()=>{
    const ground=dark?'#1f2430':'#fcfdff';
    const surfaces=[[ground,dark?.12:.062],[ground,.10],[dark?'#222631':'#ffffff',.02],[dark?'#191c24':'#f7f8fb',0]];
    const first=new Set();
    let lowest=Infinity;
    for(let index=0;index<4096;index++){
      const hex=lineColor(index,dark);
      assert.match(hex,/^#[0-9a-f]{6}$/);
      if(index<240)first.add(hex);
      const color=rgb(hex);
      for(const [bg,tint] of surfaces){
        const ratio=contrast(color,rgb(bg),tint);
        lowest=Math.min(lowest,ratio);
        assert.ok(ratio>=4.5,'color '+index+' '+hex+' on '+bg+' tint '+tint+' gives '+ratio);
      }
      if(index>=12){
        const original=((index-12)*137.50776405003785+17)%360;
        const deviation=Math.abs(hue(color)-original);
        assert.ok(Math.min(deviation,360-deviation)<1.5,'hue changed for '+index);
      }
    }
    assert.equal(first.size,240);
    console.log('minimum simulated contrast',lowest.toFixed(3));
  });
}
test('stable ids through a theme switch and safe fallback for missing assignments',()=>{
  const ids=[0,1,11,12,13,83,239,4096,100003];
  const initial=ids.map(i=>lineColor(i));
  ids.forEach((id,i)=>assert.notEqual(initial[i],lineColor(id,true)));
  assert.deepEqual(initial,ids.map(i=>lineColor(i,false)));
  for(const index of [undefined,null,NaN,'3',-1,2.5,Infinity,Number.MAX_VALUE]){
    for(const dark of [true,false])assert.equal(lineColor(index,dark),lineColor(0,dark));
  }
});
