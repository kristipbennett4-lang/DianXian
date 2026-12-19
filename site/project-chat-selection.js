// The only durable data here is a list of ordinary thread IDs per local project.
// Missing means follow the sidebar. [] is an explicit stage-only view.
import {$,add,button} from './project-sheets.js';

const unique=ids=>[...new Set(ids.filter(id=>typeof id==='string'&&id))];
const normalize=s=>String(s||'').normalize('NFKC').toLocaleLowerCase().trim();

export function projectChatSelection({get,state,settings,persist,dialog,canOrganize,formatTime,onChange,report}){
  const trigger=$('route-chats'),back=$('route-chat-back');
  let peek=null;
  function members(all=false){
    const key=state.project;
    const group=state.projects.find(p=>p.id===key);
    const rows=state.directory?.[key]?.threads??state.threads??[];
    const rank=new Map((group?.threadOrder||[]).map((id,i)=>[id,i]));
    const local=row=>row?.source==='codex'&&(!row.projectId||row.projectId===key)&&
      (!state.directory||state.locations.get(row.id)?.project===key)&&canOrganize(row);
    const available=rows.filter(local);
    if(!state.directory&&local(state.active)&&!available.some(t=>t.id===state.active.id))available.unshift(state.active);
    available.sort((a,b)=>(rank.get(a.id)??rank.size)-(rank.get(b.id)??rank.size));
    const origins=settings.projectPreviewOrigins?.[key]||{};
    if(state.directory){
      for(const project of state.projects){
        if(project.id===key||project.source!=='codex'||project.unassigned)continue;
        for(const t of state.directory[project.id]?.threads||[]){
          if(!all&&origins[t.id]!==project.id)continue;
          if(t.source!=='codex'||!canOrganize(t)||t.executionOnly||state.locations.get(t.id)?.project!==project.id||
            t.projectId&&t.projectId!==project.id)continue;
          available.push({...t,previewProject:project.id,title:project.title+' / '+(t.title||'未命名聊天')});
        }
      }
    }
    const titles=new Map();
    for(const t of available){
      const k=normalize(t.title);
      titles.set(k,(titles.get(k)||0)+1);
    }
    return new Map(available.map(t=>[t.id,titles.get(normalize(t.title))>1?
      {...t,title:(t.title||'未命名聊天')+' · '+t.id.slice(-8)}:t]));
  }
  function scope(){
    const project=state.project,rows=members(),active=rows.get(state.active?.id);
    const raw=settings.projectChats?.[project];
    const saved=Array.isArray(raw)?unique(raw):null;
    const temporary=Boolean(saved&&active&&peek?.project===project&&peek.thread===active.id&&!saved.includes(active.id));
    const wanted=saved&&!temporary?saved:active?[active.id]:[];
    const origins=settings.projectPreviewOrigins?.[project]||{};
    const selected=wanted.map(id=>rows.get(id)).filter(t=>t&&(!origins[t.id]||origins[t.id]===t.previewProject));
    return {project,rows,active,saved,temporary,selected,missing:wanted.length-selected.length};
  }
  function update(s){
    const n=s.selected.length;
    const note=s.temporary?'临时查看':s.saved?'已固定':'跟随左栏';
    $('route-chat-count').textContent=s.temporary?'临时':String(n);
    trigger.title=note+' · '+n+' 条聊天。选择要显示的聊天，项目阶段保持不变。';
    trigger.setAttribute('aria-label','选聊天，'+note+'，'+n+' 条');
    trigger.toggleAttribute('data-fixed',Boolean(s.saved&&!s.temporary));
    back.hidden=!s.temporary;
    back.title=back.ariaLabel=s.saved?.length?'返回已选的 '+s.saved.length+' 条聊天':'只看项目阶段';
    back.querySelector('span').textContent=s.saved?.length?'返回已选':'只看阶段';
  }
  function follow(project,thread){
    peek={project,thread};
    if(get())onChange(thread);
  }
  async function save(project,ids){
    if(!get()||state.project!==project)throw Error('项目已切换，请重新选择聊天。');
    const before=settings.projectChats,rows=members(true);
    const prior=settings.projectPreviewOrigins;
    const links=Object.fromEntries((ids||[]).filter(id=>rows.get(id)?.previewProject).map(id=>[id,rows.get(id).previewProject]));
    if(ids&&ids.some(id=>!rows.has(id)))throw Error('聊天已移出或暂时无法核对，请重新打开选择。');
    const next={...before};
    if(ids===null)delete next[project];else next[project]=unique(ids);
    settings.projectChats=next;
    if(Object.keys(links).length||prior?.[project]){
      settings.projectPreviewOrigins={...prior,[project]:links};
      if(!Object.keys(links).length)delete settings.projectPreviewOrigins[project];
    }
    if(!await persist()){
      if(settings.projectChats===next){
        settings.projectChats=before;settings.projectPreviewOrigins=prior;
      }
      throw Error('未能保存选择，原来的聊天范围已保留。');
    }
    if(settings.projectChats!==next||!get()||state.project!==project)return;
    peek=null;onChange();
  }
  function open(){
    if(!get())return;
    const {project,active,saved,temporary}=scope(),rows=members(true);
    const selected=new Set((saved??(active?[active.id]:[])).filter(id=>rows.has(id)));
    let following=saved===null;
    const history=settings.mapThreadSelection?.[project];
    const imported=Array.isArray(history)&&settings.mapProjects?.includes(project)?
      unique(history).filter(id=>rows.has(id)):[];
    const list=[...rows.values()].sort((a,b)=>Number(b.id===active?.id)-Number(a.id===active?.id)||
      Number(selected.has(b.id))-Number(selected.has(a.id)));
    const name=get().board.title;
    dialog.open('选聊天 · '+name,'应用','',()=>save(project,following?null:[...selected]),(box,ui)=>{
      const bar=add(box,'div','','track-choices');
      const follow=button(bar,'跟随左栏',()=>set(active?[active.id]:[],true),'follow-chat');
      const fixed=button(bar,'自己选',()=>set([...selected]),'fixed-chats');
      if(imported.length)button(bar,'沿用「回合」的 '+imported.length+' 条',()=>set(imported),'import-chats');
      button(bar,'清空',()=>set([]),'clear-chats');
      let allProjects=list.some(t=>t.previewProject&&selected.has(t.id));
      const cross=list.some(t=>t.previewProject)?button(bar,'其他项目',()=>{
        allProjects=!allProjects;paint();
      },'other-projects'):null;
      if(cross)cross.title='显示其他项目的普通本机聊天，只供预览';
      const search=add(box,'input');search.type='text';search.name='chat-search';
      search.placeholder='搜索本项目的 '+list.length+' 条聊天';
      search.setAttribute('aria-label','按聊天名称搜索');search.autocomplete='off';
      search.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)e.preventDefault();};
      const results=add(box,'section','','track-results');
      const linked=state.projects.find(p=>p.id===project)?.linkedProjectId;
      const count=linked&&state.projects.find(p=>p.id===linked)?.count;
      if(count)add(box,'p','这里列出本机普通聊天。另有 '+count+' 条云端聊天，可在左栏查看同步情况。','route-muted');
      const inputs=new Map();
      for(const row of list){
        const label=add(results,'label','','route-choice');
        const pick=add(label,'input');pick.type='checkbox';pick.value=row.id;pick.name='chat';
        const title=row.title||'未命名聊天';
        const copy=add(label,'span',title);copy.title=title;
        if(row.previewProject)add(label,'small','跨项目 · 只读');
        else if(row.id===active?.id)add(label,'small',temporary?'临时查看':'当前聊天');
        else if(row.updatedAt)add(label,'time',formatTime(row.updatedAt));
        inputs.set(row.id,{pick,label,text:normalize(title)});
        pick.onchange=()=>{
          following=false;
          if(pick.checked)selected.add(row.id);else selected.delete(row.id);
          paint();
        };
      }
      const empty=add(results,'p',list.length?'没有匹配的聊天':'这个项目还没有可显示的本机聊天。','route-muted');
      function set(ids,automatic=false){
        following=automatic;selected.clear();for(const id of ids)selected.add(id);
        search.value='';paint();results.scrollTop=0;
      }
      function paint(){
        const filter=normalize(search.value);
        let visible=0;
        cross?.setAttribute('aria-pressed',String(allProjects));
        search.placeholder=allProjects?'搜索项目和聊天':'搜索本项目的聊天';
        for(const [id,{pick,label,text}] of inputs){
          pick.checked=selected.has(id);label.hidden=Boolean(filter&&!text.includes(filter)||!allProjects&&rows.get(id).previewProject&&!selected.has(id));
          if(!label.hidden)visible++;
        }
        empty.hidden=Boolean(visible);
        follow.setAttribute('aria-pressed',String(following));
        fixed.setAttribute('aria-pressed',String(!following));
        ui.say(following?'点左栏聊天就显示这一条。勾选可固定多条。':
          selected.size?'已选 '+selected.size+' 条。只改变显示，不开分支或切换主控。':'只显示项目阶段，不删除任何聊天。');
      }
      search.oninput=paint;paint();
    });
  }
  function drop(items){
    if(!get())return;
    const {project,saved,selected}=scope(),rows=members(true);
    if(!items.length||items.some(t=>!rows.has(t.id)||(rows.get(t.id).previewProject||project)!==t.project)){
      report('请拖入可核对的本机普通聊天。派发任务请在执行记录里查看。',true);return;
    }
    const previous=saved?saved.filter(id=>rows.has(id)):selected.map(t=>t.id);
    save(project,[...previous,...items.map(t=>t.id)]).catch(e=>report(e.message,true));
  }
  back.onclick=()=>{peek=null;onChange();};
  trigger.onclick=open;
  return {scope,follow,update,open,drop};
}
