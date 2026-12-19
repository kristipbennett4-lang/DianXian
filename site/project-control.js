import {$,add,button,field,preview,explain,adoptionText} from './project-sheets.js';
import {working,statuses} from './project-layout.js';
import {effortCaption} from './model-options.js';

const excerpt=(value,n=78)=>{
  const s=String(value||'').trim().replace(/\s+/gu,' ');
  return s.length>n?s.slice(0,n-1)+'…':s;
};
const here=(a,b)=>a&&b&&a.board.project===b.board.project&&a.selected===b.selected;

// A single project identity follows the selected question. Stage discussions
// are independent so that a long turn does not lock the other points.
export function projectControl({get,api,dialog,state,settings,model:selection,save,select,clearDraft,openOriginal,openPoint,notice,list}){
  const entry=$('control-entry'),run=$('route-run'),draft=$('draft');
  const snapshots=new Map(),timers=new Map();
  function showHeader(enabled){
    entry.hidden=!enabled;
    if(!enabled)return;
    const c=get(),s=snapshots.get(state.project);
    const pending=s?.pending||0,unread=s?.unread||0;
    entry.textContent=c?'主控':unread?'主控 · '+unread+' 新回复':pending?'主控 · '+pending+' 处理中':'主控';
    entry.toggleAttribute('data-fresh',!!unread);
    entry.title=['查看主控总览',s?.name,s?.focus].filter(Boolean).join(' · ');
    if(c)$('thread-title').textContent=c.label(c.selected);
  }
  entry.onclick=async()=>{
    const project=state.project;
    try{
      const c=get()||await openPoint(project);
      if(here(c,get()))list();
    }catch(e){notice(e.message);}
  };
  function track(board,prefs){
    const key=board.project,p=board.points.find(q=>q.id===prefs.selected);
    const pending=board.last.filter(working).length;
    const unread=board.last.filter(j=>!working(j)&&j.status!=='cancelled'&&prefs.seen?.[j.stage]!==j.id).length;
    snapshots.set(key,{pending,unread,name:board.controller?.title,focus:p?.goal});
    if(key===state.project&&!state.newDraft)showHeader(true);
    clearTimeout(timers.get(key));timers.delete(key);
    if(!pending)return;
    // Returning to the original chat must not lose the arrival indicator.
    // Read the same project only. A status poll never starts a new turn.
    const later=()=>{
      const timer=setTimeout(async()=>{
        if(timers.get(key)!==timer||get()?.board.project===key)return;
        if(state.offline){later();return;}
        try{
          const other=await api('project-points',{project:key});
          if(timers.get(key)===timer&&other.project===key&&get()?.board.project!==key){
            track(other,settings.projectViews?.[key]||prefs);
          }
        }catch{if(timers.get(key)===timer)later();}
      },state.offline||document.hidden?3000:1550);
      timers.set(key,timer);
    };
    later();
  }

  function resume(source){
    const c=get();
    if(!c||!source||c.p.id!=='root')return;
    const options=source.turns.filter(t=>t.user?.id&&t.user?.text&&t.assistant?.text&&(!t.status||t.status==='completed')).reverse();
    let goal,index;
    dialog.open('从当前聊天继续','接到主线',
      '把这条聊天设为本项目的主控，只关联你选的这一轮。不会发送消息，也不会自动拆分历史。',
      async()=>{
        if(!here(c,get())||state.active?.id!==source.thread)throw Error('当前聊天或焦点已改变，请重新选择。');
        const chosen=options.find(t=>t.id===index.value);
        if(!chosen)throw Error('请选择要接上的一轮。');
        await save(c,{action:'controller',thread:source.thread,point:'root',goal:goal.value,
          ref:{thread:source.thread,turn:chosen.id},anchor:chosen.user.id});
      },(box,ui)=>{
        add(box,'strong','主控聊天 · '+source.title);
        goal=field(box,'goal','项目主线要做成什么',excerpt(source.title||c.p.goal,180),{required:true,limit:200});
        index=field(box,'resume','从哪一轮接着聊',source.resumeTurn||options[0]?.id||'',{choices:options.map((t,i)=>[t.id,(i+1)+'  '+excerpt(t.user.text,64)])});
        const before=preview(box,'');
        if(!options.length){ui.ok.disabled=true;ui.say('当前聊天还没有可核对的完整回合，可以从主线直接开始。',true);return;}
        index.onchange=()=>{
          const t=options.find(t=>t.id===index.value);
          before.textContent=t?'我  '+excerpt(t.user.text,360)+'\n\n主控  '+excerpt(t.assistant.text,430):'';
        };
        index.onchange();
      });
  }
  function bind(thenReview=false){
    const c=get();if(!c)return;
    const current=c.board.controller;
    let fieldThread,choices=[];
    dialog.open('指定项目主控',current?'保存设置':'设为主控',
      '选定一条普通聊天作为主控，以后切换分支时都能由它接手。',
      async()=>{
        if(!here(c,get()))throw Error('当前项目或阶段已改变。');
        const thread=fieldThread.value;
        if((!thread&&!current)||(thread&&!choices.some(t=>t.id===thread)))throw Error('请先选择主控聊天。');
        await save(c,{action:'controller',thread});
        if(thenReview&&thread&&here(c,get()))return review;
      },(box,ui)=>{
        ui.ok.disabled=true;
        fieldThread=field(box,'controller','本机项目 · '+c.board.title,'',{choices:[['','读取本项目聊天…']]});
        fieldThread.disabled=true;
        explain(box,'设置只作用在这个项目。不会发送消息，也不会移动草稿。');
        api('threads',{project:c.board.project}).then(data=>{
          if(!ui.current())return;
          choices=(data.threads||[]).filter(t=>t.source==='codex'&&!t.executionOnly&&!t.readOnly);
          const names=choices.map(t=>t.title);
          const values=choices.map(t=>new Option((t.title||'未命名聊天')+
            (names.indexOf(t.title)!==names.lastIndexOf(t.title)?' · '+t.id.slice(-8):''),t.id));
          fieldThread.replaceChildren(new Option(current?'解除主控聊天':'请选择一条普通聊天',''),...values);
          if(!choices.length&&!current){ui.say('请先在这个项目里新建一条普通聊天。此处仍可直接讨论。',true);return;}
          const proposed=current?.thread||state.active?.id;
          if(choices.some(t=>t.id===proposed))fieldThread.value=proposed;
          fieldThread.disabled=false;
          fieldThread.onchange=()=>{ui.ok.disabled=!fieldThread.value&&!current;
            ui.ok.textContent=fieldThread.value?thenReview?'保存并核对消息':'设为主控':current?'解除主控':'设为主控';};
          fieldThread.onchange();
        }).catch(e=>{if(ui.current())ui.say(e.message,true);});
      });
  }
  function review(){
    const c=get(),text=draft.value;
    if(!c||!text.trim())return;
    if(!c.board.controller){bind(true);return;}
    const {thread,title}=c.board.controller;
    const base={project:c.board.project,revision:c.board.revision,thread,point:c.selected,text};
    let reviewed=null,model,count=0;
    dialog.open('交给项目主控','确认发给主控',
      '只发给这条主控聊天。主控可使用工具并判断是否汇入已有成果，正式派发仍需你确认。',
      async()=>{
        if(!reviewed||!here(c,get())||text!==draft.value||c.board.revision!==get().board.revision)
          throw Error('内容或焦点已变化，请重新核对。');
        return save(c,{action:'control',text,point:c.selected,thread,model:reviewed.model,
          effort:reviewed.effort,speed:reviewed.speed,
          ticket:reviewed.ticket,confirmController:true},result=>{
          if(result.accepted)clearDraft(c,text);
        });
      },(box,ui)=>{
        const top=add(box,'section','','control-heading');
        add(top,'strong',title);explain(top,c.board.title+' · '+c.label(c.selected));
        button(top,'更换主控',()=>bind(true),'set-controller');
        preview(box,text);
        ui.ok.disabled=true;
        const current=selection(),opts=current.options;
        const saved=settings.draftModels[JSON.stringify(['project:'+c.board.project,c.selected])]||
          (opts.effort||opts.speed==='fast'?current.id:'');
        model=field(box,'engine','主控模型',state.models?.some(m=>m.id===saved)?saved:'',
          {choices:[['','沿用主控聊天'],...(state.models||[]).map(m=>[m.id,m.label||m.id])]});
        const controls=add(box,'div','','control-options');
        const depth=field(controls,'effort','推理深度','',{choices:[]});
        const speed=field(controls,'speed','速度','',{choices:[]});
        const configure=()=>{
          const row=state.models?.find(m=>m.id===model.value);
          depth.replaceChildren(new Option('沿用主控聊天',''));
          for(const {reasoningEffort:id} of row?.supportedReasoningEfforts||[])
            depth.add(new Option(effortCaption(id),id));
          speed.replaceChildren(new Option('标准','standard'));
          if(row?.serviceTiers?.some(t=>t.id==='priority'))speed.add(new Option('快速','fast'));
          depth.disabled=depth.options.length===1;
          speed.disabled=speed.options.length===1;
          if(row&&row.id===current.id){
            depth.value=opts.effort||'';
            speed.value=opts.speed;
          }
        };
        const raw=add(box,'details','','control-raw');
        const summary=add(raw,'summary','核对主控将收到的项目记录');
        const contents=preview(raw,'');
        const receipt=explain(box,'');
        const update=async()=>{
          const seq=++count;
          ui.ok.disabled=true;reviewed=null;receipt.textContent='正在核对聊天状态…';
          summary.textContent='随消息附上项目记录';contents.textContent='';
          try{
            const result=await api('project-points',{},{method:'POST',
              body:JSON.stringify({...base,action:'review',model:model.value,effort:depth.value||null,speed:speed.value})});
            if(!ui.current()||seq!==count)return;
            if(thread!==result.thread||text!==result.text||result.point!==c.selected||
              (!result.shared&&((model.value&&result.model!==model.value)||result.effort!==(depth.value||null)||result.speed!==speed.value))||
              result.project!==c.board.project||!result.ticket)throw Error('未能核对主控和焦点，未发送。');
            reviewed=result;top.querySelector('strong').textContent=result.title;
            summary.textContent='查看随附记录 · '+result.background.length+' 字';
            contents.textContent=result.background;
            receipt.textContent=result.shared?'共用原聊天 · '+result.model+' · 沿用原聊天推理和速度':['原点接收回复',result.model,result.effort?effortCaption(result.effort):'沿用主控推理',
              result.speed==='fast'?'快速':'标准速度'].join(' · ');
            ui.say(result.shared?'确认后加入原聊天队列，使用原聊天的设置，回复回到当前点。':(result.speed==='fast'?'快速可能增加额度用量。':'')+'确认后只发给项目主控。主控可判断汇入，正式派发仍需确认。');
            ui.ok.disabled=false;
          }catch(e){if(ui.current()&&seq===count){receipt.textContent='草稿留在当前点。';ui.say(e.message,true);}}
        };
        model.onchange=()=>{configure();update();};
        depth.onchange=speed.onchange=update;
        configure();update();
      });
  }
  run.onclick=review;
  function stopControl(c,j,requested){
    const link=j.controller;
    if(!link?.turn||!j.progress?.canInterrupt)return;
    dialog.open('停止主控这一轮？','停止本轮','已完成的操作不会撤销。只停止本窗口发起的这一轮，其他点的讨论继续。',
      async()=>{
        const now=get(),last=now?.latest(j.stage);
        if(!here(c,now)||last?.id!==j.id||last.controller?.thread!==link.thread||
            last.controller?.turn!==link.turn||!last.progress?.canInterrupt||!working(last))
          throw Error('这轮已经结束或状态已变化，未要求停止其他工作。');
        const result=await api('interrupt',{},{method:'POST',body:JSON.stringify({thread:link.thread,turnId:link.turn})});
        if(result.threadId!==link.thread||result.turnId!==link.turn)throw Error('未能核对停止结果，请先查看主控聊天。');
        requested();
      },box=>{
        add(box,'strong',c.label(j.stage));
        explain(box,link.title);
        preview(box,j.input);
      });
  }
  function ready(c,blocked){
    const owner=c?.board.controller;
    const busy=c?.board.last.some(j=>j.mode==='controller'&&working(j));
    run.disabled=Boolean(!c||blocked||busy||!draft.value.trim()||draft.value.length>12000||
      c.p.status==='done'||working(c.latest(c.selected)));
    run.title=busy?'主控聊天仍在处理。其他阶段可以继续讨论。':
      draft.value.length>12000?'输入最多 12000 字':
      owner?'核对后发给主控 · '+owner.title:'为本项目指定一条主控聊天，再核对消息';
  }
  function overview(box,ui,c){
    const first=add(box,'section','','control-heading'),identity=c.board.controller;
    const active=c.board.last.some(j=>j.mode==='controller'&&working(j));
    add(first,'strong',c.stage('root').goal);
    if(c.head('main').id!=='root')explain(first,'主线进度 · '+c.head('main').goal);
    explain(first,identity?'主控聊天 · '+identity.title:'可以直接讨论。需要调用原聊天的工具时，再指定主控聊天。');
    if(identity)button(first,'打开主控聊天',()=>{ui.close();openOriginal(identity);},'original');
    const setup=button(first,identity?'更换或解除':'指定主控聊天',()=>bind(),'set-controller');
    setup.disabled=active;
    if(active)setup.title='主控回件核实后可以更换';
    const order=['failed','interrupted','blocked','waiting','unread','running','starting','await','queued'];
    const alerts=c.board.points.filter(p=>order.includes(c.status(p)))
      .sort((a,b)=>order.indexOf(c.status(a))-order.indexOf(c.status(b)));
    if(alerts.length){
      const block=add(box,'section','','control-inbox');
      add(block,'strong','需要留意 · '+alerts.length);
      for(const p of alerts){
        const j=c.latest(p.id),status=c.status(p);
        const b=button(block,'',()=>{ui.close();select(p.id);},'attention');
        b.dataset.point=p.id;
        const state=add(b,'strong',status==='running'&&j?.controller?'主控处理中':statuses[status]);state.style.color=c.color(p);
        add(b,'span',excerpt(c.label(p.id),52));
        const note=['blocked','waiting'].includes(status)?p.issue:j?.error||j?.progress?.label||j?.reply||j?.input;
        if(note)add(b,'small',excerpt(note));
      }
    }
    if(c.board.merges.length){
      const row=c.board.merges.at(-1);
      const m=button(box,'最近汇入 · '+row.name+'  '+[row.version,excerpt(adoptionText(row),48)].filter(Boolean).join(' · '),
        ()=>{ui.close();select(row.to);},'latest-merge');m.classList.add('control-merge');
    }
    add(box,'strong','全部路线');
  }
  return {bind,resume,review,ready,overview,track,showHeader,openOriginal,stopControl};
}
