import {$,add,button,check,explain,preview,field,adoptionView,adoptionText} from './project-sheets.js';
import {working,statuses} from './project-layout.js';
import {choices} from './discussion.js';

const trim=(s,n)=>Array.from((s||'').trim()).slice(0,n).join('');
const brief=s=>String(s||'').replace(/\s+/g,' ').trim().slice(0,90);
const allowed=(c,p)=>p.status!=='done'&&!working(c.latest(p.id));
export function projectActions({get,control,sharedBatch,dialog,save,select,changed,slot,api,active,clearDraft,handoff,sourceJump,model,addToDraft}){
  const {open}=dialog;
  function edit(advance=false){
    const c=get();if(!c)return;
    const p=c.p,route=c.lane(p);
    let title,goal,issue,result;
    open(advance?'沿「'+route.title+'」进入下一阶段':'编辑当前阶段',advance?'进入下一阶段':'保存',
      advance?'当前阶段将标为完成，已有讨论仍留在原点。':'只更新这个点，保留来处、原话和讨论。',
      ()=>save(c,{action:advance?'advance':'edit',point:p.id,goal:goal.value,issue:issue.value,
        title:title?.value,result:result?.value}),box=>{
        if(!advance&&route.id!=='main')title=field(box,'title','线名',route.title,{required:true,limit:60});
        if(advance)result=field(box,'result','「'+p.goal+'」的结论（可选）','',{rows:2,limit:800});
        goal=field(box,'goal',advance?'下一阶段的目标':'这个阶段要做到什么',advance?'':p.goal,{required:true,hint:'例如，做出第一版能玩的关卡'});
        issue=field(box,'issue','眼下要解决的问题（可选）',advance?'':p.issue,{rows:3,limit:800,hint:'例如，怎样让新玩家在第一分钟学会跳跃？'});
      });
  }
  function decision(initial){
    const c=get();if(!c)return;
    const own=typeof initial!=='string',draft=own?$('draft').value:initial;
    let input;
    open('记下决定','保存决定','保存在这个阶段，不调用模型。',
      ()=>save(c,{action:'decision',point:c.selected,text:input.value},own&&draft.length<=1200&&input.value.trim()===draft.trim()?()=>clearDraft(c,draft):null),box=>{
        explain(box,c.label(c.selected));
        input=field(box,'decision','决定或验收结论',trim(draft,1200),{required:true,rows:5,limit:1200});
        if(draft.length>1200)explain(box,'只预填前 1200 字。保存后仍保留完整原稿。');
      });
  }
  function status(){
    const c=get();if(!c)return;
    let value;
    open('更新阶段状态','确认状态','选择本身不会推进到下一阶段。',
      ()=>save(c,{action:'status',point:c.selected,status:value.value}),box=>{
        explain(box,c.label(c.selected));
        value=field(box,'status','阶段状态',c.p.status,{choices:['open','waiting','blocked','done'].map(s=>[s,statuses[s]])});
      });
  }
  function branch(seed={}){
    const c=get();if(!c)return;
    const routes=c.board.routes;
    const ref=seed.ref;
    const bound=ref?c.board.points.filter(p=>p.refs.some(r=>r.thread===ref.thread&&r.turn===ref.turn)):[];
    const suggested=seed.job||(!ref&&c.latest(c.selected)?.status==='complete'?c.latest(c.selected):null);
    const context=ref?seed.context||seed.answer:suggested?.reply||c.p.refs.at(-1)?.assistant;
    const offered=[...new Set(choices(context))];
    const proposed=seed.title||'';
    const same=routes.find(r=>r.title===proposed);
    let parent,titles,goal,issue,kind,existing,linkOrigin;
    const nameList=()=>titles.value.split(/\n/u).map(s=>s.trim()).filter(Boolean);
    const link=seed.origin&&c.board.points.find(p=>p.refs.some(r=>r.thread===seed.origin.thread&&r.turn===seed.origin.turn));
    const origin=seed.parent||link?.id||(ref?c.head('main').id:c.selected);
    open(ref?'把这段讨论放到项目里':'从这个点开分支',ref?'确认归入':'开分支',
      '单独推进的事才开线。追问和小改留在原点。',()=>{
        if(existing?.value)return save(c,{action:'attach',ref,point:existing.value},()=>{
          const route=c.lane(c.stage(existing.value));
          if(route.id!=='main')seed.onSaved?.(route.title);
        });
        const names=nameList();
        if(!names.length||names.length>10)throw Error('每行一项，一次可开 1 至 10 条分支。');
        const items=names.map(title=>({title,kind:kind.value,goal:names.length===1&&goal.value.trim()?goal.value:title,
          issue:names.length===1?issue.value:''}));
        return save(c,{action:'branch',point:parent.value,items,ref,refFor:seed.origin&&items.length>1?proposed:undefined,originRef:linkOrigin?.checked?seed.origin:undefined,
          originJob:suggested?.stage===parent.value?suggested.id:undefined},
          ()=>{if(items.length===1)seed.onSaved?.(items[0].title);});
      },(box,ui)=>{
        if(ref){
          preview(box,[seed.context&&'原问题  '+brief(seed.context),seed.quote||'所选聊天回合'].filter(Boolean).join('\n'));
          existing=field(box,'existing','放到哪里',bound.at(-1)?.id||seed.attachTo||same&&c.head(same.id).id||'',
            {choices:[['','新开分支'],...c.board.points.slice().reverse().map(p=>[p.id,c.label(p.id)])]});
          if(bound.length)explain(box,'这段原话已关联到 '+bound.map(p=>c.label(p.id)).join('、')+'。选择已有阶段不会重复添加。');
        }
        if(!ref&&suggested&&!offered.length)preview(box,brief(suggested.input));
        const fields=add(box,'div','','route-stack');
        parent=field(fields,'parent','从哪里分出',origin,{choices:c.board.points.map(p=>[p.id,c.label(p.id)])});
        if(suggested){
          parent.disabled=true;
          explain(fields,'保留这次讨论的出处，分支可以随时回来看。');
        }
        if(seed.origin)linkOrigin=check(fields,'link-origin','把引出这段讨论的原问题关联到分出点',true);
        titles=field(fields,'titles','分支名 · 多个议题每行写一个',trim(proposed,60),{rows:proposed?2:3,limit:620,required:true,hint:'音乐\n动效\n建模'});
        if(offered.length){
          const list=add(fields,'div','','route-proposals');
          explain(list,'从当时的清单选，也可以直接改上面的名称。');
          for(const name of offered){
            const b=button(list,name,()=>{
              const names=new Set(nameList());
              if(names.has(name))names.delete(name);else names.add(name);
              titles.value=[...names].join('\n');
              titles.dispatchEvent(new Event('input',{bubbles:true}));
            },'pick');
            b.setAttribute('aria-pressed',String(nameList().includes(name)));
            titles.addEventListener('input',()=>b.setAttribute('aria-pressed',String(nameList().includes(name))));
          }
        }
        kind=field(fields,'kind','类型',seed.kind||'branch',{choices:[['branch','分工 · 实线'],['research','调研 · 虚线']]});
        const optional=add(fields,'details');
        add(optional,'summary','补充第一阶段的目标和问题');
        const sub=add(optional,'div','','route-stack');
        goal=field(sub,'goal','第一阶段目标（可选）','',{hint:'默认用分支名'});
        issue=field(sub,'issue','现在遇到的问题（可选）','',{rows:2,limit:800});
        const update=()=>{
          fields.hidden=Boolean(existing?.value);titles.required=!fields.hidden;
          const n=nameList().length;optional.hidden=n>1;
          ui.ok.textContent=fields.hidden?'关联原话':n>1?'开 '+n+' 条分支':'开分支';
          ui.say(fields.hidden?'将原话关联到所选阶段，不开新线。':n>1?'这些分支共用一个起点，分别推进。':'分支可以多次汇入主线，随时继续。');
        };
        titles.oninput=update;if(existing)existing.onchange=update;
        update();
      });
  }
  function adoption(id){
    const c=get();if(!c)return;
    const m=c.board.merges.find(m=>m.id===id);if(!m)return;
    open('这次汇入了什么','','汇入只记录采纳的成果，分支可以继续。',null,(box,ui)=>{
      explain(box,[...new Set([m.name,m.goal])].join(' · ')+' → 主线 · '+m.target);
      if(m.version)add(box,'strong',m.version);
      adoptionView(box,m,true);
      const row=add(box,'div','','route-row');
      button(row,'查看来源阶段',()=>{ui.close();select(m.from,m.job);},'source');
      button(row,'回到接收阶段',()=>{ui.close();select(m.to,m.decisionStage===m.to?m.decisionJob:undefined);},'target');
      button(row,'撤回本次汇入…',()=>open('撤回本次汇入','撤回汇入','保留原分支、讨论和其他汇入。',
        ()=>save(c,{action:'unmerge',point:m.from,merge:m.id},null,c.selected),fields=>{
          explain(fields,[m.name,m.version].filter(Boolean).join(' · ')+' → '+m.target);preview(fields,adoptionText(m));
        }),'unmerge');
    });
  }
  function merge(job){
    const c=get();if(!c||c.p.route==='main')return;
    const target=c.head('main');
    const last=job?.status==='complete'?job:c.latest(c.selected);
    let result,version,include;
    open('手动记录汇入','确认汇入','也可以直接和主控说「把这个结论汇入主线」，由主控说明采纳了什么。',
      ()=>save(c,{action:'merge',point:c.selected,target:target.id,result:result.value,version:version.value,
        job:include?.checked?last.id:undefined}),box=>{
        explain(box,c.label(c.selected)+' → 主线 · '+target.goal);
        result=field(box,'result','主线采用了什么',trim(job?.reply||c.p.decisions.at(-1)?.text,1200),
          {required:true,rows:4,limit:1200,hint:'例如，试玩版采用 90 秒无缝循环的营地配乐'});
        version=field(box,'version','版本或交付物名称（可选）','',{limit:120,hint:'例如，试玩版 v1'});
        if(last?.status==='complete'){
          include=check(box,'link','关联这条讨论回复',true);
          preview(box,last.reply);
        }
      });
  }
  function list(){
    const c=get();if(!c)return;
    open(c.board.title+' · 主控总览','','点进一条路线继续，其他分支的回复仍留在原点。',null,(box,ui)=>{
      control.overview(box,ui,c);
      for(const route of c.board.routes){
        const p=c.head(route.id),row=add(box,'div','','route-row'),items=c.board.points.filter(q=>q.route===route.id);
        const link=button(row,'',()=>{ui.close();select(p.id);},'jump');link.dataset.lane=route.id;
        link.classList.add('route-select');link.style.setProperty('--route-color',c.color(p));
        add(link,'strong',route.title+' · '+statuses[c.status(p)]);add(link,'span',p.goal);
        const count=c.board.merges.filter(m=>items.some(q=>q.id===m.from)).length;
        if(items.length>1||count)add(link,'span',items.length+' 个阶段'+(count?' · 已汇入 '+count+' 次':''));
        if(items.length>1)button(row,'全部阶段',()=>open(route.title,'','选择阶段回看讨论与来处。',null,(el,t)=>{
          for(const q of items){
            const ll=add(el,'div','','route-row');
            button(ll,q.goal+' · '+statuses[c.status(q)],()=>{t.close();select(q.id);},'jump').classList.add('route-select');
          }
        }),'stages');
        if(route.id==='main')continue;
        const toggle=button(row,c.prefs.hidden.includes(route.id)?'展开':'收起',()=>{
          const hidden=new Set(c.prefs.hidden);
          if(hidden.has(route.id))hidden.delete(route.id);else hidden.add(route.id);
          c.prefs.hidden=[...hidden];ui.close();
          const affected=c.ancestors(c.p).includes(route.id);
          if(affected&&hidden.has(route.id))select(route.parent);else changed(true);
        },'toggle');toggle.dataset.lane=route.id;
      }
    });
  }
  function optionsSheet(){
    const c=get();if(!c)return;
    let clean;
    open('点线显示','应用','选中项目阶段后，按 1 或 2 放入槽位。方向键可以换点。',()=>{
      c.prefs.clean=clean.checked;changed(true);
    },box=>{
      clean=check(box,'clean','隐藏项目线名，悬停时显示名称、目标和问题',c.prefs.clean);
      explain(box,'上方是项目阶段。实线是主线和工作分支，虚线是调研。菱形是一次成果汇入，可查看来处或撤回。');
      explain(box,'下方每条聊天按时间连起来，一个点是一轮对话。点开预览，点聊天名回到最新。预览不会开分支或更换主控。');
      explain(box,'用「选聊天」固定几条，也可以从左栏拖进来。清空选择只看项目阶段。');
      explain(box,'外圈标记你正在看的阶段。开口圆环表示主控正在处理，虚边表示排队或等回复，绿点提示新回复。暖黄色表示等你确认，红色表示受阻，打勾表示完成。');
      explain(box,'滚轮缩放，按住空格拖动画布。双击横向分隔条可以恢复区域高度。');
      button(box,'关联聊天原话…',()=>sources(),'sources');
      button(box,'把本阶段带到聊天草稿…',()=>sources(true),'handoff');
      button(box,'展开所有分支',()=>{c.prefs.hidden=[];changed(true);dialog.dismiss();},'expand');
    });
  }
  function detach(r){
    const c=get();if(!c)return;
    open('解除这段关联','解除关联','保留聊天里的原始消息。',()=>save(c,{action:'detach',point:c.selected,thread:r.thread,turn:r.turn}),
      box=>preview(box,r.user||r.assistant));
  }
  function sources(carry=false){
    const c=get();if(!c)return;
    let target,turn,threads=[],entry,attachTo,activeFetch=0;
    const draft=$('draft').value;
    const last=c.latest(c.selected),ref=c.p.refs.at(-1);
    const suggested=[c.board.title+' · '+c.lane(c.p).title,'阶段目标  '+c.p.goal,
      c.p.issue&&'当前问题  '+c.p.issue,...c.p.decisions.slice(-3).map(d=>'已确定  '+d.text),
      ...c.board.merges.filter(m=>m.to===c.selected&&!/^\d+$/.test(m.result)).slice(-3).map(m=>'已采用  '+m.name+' · '+m.result),
      last?.reply&&'讨论意见  '+last.reply,draft].filter(Boolean).join('\n\n');
    open(carry?'带到聊天':'关联聊天原话',carry?'加入聊天草稿':'关联原话',
      carry?'追加到目标聊天的草稿。你确认发送前，不会发出消息。':'只关联本项目中能核对的普通聊天回合。',()=>{
        const thread=threads.find(t=>t.id===target.value);
        if(!thread)throw Error('请选择本项目中的普通聊天。');
        if(carry)return handoff(c,thread,entry.value);
        if(!turn.value)throw Error('请选择要关联的原话。');
        const ref={thread:thread.id,turn:turn.value};
        return save(c,{action:'attach',ref,point:attachTo.value});
      },(box,ui)=>{
        ui.ok.disabled=true;
        if(carry)explain(box,c.label(c.selected));
        else attachTo=field(box,'point','关联到',c.selected,{choices:c.board.points.map(p=>[p.id,c.label(p.id)])});
        target=field(box,'thread',carry?'目标聊天':'来源聊天','',{choices:[['','正在读取聊天…']]});
        target.disabled=true;
        let quote,more;
        if(carry)entry=field(box,'carry','将要追加的内容',trim(suggested,12000),{rows:7,limit:12000,required:true});
        else{
          turn=field(box,'turn','当时说了什么','',{choices:[]});turn.disabled=true;
          quote=preview(box,'');quote.hidden=true;
          more=button(box,'更早的回合',()=>read(before),'earlier');more.hidden=true;
        }
        let before=null;
        const visible=new Map();
        function paint(){
          quote.textContent=visible.get(turn.value)||'';
          quote.hidden=!quote.textContent;ui.ok.disabled=!turn.value;
        }
        async function read(cursor=null){
          const thisFetch=++activeFetch;
          if(!cursor){visible.clear();turn.replaceChildren();quote.hidden=true;}
          more.hidden=true;turn.disabled=ui.ok.disabled=true;ui.say('正在读取回合…');
          try{
            const data=await api('history',{thread:target.value,cursor});
            if(!ui.current()||thisFetch!==activeFetch)return;
            for(const m of [...data.messages||[]].reverse()){
              if(!['user','userMessage'].includes(m.role)||!m.turnId||!m.text?.trim()||visible.has(m.turnId))continue;
              visible.set(m.turnId,m.text);
              turn.add(new Option(brief(m.text),m.turnId));
            }
            before=data.before!==cursor?data.before:null;more.hidden=!before;
            turn.disabled=!visible.size;turn.onchange=paint;paint();
            ui.say(visible.size?'保留原话、当时的回复和回到原聊天的入口。':'这一页没有可选的原话。');
          }catch(e){if(ui.current()&&thisFetch===activeFetch)ui.say(e.message,true);}
        }
        api('threads',{project:c.board.project}).then(data=>{
          if(!ui.current())return;
          threads=(data.threads||[]).filter(t=>t.source==='codex'&&!t.executionOnly&&!t.readOnly);
          target.replaceChildren(...threads.map(t=>new Option(t.title||'未命名聊天',t.id)));
          if(!threads.length){ui.say('这个项目暂无普通聊天。',true);return;}
          target.disabled=false;
          target.value=[carry&&ref?.thread,active()?.id,threads[0].id].find(id=>threads.some(t=>t.id===id));
          if(carry){ui.ok.disabled=false;return;}
          target.onchange=()=>read();read();
        }).catch(e=>{if(ui.current())ui.say(e.message,true);});
      });
  }
  function parallel(){
    const c=get();if(!c)return;
    const batch=sharedBatch(c);
    if(batch?.execution&&c.board.routes.length===1){
      const inputs=[];
      open('一次交办多项','开始执行','同一聊天中每项各用一次 Codex。项目文件分别写回，不会另开聊天。',()=>{
        const items=inputs.map(el=>el.value.trim()).filter(Boolean).map(text=>({point:c.selected,text}));
        if(items.length<2)throw Error('请至少填写两项。');
        return batch.submit(items);
      },(box,ui)=>{
        add(box,'strong',batch.title+' · '+model().label);
        const update=()=>{
          const n=inputs.filter(el=>el.value.trim()).length;
          ui.ok.disabled=n<2;ui.ok.textContent=n?'执行 '+n+' 项':'开始执行';
        };
        const more=button(box,'再加一项',()=>append().focus(),'add-task');
        function append(){
          const code=String.fromCharCode(65+inputs.length);
          const input=field(box,'task'+code,'任务 '+code,'',{rows:2,limit:3500,hint:'这一项要完成什么？'});
          input.oninput=update;inputs.push(input);
          box.append(more);more.hidden=inputs.length>=5;
          return input;
        }
        append();append();append();update();
        explain(box,'也可在总控框逐条发送，或按「A：任务」「B：任务」分行填写。');
      });
      return;
    }
    const choices=c.board.routes.map(r=>c.head(r.id)).filter(p=>allowed(c,p)||batch&&p.status!=='done'&&
      ['execution','joint','original','controller','routing'].includes(c.latest(p.id)?.mode)),rows=[];
    let sync;
    const m=model();
    const execute=batch?.execution;
    open(execute?'多项并行执行':batch?'总控并行处理':'并行讨论',execute?'开始执行':'开始讨论',
      execute?'每项单独调用一次本机 Codex，在项目副本里工作。结果回到这条总控聊天。':batch?'每题一次独立分析，整组共用一轮原聊天。':'分别回复到各自的阶段。每个问题只调用一次模型。',()=>{
      const items=rows.filter(r=>r.checkbox.checked).map(r=>({point:r.point,text:r.input.value}));
      if(items.length<2||items.length>5)throw Error('请选 2 至 5 个不同的阶段。');
      if(!m.id)throw Error('请先选择可用模型。');
      if(execute||sync?.checked)return batch.submit(items);
      return save(c,{action:'discuss',mode:'parallel',items,model:m.id,...m.options});
    },(box,ui)=>{
      if(choices.length<2){
        ui.ok.disabled=true;explain(box,'至少需要两条可讨论的路线。可以先开分支，或者等待正在进行的讨论结束。');return;
      }
      if(batch&&!execute)sync=check(box,'sync','同步到「'+batch.title+'」并交原聊天处理',true);
      explain(box,'选 2 到 5 个阶段。使用 '+(m.label||'所选模型')+(execute?'。各项完成后分别写回，文件冲突时保留副本。':batch?'。取消勾选后只在项目内讨论。':'，只讨论，不派发。'));
      const update=()=>{
        const n=rows.filter(r=>r.checkbox.checked).length;
        for(const {input,checkbox} of rows){input.hidden=!checkbox.checked;input.required=checkbox.checked;checkbox.disabled=!checkbox.checked&&n>=5;}
        ui.ok.disabled=n<2||n>5||!m.id;
        ui.ok.textContent=execute?'执行 '+n+' 项':sync?.checked?(n?'提交 '+n+' 个问题':'并行提问'):n?'开始 '+n+' 路讨论':'开始讨论';
      };
      if(sync)sync.onchange=update;
      for(const p of choices){
        const row=add(box,'div','','route-prompt');
        const checkbox=check(row,'point',c.label(p.id),c.slots.includes(p.id)||c.selected===p.id);
        checkbox.value=p.id;
        const input=add(row,'textarea');input.rows=2;input.maxLength=5000;input.name='question';
        input.setAttribute('aria-label',c.label(p.id));input.placeholder=execute?'这个阶段要完成什么？':'这个阶段要讨论什么？';
        checkbox.onchange=update;rows.push({input,checkbox,point:p.id});
      }
      update();
    });
  }
  function confirmDiscussion(c,effect,payload,clear){
    const wait=payload.mode==='wait',both=payload.mode==='collaborate';
    const peer=c.label(effect.peer);
    open(wait?'等指定回复再讨论':both?'两点一起协作':'单向借鉴',wait?'确认等待':both?'确认两点协作':'确认借鉴',
      wait?'只等这一次。对方失败或中止，当前问题不会继续发送。':
        both?'两个点会分别参考对方并各自回复。':'只向借鉴方提问，另一点不产生新回复。',
      ()=>save(c,payload,clear),box=>{
        add(box,'strong',c.label(effect.point));
        explain(box,(wait?'等待  ':both?'一起协作  ':'借鉴  ')+peer);
        if(wait)preview(box,c.latest(effect.peer).input);
        preview(box,payload.items[0].text);explain(box,model().label+' · 只讨论，不执行任务');
      });
  }
  function cancel(j){
    const c=get();if(!c)return;
    if(j.execution){
      open('停止这项执行','确认停止','只停止这一项，其他独立任务继续。本项尚未写回的改动将丢弃。',()=>{
        if(get()?.board.inboxThread!==j.thought.thread)throw Error('聊天已切换，请重新核对。');
        return save(c,{action:'cancel',thread:j.thought.thread,point:j.stage,job:j.id});
      },box=>preview(box,j.input));
      return;
    }
    if(j.controller?.queued){
      open(j.peers.length?'撤回原聊天中的这一组':'撤回这条排队消息','确认撤回',
        '只撤回尚未开始的原聊天消息。已收到的分析保留，其他回合继续。',()=>{
          if(get()?.board.inboxThread!==j.controller.thread)throw Error('聊天已切换，请重新核对。');
          return save(c,{action:'withdraw',thread:j.controller.thread,job:j.thought?.lead||j.id});
        },box=>preview(box,j.input));
      return;
    }
    if(j.mode==='joint'||j.mode==='routing'){
      open(j.mode==='routing'?'停止这次分工':j.peers.length?'停止这组并行分析':'停止这个问题','确认停止','保留原问题和已收到的分析，不再提交这次原聊天消息。其他消息继续。',
        ()=>save(c,{action:'cancel',point:j.stage,job:j.id}),box=>preview(box,j.input));
      return;
    }
    open('取消这次等待','确认取消','保留原问题，不影响另一点正在进行的工作。',
      ()=>save(c,{action:'cancel',point:c.selected,job:j.id}),box=>preview(box,j.input));
  }
  function pocket(i){
    const c=get();if(!c)return;
    open(i?'放入右槽':'放入左槽','','选点不会发送。两点入槽后，发消息时主控会自动判断分工。',null,(box,ui)=>{
      for(const p of c.board.points.slice().reverse()){
        const row=add(box,'div','','route-row');
        button(row,c.label(p.id)+' · '+statuses[c.status(p)],()=>{ui.close();slot(p.id,i);},'slot').classList.add('route-select');
      }
    });
  }
  $('route-home').onclick=()=>{const c=get();if(c)select(c.head('main').id);};
  $('route-status').onclick=status;
  $('route-advance').onclick=()=>edit(true);
  $('route-edit').onclick=()=>edit();
  $('route-branch').onclick=()=>branch();
  $('route-merge').onclick=()=>merge();
  $('route-list').onclick=list;
  $('route-parallel').onclick=parallel;
  $('route-options').onclick=optionsSheet;
  $('route-names').onclick=()=>{const c=get();if(c){c.prefs.clean=!c.prefs.clean;changed(true);}};
  $('route-sources').onclick=()=>sources();
  $('route-record').onclick=()=>decision();
  $('route-handoff').onclick=()=>sources(true);
  return {edit,decision,branch,merge,adoption,openOriginal:control.openOriginal,stopControl:control.stopControl,resume:control.resume,detach,confirmDiscussion,pocket,cancel,sources,list,sourceJump,addToDraft,keep:changed};
}
