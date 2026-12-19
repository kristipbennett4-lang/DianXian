import {projectInbox,shortTitle,activity,analysisSettings} from './project-inbox.js';
import {executionSettings} from './project-execution.js';
import {projectControl} from './project-control.js';
import {projectGraph} from './project-graph.js';
import {projectActions} from './project-actions.js';
import {projectDetail} from './project-detail.js';
import {projectChats} from './project-chats.js';
import {statuses,statusFor,effectOf,routingHint,working} from './project-layout.js';
import {$,add,button,preview,explain,sheetManager} from './project-sheets.js';
import {lineColor} from './line-colors.js';

const dark=matchMedia('(prefers-color-scheme: dark)');
const makeKey=(project,point)=>JSON.stringify(['project:'+project,point]);
const effectiveMode=(c,s)=>effectOf(s,c.slots,c.selected);
const canWait=j=>['queued','starting','running'].includes(j?.status);
function layoutState(board,raw){
  const byId=new Map(board.points.map(p=>[p.id,p]));
  const active=p=>byId.has(p);
  const getId=s=>active(s)?s:null;
  const slots=[getId(raw?.slots?.[0]),getId(raw?.slots?.[1])];
  if(slots[1]===slots[0])slots[1]=null;
  return {selected:getId(raw?.selected)||board.points.filter(p=>p.route==='main').at(-1).id,slots,
    seen:{...raw?.seen},ignored:Array.isArray(raw?.ignored)?raw.ignored.slice(-100):[],hidden:Array.isArray(raw?.hidden)?raw.hidden.filter(id=>id!=='main'):[],
    clean:raw?.clean!==false,zoom:Number(raw?.zoom)||1,x:Number(raw?.x)||0,y:Number(raw?.y)||0};
}
function context(board,prefs){
  const {points,routes}=board;
  const stages=new Map(points.map(p=>[p.id,p])),lanes=new Map(routes.map(r=>[r.id,r]));
  const results=new Map(board.last.map(j=>[j.stage,j])),heads=new Map();
  for(const p of points)heads.set(p.route,p);
  const selected=stages.has(prefs.selected)?prefs.selected:heads.get('main').id;
  const p=stages.get(selected);
  const lane=q=>lanes.get(q.route),latest=id=>results.get(id);
  const active=id=>(board.inbox||[]).filter(j=>j.stage===id&&working(j));
  const status=q=>statusFor(q,active(q.id).find(j=>j.status==='running')||active(q.id)[0]||latest(q.id),prefs.seen[q.id]);
  const label=id=>{
    const q=stages.get(id);if(!q)return '';
    const name=lane(q).title;return q.goal===name?name:name+' · '+q.goal;
  };
  const ancestors=q=>{
    const result=[];
    while(q){result.push(q.route);q=stages.get(lane(q).parent);}
    return result;
  };
  return {board,prefs,p,selected,slots:[...prefs.slots],lane,latest,active,status,label,ancestors,
    color:q=>lineColor(routes.indexOf(lane(q)),dark.matches),head:key=>heads.get(key),stage:id=>stages.get(id)};
}

export function projectBoard({state,settings,engineOptions,attachments,api,persist,showDraft,changeMode,chooseProject,openThread,jumpToMessage,nonce,formatTime,trackDraft,notice,historySource,refreshOriginal,canOrganize}){
  const draft=$('draft'),send=$('send'),mode=$('route-mode'),picker=$('model'),dialog=sheetManager();
  const placeholder=draft.placeholder;
  let ctx=null,serial=0,read=0,load=null,opening=null,timer=null,saving=false,unconfirmed=null;
  let discussed=false,recognizing=null,writerHint=null,checking=false;
  const hub=()=>Boolean(state.catalogCapabilities?.parallelOriginal);
  const currentThread=()=>state.active?.source==='codex'?state.active.id:'';
  const replies=new Map();
  const pending=settings.projectPending||{};
  const replyKey=c=>JSON.stringify([c.board.project,currentThread(),c.selected]);
  const replying=c=>replies.get(replyKey(c));
  const automatic=c=>!replying(c)&&mode.value==='original'&&c.slots.every(Boolean)&&c.slots.includes(c.selected);
  const nativeMode=()=>['original','focused'].includes(mode.value);
  window.projectCloseStatus=async()=>{
    if(saving)return 'project';
    if(!discussed)return 'saved';
    try{
      const answer=await api('project-points',{pending:'1'});
      return saving?'project':answer.pending?'project-busy':'saved';
    }catch{return 'project-busy';}
  };
  const enabled=(id=state.project)=>Boolean(!state.newDraft&&state.catalogCapabilities?.projectPoints&&
    state.projects.some(p=>p.id===id&&p.source==='codex'&&!p.unassigned));
  const present=id=>state.mode==='project'&&state.project===id;
  const get=()=>ctx&&present(ctx.board.project)?ctx:null;
  // A reply is a separate composer. Leaving it must reveal the previous
  // stage draft, including files, even if another answer arrived meanwhile.
  const questionKey=(c,thread,question)=>JSON.stringify(['project:'+c.board.project,c.selected,thread,question]);
  const pointKey=c=>makeKey(c.board.project,c.selected);
  const composeKey=c=>replying(c)?questionKey(c,currentThread(),replying(c).id):pointKey(c);
  const draftKey=()=>get()?composeKey(ctx):'';
  const hasDraft=key=>Boolean(settings.drafts[key]||settings.draftAttachments?.[key]?.length);
  function enterReply(c,j){
    if(saving||!c||c.board.inboxThread!==currentThread()||chats.recipient()?.thread!==currentThread()||
       !c.stage(j.stage)||c.stage(j.stage).status==='done'||['cancelled','interrupted','failed'].includes(j.status))return false;
    replies.set(replyKey(c),{id:j.id,stage:j.stage,input:j.input});
    mode.value='original';showDraft();draft.focus();return true;
  }
  function draftLocation(){
    const c=get();return c?{project:c.board.project,projectTitle:c.board.title,title:c.label(c.selected)+(replying(c)?' · 追问 '+shortTitle(replying(c).input):''),source:'project'}:null;
  }
  const graph=projectGraph({get,select,slot,adoption:id=>actions.adoption(id),changed});
  const control=projectControl({get,api,dialog,state,settings,model,save,select,clearDraft,openOriginal,openPoint,notice,list:()=>actions.list()});
  const actions=projectActions({get,control,sharedBatch,dialog,save,select,changed,slot,api,active:()=>state.active,
    clearDraft,handoff,sourceJump,model,addToDraft});
  const inbox=projectInbox({get,source:()=>chats.recipient(),open:openOriginal,
    cancel:j=>actions.cancel(j),restore:restoreQuestion,reply:j=>enterReply(get(),j),share:shareResult,
    hasDraft:(c,j)=>hasDraft(questionKey(c,currentThread(),j.id))});
  const detail=projectDetail({get,actions,select,api,inbox,formatTime,report,historySource:()=>chats.currentSource(),
    resumeSource:()=>chats.resumeSource(),settings,changed});
  const chats=projectChats({get,api,state,settings,dialog,actions,formatTime,persist,report,historySource,
    canOrganize,updateComposer,select,detailChanged:detail.historyChanged,resumeChanged:detail.resumeChanged});
  function report(message='',error=false){
    const el=$('route-notice');el.textContent=message;el.title=message;el.toggleAttribute('data-error',error);
  }
  function remember(c){
    (settings.projectViews||={})[c.board.project]=c.prefs;
    persist();
  }
  function changed(redraw=false){
    const c=get();if(!c)return;
    remember(c);
    if(redraw){ctx=context(c.board,c.prefs);paint(true);}
    else chats.resizeDots();
  }
  function reveal(c,id){
    const path=c.ancestors(c.stage(id));
    c.prefs.hidden=c.prefs.hidden.filter(r=>!path.includes(r));c.prefs.selected=id;
  }
  function seen(c){
    const j=c.latest(c.selected);
    if(!j||working(j)||j.id===c.prefs.seen[c.selected])return false;
    c.prefs.seen[c.selected]=j.id;return true;
  }
  function sidebarBindings(){
    const c=get(),links=new Map();
    if(c)for(const p of c.board.points)for(const r of p.refs){
      if(!links.has(r.thread))links.set(r.thread,new Set());
      links.get(r.thread).add(p);
    }
    for(const row of document.querySelectorAll('#sidebar-scroll [data-map-thread]')){
      const found=links.get(row.dataset.mapThread);
      if(!found?.size||row.dataset.mapProject!==c.board.project){
        if(row.dataset.boundPoint){delete row.dataset.boundPoint;row.style.removeProperty('--route-color');}
        continue;
      }
      const picks=[...found],item=picks.find(q=>q.id===c.selected)||picks.at(-1);
      row.dataset.boundPoint=String(picks.length);row.style.setProperty('--route-color',c.color(item));
    }
  }
  new MutationObserver(()=>{if(get())sidebarBindings();}).observe($('sidebar-scroll'),{childList:true,subtree:true});
  async function followThread(thread){
    if(state.mode!=='project'){chats.follow(state.project,thread);return;}
    const c=await sync();
    if(!c||get()!==c||thread!==state.active?.id)return;
    if(hub()&&c.board.inboxThread!==thread)refresh();
    if(!canOrganize(state.active)){returnToChat();return;}
    chats.follow(c.board.project,thread);
    const points=c.board.points.filter(p=>p.refs.some(r=>r.thread===thread));
    if(!points.length)return;
    if(points.length===1){select(points[0].id);return;}
    dialog.open('这条聊天关联了几个阶段','','请选择你要接着处理的阶段。',null,(box,ui)=>{
      for(const p of points){
        const row=add(box,'div','','route-row');
        const link=button(row,c.label(p.id),()=>{ui.close();select(p.id);},'linked');
        link.classList.add('route-select');link.style.color=c.color(p);
      }
      button(box,'打开原聊天',()=>{ui.close();returnToChat();},'chat');
    });
  }
  function paint(follow=false,reset=false,anchor='',detailChanged=true,graphChanged=true){
    const c=get();if(!c)return;
    const {board,p,selected}=c,route=c.lane(p),busy=c.active(selected);
    const running=busy.length>0||working(c.latest(selected));
    const last=c.head(p.route).id===p.id;
    if(seen(c))remember(c);
    control.track(board,c.prefs);
    const branchCount=board.routes.length-1;
    $('route-total').textContent=branchCount?branchCount+' 分支':'';
    $('route-names').setAttribute('aria-pressed',String(!c.prefs.clean));
    $('route-names').textContent=c.prefs.clean?'显示线名':'隐藏线名';
    $('route-path').textContent=p.route==='main'?'':route.title;
    $('route-path').title=c.label(selected);
    $('route-path').style.setProperty('--route-color',c.color(p));
    $('route-home').title='回到主线 · '+c.head('main').goal;
    const s=c.status(p);
    $('route-status').textContent=busy.length>1&&busy.some(j=>j.execution)?busy.length+' 项处理中':
      busy.length&&!working(c.latest(selected))?activity(busy[0]):c.latest(selected)?.thought&&running?activity(c.latest(selected)):c.latest(selected)?.controller?.queued?'原聊天已排队':running&&c.latest(selected)?.mode==='original'?'原聊天回复中':s==='running'&&c.latest(selected)?.controller?'主控处理中':statuses[s];
    $('route-status').dataset.state=s;
    $('route-status').disabled=!last||running;
    $('route-status').title=running?'正在处理本阶段':last?'更新阶段状态':'这是已结束的阶段';
    $('route-merge').hidden=p.route==='main';$('route-merge').disabled=running;
    $('route-advance').hidden=!last;$('route-advance').disabled=running;
    if(!$('route-notice').hasAttribute('data-error')){
      const queued=board.last.filter(j=>j.mode==='followup'&&j.status==='waiting').length;
      const waiting=board.last.filter(j=>j.stage!==selected&&working(j)&&j.mode!=='followup').length;
      const fresh=board.points.filter(q=>c.status(q)==='unread').length;
      report([waiting&&'另有 '+waiting+' 个点处理中',queued&&queued+' 个点待发送',fresh&&fresh+' 个新回复'].filter(Boolean).join(' · '));
    }
    sidebarBindings();paintSlots(c);
    chats.sync();
    if(graphChanged)graph.render(follow);
    if(detailChanged)detail.render(reset,anchor);
    else detail.updateLive();
    chats.preview();
    showDraft();
  }
  function select(id,anchor=''){
    const c=get();if(!c||!c.stage(id))return;
    chats.stage();
    reveal(c,id);
    ctx=context(c.board,c.prefs);
    mode.value='original';mode.removeAttribute('data-manual');
    report();paint(true,true,anchor);
    remember(ctx);
  }
  function slot(id,i){
    const c=get();if(!c||![0,1].includes(i)||id&&!c.stage(id))return;
    if(id&&c.prefs.slots[1-i]===id)c.prefs.slots[1-i]=c.prefs.slots[i];
    c.prefs.slots[i]=id||null;
    mode.value='original';mode.removeAttribute('data-manual');
    ctx=context(c.board,c.prefs);remember(ctx);paint(false,false,'',false);
    report(id?(i?'右槽 · ':'左槽 · ')+c.label(id):'已移出槽位');
  }
  function paintSlots(c){
    const wrap=$('route-slots');wrap.replaceChildren();
    c.slots.forEach((id,i)=>{
      const item=add(wrap,'div','','route-pocket'),side=i?'右槽':'左槽';
      const b=button(item,'',()=>id?select(id):actions.pocket(i));
      b.className='route-slot';b.dataset.index=String(i);
      b.title=side+' · '+(id?c.label(id):'拖入或选择阶段');
      b.setAttribute('aria-label',b.title);
      b.setAttribute('aria-pressed',String(c.selected===id));
      add(b,'span',String(i+1));
      if(!id)return;
      b.dataset.filled='';b.style.setProperty('--route-color',c.color(c.stage(id)));
      const j=c.active(id)[0]||c.latest(id);
      if(j&&(j.mode==='execution'||j.mode==='followup'||j.mode==='original'||j.mode==='joint'||j.mode==='routing')){
        const status=j.thought?activity(j):({waiting:'待发送',starting:j.controller?.queued?'已排队':'提交中',running:'处理中',complete:'已回复',
                       failed:'未完成',interrupted:'已中断',cancelled:'已取消'})[j.status];
        if(status){
          b.dataset.jobState=j.status;
          b.title+=' · '+status;b.setAttribute('aria-label',b.title);
          if(j.peers.length)add(item,'small',status,'route-slot-state');
        }
      }
      const clear=button(item,'×',()=>slot(null,i));clear.className='route-clear';
      clear.title='从'+side+'移出';clear.setAttribute('aria-label',clear.title);
    });
  }
  function poll(){
    clearTimeout(timer);
    const c=get();if(!c||!c.board.activity&&!c.board.last.some(working)&&!c.board.inbox?.some(working))return;
    timer=setTimeout(()=>refresh(),document.hidden?2800:950);
  }
  async function refresh(prefer=null,initial=false){
    const id=state.project,n=++read,session=serial;
    const valid=()=>present(id)&&serial===session&&read===n;
    clearTimeout(timer);
    try{
      const thread=hub()&&currentThread();
      const board=await api('project-points',{project:id,...(thread?{inbox:thread}:{})});
      if(!valid()||board.project!==id)return;
      reconcileQuestions(board);
      const prior=get();
      if(!prior){
        const prefs=layoutState(board,settings.projectViews?.[id]);ctx=context(board,prefs);
        reveal(ctx,prefs.selected);
      }else ctx=context(board,prior.prefs);
      const before=ctx.selected;
      if(prefer&&ctx.stage(prefer)){reveal(ctx,prefer);ctx=context(board,ctx.prefs);}
      const j=ctx.latest(ctx.selected),previous=prior?.latest(ctx.selected);
      const stamp=b=>JSON.stringify([b.inboxThread,b.inbox?.map(x=>[x.id,x.status,x.mode,x.thought?.began,x.thought?.ended,x.controller?.queued,x.error,x.execution?.step,x.execution?.calls,x.execution?.returned,x.execution?.failures])]);
      const updated=!prior||before!==ctx.selected||prior.board.revision!==board.revision||stamp(board)!==stamp(prior.board)||
        j?.id!==previous?.id||j?.status!==previous?.status||j?.error!==previous?.error||j?.controller?.queued!==previous?.controller?.queued||board.activity!==prior.board.activity;
      if(prior&&board.inbox?.some(x=>x.controller?.turn&&!prior.board.inbox?.some(y=>y.id===x.id&&y.controller?.turn)))refreshOriginal(board.inboxThread);
      if(prior)for(const item of board.last){
        const was=prior.latest(item.stage);
        if(item.controller&&item.controller.thread===state.active?.id&&(item.id!==was?.id||item.status!==was.status))
          refreshOriginal(item.controller.thread);
      }
      if(initial||!prior){report();mode.value='original';mode.removeAttribute('data-manual');}
      if(before!==ctx.selected){mode.value='original';mode.removeAttribute('data-manual');}
      // A progress-only poll must not recreate the dots and restart their rings.
      const graphChanged=initial||prefer||updated||board.last.length!==prior.board.last.length||board.last.some(item=>{
        const was=prior.latest(item.stage);
        return item.id!==was?.id||item.status!==was.status;
      });
      paint(Boolean(prefer),initial||!prior||before!==ctx.selected,'',updated,graphChanged);
      if(initial||!prior)graph.restore();
      if(prefer)remember(ctx);
      poll();return ctx;
    }catch(e){
      if(valid()){
        report(e.message,true);
        if(!get()){
          const pane=$('route-detail');pane.replaceChildren();
          add(pane,'h2','暂时无法读取这个项目');add(pane,'p',e.message,'route-issue');
          button(pane,'重新读取',()=>sync(true));
        }else poll();
      }
    }
  }
  function leave(){
    writerHint=null;inbox.reset();
    $('question-reply').hidden=true;
    if(ctx)control.track(ctx.board,ctx.prefs);
    serial++;read++;clearTimeout(timer);dialog.dismiss();graph.hide();ctx=null;opening=null;load=null;sidebarBindings();
    chats.clear();
    $('original').title='打开原聊天';
    draft.placeholder=placeholder;draft.disabled=!state.active&&!state.newDraft;
    for(const o of picker.options)o.hidden=o.disabled=false;
    $('route-world').replaceChildren();$('route-detail').replaceChildren();$('route-slots').replaceChildren();
    $('route-world').removeAttribute('style');
    $('route-target').replaceChildren();
    $('route-path').textContent=$('route-total').textContent='';
    $('route-status').textContent='';$('route-merge').hidden=true;
    $('route-notice').removeAttribute('data-error');report();
  }
  function sync(force=false){
    if(state.mode!=='project')return;
    if(!enabled()){changeMode('chat');return;}
    if(!force&&get())return Promise.resolve(ctx);
    if(!force&&opening===state.project)return load;
    leave();opening=state.project;report('读取项目…');showDraft();
    const guard=serial;
    load=refresh(null,true).finally(()=>{if(serial===guard)opening=null;});return load;
  }
  function clearDraft(c,value,key=composeKey(c)){
    if(!value||settings.drafts[key]!==value)return;
    delete settings.drafts[key];trackDraft(key);persist();
    if(draftKey()===key)showDraft();
  }
  function copyBack(key,record){
    const files=settings.draftAttachments||={};
    if(settings.drafts[key]&&settings.drafts[key]!==record.text||files[key]?.length)return false;
    if(record.text)settings.drafts[key]=record.text;
    if(record.files?.length)files[key]=record.files;
    trackDraft(key);return true;
  }
  function restoreQuestion(j){
    const c=get();if(!c)return;
    const id=j.mode==='routing'?j.batch:j.thought?.lead||j.id, record=pending[id];
    if(record&&record.thread===chats.recipient()?.thread){
      if(!copyBack(draftKey(),record)){report('当前有其他草稿，请先保留它再恢复原稿。',true);return;}
      delete pending[id];persist();showDraft();
    }else if(j.files?.length){
      if(!copyBack(draftKey(),{text:j.input,files:j.files})){report('当前有其他草稿，请先保留它再恢复附件。',true);return;}
      persist();showDraft();
    }else addToDraft(c,j.input);
    draft.focus();
  }
  function reconcileQuestions(board){
    for(const row of board.inbox||[]){
      const reserved=pending[row.batch];
      if(reserved&&row.mode!=='routing'&&row.mode!=='followup'&&reserved.project===board.project&&reserved.thread===board.inboxThread){
        delete pending[row.batch];pending[row.thought?.lead||row.id]=reserved;persist();
      }
      const id=row.mode==='routing'?row.batch:row.id,record=pending[id];
      if(!record||record.thread!==board.inboxThread||record.project!==board.project)continue;
      if(row.execution||row.controller?.turn||row.controller?.queued){delete pending[id];persist();}
      else if(!working(row)&&copyBack(record.key,record)){
        delete pending[id];persist();
      }
    }
  }
  function receipt(c,body,result){
    if(!result.accepted&&!result.parallel)return;
    const key=body.replyTo?questionKey(c,body.thread,body.replyTo):pointKey(c),files=body.attachments||[];
    if(result.parallel&&!result.accepted&&(!body.execute||result.routing)){
      // The server has durably recorded this question. Keep a separate,
      // recoverable copy up to a confirmed original-chat or queue receipt.
      settings.projectPending=pending;
      pending[result.batch||result.jobs[0]]={key,project:c.board.project,thread:body.thread,text:body.text,
        files:(settings.draftAttachments?.[key]||[]).filter(x=>files.includes(x.id))};
      persist();
    }
    if(settings.drafts[key]===body.text||!body.text){
      attachments.consume(key,files);clearDraft(c,body.text,key);
    }
    if(body.replyTo&&!hasDraft(key)&&body.thread===currentThread()&&replying(c)?.id===body.replyTo){
      replies.delete(replyKey(c));
      if(present(c.board.project)&&get()?.selected===c.selected)showDraft();
    }
    if(present(c.board.project)&&body.thread===currentThread())inbox.focus('');
  }
  function sharedBatch(c){
    const source=chats.recipient();
    if(!hub()||!source?.expected||!nativeMode()||!selection.parallel)return null;
    const {id,options}=selection;
    return {title:source.title,execution:!!options.execute,submit:items=>{
      if(chats.recipient()?.thread!==source.thread||chats.recipient()?.expected!==source.expected||
          get()?.board.project!==c.board.project||get()?.selected!==c.selected||selection.id!==id||JSON.stringify(options)!==JSON.stringify(selection.options))
        throw Error('聊天或阶段已更新，请核对后发送。');
      return save(c,{action:'original',parallel:true,items,model:id,...options,point:c.selected,
        thread:source.thread,expected:source.expected,text:items.map((x,i)=>(i+1)+'．'+x.text.trim()).join('\n\n')});
    }};
  }
  function unchanged(c,body){
    if(body.items)return true;
    if(draft.value!==body.text)return false;
    if(body.action!=='original')return true;
    return JSON.stringify(attachments.ids(draftKey()))===JSON.stringify(body.attachments||[])&&
      JSON.stringify(automatic(c)?c.slots:null)===JSON.stringify(body.slots||null)&&
      (!body.replyTo||replying(c)?.id===body.replyTo);
  }
  function addToDraft(c,value){
    if(!get()||draftKey()!==composeKey(c))return;
    if(draft.value===value){draft.focus();return;}
    draft.value=[draft.value,value].filter(Boolean).join('\n\n');
    draft.dispatchEvent(new Event('input',{bubbles:true}));draft.focus();
  }
  function shareResult(j){
    const c=get(),thread=state.active;
    if(!c||!thread||thread.id!==j.thought?.thread||c.board.inboxThread!==thread.id)return;
    const x=j.execution;
    const summary=['点线总控 · '+c.label(j.stage),'已处理的任务　'+j.input,
      x.appliedCount?'已写回　'+x.applied.join('、'):x.calls?'工具回件　'+x.returned+' 次':'仅文字回复',
      '以下是分支回件，仅供参考，请勿重复执行。',j.reply].filter(Boolean).join('\n').slice(0,9500);
    dialog.open('带回原聊天','加入原聊天草稿','只带这项的文字和文件名，保留原草稿。核对后由你发送。',()=>{
      if(state.active?.id!==thread.id||get()?.board.project!==c.board.project)throw Error('聊天已变，请核对后重试。');
      return handoff(c,thread,summary);
    },box=>{add(box,'strong',thread.title);preview(box,summary);});
  }
  function returnToChat(){
    changeMode('chat');settings.desktopMode='chat';settings.projectViewVersion=1;persist();
  }
  async function handoff(c,thread,text){
    const value=text.trim();if(!value||!get()||c.board.project!==state.project)throw Error('请核对项目和要交给聊天的内容。');
    const key=JSON.stringify([thread.id,'']),existing=settings.drafts[key]||'';
    if(existing.length+value.length+(existing?2:0)>12000)throw Error('追加后超过 12000 字，请精简内容。原草稿没有变动。');
    const prior=settings.draftLocations?.[key];
    settings.drafts[key]=[existing,value].filter(Boolean).join('\n\n');
    (settings.draftLocations||={})[key]={project:c.board.project,projectTitle:c.board.title,thread:thread.id,
      title:thread.title,source:thread.source,modified:Date.now()};
    if(!await persist()){
      if(existing)settings.drafts[key]=existing;else delete settings.drafts[key];
      if(prior)settings.draftLocations[key]=prior;else delete settings.draftLocations[key];
      throw Error('未能保存到聊天草稿，原草稿已保留。');
    }
    return async()=>{
      if(!present(c.board.project))return;
      returnToChat();await openThread(c.board.project,thread);
      if(state.active?.id!==thread.id||state.mode!=='chat')return;
      showDraft();draft.focus();notice('已追加到聊天草稿，尚未发送。');
    };
  }
  async function openOriginal(r){
    const c=get();if(!c)return;
    if(r.message&&r.turn){sourceJump(r);return;}
    try{
      const data=await api('threads',{project:c.board.project});
      if(!get()||c.board.project!==state.project)return;
      const thread=data.threads?.find(t=>t.id===r.thread&&!t.executionOnly&&t.source==='codex');
      if(!thread)throw Error('请刷新项目并重新核对主控聊天。');
      returnToChat();await openThread(c.board.project,thread);
    }catch(e){notice(e.message);report(e.message,true);}
  }
  function sourceJump(r){
    const c=get();if(!c||!r.message)return;
    returnToChat();
    jumpToMessage(r.message,r.thread,r.title,r.project||c.board.project,'codex',null,r.turn).catch(e=>notice(e.message));
  }
  async function openPoint(id,point,fromDraft=null){
    if(!enabled(id))throw Error('请先在本机项目里打开这段讨论。');
    if(id!==state.project)await chooseProject(id);
    if(state.project!==id)throw Error('项目已经切换，未改变当前阶段。');
    changeMode('project');
    const c=await sync();
    if(!c||!present(id))throw Error('暂时不能打开项目点线。');
    if(point){
      if(!c.stage(point))throw Error('没有找到原阶段，草稿仍保留。');
      select(point);
      if(fromDraft){
        const next=get();
        if(fromDraft.question){
          const job=next?.board.inbox?.find(j=>j.id===fromDraft.question);
          if(!job||fromDraft.recipient!==currentThread()||!enterReply(next,job))
            throw Error('暂时无法核对原问题，追问草稿已保留，可从列表复制。');
          inbox.focus(job.id);detail.render(true);
        }else if(next){replies.delete(replyKey(next));showDraft();}
      }
    }
    return get();
  }
  async function fromChat(id,thread,origin){
    if(!hub()||state.mode!=='chat'||state.project!==id||currentThread()!==thread||
        origin!==JSON.stringify([thread,''])||attachments.pending(origin))return;
    const text=settings.drafts[origin]||'',files=(settings.draftAttachments?.[origin]||[]).slice();
    const c=await openPoint(id);
    if(!c||currentThread()!==thread||chats.recipient()?.thread!==thread){
      report('当前聊天不在所选名单中。聊天草稿仍在原处，未转交。',true);return;
    }
    if(c.selected!==c.head('main').id)select(c.head('main').id);
    const next=get(),key=next&&pointKey(next);
    if(!next||!key||next.p.route!=='main'||currentThread()!==thread||chats.recipient()?.thread!==thread)return;
    mode.value='original';mode.removeAttribute('data-manual');
    replies.delete(replyKey(next));showDraft();
    if(text||files.length){
      if(settings.drafts[key]||settings.draftAttachments?.[key]?.length||attachments.pending(key)||
          (settings.drafts[origin]||'')!==text||JSON.stringify(files)!==JSON.stringify(settings.draftAttachments?.[origin]||[])){
        report('总控与聊天各自保留了原稿，未覆盖。',true);draft.focus();return;
      }
      if(text)settings.drafts[key]=text;
      if(files.length)settings.draftAttachments[key]=files;
      const saved=settings.draftModels[origin];
      if(saved&&!settings.draftModels[key])settings.draftModels[key]=saved;
      const model=saved||chats.recipient().model?.model;
      const prefs=settings.draftModelOptions,old=JSON.stringify([origin,model]),fresh=JSON.stringify([key,model]);
      if(prefs?.[old]&&!prefs[fresh])prefs[fresh]={...prefs[old]};
      trackDraft(key);showDraft();
      // Do not remove the original until Swift confirms the destination and
      // both drafts are still the exact snapshots selected by the user.
      if(!await persist())return;
      if((settings.drafts[origin]||'')===text&&(settings.drafts[key]||'')===text&&
          [origin,key].every(x=>JSON.stringify(files)===JSON.stringify(settings.draftAttachments?.[x]||[]))){
        delete settings.drafts[origin];if(files.length)delete settings.draftAttachments[origin];
        trackDraft(origin);persist();
      }
    }
    if(get()===next&&currentThread()===thread){
      report('仍在「'+chats.recipient().title+'」 · '+(text||files.length?'草稿已带入，尚未发送':'可直接继续提问'));
      updateComposer();draft.focus();
    }
  }
  async function fromTurn(seed){
    try{
      const c=await openPoint(seed.project||state.project);
      if(c)actions.branch(seed);
    }catch(e){notice(e.message);}
  }
  async function occupied(project,thread){
    const check=await api('project-writer',{project,thread});
    if(check.project!==project||check.thread!==thread||!['free','local','occupied'].includes(check.writer))
      throw Error('无法核对原聊天，草稿已保留。');
    return check.writer==='occupied';
  }
  function checkHint(project,thread){
    if(!thread||saving||state.offline)return;
    if(writerHint?.project===project&&writerHint.thread===thread&&Date.now()-writerHint.at<3000)return;
    const entry={project,thread,at:Date.now(),held:writerHint?.thread===thread&&writerHint.held};
    writerHint=entry;
    occupied(project,thread).then(held=>{
      if(writerHint!==entry)return;
      entry.at=Date.now();
      if(held!==entry.held){entry.held=held;updateComposer();}
    }).catch(()=>{}); // Advisory only. Submit always checks afresh.
  }
  function confirmShared(c,body,accepted,session){
    const thread=body.thread, source=chats.recipient();
    return ()=>dialog.open('使用原聊天设置发送','按原聊天设置发送',
      'Codex 队列沿用原聊天当时的模型、推理深度和速度。点线里的单独选择会保留。',async()=>{
        const now=get(),active=chats.recipient();
        if(session!==serial||now?.board.project!==c.board.project||now.selected!==c.selected||
          now.board.revision!==c.board.revision||!unchanged(now,body)||state.offline||
          !nativeMode()||active?.thread!==thread||active.expected!==body.expected||active.error||
          selection.id!==body.model||selection.options.effort!==body.effort||selection.options.speed!==body.speed||selection.options.analysisEffort!==body.analysisEffort)
          throw Error('聊天或草稿已变化，请重新核对。');
        return save(c,{...body,followThread:true},accepted,null,true);
      },box=>{
        add(box,'strong',source.title+' · '+c.label(c.selected));
        explain(box,'原聊天 · '+(source.model?.model||'跟随 Codex')+'　点线 · '+selection.label);
        explain(box,body.text);
      });
  }
  async function save(c,body,accepted=null,focus=null,checked=false){
    if(!present(c.board.project)||saving)throw Error('项目已切换或正在保存。请核对后重试。');
    const value=JSON.stringify({...body,project:c.board.project,revision:c.board.revision,confirm:true});
    const recovering=unconfirmed?.value===value;
    const request=recovering?unconfirmed.request:nonce();
    const session=serial;
    saving=true;if(['original','discuss','control'].includes(body.action))discussed=true;
    checking=!body.execute&&!checked&&!recovering&&['original','control'].includes(body.action);
    if(body.action==='original'){
      chats.stage();chats.preview();
      graph.render(true);
      recognizing=body.slots||null;
      report(body.execute?'正在提交执行任务…':checking?'正在核对原聊天…':recognizing?'主控正在识别两个点的分工，还未发送…':'正在发送到原聊天…');
      for(const dot of $('route-world').querySelectorAll('.route-dot'))
        if(recognizing?.includes(dot.dataset.point))dot.dataset.recognizing='';
        else if(dot.dataset.point===body.point)dot.dataset.sending='';
    }
    updateComposer();clearTimeout(timer);
    try{
      if(checking){
        const held=await occupied(c.board.project,body.thread);
        checking=false;
        const current=get();
        if(session!==serial||!present(c.board.project)||current?.selected!==c.selected||!unchanged(current,body)||
          body.action==='original'&&chats.recipient()?.thread!==body.thread)
          throw Error('焦点或草稿已变化，未发送。');
        writerHint={project:c.board.project,thread:body.thread,held,at:Date.now()};
        if(body.action==='original'&&(held||chats.recipient()?.busy)&&
            (body.model!==chats.recipient()?.model?.model||body.effort||body.speed==='fast'))
          return confirmShared(c,body,accepted,session);
        if(body.action==='original'){
          report(recognizing?'主控正在识别两个点的分工，还未发送…':'正在发送到原聊天…');
          updateComposer();
        }
      }
      unconfirmed={value,request};
      const result=await api('project-points',{},{method:'POST',body:JSON.stringify({...JSON.parse(value),request})});
      unconfirmed=null;
      if(present(c.board.project)&&settings.desktopMode!=='project'){
        settings.desktopMode='project';settings.projectViewVersion=1;persist();
      }
      if(accepted)accepted(result);
      if(session!==serial||!present(c.board.project))return;
      report();
      const first=result.points?.[0]||body.point;
      const next=ctx?.selected===c.selected?(focus||result.point||null):null;
      const data=await refresh(next);
      if(body.action==='original'&&data&&data.selected===body.point){
        const job=data.latest(first);
        if(result.routing)report('总控识别分工中 · 可继续输入');
        else if(body.execute)report('总控已接收 '+result.jobs.length+' 项执行任务 · 可继续交办');
        else if(result.parallel)report('总控已接收 '+result.jobs.length+' 项 · 可继续提问');
        else if(job?.status==='failed')report(job.error||'未发出，草稿已保留',true);
        else if(!result.accepted&&job?.error)report(job.error,true);
        else if(result.points?.length===2)report('主控已分工 · '+result.points.map(id=>data.label(id)).join(' → '));
        else if(first!==body.point)report('主控已交给 '+data.label(first));
        else if(job?.id===result.jobs?.[0])$('route-detail').querySelector('[data-job]')?.scrollIntoView({block:'nearest'});
      }
      if(data&&body.action==='discuss'&&mode.value!=='original'){mode.value='single';mode.removeAttribute('data-manual');}
      if(data&&body.action==='merge')report('已汇入主线 · 分支仍可继续');
    }catch(e){
      if(e.httpStatus)unconfirmed=null;
      if(session===serial&&present(c.board.project)){
        report(e.message,true);
        if(!e.httpStatus||/项目已有更新|已结束|已变化/.test(e.message))await refresh();
      }
      throw e;
    }finally{
      saving=false;recognizing=null;checking=false;
      for(const dot of $('route-world').querySelectorAll('[data-recognizing]'))delete dot.dataset.recognizing;
      for(const dot of $('route-world').querySelectorAll('[data-sending]'))delete dot.dataset.sending;
      if(get()){updateComposer();poll();}
    }
  }
  function defaultModel(){
    return state.models?.find(m=>m.isDefault)||state.projectModels?.[0];
  }
  let selection={id:'',label:'',options:{}};
  function model(){return selection;}
  function plan(c){
    const guess=routingHint(draft.value),both=c.slots.every(Boolean);
    let choice=mode.value;
    if(!nativeMode()&&!mode.hasAttribute('data-manual'))choice=both&&guess?guess:'single';
    const e=effectiveMode(c,choice);
    const caption=c.label(e.point),peer=e.peer?c.label(e.peer):'';
    let error='',target=caption;
    if(!both&&guess&&!mode.hasAttribute('data-manual'))error='请先把两个点放入左右槽';
    if(e.mode==='reference')target=caption+' ← 借鉴 '+peer;
    if(e.mode==='collaborate')target=caption+' ↔ '+peer;
    if(e.mode==='wait')target=caption+' · 等 '+peer+' 回复';
    if(choice!=='single'&&e.mode==='single')error='请选中左右槽中的一个点';
    if(e.mode==='wait'&&!canWait(c.latest(e.peer)))error='另一点当前没有正在处理的回复';
    const recipients=e.mode==='collaborate'?[e.point,e.peer]:[e.point];
    if(recipients.some(id=>working(c.latest(id))))error='主控正在处理这个点，可先写草稿';
    if(recipients.some(id=>c.stage(id)?.status==='done'))error='该阶段已完成，请查看最新阶段或继续下一阶段';
    if(draft.value.trim().length>5000)error='讨论问题最多 5000 字';
    if(!model().id)error=state.modelStatus||model().error||'暂无可用于点线讨论的模型，请刷新目录';
    if(state.offline)error='连接中断，草稿会保留';
    return {e,choice,both,recipients,target,error};
  }
  function updateComposer(){
    if(state.mode!=='project')return;
    const c=get(),ready=Boolean(c);
    control.ready(c,saving||state.offline||state.loadingModels);
    draft.disabled=!ready;
    $('route-record').disabled=!ready||saving;
    $('route-handoff').disabled=!ready||saving||state.offline;
    send.hidden=false;send.disabled=true;mode.disabled=!ready;
    const caption=send.querySelector('span:not(.sr)');
    caption.textContent='讨论';
    $('model-picker').hidden=false;
    picker.disabled=!ready||saving||state.loadingModels||picker.options.length<2;
    $('refresh-models').disabled=saving||state.loadingModels;
    $('refresh-models').title=state.modelStatus||'刷新模型目录';
    if(!c){
      $('analysis-settings').hidden=true;
      $('execution-settings').hidden=true;
      attachments.show('',false,'请先选择项目和原聊天。');
      selection={id:'',label:'',options:{}};
      engineOptions.update('','',true);
      return;
    }
    const pair=c.slots.every(Boolean)&&c.slots.includes(c.selected);
    if(!pair&&!hub()&&mode.value==='focused')mode.value='original';
    const original=nativeMode(),source=chats.recipient(),native=original?source?.model:null;
    const key=draftKey(),files=attachments.ids(key);
    attachments.show(key,Boolean(hub()&&original&&source&&!state.offline),'请先选择可发送的项目原聊天。');
    const reply=original&&replying(c);
    const pin=$('question-reply');
    pin.hidden=!reply;
    if(reply){
      pin.textContent='追问 · '+shortTitle(reply.input)+'　×';
      pin.title='返回总控草稿。下次点同一问题的「追问这条」会恢复这里的文字和文件。';
      pin.disabled=saving;
      $('route-handoff').disabled=true;
      pin.onclick=()=>{replies.delete(replyKey(c));showDraft();draft.focus();};
    }
    $('original').hidden=!original||!source||!state.active?.openURL;
    if(!$('original').hidden)$('original').title='在 Codex 打开「'+source.title+'」';
    const saved=settings.draftModels[pointKey(c)]||'';
    const models=original?state.models:state.projectModels;
    for(const o of picker.options)if(o.value)o.hidden=o.disabled=!models?.some(m=>m.id===o.value);
    const first=original&&native?.model?models?.find(m=>m.id===native.model):defaultModel();
    picker.options[0].textContent=(native?.model?'跟随 · ':'默认 · ')+(first?.label||native?.model||'Codex');
    picker.options[0].disabled=Boolean(!original&&first&&!models?.some(m=>m.id===first.id));
    picker.value=saved;
    const missing=Boolean(saved&&(!picker.selectedOptions[0]||picker.selectedOptions[0].disabled));
    if(missing)picker.selectedIndex=-1;
    const row=models?.find(m=>m.id===(saved||first?.id));
    const options=engineOptions.update(pointKey(c),row?.id||'',picker.disabled,native,original?null:row);
    selection={id:options.error?'':row?.id||'',label:[row?.label,...options.summary].join(' · '),
      error:options.error,options:{effort:options.effort,speed:options.speed}};
    const short=state.projectModels?.find(m=>m.id===row?.id);
    const controllerOnly=short?.controllerEfforts?.includes(options.effort)||!short||
      Boolean(options.effort&&!short.supportedReasoningEfforts?.some(e=>e.reasoningEffort===options.effort))||
      Boolean(options.speed==='fast'&&!short.serviceTiers?.some(s=>s.id==='priority'));
    const effectiveEffort=options.effort||(row?.id===native?.model?native?.effort:null);
    const config={settings,source,model:row,short,effort:effectiveEffort,speed:options.speed,
      saving,dialog,persist,refresh:updateComposer};
    const available=hub()&&mode.value==='original';
    const execution=executionSettings({...config,enabled:available&&state.catalogCapabilities.parallelExecution});
    const analysis=analysisSettings({...config,enabled:available&&!execution.active});
    selection.parallel=Boolean(execution.active||analysis.allowed);
    if(execution.active){
      selection.options.execute=true;
      selection.options.analysisEffort=execution.effort;
      selection.label=$('execution-settings').textContent+' · '+row.label+(options.speed==='fast'?' · 快速':'');
    }else if(analysis.override)selection.options.analysisEffort=analysis.override;
    $('route-run').toggleAttribute('data-preferred',Boolean(controllerOnly));
    $('route-parallel').disabled=!!execution.error||(!execution.active&&c.board.routes.length<2)||execution.active&&(!source?.expected||c.p.status==='done'||state.offline||!!reply)||controllerOnly&&!selection.parallel||!selection.id||saving||state.loadingModels;
    $('route-parallel').textContent=execution.active?'多项执行':selection.parallel?'并行提问':'并行讨论';
    $('route-parallel').title=controllerOnly&&!selection.parallel?'并行讨论请选单次推理档位':execution.active&&c.board.routes.length<2?'同一阶段交办 2 至 5 项':c.board.routes.length<2?'至少需要两条路线':execution.active?'选 2 至 5 个阶段，各自运行命令和修改文件':'分别向 2 至 5 个阶段提问';
    if(options.error||missing){
      $('route-run').disabled=true;
      $('route-run').title=options.error||'请重新选择模型';
    }
    if(reply){
      $('route-run').disabled=true;
      $('route-run').title='追问用当前输入框发送。退出追问后可发起单独的主控处理。';
    }
    const {choice,both,e,target,error}=plan(c);
    if(!original&&(e.mode!=='single'||choice!=='single'||!both&&routingHint(draft.value)&&!mode.hasAttribute('data-manual'))){
      $('route-run').disabled=true;$('route-run').title='请先核对两点的协作方式，或明确选择只聊当前点。';
    }
    mode.value=choice;
    for(const item of mode.options)item.disabled=!(hub()&&item.value==='focused')&&!['original','single'].includes(item.value)&&!both||
      item.value==='wait'&&(!c.slots.includes(c.selected)||!canWait(c.latest(c.slots.find(id=>id!==c.selected))));
    const auto=automatic(c);
    mode.querySelector('[value=focused]').hidden=!hub()&&!pair;
    mode.querySelector('[value=original]').textContent=pair?'主控自动分工':'原聊天';
    if(hub())mode.querySelector('[value=original]').textContent=mode.value!=='original'?'总控聊天':execution.active?'总控执行':selection.parallel?(auto?'总控自动分工':'总控并行'):'原聊天 · 依次';
    mode.title=execution.active?'任务各自执行。要把下一条交给 Codex 原聊天，选「仅当前点 · 原聊天」。':hub()?(selection.parallel?'同一聊天继续提问。忙时每题增加一次独立分析，原聊天按回合执行。双槽或提及两个分支时可能另用一次低推理识别分工。':'仅按原聊天回合执行。并行分析请使用支持单次推理的型号与档位。'):auto?'主控用所选模型低推理识别两个点和近期用户原话，明确分工时依次发到同一原聊天。执行沿用下方设置。':'原聊天在 Codex 内继续，独立讨论只留在本点。';
    mode.disabled=saving;
    const use=$('route-use-chat'),other=chats.suggestion();
    use.hidden=!original||!other;
    use.title=other?'在「'+other.title+'」接着聊':'';
    use.onclick=()=>{if(other&&chats.suggestion()?.id===other.id)openThread(c.board.project,other);};
    if(original){
      const job=source&&c.board.last.find(j=>j.controller?.thread===source.thread&&working(j));
      const canQueue=j=>j?.mode==='execution'&&j.thought?.thread===source?.thread||selection.parallel&&(
        ['joint','routing'].includes(j?.mode)&&j.thought?.thread===source?.thread||
        j?.controller?.thread===source?.thread&&(j?.controller?.turn||j?.controller?.queued))||
        j?.mode==='original'&&!auto&&!j.peers.length&&j.controller?.thread===source?.thread&&
        (j.controller.turn||j.controller.queued);
      const problem=state.offline?'连接中断，草稿已保留':
        execution.error|| (execution.active&&files.length&&!draft.value.trim()?'请说明要对附件做什么':'')||
        (attachments.pending(key)?'正在添加附件':attachments.blocked(key)?'附件仅可预览，请移除后发送':
        reply&&!selection.parallel?'请切回总控并行或取消追问':
        !source?(other?'预览 · '+other.title:'请从左栏选一条已显示的本机聊天'):
        source.error?'暂时无法核对原聊天':!source.initialized?'正在读取原聊天…':
        job&&!canQueue(job)?(job.controller.queued?'原聊天已排队':'正在回复'):!source.writable&&!source.busy||!source.expected?'原聊天暂不可发送':
        working(c.latest(c.selected))&&!canQueue(c.latest(c.selected))?'当前点正在处理':c.p.status==='done'?'该阶段已结束':
        draft.value.length>12000?'最多 12000 字':missing||!row?'请重选可用模型':options.error);
      const target=$('route-target'),address=source?(execution.active?'总控 · ':'发给 ')+source.title:'';
      const scope=auto?c.slots.map((id,i)=>(i+1)+' '+c.lane(c.stage(id)).title).join(' · '):c.label(c.selected);
      if(!problem&&!execution.active)checkHint(c.board.project,source?.thread);
      const held=!saving&&writerHint?.held&&writerHint.thread===source?.thread;
      const label=[problem||checking&&'核对中'||recognizing&&'主控识别中'||saving&&'正在提交'||!execution.active&&(held||source?.busy||job)&&'共用原聊天设置',address,scope].filter(Boolean).join(' · ');
      if(target.textContent!==label)target.textContent=label;
      target.title=label+' · '+selection.label+'。'+(execution.active||auto?mode.title:'随附阶段名，主线可参考同一聊天的分支回件。');
      draft.placeholder=source&&execution.active?(reply?'追问这项。其他任务不受影响…':'交办下一项，前面的任务会继续执行…'):source&&selection.parallel?(reply?'继续追问这条，其他问题照常处理…':auto?'直接说要做什么。总控判断借鉴、协作、先后或并行…':'继续提问，上一条还没回也可以发…'):source&&auto?'直接说要做什么，主控判断交给哪个点。两项分工依次发到同一原聊天…':source?
        '接着聊「'+source.title+'」'+(c.board.routes.length>1?'，主控会判断是否汇入，也可以直接告诉它…':'，回复会回到当前点…'):'选择原聊天后发送，或切换到独立讨论…';
      draft.setAttribute('aria-label','阶段草稿，'+label);
      send.disabled=Boolean(!draft.value.trim()&&!files.length||problem||saving||state.loadingModels);
      caption.textContent=checking?'核对中':recognizing?'识别中':saving?'提交中':execution.active?'并行执行':selection.parallel&&!problem&&(job||source?.busy||c.board.inbox?.some(working))?'并行发送':(job||source?.busy)&&!problem?'排队发送':'发送';
      send.title=problem||target.title;
      send.setAttribute('aria-label',caption.textContent+'，'+label);
      return;
    }
    const problem=files.length?'草稿有附件，请用原聊天发送':missing?'已选模型暂不可用，请刷新或重选':
      !saved&&picker.options[0].disabled?'默认模型暂不可用，请刷新或重选':
      controllerOnly?(choice==='single'?'此档位请用「主控处理」':'多点讨论请改选单次推理档位'):error;
    const destination=$('route-target');
    const address=problem||'仅项目内 · '+target;
    if(destination.textContent!==address)destination.textContent=address;
    destination.title=target+' · '+selection.label+(controllerOnly?' · 需主控处理':' · 只讨论，不执行任务');
    draft.placeholder='仅在项目内讨论，不发送到 Codex 原聊天…';
    draft.setAttribute('aria-label','阶段草稿，'+c.label(c.selected));
    send.disabled=Boolean(!draft.value.trim()||problem||saving||state.loadingModels);
    caption.textContent=saving?'保存中':e.mode==='single'?'讨论':e.mode==='wait'?'等回复…':'核对…';
    send.title=problem||target+' · 调用模型讨论，不执行任务（Enter）';
    send.setAttribute('aria-label',caption.textContent+'，'+target);
  }
  async function submit(){
    const c=get();
    if(!c||saving||send.disabled)return;
    if(nativeMode()){
      const source=chats.recipient(),text=draft.value,files=attachments.ids(draftKey()),reply=replying(c);
      if(!source?.writable&&!source?.busy||!source.expected||!text.trim()&&!files.length||!selection.id)return;
      try{
        const body={action:'original',thread:source.thread,expected:source.expected,point:reply?.stage||c.selected,
          ...(selection.parallel?{parallel:true}:{}),...(reply?{replyTo:reply.id}:{}),
          ...(automatic(c)?{slots:c.slots}:{}),...(files.length?{attachments:files}:{}),model:selection.id,...selection.options,text};
        const next=await save(c,body,result=>receipt(c,body,result));
        if(next)next();
      }catch(err){if(get()?.board.project===c.board.project)report(err.message,true);}
      return;
    }
    const {e,recipients,error}=plan(c),text=draft.value;
    if(error||!text.trim())return;
    const payload={action:'discuss',mode:e.mode,model:model().id,...model().options,items:recipients.map(point=>({point,text})),
      peer:e.peer,waitFor:e.mode==='wait'?c.latest(e.peer)?.id:undefined};
    const clear=()=>clearDraft(c,text);
    if(e.mode!=='single'){actions.confirmDiscussion(c,e,payload,clear);return;}
    try{await save(c,payload,clear);}catch(err){report(err.message,true);}
  }
  mode.onchange=()=>{
    mode.dataset.manual='';
    const c=get();
    if(c&&replying(c)&&mode.value!=='original'){replies.delete(replyKey(c));showDraft();}
    else updateComposer();
  };
  draft.addEventListener('input',()=>{if(!draft.value)mode.removeAttribute('data-manual');});
  document.addEventListener('visibilitychange',()=>{if(!document.hidden&&get()&&!saving)refresh();});
  dark.addEventListener('change',()=>{if(get())paint();});
  function historyChanged(){
    if(get()){chats.sync();detail.historyChanged();updateComposer();}
  }
  return {enabled,showHeader:control.showHeader,leave,sync,refresh,openPoint,followThread,fromTurn,fromChat,draftKey,modelKey:()=>get()?pointKey(ctx):'',draftLocation,updateComposer,submit,historyChanged,
    tracksActive:()=>Boolean(get()&&chats.currentSource()),refreshChats:()=>chats.sync(true),dropChats:chats.drop};
}
