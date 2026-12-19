const paths = {
  bookmark:'<path d="M5.5 16.5V4.8a1.3 1.3 0 0 1 1.3-1.3h6.4a1.3 1.3 0 0 1 1.3 1.3v11.7L10 13.4z"/>',
  edit: '<path d="M11.7 4H5a1.5 1.5 0 0 0-1.5 1.5V15A1.5 1.5 0 0 0 5 16.5h9.5A1.5 1.5 0 0 0 16 15V9.7"/><path d="m9 11 1-3 5.2-5.2 2 2L12 10z"/>',
  pet: '<path d="M6 6 4 3 3 8v5a5 5 0 0 0 5 4h4a5 5 0 0 0 5-4V8l-1-5-2 3z"/><path d="M7 11h.1m5.9 0h.1M9 14h2"/>',
  schedule: '<rect x="3.5" y="5" width="13" height="12" rx="2"/><path d="M7 3v4m6-4v4m-6 5 2 2 4-4"/>',
  spaces: '<rect x="3" y="6.5" width="10" height="10" rx="2"/><path d="M7 3.5h7.5A2.5 2.5 0 0 1 17 6v7"/>',
  plugin: '<path d="M14 7a5 5 0 1 0 1 7l2-3V9m-5 1h3M7.5 10H10"/>',
  review: '<circle cx="6" cy="4" r="1.7"/><circle cx="6" cy="15.5" r="1.7"/><circle cx="14" cy="12" r="1.7"/><path d="M6 6v7.8m0-5c5 0 8 .3 8 1.6"/>',
  more: '<circle cx="6" cy="6" r="1.5"/><circle cx="14" cy="6" r="1.5"/><circle cx="6" cy="14" r="1.5"/><circle cx="14" cy="14" r="1.5"/>',
  folder: '<path d="M3 7V5a1.4 1.4 0 0 1 1.4-1.4h4L10 5.5h5.5A1.5 1.5 0 0 1 17 7v7.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 3 14.5zM3 8h14"/>',
  folderOpen: '<path d="M3 15.5V5.2A1.2 1.2 0 0 1 4.2 4h4l1.6 1.5h5.4a1.2 1.2 0 0 1 1.2 1.2v1.6M3 15.5l2.4-6.8h12.4l-2.1 6.8z"/>',
};
const glyph = (name) => {
  const shell = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  shell.setAttribute('viewBox', '0 0 20 20');
  shell.setAttribute('aria-hidden', 'true');
  shell.innerHTML = paths[name];
  return shell;
};
function node(tag, text, cls) {
  const element = document.createElement(tag);
  if (text) element.textContent = text;
  if (cls) element.className = cls;
  return element;
}
function row(title, {icon, href, action, disabled, reason, key, current} = {}) {
  const element = node(href ? 'a' : 'button', '', 'sidebar-row');
  if (href) element.href = href;
  else element.type = 'button';
  if (icon) element.append(glyph(icon));
  element.append(node('span', title, 'sidebar-title'));
  if (disabled) element.disabled = true;
  if (reason) element.title = reason;
  if (key) element.dataset.navKey = key;
  if (current) element.setAttribute('aria-current','true');
  if (action) element.addEventListener('click', action);
  return element;
}

export function createSidebar({settings, persist, readProject, openThread, createThread, refresh, formatTime, importCloud}) {
  const byId = id => document.getElementById(id);
  const scroll = byId('sidebar-scroll'), projectArea = byId('sidebar-projects'), pinArea = byId('sidebar-pinned'), recentArea = byId('sidebar-recent');
  const source = byId('source'), search = byId('sidebar-search'), query = byId('sidebar-query');
  const allSources=byId('sidebar-all-sources');
  allSources.addEventListener('click',showAllSources);
  const quick = byId('quick'), account = byId('sidebar-account');
  const object=value=>value&&typeof value==='object'&&!Array.isArray(value)?value:{};
  const nav=settings.navigation=object(settings.navigation);
  nav.expanded=object(nav.expanded);
  nav.all=object(nav.all);
  nav.groupExpanded=object(nav.groupExpanded);
  nav.groupPositioned=object(nav.groupPositioned);
  const flag=(values,id)=>[true,1,'true'].includes(values[id]);
  let model = {projects:[], active:null, activeProject:null, pinned:[], recent:[]};
  let cache=new Map(),loading=new Map(),failures=new Map(),searchRun=0,more=false,initialScroll=true;
  let pointer=null,repaint=false,unfilteredScroll=null,migrationDone=false,userNavigated=false;
  const searchFolded=new Set();
  scroll.addEventListener('pointerdown',event=>{
    if(event.isTrusted)userNavigated=true;
    if(event.button===0&&event.target.closest('button,a'))pointer=event.pointerId;
  },true);
  for(const event of ['wheel','touchstart','keydown'])scroll.addEventListener(event,input=>{
    if(input.isTrusted)userNavigated=true;
  },{passive:true});
  function flush(){
    pointer=null;
    if(repaint)render();
  }
  for(const name of ['pointerup','pointercancel'])window.addEventListener(name,event=>{
    if(event.pointerId===pointer)setTimeout(flush,0);
  },true);
  window.addEventListener('blur',flush);
  window.addEventListener('pointermove',event=>{
    if(event.pointerId===pointer&&!(event.buttons&1))setTimeout(()=>{
      if(!document.documentElement.hasAttribute('data-sidebar-dragging'))flush();
    },0);
  },true);
  source.value=Array.from(source.options).some(option=>option.value===nav.source)?nav.source:'all';
  const onlyPopulated=byId('sidebar-filter');
  onlyPopulated.setAttribute('aria-pressed',String(Boolean(nav.onlyPopulated)));
  onlyPopulated.addEventListener('click',()=>{
    nav.onlyPopulated=!nav.onlyPopulated;
    onlyPopulated.setAttribute('aria-pressed',String(nav.onlyPopulated));
    persist();
    if(query.value.trim())updateSearch();
    else render();
  });
  source.addEventListener('change',()=>{
    nav.source=source.value;persist();
    if(query.value.trim())updateSearch();
    else{render();readExpanded();}
  });
  byId('sidebar-search-toggle').addEventListener('click', () => {
    search.hidden=!search.hidden;
    byId('sidebar-search-toggle').setAttribute('aria-expanded',String(!search.hidden));
    if (!search.hidden) query.focus();
    else {query.value='';updateSearch();}
  });
  scroll.addEventListener('scroll', () => {
    if (!query.value.trim()&&unfilteredScroll===null) {nav.scroll=scroll.scrollTop;persist();}
  }, {passive:true});
  query.addEventListener('input',updateSearch);
  async function updateSearch(){
    const generation=++searchRun;
    const term=query.value.trim();
    const status=byId('search-status');
    searchFolded.clear();
    if(!term){
      status.textContent='';
      render();
      if(unfilteredScroll!==null){
        scroll.scrollTop=unfilteredScroll;unfilteredScroll=null;
      }
      return;
    }
    if(unfilteredScroll===null)unfilteredScroll=scroll.scrollTop;
    render();
    const candidates=visibleProjects().filter(project=>!cache.has(project.id));
    status.textContent=candidates.length?'正在读取可搜索的聊天标题…':'';
    for(const project of candidates){
      if(generation!==searchRun)return;
      await load(project.id,false);
    }
    if(generation===searchRun){status.textContent='';render();}
  }

  function projectGroups(){
    // Resolve a linked pair at its first visible position, retaining the
    // original local project key for drafts, project points and new chats.
    if(model.desktopSync){
      const byId=new Map(model.projects.map(p=>[p.id,p]));
      const byCloud=new Map(model.projects.filter(p=>p.source==='codex'&&p.linkedProjectId)
        .map(p=>[p.linkedProjectId,p]));
      const groups=[],seen=new Set();
      for(const item of model.projects){
        const project=byCloud.get(item.id)||item;
        if(seen.has(project.id))continue;
        seen.add(project.id);
        const cloud=byId.get(project.linkedProjectId);
        const sources=cloud?.source==='chatgpt'?[project,cloud]:[project];
        const visible=sources.filter(p=>(source.value==='all'||p.source===source.value)&&
          (!nav.onlyPopulated||p.count>0));
        if(visible.length)groups.push({project,sources,visible,merged:sources.length>1});
      }
      return groups;
    }
    const nativeByTitle=new Map(),cloudByTitle=new Map();
    for(const project of model.projects){
      if(project.unassigned||!project.title)continue;
      const target=project.source==='codex'?nativeByTitle:project.source==='chatgpt'?cloudByTitle:null;
      if(!target)continue;
      if(!target.has(project.title))target.set(project.title,[]);
      target.get(project.title).push(project);
    }
    const localPairs=new Map(),cloudPairs=new Set();
    for(const [title,local] of nativeByTitle){
      const cloud=cloudByTitle.get(title);
      if(local.length!==1||cloud?.length!==1)continue;
      localPairs.set(local[0].id,cloud[0]);
      cloudPairs.add(cloud[0].id);
    }
    const groups=[];
    for(const project of model.projects){
      if(cloudPairs.has(project.id))continue;
      const cloud=localPairs.get(project.id);
      const sources=cloud?[project,cloud]:[project];
      const visible=sources.filter(item=>(source.value==='all'||item.source===source.value)&&
        (!nav.onlyPopulated||item.count>0));
      if(visible.length)groups.push({project,sources,visible,merged:Boolean(cloud)});
    }
    return groups;
  }
  function isExpanded(group){
    if(!group.project.unassigned&&
       !Object.hasOwn(nav.groupExpanded,group.project.id)&&
       group.sources.every(p=>!Object.hasOwn(nav.expanded,p.id))){
      if(typeof group.project.sidebarExpanded==='boolean')return group.project.sidebarExpanded;
      if(model.expandedProjects&&group.sources.some(p=>p.count>0))return true;
    }
    if(!group.merged)return flag(nav.expanded,group.project.id);
    if(Object.hasOwn(nav.groupExpanded,group.project.id))return flag(nav.groupExpanded,group.project.id);
    return group.sources.some(item=>flag(nav.expanded,item.id));
  }
  function visibleProjects(){
    return projectGroups().flatMap(group=>group.visible);
  }
  function showAllSources(){
    source.value='all';
    source.dispatchEvent(new Event('change'));
    source.focus({preventScroll:true});
  }
  async function load(id,repaint=true){
    if(cache.has(id))return cache.get(id);
    let pending=loading.get(id);
    if(!pending){
      failures.delete(id);
      pending=Promise.resolve().then(()=>readProject(id)).catch(error=>({threads:[],error:error.message}));
      loading.set(id,pending);
      pending.then(data=>{
        if(loading.get(id)!==pending)return;
        loading.delete(id);
        if(data.error&&!data.threads?.length)failures.set(id,data.error);
        else cache.set(id,data);
        if(repaint||flag(nav.expanded,id))render();
      });
    }
    if(repaint)render();
    return pending;
  }
  function chatRow(thread, projectId, section, showSource=false) {
    const item=row(thread.title || '未命名聊天',{
      key:section+':'+thread.id,
      current:thread.id===model.active,
      action:()=>openThread(projectId,thread),
      reason:thread.title,
    });
    const project=model.projects.find(project=>project.id===projectId);
    item.dataset.mapThread=thread.id;
    item.dataset.mapProject=thread.executionOnly?'':thread.mapProjectId||(project?.source==='codex'||thread.mapReadable===true?projectId:'');
    item.dataset.mapReadable=String(thread.mapReadable===true);
    item.dataset.mapSource=thread.source||'';
    if(thread.source==='codex'&&item.dataset.mapProject){
      item.title=(thread.title||'未命名聊天')+' · 拖到点线或回合画布 · ⌘ 多选 · ⇧ 连选';
    }else if(thread.source==='chatgpt'&&thread.mapReadable===true){
      item.title=(thread.title||'未命名聊天')+' · 云端回合只读，可拖到回合画布';
    }else if(thread.source==='chatgpt'){
      item.title=(thread.title||'未命名聊天')+' · 云目录快照暂无可绘制的回合';
    }
    if(thread.remoteHost==='durable'||showSource&&(!model.desktopMatched||thread.source==='chatgpt')){
      const origin=thread.remoteHost==='durable'?'远端':project?.source==='chatgpt'?'云端':'本机';
      item.append(node('span',origin,'sidebar-project-kind'));
      item.setAttribute('aria-label',(thread.title||'未命名聊天')+'，'+origin);
    }
    if(thread.remoteHost==='durable')item.title='远端 Codex 会话 · 只读目录 · '+thread.title;
    if(thread.source==='chatgpt'&&project?.syncedAt)item.title+=' · 目录同步于 '+formatTime(project.syncedAt);
    return item;
  }
  function projectSection(view,match){
    const {project,visible,sources,merged}=view;
    const desktop=model.desktopMatched;
    const pins=new Set(desktop?(model.pinned||[]).map(t=>t.id):[]);
    const available=visible.flatMap(item=>(cache.get(item.id)?.threads||[]).map(thread=>({thread,owner:item})));
    const records=available.filter(({thread})=>!pins.has(thread.id));
    if(desktop){
      const rank=new Map((project.threadOrder||[]).map((id,n)=>[id,n]));
      const time=t=>Date.parse(t.recencyAt||t.updatedAt)||0;
      records.sort((a,b)=>(rank.get(a.thread.id)??rank.size)-(rank.get(b.thread.id)??rank.size)||
        time(b.thread)-time(a.thread));
    }
    const title=project.title||'未命名项目';
    const projectMatches=!match||[title,project.localTitle].some(value=>value?.toLocaleLowerCase().includes(match));
    const shown=projectMatches?records:records.filter(({thread})=>(thread.title||'').toLocaleLowerCase().includes(match));
    if(!projectMatches&&!shown.length)return null;
    const expanded=match?!searchFolded.has(project.id):isExpanded(view);
    const group=node('section');
    group.dataset.project=project.id;
    group.dataset.source=merged?'merged':project.source||'';
    const countFor=items=>{
      const counts=items.map(item=>cache.get(item.id)?.count??item.count);
      return counts.every(Number.isInteger)?counts.reduce((sum,count)=>sum+count,0):null;
    };
    const total=countFor(visible),combined=countFor(sources);
    const filtered=merged&&visible.length<sources.length&&source.value!=='all';
    const count=total===null?'聊天数未确认':filtered&&combined!==null?'当前 '+total+' 条，全部 '+combined+' 条':total+' 条聊天';
    function expand(value){
      if(match){
        if(value)searchFolded.delete(project.id);
        else searchFolded.add(project.id);
      }else{
        (merged?nav.groupExpanded:nav.expanded)[project.id]=value;
        persist();
      }
      render();
      if(value)for(const item of visible)load(item.id);
    }
    const alias=project.localTitle&&project.localTitle!==title?'本机目录名为「'+project.localTitle+'」':'';
    const button=row(title,{icon:expanded?'folderOpen':'folder',key:'project:'+project.id,
      reason:[count,alias].filter(Boolean).join(' · '),action:()=>expand(!expanded)});
    button.setAttribute('aria-expanded',String(expanded));
    const ambiguous=!merged&&model.projects.filter(item=>item.title===project.title).length>1;
    const sourceLabel=ambiguous||filtered?(visible[0].source==='chatgpt'?'云端':'本机'):'';
    button.setAttribute('aria-label',[title,sourceLabel,count].filter(Boolean).join('，'));
    button.prepend(node('span',expanded?'⌄':'›','folder-turn'));
    if(sourceLabel)button.append(node('span',sourceLabel,'sidebar-project-kind'));
    if(total!==null)button.append(node('span',filtered&&combined!==null?total+' / '+combined:String(total),'sidebar-project-count'));
    button.addEventListener('keydown',event=>{
      if(!['ArrowLeft','ArrowRight'].includes(event.key))return;
      const value=event.key==='ArrowRight';
      if(value===expanded)return;
      event.preventDefault();expand(value);
    });
    group.append(button);
    if(!expanded)return group;
    const chats=node('div','','sidebar-chats');
    for(const item of visible){
      const loaded=cache.get(item.id);
      if(!merged&&item.freshness==='snapshot'){
        const meta='目录快照'+(item.syncedAt?' · '+formatTime(item.syncedAt):'');
        chats.append(node('div',meta,'sidebar-meta'));
      }
      if(!loaded&&loading.has(item.id))chats.append(node('div','正在读取…','sidebar-meta'));
      const failure=failures.get(item.id);
      if(failure){
        const message=(merged?(item.source==='chatgpt'?'云端：':'本机：'):'')+failure;
        chats.append(node('div',message,'sidebar-meta'));
        chats.append(row('重试读取',{key:'retry:'+item.id,action:()=>load(item.id)}));
      }else if(loaded?.error)chats.append(node('div',loaded.error,'sidebar-meta'));
    }
    if(!shown.length&&!match&&visible.every(item=>cache.has(item.id)&&!cache.get(item.id).error))
      chats.append(node('div',available.length?'聊天均已置顶':'暂无聊天','sidebar-meta'));
    const active=shown.findIndex(({thread})=>thread.id===model.active);
    const preview=shown.slice(0,5);
    if(active>=5)preview.push(shown[active]);
    const all=Boolean(merged&&!desktop||match||flag(nav.all,project.id));
    const remaining=shown.length-preview.length;
    for(const {thread,owner} of all?shown:preview)chats.append(chatRow(thread,owner.id,'project',merged));
    if((!merged||desktop)&&!match&&remaining>0){
      const toggle=row(all?'仅显示最近聊天':'展开其余 '+remaining+' 条',{key:'more:'+project.id,action:()=>{
        nav.all[project.id]=!all;persist();render();
      }});
      toggle.setAttribute('aria-expanded',String(all));
      toggle.classList.add('more-chats');chats.append(toggle);
    }
    group.append(chats);
    return group;
  }
  function shortcuts() {
    const project=model.projects.find(project=>project.id===model.activeProject);
    const canCreate=Boolean(model.sendNew&&project?.canCreate);
    quick.replaceChildren(
      row('新聊天',{icon:'edit',key:'new',action:createThread,disabled:!canCreate,
        reason:canCreate?'在所选项目打开一张空白草稿（⌘N）':'当前所选项目没有开放本地新聊天'}),
      row('收藏与草稿',{icon:'bookmark',key:'saved',reason:'回合导航（⌘J）',
        action:()=>window.dispatchEvent(new CustomEvent('workspace-command',{detail:'saved'}))}),
      row('定时任务',{icon:'schedule',href:'codex://automations',reason:'打开原生定时任务入口'}),
      row('更多',{icon:'more',key:'more:quick',action:()=>{more=!more;render();}}),
    );
    if(more) {
      const box=node('div','','quick-extra');
      box.append(row('快捷键与操作指南',{key:'guide',reason:'操作指南（⌘/）',
        action:()=>window.dispatchEvent(new CustomEvent('workspace-command',{detail:'guide'}))}));
      box.append(row('刷新项目和聊天',{key:'refresh:quick',action:refresh}));
      if(importCloud)box.append(row('导入云目录快照…',{key:'import:cloud',action:importCloud}));
      quick.append(box);
    }
  }
  function render() {
    if(pointer!==null){repaint=true;return;}
    repaint=false;
    const activeKey=document.activeElement?.dataset.navKey;
    const saved=initialScroll ? Number(nav.scroll)||0 : scroll.scrollTop;
    if (model.projects.length) initialScroll=false;
    const term=query.value.trim().toLowerCase();
    shortcuts();
    pinArea.replaceChildren(node('h2','置顶'));
    const pinned=(model.pinned||[]).filter(thread=>
      (source.value==='all'||thread.source===source.value) &&
      (!term || (thread.title||'').toLowerCase().includes(term)));
    for(const thread of pinned) pinArea.append(chatRow(thread,thread.projectId || null,'pin'));
    if (!pinned.length && !term) pinArea.append(node('div',model.pinAvailable ? '暂无置顶聊天' : '未读取到置顶列表','sidebar-meta'));
    pinArea.hidden=Boolean(term&&!pinned.length);
    projectArea.replaceChildren(node('h2','项目'));
    const groups=projectGroups();
    const total=groups.filter(group=>!group.project.unassigned).length;
    projectArea.firstElementChild.title=total+' 个项目';
    projectArea.firstElementChild.setAttribute('aria-label','项目，'+total+' 个');
    allSources.hidden=source.value==='all';
    for(const group of groups){
      const section=projectSection(group,term);
      if(section)projectArea.append(section);
    }
    const recent=(model.recent||[]).filter(thread=>(source.value==='all'||thread.source===source.value)&&
      (!term||(thread.title||'').toLowerCase().includes(term)));
    recentArea.replaceChildren(node('h2','最近'));
    if(model.sidebarSyncedAt)recentArea.firstElementChild.title='云端列表同步于 '+formatTime(model.sidebarSyncedAt);
    for (const thread of recent) recentArea.append(chatRow(thread,thread.projectId || null,'recent'));
    recentArea.hidden=!recent.length;
    account.replaceChildren();
    const name=model.account?.displayName;
    if(model.desktopSync){
      const label=model.desktopStale?'目录待刷新':'本机同步';
      account.append(node('span',label,'catalog-local'));
      const updated=model.cloudSyncedAt;
      const time=updated?new Date(updated):null;
      const clock=time&&Number.isFinite(time.valueOf())?
        new Intl.DateTimeFormat('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(time):'待导入';
      const stamp=node('span','云目录 '+clock,'catalog-time');
      stamp.title='云聊天按目录快照显示。'+(updated?'上次同步于 '+formatTime(updated)+'。':'')+'可从「更多」导入新快照。';
      account.append(stamp);
      account.dataset.stale=String(Boolean(model.desktopStale));
    }else if (typeof name==='string'&&name.trim()) {
      account.append(node('span',name.trim().slice(0,1).toUpperCase(),'initial'),node('span',name));
    } else {
      account.append(node('span','本机会话'));
    }
    if(activeKey) Array.from(scroll.querySelectorAll('[data-nav-key]')).find(e=>e.dataset.navKey===activeKey)?.focus({preventScroll:true});
    scroll.scrollTop=term ? Math.min(saved,scroll.scrollHeight) : saved;
    if(!term)revealMigratedGroup(groups);
  }
  function revealMigratedGroup(groups){
    if(migrationDone||source.value!=='all')return;
    const moved=groups.filter(({project,sources,merged})=>merged&&
      !Object.hasOwn(nav.groupExpanded,project.id)&&!flag(nav.groupPositioned,project.id)&&
      !flag(nav.expanded,project.id)&&flag(nav.expanded,sources[1].id));
    if(model.desktopMatched){
      const active=groups.find(group=>group.sources.some(p=>p.id===model.activeProject));
      if(active&&isExpanded(active)&&!flag(nav.groupPositioned,'desktop:'+active.project.id))
        moved.unshift(active);
    }
    if(!moved.length)return;
    const view=moved.find(group=>group.sources.some(item=>item.id===model.activeProject))||moved[0];
    if(!view.visible.every(project=>cache.has(project.id)||failures.has(project.id)))return;
    const section=[...projectArea.querySelectorAll('section[data-project]')].find(node=>node.dataset.project===view.project.id);
    if(!section||!scroll.clientHeight)return;
    migrationDone=true;
    for(const group of moved)nav.groupPositioned[group.project.id]=true;
    if(model.desktopMatched)nav.groupPositioned['desktop:'+view.project.id]=true;
    if(!userNavigated){
      const target=section.getBoundingClientRect(), viewport=scroll.getBoundingClientRect();
      if(target.top<viewport.top||target.height>scroll.clientHeight)scroll.scrollTop+=target.top-viewport.top-12;
      else if(target.bottom>viewport.bottom)scroll.scrollTop+=target.bottom-viewport.bottom;
      nav.scroll=scroll.scrollTop;
    }
    persist();
  }
  function update(data) {
    const {projectData,...changes}=data;
    if(!projectData && !Object.keys(changes).some(key=>model[key]!==changes[key]))return;
    if(changes.directory&&changes.directory!==model.directory){
      searchRun++;
      cache=new Map(Object.entries(changes.directory));
      loading.clear();failures.clear();
      byId('search-status').textContent='';
    }
    model={...model,...changes};
    if(projectData){
      loading.delete(projectData.id);failures.delete(projectData.id);
      if(projectData.data.error&&!projectData.data.threads?.length)failures.set(projectData.id,projectData.data.error);
      else cache.set(projectData.id,projectData.data);
    }
    if (model.activeProject && !(model.activeProject in nav.expanded)) nav.expanded[model.activeProject]=true;
    render();
    readExpanded();
  }
  function readExpanded(){
    for(const group of projectGroups()){
      if(!isExpanded(group))continue;
      for(const project of group.visible){
        if(!cache.has(project.id)&&!loading.has(project.id)&&!failures.has(project.id))load(project.id);
      }
    }
  }
  return {update,load,resetCache:()=>{cache.clear();loading.clear();failures.clear();}};
}
