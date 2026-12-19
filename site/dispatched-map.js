const byId=id=>document.getElementById(id);
const statuses={queued:'待开始',running:'进行中',complete:'已完成',failed:'未完成',unknown:'状态待核对'};
const roleNames={send_sol:'发送与续聊',host_sol:'原生窗口与发布',ui_sol:'界面与验收',
  layout_review:'布局审阅',panel_placement:'面板位置',review_sol:'独立复核'};
export function dispatchStatus(status){return statuses[status]||statuses.unknown;}
function displayLane(lane){
  const source=lane.dispatch;
  const path=source.agentPath||source.path||'';
  const leaf=path.split(/[/:]/).filter(Boolean).at(-1)||source.agentName||source.agentNickname||source.nickname||'';
  const role=roleNames[leaf]||roleNames[lane.title];
  return {...lane,title:source.taskTitle||role||lane.title,
    dispatch:{...source,originalLabel:[source.agentNickname||source.nickname,path||source.agentName].filter(Boolean).join(' · ')||lane.title}};
}

export function dispatchedMap({api,activeThread,manualThreads,visible,enabled,hiddenIds,collapsedIds,hide,
  openTask,restore,collapse,rememberReadOnly,onState,viewLatestSource}){
  const button=byId('map-dispatched'),dialog=byId('map-dispatched-dialog');
  const entries=byId('map-dispatched-entries'),reveal=byId('map-dispatched-restore');
  let active=null, feed=null, request=null, failed=0, fingerprint='';
  function action(parent,label,callback){
    const button=document.createElement('button');
    button.type='button';button.className='quiet-button';button.textContent=label;
    button.addEventListener('click',callback);
    parent.append(button);
    return button;
  }
  const find=byId('map-dispatched-find'),counter=byId('map-dispatched-count');
  const element=(type,name='',text='')=>{
    const node=document.createElement(type);
    node.className=name;node.textContent=text;
    return node;
  };
  const results=lane=>(lane?.turns||[]).filter(turn=>turn.assistant?.text).slice(-3).reverse();
  function record(task,lane,open){
    const row=element('details','execution');
    const key=lane?.id||task.id;
    row.dataset.taskId=key;
    if(lane)row.dataset.workerId=lane.id;
    const name=element('strong','',lane?.title||task.title||'执行任务');
    name.title=task.originalLabel||name.textContent;
    const status=element('span','work-state',dispatchStatus(task.status));
    status.dataset.status=task.status;
    const replies=results(lane);
    const heading=element('summary');
    const meta=element('span','reply-count',replies.length?replies.length+' 条回件':'');
    heading.append(name,meta,status);
    row.append(heading);
    for(const [index,reply] of replies.entries()){
      const body=element('div','work-reply',reply.assistant.text);
      row.append(element('small','',index?'较早的回件':'最近的回件'),body);
    }
    if(!replies.length)row.append(element('p','',task.threadId||lane?'暂无已保存回件':'暂无关联聊天'));
    else row.append(element('p','',task.olderResultsAvailable?'这里显示最近三条回件的节选。更早内容见原生 Codex。':'这里显示回件节选，全文见原生 Codex。'));
    const tools=element('footer');
    const exact=Boolean(task.sourceTurn&&task.sourceMessage);
    const link=action(tools,exact?'回到派发时的原话':'打开来源聊天',()=>{dialog.close();openTask(task);});
    if(!exact)link.title='没有核实到具体回合，只打开来源聊天。';
    const id=lane?.id||task.threadId;
    if(id&&/^[0-9a-f-]{36}$/i.test(id)){
      const child=element('a','quiet-button','在原生 Codex 查看子聊天');
      child.href='codex://threads/'+id;
      tools.append(child);
    }
    if(lane)action(tools,'隐藏',()=>{hide(active,id);paint();});
    row.append(tools);
    row.open=open.has(key);
    return row;
  }
  // A work report has no path into the discussion canvas, search or draft slots.
  // Keep the same access checks for saved references from earlier versions.
  function paint(){
    const lanes=feed?.lanes||[],tasks=feed?.tasks||[];
    button.hidden=!active||!enabled()||!lanes.length&&!tasks.length&&!failed;
    button.toggleAttribute('data-warning',!!failed);
    button.title=failed?'执行记录 · 部分待刷新':'执行记录';
    if(!dialog.open)return;
    if(feed?.indexOnly||!feed){
      fingerprint='';counter.textContent='';reveal.hidden=true;
      entries.replaceChildren(element('p','work-blank','正在读取执行记录…'));
      return;
    }
    const suppressed=new Set(hiddenIds(active)),collapsed=new Set(collapsedIds(active));
    const query=find.value.trim().toLowerCase();
    const fresh=JSON.stringify([lanes,tasks,[...suppressed],[...collapsed],failed,query]);
    if(fingerprint===fresh)return;
    fingerprint=fresh;
    const open=new Set([...entries.querySelectorAll('details[open]')].map(row=>row.dataset.taskId));
    const top=entries.scrollTop,focus=document.activeElement?.closest('details')?.dataset.taskId;
    reveal.hidden=!lanes.some(lane=>suppressed.has(lane.id));
    const groups=new Map();
    let total=0;
    function add(task,lane){
      if(lane&&suppressed.has(lane.id))return;
      const id=task.sourceThread;
      if(!groups.has(id))groups.set(id,{title:task.sourceTitle,items:[]});
      const group=groups.get(id);
      if(query&&![group.title,task.title,task.originalLabel,lane?.title,dispatchStatus(task.status),
        ...results(lane).map(turn=>turn.assistant.text)].some(text=>text?.toLowerCase().includes(query)))return;
      group.items.push([task,lane]);total++;
    }
    for(const lane of lanes)add(lane.dispatch,lane);
    for(const task of tasks)add(task);
    counter.textContent=total+' 项任务';
    const body=document.createDocumentFragment();
    if(failed)body.append(element('p','work-warning','部分记录暂时无法刷新，仍显示上次核实的内容。'));
    if(!total)body.append(element('p','work-blank',query?'没有匹配的任务。':'这里暂时没有可显示的任务。'));
    for(const [source,{title,items}] of groups){
      if(!items.length)continue;
      const group=element('section'),head=element('div','work-head');
      const folded=collapsed.has(source)&&!query;
      const disclosure=action(head, (title||'来源聊天')+' · '+items.length,()=>{collapse(active,source,!folded);paint();});
      disclosure.setAttribute('aria-expanded',String(!folded));
      disclosure.disabled=!!query;disclosure.title=folded?'展开该组任务':'收起该组任务';
      if(source===active)action(head,'临时查看主线最新点',()=>{dialog.close();viewLatestSource(source);});
      group.append(head);
      if(!folded)for(const [task,lane] of items)group.append(record(task,lane,open));
      body.append(group);
    }
    entries.replaceChildren(body);entries.scrollTop=top;
    if(focus){
      const row=[...entries.querySelectorAll('details')].find(node=>node.dataset.taskId===focus);
      (row?.querySelector('summary')||find).focus({preventScroll:true});
    }
  }
  find.addEventListener('input',()=>{entries.scrollTop=0;paint();});
  function indexOfWork(value){
    if(!value||value.indexOnly)return value;
    const tasks=value.tasks.map(({id,sourceThread,threadId})=>({id,sourceThread,threadId}));
    for(const {id,dispatch} of value.lanes)tasks.push({id:dispatch.id,threadId:id,sourceThread:dispatch.sourceThread});
    return {indexOnly:true,lanes:[],tasks};
  }
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    fingerprint='';find.value='';entries.replaceChildren();
    if(request&&!request.indexOnly)request=null;
    feed=indexOfWork(feed);
  });
  function setThread(thread){
    if(thread===active)return;
    if(dialog.open)dialog.close();
    active=thread;feed=null;request=null;failed=0;paint();
  }
  async function refresh(){
    const thread=activeThread();
    setThread(thread);
    if(!thread||!visible()||!enabled())return;
    const sources=[...new Set([thread,...manualThreads()])];
    const indexOnly=!dialog.open;
    const query=JSON.stringify([sources,indexOnly]);
    if(request?.query===query)return;
    const pending={thread,query,indexOnly};
    request=pending;
    if(feed){
      if(indexOnly)feed=indexOfWork(feed);
      feed={indexOnly:feed.indexOnly,lanes:feed.lanes.filter(lane=>sources.includes(lane.dispatch.sourceThread)),
        tasks:feed.tasks.filter(task=>sources.includes(task.sourceThread))};
      paint();
    }
    const batches=[];
    for(let offset=0;offset<sources.length;offset+=12)batches.push(sources.slice(offset,offset+12));
    let lanes=(feed?.lanes||[]).filter(lane=>sources.includes(lane.dispatch.sourceThread));
    let tasks=(feed?.indexOnly&&!indexOnly?[]:feed?.tasks||[]).filter(task=>sources.includes(task.sourceThread));
    let failures=0;
    for(let step=0;step<batches.length;step+=2){
      const group=batches.slice(step,step+2);
      const results=await Promise.allSettled(group.map(batch=>api('dispatched',{thread:batch,index:indexOnly?1:undefined})));
      if(request!==pending||activeThread()!==thread)return;
      for(const [index,result] of results.entries()){
        if(result.status==='rejected'){failures++;continue;}
        const batch=group[index],data=result.value;
        const denied=new Set(data.deniedSources||[]);
        const unavailable=new Set((data.unavailableSources||[]).filter(source=>batch.includes(source)&&!denied.has(source)));
        const refreshed=new Set(batch.filter(source=>!unavailable.has(source)));
        failures+=unavailable.size;
        lanes=lanes.filter(lane=>!refreshed.has(lane.dispatch.sourceThread));
        tasks=tasks.filter(task=>!refreshed.has(task.sourceThread));
        lanes.push(...(data.lanes||[]).filter(lane=>lane.id&&lane.id!==thread&&lane.source==='codex'&&
          Array.isArray(lane.turns)&&refreshed.has(lane.dispatch?.sourceThread)&&!denied.has(lane.dispatch.sourceThread)).map(displayLane));
        tasks.push(...(data.tasks||[]).filter(task=>refreshed.has(task.sourceThread)&&!denied.has(task.sourceThread)));
      }
    }
    const uniqueLanes=[...new Map(lanes.map(lane=>[lane.id,lane])).values()];
    const linked=new Set(uniqueLanes.map(lane=>lane.dispatch.id));
    feed={lanes:uniqueLanes,tasks:[...new Map(tasks.filter(task=>!linked.has(task.id)).map(task=>[task.id,task])).values()]};
    if(indexOnly||!dialog.open)feed=indexOfWork(feed);
    rememberReadOnly([...uniqueLanes.map(lane=>lane.id),...tasks.map(task=>task.threadId).filter(Boolean)]);
    failed=failures;
    request=null;paint();onState();
  }
  reveal.addEventListener('click',()=>{restore(active);paint();});
  button.addEventListener('click',()=>{dialog.showModal();paint();refresh();});
  return {refresh,setThread,paint,ready:()=>Boolean(feed&&!failed)};
}
