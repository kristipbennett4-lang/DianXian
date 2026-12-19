import {$,add,button} from './project-sheets.js';
import {icon} from './ui-icons.js';
import {lineColor} from './line-colors.js';
import {projectChatSelection} from './project-chat-selection.js';
import {projectChatHistory} from './project-chat-history.js';

const dark=matchMedia('(prefers-color-scheme: dark)');
const brief=(s,n=150)=>String(s||'').trim().replace(/\s+/gu,' ').slice(0,n);
const question=t=>t.user?.text?.trim()||t.user?.attachments?.map(a=>a.name).join('、')||'';
const answer=t=>t.assistant?.text?.trim()||'';
const cap=(n,min,max)=>Math.min(max,Math.max(min,n));
function action(root,cls,label,onClick,glyph){
  const b=button(root,'',onClick);
  b.className=cls;b.title=label;b.setAttribute('aria-label',label);
  if(glyph)b.append(icon(glyph));
  return b;
}

export function projectChats(options){
  const {get,api,settings,actions,formatTime,historySource,detailChanged,resumeChanged}=options;
  const selection=projectChatSelection({...options,onChange:choose});
  const history=projectChatHistory({api,changed:loaded});
  const canvas=$('route-canvas'),wrap=$('route-tracks'),rows=$('route-chat-rows');
  const scroll=$('route-chat-scroll'),pane=$('route-detail'),tip=$('route-tip');
  let lanes=[],scope,focus=null,closed=false,reading=null,size=12,bring=null;
  let layout='',signature='',frame,painted=[];
  function clear(){
    history.clear();lanes=[];scope=null;focus=reading=bring=null;
    closed=false;layout=signature='';painted=[];rows.replaceChildren();wrap.hidden=true;
    $('route-chat-back').hidden=true;$('route-chat-count').textContent='';
    delete pane.dataset.reading;delete pane.dataset.otherChat;hideTip();
  }
  function choose(thread){
    history.stay();focus=null;closed=false;bring=thread||null;
    sync();detailChanged();
  }
  function stage(){
    history.stay();focus=null;closed=true;
  }
  function currentSource(){
    const active=historySource();
    return active&&scope?.selected.some(row=>row.id===active.thread)?active:null;
  }
  // Reading another row never silently redirects a stage draft.
  function recipient(){
    const source=currentSource();
    if(!source||scope.temporary||focus&&focus.id!==source.thread)return null;
    const row=scope.rows.get(source.thread);
    return {...source,title:row.title||source.title};
  }
  function suggestion(){
    if(!scope||scope.temporary||recipient())return null;
    const t=scope.selected.find(t=>t.id===focus?.id)||(scope.selected.length===1&&!scope.missing?scope.selected[0]:null);
    return t?.previewProject?null:t;
  }
  function resumeSource(){
    const active=currentSource(),view=seen();
    if(!active||!view)return active;
    if(view.lane.id!==active.thread)return null;
    // Older pages may have been opened only on this canvas.
    return {...active,turns:view.lane.turns,resumeTurn:view.turn.id};
  }
  function loaded(lane,moved){
    if(!get()||!lanes.includes(lane))return;
    if(moved&&!lane.pending&&!lane.error){
      const t=history.page(lane,size).turns.at(-1);
      if(t){focus={id:lane.id,turn:t.id};closed=false;pane.scrollTop=0;}
    }
    draw();
  }
  function sync(force=false){
    const c=get();if(!c)return;
    const next=selection.scope();
    const key=JSON.stringify([next.project,next.selected.map(t=>t.id),next.active?.id,c.selected]);
    if(signature!==key){
      history.stay();signature=key;focus=null;closed=false;bring=next.active?.id;
    }
    const prior=lanes.find(l=>l.own)?.turns?.at(-1);
    scope=next;selection.update(scope);
    const source=currentSource();
    lanes=history.sync(scope,source,force);
    const own=lanes.find(l=>l.own),tail=own?.turns?.at(-1);
    if(prior&&tail&&tail.id!==prior.id){
      const linked=[...c.board.last,...(c.board.inbox||[])].some(j=>j.controller?.thread===own.id&&
        (j.controller.turn===tail.id||!j.controller.turn&&j.status==='starting'));
      if(!linked&&!own.end&&(!focus||focus.id===own.id&&focus.turn===prior.id)){
        focus={id:own.id,turn:tail.id};closed=false;pane.scrollTop=0;
      }
    }
    draw();
  }
  function color(lane){
    const key=JSON.stringify([lane.project,lane.id,lane.id]);
    // Preserve the history canvas's palette when available, without allocating
    // a saved color or changing settings just by viewing a conversation.
    const fallback=[2,1,3,4,5,6,7,8,9,10,11];
    return lineColor(settings.laneColors?.[key]??fallback[lanes.indexOf(lane)%fallback.length],dark.matches);
  }
  function seen(){
    const automatic=!focus&&!closed&&pane.querySelector('.route-fresh');
    const id=focus?.id??(automatic?lanes.find(l=>l.own)?.id||lanes[0]?.id:null);
    const lane=lanes.find(l=>l.id===id);
    if(!lane)return;
    const turn=focus?lane.turns?.find(t=>t.id===focus.turn):history.page(lane,size).turns.at(-1);
    if(turn)return {lane,turn};
  }
  function read(lane,t){
    if(!get()||!lanes.includes(lane)||!t)return;
    history.stay();focus={id:lane.id,turn:t.id};closed=false;hideTip();
    pane.scrollTop=0;
    highlight();preview();
  }
  function highlight(){
    const which=seen();
    for(const node of rows.querySelectorAll('.track-turn')){
      const current=node.dataset.thread===which?.lane.id&&node.dataset.turn===which?.turn.id;
      node.setAttribute('aria-pressed',String(current));
      node.tabIndex=current||node.hasAttribute('data-tail')&&node.dataset.thread!==which?.lane.id?0:-1;
    }
  }
  function preview(){
    const c=get(),view=seen();
    if(c)options.updateComposer();
    if(!c)return;
    if(!view){
      reading?.remove();reading=null;delete pane.dataset.reading;delete pane.dataset.otherChat;
      resumeChanged();return;
    }
    const {lane,turn}=view;
    const title=lane.row.title||'未命名聊天',latest=lane.turns.at(-1).id===turn.id;
    const tone=color(lane);
    if(reading?.parentElement===pane&&reading.turn===turn&&reading.lane===lane&&reading.titleText===title&&
       reading.latest===latest&&reading.tone===tone)return;
    reading?.remove();
    const block=document.createElement('article');block.className='track-reading';
    block.dataset.thread=lane.id;block.dataset.turn=turn.id;
    block.style.setProperty('--track-color',tone);
    reading=Object.assign(block,{lane,turn,titleText:title,latest,tone});
    const head=add(block,'header');
    head.append(icon('chat'));
    add(head,'strong',title).title=title;
    add(head,'span',lane.row.previewProject?'跨项目 · 只读':latest?'最新回合':'回合预览');
    if(turn.createdAt)add(head,'time',formatTime(turn.createdAt));
    const first=turn.user||turn.assistant;
    if(first?.id)button(head,'查看原话',()=>actions.sourceJump({thread:lane.id,title,turn:turn.id,message:first.id,project:lane.project}),'track-original');
    if(!lane.row.previewProject&&turn.user?.id&&(!turn.status||turn.status==='completed')){
      button(head,'归入阶段…',()=>actions.branch({parent:c.selected,attachTo:c.selected,ref:{thread:lane.id,turn:turn.id},
        quote:question(turn),answer:answer(turn)}),'track-attach');
    }
    action(head,'icon-button','收起回合预览',()=>{stage();highlight();preview();$('route-graph').focus({preventScroll:true});},'close');
    const quote=question(turn),reply=answer(turn);
    if(quote)add(block,'p',quote,'track-question');
    if(reply)add(block,'p',reply,'track-answer');
    else add(block,'p',turn.status==='inProgress'?'回复生成中…':'这轮还没有保存回复。','route-muted');
    pane.prepend(block);pane.dataset.reading='';
    if([...block.querySelectorAll('p')].some(p=>p.scrollHeight>p.clientHeight+1)){
      const expand=button(block,'展开全文',()=>{
        const open=block.toggleAttribute('data-full');
        expand.textContent=open?'收起全文':'展开全文';
      },'expand-turn');
    }
    pane.toggleAttribute('data-other-chat',!lane.own);resumeChanged();
  }
  function hideTip(){
    if(tip.dataset.owner!=='track')return;
    delete tip.dataset.owner;tip.hidden=true;
  }
  function hint(b,lane,turn){
    const box=b.getBoundingClientRect();
    tip.dataset.owner='track';tip.replaceChildren();
    add(tip,'span',[lane.row.title,formatTime(turn.createdAt)].filter(Boolean).join(' · '));
    add(tip,'strong',brief(question(turn),100)||'已保存的回复');
    if(answer(turn))add(tip,'span',brief(answer(turn),150));
    tip.style.setProperty('--route-color',color(lane));tip.hidden=false;
    tip.style.left=cap(box.x+box.width/2-tip.offsetWidth/2,8,innerWidth-tip.offsetWidth-8)+'px';
    tip.style.top=(box.bottom+tip.offsetHeight+14<innerHeight?box.bottom+6:Math.max(8,box.y-tip.offsetHeight-6))+'px';
  }
  function rowFor(lane){
    const {turns,older,newer}=history.page(lane,size);
    // Only a verified Codex turn ID may extend a line. If history is still
    // catching up, use its receipt until the saved turn replaces it by ID.
    const accepted=!newer&&get().board.last.find(j=>j.controller?.thread===lane.id&&j.controller.turn&&
      ['starting','running'].includes(j.status)&&!lane.turns?.some(t=>t.id===j.controller.turn));
    if(accepted)turns.push({id:accepted.controller.turn,user:{text:accepted.input},status:'inProgress',job:accepted});
    const row=add(rows,'div','','track-row');
    row.dataset.thread=lane.id;row.style.setProperty('--track-color',color(lane));
    if(lane.own)row.setAttribute('aria-current','true');
    const title=lane.row.title||'未命名聊天';
    const name=action(row,'track-title',title+' · 看最新回合',()=>{
      if(accepted)options.select(accepted.stage);else if(newer)history.move(lane,size,0);else read(lane,turns.at(-1));
    },'chat');
    add(name,'span',title);name.disabled=!turns.length;
    if(!turns.length&&!older&&!newer){
      if(lane.error){
        const again=button(row,'暂时无法读取 · 重试',()=>history.retry(lane),'track-retry');
        again.title=lane.error;
      }else add(row,'span',lane.pending||!lane.turns?'正在读取回合…':'暂无已保存的回合','track-empty');
      return;
    }
    const left=action(row,'track-step','读取更早的回合',()=>history.move(lane,size,-1),'chevron-left');
    left.disabled=!older||Boolean(lane.pending);left.style.visibility=older?'visible':'hidden';
    const line=add(row,'div','','track-line');
    if(turns.length===1)line.dataset.one='';
    if(!turns.length)add(line,'span','这一页没有对话','track-empty');
    for(const t of turns){
      const b=action(line,'track-turn',[title,formatTime(t.createdAt),brief(question(t)||answer(t),100)].filter(Boolean).join('，'),()=>t.job?options.select(t.job.stage):read(lane,t));
      b.removeAttribute('title');b.dataset.turn=t.id;b.dataset.thread=lane.id;
      const task=get().board.last.find(j=>j.controller?.thread===lane.id&&j.controller.turn===t.id);
      if(task)b.dataset.stage=task.stage;
      b.toggleAttribute('data-busy',t.status==='inProgress'||['starting','running'].includes(task?.status)||
        Boolean(lane.own&&currentSource()?.busy&&t.id===currentSource()?.expected));
      b.toggleAttribute('data-tail',t===turns.at(-1));b.toggleAttribute('data-newest',accepted?t===turns.at(-1):t===lane.turns.at(-1));
      add(b,'span');
      b.onpointerenter=()=>hint(b,lane,t);b.onpointerleave=hideTip;
      b.onfocus=()=>{if(b.matches(':focus-visible'))hint(b,lane,t);};b.onblur=hideTip;
      b.onkeydown=e=>{
        if(e.metaKey||e.altKey||e.ctrlKey)return;
        const target={ArrowLeft:b.previousElementSibling,ArrowRight:b.nextElementSibling,
          Home:line.firstElementChild,End:line.lastElementChild}[e.key];
        if(target){e.preventDefault();target.focus();target.click();}
        if(e.key==='Escape'){hideTip();stage();highlight();preview();}
      };
    }
    const right=action(row,'track-step','查看更新的回合',()=>history.move(lane,size,1),'chevron-right');
    right.disabled=!newer||Boolean(lane.pending);right.style.visibility=newer?'visible':'hidden';
    if(lane.error)button(row,'重试',()=>history.retry(lane),'track-retry').title=lane.error;
    else{
      const text=accepted?'回复中':lane.pending?'读取中…':newer?'回最新':(older?'最近 ':'')+turns.length+' 轮';
      if(newer)button(row,text,()=>history.move(lane,size,0),'track-latest').disabled=Boolean(lane.pending);
      else add(row,'span',text,'track-count');
    }
  }
  function nav(){
    $('route-chat-up').disabled=rows.scrollTop<1;
    $('route-chat-down').disabled=rows.scrollTop+rows.clientHeight>=rows.scrollHeight-1;
  }
  function draw(){
    const c=get();if(!c||!scope)return;
    const n=lanes.length,height=canvas.clientHeight,width=canvas.clientWidth;
    const missing=scope.missing;
    const count=n+(missing?1:0);
    const stageCount=c.board.routes.filter(r=>!c.prefs.hidden.includes(r.id)).length;
    layout=[height,width,stageCount,count].join('/');
    wrap.hidden=!count;
    // Reuse buttons across unchanged desktop polls. Replacing them under the
    // pointer can swallow the click between mouse-down and mouse-up.
    const next=[layout,missing,dark.matches,currentSource()?.busy,
      ...c.board.last.filter(j=>j.controller).map(j=>[j.id,j.status,j.controller.turn].join('/')),...lanes.flatMap(l=>[l,l.row.title,l.turns,l.before,l.end,l.pending,l.error,color(l)])];
    if(!bring&&painted.length===next.length&&next.every((v,i)=>v===painted[i])){
      resizeDots();highlight();preview();return;
    }
    const y=rows.scrollTop;
    const keyboard=rows.contains(document.activeElement)?document.activeElement.dataset:null;
    hideTip();rows.replaceChildren();
    if(!count){painted=next;bring=null;preview();return;}
    const room=Math.max(25,height-Math.min(Math.max(36,stageCount*25+6),height*.63)-3);
    const visible=Math.min(count,Math.max(1,Math.floor(room/26)));
    const pitch=Math.min(count===1?46:38,Math.floor(room/visible));
    wrap.style.setProperty('--track-height',pitch+'px');
    wrap.style.height=(pitch*visible+3)+'px';
    scroll.hidden=visible===count;
    const label=cap(Math.round(width*.26),100,202);
    const free=width-label-122-(scroll.hidden?0:25);
    size=cap(Math.floor(free/24),3,12);
    if(focus){
      const lane=lanes.find(l=>l.id===focus.id);
      if(!lane||!history.reveal(lane,size,focus.turn))focus=null;
    }
    painted=next;
    wrap.style.setProperty('--track-label',label+'px');
    resizeDots();
    wrap.style.setProperty('--track-step',cap(Math.floor(free/size),18,56)+'px');
    for(const item of lanes)rowFor(item);
    if(missing){
      const warning=add(rows,'div','','track-missing');
      add(warning,'span',missing+' 条已选聊天暂时不在本项目中');button(warning,'重新选择',selection.open);
    }
    rows.scrollTop=y;
    const target=[...rows.children].find(row=>row.dataset.thread===bring);
    if(target)rows.scrollTop=cap(rows.scrollTop,target.offsetTop-rows.clientHeight+pitch,target.offsetTop);
    bring=null;
    highlight();preview();nav();
    if(keyboard?.turn)Array.from(rows.querySelectorAll('.track-turn')).find(
      b=>b.dataset.thread===keyboard.thread&&b.dataset.turn===keyboard.turn)?.focus({preventScroll:true});
  }
  $('route-chat-up').onclick=()=>{rows.scrollTop-=rows.clientHeight;};
  $('route-chat-down').onclick=()=>{rows.scrollTop+=rows.clientHeight;};
  rows.addEventListener('scroll',()=>{hideTip();nav();});
  new ResizeObserver(()=>{
    if(!get()||layout.startsWith([canvas.clientHeight,canvas.clientWidth,''].join('/')))return;
    cancelAnimationFrame(frame);frame=requestAnimationFrame(draw);
  }).observe(canvas);
  function resizeDots(){
    const c=get();if(c)wrap.style.setProperty('--track-size',cap(Math.round(11*c.prefs.zoom),9,15)+'px');
  }
  return {sync,clear,stage,currentSource,recipient,suggestion,resumeSource,preview:()=>{highlight();preview();},resizeDots,drop:selection.drop,follow:selection.follow};
}
