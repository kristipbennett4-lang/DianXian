import {wireNavigator} from './navigator.js';
import {anchor,routeRow,recordKey} from './turn-index.js';
import {describeDot} from './dot-copy.js';

export function workspaceNavigation({settings,state,persist,map,board,sidebar,ledger,draftKey,openThread,
  changeMode,openNewThread,revealSearch,report,formatTime}){
  const $=id=>document.getElementById(id);
  const project=id=>state.projects.find(p=>p.id===id);
  const activeLane=()=>({threadId:state.active?.id,title:state.active?.title,projectId:state.project,
    projectTitle:project(state.project)?.title,source:state.active?.source});
  function chatRow(turn){
    return routeRow(activeLane(),turn,describeDot(turn),{root:state.active?.id});
  }
  function trackDraft(key=draftKey()){
    if(!key)return;
    if(!settings.drafts[key]&&!settings.draftAttachments?.[key]?.length){
      if(settings.draftLocations)delete settings.draftLocations[key];
      return;
    }
    let ids;
    try{ids=JSON.parse(key);}catch{return;}
    const point=state.mode==='project'&&key===draftKey()?board.draftLocation():
      state.mode==='map'&&key===draftKey()?map.draftLocation():null;
    const prior=settings.draftLocations?.[key];
    const base=key!==draftKey()?prior||{}:point||{thread:state.active?.id,project:state.project,
      title:state.active?.title,source:state.active?.source,projectTitle:project(state.project)?.title};
    const entry={...anchor(base),modified:Date.now()};
    if(ids[0]==='new')entry.project=ids[1];
    (settings.draftLocations||={})[key]=entry;
  }
  function matchingSlot(row){
    if(!row.thread||!row.turn)return null;
    for(const [root,binding] of Object.entries(settings.map||{})){
      const index=binding?.slots?.findIndex((id,i)=>id===row.turn&&(binding.slotSources?.[i]||root)===row.thread);
      if(index>=0)return {root,index,location:binding.slotLabels?.[index],project:binding.slotProjects?.[index]};
    }
    return null;
  }
  function visibleMessage(){
    const history=$('history');
    if(history.hidden||!history.clientHeight)return;
    const selection=window.getSelection();
    const focus=selection&&!selection.isCollapsed?selection.anchorNode:null;
    const selected=(focus?.nodeType===1?focus:focus?.parentElement)?.closest('[data-message]');
    const bounds=history.getBoundingClientRect();
    for(const item of [selected,document.activeElement?.closest('[data-message]'),history.querySelector('.message.highlight')]){
      if(!item||!history.contains(item))continue;
      const box=item.getBoundingClientRect();
      if(box.bottom>bounds.top&&box.top<bounds.bottom)return item.dataset.message;
    }
    if(history.scrollTop+history.clientHeight>=history.scrollHeight-20)return;
    // Read the turn intersecting the upper third of the visible page. Search
    // logarithmically even after many pages of earlier messages were loaded.
    const items=$(ledger()?.focused?'located-messages':'messages').children;
    const y=bounds.top+bounds.height/3;
    let lo=0,hi=items.length;
    while(lo<hi){
      const mid=(lo+hi)>>1;
      if(items[mid].getBoundingClientRect().bottom<y)lo=mid+1;
      else hi=mid;
    }
    return items[lo]?.dataset.message;
  }
  function current(){
    if(state.mode==='project')return;
    if(state.mode==='map')return map.focusedRecord();
    const history=ledger()?.focused||ledger();
    const message=visibleMessage();
    const visible=history?.turnByMessage?.get(message),turn=visible||history?.groups.at(-1);
    if(!turn)return;
    const row=chatRow(turn);
    if(visible)row.message=message;
    return row;
  }
  function context(){
    const inMap=state.mode==='map';
    const history=ledger()?.focused||ledger();
    let data;
    if(inMap)data=map.overview();
    else{
      const rows=[...(history?.groups||[])].reverse().map(chatRow),known=new Map();
      for(const row of rows){
        const key=recordKey(row.thread,row.turn);
        row.bookmark=settings.turnBookmarks?.[key];
        known.set(key,row);
      }
      data={rows,lookup:key=>known.get(key)};
    }
    return {...data,map:inMap,describeDraft:d=>{
      const loaded=data.lookup(d.key);
      const slot=matchingSlot(d);
      const owner=d.project||loaded?.project||slot?.project;
      const common=d.thread&&d.thread===state.active?.id;
      const title=loaded?.title||d.title||slot?.location?.title||(common?state.active.title:'');
      const projectTitle=project(owner)?.title||d.projectTitle||loaded?.projectTitle||slot?.location?.projectTitle;
      return {title,projectTitle,project:owner};
    }};
  }
  // Recheck exact membership. Never pick a sibling or a same-named project as a fallback.
  async function resolve(thread,preferred,current){
    const projects=[...state.projects].sort((a,b)=>Number(b.id===preferred)-Number(a.id===preferred));
    for(const item of projects){
      if(!current())return;
      if(!item.count&&item.count!==undefined)continue;
      const page=await sidebar.load(item.id,false);
      if(!current())return;
      const exact=page?.threads?.find(t=>t.id===thread);
      if(exact)return {project:item.id,thread:exact};
    }
    throw Error('原聊天暂时不在可读目录中。请刷新目录，条目已保留。');
  }
  async function go(thread,preferred,current){
    if(state.active?.id===thread)return;
    const found=await resolve(thread,preferred,current);
    if(!found||!current())return;
    await openThread(found.project,found.thread);
  }
  function openDraft(row){
    const focus=()=>{
      if(draftKey()!==row.key)throw Error('未切换到这份草稿，原稿已保留。');
      if(!state.newDraft){settings.desktopMode=state.mode;persist();}
      return ()=>{$('draft').focus({preventScroll:true});};
    };
    if(row.key===draftKey())return {label:'继续编辑',open:focus};
    if(row.projectStage)return {label:row.question?'回到这条追问':'回到阶段草稿',open:async current=>{
      if(row.question){
        await go(row.recipient,row.project,current);
        if(!current()||state.active?.id!==row.recipient)return;
        if(state.project!==row.project)throw Error('原聊天项目已有变化，未转发追问草稿。');
      }
      await board.openPoint(row.project,row.turn,row);
      if(current())return focus();
    }};
    if(row.newChat)return {label:'继续新草稿',open:()=>{
      if(!state.catalogCapabilities?.sendNew||!project(row.project)?.canCreate)throw Error('原项目目前不能新建聊天，草稿仍可复制。');
      state.projectGeneration++;state.project=row.project;openNewThread();
      return focus();
    }};
    if(!row.turn)return {label:'回到草稿',open:async current=>{
      await go(row.thread,row.project,current);
      if(!current()||state.active?.id!==row.thread)return;
      changeMode('chat');return focus();
    }};
    const index=state.active?map.draftSlot(row):-1;
    const free=state.mode==='map'?map.freeSlot(row):-1;
    const saved=matchingSlot(row);
    if(index<0&&free>=0){
      return {label:'放入'+(free?'右':'左')+'槽并编辑',open:()=>{
        if(!map.putDraft(row,free))throw Error('槽位或来源已有变化，请重新选择。');
        return focus();
      }};
    }
    if(index<0&&!saved)return null;
    return {label:'回到点上草稿',open:async current=>{
      if(index<0)await go(saved.root,undefined,current);
      if(!current())return;
      const slot=map.draftSlot(row);
      if(slot<0)throw Error('原槽位已变化。请将该点放回空槽，草稿会随之恢复。');
      changeMode('map');
      document.querySelector('.socket[data-slot="'+slot+'"]').click();
      return focus();
    }};
  }
  function plan(row,query){
    if(row.draft)return openDraft(row);
    if(state.mode==='map'&&map.hasRecord(row)){
      return {label:'在画布定位',open:()=>{
        if(!map.focusRecord(row))throw Error('这条线路刚刚变化了，请重新查找。');
        return ()=>$('map-hits').querySelector('button[aria-pressed=true]')?.focus({preventScroll:true});
      }};
    }
    if(row.dispatch||row.stage||!row.message)return null;
    return {label:'定位原对话',open:async current=>{
      await go(row.thread,row.project,current);
      if(!current()||state.active?.id!==row.thread)return;
      await revealSearch({thread:row.thread,message:row.message,turn:row.turn,current,query,splitTerms:true});
      return ()=>$('history').focus({preventScroll:true});
    }};
  }
  const navigator=wireNavigator({settings,persist,context,current,plan,onEdit:map.refreshBookmark,
    formatTime,report});
  $('new-drafts').addEventListener('click',()=>navigator.show('drafts'));
  $('new-back').addEventListener('click',async event=>{
    const button=event.currentTarget,from=state.newDraft,id=settings.thread;
    if(!from||!id||button.disabled)return;
    button.disabled=true;
    try{
      await go(id,settings.project,()=>state.newDraft===from);
      if(state.active?.id===id&&state.active.source!=='chatgpt'){
        if(settings.desktopMode==='map')changeMode('map');
        if(settings.desktopMode==='project'&&board.enabled())changeMode('project');
      }
    }catch(error){if(state.newDraft===from)report(error.message);}
    finally{button.disabled=false;}
  });
  function chatButton(conversation,item){
    const turn=conversation.turnByMessage?.get(item.id);
    if(!turn)return;
    const lane=activeLane();
    const row=()=>{
      const latest=conversation.turnByMessage?.get(item.id)||turn;
      return routeRow(lane,latest,describeDot(latest),{root:lane.threadId,message:item.id});
    };
    return navigator.bookmarkButton(row,false,{thread:lane.threadId,turn:turn.id});
  }
  return {...navigator,chatButton,trackDraft};
}
