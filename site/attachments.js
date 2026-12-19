import {thumbnail,openMedia,canOpenFile} from './media.js';
import {renderRichText} from './rich-text.js';
const byId=id=>document.getElementById(id);
const bridge=name=>window.webkit?.messageHandlers?.[name];
const maxFiles=8;

function safeMetadata(items,history=false){
  if(!Array.isArray(items))return [];
  return items.filter(item=>item && (typeof item.id==='string'&&item.id.length>0&&item.id.length<=256||history&&item.available===false) &&
    typeof item.name==='string' && item.name.trim());
}
function sizeLabel(size){
  if(!Number.isFinite(size)||size<0)return '';
  if(size<1024)return size+' B';
  if(size<1024*1024)return (size/1024).toFixed(size<10*1024?1:0)+' KB';
  return (size/(1024*1024)).toFixed(1)+' MB';
}
function typeLabel(item){
  if(typeof item.mime==='string'&&item.mime.startsWith('image/'))return '图片';
  const ext=item.name.split('.').at(-1);
  return ext!==item.name && /^[a-z0-9]{1,8}$/i.test(ext) ? ext.toUpperCase() : '文件';
}
function button(label,action){
  const control=document.createElement('button');
  control.type='button';control.className='quiet-button file-action';
  control.textContent=label;control.addEventListener('click',()=>action(control));
  return control;
}
function action(item,name){
  bridge('attachmentAction')?.postMessage({id:item.id,action:name});
}
function tile(item,remove,items,eager=false){
  const card=document.createElement('article');
  card.className='file-tile';
  const info=document.createElement('div');
  info.className='file-info';
  const title=document.createElement('strong');
  title.textContent=item.name;title.title=item.name;
  const meta=document.createElement('span');
  meta.textContent=[typeLabel(item),sizeLabel(item.size)].filter(Boolean).join(' · ');
  if(remove&&item.sendable===false){
    meta.textContent+=' · 仅预览';
    if(typeof item.sendReason==='string')meta.title=item.sendReason;
  }
  const image=thumbnail(item,items,eager);
  if(image){card.classList.add('image-tile');card.append(image);}
  info.append(title,meta);card.append(info);
  if(canOpenFile(item)&&bridge('attachmentAction')){
    if(!image)card.append(button('预览',control=>openMedia(item,items,control)));
    card.append(button('打开',()=>action(item,'open')));
    if(!remove)card.append(button('在 Finder 中显示',()=>action(item,'reveal')));
  }else if(item.available===false){meta.textContent+=' · 内容未随聊天同步';}
  if(remove)card.append(button('移除',remove));
  return card;
}
export function messageFiles(message,eager=false){
  const items=new Map([...safeMetadata(message.attachments,true),...safeMetadata(message.artifacts,true)].map((item,index)=>[item.id||index,item]));
  const files=document.createElement('section');
  files.className='message-files file-strip';
  files.setAttribute('aria-label','此消息的文件');
  files.hidden=!items.size;
  const gallery=[...items.values()];
  for(const [index,item] of gallery.entries())files.append(tile(item,null,gallery,eager&&index<2));
  return files;
}
export function showMessageText(body,message){
  renderRichText(body,message.text||'',safeMetadata(message.artifacts));
}
export function attachmentDrafts({settings,persist,onChange,onDraft=()=>{}}){
  const add=byId('add-attachments'), tray=byId('draft-files'), note=byId('attachment-feedback');
  const data=settings.draftAttachments||={};
  const notices=new Map(), loading=new Map(), delivered=new Set();
  let scope='', shownKey='', unavailableReason='', lastScope, lastKey, lastItems;
  function records(key){return safeMetadata(data[key]);}
  function consume(key,ids){
    if(!Array.isArray(data[key])||!ids.length)return;
    notices.delete(key);
    const submitted=new Set(ids);
    const remaining=data[key].filter(item=>!submitted.has(item.id));
    if(remaining.length)data[key]=remaining;
    else delete data[key];
    onDraft(key);
    persist();
  }
  function show(key,enabled,reason){
    if(shownKey!==key||Boolean(scope)!==enabled)notices.delete('');
    shownKey=key;
    scope=enabled?key:'';
    unavailableReason=reason;
    if(lastScope!==scope){
      lastScope=scope;
      bridge('attachmentContext')?.postMessage(scope);
    }
    add.hidden=!bridge('chooseAttachments')||!scope;
    add.disabled=records(key).length>=maxFiles;
    add.title=add.disabled?'一个草稿最多 8 个附件':'添加附件';
    const values=data[key], status=notices.get(scope), pending=loading.get(scope)?.size;
    note.textContent=pending?'正在添加文件…':status?.text||'';
    note.dataset.state=pending?'loading':status?.state||'';
    note.hidden=!note.textContent;
    if(lastKey===key&&lastItems===values)return;
    lastKey=key;lastItems=values;
    tray.replaceChildren();
    const gallery=records(key);
    for(const [index,item] of gallery.entries())tray.append(tile(item,()=>{
      consume(key,[item.id]);notices.delete(key);onChange();
    },gallery,index<2));
    tray.hidden=!tray.children.length;
  }
  add.addEventListener('click',()=>{
    if(!scope)return;
    notices.delete(scope);
    onChange();
    bridge('chooseAttachments')?.postMessage({key:scope,remaining:maxFiles-records(scope).length});
  });
  function report(key,text,state='error'){
    notices.set(key,{text,state});
    onChange();
  }
  window.addEventListener('workspace-file-drop-state',event=>{
    const {phase,key,operation}=event.detail||{};
    if(phase==='unavailable'){
      report(scope,scope?'附件入口正在切换。请重新拖入，或用「＋」选择文件。':
        unavailableReason||'请先选择可添加附件的本机草稿。');
    }else if(phase==='loading'&&typeof key==='string'&&key){
      const batch=operation||'native-drop';
      if(delivered.has(batch))return;
      if(!loading.has(key))loading.set(key,new Set());
      loading.get(key).add(batch);
      onChange();
    }
  });
  window.addEventListener('workspace-attachments',event=>{
    const detail=event.detail;
    if(!detail||typeof detail.key!=='string'||!detail.key)return;
    const {key,operation}=detail;
    if(typeof operation==='string'&&operation){
      if(delivered.has(operation))return;
      delivered.add(operation);
      if(delivered.size>128)delivered.delete(delivered.values().next().value);
    }
    const pending=loading.get(key);
    if(pending){
      pending.delete(operation||'native-drop');
      if(!pending.size)loading.delete(key);
    }
    const items=new Map(records(key).map(item=>[item.id,item]));
    let exceeded=false, added=0;
    for(const record of safeMetadata(detail.attachments)){
      if(items.has(record.id))continue;
      if(items.size>=maxFiles){exceeded=true;continue;}
      items.set(record.id,record);added++;
    }
    if(added)data[key]=[...items.values()];
    const errors=Array.isArray(detail.errors)?detail.errors.filter(error=>typeof error==='string'):[];
    if(exceeded)errors.push('一个草稿最多 8 个附件，其余未加入。');
    if(added){onDraft(key);persist();}
    if(errors.length)report(key,errors.join(' '));
    else if(added)report(key,'已添加 '+added+' 个附件。','success');
    else onChange();
  });
  window.addEventListener('workspace-attachment-error',event=>{
    const key=event.detail?.key||scope;
    const error=event.detail?.error || event.detail?.message;
    if(typeof error==='string')report(key,error);
  });
  function suppressFileNavigation(event){
    if(!Array.from(event.dataTransfer?.types||[]).includes('Files'))return;
    event.preventDefault();
    if(event.type==='dragover'){
      if(event.dataTransfer)event.dataTransfer.dropEffect=scope?'copy':'none';
    }else{
      report(scope,scope?'未收到本机文件。可用「＋」选择文件。':
        unavailableReason||'请先选择可添加附件的本机草稿。');
    }
  }
  document.addEventListener('dragover',suppressFileNavigation);
  document.addEventListener('drop',suppressFileNavigation);
  return {show,consume,ids:key=>records(key).map(item=>item.id),pending:key=>Boolean(loading.get(key)?.size),
    blocked:key=>records(key).find(item=>item.sendable===false)};
}
