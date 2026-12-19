import {openMedia,thumbnail} from './media.js';

const byId=id=>document.getElementById(id);
const make=(tag,text,cls)=>{
  const element=document.createElement(tag);
  if(text)element.textContent=text;
  if(cls)element.className=cls;
  return element;
};

function highlight(text,query) {
  const result=document.createDocumentFragment();
  const exact=text.toLocaleLowerCase(), needle=query.toLocaleLowerCase();
  let cursor=0,count=0;
  if(needle)for(let start=exact.indexOf(needle);start>=0&&count<30;start=exact.indexOf(needle,cursor)){
    result.append(text.slice(cursor,start),make('mark',text.slice(start,start+needle.length)));
    cursor=start+needle.length;count++;
  }
  result.append(text.slice(cursor));
  return result;
}
function concise(text,query){
  const clean=String(text||'').replace(/\s+/g,' ').trim();
  const index=clean.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  const begin=Math.max(0,index-44);
  const end=Math.max(begin+180,index+query.length+80);
  return (begin?'…':'')+clean.slice(begin,end)+(end<clean.length?'…':'');
}

export function wireFind({api,getThread,reveal,getPosition,restorePosition,formatTime,report}){
  const pane=byId('find-dialog'), query=byId('find-query'), results=byId('find-results');
  const count=byId('find-count'), note=byId('find-status'), open=byId('find-chat');
  const messagesTab=byId('find-messages-tab'),filesTab=byId('find-files-tab');
  const prev=byId('find-prev'),next=byId('find-next'),more=byId('find-more');
  let mode='messages',scope='',rows=[],total=0,index=-1,cursor=null,timer=null;
  let generation=0,request=null,priorFocus=null,priorPosition=null,busy=false;
  let previewGeneration=0;
  let renderedRows,renderedQuery,renderedMode;
  const patterns=()=>query.value.trim();
  function say(text=''){note.textContent=text;note.hidden=!text;}
  function isLocal(){return getThread()?.source==='codex';}
  function close({preserveLocation=false}={}){
    if(!pane.open)return;
    generation++;previewGeneration++;request?.abort();clearTimeout(timer);
    pane.close();
    if(!preserveLocation&&priorPosition)restorePosition(priorPosition);
    if(!preserveLocation)priorFocus?.focus({preventScroll:true});
    if(preserveLocation)open.focus({preventScroll:true});
  }
  function updateAvailability(){
    open.hidden=!isLocal();
    if(pane.open&&getThread()?.id!==scope)close({preserveLocation:true});
  }
  function show(messages=false){
    if(!isLocal())return;
    if(pane.open){
      if(messages&&mode!=='messages')reset('messages');
      query.focus({preventScroll:true});query.select();return;
    }
    priorFocus=document.activeElement;
    priorPosition=getPosition();
    scope=getThread().id;
    pane.show();
    reset(messages?'messages':mode);
    query.focus({preventScroll:true});
    query.select();
  }
  function reset(nextMode){
    if(mode!==nextMode)query.value='';
    mode=nextMode;
    messagesTab.setAttribute('aria-pressed',String(mode==='messages'));
    filesTab.setAttribute('aria-pressed',String(mode==='files'));
    query.placeholder=mode==='files'?'按文件名筛选':'在本聊天中查找';
    rows=[];total=0;cursor=null;index=-1;
    run();
  }
  function action(text,callback,parent){
    const button=make('button',text,'quiet-button');button.type='button';
    button.addEventListener('click',callback);parent.append(button);
  }
  function render(){
    count.textContent=rows.length?String(index+1)+' / '+(total==null?rows.length+'+':String(total||rows.length)):'';
    prev.disabled=busy||index<=0;
    next.disabled=busy||index<0||index>=rows.length-1&&!cursor;
    more.hidden=!cursor;more.disabled=busy;
    const needle=patterns();
    if(renderedRows===rows&&renderedQuery===needle&&renderedMode===mode){
      results.querySelector('[data-current]')?.removeAttribute('data-current');
      if(index>=0)results.children[index]?.setAttribute('data-current','');
      return;
    }
    renderedRows=rows;renderedQuery=needle;renderedMode=mode;
    const strip=document.createDocumentFragment();
    const gallery=mode==='files'?rows:[];
    for(const [i,item] of rows.entries()){
      const card=make('article',null,'find-result');
      card.dataset.index=String(i);card.toggleAttribute('data-current',i===index);
      const label=make('div',null,'find-result-label');
      const role=item.role==='user'?'我':item.role==='assistant'?'Codex':'';
      label.textContent=mode==='messages'?[role,formatTime(item.createdAt)].filter(Boolean).join(' · '):'';
      if(label.textContent)card.append(label);
      if(mode==='files'){
        const image=thumbnail(item,gallery);
        if(image)card.append(image);
      }
      const text=make('div',null,'find-excerpt');
      text.append(highlight(mode==='files'?item.name||'文件':concise(item.text,needle),needle));
      card.append(text);
      const buttons=make('div',null,'find-result-actions');
      if(mode==='files'&&item.id&&item.available!==false)action('预览',()=>openMedia(item,gallery,buttons.querySelector('button')),buttons);
      action('定位原消息',()=>select(i,true,false),buttons);
      action('在回合中查看',()=>select(i,true,true),buttons);
      card.append(buttons);strip.append(card);
    }
    const y=results.scrollTop;results.replaceChildren(strip);results.scrollTop=y;
  }
  async function run(append=false){
    clearTimeout(timer);
    if(!pane.open||append&&!cursor)return;
    if(!append){
      generation++;previewGeneration++;request?.abort();
      rows=[];total=0;cursor=null;index=-1;
    }
    const q=patterns(), token=generation, view=mode;
    let selectFirst=false;
    if(view==='messages'&&!q){busy=false;say('');render();return;}
    busy=true;render();say('正在查找…');
    const controller=new AbortController();
    request=controller;
    try{
      const data=await api(view==='files'?'files':'search',{thread:scope,query:q,cursor:append?cursor:undefined},{signal:controller.signal});
      if(token!==generation||!pane.open||scope!==getThread()?.id)return;
      const items=view==='files'?data.files:data.hits;
      const fresh=Array.isArray(items)?items:[];
      rows=append?[...rows,...fresh]:fresh;
      total=Number.isInteger(data.total)?data.total:data.more?null:rows.length;
      cursor=data.more||null;
      if(rows.length&&index<0)index=0;
      selectFirst=!append&&view==='messages'&&rows.length>0;
      say(rows.length?'':cursor?'这批没有匹配，可继续查找。':view==='files'?'没有找到匹配的文件。':'没有找到这句话。');
    }catch(error){if(token===generation&&!controller.signal.aborted)say(error.message);}
    finally{if(token===generation){busy=false;render();}}
    if(selectFirst&&token===generation&&pane.open)await select(0);
  }
  async function select(n,finish=false,dot=false){
    if(!pane.open||!rows[n])return;
    index=n;render();
    results.querySelector('[data-current]')?.scrollIntoView({block:'nearest'});
    const item=rows[n], owner=scope;
    if(finish)close({preserveLocation:true});
    const token=++previewGeneration;
    try{
      await reveal({thread:owner,message:item.messageId||item.id,turn:item.turnId,
        query:mode==='messages'?patterns():'',dot,
        current:()=>getThread()?.id===owner&&token===previewGeneration&&(finish||pane.open)});
    }catch(error){
      if(token===previewGeneration&&getThread()?.id===owner){
        if(pane.open)say(error.message);else report(error.message);
      }
    }
  }
  async function navigate(delta){
    let target=index+delta;
    if(target>=rows.length&&cursor){await run(true);}
    target=Math.max(0,Math.min(rows.length-1,target));
    if(rows.length)await select(target,false,false);
  }
  open.addEventListener('click',()=>show());
  window.addEventListener('workspace-find',()=>show(true));
  window.addEventListener('keydown',event=>{
    if(event.defaultPrevented)return;
    if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='f'&&isLocal()){
      event.preventDefault();show(true);
    }else if(event.key==='Escape'&&pane.open&&pane.contains(document.activeElement)){
      event.preventDefault();close();
    }
  });
  byId('find-close').addEventListener('click',()=>close());
  messagesTab.addEventListener('click',()=>{reset('messages');query.focus();});
  filesTab.addEventListener('click',()=>{reset('files');query.focus();});
  query.addEventListener('input',()=>{
    request?.abort();generation++;previewGeneration++;clearTimeout(timer);
    timer=setTimeout(()=>run(),150);
  });
  byId('find-form').addEventListener('submit',event=>{event.preventDefault();if(!busy)navigate(1);});
  query.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&event.shiftKey&&!event.isComposing){event.preventDefault();if(!busy)navigate(-1);}
  });
  prev.addEventListener('click',()=>navigate(-1));
  next.addEventListener('click',()=>navigate(1));
  more.addEventListener('click',()=>run(true));
  return {updateAvailability};
}
