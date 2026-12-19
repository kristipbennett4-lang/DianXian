import {add,button,explain} from './project-sheets.js';
import {discussion,rulesFor,possibleShifts,topicMode} from './discussion.js';
import {dispatchStatus} from './dispatched-map.js';

const phrase=text=>Array.from(String(text||'').replace(/\s+/gu,' ').trim()).slice(0,72).join('');
function suggestions(turns,rules,mode){
  const plan=discussion(turns,rules,null,mode==='manual'?'manual':'ask');
  return [...plan.groups,...possibleShifts(turns,plan,rules)].sort((a,b)=>b.from-a.from);
}
// Inspect only the ordinary conversation which is already on screen. No
// project-wide scan, model inference, or importing by approximate title.
export function recentTopics(parent,c,source,settings,actions,select){
  parent.replaceChildren();parent.hidden=true;
  if(!source?.turns?.length)return;
  const {thread,title}=source;
  const turns=source.turns.slice(-100);
  const rules=rulesFor(settings,thread);
  const linked=new Map();
  for(const stage of c.board.points)for(const ref of stage.refs)if(ref.thread===thread)linked.set(ref.turn,stage);
  const choices=suggestions(turns,rules,topicMode(settings)).filter(g=>!linked.has(g.start)&&turns[g.from]?.user?.id).slice(0,3);
  if(!choices.length&&!linked.size)return;
  parent.hidden=false;
  explain(parent,'来自「'+title+'」');
  const known=[...new Set(linked.values())].filter(p=>p.id!==c.selected);
  if(known.length){
    const linkedRow=add(parent,'div','','route-note');
    for(const item of known.slice(-4))button(linkedRow,'回到 '+c.label(item.id),()=>select(item.id),'known').style.color=c.color(item);
  }
  for(const g of choices){
    const turn=turns[g.from],origin=turns[g.parent];
    const row=add(parent,'div','','route-proposal');
    const copy=add(row,'div');
    add(copy,'strong',g.title);explain(copy,phrase(turn.user?.text));
    button(row,g.manual?'接到点线…':'查看转向…',()=>actions.branch({title:g.title,ref:{thread,turn:turn.id},quote:turn.user?.text,
      origin:origin?{thread,turn:origin.id}:null,context:origin?.assistant?.text||origin?.user?.text,
      answer:turn.assistant?.text}),'suggestion');
  }
}
export function promptBranch(parent,c,settings,actions,jobs){
  if(topicMode(settings)==='manual'||jobs.length<2)return;
  const turns=jobs.filter(j=>j.status==='complete').reverse().map(j=>({
    id:j.id,user:{text:j.input},assistant:{text:j.reply},job:j}));
  const choice=suggestions(turns,[],'ask').find(g=>g.to===turns.length-1);
  if(!choice||c.board.routes.some(r=>r.originJob===choice.start))return;
  const job=turns[choice.from].job;
  if(c.prefs.ignored?.includes(job.id))return;
  const row=add(parent,'div','','route-proposal');
  const text=add(row,'div');add(text,'strong','可能转向 · '+choice.title);explain(text,phrase(job.input));
  button(row,'单独推进…',()=>actions.branch({title:choice.title,job}),'split-topic');
  button(row,'留在原点',()=>{
    c.prefs.ignored=[...c.prefs.ignored||[],job.id].slice(-100);actions.keep();row.remove();
  },'keep-topic');
}
// A job can be shown next to a quote only with an exact thread AND turn.
// If all we know is the source chat, the work remains in the history drawer.
export function workForQuote(parent,ref,api){
  const results=add(parent,'section');
  const show=button(parent,'核对这一回合的执行记录',async()=>{
    show.disabled=true;results.replaceChildren();
    try{
      const data=await api('dispatched',{thread:ref.thread});
      if(!parent.isConnected)return;
      if(data.unavailableSources?.includes(ref.thread)||data.deniedSources?.includes(ref.thread))throw Error('暂时无法核实这个回合的执行来源。');
      const found=new Map();
      for(const task of data.tasks||[])found.set(task.id,{task});
      for(const lane of data.lanes||[])if(lane.dispatch)found.set(lane.dispatch.id,{task:lane.dispatch,lane});
      let n=0;
      for(const {task,lane} of found.values()){
        if(task.sourceThread!==ref.thread||task.sourceTurn!==ref.turn)continue;
        n++;
        const entry=add(results,'details');
        add(entry,'summary',(task.taskTitle||lane?.title||task.title||'执行任务')+' · '+dispatchStatus(task.status));
        const reply=lane?.turns?.filter(t=>t.assistant?.text).at(-1)?.assistant.text;
        if(reply)add(entry,'p',reply,'route-text');else explain(entry,'没有已核实的回件正文。');
      }
      if(!n)explain(results,'没有能精确对应到这一回合的记录。回合视图可按来源聊天查看全部执行记录。');
      show.textContent='重新核对执行记录';
    }catch(e){explain(results,e.message);}
    finally{show.disabled=false;}
  },'work');
}
