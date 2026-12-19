import {icon} from './ui-icons.js';
import {liftDot,followDot,dotTarget,landDot} from './dot-feedback.js';
import {projectLayout,statuses} from './project-layout.js';
import {lineColor} from './line-colors.js';
const $=id=>document.getElementById(id);
const dark=matchMedia('(prefers-color-scheme: dark)');
const clamp=(v,l,h)=>Math.max(l,Math.min(v,h));
import {adoptionText} from './project-sheets.js';
export function projectGraph({get,select,slot,adoption,changed}){
  const viewport=$('route-graph'),world=$('route-world'),tip=$('route-tip');
  let grid,hold=null,space=false,restore=false,savedTimer,blockClick=false,lastFrame,step,pitch,lead;
  const color=r=>lineColor(r.color,dark.matches);
  function hide(){
    tip.hidden=true;world.querySelector('[data-over]')?.removeAttribute('data-over');
    world.querySelectorAll('[data-lit]').forEach(p=>p.removeAttribute('data-lit'));
  }
  function hover(node){
    const info=node?.info;
    hide();
    delete tip.dataset.owner;
    if(!info||hold)return;
    const {lane,name,goal,issue,status}=info;
    if(!lane.hidden){
      world.querySelector('[data-row="'+lane.row+'"]')?.setAttribute('data-over','');
      world.querySelectorAll('[data-track="'+lane.row+'"]').forEach(p=>p.setAttribute('data-lit',''));
    }
    const top=document.createElement('span'),strong=document.createElement('strong'),small=document.createElement('span');
    top.textContent=name+(status?'  ·  '+status:'');strong.textContent=goal;small.textContent=issue;
    tip.replaceChildren(top,strong);if(issue)tip.append(small);
    tip.style.setProperty('--route-color',color(lane));tip.hidden=false;
    const r=node.getBoundingClientRect(),w=tip.offsetWidth,h=tip.offsetHeight;
    tip.style.left=clamp(r.x+r.width/2-w/2,9,innerWidth-w-9)+'px';
    tip.style.top=clamp(r.bottom+h+10<innerHeight?r.bottom+6:r.y-h-6,8,innerHeight-h-8)+'px';
  }
  function mark(content,className,text=''){
    const el=document.createElement('button');
    el.className=className;el.type='button';el.textContent=text;
    content.append(el);return el;
  }
  function render(follow=false){
    const ctx=get();
    if(!ctx||!viewport.clientWidth||!viewport.clientHeight)return;
    if(hold){hold.repaint=true;return;}
    const {board,prefs,selected,status,slots}=ctx;
    const focus=world.contains(document.activeElement)?document.activeElement.dataset.point:null;
    const oldX=viewport.scrollLeft,oldY=viewport.scrollTop;
    hide();
    grid=projectLayout(board,prefs.hidden);
    const width=viewport.clientWidth,height=viewport.clientHeight,n=grid.routes.length;
    const z=clamp(Number(prefs.zoom)||1,.4,2.5);
    lead=prefs.clean?34:clamp(width*.18,121,168);
    const unit=clamp((width-lead-30)/Math.max(1,grid.columns),42,102);
    step=unit*z;
    pitch=clamp((height-8)/Math.max(1,n),height<100?21:25,46)*Math.max(.67,z);
    // Keep both numbered rings in view on a shallow two-lane canvas, even
    // when horizontal zoom and the saved scroll offset are large.
    const pair=n===2&&height>=84&&slots.every(id=>grid.byId.has(id));
    if(pair)pitch=Math.min(pitch,height-58);
    const y0=pair?(height-pitch)/2:Math.max(pitch/2+4,(height-(n-1)*pitch)/2);
    const x=p=>Math.round(lead+step*p.col),y=p=>Math.round(y0+pitch*p.row);
    const w=Math.max(width,Math.ceil(lead+grid.columns*step+28)),h=pair?height:Math.max(height,Math.ceil(y0+pitch*(n-.5)+4));
    Object.assign(world.style,{width:w+'px',height:h+'px'});
    world.style.setProperty('--route-height',Math.floor(pitch)-3+'px');
    world.style.setProperty('--route-name-width',lead-23+'px');
    world.style.setProperty('--point-size',Math.round(clamp(13*z,9,21))+'px');
    const fragment=document.createDocumentFragment(),rail=document.createElement('div');
    rail.className='route-rail';
    const ns='http://www.w3.org/2000/svg',svg=document.createElementNS(ns,'svg');
    svg.setAttribute('width',w);svg.setAttribute('height',h);svg.setAttribute('aria-hidden','true');
    const line=(a,b,r,style='',label=null)=>{
      const path=document.createElementNS(ns,'path');
      const smooth=a[1]===b[1]?'L'+b:'C'+[(a[0]+b[0])/2,a[1]]+' '+[(a[0]+b[0])/2,b[1]]+' '+b;
      path.setAttribute('d','M'+a+smooth);path.setAttribute('stroke',color(r));path.setAttribute('class',style);
      path.dataset.track=r.row;
      if(label){
        path.info=label;
        const hit=path.cloneNode(false);
        hit.setAttribute('class','route-hit');hit.setAttribute('stroke','transparent');hit.info=label;
        svg.append(hit);
      }
      svg.append(path);return path;
    };
    fragment.append(svg);
    const main=grid.routes[0],act=grid.byId.get(selected);
    const mainLast=x({col:main.tip});
    const mainEnd=main.items.at(-1);
    line([lead,y(main)],[Math.max(mainLast,lead+1),y(main)],main,'trunk',
      {lane:main,name:main.title,goal:mainEnd.goal,issue:mainEnd.issue,status:statuses[status(mainEnd)]});
    for(const r of grid.routes){
      const first=r.items[0],last=r.items.at(-1),p=first.origin;
      const col=color(r),end=x({col:r.tip}),rowY=y(r);
      const info={lane:r,name:r.title,goal:last.goal,issue:last.issue,status:statuses[status(last)]};
      if(p)line([x(p),y(p)],[x(first),rowY],r,r.kind==='research'?'dashed':'arm',info);
      if(p&&x(first)<x(last))line([x(first),rowY],[x(last),rowY],r,r.kind==='research'?'dashed':'arm',info);
      const band=document.createElement('div');
      band.className='route-band';band.dataset.row=r.row;
      band.style.top=rowY+'px';band.style.setProperty('--route-color',col);
      if(r===act?.lane)band.dataset.current='';
      fragment.append(band);
      if(!prefs.clean){
        const link=mark(rail,'route-label');
        link.style.top=rowY+'px';link.style.setProperty('--route-color',col);
        link.dataset.lane=r.id;link.info=info;
        const title=document.createElement('span');title.textContent=r.title;
        link.append(icon(r.id==='main'?'arrow-right':r.kind==='research'?'search':'map'),title);
        link.setAttribute('aria-label',r.title+'，查看最新阶段');link.dataset.jump=last.id;
        if(r===act?.lane)link.setAttribute('aria-current','true');
      }
      if(prefs.clean&&board.points.length===1){
        const name=mark(fragment,'route-project-title',board.title);
        name.dataset.jump=last.id;name.info=info;
        name.style.left=(end+22)+'px';name.style.top=rowY+'px';name.style.maxWidth=(w-end-48)+'px';
        band.classList.add('route-first');
      }
      if(!prefs.clean&&w-end>=115){
        const note=mark(fragment,'route-end');
        note.style.left=(end+23)+'px';note.style.top=rowY+'px';note.style.maxWidth=(w-end-42)+'px';
        note.textContent=last.goal;note.dataset.jump=last.id;note.info=info;
      }
    }
    for(const m of grid.merges){
      const sx=x(m.source),sy=y(m.source),mx=x(m),my=y(m);
      const info={lane:m.lane,name:m.name+' · 已汇入主线',goal:adoptionText(m).slice(0,160),issue:[m.version,'汇入 '+m.target].filter(Boolean).join(' · ')};
      // Run the feedback path alongside its source. Return through a free
      // column so that it never passes through another real point.
      const elbow=Math.max(sx,mx-step*.65);
      if(!m.lane.hidden){
        if(elbow>sx)line([sx,sy],[elbow,sy],m.lane,'adoption',info);
        line([elbow,sy],[mx,my],m.lane,'adoption',info);
      }
      const node=mark(fragment,'route-diamond');
      node.dataset.merge=m.id;node.style.left=mx+'px';node.style.top=my+'px';
      node.style.setProperty('--route-color',color(m.lane));node.info=info;
      node.setAttribute('aria-label',info.name+'，'+info.goal);
    }
    for(const p of grid.points){
      const name=p.lane.title,st=status(p),node=mark(fragment,'route-dot');
      const col=color(p.lane);
      node.setAttribute('aria-pressed',String(p.id===selected));
      node.tabIndex=p.id===selected?0:-1;
      node.dataset.point=p.id;node.dataset.state=st;
      const job=ctx.latest(p.id);
      if(job?.status==='complete'&&job.controller){
        node.dataset.replied='';
        node.title='已有回复 · '+(job.controller?.title||'独立讨论');
      }
      node.style.left=x(p)+'px';node.style.top=y(p)+'px';node.style.setProperty('--route-color',col);
      const dot=document.createElement('span');
      node.append(dot);
      const i=slots.indexOf(p.id);
      if(i>=0){node.dataset.slot=i+1;dot.textContent=String(i+1);}
      else if(st==='done')dot.append(icon('check'));
      else if(st==='blocked')dot.textContent='!';
      if(prefs.clean&&p.lane===act?.lane)node.classList.add('route-active');
      node.info={lane:p.lane,name,goal:p.goal,issue:p.issue,status:statuses[st]};
      node.setAttribute('aria-label',[name,p.goal,statuses[st],p.issue,i<0?'':'槽位 '+(i+1)].filter(Boolean).join('，'));
    }
    if(!prefs.clean)fragment.append(rail);
    world.replaceChildren(fragment);
    $('route-percent').textContent=Math.round(z*100)+'%';
    viewport.scrollLeft=restore?prefs.x||0:oldX;
    viewport.scrollTop=restore?prefs.y||0:oldY;
    restore=false;
    if(follow&&act){
      if(x(act)-viewport.scrollLeft<lead-6||x(act)>viewport.scrollLeft+width-24)
        viewport.scrollLeft=x(act)-lead-(width-lead)*.58;
      const margin=Math.min(22,height/2);
      if(y(act)-viewport.scrollTop<margin||y(act)>viewport.scrollTop+height-margin)
        viewport.scrollTop=y(act)-height*.55;
    }
    if(focus)world.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});
  }
  function zoom(value,pointer){
    const data=get();if(!data||hold)return;
    const old=data.prefs.zoom||1;
    const box=viewport.getBoundingClientRect(),px=pointer?pointer.clientX-box.x:box.width/2,py=pointer?pointer.clientY-box.y:box.height/2;
    const left=viewport.scrollLeft+px-lead,top=viewport.scrollTop+py;
    data.prefs.zoom=clamp(value,.4,2.5);render();
    const f=data.prefs.zoom/old;
    viewport.scrollLeft=left*f+lead-px;viewport.scrollTop=top*f-py;
    changed();
  }
  $('route-plus').onclick=()=>zoom((get()?.prefs.zoom||1)*1.15);
  $('route-minus').onclick=()=>zoom((get()?.prefs.zoom||1)/1.15);
  $('route-percent').onclick=()=>zoom(1);
  $('route-fit').onclick=()=>{
    const data=get();if(!data||!grid)return;
    const w=viewport.clientWidth-lead-30,h=viewport.clientHeight-8;
    data.prefs.zoom=clamp(Math.min(1,w/Math.max(1,grid.columns*42),h/(grid.routes.length*(viewport.clientHeight<100?21:25))),.4,1);
    data.prefs.x=data.prefs.y=0;restore=true;render();changed();
  };
  viewport.addEventListener('wheel',e=>{
    if(e.metaKey)return;e.preventDefault();
    if(Math.abs(e.deltaX)>Math.abs(e.deltaY)||e.shiftKey)viewport.scrollLeft+=e.deltaX||e.deltaY;
    else zoom((get()?.prefs.zoom||1)*Math.exp(-clamp(e.deltaY,-120,120)*.0025),e);
  },{passive:false});
  viewport.addEventListener('scroll',()=>{
    hide();const ctx=get();if(!ctx||!viewport.clientWidth)return;
    ctx.prefs.x=viewport.scrollLeft;ctx.prefs.y=viewport.scrollTop;
    clearTimeout(savedTimer);savedTimer=setTimeout(changed,180);
  });
  viewport.addEventListener('pointerover',event=>{
    const t=event.target.closest('[data-point],[data-merge],[data-jump],[data-track]');
    if(t?.info)hover(t);else hide();
  });
  viewport.addEventListener('pointerleave',hide);
  viewport.addEventListener('focusin',e=>{if(e.target.matches(':focus-visible'))hover(e.target);});
  viewport.addEventListener('focusout',hide);
  viewport.addEventListener('click',e=>{
    if(blockClick||hold)return;
    const t=e.target.closest('button');if(!t)return;
    if(t.dataset.merge)adoption(t.dataset.merge);
    else if(t.dataset.point||t.dataset.jump)select(t.dataset.point||t.dataset.jump);
  });
  viewport.addEventListener('keydown',e=>{
    const key=e.key,p=grid?.byId.get(e.target.dataset.point||get()?.selected);
    if(!p||e.altKey||e.metaKey||e.ctrlKey)return;
    if(['1','2'].includes(key)){e.preventDefault();slot(p.id,+key-1);return;}
    if(key===' '){e.preventDefault();space=true;return;}
    const r=p.lane,ix=r.items.indexOf(p);
    const next={ArrowUp:grid.routes[p.row-1]?.items.at(-1),ArrowDown:grid.routes[p.row+1]?.items.at(-1),
      ArrowLeft:r.items[ix-1]||p.origin,ArrowRight:r.items[ix+1],Home:r.items[0],End:r.items.at(-1)}[key];
    if(next){e.preventDefault();select(next.id);world.querySelector('[aria-pressed=true]')?.focus({preventScroll:true});}
  });
  window.addEventListener('keydown',e=>{
    if(!get()||e.key!==' '||e.defaultPrevented||e.altKey||e.metaKey||e.ctrlKey||
      e.target.closest?.('input,textarea,select,button,[contenteditable]')||document.querySelector('dialog[open]'))return;
    e.preventDefault();space=true;
  });
  window.addEventListener('keyup',e=>{if(e.key===' ')space=false;});
  viewport.addEventListener('pointerdown',e=>{
    if(hold||![0,1].includes(e.button))return;
    const node=e.target.closest('[data-point]'),pan=space||e.button===1;
    if(!pan&&!node)return;
    e.preventDefault();hide();
    hold={id:e.pointerId,x:e.clientX,y:e.clientY,left:viewport.scrollLeft,top:viewport.scrollTop,pan,
      point:node?.dataset.point,project:get()?.board.project,moved:false};
    if(!pan){
      hold.ghost=liftDot(e,node.style.getPropertyValue('--route-color'));
      node.focus({preventScroll:true});
    }
    try{viewport.setPointerCapture(e.pointerId);}catch{}
    document.documentElement.dataset.dotPress='';
  });
  // A reply can rebuild the two pockets between mouseDown and mouseUp.
  // Measure only the live buttons. Detached elements have zero-sized bounds.
  const pockets=()=>Array.from($('route-slots').querySelectorAll('.route-slot'));
  window.addEventListener('pointermove',e=>{
    if(!hold||hold.id!==e.pointerId)return;
    const dx=e.clientX-hold.x,dy=e.clientY-hold.y;
    if(Math.hypot(dx,dy)>3)hold.moved=true;
    if(hold.pan){viewport.scrollLeft=hold.left-dx;viewport.scrollTop=hold.top-dy;}
    else{
      followDot(hold.ghost,e);const buttons=pockets(),i=dotTarget(buttons,e);
      buttons.forEach((b,j)=>b.toggleAttribute('data-over',j===i));
    }
  });
  function release(){
    if(!hold)return;
    const h=hold;hold=null;
    h.ghost?.remove();pockets().forEach(b=>b.removeAttribute('data-over'));
    delete document.documentElement.dataset.dotPress;
    if(viewport.hasPointerCapture(h.id))viewport.releasePointerCapture(h.id);
    if(h.repaint)requestAnimationFrame(()=>{if(get()?.board.project===h.project)render();});
  }
  window.addEventListener('pointerup',e=>{
    if(!hold||e.pointerId!==hold.id)return;
    const h=hold,i=dotTarget(pockets(),e);release();
    blockClick=true;setTimeout(()=>blockClick=false,0);
    if(h.pan||get()?.board.project!==h.project||!get()?.stage(h.point))return;
    if(!h.moved)select(h.point);
    else if(i>=0){
      slot(h.point,i);
      const target=document.querySelectorAll('.route-slot')[i];if(target)landDot(target,e);
    }
  });
  viewport.addEventListener('lostpointercapture',release);
  viewport.addEventListener('pointercancel',release);
  window.addEventListener('blur',()=>{space=false;release();hide();});
  window.addEventListener('keydown',e=>{if(e.key==='Escape'){release();hide();}});
  new ResizeObserver(()=>{cancelAnimationFrame(lastFrame);lastFrame=requestAnimationFrame(()=>render());}).observe(viewport);
  dark.addEventListener('change',()=>render());
  return {render,hide:()=>{space=false;release();hide();},restore:()=>{restore=true;render();}};
}
