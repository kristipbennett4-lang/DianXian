import {$,add,button,explain,adoptionView} from './project-sheets.js';
import {activity,thoughtView} from './project-inbox.js';
import {renderRichText} from './rich-text.js';
import {recentTopics,promptBranch,workForQuote} from './project-insights.js';
import {working,statuses} from './project-layout.js';

const modeNames={execution:'总控并行执行',joint:'总控并行分析',controller:'主控处理',original:'原聊天',followup:'主控分工',single:'独立讨论 · 未发到原聊天',reference:'借鉴',collaborate:'协作',parallel:'并行讨论',wait:'等回复后讨论'};
const jobStates={complete:'已回复',cancelled:'已取消',...statuses,waiting:'等指定回复'};

export function projectDetail({get,actions,select,api,inbox,formatTime,report,settings,historySource,resumeSource}){
  const pane=$('route-detail');
  let epoch=0;
  const note=(el,s)=>add(el,'span',s,'route-label-small');
  const stopping=new Set();
  function progress(root,j){
    const box=root.querySelector('.control-live');
    if(!box)return;
    const active=stopping.has(j.id);
    const flag=box.querySelector('strong'),stop=box.querySelector('button'),tail=box.querySelector('pre');
    const label=active?'正核对停止结果':j.controller?.queued?'已加入原聊天队列 · 等待 Codex 接收':!j.controller?.turn?'正在核对原聊天回执':j.progress?.label||(j.mode==='original'?'原聊天正在回复':'主控处理中');
    if(flag.textContent!==label)flag.textContent=label;
    stop.hidden=active||!j.progress?.canInterrupt;
    const part=j.progress?.text||'';
    if(part!==tail.textContent){
      const follow=tail.scrollHeight-tail.scrollTop<=tail.clientHeight+12;
      tail.textContent=part;tail.hidden=!part;
      if(follow)tail.scrollTop=tail.scrollHeight;
    }
  }
  function liveView(root,c,j){
    const box=add(root,'section','','control-live');
    const row=add(box,'div');
    add(row,'strong');add(row,'span',j.controller?.queued?'原聊天':'过程预览');
    button(row,'停止本轮…',()=>actions.stopControl(c,j,()=>{
      stopping.add(j.id);progress(root,j);
    }),'interrupt');
    const tail=add(box,'pre');tail.tabIndex=0;
    tail.setAttribute('aria-label','正在生成的内容，尚未作为回件保存');
    progress(root,j);
  }
  function updateLive(){
    inbox.updateLive();
    const c=get(),j=c?.latest(c.selected);
    if(!j?.controller||!working(j))return;
    const row=Array.from(pane.querySelectorAll('[data-job]')).find(r=>r.dataset.job===j.id);
    if(row)progress(row,j);
  }
  function jobView(c,body,j){
    const root=add(body,'article','','route-block');root.dataset.job=j.id;
    const head=add(root,'div','','route-open');
    note(head,j.mode==='original'?'原聊天 · '+j.controller.title:j.controller&&working(j)?'项目主控':modeNames[j.mode]||'讨论');
    explain(head,[j.thought?activity(j):j.mode==='followup'&&j.status==='waiting'?'待发送 · 前一点回件后继续':j.controller&&working(j)?'':jobStates[j.status],j.model,formatTime(j.finished||j.started)].filter(Boolean).join(' · '));
    if(j.controller){
      button(head,j.mode==='original'?(j.controller.message?'定位原话':'查看聊天'):j.controller.message?'定位主控原话':'打开主控聊天',()=>actions.openOriginal(j.controller),'controller');
      if(j.error&&working(j))explain(root,j.error);
    }
    if(j.execution&&working(j)&&j.execution.step!=='正在写回')button(head,'停止这项',()=>actions.cancel(j),'cancel');
    else if(['joint','routing'].includes(j.mode)&&working(j))button(head,j.peers?.length?'取消本组':'停止本题',()=>actions.cancel(j),'cancel');
    else if(['queued','waiting'].includes(j.status))button(head,'取消等待',()=>actions.cancel(j),'cancel');
    const peers=j.mode==='parallel'?Object.keys(j.related||{}):j.peers;
    if(peers?.length){
      const origin=add(root,'div','','route-note');
      explain(origin,['original','followup','joint','execution'].includes(j.mode)?'同次分工':j.mode==='reference'?'借鉴了':j.mode==='parallel'?'同一批讨论':j.mode==='wait'?(j.status==='waiting'?'等这一点的回复':'指定的回复'):'一起协作');
      for(const peer of peers)button(origin,c.label(peer),()=>select(peer,j.related?.[peer]),'peer');
    }
    add(root,'p',j.input,'route-text');
    thoughtView(root,j);
    if(j.controller&&working(j))liveView(root,c,j);
    else if(stopping.has(j.id))stopping.delete(j.id);
    if(j.reply){
      const reply=add(root,'div','','route-reply rich-text');
      renderRichText(reply,j.reply);
      const tools=add(root,'div','','route-note');
      button(tools,'从这里分出…',()=>actions.branch({job:j}),'split');
      button(tools,'记为决定',()=>actions.decision(j.reply),'decision');
      if(c.p.route!=='main'&&!c.board.merges.some(m=>m.job===j.id))
        button(tools,'手动记录汇入…',()=>actions.merge(j),'merge');
      if(j.error)explain(root,j.error);
    }else if(!working(j)){
      if(j.error)explain(root,j.error);
      button(root,'把原问题放回草稿',()=>actions.addToDraft(c,j.input),'reuse');
    }
    if(j.controller?.turn&&!working(j))workForQuote(root,j.controller,api);
    return root;
  }
  function render(reset=false,anchor=''){
    const c=get();if(!c)return;
    const {board,p}=c,round=++epoch,route=c.lane(p);
    const oldY=pane.scrollTop,wasOpen=new Set([...pane.querySelectorAll('details[open]')].map(d=>d.dataset.section));
    pane.replaceChildren();
    pane.style.setProperty('--route-color',c.color(p));
    const visible=!anchor&&inbox.render(pane,c);
    const card=add(pane,'section');
    const stages=board.points.filter(q=>q.route===p.route);
    const index=stages.indexOf(p),previous=stages[index-1]?.id||route.parent,next=stages[index+1];
    const merges=board.merges.filter(m=>m.from===p.id||m.to===p.id).reverse();
    const children=board.routes.filter(r=>r.parent===p.id);
    add(card,'h2',p.goal);
    if(p.issue)add(card,'p',p.issue,'route-issue');
    const fresh=p.status==='open'&&board.points.length===1&&!board.merges.length&&p.id==='root'&&!p.issue&&!p.refs.length&&!p.decisions.length&&!children.length&&!c.latest(p.id)&&p.goal===board.title;
    if(fresh){
      add(card,'p','先和主控定下想做成什么。遇到能单独推进的事，再从这里开分支。','route-intro');
      const start=add(card,'div','','route-fresh');
      if(!board.controller)resumeButton(start);
      button(start,'写下主线目标',()=>actions.edit(),'set-goal');
      button(start,'从已有聊天找原话',()=>actions.sources(),'source');
    }
    if(previous||next||children.length){
      const trail=add(card,'div','','route-note');
      if(previous)button(trail,(index?'上一阶段 · ':'分自 · ')+c.label(previous),()=>select(previous,index?'':route.originJob),'origin');
      if(next)button(trail,'下一阶段 · '+next.goal,()=>select(next.id),'next');
      if(children.length){
        explain(trail,'从这里分出');
        for(const r of children.slice(0,6)){
          const first=board.points.find(q=>q.route===r.id),link=button(trail,r.title,()=>select(first.id),'child');
          link.style.color=c.color(first);
        }
        if(children.length>6)button(trail,'查看全部 '+children.length+' 条',actions.list);
      }
    }
    function section(key,caption){
      const details=add(pane,'details');details.dataset.section=key;
      add(details,'summary',caption);details.open=!reset&&wasOpen.has(key);
      return details;
    }
    function showDecision(parent,d){
      const row=add(parent,'div','','route-text');
      note(row,'已决定');row.append(document.createTextNode(d.text));row.title=formatTime(d.at);
    }
    if(p.decisions.length){
      showDecision(card,p.decisions.at(-1));
      if(p.decisions.length>1){
        const all=section('decisions','更早的决定 · '+(p.decisions.length-1));
        for(const d of p.decisions.slice(0,-1).reverse())showDecision(all,d);
      }
    }
    if(p.refs.length){
      const recent=p.refs.at(-1);
      if(!c.latest(p.id)&&p.refs.length===1&&recent.thread===board.controller?.thread){
        const blurb=add(card,'section','','control-anchor');
        note(blurb,'上次聊到 · '+recent.title);
        const cut=(s,n)=>Array.from(s||'').length>n?Array.from(s).slice(0,n).join('')+'…':s;
        add(blurb,'p',cut(recent.user,160),'route-text');
        add(blurb,'p',cut(recent.assistant,260),'route-text');
      }
      const sources=section('references','看当时怎么说的 · '+p.refs.length);
      for(const r of p.refs.slice().reverse()){
        const row=add(sources,'article','','route-block');
        const top=add(row,'div','','route-note');
        note(top,r.title);
        if(r.message)button(top,'定位原话',()=>actions.sourceJump(r),'locate');
        button(top,'解除关联…',()=>actions.detach(r),'detach');
        if(r.user)add(row,'p',r.user,'route-text');
        if(r.assistant){const reply=add(row,'div','','route-reply rich-text');renderRichText(reply,r.assistant);}
        workForQuote(row,r,api);
      }
    }
    function showMerge(parent,m){
      const row=add(parent,'section','','adoption-row');row.dataset.adopted=m.id;
      button(row,[m.to===p.id?m.name+' 已汇入':'已汇入 · '+m.target,m.version].filter(Boolean).join(' · '),
        ()=>actions.adoption(m.id),'details');
      if(m.to===p.id)adoptionView(row,m);
    }
    if(merges.length){
      for(const m of merges.slice(0,2))showMerge(pane,m);
      if(merges.length>2){
        const all=section('merges','更早的汇入 · '+(merges.length-2));
        for(const m of merges.slice(2))showMerge(all,m);
      }
    }
    const latest=c.latest(p.id);
    if(p.route==='main'&&p===c.head('main')&&!latest){
      const history=add(pane,'section','','route-history');
      recentTopics(history,c,historySource(),settings,actions,select);
    }
    const prompt=add(pane,'div');
    if(latest){
      const same=visible&&visible.some(x=>x.id===latest.id);
      jobView(c,same?section('latest-'+latest.id,'本阶段最近一项 · 记录和操作'):pane,latest);
    }
    if(!fresh&&!latest&&!p.issue&&!merges.length&&!p.decisions.length&&!p.refs.length){
      const tools=add(card,'div','','route-note');
      button(tools,'补充目标和问题',()=>actions.edit(),'set-goal');
      button(tools,'关联聊天原话',()=>actions.sources(),'source');
    }
    pane.scrollTop=reset?0:oldY;
    if(!latest)return;
    const log=add(pane,'div'),more=button(pane,'查看更早的讨论',()=>loadPage(),'older');
    let before=latest.cursor,fetching=false;
    more.hidden=true;
    const valid=()=>round===epoch&&get()?.p.id===p.id&&get()?.board.project===board.project;
    async function loadPage(initial=false){
      if(fetching||!before||!valid())return;
      fetching=true;more.disabled=true;
      try{
        const data=await api('project-points',{project:board.project,point:p.id,before});
        if(!valid())return;
        if(!data.items.length){more.hidden=true;return;}
        if(initial&&!anchor){
          promptBranch(prompt,c,settings,actions,[latest,...data.items]);
          more.hidden=false;
          more.textContent='查看更早的讨论';
          return;
        }
        for(const j of data.items)jobView(c,log,j);
        before=data.more;more.hidden=!before;
      }catch(e){if(valid()){more.hidden=false;report(e.message,true);}}
      finally{fetching=false;more.disabled=false;}
    }
    if(anchor){
      (async()=>{
        while(valid()){
          const match=Array.from(pane.querySelectorAll('[data-job]')).find(row=>row.dataset.job===anchor);
          if(match){match.scrollIntoView({block:'nearest'});match.dataset.highlight='';break;}
          if(!before)break;
          const prior=before;await loadPage();if(before===prior)break;
        }
      })();
    }else loadPage(true);
  }
  function resumeButton(start){
    const source=resumeSource();
    let b=start.querySelector('[data-action=resume]');
    if(!b){
      b=button(start,'从当前聊天继续',()=>actions.resume(resumeSource()),'resume');
      start.prepend(b);
    }
    b.hidden=!source?.turns?.some(t=>(!source.resumeTurn||t.id===source.resumeTurn)&&t.user?.id&&t.user?.text&&t.assistant?.text&&(!t.status||t.status==='completed'));
    b.textContent=source?.resumeTurn?'从这一轮继续':'从当前聊天继续';
    b.title=source?'接上「'+source.title+'」里的对话':'';
  }
  function resumeChanged(){
    const c=get(),start=pane.querySelector('.route-fresh');
    if(start&&c&&!c.board.controller)resumeButton(start);
  }
  function historyChanged(){
    inbox.historyChanged();
    const node=pane.querySelector('.route-history'),c=get();
    resumeChanged();
    if(node&&c)recentTopics(node,c,historySource(),settings,actions,select);
  }
  return {render,historyChanged,resumeChanged,updateLive};
}
