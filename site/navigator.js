import {icon} from './ui-icons.js';
import {copyText,renderRichText} from './rich-text.js';
import {recordKey,anchor,draftRows,filterRows,excerpt,matchingMessage,sourceHits,previewText,bookmarkList,draftTextBackup} from './turn-index.js';
const $=id=>document.getElementById(id);
function node(tag,text,cls){
  const n=document.createElement(tag);
  if(cls)n.className=cls;
  n.textContent=text||'';
  return n;
}
function action(text,fn,primary=false){
  const b=node('button',text,primary?'send':'quiet-button');b.type='button';
  b.addEventListener('click',fn);
  return b;
}
function buttonLabel(button,saved){
  button.setAttribute('aria-pressed',String(Boolean(saved)));
  const text=saved?'编辑收藏'+(saved.pending?' · 待跟进':''):'收藏回合';
  button.title=text;
  button.setAttribute('aria-label',text);
}
// Mark plain text nodes after rich-text rendering. Never interpret a query as markup.
function highlight(root,query){
  if(!query.trim())return;
  const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  const leaves=[];
  while(walker.nextNode())leaves.push(walker.currentNode);
  let left=80;
  for(const leaf of leaves){
    const text=leaf.textContent,parts=document.createDocumentFragment();
    let start=0;
    for(const [from,to] of sourceHits(text,query,left)){
      parts.append(text.slice(start,from),node('mark',text.slice(from,to)));
      start=to;
      if(!--left)break;
    }
    if(start){parts.append(text.slice(start));leaf.replaceWith(parts);}
    if(!left)break;
  }
}
const fields={
  current:[['','全部回合'],['saved','已收藏'],['running','进行中'],['attention','需留意'],['files','有文件']],
  saved:[['','全部收藏'],['pending','待跟进']],
  drafts:[['','全部草稿'],['point','点上草稿'],['new','新聊天'],['files','有附件']],
};

export function wireNavigator({settings,persist,context,current,plan,onEdit,formatTime,report}){
  const pane=$('navigator'),list=$('navigator-list'),detail=$('navigator-detail'),actions=$('navigator-actions');
  const input=$('navigator-query'),filter=$('navigator-filter'),hint=$('navigator-hint'),more=$('navigator-more');
  const tabs=[...pane.querySelectorAll('[data-scope]')];
  const copyList=$('copy-bookmarks'),backup=$('backup-drafts'),rescue=$('save-backup');
  const editor=$('bookmark-dialog'),label=$('bookmark-label'),note=$('bookmark-note'),pending=$('bookmark-pending');
  const saved=()=>settings.turnBookmarks||{};
  const key=row=>recordKey(row.thread,row.turn);
  let editing=null,tab='current',all=[],matches=[],selected=0,limit=60,primary=null;
  let source,op=0,searchTimer,priorFocus=null,dirty=false;
  const defaultHint=()=>tab==='current'?(source.map?'仅搜索当前画布已加载的内容。定位不会换槽。':'仅搜索已加载回合。⌘F 可查本聊天全部记录。'):
    tab==='saved'?'收藏与备注仅保存在本机。':'包含本机未发送的文字和附件。';
  function bookmarkButton(row,showText=false,identity){
    const button=action('',()=>edit(typeof row==='function'?row():row));
    const value=identity||row;
    button.classList.add('turn-bookmark');
    button.dataset.record=key(value);
    button.append(icon('bookmark'));
    if(showText)button.append(node('span',saved()[key(value)]?'已收藏':'收藏'));
    buttonLabel(button,saved()[key(value)]);
    return button;
  }
  const form=$('bookmark-form');
  let original;
  const bookmarkFields=()=>JSON.stringify([label.value,note.value,pending.checked]);
  form.addEventListener('input',()=>form.toggleAttribute('data-edited',bookmarkFields()!==original));
  function edit(row){
    if(!row?.thread||!row.turn||editor.open)return;
    const prior=saved()[key(row)];
    editing=row;
    $('bookmark-title').replaceChildren(icon('bookmark'),document.createTextNode(prior?'编辑收藏':'收藏回合'));
    $('bookmark-source').textContent=[row.projectTitle,row.title].filter(Boolean).join(' · ');
    label.value=prior?.label||excerpt(row.goal||row.text||row.title||'已保存的回合',80);
    note.value=prior?.note||'';pending.checked=Boolean(prior?.pending);
    $('bookmark-remove').hidden=!prior;
    $('bookmark-remove').textContent='移除收藏';
    label.setCustomValidity('');
    original=bookmarkFields();
    form.removeAttribute('data-edited');
    editor.showModal();
    label.select();
  }
  function change(next){
    const id=key(editing);
    if(next)(settings.turnBookmarks||={})[id]=next;
    else delete saved()[id];
    persist();
    editor.close();
    onEdit(id);
    for(const button of document.querySelectorAll('.turn-bookmark')){
      if(button.dataset.record===id){
        buttonLabel(button,next);
        const text=button.querySelector('span');
        if(text)text.textContent=next?'已收藏':'收藏';
      }
    }
    if(pane.open){
      load(false);
      input.focus({preventScroll:true});
    }
  }
  $('bookmark-form').addEventListener('submit',event=>{
    event.preventDefault();
    if(!editing||!editor.open)return;
    if(!label.value.trim()){label.setCustomValidity('请填写收藏名称。');label.reportValidity();return;}
    change({...anchor(editing),label:label.value.trim(),note:note.value.trim(),pending:pending.checked,modified:Date.now()});
  });
  label.addEventListener('input',()=>label.setCustomValidity(''));
  $('bookmark-remove').addEventListener('click',event=>{
    if(!editing)return;
    if(event.currentTarget.textContent!=='确认移除'){event.currentTarget.textContent='确认移除';return;}
    change(null);
  });
  $('bookmark-cancel').addEventListener('click',()=>editor.close());

  function load(reset=true){
    clearTimeout(searchTimer);dirty=false;
    source=context();
    const savedRows=Object.values(saved()).filter(b=>b?.thread&&b.turn).sort((a,b)=>b.modified-a.modified);
    const drafts=draftRows(settings);
    if(reset){
      input.value='';
      filter.replaceChildren(...fields[tab].map(([id,title])=>new Option(title,id)));
    }
    const names={current:source.map?'当前画布':'当前聊天',saved:'收藏',drafts:'草稿'};
    const counts={current:source.rows.length,saved:savedRows.length,drafts:drafts.length};
    for(const button of tabs){
      const scope=button.dataset.scope;
      button.replaceChildren(document.createTextNode(names[scope]),node('span',String(counts[scope])));
      button.setAttribute('aria-pressed',String(scope===tab));
    }
    input.placeholder=tab==='drafts'?'搜索草稿、聊天或附件名':tab==='saved'?'搜索收藏名称、备注或聊天':'搜索项目、聊天、原话或回复';
    if(tab==='current')all=source.rows;
    else if(tab==='saved')all=savedRows.map(b=>{
      const live=source.lookup(key(b));
      return {...b,goal:b.label,...live,message:b.message||live?.message,bookmark:b};
    });
    else all=drafts.map(d=>({...d,...source.describeDraft(d)}));
    search(reset);
  }
  function search(reset=true){
    clearTimeout(searchTimer);dirty=false;
    const previous=matches.at(selected);
    matches=filterRows(all,input.value,filter.value);
    selected=0;
    if(!reset&&previous){
      const pos=matches.findIndex(r=>key(r)===key(previous)&&r.key===previous.key);
      if(pos>=0)selected=pos;
    }
    limit=Math.max(60,selected+1);
    paintList();
    hint.textContent=defaultHint();
    select(selected);
  }
  function paintList(){
    const chunk=document.createDocumentFragment();
    copyList.hidden=tab!=='saved'||!matches.length;
    copyList.disabled=false;
    backup.hidden=tab!=='drafts'||!matches.length;
    backup.disabled=false;
    const size=Math.min(matches.length,limit);
    $('navigator-count').textContent=(input.value.trim()||filter.value?'匹配 '+matches.length+' / '+all.length:'共 '+matches.length)+' 条';
    more.hidden=size===matches.length;
    for(let i=0;i<size;i++){
      const row=matches.at(i);
      const item=node('div','','nav-result');
      item.id='nav-option-'+i;item.dataset.index=String(i);
      item.setAttribute('role','option');item.setAttribute('aria-selected','false');
      if(row.color)item.style.setProperty('--route',row.color);
      const info=node('div','','nav-result-heading');
      const mark=row.draft?icon('edit'):row.bookmark?icon('bookmark'):node('i');
      info.append(mark,node('span',row.newChat?'新聊天':row.title||row.projectTitle||(row.turn?'点上草稿':'聊天草稿')));
      if(row.bookmark?.pending)info.append(node('em','待跟进','nav-pending'));
      else if(['running','attention'].includes(row.state?.kind))info.append(node('em',row.state.label,'nav-'+row.state.kind));
      item.append(info,node('strong',row.bookmark?.label||row.goal||'未命名回合'));
      highlight(item,input.value);
      chunk.append(item);
    }
    list.replaceChildren(chunk);
    if(!matches.length){
      const empty=all.length?'没有匹配的条目':tab==='current'?'暂无已加载回合':tab==='saved'?'还没有收藏':'暂无未发送的草稿';
      list.append(node('p',empty,'nav-empty'));
    }
  }
  function details(){
    detail.replaceChildren();actions.replaceChildren();primary=null;
    const row=matches.at(selected);
    if(!row){
      const text=all.length?'换个关键词，或清除筛选条件。':tab==='saved'?'在消息或回合详情中点收藏，即可在这里找回它。':
        tab==='drafts'?'未发送的聊天草稿和点上草稿会在这里显示。':'选择一条聊天，或将聊天拖进回合画布。';
      detail.append(node('p',text,'nav-empty'));
      return;
    }
    const meta=[row.projectTitle,row.newChat?'新聊天':row.title,row.projectStage?'阶段草稿':row.draft&&row.turn?'点上草稿':'',row.topic,row.dispatch?'执行记录 · 只读':row.readOnly?'只读':''];
    detail.append(node('div',meta.filter(Boolean).join(' · '),'nav-path'));
    const title=row.bookmark?.label||(row.draft?(row.newChat?'新聊天草稿':row.projectStage?'阶段草稿':row.turn?'点上草稿':'聊天草稿'):row.goal)||'未命名回合';
    detail.append(node('h3',title));
    const facts=[row.bookmark?.pending?'待跟进':'',row.state?.label,
      row.modified?'更新于 '+formatTime(row.modified):formatTime(row.createdAt)].filter(Boolean);
    if(facts.length)detail.append(node('div',facts.join(' · '),'nav-facts'));
    const {id,prior}=matchingMessage(row,input.value);
    const destination=id&&id!==row.message?{...row,message:id}:row;
    const earlier=prior?.role==='user'?'同回合的早先原话':'同回合的早先回复';
    for(const [name,value] of [['我的备注',row.bookmark?.note],[earlier,prior?.text],
      [row.draft?'草稿':'原话',row.text],['回复',row.reply],['文件',row.names?.join('  ·  ')]]){
      if(!value||name==='原话'&&value.trim()===title)continue;
      const block=node('div','','nav-part');
      block.append(node('h4',name));
      const content=node('div','','nav-text');
      const render=text=>{
        if(name.endsWith('回复')){content.classList.add('rich-text');renderRichText(content,text);}
        else content.textContent=text;
      };
      render(previewText(value,input.value));
      block.append(content);
      if(value.length>3500)block.append(action('展开全部',event=>{
        render(value);highlight(content,input.value);event.currentTarget.remove();
      }));
      detail.append(block);
    }
    if(row.earlier?.length)detail.append(node('p','这个回合还有 '+row.earlier.length+' 条早先的消息，可在原对话或回合详情中查看。','nav-facts'));
    if(row.truncated)detail.append(node('p','画布仅加载了节选，可定位原对话查看全文。','nav-facts'));
    highlight(detail,input.value);
    if(!row.draft)actions.append(bookmarkButton(destination,true));
    else if(row.text)actions.append(action('复制草稿',async event=>{
      const button=event.currentTarget;
      if(await copyText(row.text))button.textContent='已复制';
      else hint.textContent='可选中文字后按 ⌘C 复制。';
    }));
    const target=plan(destination,input.value);
    if(target){
      primary=action(target.label,async()=>{
        const ticket=++op;
        const isCurrent=()=>ticket===op&&pane.open&&row===matches.at(selected);
        const button=primary;button.disabled=true;
        try{
          const after=await target.open(isCurrent);
          if(isCurrent()){close(false);after?.();}
        }catch(error){
          if(isCurrent())hint.textContent=error.message||'已保留条目，暂时无法打开。';
          else if(!pane.open&&ticket===op)report(error.message);
        }finally{button.disabled=false;}
      },true);
      actions.append(primary);
    }else hint.textContent=row.draft&&row.turn?'将原点放回空槽即可继续编辑，当前草稿已保留。':
      row.dispatch?'请到「执行记录」或原生 Codex 查看回件。':
      row.stage?'重新加载来源画布后可定位已登记阶段。':'当前未加载来源，条目已保留。';
    detail.scrollTop=0;
    const match=detail.querySelector('.nav-text mark');
    if(match&&match.getBoundingClientRect().bottom>detail.getBoundingClientRect().bottom){
      match.scrollIntoView({block:'center'});
    }
  }
  function select(i){
    op++;
    selected=Math.min(Math.max(0,i),Math.max(0,matches.length-1));
    if(selected>=limit){limit=selected+60;paintList();}
    list.querySelector('[aria-selected=true]')?.setAttribute('aria-selected','false');
    const current=matches.length?list.children[selected]:null;
    input.removeAttribute('aria-activedescendant');
    if(current){
      current.setAttribute('aria-selected','true');
      input.setAttribute('aria-activedescendant',current.id);
      current.scrollIntoView({block:'nearest'});
    }
    hint.textContent=defaultHint();
    details();
  }
  function close(restore=true){
    op++;clearTimeout(searchTimer);pane.close();
    list.replaceChildren();detail.replaceChildren();actions.replaceChildren();
    all=[];matches=[];primary=null;source=null;
    if(restore&&priorFocus?.isConnected)priorFocus.focus({preventScroll:true});
  }
  function show(scope){
    if(document.querySelector('.frame').inert||document.querySelector('dialog[open]')||document.documentElement.matches('[data-dot-press],[data-sidebar-dragging],[data-resizing-panes]'))return;
    priorFocus=document.activeElement;
    tab=scope||'current';
    if(scope==='saved'&&!Object.keys(saved()).length&&draftRows(settings).length)tab='drafts';
    pane.showModal();load();input.focus();
  }
  $('navigate-turns').addEventListener('click',()=>show());
  $('map-index').addEventListener('click',()=>show());
  $('navigator-close').addEventListener('click',()=>close());
  async function saveBackup(button,rows){
    if(button.disabled)return;
    const data=draftTextBackup(rows);
    const label=button===backup?hint:$('save-warning').querySelector('span');
    const original=label.textContent;
    const status=text=>{
      if(button===backup){
        if(!pane.open||rows!==matches)return;
        if($('navigator-hint').parentElement.querySelector('[data-save-problem]:not([hidden])')){
          $('navigator-hint').parentElement.querySelector('[data-save-problem]').textContent=text+' 本机设置仍未保存。';
        }else hint.textContent=text;
      }else if(!$('save-warning').hidden&&label.textContent===original){
        label.textContent=text+' 本机设置仍未保存。';
      }
    };
    if(!data){status('没有可另存的草稿。');return;}
    button.disabled=true;
    try{
      const outcome=await window.webkit?.messageHandlers?.backupDrafts?.postMessage(data);
      if(outcome==='saved')status('已另存 '+data.count+' 份草稿文字和附件名。');
      else if(outcome!=='cancelled')status('未能另存，请换一个位置或复制重要文字。');
    }catch{status('未能另存，请复制重要文字。');}
    finally{button.disabled=button===backup&&dirty;}
  }
  rescue.addEventListener('click',()=>saveBackup(rescue,draftRows(settings)));
  backup.addEventListener('click',()=>{
    if(!dirty&&tab==='drafts'&&matches.length)saveBackup(backup,matches);
  });
  copyList.addEventListener('click',async()=>{
    if(dirty||tab!=='saved'||!matches.length)return;
    const items=matches;
    const text=bookmarkList(items);
    const ok=await copyText(text);
    if(pane.open&&matches===items)hint.textContent=ok?
      '已复制 '+items.length+' 条收藏的名称、来源和备注。':'未能复制清单。请检查本机剪贴板。';
  });
  pane.addEventListener('cancel',e=>{e.preventDefault();close();});
  for(const button of tabs)button.addEventListener('click',()=>{tab=button.dataset.scope;load();input.focus();});
  list.addEventListener('click',event=>{
    const item=event.target.closest('[data-index]');
    if(!item||dirty)return;
    select(Number(item.dataset.index));input.focus({preventScroll:true});
    if(event.detail===2)primary?.click();
  });
  more.addEventListener('click',()=>{
    const position=list.scrollTop;
    limit+=60;paintList();select(selected);list.scrollTop=position;
  });
  filter.addEventListener('change',()=>search());
  input.addEventListener('input',()=>{
    dirty=true;op++;clearTimeout(searchTimer);
    if(primary)primary.disabled=true;
    copyList.disabled=true;
    backup.disabled=true;
    searchTimer=setTimeout(()=>search(),65);
  });
  input.addEventListener('keydown',event=>{
    if(event.isComposing||event.keyCode===229||event.metaKey||event.ctrlKey||event.altKey)return;
    const delta={ArrowDown:1,ArrowUp:-1,PageDown:6,PageUp:-6}[event.key];
    if(!delta&&event.key!=='Enter'&&event.key!=='Escape')return;
    event.preventDefault();
    if(event.key==='Escape'){close();return;}
    if(dirty)search();
    if(delta)select(selected+delta);
    else if(!event.repeat)primary?.click();
  });
  window.addEventListener('workspace-command',({detail:cmd})=>{
    if(cmd==='navigate'||cmd==='saved')show(cmd==='saved'?'saved':undefined);
    if(cmd==='bookmark'&&!document.querySelector('.frame').inert&&!document.querySelector('dialog[open]')&&!document.documentElement.matches('[data-dot-press],[data-sidebar-dragging],[data-resizing-panes]')){
      const target=current();
      if(target)edit(target);else report('请先选择要收藏的回合。');
    }
  });
  return {bookmarkButton,edit,show};
}
