// Every question has its own identity, even when several are on the same stage.
// The card being read, the question being replied to and the recipient are separate.
import {$,add,button,explain,field} from './project-sheets.js';
import {working} from './project-layout.js';
import {renderRichText} from './rich-text.js';
import {executionStatus,executionView} from './project-execution.js';
import {effortCaption} from './model-options.js';

export const shortTitle=s=>String(s||'附件').trim().replace(/\s+/g,' ').slice(0,42);
export const activity=j=>{
  if(j.execution)return executionStatus(j);
  const t=j.thought;
  if(!working(j))return {failed:'未完成',interrupted:'已中断',complete:'已回复',cancelled:'已取消'}[j.status]||'';
  if(j.mode==='routing')return j.status==='queued'?'待识别':'识别分工中';
  if(t?.analysis)return j.controller?.turn?'正式回复中':j.controller?.queued?'分析已回 · 已排队':'分析已回';
  if(j.mode==='joint')return t?.error?'分析未完成':t?.began?'分析中':j.status==='queued'?'等分析空位':'启动分析';
  if(j.controller?.queued)return '原聊天排队';
  return j.controller?.turn?'原聊天回复中':'核对送达';
};
export function thoughtView(root,j){
  if(j.execution)return executionView(root,j);
  const t=j.thought;if(!t)return;
  if(t.analysis){
    const box=add(root,j.reply?'details':'section','','route-analysis');
    const caption=add(box,j.reply?'summary':'div');
    add(caption,'strong','并行分析');
    add(caption,'span',[t.effort&&effortCaption(t.effort),t.speed==='fast'?'快速':'','未调用工具'].filter(Boolean).join(' · '));
    const content=add(box,'div','','rich-text');renderRichText(content,t.analysis);
  }else if(t.error)explain(root,t.error);
  if(j.reply)add(root,'strong','原聊天正式回复','route-final-label');
}

export function projectInbox({get,source,reply,open,cancel,restore,share,hasDraft}){
  let chosen='',currentThread='',position=0,expanded;
  let adjust,original;
  window.addEventListener('resize',()=>adjust?.());
  function render(pane,c){
    adjust=original=null;
    const thread=source()?.thread;
    if(!thread||thread!==c.board.inboxThread)return;
    if(thread!==currentThread){chosen='';currentThread=thread;position=0;expanded=undefined;}
    const rows=(c.board.inbox||[]).filter(j=>c.stage(j.stage)&&(c.p.route==='main'||j.stage===c.selected));
    const busy=rows.filter(working);
    if((!busy.length||rows.length<2)&&!rows.some(r=>r.thought||r.controller?.queued||hasDraft(c,r)))return;
    const list=rows;
    if(!list.length)return;
    const box=add(pane,'section','','route-inbox');
    box.setAttribute('aria-label','本聊天的总控问题');
    const bar=add(box,'header');
    add(bar,'strong','总控');
    const ready=busy.filter(j=>j.thought?.analysis).length;
    const running=busy.filter(j=>j.execution&&j.status==='running').length;
    const counts=add(bar,'span',busy.length?[running&&(running===1?'1 项执行中':running+' 项同时执行'),busy.length>running&&(busy.length-running)+' 项处理中',ready&&ready+' 项分析已回'].filter(Boolean).join(' · '):'最近回复');
    if(list.some(j=>j.execution)){
      box.dataset.execution='';
      const toggle=button(bar,'',()=>{
        expanded=!box.hasAttribute('data-max');
        size();pane.scrollTop=0;
      },'expand-hub');
      function size(){
        const full=expanded??(innerHeight<=550&&c.board.points.length===1);
        box.toggleAttribute('data-max',full);
        toggle.textContent=full?'还原画布':'展开总控';
        toggle.setAttribute('aria-expanded',String(full));
      }
      adjust=()=>{if(box.isConnected)size();};
      size();
    }
    const strip=add(box,'div','','route-questions');
    // An active turn owned by Codex has no local job id. Display it once,
    // but never attach a sibling's reply, cancel or writeback controls.
    if(box.hasAttribute('data-execution')&&c.p.route==='main'){
      const summary=counts.textContent;
      const chip=button(strip,'',()=>open({thread}),'view-running');
      chip.dataset.busy='true';chip.dataset.ready='false';
      chip.style.setProperty('--branch','var(--accent)');
      const title=add(chip,'span');
      add(chip,'small','原聊天处理中 ↗');
      original=()=>{
        const active=source();
        const turn=active?.thread===thread&&active.busy&&active.expected;
        chip.hidden=!turn||list.some(j=>j.controller?.turn===turn);
        counts.textContent=chip.hidden?summary:busy.length?'原聊天进行中 · '+summary:'原聊天进行中';
        if(chip.hidden){title.textContent=chip.title='';return;}
        const input=active.turns?.find(t=>t.id===turn)?.user?.text;
        title.textContent=input?shortTitle(input):'Codex 原聊天';
        chip.title='查看原聊天'+(input?'\n'+input:'');
      };
      original();
    }
    const byId=id=>list.find(j=>j.id===id);
    // A late A must not replace the B that is being read.
    const current=byId(chosen)||busy.find(j=>j.thought?.analysis)||busy[0]||list[0];
    function choose(j){
      chosen=j.id;position=strip.scrollLeft;
      const now=get();if(!now||now.board.inboxThread!==thread)return;
      box.remove();render(pane,now);pane.scrollTop=0;
      pane.querySelector('.route-questions [aria-pressed=true]')?.focus({preventScroll:true});
    }
    for(const j of list){
      const chip=button(strip,'',()=>choose(j),'question');
      chip.dataset.question=j.id;chip.dataset.busy=String(working(j));
      chip.setAttribute('aria-pressed',String(j.id===current?.id));
      chip.style.setProperty('--branch',c.color(c.stage(j.stage)));
      const label=activity(j)+(hasDraft(c,j)?' · 追问草稿':'');
      chip.dataset.ready=String(Boolean(j.thought?.analysis||j.reply&&j.status==='complete'));
      chip.dataset.state=j.status;
      const lane=c.lane(c.stage(j.stage));
      const documents=(j.files||[]).map(f=>f.name).join('、');
      add(chip,'span',shortTitle([j.input,documents].filter(Boolean).join(' · ')));
      add(chip,'small',(lane.id==='main'?'':lane.title.slice(0,7)+' · ')+label);
      chip.title=c.label(j.stage)+' · '+label+'\n'+j.input+(documents?'\n'+documents:'');
    }
    strip.onscroll=()=>{position=strip.scrollLeft;};
    const j=current;
    const body=add(box,'div','','route-focus');
    body.dataset.questionView=j.id;
    const tools=add(body,'div','','route-focus-actions');
    const label=add(tools,'span',c.label(j.stage));
    label.style.color=c.color(c.stage(j.stage));
    if(j.thought?.parent&&byId(j.thought.parent))
      button(tools,'查看前问',()=>choose(byId(j.thought.parent)),'parent');
    if(j.execution&&j.status==='complete'&&j.reply)button(tools,'带回原聊天',()=>share(j),'share-execution');
    if(j.execution&&working(j)&&j.execution.step!=='正在写回')
      button(tools,'停止这项',()=>cancel(j),'stop-execution');
    if(['joint','routing'].includes(j.mode)&&working(j))
      button(tools,j.peers.length?'取消本组':'停止本题',()=>cancel(j),'stop-question');
    if(j.controller?.queued)
      button(tools,j.peers.length?'撤回本组':'撤回排队',()=>cancel(j),'withdraw-question');
    if(j.controller?.message||j.controller?.queued)button(tools,j.controller.message?'原话':'查看聊天',()=>open(j.controller),'original-question');
    if(j.mode!=='routing'&&!['cancelled','failed','interrupted'].includes(j.status)&&c.stage(j.stage).status!=='done')
      button(tools,hasDraft(c,j)?'继续追问':'追问这条',()=>{chosen=j.id;reply(j);},'reply-question');
    else if((!j.reply||j.execution)&&!working(j))button(tools,'恢复原稿',()=>restore(j),'restore-question');
    if(j.input)add(body,'p',j.input,'route-text');
    if(j.files?.length)explain(body,(j.execution?'本项附件 · ':'交给原聊天的附件 · ')+j.files.map(f=>f.name).join('、'));
    thoughtView(body,j);
    if(j.reply){const result=add(body,'div','','rich-text');renderRichText(result,j.reply);}
    if(j.error)explain(body,j.error);
    if(working(j)){
      const status=j.execution?'可以继续输入下一项。':j.mode==='routing'?'正在判断分工，可继续提交其他问题。':j.mode==='joint'?(j.thought?.ended?'这条分析已结束，正在等同组结果。':'可继续输入下一个问题。'):
        j.controller?.queued?'已交原聊天队列，等待 Codex 开始这轮。':j.progress?.label||activity(j);
      if(!j.error||!j.controller?.queued)explain(body,status);
      const partial=add(body,'p',j.progress?.text?.slice(-560)||'','route-live-preview');partial.hidden=!partial.textContent;
    }
    pane.prepend(box);
    strip.scrollLeft=position;
    if(chosen&&current.id===chosen){
      const chip=strip.querySelector('[aria-pressed=true]');
      if(chip&&(chip.offsetLeft-strip.offsetLeft<position||chip.offsetLeft-strip.offsetLeft+chip.offsetWidth>position+strip.clientWidth))
        strip.scrollLeft=chip.offsetLeft-strip.offsetLeft;
    }
    return list;
  }
  function updateLive(){
    const view=$('route-detail').querySelector('[data-question-view]');
    const partial=view?.querySelector('.route-live-preview');
    if(!partial)return;
    const job=get()?.board.inbox?.find(r=>r.id===view.dataset.questionView);
    if(!job||!working(job))return;
    const text=job.progress?.text?.slice(-560)||'';
    if(text!==partial.textContent){partial.textContent=text;partial.hidden=!text;}
  }
  return {render,updateLive,historyChanged(){original?.();},reset(){chosen='';currentThread='';position=0;expanded=undefined;adjust=original=null;},focus(id){chosen=id;position=0;}};
}

// The model selected for the original chat remains authoritative. A separate
// effort is opt-in, scoped to that model and thread, never a silent fallback.
export function analysisSettings({settings,source,model,short,effort,speed,saving,dialog,persist,refresh,enabled}){
  const action=$('analysis-settings');
  action.hidden=!enabled||!source?.thread||!model;
  if(action.hidden)return {};
  const prefs=settings.projectAnalysis||{};
  const key=JSON.stringify([source.thread,model.id]);
  const chosen=prefs[key]||'follow';
  const choices=(short?.supportedReasoningEfforts||[]).map(r=>r.reasoningEffort)
    .filter(level=>!short.controllerEfforts?.includes(level));
  const assigned=chosen==='follow'?effort:chosen;
  const allowed=Boolean(short&&chosen!=='off'&&(!assigned||choices.includes(assigned))&&
    (speed!=='fast'||short.serviceTiers?.some(x=>x.id==='priority')));
  const label=chosen==='off'?'启用分析':allowed?'分析设置':'并行分析';
  action.textContent=label;
  action.title=allowed?'忙时每题另用一次分析。可调整分析档位或关闭额外分析。':'原聊天保持当前设置。为单独分析选择可用档位。';
  action.disabled=saving;
  action.onclick=()=>{
    let choice;
    dialog.open('并行分析设置','保存设置','只对这条聊天和当前型号生效。不会修改原聊天的推理或速度。',async()=>{
      if(!choice?.value)throw Error('请选择分析档位。');
      const previous=prefs[key];settings.projectAnalysis=prefs;
      if(choice.value==='follow')delete prefs[key];else prefs[key]=choice.value;
      if(!await persist()){
        if(previous)prefs[key]=previous;else delete prefs[key];
        throw Error('未保存，原设置保持不变。');
      }
      refresh();
    },box=>{
      add(box,'strong',source.title+' · '+model.label);
      const name=effortCaption(effort)||'默认';
      const follows=!short||effort&&!choices.includes(effort)?'跟随原聊天（'+name+' 暂不能单独分析）':'跟随原聊天 · '+name;
      choice=field(box,'analysisEffort','并行分析使用的推理档位',chosen,{
        choices:[['follow',follows],...choices.map(v=>[v,effortCaption(v)]),['off','关闭额外分析，只发原聊天']]});
      if(!choices.length)explain(box,'当前型号未提供额外分析档位，可刷新模型目录或切换支持的型号。');
      explain(box,'直接提问即可。已有分支可写成「音效：调低背景声」，每行一个分支，最多五个。点「追问这条」只跟进指定问题。');
      explain(box,'空闲时普通问题直接交给原聊天。忙时、分工和指定追问会按题额外调用同一型号，最多同时分析五题。双槽或提及两个分支时，识别分工可能另用一次低推理。');
      explain(box,'分析不会使用工具或读取附件。原聊天按回合处理正式操作，文件只交原聊天。选「仅当前点」可让这条消息跳过分工和额外分析。');
    });
  };
  return {allowed,override:allowed&&chosen!=='follow'?chosen:null};
}
