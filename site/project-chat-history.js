// Use exactly the reader's committed turns for the active chat. Other chosen
// chats and earlier pages use a scoped, read-only request. These are never
// message ledgers, branch records, composer targets or dispatch inputs.
export function projectChatHistory({api,changed}){
  let lanes=new Map(),waiting=[],busy=0;
  const current=lane=>lanes.get(lane.id)===lane;
  const available=lane=>lane.turns||[];
  function flush(){
    while(busy<2&&waiting.length){
      const task=waiting.shift();
      if(!current(task.lane)||task.lane.pending!==task)continue;
      busy++;read(task).finally(()=>{busy--;flush();});
    }
  }
  function request(lane,older=false){
    if(!current(lane)||lane.pending||older&&!lane.before)return;
    const task={lane,older,cursor:older?lane.before:undefined,follow:older};
    lane.pending=task;lane.error='';waiting.push(task);
    flush();
  }
  function latest(lane,turns,before){
    const prior=available(lane);
    // Only keep a previous window when it joins the new one on a real turn.
    const match=turns.length?prior.findIndex(t=>t.id===turns[0].id):-1;
    if(match>0){
      const incoming=new Set(turns.map(t=>t.id));
      lane.turns=[...prior.slice(0,match).filter(t=>!incoming.has(t.id)),...turns];
    }else{
      lane.turns=turns;
      lane.before=before;
    }
    if(lane.end&&!lane.turns.some(t=>t.id===lane.end))lane.end=null;
    lane.error='';
  }
  async function read(task){
    const {lane,cursor,older}=task;
    const valid=()=>current(lane)&&lane.pending===task;
    let moved=false;
    try{
      const data=await api('project-turns',{project:lane.project,thread:lane.id,cursor});
      if(!valid())return;
      if(data.id!==lane.id||data.projectId!==lane.project||!Array.isArray(data.turns)||data.executionOnly||
        data.turns.some(t=>!t||typeof t.id!=='string'||!t.id||(!t.user&&!t.assistant))||
        new Set(data.turns.map(t=>t.id)).size!==data.turns.length)
        throw Error('聊天来源已变更，请刷新。');
      if(!older)latest(lane,data.turns,data.before);
      else{
        if(lane.before!==cursor)return;
        if(data.before&&data.before===cursor)throw Error('更早的回合暂不可读。');
        const already=new Set(available(lane).map(t=>t.id));
        const more=data.turns.filter(t=>!already.has(t.id));
        lane.turns=[...more,...available(lane)];lane.before=data.before;
        if(more.length&&task.follow){lane.end=more.at(-1).id;moved=true;}
      }
    }catch(error){
      if(!valid())return;
      lane.error=error.message||'暂时无法读取，点此重试';
      if(!older||error.httpStatus===400){lane.turns=[];lane.end=null;lane.before=null;}
    }finally{
      if(valid()){lane.pending=null;changed(lane,moved);}
    }
  }
  function sync(scope,source,force=false){
    const previous=lanes;
    lanes=new Map();
    for(const row of scope.selected){
      const id=row.id,own=!row.previewProject&&id===source?.thread,project=row.previewProject||scope.project;
      const last=previous.get(id);
      const fresh=!last||last.project!==project||last.own!==own;
      const lane=fresh?{id,project,own}:last;
      const modified=row.updatedAt!==lane.row?.updatedAt;
      lane.row=row;
      lanes.set(id,lane);
      if(own){
        if(source.initialized&&(source.turns!==lane.source||source.before!==lane.sourceBefore||force)){
          if(lane.pending&&!lane.pending.older)lane.pending=null;
          latest(lane,source.turns,source.before);
          lane.source=source.turns;lane.sourceBefore=source.before;
        }else if(!source.initialized&&source.error&&!lane.pending&&!lane.turns){
          lane.error=source.error;
        }
      }else if(fresh||modified||force){
        lane.pending=null;request(lane);
      }
    }
    waiting=waiting.filter(t=>current(t.lane)&&t.lane.pending===t);
    return [...lanes.values()];
  }
  function page(lane,n){
    const turns=available(lane);
    const end=lane.end?turns.findIndex(t=>t.id===lane.end)+1:turns.length;
    const start=Math.max(end-n,0);
    return {turns:turns.slice(start,end),older:Boolean(start||lane.before),newer:end<turns.length,start,end};
  }
  // A late page may populate its own row but must not take focus from a newer click.
  function stay(){
    for(const lane of lanes.values())if(lane.pending)lane.pending.follow=false;
  }
  function reveal(lane,n,turn){
    const turns=available(lane),index=turns.findIndex(t=>t.id===turn);
    if(index<0)return false;
    const {start,end}=page(lane,n);
    if(index<start||index>=end)lane.end=turns[index+n-1]?.id||null;
    return true;
  }
  function move(lane,n,dir){
    if(!current(lane)||lane.pending)return;
    stay();
    const turns=available(lane),{start,end}=page(lane,n);
    if(dir<0&&start===0)request(lane,true);
    else if(dir<0)lane.end=turns[start-1].id;
    else lane.end=dir===1&&end+n<turns.length?turns[end+n-1].id:null;
    changed(lane,true);
  }
  function retry(lane){
    stay();
    request(lane,Boolean(lane.before&&lane.turns?.length));
    changed(lane,false);
  }
  return {sync,page,move,retry,stay,reveal,clear(){lanes.clear();waiting=[];}};
}
