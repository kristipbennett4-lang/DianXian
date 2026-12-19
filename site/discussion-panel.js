import {discussion,manualRule,possibleShifts,rulesFor,topicMode,preparedFor,prepareDiscussion} from './discussion.js';
import {icon} from './ui-icons.js';
const byId=id=>document.getElementById(id);
const element=(type,name='',text='')=>{
  const node=document.createElement(type);
  node.className=name;node.textContent=text;
  return node;
};
function action(text,fn,name=''){
  const button=element('button','quiet-button '+name,text);
  button.type='button';button.addEventListener('click',fn);
  return button;
}
const indexOf=(lane,id)=>lane.turns.findIndex(t=>t.id===id);

export function discussionPanel({settings,persist,label,register,canRegister,current,resolve:mapLane,earlier:mapEarlier,rebuild,jump:mapJump}){
  const dialog=byId('map-topics-dialog'),list=byId('map-topics-list');
  const hint=byId('map-topics-hint'),chat=byId('map-topics-chat');
  const undo=byId('map-topics-undo'),mode=byId('topic-mode'),heading=byId('map-topics-heading');
  const local='只在本机整理，聊天内容、草稿和发送对象保持原样。';
  const chatId=Symbol('open conversation');
  let all=[],target=null,previous=null,chatLane=null,chatEntry=null;
  const resolve=id=>id===chatId?chatLane:mapLane(id);
  const earlier=lane=>lane.id===chatId?lane.earlier:mapEarlier(lane);
  const jump=(id,turn)=>{
    if(id!==chatId)return mapJump(id,turn);
    const point=chatLane?.turns.find(t=>t.id===turn);
    if(!point)return false;
    chatLane.jump(point);return true;
  };
  function describe(entry){
    if(!entry)return {};
    const {lane,turn}=entry,index=entry.index??indexOf(lane,turn.id);
    const group=lane.plan.at.get(turn.id);
    const guess=suggestions(lane).find(g=>index>=g.from&&index<=g.to);
    return {group,guess,index};
  }
  function controls(surface,read){
    const wrap=byId(surface+'-branch'),action=byId(surface+'-topic-action');
    const menu=byId(surface+'-topics'),counter=byId(surface+'-topics-count');
    const prompt=action.querySelector('.topic-prompt');
    action.addEventListener('click',()=>open(read(),true));
    menu.addEventListener('click',()=>open(read()));
    return count=>{
      const entry=read();
      wrap.hidden=menu.hidden=!entry;
      if(!entry){
        prompt.textContent='添加分支';counter.textContent='';counter.hidden=true;
        delete wrap.dataset.kind;return;
      }
      const {group,guess}=describe(entry);
      const queued=surface==='chat'&&preparedFor(settings,entry.lane.threadId);
      const kind=queued?'queued':guess?'possible':group?'marked':'add';
      const text=queued?'下一条 · '+queued.title:guess?'可能转向 · '+guess.title:group?(group.manual?'分支 · ':'已分支 · ')+group.title:'添加分支';
      const help=queued?'已标记，点此查看或取消':guess?'查看原问题和转向位置，确认后才添加':group?'查看原问题或调整分支':
        surface==='chat'?'从最近一轮添加分支，也可以选择其他回合':'从选中的回合添加分支';
      if(prompt.textContent!==text)prompt.textContent=text;
      if(wrap.dataset.kind!==kind)wrap.dataset.kind=kind;
      action.title=text+' · '+help;
      action.setAttribute('aria-label',text+'，'+help);
      counter.hidden=!count;
      counter.textContent=count?String(count):'';
      menu.title='管理讨论分支与提醒'+(count?' · 已加载 '+count+' 处':'');
      menu.setAttribute('aria-label',menu.title);
    };
  }
  const paintMap=controls('map',current),paintChat=controls('chat',()=>chatEntry);
  let mapCount=0;
  function syncMap(){paintMap(mapCount);}
  function update(lanes){
    all=lanes;
    mapCount=lanes.reduce((n,lane)=>n+lane.plan.groups.length,0);
    syncMap();
  }
  function setChat(source){
    if(!source?.turns?.length){
      if(dialog.open&&target?.id===chatId)dialog.close();
      chatLane=null;chatEntry=null;paintChat(0);return;
    }
    const {turns,threadId,focused}=source;
    const old=chatLane,recognition=topicMode(settings);
    const reusable=old&&old.threadId===threadId&&old.turns===turns&&old.rules===settings.mapDiscussions&&old.plan.mode===recognition;
    const plan=reusable?old.plan:discussion(turns,rulesFor(settings,threadId),null,recognition);
    chatLane={...source,id:chatId,rules:settings.mapDiscussions,plan};
    let i=focused?indexOf(chatLane,focused):-1;
    if(i<0)i=turns.findLastIndex(t=>t.user);
    chatEntry=i<0?null:{lane:chatLane,turn:turns[i],index:i};
    paintChat(plan.groups.length);
  }
  function openChatTurn(thread,turn){
    if(!chatLane||chatLane.threadId!==thread)return;
    const index=indexOf(chatLane,turn);
    if(index>=0)open({lane:chatLane,turn:chatLane.turns[index],index},true);
  }
  function redraw(){
    if(target?.id===chatId)setChat(chatLane);
    else rebuild();
  }
  function reset(){
    if(dialog.open)dialog.close();
    previous=null;all=[];target=null;mapCount=0;
    setChat(null);
  }
  function focus(id,turn){
    if(dialog.open)dialog.close();
    if(!jump(id,turn))hint.textContent='这轮对话暂未加载。';
  }
  // A project stores a confirmed stage and its verified source. The turn
  // range below is only a way to find it again in the reading view.
  function connect(lane,at,topic=null){
    const turn=lane.turns[at],parent=lane.turns[topic?.parent];
    if(!turn||!canRegister(lane))return;
    const origin=parent?.id&&parent.id!==turn.id?{thread:lane.threadId,turn:parent.id}:undefined;
    const rule=origin?manualRule(lane.turns,topic.parent,at,topic.to,topic.title):null;
    if(dialog.open)dialog.close();
    register({project:lane.projectId,ref:{thread:lane.threadId,turn:turn.id},
      title:topic?.title||'',quote:turn.user?.text||label(turn),origin,
      context:parent?.assistant?.text||parent?.user?.text||'',answer:turn.assistant?.text||'',
      onSaved:title=>{
        if(!title||!rule||!topic.suggestion)return;
        const prior=rulesFor(settings,lane.threadId);
        if(prior.some(row=>row.start===turn.id))return;
        const next=[...prior,{...rule,title:Array.from(title).slice(0,32).join('')}];
        settings.mapDiscussions={...settings.mapDiscussions,[lane.threadId]:next};
        persist();
      }});
  }
  function open(entry,direct=false){
    const lane=entry&&resolve(entry.lane.id);
    if(!lane)return;
    const at=indexOf(lane,entry.turn.id);
    if(at<0)return;
    const {group,guess}=describe({lane,turn:lane.turns[at],index:at});
    if(direct&&!group&&!guess&&canRegister(lane)&&!preparedFor(settings,lane.threadId)){
      connect(lane,at);return;
    }
    target={id:lane.id,turn:entry.turn.id,quick:direct};
    show();
    if(!dialog.open)dialog.showModal();
    if(direct&&!group&&!guess&&(lane.turns.length>1||lane.prepare)&&
       !(lane.id===chatId&&preparedFor(settings,lane.threadId)))create(lane,at);
  }
  function create(lane,at){
    const from=Math.max(1,at);
    edit(lane,{from,parent:from-1,to:lane.turns.length-1,title:'',creating:true});
  }
  mode.addEventListener('change',()=>{
    if(!target||!resolve(target.id))return;
    if(mode.value==='auto'&&!canRegister(resolve(target.id)))delete settings.discussionMode;
    else settings.discussionMode=mode.value;
    persist();redraw();
    show(mode.value==='auto'?'在回合视图中自动标出明确转向，加入项目仍需确认。':
      mode.value==='ask'?'只在按钮上提醒。确认后才画线，手动标记的分支会保留。':
      '不再判断话题变化。你手动添加和确认过的分支会保留。');
  });
  function suggestions(lane){
    return lane.plan.possible??=possibleShifts(lane.turns,lane.plan,rulesFor(settings,lane.threadId));
  }
  function addContext(card,entry){
    const {group,lane,turn}=entry;
    const bar=element('div','topic-context');
    if(!group){
      const children=lane.plan.groups.filter(g=>g.origin===turn.id);
      if(children.length){
        bar.append(element('span','','从这里分出'));
        for(const child of children){
          const link=action(child.title,()=>focus(lane.id,lane.turns[child.from].id),'topic-name topic-child');
          link.prepend(icon('map'));bar.append(link);
        }
      }else{
        const suggestion=suggestions(lane).find(g=>entry.index>=g.from&&entry.index<=g.to);
        if(!suggestion||current()?.key===entry.key)return;
        const link=action('可能转向 · '+suggestion.title,()=>open(entry),'topic-hypothesis');
        link.prepend(icon('map'));link.append(icon('chevron-right'));
        link.title='查看这段讨论，确认后才会标出分支。';
        bar.append(link);
      }
      card.insertBefore(bar,card.querySelector('h2'));return;
    }
    const branch=action(group.title,()=>open(entry),'topic-name');
    branch.prepend(icon('map'));branch.title='讨论分支 · '+group.title;
    bar.append(branch);
    if(group.parent>=0){
      const origin=action('原问题',()=>focus(lane.id,group.origin),'topic-origin');
      origin.title=label(lane.turns[group.parent]);bar.append(origin);
    }else bar.append(element('span','','起点在更早回合'));
    if(group.after!=null){
      const id=lane.turns[group.after].id;
      const back=action('回到主线',()=>focus(lane.id,id),'topic-return');
      back.title=label(lane.turns[group.after]);bar.append(back);
    }else if(group.to===lane.turns.length-1)bar.append(element('span','','正在讨论'));
    bar.dataset.turn=turn.id;
    card.insertBefore(bar,card.querySelector('h2'));
  }
  function change(lane,remove,rule,message,suppress){
    const id=lane.threadId;
    if(!resolve(lane.id))return stale();
    const rules=rulesFor(settings,id);
    previous={id,rules};
    const next=rules.filter(r=>!remove.includes(r.start));
    if(suppress&&suppress!==rule?.start)next.push({off:true,start:suppress});
    if(rule)next.push(rule);
    save(id,next);
    show(message);
  }
  function save(id,next){
    const data=settings.mapDiscussions;
    settings.mapDiscussions={...(data&&typeof data==='object'&&!Array.isArray(data)?data:{}),[id]:next};
    if(!next.length)delete settings.mapDiscussions[id];
    if(!Object.keys(settings.mapDiscussions).length)delete settings.mapDiscussions;
    persist();redraw();
  }
  function stale(){
    hint.textContent='可见回合有变化，重新打开分支后再调整。';
  }
  undo.addEventListener('click',()=>{
    if(!previous)return;
    const {id,rules}=previous;
    previous=null;
    save(id,rules);
    show('已撤销上一次调整。');
  });
  function preview(lane,index){
    const turn=lane.turns[index];
    return turn?label(turn):'起点在更早回合';
  }
  function line(lane,index,name,key){
    const id=lane.turns[index]?.id;
    const text=preview(lane,index);
    const row=action('',()=>focus(lane.id,id),'topic-jump '+key);
    row.disabled=!id;row.title=text;
    row.append(element('small','',name),element('span','',text));
    if(id)row.append(icon('chevron-right'));
    return row;
  }
  function accept(lane,group){
    const active=resolve(lane.id);
    if(!active||active.threadId!==lane.threadId)return stale();
    const parent=indexOf(active,lane.turns[group.parent]?.id);
    const start=indexOf(active,group.start),last=indexOf(active,lane.turns[group.to]?.id);
    if(parent<0||start<=parent||last<start||active.plan.groups.some(g=>g.start!==group.start&&g.start!==group.sibling&&g.to>=start&&g.from<=last))return stale();
    // If the user read the preview while more turns arrived, do not
    // silently include those new turns or attach an unrelated suggestion.
    const fresh=group.suggestion?suggestions(active):active.plan.groups;
    if(!fresh.some(g=>g.start===group.start&&g.title===group.title&&g.parent===parent&&g.to===last))return stale();
    const rule=manualRule(active.turns,parent,start,last===active.turns.length-1?null:last,group.title);
    if(!rule)return stale();
    target={id:active.id,turn:rule.start};
    change(active,[rule.start],rule,'已添加「'+rule.title+'」，原问题和转向回合已连好。');
    if(active.id!==chatId){dialog.close();jump(active.id,rule.start);}
  }
  function item(lane,group,selected){
    const card=element('section','topic-item');
    card.dataset.start=group.start;
    if(group.suggestion)card.dataset.possible='';
    if(selected)card.dataset.selected='';
    const head=element('div','topic-head');
    const source=group.suggestion?'可能转向':group.manual?'已标记':group.item?'第 '+group.item+' 项，共 '+group.total+' 项':'按原话识别';
    head.append(icon('map'),element('strong','',group.title),element('small','',source));
    card.append(head);
    if(group.suggestion)card.append(element('p','topic-why',group.reason));
    card.append(line(lane,group.parent,'原问题','topic-origin'));
    if(group.options&&selected){
      const names=element('ol','topic-options');
      for(const [i,title] of group.options.entries()){
        const item=element('li','',title);item.title=title;
        if(i+1===group.item)item.setAttribute('aria-current','true');
        names.append(item);
      }
      card.append(names);
    }
    card.append(line(lane,group.from,'转向','topic-first'));
    if(group.suggestion&&group.to>group.from)card.append(line(lane,group.to,'聊到','topic-last'));
    if(group.after!=null)card.append(line(lane,group.after,'接回','topic-return'));
    const tools=element('div','topic-tools');
    const count=group.to-group.from+1;
    tools.append(element('small','',count+' 个回合'+(group.to===lane.turns.length-1&&!group.suggestion?' · 至今':'')));
    if(group.suggestion){
      tools.append(action('调整',()=>edit(lane,group),'topic-edit'));
    }else{
      const from=indexOf(lane,target.turn);
      if(selected&&from>group.from&&group.parent>=0){
        if(group.until==null)tools.append(action('另分一支',()=>edit(lane,{from,parent:group.parent,
          to:group.to,title:'',creating:true,sibling:group.start}),'topic-sibling'));
        tools.append(action('从本轮回主线',()=>{
          const rule=manualRule(lane.turns,group.parent,group.from,from-1,group.title);
          if(!rule)return stale();
          change(lane,[group.start],rule,'本轮和后续回合已接回主线。');
        },'topic-stop'));
      }
      if(!group.manual&&group.parent>=0)tools.append(action('保留分支',()=>accept(lane,group),'topic-keep'));
      if(group.parent>=0)tools.append(action('调整',()=>edit(lane,group),'topic-edit'));
    }
    tools.append(action(group.suggestion?'忽略':'放回主线',()=>{
      change(lane,[group.start],{start:group.start,off:true},group.suggestion?'已忽略这条建议。':'已放回主线，原回合都保留。');
    },'topic-remove'));
    if(canRegister(lane))tools.append(action(group.suggestion?'添加分支':'接到项目点线',
      ()=>connect(lane,group.from,group),'topic-confirm'));
    else if(group.suggestion)tools.append(action('添加分支',()=>accept(lane,group),'topic-confirm'));
    card.append(tools);
    return card;
  }
  function show(message=local){
    const lane=target&&resolve(target.id);
    const at=lane?indexOf(lane,target.turn):-1;
    if(at<0)return stale();
    mode.value=topicMode(settings);mode.hidden=false;
    heading.textContent='讨论分支';
    undo.hidden=!previous||previous.id!==lane.threadId;hint.textContent=message;
    chat.textContent=lane.title;chat.title=lane.title;
    const here=lane.plan.at.get(target.turn);
    const body=document.createDocumentFragment();
    const guesses=suggestions(lane);
    const pending=guesses.find(g=>at>=g.from&&at<=g.to);
    const queued=lane.id===chatId&&preparedFor(settings,lane.threadId);
    if(queued){
      const block=element('section','topic-item topic-queued');
      const head=element('div','topic-head');
      head.append(icon('map'),element('strong','',queued.title),element('small','','下一条消息'));
      const controls=element('div','topic-tools');
      const cancel=action('取消标记',()=>{
        if(preparedFor(settings,lane.threadId)?.token!==queued.token)return stale();
        prepareDiscussion(settings,lane.threadId,null);persist();redraw();show('已取消标记，草稿没有变化。');
      },'topic-cancel-next');
      controls.append(element('small','','在本聊天发出后才连线'),cancel);
      block.append(head,line(lane,indexOf(lane,queued.origin),'原问题','topic-origin'),controls);
      body.append(block);
    }
    const intro=element('div','topic-current'),col=element('div');
    col.append(element('small','','正在看'+(here?' · '+here.title:' · 主线')),element('strong','',preview(lane,at)));
    intro.append(col);
    if(!here&&(lane.turns.length>1||lane.prepare&&!queued)){
      const start=action(canRegister(lane)?'接到项目点线':lane.turns.length===1?'标记下一条':at===0?'选择转向回合':'从这轮分出',
        ()=>canRegister(lane)?connect(lane,at):create(lane,at),'topic-new');
      start.prepend(icon('plus'));intro.append(start);
    }
    if(pending){
      body.append(item(lane,pending,true));
      if(message===local)hint.textContent='只是一条提醒。添加后才会在点线上画出分支。';
    }else body.append(intro);
    const groups=lane.plan.groups;
    if(here)body.append(item(lane,here,true));
    if(lane.prepare&&!queued&&(here||pending||canRegister(lane))){
      const future=action('从下一条消息另分',()=>create(lane,lane.turns.length),'topic-future');
      future.prepend(icon('plus'));body.append(future);
    }
    const rules=rulesFor(settings,lane.threadId);
    if(!canRegister(lane)&&!groups.length&&!guesses.length&&!queued)body.append(element('p','topic-empty',lane.turns.length===1&&lane.prepare?
      '当前只有一轮讨论。可以从下一条消息开始新分支。':lane.turns.length<2?
      '还需要前一轮原问题。读取更早的回合后，就能标出从哪儿转向。':
      '这条聊天暂未标出分支。选中话题转向的那一轮，就能把它连回原问题。'));
    for(const group of groups)if(group!==here)body.append(item(lane,group,false));
    const rest=guesses.filter(g=>g!==pending);
    if(rest.length){
      body.append(element('p','topic-explain','其他可能的转向，确认后才会画在图上。'));
      for(const group of rest)body.append(item(lane,group,false));
    }
    const ignored=rules.filter(r=>r.off&&lane.turns.some(t=>t.id===r.start));
    if(ignored.length)body.append(action('重新识别已忽略的 '+ignored.length+' 处',()=>change(lane,ignored.map(r=>r.start),null,'已允许重新识别。'),'topic-reset'));
    const more=earlier(lane);
    if(more){
      const saved=target;
      const load=action('读取这条聊天的更早回合',async()=>{
        load.disabled=true;load.textContent='读取中…';
        const length=lane.turns.length;
        try{
          await more();
          if(!dialog.open||target!==saved||!load.isConnected)return;
          const latest=resolve(lane.id);
          if(!latest)return stale();
          const n=latest.turns.length-length;
          show(n>0?'已补入 '+n+' 个更早回合，原来的选中点保持不变。':'本页没有新增回合。');
        }catch{
          if(dialog.open&&target===saved)show('暂时无法读取更早回合，已保留当前范围。');
        }
      },'topic-earlier');
      body.append(load);
    }
    const others=lane.id===chatId?[]:all.filter(other=>other!==lane&&other.plan.groups.length);
    if(others.length){
      body.append(element('p','topic-explain','其他聊天里的分支'));
      for(const other of others){
        for(const group of other.plan.groups){
          const id=other.turns[group.from].id;
          const link=action('',()=>focus(other.id,id),'topic-jump topic-other');
          link.append(element('small','',other.title),element('span','',group.title),icon('chevron-right'));
          body.append(link);
        }
      }
    }
    list.replaceChildren(body);list.scrollTop=0;
  }
  function edit(lane,group){
    const form=element('form','topic-form');
    heading.textContent=group.creating?'添加分支':'调整分支';
    mode.hidden=true;
    const title=element('input');title.type='text';title.maxLength=32;title.required=true;
    title.autocomplete='off';title.id='topic-title';title.placeholder='给这段讨论起个名字';
    title.value=group.title;
    function field(name,input){
      const row=element('label');
      row.append(element('span','',name),input);form.append(row);
      return input;
    }
    function pick(name,id){
      const box=element('select');box.id=id;
      return field(name,box);
    }
    field('分支名称',title);
    const from=pick('从哪一轮转向','topic-start'),origin=pick('从哪个问题分出','topic-origin'),until=pick('讨论到哪一轮','topic-end');
    const turns=lane.turns;
    const option=(t,i)=>new Option((i+1)+' · '+preview(lane,i).slice(0,68),t.id);
    const tools=element('div','topic-tools');
    const submit=element('button','quiet-button topic-apply','保存分支');submit.type='submit';
    const canPrepare=lane.prepare&&group.creating&&!preparedFor(settings,lane.threadId);
    if(canPrepare)from.add(new Option('下一条消息（在聊天页发送）',''));
    for(let i=1;i<turns.length;i++)from.add(option(turns[i],i));
    from.value=turns[group.from]?.id||'';
    function ranges(parent,last){
      const future=canPrepare&&!from.value;
      const i=future?turns.length:indexOf(lane,from.value);
      if(i<1)return stale();
      const options=turns.map(option);
      origin.replaceChildren(...options.slice(0,i));
      origin.value=turns[parent>=0&&parent<i?parent:i-1].id;
      until.replaceChildren(new Option('继续跟随，直到回到主线',''),...options.slice(i));
      until.value=last!=null&&last>=i?turns[last].id:'';
      until.parentElement.hidden=!!future;
      submit.textContent=future?'标记下一条':'保存分支';
      hint.textContent=future?'只做标记。等你在这条聊天里发出下一条消息并收到回执后再画线。':
        '只在本机整理已保存的回合。不会发送消息。';
    }
    const end=group.to===turns.length-1&&group.rule?.end==null?null:group.to;
    ranges(group.parent,end);
    from.addEventListener('change',()=>ranges(from.value?indexOf(lane,from.value)-1:
      indexOf(lane,target.turn),indexOf(lane,until.value)));
    tools.append(action('取消',()=>target.quick&&group.creating?dialog.close():show()),submit);
    form.append(tools);
    form.addEventListener('submit',event=>{
      event.preventDefault();
      const live=resolve(lane.id);
      if(!live||live.threadId!==lane.threadId)return stale();
      const start=indexOf(live,from.value),parent=indexOf(live,origin.value),last=until.value?indexOf(live,until.value):null;
      if(canPrepare&&!from.value){
        if(!live.prepare||parent<0||preparedFor(settings,live.threadId))return stale();
        const ok=prepareDiscussion(settings,live.threadId,{title:title.value,origin:origin.value,token:live.prepare()});
        if(!ok){hint.textContent='请输入分支名称。';title.focus();return;}
        persist();redraw();dialog.close();return;
      }
      if(start<1||parent<0||last!=null&&last<start)return stale();
      const rule=manualRule(live.turns,parent,start,last,title.value);
      if(!rule){hint.textContent='请输入分支名称，再核对原问题和起止回合。';title.focus();return;}
      if(live.plan.groups.some(g=>g.start!==group.start&&!(g.start===group.sibling&&g.from<start&&g.parent===parent)&&g.to>=start&&g.from<=(last??start))){
        hint.textContent='这一段已有分支，请缩短范围或先调整已有分支。';return;
      }
      target={id:live.id,turn:rule.start};
      change(live,[rule.start,group.start],rule,'这段讨论已连回原问题。',group.creating?null:group.start);
      dialog.close();
      if(live.id!==chatId)jump(live.id,rule.start);
    });
    list.replaceChildren(form);list.scrollTop=0;
    undo.hidden=true;title.focus();title.select();
  }
  dialog.addEventListener('close',()=>{if(!dialog.open)list.replaceChildren();});
  return {update,syncMap,reset,focus,addContext,setChat,openChatTurn};
}
