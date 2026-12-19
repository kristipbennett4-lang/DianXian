// The reference has 611, 811 and 460 half-pixels of working space after
// removing the title and bottom margin. Separators use their own hit bands.
const initial={top:611/1882,bottom:460/1882};
const clamp=(n,lo,hi)=>Math.min(Math.max(n,lo),Math.max(lo,hi));
const height=node=>node.getBoundingClientRect().height;
const pixels=(node,key)=>parseFloat(getComputedStyle(node)[key])||0;

export function wirePanes(settings,persist){
  const $=id=>document.getElementById(id),area=document.querySelector('.workspace');
  const view=$('map-view'),form=$('composer'),banner=$('workspace-notices');
  const header=view.querySelector('.map-project-bar'),info=view.querySelector('.map-actions');
  const card=form.querySelector('.composer-card'),footer=form.querySelector('.composer-footer');
  const headerBox=form.querySelector('.composer-overview'),notes=form.querySelector('.composer-notices');
  const topBar=$('map-split'),bottomBar=$('composer-split'),reset=$('reset-panes');
  const root=document.documentElement;
  let saved={},gesture=null;
  for(const key of ['top','bottom']){
    const ratio=settings.paneSizes?.[key];
    if(Number.isFinite(ratio)&&ratio>0&&ratio<1)saved[key]=ratio;
  }
  const put=(prop,value)=>{
    const px=Math.round(value)+'px';
    if(area.style.getPropertyValue(prop)!==px)area.style.setProperty(prop,px);
  };
  function describe(bar,position,min,max,total){
    for(const [key,n] of Object.entries({min,max,now:position})){
      const amount=String(Math.round(100*n/total));
      if(bar.getAttribute('aria-value'+key)!==amount)bar.setAttribute('aria-value'+key,amount);
    }
  }
  function layout(){
    if(area.dataset.mode!=='map'||view.hidden||!area.clientHeight)return;
    const usable=area.clientHeight-pixels(area,'paddingBottom')-pixels(area,'paddingTop')-
      height(banner)-pixels(banner,'marginTop')-height(topBar)-height(bottomBar);
    if(usable<=0)return;
    const small=usable<480;
    const project=area.hasAttribute('data-project');
    const barHeight=height(project?$('route-bar'):header), infoHeight=height(project?$('route-actions'):info);
    const minTop=barHeight+(project?(small?94:116):(small?65:92));
    const minInfoFloor=infoHeight+(small?34:66);
    const maxBox=Math.max(0,usable-minTop-minInfoFloor);
    const extra=[$('draft-files'),$('attachment-feedback')].filter(el=>height(el)>0&&getComputedStyle(el).position!=='absolute');
    const minBox=Math.min(maxBox,height(headerBox)+height(footer)+pixels(card,'paddingTop')+pixels(card,'paddingBottom')+
      2+31+(1+extra.length)*pixels(card,'rowGap')+extra.reduce((total,row)=>total+height(row),0)+
      (height(notes)?Math.min(72,notes.scrollHeight)+8:4));
    const bottom=clamp(usable*(saved.bottom??initial.bottom),minBox,maxBox);
    form.toggleAttribute('data-manual',saved.bottom!==undefined);
    put('--box-floor',bottom);
    put('--box-cap',maxBox);
    const actualBox=height(form);
    // Preserve the editor, then reserve enough space for the question and
    // source line when a tall, saved graph is reopened in a small window.
    const minInfo=Math.max(minInfoFloor,Math.min(infoHeight+(small?75:84),usable-minTop-actualBox));
    const maxTop=usable-actualBox-minInfo;
    const upper=clamp(usable*(saved.top??initial.top),minTop,maxTop);
    put('--graph-height',Math.max(0,upper-barHeight));
    describe(topBar,upper,minTop,maxTop,usable);
    describe(bottomBar,usable-actualBox,upper+minInfo,usable-minBox,usable);
    return {usable,upper,actualBox,minTop,minInfo,maxTop,minBox};
  }
  function save(){
    if(Object.keys(saved).length)settings.paneSizes={...saved};
    else delete settings.paneSizes;
    persist();
  }
  function move(which,start,delta){
    const {usable,upper,actualBox,minTop,minInfo,maxTop,minBox}=start;
    if(which==='top')saved.top=clamp(upper+delta,minTop,maxTop)/usable;
    else saved.bottom=clamp(actualBox-delta,minBox,usable-upper-minInfo)/usable;
    layout();
  }
  function finish(cancel){
    if(!gesture)return;
    const {node,id,before,moved}=gesture;
    gesture=null;
    delete node.dataset.moving;
    delete root.dataset.resizingPanes;
    if(node.hasPointerCapture(id))node.releasePointerCapture(id);
    if(cancel){saved=before;layout();}
    else if(moved)save();
  }
  function restore(which){
    finish(true);
    if(which)delete saved[which];else saved={};
    layout();save();
  }
  for(const [node,which] of [[topBar,'top'],[bottomBar,'bottom']]){
    node.addEventListener('pointerdown',event=>{
      if(gesture||event.button!==0||event.isPrimary===false&&event.isTrusted||root.hasAttribute('data-dot-press'))return;
      const start=layout();
      if(!start)return;
      event.preventDefault();
      node.focus({preventScroll:true});
      gesture={id:event.pointerId,node,which,y:event.clientY,start,before:{...saved},moved:false};
      node.dataset.moving='';
      root.dataset.resizingPanes=which;
      try{node.setPointerCapture(event.pointerId);}catch{}
    });
    node.addEventListener('dblclick',()=>restore(which));
    node.addEventListener('lostpointercapture',event=>{if(gesture?.id===event.pointerId)finish(false);});
    node.addEventListener('keydown',event=>{
      if(event.altKey||event.ctrlKey||event.metaKey)return;
      if(['Enter','Home'].includes(event.key)){event.preventDefault();restore(which);return;}
      if(!['ArrowDown','ArrowUp'].includes(event.key))return;
      event.preventDefault();
      const start=layout();
      if(start){move(which,start,(event.key==='ArrowDown'?1:-1)*(event.shiftKey?32:8));save();}
    });
  }
  window.addEventListener('pointermove',event=>{
    if(gesture?.id!==event.pointerId)return;
    const dy=event.clientY-gesture.y;
    if(!gesture.moved&&Math.abs(dy)<2)return;
    event.preventDefault();
    gesture.moved=true;
    move(gesture.which,gesture.start,dy);
  },{passive:false});
  for(const type of ['pointerup','pointercancel'])window.addEventListener(type,event=>{
    if(gesture?.id===event.pointerId)finish(type==='pointercancel');
  },true);
  window.addEventListener('blur',()=>finish(true));
  window.addEventListener('keydown',event=>{
    if(gesture&&event.key==='Escape'){event.preventDefault();finish(true);}
  },true);
  reset.addEventListener('click',()=>restore());
  const resize=new ResizeObserver(layout);
  for(const node of [area,view,form,banner,header,info,$('route-bar'),$('route-actions'),headerBox,notes,footer,$('draft-files'),$('attachment-feedback')])resize.observe(node);
  new MutationObserver(()=>{
    if(area.dataset.mode!=='map')finish(true);
    else layout();
  }).observe(area,{attributes:true,attributeFilter:['data-mode','data-project']});
  layout();
}
