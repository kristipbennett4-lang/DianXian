// Color IDs never change with the appearance of the window. The first twelve
// pairs allow for both the tinted current row and the stronger hover background.
const swatches=[
  ['#3063ca','#82b3ff'],['#7f4ec1','#c3a2ff'],['#0f7464','#62d4bc'],['#9d5620','#f3b470'],
  ['#177188','#74c9dd'],['#aa455d','#ff96b1'],['#595bbd','#aaaaff'],['#806431','#e2bf7a'],
  ['#315f60','#92caca'],['#8a5a69','#e6a8ba'],['#51712e','#b0d083'],['#4c5c9b','#aab9ff'],
];
const linear=Array.from({length:256},(_,c)=>{
  const x=c/255;
  return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;
});
const generated=[new Map(),new Map()];
function custom(n,dark){
  // Preserve the golden-angle hues. Find an HSL lightness for the target
  // sRGB luminance so that yellow and green labels stay legible on white.
  const hue=((n*137.50776405003785+17)%360)/30;
  const saturation=(dark ? .60 : .48)+(n%4)*.06;
  const target=(dark ? .44 : .115)+(n%5)*(dark ? .035 : .006);
  const ramps=[0,8,4].map(offset=>{
    const k=(hue+offset)%12;
    return Math.max(-1,Math.min(k-3,9-k,1));
  });
  let low=0,high=1,channels;
  for(let i=0;i<10;i++){
    const lightness=(low+high)/2;
    const spread=saturation*Math.min(lightness,1-lightness);
    // Very saturated greens and yellows glare on dark surfaces.
    const chroma=dark?Math.min(spread,Math.max(0,lightness-.4)):spread;
    channels=ramps.map(ramp=>Math.round(255*(lightness-chroma*ramp)));
    const [r,g,b]=channels;
    if(.2126*linear[r]+.7152*linear[g]+.0722*linear[b]<target)low=lightness;
    else high=lightness;
  }
  return '#'+channels.map(x=>x.toString(16).padStart(2,'0')).join('');
}
export function lineColor(index,dark=false){
  const mode=dark?1:0;
  if(!Number.isSafeInteger(index)||index<0)return swatches[0][mode];
  if(index<swatches.length)return swatches[index][mode];
  const memo=generated[mode];
  if(!memo.has(index))memo.set(index,custom(index-swatches.length,dark));
  return memo.get(index);
}
