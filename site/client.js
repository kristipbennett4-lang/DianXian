import './ui-visual.js';
import {sourceHits} from './turn-index.js';
import {connectHistory} from './history-window.js';
import {wireConnection} from './connection.js';
import {wireStartup} from './startup.js';
import {wireDesktop} from './desktop.js';
import {workspaceStore} from './workspace-store.js';
import {workspaceNavigation} from './workspace-navigation.js';
import {projectBoard} from './project.js';
import {mapController} from './points.js';
import {preparedFor,settleDiscussion,hasProjectCanvas} from './discussion.js';
import {wireMapProjects} from './map-projects.js';
import {wireMapSets} from './map-sets.js';
import {wireMapLaneDrag} from './map-lane-drag.js';
import {dispatchedMap} from './dispatched-map.js';
import {wireSidebarMapDrag} from './sidebar-map-drag.js';
import {effortCaption,modelOptions} from './model-options.js';
import {createSidebar} from './sidebar.js';
import {wireLoop} from './loops-ui.js';
import {wireMedia} from './media.js';
import {wireFind} from './find-chat.js';
import {copyText} from './rich-text.js';
import {icon} from './ui-icons.js';
import {sendReferences} from './send-references.js';
import {wirePanes} from './workspace-panes.js';
import {fitComposerDraft} from './composer-layout.js';
import {wireComposerReturn,failureState} from './composer-send.js';
import {attachmentDrafts,messageFiles,showMessageText} from './attachments.js';

const byId = id => document.getElementById(id);
const nodes = {
  status: byId('status'),
  history: byId('history'), messages: byId('messages'), older: byId('older'),
  mapOlder: byId('map-older'), draft: byId('draft'), send: byId('send'),
  composerStatus: byId('composer-status'),
  modelPicker: byId('model-picker'), model: byId('model'), refreshModels: byId('refresh-models'),
};
const {settings,persist}=workspaceStore('project-chat-workspace');
settings.drafts ||= {};
settings.draftModels ||= {};
settings.map ||= {};
settings.newAttempts ||= {};
settings.sendAttempts ||= {};
settings.forkAttempts ||= {};
settings.continuationSources ||= {};
settings.hiddenDispatched ||= {};
settings.collapsedDispatched ||= {};
const readOnlyDispatched=new Set(Array.isArray(settings.readOnlyDispatched)?settings.readOnlyDispatched:[]);
const state = {
  projects: [], threads: [], project: null, active: null, mode: 'chat',
  conversations: new Map(), generation: 0, projectGeneration: 0,
  booting: false, epoch: 0, emptyMap: {}, dropGeneration: 0,
};
async function saveSubmission(attempt){
  if(await persist())return true;
  Object.assign(attempt,{status:'failed',sent:false,code:'save_failed',
    error:'未能保存本次提交编号。'});
  updateComposer();
  return false;
}
function notice(text = '') {
  nodes.status.textContent = text;
}
function element(tag, text, parent) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  parent?.append(item);
  return item;
}
async function api(path, args = {}, options = {}) {
  if(state.offline)throw Error('本机连接已中断。请重新连接后再试。');
  const uri = new URL('api/' + path, location.href);
  for(const [key,value] of Object.entries(args)){
    if(Array.isArray(value))for(const entry of value)uri.searchParams.append(key,entry);
    else if(value!=null)uri.searchParams.set(key,value);
  }
  const response = await fetch(uri, {
    cache: 'no-store',
    ...options,
    headers: {...options.headers, ...(options.body ? {'Content-Type': 'application/json'} : {})},
  });
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error || '本机服务没有返回有效结果。'),{receipt:data,httpStatus:response.status});
  return data;
}
function ledger(id = state.active?.id) {
  if (!id) return null;
  if (!state.conversations.has(id)) {
    state.conversations.set(id, {
      records: new Map(), ordered: [], marks: new Map(), groups: [], messageElements: new Map(),
      before: undefined, capabilities: {}, position: undefined, historyVersion: 0, mapFeed: null,
    });
  }
  return state.conversations.get(id);
}
const formattedTime = value => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) :
    new Intl.DateTimeFormat('zh-CN', {dateStyle:'medium', timeStyle:'short'}).format(date);
};
const userRole = role => role === 'user' || role === 'userMessage';
let historyMovement=0;
let submissionFocus=null;
let composerScope=0,lastDraftKey;
for(const name of ['wheel','touchmove','keydown','pointerdown'])nodes.history.addEventListener(name,event=>{
  if(!event.isTrusted)return;
  if(name==='keydown'&&!['PageUp','PageDown','Home','End','ArrowUp','ArrowDown'].includes(event.key))return;
  if(name==='pointerdown'){
    const box=nodes.history.getBoundingClientRect();
    if(event.clientX<box.right-16)return;
  }
  historyMovement++;
},{passive:true});
const assistantRole = role => role === 'assistant' || role === 'agentMessage';
function drawStrip() {
  const project = state.projects.find(item => item.id === state.project);
  byId('workspace-title').textContent = project?.title || (state.active?.remoteHost==='durable'?'远端 Codex':
    state.active?.source==='chatgpt'?'ChatGPT':'项目与聊天');
  nodes.draft.disabled = !state.active && !state.newDraft;
  byId('thread-title').textContent = state.mode==='project'?'项目点线':state.newDraft ? '新聊天' : state.active?.title || '';
  const open = byId('original');
  const url = state.newDraft?.openURL || state.active?.openURL;
  const isLocal = state.active?.source !== 'chatgpt';
  open.hidden = !url||state.mode==='project';
  if (url) open.href = url.startsWith('thread://') ? 'codex://threads/'+url.slice(9).split('?')[0] : url;
  byId('rename').hidden=state.mode==='project'||!state.active || !isLocal || !(ledger()?.capabilities?.rename || state.catalogCapabilities?.rename);
  const cloud=byId('cloud-summary');
  cloud.hidden=state.active?.source!=='chatgpt'||state.active.mapReadable===true;
  nodes.history.hidden=!cloud.hidden;
  byId('chat-view').hidden=Boolean(state.newDraft)||state.mode!=='chat';
  byId('new-view').hidden=!state.newDraft;
  if (!cloud.hidden) {
    cloud.replaceChildren();
    element('h2',state.active.title,cloud);
    element('p',project?.title || '',cloud);
    if (state.active.updatedAt) element('p','原聊天更新于 '+formattedTime(state.active.updatedAt),cloud);
    const synced=project?.syncedAt||state.sidebarSyncedAt;
    element('p',(state.active.remoteHost==='durable'?'远端会话目录':'云目录快照')+(synced?' · 同步于 '+formattedTime(synced):''),cloud);
    element('p','此快照只含聊天目录。请点右上角「原聊天」阅读正文。',cloud);
  }
  byId('map-mode').disabled=Boolean(state.newDraft);
  byId('project-mode').disabled=!board.enabled();
  board.showHeader(board.enabled());
  byId('loop').hidden=state.mode==='project'||state.active?.source!=='codex';
  nodes.older.hidden = Boolean(ledger()?.focused) || !ledger()?.before;
  nodes.mapOlder.hidden = !ledger()?.before;
  nodes.older.disabled=nodes.mapOlder.disabled=Boolean(ledger()?.loadingOlder);
  updateComposer();
  updateNavigation();
  find.updateAvailability();
}
function updateNavigation(projectData) {
  sidebar.update({projects:state.projects, active:state.active?.id, activeProject:state.project,
    pinned:state.pinned, recent:state.recent, pinAvailable:state.pinAvailable,
    desktopSync:state.desktopSync,desktopMatched:state.desktopMatched,desktopStale:state.desktopStale||state.connectionStale,
    directory:state.directory,sidebarSyncedAt:state.sidebarSyncedAt,cloudSyncedAt:state.cloudSyncedAt,
    expandedProjects:state.expandedProjects,
    account:state.account, sendNew:state.catalogCapabilities?.sendNew, projectData});
}
function acceptCatalog(data){
  state.projects=[...(data.projects||[]),...(data.unassigned?[{...data.unassigned,unassigned:true}]:[])];
  state.catalogCapabilities=data.capabilities||{};
  hasProjectCanvas(settings,state.catalogCapabilities.projectPoints===true);
  state.pinned=data.pinned||[];
  state.recent=data.recent||[];
  state.pinAvailable=Boolean(data.sidebarSyncedAt||data.pinned?.length);
  state.account=data.account;
  state.sidebarSyncedAt=data.sidebarSyncedAt;
  state.cloudSyncedAt=data.cloudSyncedAt;
  state.catalogRevision=data.catalogRevision;
  state.desktopSync=data.desktopSync;
  state.desktopMatched=data.desktopMatched;
  state.expandedProjects=data.expandedProjects;
  state.desktopStale=data.desktopStale;
  state.directory=data.directory;
  state.locations=new Map();
  for(const [project,rows] of Object.entries(data.directory||{})){
    for(const thread of rows.threads||[])state.locations.set(thread.id,{project,thread});
  }
  for(const thread of [...state.pinned,...state.recent]){
    if(!state.locations.has(thread.id))state.locations.set(thread.id,{project:thread.mapProjectId||thread.projectId||null,thread});
  }
  if(!data.directory)sidebar.resetCache();
}
function selection(id){
  return state.directory&&id?state.locations.get(id):undefined;
}
function staleSelection(){
  state.catalogWarning='此聊天已不在当前目录里。原草稿已保留，请从侧栏选择聊天。';
  notice(state.catalogWarning);
  if(state.mode==='project')board.historyChanged();
  drawStrip();
}
let checkingCatalog=false,catalogRequest=0;
async function syncDesktop(){
  if(!state.desktopSync||checkingCatalog||state.offline||state.booting||document.hidden)return;
  checkingCatalog=true;
  const request=++catalogRequest;
  try{
    const data=await api('projects',{since:state.catalogRevision});
    if(request!==catalogRequest||state.booting||state.offline)return;
    if(data.unchanged){
      if(state.connectionStale){state.connectionStale=false;updateNavigation();}
      return;
    }
    acceptCatalog(data);
    state.connectionStale=false;
    // Reconcile *the currently selected ID*. A late response may update its
    // title, but must not reopen an older selection or replace the draft.
    const active=selection(state.active?.id);
    if(state.active&&!active){staleSelection();return;}
    if(active){
      state.active={...active.thread,projectId:active.project};
      if(state.project!==active.project&&state.mode==='chat'){
        state.project=active.project;
        state.projectGeneration++;
        settings.project=state.project;
        persist();
      }
      state.catalogWarning=data.error||'';
      if(state.mode==='chat')map.setThread(state.active.id,state.projects.find(p=>p.id===state.project));
    }
    state.threads=state.directory?.[state.project]?.threads||[];
    if(state.mode==='project')board.historyChanged();
    if(state.newDraft)byId('new-project').textContent=state.projects.find(p=>p.id===state.newDraft.project)?.title||'原项目已移出目录';
    drawStrip();
  }catch{
    if(request===catalogRequest){state.connectionStale=true;updateNavigation();}
  }finally{checkingCatalog=false;}
}
async function chooseProject(id, preferred) {
  if (!id) return;
  const generation=++state.projectGeneration;
  state.project=id;
  const data=state.directory?.[id]||await api('threads',{project:id});
  if(generation!==state.projectGeneration)return;
  state.threads=data.threads || [];
  state.catalogWarning=data.error;
  updateNavigation({id,data});
  if(state.directory&&preferred&&!selection(preferred)){
    staleSelection();
    return;
  }
  const wanted=state.threads.find(thread=>thread.id===preferred) ||
    (preferred&&state.active?.id===preferred?state.active:null) ||
    state.threads.find(thread=>thread.id===state.active?.id) ||
    state.threads[0];
  await chooseThread(wanted);
}
async function openThread(projectId,thread) {
  state.projectGeneration++;
  const current=selection(thread?.id);
  if(current){
    projectId=current.project;
    thread={...current.thread,projectId};
  }
  if (projectId && state.projects.some(project=>project.id===projectId)) state.project=projectId;
  else if(state.directory)state.project=null;
  if(state.directory)state.threads=state.directory[state.project]?.threads||[];
  state.catalogWarning='';
  await chooseThread(thread);
}
async function projects(preferredThread) {
  if(state.booting)return;
  catalogRequest++;
  state.booting=true;
  let loaded=false;
  startup.begin();
  const navigation=state.generation, projectNavigation=state.projectGeneration;
  const newDraft=state.newDraft;
  byId('refresh').disabled=true;
  try {
    const data=await api('projects');
    acceptCatalog(data);
    state.connectionStale=false;
    if(state.generation!==navigation||state.projectGeneration!==projectNavigation||
      (newDraft&&!preferredThread)){
      updateNavigation();
      loaded=true;
      return;
    }
    // Continue an unfinished first message without creating or sending a turn.
    // Only restore on a cold start. A click during loading takes precedence.
    const resume=settings.currentNewProject;
    if(resume&&!preferredThread&&!state.active&&state.generation===0){
      const key=JSON.stringify(['new',resume]);
      if(state.catalogCapabilities.sendNew&&state.projects.some(item=>item.id===resume&&item.canCreate)&&
        (settings.drafts[key]||settings.draftAttachments?.[key]?.length)){
        state.project=resume;
        updateNavigation();
        openNewThread();
        loaded=true;
        return;
      }
      delete settings.currentNewProject;
    }
    const preferred=preferredThread||state.active?.id||settings.thread;
    const current=selection(preferred);
    if(current&&!current.project){
      await openThread(null,current.thread);
      loaded=true;
      return;
    }
    const chosen=current?.project||state.project||settings.project;
    state.project=state.projects.some(project=>project.id===chosen)?chosen:
      state.projects.find(project=>project.id==='my-ai'||project.title==='my ai')?.id||state.projects[0]?.id||null;
    updateNavigation();
    if(state.project){
      await chooseProject(state.project,preferred);
      if(navigation===state.generation&&state.mode==='map'){
        await Promise.all([refreshMap(false,true),autoDispatch.refresh()]);
      }else if(state.mode==='project'){await board.refresh();board.refreshChats();}
    }else notice(data.error || '本机服务没有返回项目。');
    loaded=Boolean(state.project)||!data.error;
  } catch(error){notice(error.message);}
  finally {
    state.booting=false;byId('refresh').disabled=Boolean(state.offline);
    startup.complete(loaded);
  }
}
async function chooseThread(thread) {
  if(state.newDraft&&settings.currentNewProject){
    delete settings.currentNewProject;
    if(!thread)persist();
  }
  state.newDraft=null;
  if(state.mode==='project')board.sync();
  if (state.active?.id === thread?.id) {
    if (thread) {
      state.active = thread;
      if(state.directory){
        if(settings.project!==state.project){settings.project=state.project;persist();}
        map.setThread(thread.id,state.projects.find(p=>p.id===state.project));
      }
      drawStrip();
    } else {
      drawStrip();
      notice(state.catalogWarning || '此项目暂无可读取的聊天。');
    }
    return thread && (thread.source!=='chatgpt'||thread.mapReadable===true) ? refreshHistory({initial: !ledger()?.initialized}) : undefined;
  }
  state.dropGeneration++;mapDropFeedback();
  clearMapRemoval();laneDrag.reset();
  const prior = ledger();
  if (prior && !prior.focused && state.mode==='chat') prior.position = nodes.history.scrollTop;
  state.generation++;
  state.active = thread || null;
  if(state.active)startup.handoff();
  state.renderedThread = null;
  nodes.messages.replaceChildren();
  showFocusedHistory();
  if (thread) {
    settings.thread = thread.id;
    settings.project = state.project;
    persist();
  }
  map.setThread(thread?.id || null,state.projects.find(project=>project.id===state.project));
  const pending=thread&&settings.sendAttempts[thread.id];
  if(pending&&!pending.draftReleased&&pending.turnId&&['accepted','running','complete'].includes(pending.status)){
    acknowledgeDraft(pending);persist();
  }
  syncMapProjects();
  autoDispatch.setThread(thread?.id);
  if(state.mode==='map')autoDispatch.refresh();
  drawStrip();
  showDraft();
  if(thread?.source==='chatgpt')changeMode('chat');
  if (thread?.source==='chatgpt'&&thread.mapReadable!==true) {
    const conversation=ledger();
    conversation.initialized=true;
    conversation.capabilities={send:false,sendReason:'云目录快照。点「原聊天」可继续会话，草稿留在本窗口。'};
    drawStrip();
    notice(state.catalogWarning || '');
    return;
  }
  drawHistory();
  if(state.mode==='map')refreshMap();
  if (!thread) notice('请选择项目中的聊天。');
  else {
    notice(ledger().initialized ? '' : '正在读取已保存的对话…');
    await refreshHistory({initial: !ledger().initialized});
  }
}
function addMessages(conversation, records, older, replace=false) {
  const added = [];
  let changed = replace;
  for (const message of records) {
    if (!message.id) continue;
    const prior = conversation.records.get(message.id);
    if (!prior) { added.push(message.id); conversation.records.set(message.id, message); changed = true; }
    else if (prior.text !== message.text || prior.role !== message.role || prior.turnId !== message.turnId || prior.turnStatus !== message.turnStatus ||
      JSON.stringify([prior.attachments,prior.artifacts])!==JSON.stringify([message.attachments,message.artifacts])) {
      conversation.records.set(message.id, message);
      changed = true;
      const part = conversation.messageElements.get(message.id);
      if(part){
        showMessageText(part.querySelector('.message-body'),message);
        part.querySelector('.message-files')?.replaceWith(messageFiles(message));
      }
    }
  }
  if (added.length) conversation.ordered = older ? [...added, ...conversation.ordered] : [...conversation.ordered, ...added];
  if (changed) {
    conversation.historyVersion++;
    const grouped = new Map();
    conversation.turnByMessage=new Map();
    let previous;
    for (const id of conversation.ordered) {
      const message = conversation.records.get(id);
      if (!userRole(message.role) && !assistantRole(message.role)) continue;
      const fallback = userRole(message.role) ? message.id : previous?.id || message.id;
      const key = message.turnId || fallback;
      if (!grouped.has(key)) grouped.set(key, {id:key});
      const turn = grouped.get(key);
      conversation.turnByMessage.set(id,turn);
      if(message.turnStatus)turn.status=message.turnStatus;
      const side=userRole(message.role)?'user':'assistant';
      if(turn[side])(turn.earlier||=[]).push(turn[side]);
      turn[side]=message;
      if(message.attachments?.length)(turn.attachments ||= []).push(...message.attachments);
      if(message.artifacts?.length)(turn.artifacts ||= []).push(...message.artifacts);
      turn.anchor ||= message.id;
      turn.createdAt ||= message.createdAt;
      previous = turn;
    }
    conversation.groups = [...grouped.values()];
  }
  return added;
}
function historyAtBottom(){
  return nodes.history.scrollHeight-nodes.history.clientHeight-nodes.history.scrollTop<54;
}
function historyButton(){
  byId('history-bottom').hidden=state.mode!=='chat'||nodes.history.hidden||Boolean(ledger()?.focused)||historyAtBottom();
}
function followBottom(){
  nodes.history.scrollTop=nodes.history.scrollHeight;
  historyButton();
}
function messageAction(label,action,parent){
  const item=element('button',label,parent);
  item.className='quiet-button';item.type='button';
  item.addEventListener('click',action);
  return item;
}
function canOrganize(thread){
  return thread&&!thread.executionOnly&&!readOnlyDispatched.has(thread.id)&&
    (thread.source!=='chatgpt'||thread.mapReadable===true);
}
function syncChatTopics(){
  if(state.mode!=='chat')return;
  const thread=state.active,conversation=ledger(),view=conversation?.focused||conversation;
  if(!canOrganize(thread)||!view?.groups?.length){map.updateChatTopics(null);return;}
  // Use the same confirmed turns as the reader. Never inspect the draft,
  // the temporary submit bubble, or a different recipient on the canvas.
  map.updateChatTopics({threadId:thread.id,projectId:state.project,source:thread.source,title:thread.title,turns:view.groups,focused:conversation.focused?.turn,
    prepare:thread.source==='codex'&&!conversation.focused&&conversation.capabilities?.send!==false?nonce:null,
    earlier:conversation.before&&!conversation.focused?()=>refreshHistory({older:true,thread:thread.id}):null,
    jump:point=>{
      if(state.active?.id!==thread.id||state.mode!=='chat')return;
      const message=point.user?.id||point.anchor;
      const part=view.messageElements.get(message);
      if(!part?.isConnected)return;
      part.scrollIntoView({block:'center',behavior:'instant'});
      part.classList.add('topic-located');
      setTimeout(()=>part.classList.remove('topic-located'),1600);
    }});
}
function bubble(conversation, id) {
  let part = conversation.messageElements.get(id);
  if (part) return part;
  const item = conversation.records.get(id);
  part = element('article', '', null);
  part.className = 'message';
  part.dataset.speaker=userRole(item.role)?'user':assistantRole(item.role)?'assistant':'other';
  part.dataset.message = id;
  const heading = element('h2', userRole(item.role) ? '我' : assistantRole(item.role) ? 'Codex' : item.role, part);
  if(assistantRole(item.role)){
    const stamp=document.createElement('span');
    stamp.className='assistant-mark';
    stamp.setAttribute('aria-hidden','true');
    stamp.append(icon('chat'));
    heading.prepend(stamp);
  }
  const time = element('time', formattedTime(item.createdAt), heading);
  if (item.createdAt) time.dateTime = item.createdAt;
  const body=element('div','',part);body.className='message-body rich-text';
  showMessageText(body,item);
  part.append(messageFiles(item,true));
  if(item.text||item.attachments?.length){
    const controls=element('div','',part);controls.className='message-actions';
    const mark=navigation.chatButton(conversation,item);
    if(mark)controls.append(mark);
    if(userRole(item.role)&&canOrganize(state.active)){
      const thread=state.active.id;
      const split=messageAction('',()=>{
        if(state.mode!=='chat'||state.active?.id!==thread||!canOrganize(state.active))return;
        const turn=conversation.turnByMessage.get(id);
        if(turn)map.openChatTopic(thread,turn.id);
      },controls);
      split.classList.add('message-branch');split.append(icon('map'));
      split.title='从这轮添加或查看分支';
      split.setAttribute('aria-label',split.title);
      split.setAttribute('aria-haspopup','dialog');
    }
    if(item.text){
    const copy=messageAction('复制消息',async()=>{
      if(await copyText(conversation.records.get(id)?.text||'')){
        copy.replaceChildren(icon('check'));
        copy.setAttribute('aria-label','已复制');
        copy.title='已复制';
      }
    },controls);
    copy.replaceChildren(icon('copy'));
    copy.setAttribute('aria-label','复制消息');
    copy.title='复制消息';
    if(userRole(item.role))messageAction('加入草稿',()=>{
      if(state.mode!=='chat')return;
      const current=conversation.records.get(id)?.text||'';
      if(!current)return;
      if(nodes.draft.value===current){nodes.draft.focus();return;}
      nodes.draft.value=nodes.draft.value ? nodes.draft.value+'\n\n'+current : current;
      nodes.draft.dispatchEvent(new Event('input'));
      nodes.draft.focus();
    },controls);
    }
  }
  conversation.messageElements.set(id, part);
  return part;
}
function drawHistory(added = [], older = false) {
  const conversation = ledger();
  if (conversation) {
    const fresh = state.renderedThread !== state.active.id;
    const atBottom=historyAtBottom();
    const height = nodes.history.scrollHeight;
    const fragment = document.createDocumentFragment();
    for (const id of (fresh ? conversation.ordered : added)) fragment.append(bubble(conversation, id));
    if (fresh) {
      nodes.messages.replaceChildren(fragment);
      state.renderedThread = state.active.id;
      if(!conversation.focused)nodes.history.scrollTop=conversation.position??nodes.history.scrollHeight;
    } else if (older) {
      nodes.messages.prepend(fragment);
      if(!conversation.focused)nodes.history.scrollTop+=nodes.history.scrollHeight-height;
    } else {
      nodes.messages.append(fragment);
      if(atBottom&&!conversation.focused)nodes.history.scrollTop=nodes.history.scrollHeight;
    }
  }
  historyButton();
  if (state.mode === 'map') map.setTurns(conversation?.groups || [], conversation?.historyVersion,false,state.active?.title);
  else if(state.mode==='project')board.historyChanged();
  else {syncChatTopics();renderSubmittedTurn();}
}
async function refreshHistory({initial=false,older=false,pull=false,thread=state.active?.id}={}) {
  if(!thread || (thread===state.active?.id&&state.active?.source==='chatgpt'&&!state.active.mapReadable))return;
  const conversation=ledger(thread);
  // Returning to a thread reuses its pending request, including a request
  // started before the last navigation. Only render into the matching ledger.
  const current=()=>state.active?.id===thread&&state.conversations.get(thread)===conversation;
  if(older ? conversation.loadingOlder||!conversation.before : conversation.loadingLatest)return;
  const cursor=conversation.before;
  const flag=older?'loadingOlder':'loadingLatest';
  conversation[flag]=true;
  if(older){nodes.older.disabled=true;nodes.mapOlder.disabled=true;}
  try {
    const data=await api('history',{thread,cursor:older?conversation.before:undefined,
      after:pull&&conversation.capabilities.incremental?conversation.ordered.at(-1):undefined});
    if(data.threadId&&data.threadId!==thread)throw Error('聊天已变更，请刷新后核对。');
    if(older&&cursor!==conversation.before)return;
    let rows=data.messages||[],replace=false;
    if(!older&&Array.isArray(data.windowTurns)&&data.threadId===thread){
      const joined=await connectHistory(conversation,data,before=>api('history',{thread,cursor:before}));
      rows=joined.rows;
      if(joined.resetCursor)conversation.before=joined.before;
      conversation.latestTurns=data.windowTurns;
      if(joined.replace){
        replace=true;
        if(current()){
          conversation.position=historyAtBottom()?undefined:nodes.history.scrollTop;
          state.renderedThread=null;
        }
        conversation.ordered=[];
        conversation.records.clear();
        conversation.messageElements.clear();
      }
    }
    const added=addMessages(conversation,rows,older,replace);
    if(!older&&conversation.receiptMessages){
      added.push(...addMessages(conversation,conversation.receiptMessages,false));
      conversation.receiptMessages=null;
    }
    if(older||!conversation.initialized&&!replace)conversation.before=data.before;
    if(!older){
      conversation.historyError='';
      conversation.executionOnly=data.executionOnly===true;
      conversation.capabilities=data.capabilities||conversation.capabilities;
      conversation.status=data.status;conversation.runningTurn=data.turnId;
      conversation.modelSettings=data.modelSettings||null;
      const sourceThread=state.active?.id===thread?state.active:null;
      if(observeContinuation(thread,data,sourceThread?.title,sourceThread?state.project:null,data.turnId))persist();
      settleFirstAttachmentTurn(thread,data);
    }
    conversation.initialized=true;
    if(settleDiscussion(settings,thread,conversation.groups))persist();
    if(current()){
      notice(data.error||state.catalogWarning||(data.historyPartial?'云端 · 已同步部分历史，只读。':conversation.records.size?'':'这条聊天暂无可显示的已保存消息。'));
      drawHistory(added,older);
      drawStrip();
    } else if(sendTarget()?.id===thread)updateComposer();
  } catch(error){
    if(!older)conversation.historyError=error.message;
    if(current()&&state.mode==='project')board.historyChanged();
    if(current()&&!pull)notice(error.message);
  } finally{
    conversation[flag]=false;
    if(current()&&older){nodes.older.disabled=false;nodes.mapOlder.disabled=false;}
  }
}
function sendTarget(){
  if(state.mode==='project'||!state.active || state.active.source!=='codex')return null;
  const point=state.mode==='map'?map.draftTarget():null;
  if(point?.readOnly||point?.source==='chatgpt'||(point?.project&&state.projects.some(project=>project.id===point.project&&project.source==='chatgpt')))return null;
  const id=point?.thread||state.active.id;
  const title=state.threads.find(item=>item.id===id)?.title||(id===state.active.id?state.active.title:point?.title);
  return {id,project:point?.project||state.project,title:[point?.project!==state.project&&point?.projectTitle,title||'所选点所属聊天'].filter(Boolean).join(' · ')};
}
function ensureSendTarget(){
  const target=sendTarget();
  if(target&&target.id!==state.active?.id&&!ledger(target.id).initialized){
    refreshHistory({thread:target.id,initial:true});
  }
}
function changeMode(mode) {
  if(mode==='project'&&!board.enabled())return;
  if (state.mode === mode) return;
  if(state.mode==='project')board.leave();
  if(mode==='chat'&&byId('map-project-dialog').open)byId('map-project-dialog').close();
  if(state.mode==='chat'&&ledger()){
    const conversation=ledger();
    if(conversation.focused)conversation.focused.position=nodes.history.scrollTop;
    else conversation.position=nodes.history.scrollTop;
  }
  state.mode = mode;
  composerScope++;
  if(mode!=='map'){mapDropFeedback();laneDrag.reset();map.closeTemporary();}
  const workspace=document.querySelector('.workspace');
  workspace.dataset.mode=mode==='project'?'map':mode;
  workspace.toggleAttribute('data-project',mode==='project');
  document.documentElement.toggleAttribute('data-map-mode',mode!=='chat');
  if(mode!=='map')byId('map-appearance').open=false;
  for (const key of ['chat','project','map'])byId(key+'-mode').setAttribute('aria-pressed',String(mode===key));
  byId('map-view').hidden=mode==='chat';
  byId('chat-view').hidden=mode!=='chat'||Boolean(state.newDraft);
  byId('slots').hidden = mode !== 'map';
  if (mode==='map') {
    const conversation=ledger();
    map.setTurns(conversation?.groups || [],conversation?.historyVersion,true,state.active?.title);
    syncMapProjects();
    refreshMap();
    autoDispatch.refresh();
  }
  else if(mode==='project')board.sync();
  else if(ledger()){
    const conversation=ledger();
    showFocusedHistory();
    nodes.history.scrollTop=conversation.focused?.position??conversation.position??nodes.history.scrollHeight;
  }
  drawStrip();showDraft();historyButton();
}
function draftKey() {
  if(state.mode==='project')return board.draftKey();
  if(state.newDraft) return JSON.stringify(['new',state.newDraft.project]);
  if (!state.active) return '';
  const point = state.mode === 'map' ? map.draftTarget() : null;
  return JSON.stringify([point?.thread || state.active.id, point?.id || '']);
}
function showDraft() {
  const key=draftKey();
  if(key!==lastDraftKey){lastDraftKey=key;composerScope++;}
  const value=settings.drafts[key]||'';
  if(nodes.draft.value!==value)nodes.draft.value=value;
  invalidateWriterContext();
  updateComposer();
  ensureSendTarget();
}
async function refreshModels() {
  if (state.loadingModels) return;
  state.loadingModels = true;
  state.modelStatus = '正在读取 Codex 模型目录…';
  updateComposer();
  try {
    const data = await api('models');
    state.modelStatus = '';
    nodes.model.replaceChildren(new Option('Codex 默认', ''));
    for (const {id, label} of data.models) nodes.model.add(new Option(label, id));
    state.models=data.models;
    state.projectModels=data.models.filter(m=>data.projectModels?.includes(m.id))
      .map(m=>({...m,...data.projectOptions?.[m.id]}));
    engineOptions.setCatalog(data.models);
    if(!data.models.length)state.modelStatus='Codex 暂未返回自选模型。';
  } catch {
    nodes.model.replaceChildren(new Option('Codex 默认', ''));
    state.models=[];state.projectModels=[];
    engineOptions.setCatalog([]);
    state.modelStatus = '模型目录读取失败。';
  } finally {
    state.loadingModels = false;
    updateComposer();
  }
}
const unsettled = new Set(['submitting','accepted','running','unknown']);
const sendButtonLabel=nodes.send.querySelector('span:not(.sr)');
function resetSendPresentation(){
  delete nodes.composerStatus.dataset.state;
  nodes.composerStatus.title='';
  sendButtonLabel.textContent='发送';
  nodes.send.title='发送（Enter）';
  nodes.send.setAttribute('aria-label','发送');
}
function sendNotice(text,state,details=''){
  nodes.composerStatus.textContent=text;
  nodes.composerStatus.dataset.state=state;
  nodes.composerStatus.title=details||text;
}
function sendLabel(label){
  sendButtonLabel.textContent=label;
  nodes.send.title=['重试发送','接续发送'].includes(label)?label+'（Enter）':label;
  nodes.send.setAttribute('aria-label',label);
}
function sameDraft(attempt,text,files){
  return attempt?.text===text&&JSON.stringify(attempt.attachments||[])===JSON.stringify(files);
}
function acknowledgeDraft(attempt){
  if(!attempt.turnId||attempt.sent===false||!['accepted','running','complete'].includes(attempt.status))return;
  attempt.acknowledgedAt||=Date.now();
  if(attempt.draftReleased)return;
  const key=attempt.sourceDraftKey||attempt.key;
  if(typeof attempt.text!=='string')return;
  attempt.previewFiles||=(settings.draftAttachments?.[key]||[]).filter(item=>(attempt.attachments||[]).includes(item.id));
  attempt.draftReleased=true;
  if(!attempt.draftEdited){
    if(settings.drafts[key]===attempt.text)delete settings.drafts[key];
    if(draftKey()===key&&nodes.draft.value===attempt.text)nodes.draft.value='';
  }
  attachments.consume(key,attempt.attachments||[]);
  navigation.trackDraft(key);
}
function restoreAcknowledgedDraft(attempt,requested=false){
  if(!attempt.draftReleased||attempt.draftRestored||typeof attempt.text!=='string')return;
  const key=attempt.key,previous=settings.drafts[key]||'';
  const files=settings.draftAttachments||={};
  const current=files[key]||[];
  if(!requested&&(previous||current.length)){attempt.draftRetained=true;return;}
  attempt.draftRestored=true;delete attempt.draftRetained;
  const restored=[previous,attempt.text].filter(Boolean).join('\n\n');
  settings.drafts[key]=restored;
  if(draftKey()===key)nodes.draft.value=restored;
  if(attempt.previewFiles?.length){
    files[key]=[...new Map([...current,...attempt.previewFiles].map(item=>[item.id,item])).values()];
  }
  navigation.trackDraft(key);
}
function attemptProgress(attempt){
  if(!attempt)return '';
  if(attempt.status==='failed')return attempt.sent===false?'消息未发出':'回复未完成，草稿已保留';
  if(attempt.status==='complete')return '回复已完成';
  if(attempt.approvalRequired)return '等待审批';
  if(ledger(attempt.viewThread)?.stopRequested)return '正在停止回复';
  if(attempt.toolBlockCode==='astra_requires_sol')return '本机规则拦下了 Astra 的工具操作。需要操作文件时，可选 SOL。仍在等待回复。';
  if(attempt.toolBlocked)return '有一步未能执行，仍在等待回复';
  return attempt.status==='accepted'?'消息已受理，正在等待回复':'正在生成回复';
}
function updateElapsed(attempt){
  const elapsed=attempt.acknowledgedAt?Math.max(0,Math.floor((Date.now()-attempt.acknowledgedAt)/1000)):0;
  const clock=byId('history-live-elapsed');
  const value=['accepted','running'].includes(attempt.status)&&elapsed>=1?' · '+elapsed+' 秒':'';
  if(clock.textContent!==value)clock.textContent=value;
}
function renderSubmittedTurn(){
  const thread=state.active?.id,conversation=ledger(thread),attempt=thread&&settings.sendAttempts[thread];
  const host=byId('history-submitted'),live=byId('history-live'),body=byId('history-live-body'),label=byId('history-live-status');
  const accepted=state.mode==='chat'&&attempt?.turnId&&
    (['accepted','running','complete'].includes(attempt.status)&&attempt.sent!==false||attempt.status==='failed'&&attempt.sent===true);
  if(accepted&&conversation.focused&&!attempt.historyRevealed&&submissionFocus!==null&&submissionFocus.nonce===attempt.nonce&&
    submissionFocus.movement===historyMovement)leaveFocused(true);
  const eligible=accepted&&!conversation.focused;
  const nativeTurn=eligible&&conversation.groups.find(turn=>turn.id===attempt.turnId);
  const projected=eligible&&!nativeTurn?.user&&typeof attempt.text==='string';
  if(eligible&&attempt.status==='complete'&&nativeTurn?.user&&nativeTurn?.assistant&&Object.hasOwn(attempt,'text')){
    delete attempt.text;delete attempt.previewFiles;persist();
  }
  const stick=historyAtBottom();
  if(projected&&host.dataset.nonce!==attempt.nonce){
    host.replaceChildren();
    host.dataset.nonce=attempt.nonce;
    const item=element('article','',host);
    item.className='message submitted-message';
    item.dataset.speaker='user';
    item.dataset.turn=attempt.turnId;
    element('h2','我',item);
    const text=element('div','',item);
    text.className='message-body';
    text.textContent=attempt.text;
    item.append(messageFiles({attachments:attempt.previewFiles||[]},true));
  }
  if(!projected&&host.children.length){host.replaceChildren();delete host.dataset.nonce;}
  host.hidden=!projected;
  const active=eligible&&['accepted','running'].includes(attempt.status);
  const terminalPending=eligible&&!nativeTurn?.assistant&&['complete','failed'].includes(attempt.status);
  live.hidden=!(active||terminalPending);
  if(!live.hidden){
    const progress=attemptProgress(attempt);
    if(label.textContent!==progress)label.textContent=progress;
    updateElapsed(attempt);
    const partial=conversation.liveReply||'';
    const visiblePartial=nativeTurn?.assistant?'':partial;
    if(body.textContent!==visiblePartial)body.textContent=visiblePartial;
  }
  if(eligible&&conversation.initialized&&state.renderedThread===thread&&!attempt.historyRevealed){
    attempt.historyRevealed=true;
    persist();
    const sameSubmit=submissionFocus!==null&&submissionFocus.nonce===attempt.nonce;
    if(!sameSubmit||submissionFocus.movement===historyMovement){followBottom();return;}
  }
  if(eligible&&stick)followBottom();
}
function retryLock(attempt,text,files){
  const failure=failureState(attempt);
  return Boolean(failure&&!failure.retry&&sameDraft(attempt,text,files));
}
function continuationChild(source){
  if(!source)return null;
  const tail=ledger(source)?.runningTurn;
  if(!tail)return null;
  const pair=Object.entries(settings.continuationSources).findLast(([,origin])=>origin.id===source&&origin.sourceTail===tail);
  return pair?{id:pair[0],title:pair[1].childTitle||'接续聊天',project:pair[1].childProject||pair[1].project,
    openURL:pair[1].childURL}:null;
}
function rememberContinuation(source,child,origin){
  if(typeof child!=='string'||!child||child===source)return;
  settings.continuationSources[child]={...settings.continuationSources[child],...origin,id:source};
}
function observeContinuation(source,receipt,title,project,sourceTail){
  const child=receipt.continuationThreadId;
  if(!child||child===source)return false;
  const current=settings.continuationSources[child];
  const next={sourceTail,title:title||current?.title||'原聊天',project:project||current?.project,
    openURL:current?.openURL||'codex://threads/'+source,
    childTitle:receipt.continuationTitle||current?.childTitle||'接续聊天',
    childProject:receipt.continuationProjectId||current?.childProject||project,
    childURL:receipt.continuationOpenURL||current?.childURL};
  if(current?.id===source&&Object.entries(next).every(([key,value])=>current[key]===value))return false;
  rememberContinuation(source,child,next);
  return true;
}
function openContinuation(destination){
  changeMode('chat');
  return openThread(destination.project,{id:destination.id,title:destination.title||'接续聊天',source:'codex',
    openURL:destination.openURL||'codex://threads/'+destination.id});
}
function continuationAction(target,attempt){
  return Boolean(state.catalogCapabilities?.continueOnWriter&&target&&
    attempt?.status==='failed'&&attempt.sent===false&&['native_thread_open','continuation_thread_open'].includes(attempt.code)&&
    attempt.canCreateContinuation===true&&attempt.expectedTurnId===ledger(target.id)?.runningTurn&&!continuationChild(target.id));
}
function writerOccupied(attempt){
  return attempt?.status==='failed'&&attempt.sent===false&&['native_thread_open','continuation_thread_open'].includes(attempt.code);
}
const directRequests=new Map();
let writerWait=null, writerChoice=null;
function writerMatches(entry){
  return sendTarget()?.id===entry.thread&&draftKey()===entry.key&&composerScope===entry.scope&&
    settings.sendAttempts[entry.thread]?.nonce===entry.nonce&&sameDraft(entry,nodes.draft.value,attachments.ids(entry.key))&&
    entry.referenceScope===writerReferenceScope();
}
function writerReferenceScope(){
  const target=sendTarget();
  const anchors=referenceAnchors(target,ledger(target?.id));
  return JSON.stringify([anchors.length&&state.catalogCapabilities?.dispatched===true?autoDispatch.ready():true,
    anchors.map(({thread,turn,readOnly})=>[thread,turn,Boolean(readOnly)])]);
}
function renderContinuation(target,attempt){
  const hint=byId('continue-send-hint'),origin=byId('continuation-origin');
  const create=byId('continuation-create'),child=byId('continuation-child');
  const selected=target?.id||state.active?.id;
  const current=settings.continuationSources[selected];
  const existing=continuationChild(selected);
  const waiting=Boolean(writerWait&&writerWait.thread===selected);
  byId('writer-choice-open').hidden=!(writerOccupied(attempt)&&attempt.key===draftKey()&&sameDraft(attempt,nodes.draft.value,attachments.ids(attempt.key))&&!waiting);
  byId('writer-wait-cancel').hidden=!waiting;
  const ready=!nodes.send.hidden&&!nodes.send.disabled&&continuationAction(target,attempt);
  const occupied=writerOccupied(attempt)&&attempt.expectedTurnId===ledger(selected)?.runningTurn;
  create.hidden=!ready;
  const pending=occupied&&attempt.continuationPending;
  const receipt=existing&&settings.sendAttempts[existing.id];
  const submitted=receipt?.receiptThread===selected&&['accepted','running','complete'].includes(receipt?.status);
  hint.hidden=!(ready||existing&&occupied||pending||submitted);
  hint.textContent=ready?'此操作会复制原聊天的已保存上下文，并把草稿发到新聊天。':
    existing&&occupied?'已有接续聊天。可打开它查看上下文，再决定是否在那里发送。':
    pending?'接续聊天正在核对，当前草稿已保留。':
    submitted?'消息已提交到接续聊天。':'';
  origin.hidden=!current;
  origin.title=current?'返回 '+current.title:'';
  child.hidden=!existing;
  child.title=existing?'打开 '+existing.title:'';
}

function referenceAnchors(target,conversation){
  if(state.mode!=='map'||!target)return [];
  const anchors=map.referenceAnchors();
  if(anchors.length===2)return anchors;
  const anchor=anchors[0];
  return anchor&&conversation?.initialized&&anchor.thread===target.id&&anchor.turn!==conversation.runningTurn?[anchor]:[];
}

function updateComposer(){
  fitComposerDraft();
  if(state.mode==='project'){
    board.updateComposer();
    return;
  }
  const target=sendTarget(), conversation=ledger(target?.id || state.active?.id);
  const key=draftKey(), attempt=target && settings.sendAttempts[target.id];
  const anchors=referenceAnchors(target,conversation);
  const verifyDispatch=Boolean(anchors.length&&state.catalogCapabilities?.dispatched===true);
  const policy=anchors.some(anchor=>anchor.readOnly)?'执行记录仅供查看。请移出该只读槽位后发送。':
    verifyDispatch&&!autoDispatch.ready()?'正在核对派发来源。可移除槽位后继续发送。':'';
  references.update(anchors,state.catalogCapabilities?.references===true,policy);
  const referenceProblem=references.problem();
  const draftAttempt=state.newDraft&&settings.newAttempts[state.newDraft.project];
  const forkAttempt=target&&settings.forkAttempts[target.id];
  const profileAttempt=draftAttempt||attempt;
  const failure=profileAttempt?.key===key||state.newDraft?failureState(profileAttempt):null;
  resetSendPresentation();
  const availableFiles=!state.offline&&Boolean(state.newDraft||target);
  const attachmentUnavailable=state.offline?'重新连接后即可添加文件。':state.active?'当前聊天或圆点仅供查看。请选择可发送的本机聊天，再添加文件。':
    '请先选择本机聊天，再添加文件。';
  attachments.show(key,availableFiles,attachmentUnavailable);
  const hasContent=Boolean(nodes.draft.value.trim()||attachments.ids(key).length);
  const blockedFile=attachments.blocked(key);
  const files=attachments.ids(key);
  const fileStatus=blockedFile ? '「'+blockedFile.name+'」仅能预览。'+
    (blockedFile.sendReason||'发送前请移除此文件。') : '';
  const toHub=byId('continue-hub');
  const conversationBusy=['active','running','busy'].includes(conversation?.status)||conversation?.status?.type==='active';
  toHub.hidden=!(state.mode==='chat'&&state.catalogCapabilities?.parallelOriginal&&board.enabled()&&
    target?.id&&target.id===state.active?.id&&!state.offline&&(!state.directory||selection(target.id))&&!anchors.length&&
    !['submitting','unknown'].includes(attempt?.status)&&(conversationBusy||['accepted','running'].includes(attempt?.status)||writerOccupied(attempt)));
  if(!toHub.hidden){
    toHub.textContent=hasContent?'带草稿去总控':'在总控继续提问';
    toHub.title='当前聊天不变。转到点线总控，可在上一轮结束前继续提问。不会自动发送。';
    toHub.disabled=Boolean(attachments.pending(key)||writerWait||forkAttempt&&unsettled.has(forkAttempt.status));
    toHub.onclick=()=>board.fromChat(target.project,target.id,key).catch(err=>notice(err.message));
  }
  const forkPending=Boolean(forkAttempt&&unsettled.has(forkAttempt.status));
  const writerPending=Boolean(writerWait?.thread&&writerWait.thread===target?.id);
  const missing=state.directory&&(state.newDraft?!state.projects.some(p=>p.id===state.newDraft.project&&p.canCreate):
    target&&!selection(target.id));
  const busy=Boolean(missing||state.offline||attachments.pending(key)||writerPending||forkPending||state.newDraft?.sending||state.newDraft?.unknown||state.newDraft?.awaiting||state.loadingModels||attempt&&unsettled.has(attempt.status));
  const saved=Object.hasOwn(settings.draftModels,key)?settings.draftModels[key]:state.newDraft?settings.model||'':'';
  nodes.model.value=saved;
  const missingModel=Boolean(saved&&nodes.model.selectedIndex===-1);
  if(missingModel)nodes.model.value='';
  const requestedOptions=engineOptions.update(key,nodes.model.value,busy,state.newDraft?null:conversation?.modelSettings);
  nodes.model.options[0].textContent=requestedOptions.followingModel?'跟随 · '+requestedOptions.followingModel:'Codex 默认';
  const modelStatus=state.modelStatus||(missingModel?'模型目录里没有此模型，请重新选择。':requestedOptions.error);
  const modelLabel=nodes.model.selectedOptions[0]?.textContent||'Codex 默认';
  nodes.modelPicker.hidden=!state.newDraft&&!target;
  nodes.model.disabled=busy||nodes.model.options.length<2;
  nodes.refreshModels.disabled=busy;
  nodes.refreshModels.title=modelStatus||'刷新模型目录';
  const destination=byId('send-destination');
  destination.hidden=!target;
  const address=target?[target.title,modelLabel,...requestedOptions.summary]:[];
  const addressText=address.join(' · ');
  const side=state.mode==='map'&&target?destination.dataset.slotSide:'';
  const draftName=state.newDraft?'新聊天草稿':['草稿',side,target?'发给'+target.title:''].filter(Boolean).join('，');
  if(nodes.draft.getAttribute('aria-label')!==draftName)nodes.draft.setAttribute('aria-label',draftName);
  const description=[side,addressText].filter(Boolean).join(' · ');
  if(destination.title!==description)destination.title=description;
  if(destination.textContent!==addressText||destination.dataset.name!==(target?.title||'')){
    destination.replaceChildren();
    destination.dataset.name=target?.title||'';
    if(target){
      const name=document.createElement('strong'),options=document.createElement('span');
      name.textContent=address[0];
      options.textContent=' · '+address.slice(1).join(' · ');
      destination.append(name,options);
    }
  }
  byId('handoff').hidden=!target||!conversation?.initialized||conversation.capabilities?.send===true;
  byId('copy-draft').disabled=!nodes.draft.value.trim();
  byId('restore-sent-draft').hidden=!(attempt?.status==='failed'&&attempt.draftRetained&&attempt.key===key);
  byId('check-create').hidden=!(state.newDraft?.unknown&&state.catalogCapabilities?.createStatus===true);
  byId('check-create').disabled=checkingCreations.has(state.newDraft?.project);
  byId('check-send').hidden=attempt?.status!=='unknown'&&!(attempt?.status==='failed'&&failure&&!failure.retry&&!attempt.turnId);
  byId('check-send').disabled=Boolean(target&&checkingSends.has(target.id));
  byId('check-fork').hidden=forkAttempt?.status!=='unknown';
  byId('check-fork').disabled=Boolean(forkAttempt&&checkingForks.has(target.id));
  const live=byId('send-live'),matching=attempt?.key===key, mapMode=state.mode==='map';
  const streaming=mapMode&&matching&&['running','accepted'].includes(attempt?.status);
  const reply=streaming?[attemptProgress(attempt),attempt.text?'我：'+attempt.text:'',
    conversation?.liveReply].filter(Boolean).join('\n'):'';
  renderSubmittedTurn();
  live.hidden=!reply;
  if(live.textContent!==reply){live.textContent=reply;if(reply)live.scrollTop=live.scrollHeight;}
  byId('view-saved-reply').hidden=!(mapMode&&matching&&attempt?.status==='complete'&&attempt.turnId);
  const stop=byId('stop-turn');
  stop.hidden=!(attempt?.canInterrupt&&attempt?.turnId&&unsettled.has(attempt.status))||Boolean(conversation?.stopRequested);
  stop.disabled=Boolean(conversation?.interrupting);
  const dispatchedReadOnly=state.mode==='map'&&map.draftTarget()?.readOnly;
  const readonly=dispatchedReadOnly||state.active?.source==='chatgpt'||(state.mode==='map'&&map.draftTarget()?.source==='chatgpt');
  nodes.send.hidden=readonly;
  if(missing){
    nodes.send.disabled=true;
    renderContinuation(null,null);
    sendNotice('原目标已不在可用目录里。草稿已保留，请核对后再发。','warning');
    return;
  }
  if(state.newDraft){
    const draft=state.newDraft;
    nodes.send.disabled=!hasContent||busy||missingModel||Boolean(requestedOptions.error)||Boolean(blockedFile)||retryLock(draftAttempt,nodes.draft.value,files);
    if(draft.sending||draft.awaiting){
      sendLabel('发送中…');
      sendNotice(draft.sending?'正在提交首轮…':'首轮已受理，正在等待结果。','pending');
    }else if(draft.unknown)sendNotice(state.catalogCapabilities?.createStatus?
      '首轮是否发出还无法确认。草稿已保留，可点「核对首轮结果」。':
      '首轮是否发出还无法确认。草稿已保留，请到原生 Codex 核对。','warning',draft.error);
    else if(failure){
      sendNotice(failure.message,failure.retry?'error':'warning',draftAttempt.error);
      if(failure.retry)sendLabel('重试发送');
    }else nodes.composerStatus.textContent=draft.error||fileStatus||modelStatus||requestedOptions.hint||'按 Enter 发送并创建聊天。';
    renderContinuation(null,null);
    return;
  }
  const allowed=Boolean(target&&conversation?.capabilities?.send===true);
  nodes.send.disabled=!allowed||!hasContent||busy||conversationBusy||missingModel||Boolean(requestedOptions.error)||Boolean(blockedFile)||Boolean(referenceProblem)||retryLock(attempt,nodes.draft.value,files)||retryLock(forkAttempt,nodes.draft.value,files);
  renderContinuation(target,attempt);
  if(!target)nodes.composerStatus.textContent=dispatchedReadOnly?'这个槽位只读。原草稿已保留。':readonly?'云端聊天在此窗口只读，可从「原聊天」继续。':'';
  else if(writerPending){
    sendLabel('等待中…');
    sendNotice('正等待同一个聊天可写。可取消等待，草稿仍保留。','pending');
  }
  else if(forkPending){
    if(forkAttempt.status==='unknown')sendNotice('新聊天的发送结果还无法确认。草稿已保留，请点「核对新聊天」。','warning',forkAttempt.error);
    else{sendLabel('发送中…');sendNotice('正在另开聊天并提交消息…','pending');}
  }
  else if(forkAttempt?.status==='failed'&&forkAttempt.key===key&&forkAttempt.text===nodes.draft.value){
    const result=failureState(forkAttempt);
    sendNotice('新聊天：'+result.message,result.retry?'error':'warning',forkAttempt.error);
  }
  else if(attempt?.status==='unknown')sendNotice('发送结果还无法确认。草稿已保留，请点「核对结果」。','warning',attempt.error);
  else if(conversation.stopRequested&&unsettled.has(attempt?.status))nodes.composerStatus.textContent='已请求停止，正在核对回合结果。';
  else if(attempt?.approvalRequired&&unsettled.has(attempt.status))nodes.composerStatus.textContent='这轮遇到需要审批的操作，窗口没有代为批准。';
  else if(attempt&&unsettled.has(attempt.status)){
    sendLabel('发送中…');
    sendNotice(attempt.status==='submitting'?'正在提交消息…':'消息已受理，正在等待回复。','pending');
  }
  else if(fileStatus||referenceProblem)nodes.composerStatus.textContent=fileStatus||referenceProblem;
  else if(conversationBusy){sendLabel('正在回复…');sendNotice('这条聊天正在回复。回复结束后可发送这条草稿。','pending');}
  else if(failure){
    sendNotice(failure.message,failure.retry?'error':'warning',attempt.error);
    if(failure.retry)sendLabel('重试发送');
  }
  else if(!conversation.initialized)nodes.composerStatus.textContent='正在核对目标会话状态…';
  else if(conversation.newFailure)nodes.composerStatus.textContent=conversation.newFailure;
  else if(!allowed)nodes.composerStatus.textContent=conversation.capabilities.sendReason||'当前连接无法确认该聊天可以续发，草稿已保留。';
  else nodes.composerStatus.textContent=modelStatus||requestedOptions.hint||(attempt?.key===key&&attempt?.status==='complete'
    ? ['回复已保存',attempt.actualModel,attempt.recordedEffort&&effortCaption(attempt.recordedEffort),
      attempt.recordedServiceTier==='priority'?'已记录快速档':''].filter(Boolean).join(' · '):'');
}
nodes.draft.addEventListener('input', () => {
  const key = draftKey();
  if (!key) return;
  const id=sendTarget()?.id;
  const attempts=[settings.sendAttempts[id],settings.forkAttempts[id],settings.newAttempts[state.newDraft?.project]];
  for(const attempt of attempts){
    if(attempt&&!attempt.draftReleased&&unsettled.has(attempt.status)&&(attempt.sourceDraftKey||attempt.key)===key)
      attempt.draftEdited=true;
  }
  if (nodes.draft.value) settings.drafts[key] = nodes.draft.value;
  else delete settings.drafts[key];
  navigation.trackDraft(key);
  persist();
  invalidateWriterContext();
  updateComposer();
});
function nonce() {
  if(crypto.randomUUID)return crypto.randomUUID();
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
  return Array.from(bytes,(n,i)=>([4,6,8,10].includes(i)?'-':'')+n.toString(16).padStart(2,'0')).join('');
}
function openNewThread() {
  const project=state.projects.find(project=>project.id===state.project);
  if(!state.catalogCapabilities?.sendNew||!project?.canCreate)return;
  if(state.active&&state.mode==='chat'){
    const history=ledger()?.focused||ledger();
    if(history)history.position=nodes.history.scrollTop;
  }
  state.generation++;
  state.active=null;
  state.renderedThread=null;
  map.setThread(null);
  changeMode('chat');
  state.newDraft={project:project.id};
  settings.currentNewProject=project.id;
  persist();
  state.newDraft.awaiting=settings.newAttempts[project.id]?.status==='accepted';
  if(['unknown','submitting'].includes(settings.newAttempts[project.id]?.status)){
    state.newDraft.unknown=true;
    state.newDraft.openURL=settings.newAttempts[project.id].openURL;
    state.newDraft.error='未能确认首轮结果。请在原生 Codex 核对，草稿已保留。';
  }
  byId('new-project').textContent=project.title;
  const previous=settings.drafts[draftKey()]||settings.draftAttachments?.[draftKey()]?.length;
  byId('new-heading').textContent=previous?'继续编辑草稿':'开始新聊天';
  byId('new-explain').textContent=state.newDraft.unknown?'先核对首条消息是否已发出。':
    state.newDraft.awaiting?'首条消息已提交，正在等候回复。':
    previous?'这是上次留在这个项目里的首条消息。':'发送第一条消息后，这里会显示新对话。';
  byId('new-back').hidden=!settings.thread;
  notice();
  drawStrip();
  showDraft();
  refreshModels();
  nodes.draft.focus();
}
const checkingCreations=new Set();
async function receiveFirst(project,attempt,result){
  const current=state.newDraft?.project===project?state.newDraft:null;
  if(result.status==='failed'&&typeof result.sent==='boolean'){
    Object.assign(attempt,{status:'failed',error:result.error||'首轮没有提交。',sent:result.sent,code:result.code});
    if(current){current.unknown=false;current.awaiting=false;}
    persist();
    return;
  }
  if(result.status!=='accepted'||!result.threadId||!result.turnId){
    attempt.status='unknown';
    attempt.openURL=result.openURL||attempt.openURL;
    if(current){
      current.unknown=true;
      current.openURL=attempt.openURL;
      current.error=result.error||'未能确认首轮结果，草稿已保留。';
    }
    persist();
    return;
  }
  Object.assign(attempt,{status:'accepted',threadId:result.threadId,turnId:result.turnId});
  if(current){current.awaiting=true;current.unknown=false;}
  persist();
  if(current){
    const opened={id:result.threadId,source:'codex',title:result.title||'新聊天',openURL:result.openURL||'codex://threads/'+result.threadId};
    await openThread(project,opened);
    if(state.active?.id===result.threadId)await projects(result.threadId);
  }
}
async function checkFirst(){
  const current=state.newDraft, attempt=current&&settings.newAttempts[current.project];
  if(!current?.unknown||!attempt||checkingCreations.has(current.project))return;
  const project=current.project;
  checkingCreations.add(project);
  updateComposer();
  try{
    const result=await api('create',{project,nonce:attempt.nonce});
    if(settings.newAttempts[project]?.nonce===attempt.nonce)await receiveFirst(project,attempt,result);
  }catch(error){
    current.error=error.message;
  }finally{
    checkingCreations.delete(project);
    if(state.newDraft?.project===project)drawStrip();
  }
}
async function sendFirst() {
  const current=state.newDraft;
  if(!current||nodes.send.disabled)return;
  const text=nodes.draft.value,key=draftKey();
  const previous=settings.newAttempts[current.project];
  const files=attachments.ids(key);
  const same=previous?.status!=='failed'&&previous?.text===text&&JSON.stringify(previous.attachments||[])===JSON.stringify(files);
  const attempt=same?previous:{text,key,attachments:files,nonce:nonce(),...engineOptions.read()};
  attempt.status='submitting';
  if(!Object.hasOwn(attempt,'model'))attempt.model=settings.model||null;
  settings.newAttempts[current.project]=attempt;
  current.sending=true;
  current.error='';
  updateComposer();
  if(!await saveSubmission(attempt)){
    current.sending=false;updateComposer();return;
  }
  try{
    const result=await api('create',{}, {method:'POST',body:JSON.stringify({project:current.project,text,nonce:attempt.nonce,model:attempt.model,effort:attempt.effort,speed:attempt.speed,attachments:files.map(id=>({id}))})});
    if(settings.newAttempts[current.project]?.nonce===attempt.nonce){
      await receiveFirst(current.project,attempt,result);
    }
  }catch(error){
    current.error=error.message;
    attempt.error=error.message;
    if(error.httpStatus===400||error.receipt?.sent===false){
      attempt.status='failed';attempt.sent=false;attempt.code=error.receipt?.code;
    }else{
      attempt.status='unknown';current.unknown=true;
    }
    persist();
  }
  finally{current.sending=false;if(state.newDraft?.project===current.project)drawStrip();}
}
function settleFirstAttachmentTurn(thread,data){
  for(const [project,attempt] of Object.entries(settings.newAttempts)){
    if(attempt.status!=='accepted'||attempt.threadId!==thread||attempt.turnId!==data.turnId)continue;
    if(data.turnStatus==='completed'){
      attachments.consume(attempt.key,attempt.attachments||[]);
      if(!attempt.draftEdited&&settings.drafts[attempt.key]===attempt.text)delete settings.drafts[attempt.key];
      navigation.trackDraft(attempt.key);
      delete settings.newAttempts[project];
    } else if(['failed','interrupted'].includes(data.turnStatus)){
      attempt.status='failed';attempt.sent=true;attempt.error='首轮已提交，但没有完成。';
      ledger(thread).newFailure='首轮没有完成。可从「新聊天」找回原草稿和附件。';
    } else continue;
    persist();
    if(state.newDraft?.project===project){state.newDraft.awaiting=false;showDraft();}
  }
}
function applyReceipt(thread,result){
  const attempt=settings.sendAttempts[thread];
  if(!attempt||!result?.status)return;
  const before=JSON.stringify(attempt);
  const conversation=ledger(thread);
  attempt.status=result.status;
  attempt.error=result.error||'';
  if(Object.hasOwn(result,'sent'))attempt.sent=result.sent;
  attempt.code=result.code;
  attempt.canCreateContinuation=result.canCreateContinuation===true;
  attempt.continuationPending=result.continuationPending===true;
  observeContinuation(thread,result,attempt.title,attempt.project,attempt.expectedTurnId);
  attempt.turnId=result.turnId||attempt.turnId;
  attempt.actualModel=result.actualModel||attempt.actualModel;
  attempt.recordedEffort=result.recordedEffort||attempt.recordedEffort;
  attempt.recordedServiceTier=result.recordedServiceTier||attempt.recordedServiceTier;
  attempt.approvalRequired=Boolean(result.approvalRequired);
  attempt.canInterrupt=result.canInterrupt===true;
  if(!unsettled.has(result.status))conversation.stopRequested=false;
  attempt.viewThread=thread;
  if(result.toolBlocked===true)attempt.toolBlocked=true;
  if(result.toolBlockCode==='astra_requires_sol')attempt.toolBlockCode=result.toolBlockCode;
  const pending=['running','accepted'].includes(result.status);
  const partial=result.streamingMessage?.text??result.partial;
  if(!pending)conversation.liveReply='';
  else if(typeof partial==='string')conversation.liveReply=partial;
  if(Array.isArray(result.messages)&&result.turnId&&attempt.turnId===result.turnId){
    const verified=result.messages.filter(item=>item.turnId===result.turnId);
    if(conversation.initialized){
      const added=addMessages(conversation,verified,false);
      const marked=settleDiscussion(settings,thread,conversation.groups);
      if((added.length||marked)&&state.active?.id===thread)drawHistory(added);
    }else conversation.receiptMessages=verified;
  }
  if(settleDiscussion(settings,thread,conversation.groups)&&state.active?.id===thread)drawHistory();
  acknowledgeDraft(attempt);
  if(result.status==='failed')restoreAcknowledgedDraft(attempt);
  if(before!==JSON.stringify(attempt))persist();
  if(sendTarget()?.id===thread||state.active?.id===thread)updateComposer();
}
const checkingSends=new Set();
function moveDraftForContinuation(attempt,key){
  const stored=settings.draftAttachments||={};
  const moved=(stored[attempt.key]||[]).filter(item=>attempt.attachments.includes(item.id));
  const existing=stored[key]||[];
  if(moved.length)stored[key]=[...new Map([...existing,...moved].map(item=>[item.id,item])).values()];
  if(!Object.hasOwn(settings.drafts,key)){
    settings.drafts[key]=attempt.text;
    if(!attempt.draftEdited&&settings.drafts[attempt.key]===attempt.text)delete settings.drafts[attempt.key];
    attachments.consume(attempt.key,attempt.attachments);
    navigation.trackDraft(attempt.key);
    navigation.trackDraft(key);
  }
}
async function receiveSend(thread,receipt){
  const attempt=settings.sendAttempts[thread];
  if(!attempt)return thread;
  const child=receipt.continued===true&&typeof receipt.threadId==='string'&&receipt.threadId!==thread&&!attempt.receiptThread?
    receipt.threadId:null;
  const definite=['accepted','running','complete'].includes(receipt.status)&&receipt.turnId||
    receipt.status==='failed'&&typeof receipt.sent==='boolean';
  if(!child||!definite){applyReceipt(thread,receipt);return thread;}
  const existing=settings.sendAttempts[child];
  if(existing&&unsettled.has(existing.status)&&existing.nonce!==attempt.nonce){
    applyReceipt(thread,{status:'unknown',error:'接续聊天已有待核对的发送，请核对结果。'});
    return thread;
  }
  const shouldOpen=sendTarget()?.id===thread&&draftKey()===attempt.key&&!attempt.draftEdited&&
    submissionFocus!==null&&submissionFocus.nonce===attempt.nonce&&submissionFocus.scope===composerScope&&
    submissionFocus.generation===state.generation;
  const source=state.active?.id===thread?state.active:null;
  const origin={id:thread,sourceTail:attempt.expectedTurnId,title:attempt.title||source?.title||'原聊天',project:attempt.project||state.project,
    openURL:source?.openURL||'codex://threads/'+thread,childTitle:receipt.title,
    childProject:receipt.projectId||attempt.project||state.project,childURL:receipt.openURL};
  const key=JSON.stringify([child,'']);
  if(receipt.status==='failed')moveDraftForContinuation(attempt,key);
  rememberContinuation(thread,child,origin);
  settings.sendAttempts[child]={...attempt,receiptThread:thread,key,
    sourceDraftKey:receipt.status==='failed'?key:attempt.sourceDraftKey||attempt.key};
  delete settings.sendAttempts[thread];
  if(shouldOpen)settings.continuationResume={source:thread,child,
    project:receipt.projectId||attempt.project||state.project,openURL:receipt.openURL};
  applyReceipt(child,receipt);
  persist();
  if(shouldOpen){
    const link=settings.continuationResume;
    await openContinuation({id:child,title:receipt.title,project:link.project,openURL:link.openURL});
    if(settings.continuationResume===link)delete settings.continuationResume;
    persist();
    if(state.active?.id===child)projects(child);
  }else if(sendTarget()?.id===thread)updateComposer();
  return child;
}
async function checkSend(thread,explicit=false,recovery=false){
  const attempt=settings.sendAttempts[thread];
  if(!attempt||checkingSends.has(thread)||!unsettled.has(attempt.status)&&!(explicit&&attempt.status==='failed')||attempt.status==='submitting'&&!explicit)return;
  if(attempt.status==='unknown'&&!explicit&&!recovery)return;
  checkingSends.add(thread);
  if(explicit)updateComposer();
  try {
    const receipt=await api('send',{thread:attempt.receiptThread||thread,nonce:attempt.nonce});
    if(settings.sendAttempts[thread]?.nonce!==attempt.nonce)return;
    const recipient=await receiveSend(thread,receipt);
    if(['complete','failed'].includes(receipt.status))await refreshHistory({thread:recipient,pull:true});
    else if(['accepted','running'].includes(receipt.status)&&!receipt.messages?.length){
      const current=ledger(recipient);
      if(!current.lastReceiptRead||Date.now()-current.lastReceiptRead>=3500){
        current.lastReceiptRead=Date.now();
        await refreshHistory({thread:recipient,pull:true});
      }
    }
  } catch(error){
    if(explicit&&settings.sendAttempts[thread]?.nonce===attempt.nonce){
      applyReceipt(thread,{status:'unknown',error:error.message||'仍未找到确认回执，草稿已保留。'});
    }
  } finally {checkingSends.delete(thread);if(explicit&&sendTarget()?.id===thread)updateComposer();}
}
let sendTickBusy=false;
const recoveredSends=new Set();
async function pollSends(){
  if(state.offline||sendTickBusy)return;
  sendTickBusy=true;
  try {
    for(const [thread,attempt] of Object.entries(settings.sendAttempts)){
      if(['accepted','running'].includes(attempt.status))await checkSend(thread);
      else if(attempt.continueOnWriter&&attempt.status==='unknown'&&!recoveredSends.has(attempt.nonce)&&state.active?.id===thread){
        recoveredSends.add(attempt.nonce);await checkSend(thread,false,true);
      }
    }
    for(const attempt of Object.values(settings.newAttempts)){
      if(attempt.status==='accepted'&&attempt.threadId)await refreshHistory({thread:attempt.threadId,pull:true});
    }
  } finally {sendTickBusy=false;}
}
for(const attempt of [...Object.values(settings.sendAttempts),...Object.values(settings.forkAttempts)]){
  if(attempt.status==='submitting')attempt.status='unknown';
}
const checkingForks=new Set();
async function applyForkReceipt(attempt,receipt){
  attempt.status=receipt.status||'unknown';
  attempt.sent=receipt.sent;
  attempt.error=receipt.error||'';
  attempt.code=receipt.code;
  attempt.turnId=receipt.turnId;
  attempt.threadId=receipt.threadId;
  persist();
  const accepted=['accepted','running','complete'].includes(attempt.status);
  const failed=attempt.status==='failed'&&typeof attempt.sent==='boolean';
  if(!receipt.threadId||!accepted&&!failed||accepted&&!receipt.turnId){
    if(accepted){attempt.status='unknown';persist();}
    if(sendTarget()?.id===attempt.thread)updateComposer();
    return;
  }
  if(failed){
    const key=JSON.stringify([receipt.threadId,'']);
    settings.drafts[key]??=attempt.text;
    const stored=settings.draftAttachments||={};
    const moved=(stored[attempt.key]||[]).filter(item=>attempt.attachments.includes(item.id));
    if(moved.length){
      const existing=stored[key]||[];
      stored[key]=[...new Map([...existing,...moved].map(item=>[item.id,item])).values()];
    }
    settings.sendAttempts[receipt.threadId]={...attempt,key,status:'failed'};
  }
  if(!attempt.draftEdited&&settings.drafts[attempt.key]===attempt.text)delete settings.drafts[attempt.key];
  attachments.consume(attempt.key,attempt.attachments);
  navigation.trackDraft(attempt.key);
  if(settings.sendAttempts[attempt.thread])settings.sendAttempts[attempt.thread].forkHandled=true;
  delete settings.forkAttempts[attempt.thread];
  persist();
  if(sendTarget()?.id!==attempt.thread||draftKey()!==attempt.key)return;
  await projects(receipt.threadId);
  if(state.active?.id!==receipt.threadId&&sendTarget()?.id===attempt.thread){
    await openThread(receipt.projectId||state.project,{id:receipt.threadId,title:'分支聊天',source:'codex',openURL:receipt.openURL});
  }
}
async function checkFork(){
  const target=sendTarget();
  const attempt=target&&settings.forkAttempts[target.id];
  if(attempt?.status!=='unknown'||checkingForks.has(attempt.thread))return;
  checkingForks.add(attempt.thread);updateComposer();
  try{
    await applyForkReceipt(attempt,await api('fork-send',{thread:attempt.thread,nonce:attempt.nonce}));
  }catch(error){
    attempt.error=error.message;persist();
  }finally{
    checkingForks.delete(attempt.thread);
    if(sendTarget()?.id===attempt.thread)updateComposer();
  }
}
async function interrupt(){
  const target=sendTarget(), attempt=target&&settings.sendAttempts[target.id];
  if(!attempt?.canInterrupt||!attempt.turnId||!unsettled.has(attempt.status))return;
  const conversation=ledger(target.id);
  if(conversation.interrupting)return;
  conversation.interrupting=true;updateComposer();
  try{
    const result=await api('interrupt',{}, {method:'POST',body:JSON.stringify({thread:target.id,turnId:attempt.turnId})});
    if(result.status==='interrupting')conversation.stopRequested=true;
    else if(result.status)applyReceipt(target.id,result);
    await checkSend(target.id,true);
  }catch(error){if(sendTarget()?.id===target.id)notice(error.message);}
  finally{conversation.interrupting=false;if(sendTarget()?.id===target.id)updateComposer();}
}
function invalidateWriterContext(){
  if(writerChoice&&!writerMatches(writerChoice)&&byId('writer-dialog').open)byId('writer-dialog').close();
  if(writerWait&&!writerMatches(writerWait))cancelWriterWait();
}
function showWriterChoice(entry){
  if(!writerMatches(entry))return;
  const target=sendTarget(),attempt=settings.sendAttempts[target.id];
  if(!writerOccupied(attempt))return;
  writerChoice=entry;
  const dialog=byId('writer-dialog'),child=continuationChild(target.id);
  const openNew=continuationAction(target,attempt), existing=Boolean(child);
  byId('writer-create').hidden=!openNew;
  byId('writer-existing').hidden=!existing;
  byId('writer-existing').textContent=existing&&canCopyToContinuation(target,child)?'把原稿带到接续聊天':'打开接续聊天';
  const mayWait=state.catalogCapabilities?.retryWriter===true&&sameWriterOptions(directRequests.get(entry.nonce));
  byId('writer-wait').hidden=!mayWait;
  byId('writer-explanation').textContent='「'+target.title+'」正由原生 Codex 的另一窗口占用。当前聊天和草稿均已保留。';
  byId('writer-choice-explanation').textContent=existing?
    '对应的接续聊天是「'+child.title+'」。打开后可以确认目标和要发送的内容。':
    openNew?'另开会带上当前聊天的已保存上下文，并把草稿发送到新的接续聊天。':
    mayWait?'等待会尝试继续写入当前聊天。取消后可以继续编辑草稿。':'可以取消，返回原聊天的草稿。';
  if(!dialog.open)dialog.showModal();
}
function writerEntry(attempt,thread){
  return {thread,key:attempt.key,scope:composerScope,nonce:attempt.nonce,text:attempt.text,attachments:attempt.attachments,referenceScope:writerReferenceScope()};
}
async function cancelWriterWait(expired=false){
  const wait=writerWait;
  if(!wait)return;
  writerWait=null;
  clearTimeout(wait.timer);clearTimeout(wait.expires);
  const attempt=settings.sendAttempts[wait.thread];
  if(wait.inFlight&&attempt?.nonce===wait.nonce&&unsettled.has(attempt.status)){
    applyReceipt(wait.thread,{status:'unknown',error:'等待已停止，正在核对最后一次是否发出。'});
  }else if(attempt?.nonce===wait.nonce&&writerOccupied(attempt)){
    applyReceipt(wait.thread,{status:'failed',sent:false,code:expired?'writer_wait_expired':'writer_wait_cancelled'});
  }
  updateComposer();
  if(!wait.started)return;
  try{
    const result=await api('cancel-writer-wait',{}, {method:'POST',body:JSON.stringify({thread:wait.thread,nonce:wait.nonce})});
    if(settings.sendAttempts[wait.thread]?.nonce!==wait.nonce||!wait.inFlight)return;
    if(result.status==='cancelled'&&settings.sendAttempts[wait.thread].status==='unknown'){
      applyReceipt(wait.thread,{status:'failed',sent:false,code:'writer_wait_cancelled'});
    }else await checkSend(wait.thread,false,true);
  }catch{
    // A lost cancel response cannot prove whether the last POST reached the server.
  }
}
async function retryWriterWait(){
  const wait=writerWait;
  if(!wait)return;
  if(!writerMatches(wait)){await cancelWriterWait();return;}
  if(Date.now()>=wait.deadline){await cancelWriterWait(true);return;}
  const attempt=settings.sendAttempts[wait.thread];
  attempt.status='submitting';wait.inFlight=true;wait.started=true;
  updateComposer();
  if(!await saveSubmission(attempt)){
    wait.inFlight=false;
    clearTimeout(wait.timer);clearTimeout(wait.expires);
    if(writerWait===wait)writerWait=null;
    updateComposer();return;
  }
  if(writerWait!==wait||!writerMatches(wait))return;
  let receipt;
  try{
    receipt=await api('send',{}, {method:'POST',body:JSON.stringify({...wait.body,retryWriter:true})});
  }catch(error){
    receipt={...error.receipt,status:error.receipt?.status||'unknown',error:error.message};
  }
  if(settings.sendAttempts[wait.thread]?.nonce!==wait.nonce)return;
  if(writerWait!==wait&&writerOccupied(receipt))return;
  wait.inFlight=false;
  await receiveSend(wait.thread,{...receipt,status:receipt?.status||'unknown'});
  if(writerWait!==wait)return;
  if(writerOccupied(receipt)&&writerMatches(wait)){
    wait.timer=setTimeout(retryWriterWait,1700);
  }else{
    clearTimeout(wait.expires);
    writerWait=null;
    directRequests.delete(wait.nonce);
    updateComposer();
    if(['complete','failed'].includes(receipt?.status))refreshHistory({thread:wait.thread,pull:true});
  }
}
function sameWriterOptions(body){
  if(!body)return false;
  const options=engineOptions.read();
  return ['model','effort','speed'].every(key=>body[key]===options[key]);
}
function startWriterWait(){
  const choice=writerChoice,body=choice&&directRequests.get(choice.nonce);
  if(!sameWriterOptions(body)||!writerMatches(choice)||writerWait||state.catalogCapabilities?.retryWriter!==true)return;
  byId('writer-dialog').close();
  writerWait={...choice,body,deadline:Date.now()+45000,expires:setTimeout(()=>cancelWriterWait(true),45000)};
  retryWriterWait();
}
function canCopyToContinuation(target,child){
  const key=JSON.stringify([child.id,'']);
  return target.project&&child.project===target.project&&!settings.drafts[key]&&!attachments.ids(key).length&&
    !referenceAnchors(target,ledger(target.id)).length;
}
async function openExistingContinuation(){
  const choice=writerChoice;
  if(!choice||!writerMatches(choice))return;
  const target=sendTarget(),child=continuationChild(target.id);
  if(!child)return;
  const dialog=byId('writer-dialog'),button=byId('writer-existing');
  let verified=false;
  if(canCopyToContinuation(target,child)){
    button.disabled=true;
    try{
      const directory=await api('threads',{project:target.project});
      verified=directory.threads?.some(thread=>thread.id===child.id&&thread.source==='codex')===true;
    }catch{}finally{button.disabled=false;}
  }
  if(!dialog.open||writerChoice!==choice||!writerMatches(choice))return;
  const key=JSON.stringify([child.id,'']);
  const existing=Boolean(settings.drafts[key]||attachments.ids(key).length);
  const copy=verified&&canCopyToContinuation(target,child);
  if(copy){
    settings.drafts[key]=choice.text;
    const records=(settings.draftAttachments[choice.key]||[]).filter(item=>choice.attachments.includes(item.id));
    if(records.length)settings.draftAttachments[key]=records.slice();
    persist();
  }
  dialog.close();
  await openContinuation(child);
  if(state.active?.id===child.id)notice(copy?'已把原稿和附件带到这条接续聊天。核对后可直接发送。':
    existing?'此接续聊天已有草稿，原稿和该草稿均已保留。':'原稿保留在原聊天。需要核对项目或回合参考后再发送。');
}
async function send(event,explicitContinuation=false){
  event.preventDefault();
  if(state.offline)return;
  if(composerKeys.isComposing()){
    sendNotice('请先确认输入法候选，再发送。','warning');
    return;
  }
  if(state.mode==='project'){await board.submit();return;}
  if(state.newDraft){await sendFirst();return;}
  const target=sendTarget();
  if(nodes.send.disabled||!target)return;
  if(explicitContinuation&&!continuationAction(target,settings.sendAttempts[target.id]))return;
  const thread=target.id, conversation=ledger(thread);
  const text=nodes.draft.value, key=draftKey();
  const files=attachments.ids(key);
  const continueOnWriter=explicitContinuation;
  const referenceIds=references.read();
  const attempt={key,text,title:target.title,project:target.project||state.project,...engineOptions.read(),attachments:files,
    nonce:nonce(),expectedTurnId:conversation.runningTurn||null,status:'submitting',continueOnWriter};
  const body={thread,text,nonce:attempt.nonce,model:attempt.model,effort:attempt.effort,speed:attempt.speed,
    expectedTurnId:attempt.expectedTurnId,attachments:files.map(id=>({id})),
    ...(continueOnWriter?{continueOnWriter:true}:{}),...(referenceIds.length?{references:referenceIds}:{})};
  // Bind the marker locally after constructing the wire body. Neither the
  // marker nor its title or origin belongs in a request to the chat service.
  const prepared=state.mode==='chat'&&!continueOnWriter&&preparedFor(settings,thread);
  if(prepared)attempt.discussionToken=prepared.token;
  const previous=settings.sendAttempts[thread];
  if(previous)directRequests.delete(previous.nonce);
  if(!explicitContinuation)directRequests.set(attempt.nonce,body);
  settings.sendAttempts[thread]=attempt;
  const choice=writerEntry(attempt,thread);
  submissionFocus={nonce:attempt.nonce,movement:historyMovement,scope:composerScope,generation:state.generation};
  updateComposer();
  if(!await saveSubmission(attempt)){
    directRequests.delete(attempt.nonce);
    return;
  }
  try{
    const receipt=await api('send',{}, {method:'POST',body:JSON.stringify(body)});
    const recipient=await receiveSend(thread,{...receipt,status:receipt.status||'unknown'});
    if(!explicitContinuation&&writerOccupied(receipt))showWriterChoice(choice);
    else directRequests.delete(attempt.nonce);
    if(['complete','failed'].includes(receipt.status))await refreshHistory({thread:recipient,pull:true});
    else if(['accepted','running'].includes(receipt.status)&&!receipt.messages?.length){
      const current=ledger(recipient);
      if(!current.lastReceiptRead||Date.now()-current.lastReceiptRead>=3500){
        current.lastReceiptRead=Date.now();
        await refreshHistory({thread:recipient,pull:true});
      }
    }
  } catch(error){
    const receipt=error.receipt;
    const unsent=error.httpStatus===400||receipt?.sent===false;
    if(settings.sendAttempts[thread]?.nonce===attempt.nonce){
      await receiveSend(thread,{...receipt,status:receipt?.status||(unsent?'failed':'unknown'),sent:unsent?false:receipt?.sent,error:error.message});
      if(!explicitContinuation&&writerOccupied(settings.sendAttempts[thread]))showWriterChoice(choice);
      else directRequests.delete(attempt.nonce);
    }
  }
}
function drawableMapProjects() {
  return state.projects.filter(project=>project.source==='codex'||project.mapReadable===true);
}
function mapSelection() {
  const threads=settings.mapThreadSelection||null;
  const local=new Set(drawableMapProjects().map(project=>project.id));
  // In the desktop catalog the sidebar has a verified owner for each chat.
  // Without an explicit comparison, never expand that owner to the whole project.
  if(state.desktopSync&&!Array.isArray(settings.mapProjects)){
    const current=selection(state.active?.id);
    if(!current||current.project!==state.project||!local.has(state.project)||!canOrganize(current.thread)||
       state.conversations.get(current.thread.id)?.executionOnly)return {projects:[],threads:{},automatic:true};
    return {projects:[state.project],threads:{[state.project]:[current.thread.id]},automatic:true};
  }
  const projects=Array.isArray(settings.mapProjects) ? settings.mapProjects.filter(id=>local.has(id)) :
    local.has(state.project) ? [state.project] : [];
  return {projects,threads:threads&&Object.fromEntries(projects.filter(id=>Object.hasOwn(threads,id)).map(id=>[id,threads[id]]))};
}
function syncMapProjects() {
  const selection=mapSelection();
  byId('map-project-count').textContent=selection.projects.length;
  byId('map-sets-auto').textContent=state.desktopSync?'跟随左栏聊天':'跟随左栏项目';
  map.setScope(selection.projects,selection.threads);
  return selection;
}
function changeMapSelection(project,thread,checked,rows) {
  state.dropGeneration++;mapDropFeedback();clearMapRemoval();
  const current=mapSelection();
  const ids=current.automatic?current.projects:settings.mapProjects||[];
  const prior=current.automatic?current.threads:settings.mapThreadSelection||{};
  let threads=prior[project]||(ids.includes(project)?rows.map(item=>item.id):[]);
  if(!thread)threads=checked?rows.map(item=>item.id):[];
  else if(checked)threads=threads.includes(thread)?threads:[...threads,thread];
  else threads=threads.filter(id=>id!==thread);
  settings.mapThreadSelection={...prior,[project]:threads};
  settings.mapProjects=threads.length ? (ids.includes(project)?ids:[...ids,project]) : ids.filter(id=>id!==project);
  persist();
  syncMapProjects();
  map.showMapTop();
  refreshMap();
}
function mapDropFeedback(text=''){
  const label=byId('map-drop-feedback');
  label.textContent=text;
  label.hidden=!text;
}
let mapRemovalUndo;
window.addEventListener('pagehide',()=>{state.dropGeneration++;});
function clearMapRemoval(){
  mapRemovalUndo=null;
  byId('map-lane-undo').hidden=true;
  byId('map-lane-undo').textContent='撤回移出';
}
async function removeMapLanes(items){
  if(state.mode!=='map'||!items.length)return;
  clearMapRemoval();
  const operation=++state.dropGeneration;
  const prior=mapSelection(),remove=new Map();
  for(const {project,id} of items){
    if(!remove.has(project))remove.set(project,new Set());
    remove.get(project).add(id);
  }
  const selection={...prior.threads};
  try{
    await Promise.all([...remove].map(async([project,ids])=>{
      const rows=selection[project]||(await api('threads',{project})).threads
        .filter(row=>row.source==='codex'||row.mapReadable===true).map(row=>row.id);
      selection[project]=rows.filter(id=>!ids.has(id));
    }));
  }catch{
    if(state.dropGeneration===operation)mapDropFeedback('未能核对所选线路，图中内容已保留。');
    return;
  }
  if(state.mode!=='map'||state.dropGeneration!==operation)return;
  mapRemovalUndo={projects:settings.mapProjects,threads:settings.mapThreadSelection};
  if(remove.size){
    settings.mapThreadSelection=selection;
    settings.mapProjects=prior.projects.filter(project=>!Object.hasOwn(selection,project)||selection[project].length);
  }
  byId('map-lane-undo').hidden=false;
  mapDropFeedback('已从图中移出 '+items.length+' 条线路。');
  persist();
  syncMapProjects();
  refreshMap();
}
function undoMapRemoval(){
  if(!mapRemovalUndo)return;
  state.dropGeneration++;
  const switched=mapRemovalUndo.switched;
  settings.mapProjects=mapRemovalUndo.projects;
  settings.mapThreadSelection=mapRemovalUndo.threads;
  clearMapRemoval();
  mapDropFeedback(switched?'已恢复切换前的同屏线路。':'已恢复移出的线路。');
  persist();
  syncMapProjects();
  refreshMap();
}
async function switchMapSet(selection,title,missing=0){
  const previous={projects:settings.mapProjects,threads:settings.mapThreadSelection,switched:true};
  const token=++state.dropGeneration;
  laneDrag.reset();
  clearMapRemoval();
  settings.mapProjects=selection?.projects;
  settings.mapThreadSelection=selection?.threads;
  mapRemovalUndo=previous;
  const undo=byId('map-lane-undo');
  undo.textContent='撤回切换';undo.hidden=false;
  persist();syncMapProjects();map.showMapTop();
  mapDropFeedback('正在读取线路…');
  const feed=await refreshMap(false,true);
  if(token!==state.dropGeneration||state.mode!=='map')return;
  // A reload can cancel the read after the user has already saved this
  // selection. Only an actual rejection from the service may undo the switch.
  if(feed?.error?.httpStatus&&selection){
    undoMapRemoval();
    mapDropFeedback('组合暂时无法读取，已恢复原选择。');return;
  }
  if(feed?.error){mapDropFeedback('已保留所选线路，连接恢复后请点刷新。');return;}
  const expected=selection?Object.values(selection.threads).flat().length+missing:0;
  const available=new Set(map.laneSelection().map(l=>l.id)).size;
  mapDropFeedback(expected>available?'显示 '+available+' / '+expected+' 条。其余聊天暂不可读，组合已保留。':'已切换到「'+title+'」。');
}
async function addDraggedChats(items) {
  const generation=++state.dropGeneration;
  const local=new Set(drawableMapProjects().map(item=>item.id));
  const accepted=items.filter(item=>local.has(item.project)&&!readOnlyDispatched.has(item.id)&&(item.source==='codex'||item.mapReadable));
  const hasCloud=items.some(item=>item.source==='chatgpt');
  if(!accepted.length){
    const reason=items.some(item=>readOnlyDispatched.has(item.id))?'派发任务保存在执行记录里。':hasCloud?'这条云端聊天目前只有目录，独立窗口无法读取可绘制的回合。':'未核实聊天的本机项目归属，无法加入回合画布。';
    if(state.mode==='map')mapDropFeedback(reason);
    else notice(reason);
    return;
  }
  if(state.newDraft){notice('先关闭新聊天草稿，便可把已保存的聊天拖入回合画布。');return;}
  clearMapRemoval();
  const startingThread=state.active?.id;
  state.dropInProgress=generation;
  const prior=mapSelection();
  const projects=Array.isArray(settings.mapProjects)?[...settings.mapProjects]:[];
  const threads={...settings.mapThreadSelection};
  append(accepted);
  if(!Array.isArray(settings.mapProjects)){
    const drawn=map.laneSelection();
    if(!drawn.length&&startingThread&&local.has(state.project)&&ledger()?.groups.length)drawn.push({project:state.project,id:startingThread});
    const retained=drawn.filter(item=>local.has(item.project));
    const order=[...new Set([...retained,...accepted].map(item=>item.project))];
    append(retained);
    projects.sort((a,b)=>order.indexOf(a)-order.indexOf(b));
    for(const project of order){
      const ids=[...retained,...accepted].filter(item=>item.project===project).map(item=>item.id);
      threads[project]=[...new Set(ids)];
    }
  }
  settings.mapProjects=projects;
  settings.mapThreadSelection=threads;
  persist();
  changeMode('map');
  syncMapProjects();
  mapDropFeedback('正在读取 '+accepted.length+' 条聊天的回合…');
  const outcome=await refreshMap().catch(error=>({error}));
  if(state.dropInProgress===generation)state.dropInProgress=null;
  if(state.dropGeneration!==generation||state.active?.id!==startingThread||state.mode!=='map')return;
  const available=accepted.filter(item=>map.hasLane(item.id));
  if(available.length){
    if(startingThread)(settings.mapVisibilityRecovery||={})[startingThread]=true;
    map.showLane(available[0].id);
  }
  const unavailable=accepted.length-available.length;
  const messages=[];
  if(available.length)messages.push('已在图上定位 '+available.length+' 条聊天'+(unavailable?'':'。'));
  if(unavailable)messages.push(outcome?.error?'暂时无法读取部分所选聊天。可点右上刷新重试。':
    unavailable+' 条已加入选择，暂无可显示的保存回合。');
  if(hasCloud&&items.length>accepted.length)messages.push('云端聊天目前只有目录，无法绘制。');
  else if(items.length>accepted.length)messages.push('其余聊天的本机项目归属尚未核实。');
  mapDropFeedback(messages.join(' '));

  function append(chats){
    for(const {project,id} of chats){
      if(!projects.includes(project))projects.push(project);
      if(prior.projects.includes(project)&&Array.isArray(settings.mapProjects)&&!threads[project])continue;
      const previous=threads[project]||[];
      if(!previous.includes(id))threads[project]=[...previous,id];
    }
  }
}
// Older rounds are read only for the explicitly chosen lane. Bind the page
// to the selected project, thread and current overview, even on A → B → A.
const olderLaneRequests=new WeakSet();
async function readEarlier(lane){
  const conversation=ledger()||state.emptyMap,feed=conversation.mapFeed;
  const prior=feed?.lanes.find(item=>item.id===lane.id&&item.projectId===lane.projectId);
  if(!prior||prior.before!==lane.before||!lane.before||olderLaneRequests.has(prior))return;
  const generation=state.generation,root=state.active?.id,selection=feed.selection;
  const current=()=>{
    const live=mapSelection();
    return generation===state.generation&&state.mode==='map'&&root===state.active?.id&&
      feed===conversation.mapFeed&&selection===JSON.stringify([live.projects,live.threads])&&feed.lanes.includes(prior);
  };
  olderLaneRequests.add(prior);
  try{
    const page=await api('map/overview',{project:state.project,thread:root,projects:JSON.stringify([lane.projectId]),
      threadSelection:JSON.stringify({[lane.projectId]:[lane.id]}),lane:lane.id,cursor:lane.before});
    if(!current())return;
    const older=page.lanes?.find(row=>row.id===lane.id&&row.projectId===lane.projectId&&row.source==='codex');
    if(!older||!Array.isArray(older.turns))throw Error();
    const ids=new Set(prior.turns.map(t=>t.id));
    const added=older.turns.filter(turn=>{
      if(!turn.id||ids.has(turn.id))return false;
      ids.add(turn.id);return true;
    });
    const before=older.before===prior.before?null:older.before;
    const expanded={...prior,before,expanded:true,turns:[...added,...prior.turns]};
    feed.lanes=feed.lanes.map(item=>item===prior?expanded:item);
    map.setRelated(feed);
    return {latest:added.at(-1),count:added.length,more:Boolean(before)};
  }catch{
    if(current())throw Error('未能核对这条线路的更早回合，已保留当前画布。');
  }finally{olderLaneRequests.delete(prior);}
}
function retainEarlier(lane,previous){
  if(!previous?.expanded||lane.projectId!==previous.projectId||lane.source!==previous.source)return lane;
  // Only join at a verified overlap. Do not invent continuity across a gap.
  const first=previous.turns.findIndex(turn=>turn.id===lane.turns[0]?.id);
  if(first<0)return lane;
  const ids=new Set(lane.turns.map(t=>t.id));
  return {...lane,expanded:true,before:previous.before,turns:[
    ...previous.turns.slice(0,first).filter(t=>!ids.has(t.id)),...lane.turns]};
}
async function refreshMap(more=false,fresh=false) {
  const conversation=ledger()||state.emptyMap,thread=state.active?.id||'',project=state.project||'';
  const button=byId('map-more'), description=byId('map-description');
  const {projects:ids,threads}=syncMapProjects(), selection=JSON.stringify([ids,threads]);
  const current=()=>{const next=mapSelection();return (state.active?.id||'')===thread&&(state.project||'')===project&&state.mode==='map'&&JSON.stringify([next.projects,next.threads])===selection;};
  if(!ids.length) {
    button.hidden=true;button.disabled=false;
    map.setRelated(null);
    return;
  }
  let feed=conversation.mapFeed?.selection===selection?conversation.mapFeed:null;
  const pageGoal=fresh?feed?.pages||1:1;
  const expanded=new Map((fresh?feed?.lanes||[]:[]).filter(l=>l.expanded).map(l=>[l.id,l]));
  if(fresh)feed=null;
  const exact=Boolean(threads&&ids.every(id=>Object.hasOwn(threads,id)));
  button.hidden=exact||!feed?.more;
  if(!Array.isArray(settings.mapProjects)&&state.projects.find(item=>item.id===project)?.unassigned){
    button.hidden=true;
    return;
  }
  if(!fresh&&conversation.loadingMap?.selection===selection)return conversation.loadingMap.done;
  if(!more&&feed?.ready){map.setRelated(feed);revealPreviouslyHiddenLine(thread,threads);return feed;}
  if(feed)map.setRelated(feed);
  if(more&&!feed?.more)return;
  const request={selection};
  conversation.loadingMap=request;button.disabled=true;
  request.done=(async()=>{
    try {
      do {
        const data=await api('map/overview',{project,thread,projects:JSON.stringify(ids),threadSelection:threads?JSON.stringify(threads):undefined,afterLane:feed?.more,fresh:fresh?1:undefined});
        if(!current()||conversation.loadingMap!==request)return;
        if(expanded.size)data.lanes=data.lanes.map(l=>retainEarlier(l,expanded.get(l.id)));
        const merged=(older,newer,key)=>Array.from(new Map([...(older||[]),...(newer||[])].map(item=>[item[key],item])).values());
        feed={...data,selection,pages:(feed?.pages||0)+1,lanes:merged(feed?.lanes,data.lanes,'id'),stageGroups:merged(feed?.stageGroups,data.stageGroups,'threadId')};
        // Preserve the viewport while reloading a multi-page map.
        if(fresh&&feed.more&&feed.pages<pageGoal)continue;
        conversation.mapFeed=feed;
        map.setRelated(feed);
        autoDispatch.refresh();
        updateComposer();
        ensureSendTarget();
        button.hidden=exact||!feed.more;
        button.title=data.warnings?.length?'部分线路暂未读取，已显示可用回合。':'';
        const represented=new Set(feed.lanes.map(lane=>lane.projectId));
        if(data.anchorIncluded&&conversation.groups.length)represented.add(project);
        const drawn=new Set(feed.lanes.map(lane=>lane.id));
        if(data.anchorIncluded&&conversation.groups.length)drawn.add(thread);
        const exactPending=threads&&Object.values(threads).some(list=>list.some(id=>!drawn.has(id)));
        if(!feed.more&&exactPending)description.textContent='部分已选聊天暂无可显示的保存回合。';
        if(!feed.more||more||!exactPending&&!data.projects?.some(item=>item.count>0&&!represented.has(item.id))){
          feed.ready=true;
          break;
        }
      } while(feed.more);
      if(feed?.ready)revealPreviouslyHiddenLine(thread,threads);
      return feed;
    } catch(error){
      if(current()&&conversation.loadingMap===request)description.textContent='暂时无法读取所选项目的全部回合。';
      return {error};
    } finally {
      if(conversation.loadingMap===request){
        conversation.loadingMap=null;
        if(current())button.disabled=false;
      }
    }
  })();
  return request.done;
}
function revealPreviouslyHiddenLine(thread,selection){
  if(!thread||!selection||state.dropInProgress)return;
  const recovered=settings.mapVisibilityRecovery||={};
  if(recovered[thread])return;
  const candidates=Object.values(selection).flat().filter(id=>id!==thread&&map.hasLane(id));
  if(!candidates.length)return;
  recovered[thread]=true;
  const hidden=[...candidates].reverse().find(id=>!map.laneInView(id));
  if(hidden&&!map.hasManualPosition())map.showLane(hidden);
  else persist();
}
function showFocusedHistory(){
  const focused=ledger()?.focused;
  byId('located-history').hidden=!focused;
  nodes.messages.hidden=Boolean(focused);
  nodes.older.hidden=Boolean(focused)||!ledger()?.before;
  if(focused){
    byId('history-live').hidden=true;
    const display=byId('located-messages');
    const identity=JSON.stringify([state.active?.id,focused.turn,focused.anchor]);
    if(display.dataset.anchor!==identity||!display.contains(focused.messageElements.get(focused.anchor)||null)){
      display.replaceChildren(...focused.ordered.map(id=>bubble(focused,id)));
      display.dataset.anchor=identity;
    }
  }else{
    const display=byId('located-messages');
    display.replaceChildren();delete display.dataset.anchor;
  }
  syncChatTopics();historyButton();
}
function leaveFocused(latest=false){
  const conversation=ledger();
  if(!conversation?.focused)return;
  conversation.focused=null;
  showFocusedHistory();
  nodes.history.scrollTop=latest?nodes.history.scrollHeight:conversation.position??0;
}
function clearSearchMarks(){
  for(const mark of nodes.history.querySelectorAll('mark[data-search]')){
    const parent=mark.parentNode;
    mark.replaceWith(document.createTextNode(mark.textContent));parent?.normalize();
  }
}
function markMessage(part,query,splitTerms){
  clearSearchMarks();
  if(!query)return;
  const body=part.querySelector('.message-body');
  if(!body)return;
  const walker=document.createTreeWalker(body,NodeFilter.SHOW_TEXT);
  const leaf=[];
  while(walker.nextNode())leaf.push(walker.currentNode);
  let first,remaining=80;
  for(const node of leaf){
    const original=node.textContent;
    const spans=sourceHits(original,query,remaining,!splitTerms);
    if(!spans.length)continue;
    let cursor=0;
    const fragment=document.createDocumentFragment();
    for(const [from,to] of spans){
      fragment.append(original.slice(cursor,from));
      const mark=element('mark',original.slice(from,to));
      first||=mark;
      mark.dataset.search='true';fragment.append(mark);
      cursor=to;
    }
    fragment.append(original.slice(cursor));node.replaceWith(fragment);
    remaining-=spans.length;
    if(!remaining)break;
  }
  return first;
}
async function revealSearch({thread,message,turn,query='',splitTerms=false,dot=false,current}){
  if(state.active?.id!==thread||!current())return;
  const conversation=ledger(thread);
  const ownRecord=conversation.records.get(message);
  const ownTurn=turn||ownRecord?.turnId;
  let located=null;
  const inView=dot?conversation.groups.some(item=>item.id===ownTurn):conversation.messageElements.has(message);
  if(!inView){
    const page=await api('locate',{thread,message,turn});
    if(state.active?.id!==thread||!current())return;
    located={anchor:page.anchorId||message,turn:page.locatedTurnId||turn,records:new Map(),ordered:[],
      messageElements:new Map(),groups:[],historyVersion:0};
    addMessages(located,page.messages||[],false);
  }
  if(dot){
    const {projects,threads}=mapSelection();
    const included=projects.includes(state.project)&&(!threads?.[state.project]||threads[state.project].includes(thread));
    const point=located?.turn||ownTurn;
    changeMode('map');
    if(included&&threads)await refreshMap();
    if(state.active?.id!==thread||!current())return;
    if(included){
      map.closeTemporary();
      if(located)map.setLocated(located.groups);
      if(map.focusTurn(point))return;
    }
    if(viewTemporaryTurns((located||conversation).groups,point))return;
    throw Error('当前没有可定位的回合点。');
  }
  changeMode('chat');
  if(located){
    if(!conversation.focused)conversation.position=nodes.history.scrollTop;
    conversation.focused=located;
    showFocusedHistory();
  }else leaveFocused();
  const part=(located||conversation).messageElements.get(located?.anchor||message);
  if(!part)throw Error('当前窗口未找到这条原话。');
  const hit=markMessage(part,query,splitTerms);
  (hit||part).scrollIntoView({block:'center'});
  part.classList.add('highlight');
  setTimeout(()=>part.classList.remove('highlight'),1700);
}
function viewTemporaryTurns(groups,id){
  const index=groups.findIndex(turn=>turn.id===id);
  return index>=0&&map.viewTemporary(groups.slice(Math.max(0,index-2),index+3),id);
}
async function viewLatestDispatchSource(thread){
  if(state.active?.id!==thread)return;
  const generation=state.generation;
  const conversation=ledger(thread);
  if(!conversation.groups.length)await refreshHistory({thread,pull:true});
  if(state.generation!==generation||state.mode!=='map')return;
  const latest=conversation.groups.at(-1);
  if(!latest||!viewTemporaryTurns(conversation.groups,latest.id))notice('当前还没有可查看的已保存主线回合。');
}
async function jumpToMessage(id,thread,title,originProject,source,openURL,turn){
  if(thread&&thread!==state.active?.id){
    const related=state.threads.find(item=>item.id===thread);
    await openThread(originProject||state.project,related||{id:thread,title,source:source||'codex',mapReadable:source==='chatgpt',openURL:openURL||(source==='chatgpt'?'https://chatgpt.com/c/'+thread:'codex://threads/'+thread)});
  }
  const generation=state.generation,active=thread||state.active?.id;
  const current=()=>state.generation===generation&&state.active?.id===active;
  if(!current())return;
  try{await revealSearch({thread:active,message:id,turn,current});}
  catch(error){if(current())notice(error.message);}
}
async function viewSavedReply(){
  const target=sendTarget(),attempt=target&&settings.sendAttempts[target.id];
  if(state.mode!=='map'||attempt?.key!==draftKey()||attempt.status!=='complete'||!attempt.turnId)return;
  if(state.active?.id!==target.id){
    const known=state.threads.find(thread=>thread.id===target.id);
    await openThread(target.project,known||{...target,source:'codex',openURL:'codex://threads/'+target.id});
  }
  if(state.active?.id!==target.id)return;
  changeMode('chat');
  const generation=state.generation;
  const conversation=ledger(target.id);
  const group=conversation.groups.find(turn=>turn.id===attempt.turnId);
  try{
    await revealSearch({thread:target.id,turn:attempt.turnId,message:group?.assistant?.id||group?.user?.id||'',
      current:()=>state.generation===generation&&state.mode==='chat'});
  }catch(error){
    if(state.generation===generation&&state.mode==='chat')notice(error.message);
  }
}
function findPosition(){
  return {thread:state.active?.id,mode:state.mode,top:nodes.history.scrollTop,focused:ledger()?.focused};
}
function restoreFindPosition(position){
  if(position.thread!==state.active?.id)return;
  clearSearchMarks();
  const conversation=ledger();
  if(conversation)conversation.focused=position.focused;
  changeMode(position.mode);
  showFocusedHistory();
  nodes.history.scrollTop=position.top;
}
const map = mapController({settings,persist,showDraft,jumpToMessage,readEarlier,
  canRegister:lane=>lane.source!=='chatgpt'&&!lane.dispatch&&!readOnlyDispatched.has(lane.threadId)&&board.enabled(lane.projectId),
  register:seed=>board.fromTurn(seed),
  readOwnEarlier:()=>refreshHistory({older:true}),restricted:id=>readOnlyDispatched.has(id)||(state.active?.id===id&&state.active.executionOnly===true),
  bookmarkButton:(row,text)=>navigation.bookmarkButton(row,text)});
function restoreDispatched(thread,previous){
  if(!thread)return;
  if(previous)settings.hiddenDispatched[thread]=previous;
  else delete settings.hiddenDispatched[thread];
  persist();
}
async function openDispatchSource({sourceThread,sourceTurn,sourceMessage}){
  if(sourceThread!==state.active?.id){
    const source=map.manualSources().find(item=>item.id===sourceThread);
    if(!source)return;
    const known=state.threads.find(item=>item.id===source.id);
    await openThread(source.project,known||{id:source.id,title:source.title,source:'codex',openURL:'codex://threads/'+source.id});
  }
  if(sourceThread!==state.active?.id)return;
  changeMode('chat');
  if(!sourceTurn||!sourceMessage)return;
  const generation=state.generation;
  try{
    await revealSearch({thread:sourceThread,turn:sourceTurn||'',message:sourceMessage||'',
      current:()=>state.generation===generation&&state.mode==='chat'});
  }catch(error){if(state.generation===generation)notice(error.message);}
}
const autoDispatch=dispatchedMap({api,activeThread:()=>state.active?.source==='codex'?state.active.id:null,
  manualThreads:()=>map.manualSources().map(item=>item.id),visible:()=>state.mode==='map',enabled:()=>state.catalogCapabilities?.dispatched===true,
  hiddenIds:thread=>settings.hiddenDispatched[thread]||[],collapsedIds:thread=>settings.collapsedDispatched[thread]||[],
  openTask:openDispatchSource,restore:restoreDispatched,
  viewLatestSource:viewLatestDispatchSource,
  hide:(thread,id)=>{
    settings.hiddenDispatched[thread]=[...new Set([...(settings.hiddenDispatched[thread]||[]),id])];
    persist();
  },
  rememberReadOnly:ids=>{
    const before=readOnlyDispatched.size;
    for(const id of ids)if(/^[0-9a-f-]{36}$/i.test(id))readOnlyDispatched.add(id);
    if(before!==readOnlyDispatched.size){settings.readOnlyDispatched=[...readOnlyDispatched];persist();map.refreshRestrictions();}
  },
  onState:()=>{invalidateWriterContext();updateComposer();},
  collapse:(thread,source,folded)=>{
    const hidden=new Set(settings.collapsedDispatched[thread]||[]);
    if(folded)hidden.add(source);else hidden.delete(source);
    settings.collapsedDispatched[thread]=[...hidden];persist();
  }});
setInterval(()=>{if(!state.offline)autoDispatch.refresh();},5000);
const laneDrag=wireMapLaneDrag({remove:removeMapLanes,describe:mapDropFeedback});
byId('map-lane-undo').addEventListener('click',undoMapRemoval);
wireMedia();
const attachments=attachmentDrafts({settings,persist,onDraft:key=>navigation.trackDraft(key),
  onChange:()=>{invalidateWriterContext();updateComposer();}});
const references=sendReferences({api,onChange:updateComposer});
const engineOptions=modelOptions({settings,persist,onChange:updateComposer});
const board=projectBoard({api,state,settings,engineOptions,attachments,persist,showDraft,notice,nonce,changeMode,chooseProject,openThread,
  canOrganize:t=>canOrganize(t)&&!state.conversations.get(t.id)?.executionOnly,
  jumpToMessage,formatTime:formattedTime,trackDraft:key=>navigation.trackDraft(key),
  refreshOriginal:thread=>refreshHistory({thread,pull:true}),
  historySource:()=>{
    const row=state.active,book=ledger();
    if(row?.source!=='codex'||!canOrganize(row)||book?.executionOnly||
       (row.projectId&&row.projectId!==state.project)||state.directory&&selection(row.id)?.project!==state.project)return null;
    return {thread:row.id,title:row.title,turns:book.groups,model:book.modelSettings,expected:book.runningTurn,
      busy:book.status==='running',writable:book.capabilities.send===true,before:book.before,initialized:book.initialized,error:book.historyError};
  }});
const find=wireFind({api,getThread:()=>state.newDraft||state.mode==='project'?null:state.active,reveal:revealSearch,
  getPosition:findPosition,restorePosition:restoreFindPosition,formatTime:formattedTime,report:notice});
const sidebar=createSidebar({settings,persist,readProject:id=>api('threads',{project:id}),
  openThread:async(project,thread)=>{
    const opening=openThread(project,thread);
    if(state.active?.id===thread?.id)await board.followThread(thread.id);
    await opening;
  },createThread:openNewThread,refresh:()=>projects(),formatTime:formattedTime,
  importCloud:window.webkit?.messageHandlers?.importCloudCatalog ? ()=>{
    window.webkit.messageHandlers.importCloudCatalog.postMessage(null);
  } : null});
const navigation=workspaceNavigation({settings,state,persist,map,board,sidebar,ledger,draftKey,openThread,
  changeMode,openNewThread,revealSearch,report:notice,formatTime:formattedTime});
wireLoop({api,formatTime:formattedTime,refresh:()=>{if(!state.newDraft)projects();},getContext:()=>{
  const target=sendTarget();
  const conversation=target?ledger(target.id):null;
  const canSend=conversation?.capabilities?.send===true;
  return target&&{...target,model:nodes.model.value||null,
    modelLabel:nodes.model.value?nodes.model.selectedOptions[0]?.textContent+' · 推理和快速设置仅用于手动发送':'',
    canSend,canSchedule:canSend||['running','active'].includes(conversation?.status)};
}});
window.addEventListener('cloud-snapshot-imported',async ()=>{
  await projects();
  try{
    const data=await api('cloud-status');
    notice(['云目录已同步',formattedTime(data.syncedAt),data.projects+' 个项目',data.threads+' 条聊天'].filter(Boolean).join(' · '));
  }catch{notice('项目列表已刷新。');}
});
byId('chat-mode').addEventListener('click', () => changeMode('chat'));
byId('map-mode').addEventListener('click', () => changeMode('map'));
byId('project-mode').addEventListener('click', () => changeMode('project'));
byId('composer').addEventListener('submit', send);
byId('stop-turn').addEventListener('click',interrupt);
byId('history-bottom').addEventListener('click',followBottom);
byId('located-latest').addEventListener('click',()=>leaveFocused(true));
let shouldFollow=true;
nodes.history.addEventListener('scroll',()=>{shouldFollow=historyAtBottom();historyButton();},{passive:true});
nodes.history.addEventListener('load',event=>{if(event.target.tagName==='IMG'&&shouldFollow&&state.mode==='chat')followBottom();},true);
const composerKeys=wireComposerReturn({draft:nodes.draft,form:byId('composer'),button:nodes.send,
  onBlocked:()=>{
    if(!nodes.composerStatus.textContent&&nodes.draft.value.trim())sendNotice('暂时不能发送。草稿已保留。','warning');
  }
});
nodes.model.addEventListener('change', () => {
  const key=draftKey();
  if(!key)return;
  settings.draftModels[state.mode==='project'?board.modelKey():key]=nodes.model.value;
  state.modelStatus = '';
  persist();
  updateComposer();
});
nodes.refreshModels.addEventListener('click', refreshModels);
byId('continuation-origin').addEventListener('click',()=>{
  const origin=settings.continuationSources[sendTarget()?.id||state.active?.id];
  if(origin)openContinuation(origin);
});
byId('continuation-child').addEventListener('click',()=>{
  const child=continuationChild(sendTarget()?.id||state.active?.id);
  if(child)openContinuation(child);
});
const writerDialog=byId('writer-dialog');
writerDialog.addEventListener('keydown',event=>{if(event.key==='Enter'&&event.repeat)event.preventDefault();});
byId('writer-choice-open').addEventListener('click',()=>{
  const target=sendTarget(),attempt=target&&settings.sendAttempts[target.id];
  if(writerOccupied(attempt))showWriterChoice(writerEntry(attempt,target.id));
});
byId('writer-create').addEventListener('click',event=>{
  writerDialog.close();
  send(event,true);
});
byId('writer-existing').addEventListener('click',openExistingContinuation);
byId('writer-wait').addEventListener('click',startWriterWait);
byId('writer-wait-cancel').addEventListener('click',()=>cancelWriterWait());
byId('continuation-create').addEventListener('click',event=>send(event,true));
byId('check-fork').addEventListener('click',checkFork);
byId('restore-sent-draft').addEventListener('click',()=>{
  const target=sendTarget(),attempt=target&&settings.sendAttempts[target.id];
  if(attempt?.status==='failed'&&attempt.key===draftKey()&&attempt.draftRetained){
    restoreAcknowledgedDraft(attempt,true);persist();updateComposer();nodes.draft.focus();
  }
});
byId('view-saved-reply').addEventListener('click',viewSavedReply);
byId('check-create').addEventListener('click',checkFirst);
byId('check-send').addEventListener('click',()=>{const target=sendTarget();if(target)checkSend(target.id,true);});
byId('copy-draft').addEventListener('click', async () => {
  const value=nodes.draft.value;
  if(!value.trim())return;
  try {
    if(!navigator.clipboard?.writeText)throw Error();
    await navigator.clipboard.writeText(value);
  } catch {
    const range=[nodes.draft.selectionStart,nodes.draft.selectionEnd];
    nodes.draft.select();
    const copied=document.execCommand('copy');
    nodes.draft.setSelectionRange(...range);
    if(!copied){nodes.composerStatus.textContent='无法复制。可以在输入框选中文字后手动复制。';return;}
  }
  nodes.composerStatus.textContent='草稿已复制。';
});
nodes.older.addEventListener('click', () => refreshHistory({older:true}));
nodes.mapOlder.addEventListener('click', () => refreshHistory({older:true}));
const mapProjects=wireMapProjects({
  projects:drawableMapProjects,
  read:async project=>{
    const data=await api('threads',{project});
    const owner=state.projects.find(item=>item.id===project);
    return {...data,threads:(data.threads||[]).filter(thread=>owner?.source==='chatgpt'?
      thread.mapReadable===true:!thread.executionOnly&&!readOnlyDispatched.has(thread.id))};
  },
  change:changeMapSelection,
  selection:()=>Array.isArray(settings.mapProjects)||state.desktopSync?mapSelection():{projects:[],threads:null,automatic:true}
});
byId('map-project-picker').addEventListener('click',mapProjects.open);
wireMapSets({settings,persist,projects:drawableMapProjects,lanes:map.laneSelection,
  apply:switchMapSet,available:()=>state.mode==='map'&&!state.newDraft,read:async project=>{
    const data=await api('threads',{project});
    return {...data,threads:data.threads.filter(item=>!item.executionOnly&&!readOnlyDispatched.has(item.id))};
  }});
wireSidebarMapDrag({drop:addDraggedChats,projectDrop:board.dropChats,mode:()=>state.mode});
const mapProjectDialog=byId('map-project-dialog');
mapProjectDialog.addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.preventDefault();mapProjectDialog.close();}
});
mapProjectDialog.addEventListener('close',()=>byId('map-project-picker').focus({preventScroll:true}));
byId('map-more').addEventListener('click',()=>refreshMap(true));
byId('refresh').addEventListener('click',()=>projects());
const renameDialog=byId('rename-dialog'), renameTitle=byId('rename-title'), renameStatus=byId('rename-status');
let renaming;
byId('rename').addEventListener('click',()=>{
  if (!state.active || state.active.source==='chatgpt') return;
  renaming=state.active.id;
  renameTitle.value=state.active.title;
  renameStatus.textContent='';
  renameDialog.showModal();
  renameTitle.focus();
});
byId('rename-close').addEventListener('click',()=>renameDialog.close());
byId('rename-form').addEventListener('submit',async event=>{
  event.preventDefault();
  const title=renameTitle.value.trim(), save=byId('rename-save');
  if (!title || save.disabled || !renaming) return;
  save.disabled=true;
  try {
    const result=await api('rename', {}, {method:'POST', body:JSON.stringify({thread:renaming,title})});
    if (result.error) throw new Error(result.error);
    renameDialog.close();
    await projects();
  } catch(error) {renameStatus.textContent=error.message;}
  finally {save.disabled=false;}
});
setInterval(()=>{
  const attempt=settings.sendAttempts[state.active?.id],label=byId('history-live-status');
  if(attempt&&!byId('history-live').hidden){
    const value=attemptProgress(attempt);
    if(label.textContent!==value)label.textContent=value;
    updateElapsed(attempt);
  }
},1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden){syncDesktop();refreshHistory({pull:true});} });
window.addEventListener('focus',()=>{syncDesktop();if(state.mode==='project')refreshHistory({pull:true});});
setInterval(syncDesktop,6000);
setInterval(pollSends,900);
setInterval(()=>{if(!state.offline&&(!document.hidden||state.mode==='project'&&board.tracksActive())&&state.active){refreshHistory({pull:true});const target=sendTarget();if(target&&target.id!==state.active.id)refreshHistory({thread:target.id,pull:true});}},4000);
wireDesktop(settings,persist);
wirePanes(settings,persist);
wireConnection({state,persist,offline:()=>{
  if(writerWait)cancelWriterWait();
  byId('refresh').disabled=true;
  updateComposer();
}});
const startup=wireStartup({state,ledger,retry:()=>projects(),open:tab=>navigation.show(tab)});
const resumeContinuation=settings.continuationResume;
if(resumeContinuation&&settings.thread===resumeContinuation.source){
  settings.project=resumeContinuation.project||settings.project;
  projects(resumeContinuation.child).then(async()=>{
    if(state.active?.id===resumeContinuation.source)await openContinuation({
      id:resumeContinuation.child,project:resumeContinuation.project,openURL:resumeContinuation.openURL
    });
    if(state.active?.id===resumeContinuation.child){delete settings.continuationResume;persist();}
  });
}else{
  const savedThread=settings.thread;
  const restore=settings.desktopMode;
  projects().then(()=>{
    if(restore!==settings.desktopMode||state.newDraft||state.generation>1||state.active?.id!==savedThread)return;
    if(restore==='project'&&board.enabled())changeMode('project');
    else if(restore==='map'&&state.active&&(state.active.source!=='chatgpt'||state.active.mapReadable===true))
      changeMode(!settings.projectViewVersion&&board.enabled()?'project':'map');
  });
}
refreshModels();
