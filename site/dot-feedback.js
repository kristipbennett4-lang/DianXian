// The grip follows the hot spot exactly. Let the disc hang below the system
// hand so a closed-hand cursor cannot cover its colour on a non-Retina screen.
const offset={x:9,y:16};
const reduced=matchMedia('(prefers-reduced-motion: reduce)');
// A drag can finish as the app becomes occluded. WebKit then suspends the
// timeline. Never leave an off-centre first frame in place on return.
function play(disc,frames,options){
  const animation=disc.animate(frames,options);
  const settle=setTimeout(()=>{
    if(animation.playState==='running')animation.finish();
  },options.duration+50);
  animation.onfinish=animation.oncancel=()=>clearTimeout(settle);
}
export function liftDot(event,color){
  const grip=document.createElement('div'),disc=document.createElement('span');
  grip.className='drag-ghost';
  grip.setAttribute('aria-hidden','true');
  grip.style.setProperty('--dot-color',color);
  disc.style.left=offset.x+'px';
  disc.style.top=offset.y+'px';
  grip.append(disc);
  followDot(grip,event);
  document.body.append(grip);
  if(!reduced.matches)play(disc,[
    {transform:'scale(.9)'},
    {transform:'scale(1.1)',offset:.64},
    {transform:'none'}
  ],{duration:145,easing:'ease-out'});
  return grip;
}
export function followDot(grip,event){
  grip.style.transform='translate3d('+event.clientX+'px,'+event.clientY+'px,0) translate(-50%,-50%)';
}
export function dotTarget(slots,event){
  // Accept drops using either the mouse or the visible disc.
  const rects=slots.map(slot=>slot.getBoundingClientRect());
  const find=(x,y)=>rects.findIndex(rect=>rect.width&&x>=rect.left-4&&x<=rect.right+4&&y>=rect.top-4&&y<=rect.bottom+4);
  const index=find(event.clientX,event.clientY);
  return index>=0?index:find(event.clientX+offset.x,event.clientY+offset.y);
}
export function landDot(slot,event){
  if(reduced.matches)return;
  const badge=slot.matches('[data-peek][data-filled]');
  const disc=slot.querySelector(badge?'i':'span');
  for(const a of disc.getAnimations())a.cancel();
  const rect=disc.getBoundingClientRect();
  if(!rect.width)return;
  const dx=event?event.clientX+offset.x-rect.left-rect.width/2:0;
  const dy=event?event.clientY+offset.y-rect.top-rect.height/2:-8;
  const color=getComputedStyle(disc).backgroundColor;
  const halo='color-mix(in srgb, '+color+' 28%, transparent)';
  // Start exactly where the carried disc was, even if a newly visible
  // attachment or clear button moved the destination during the drop.
  play(disc,[
    {transform:'translate('+dx+'px,'+dy+'px) scale('+24/rect.width+')',boxShadow:'0 0 0 1px '+halo},
    {transform:'scale(.78)',boxShadow:'0 0 0 3px '+halo,offset:.32},
    {transform:'scale(1.16)',boxShadow:'0 0 0 8px '+halo,offset:.56},
    {transform:'scale(.97)',boxShadow:'0 0 0 12px transparent',offset:.82},
    {transform:'none',boxShadow:'0 0 0 12px transparent'}
  ],{duration:360,easing:'cubic-bezier(.18,.54,.3,1)'});
}
