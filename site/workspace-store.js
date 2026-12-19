// Desktop saves are acknowledged by the serial Swift store. The fixture uses
// localStorage synchronously, so it also exercises the rejection path on quota.
export function workspaceStore(key){
  const warning=document.getElementById('save-warning');
  const retry=document.getElementById('save-retry');
  let pending=null,lastOutcome='saved';
  let serial=0,readable=window.workspacePreferencesReadable!==false,settings={},warned=false;
  try{
    settings=window.workspacePreferences??JSON.parse(localStorage.getItem(key)??'{}');
    if(!settings||typeof settings!=='object'||Array.isArray(settings))throw Error();
    const object=entry=>entry!==null&&typeof entry==='object'&&!Array.isArray(entry);
    for(const name of ['drafts','draftAttachments','map','projectViews','projectChats','projectPreviewOrigins','projectPending','projectAnalysis','projectExecution','turnBookmarks','draftLocations','sendAttempts','newAttempts','forkAttempts']){
      if(settings[name]!=null&&!object(settings[name]))throw Error();
    }
    if(Object.values(settings.drafts||{}).some(value=>typeof value!=='string')||
      Object.values(settings.projectChats||{}).some(ids=>!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!id))||
      Object.values(settings.draftAttachments||{}).some(files=>!Array.isArray(files)||!files.every(object)))throw Error();
    if(settings.mapSets!=null&&(!Array.isArray(settings.mapSets)||settings.mapSets.some(item=>
      !object(item)||typeof item.name!=='string'||!Array.isArray(item.groups)||
      item.groups.some(g=>!object(g)||typeof g.project!=='string'||!Array.isArray(g.ids)))))throw Error();
  }catch{readable=false;settings={};}
  function result(outcome,revision){
    const saved=outcome==='saved';
    if(revision!==serial)return saved;
    lastOutcome=outcome;
    warning.hidden=saved;
    retry.hidden=!readable;
    if(!saved)warning.querySelector('span').textContent=!readable?
      '未能读取原有设置，已停止覆盖。请先复制新写的草稿。':
      outcome==='too-large'?'本机草稿和设置合计超过 16 MiB。请先备份长草稿，再精简内容。':
      '更改尚未保存。请重试或复制草稿，暂时不要关闭窗口。';
    if(!saved||warned){
      warned=!saved;
      for(const el of document.querySelectorAll('[data-save-problem]')){
        el.hidden=saved;
        el.textContent=saved?'':readable?'更改仅在当前窗口。关闭面板后请重试保存。':'设置不可读，本次更改无法保存。';
      }
    }
    return saved;
  }
  function persist(){
    const revision=++serial;
    pending=null;
    if(!readable)return result('unreadable',revision);
    try{
      const value=JSON.stringify(settings);
      const handler=window.webkit?.messageHandlers?.preferences;
      if(handler){
        pending=Promise.resolve(handler.postMessage(value)).then(
          outcome=>result(outcome,revision),()=>result('unavailable',revision));
        return pending;
      }
      localStorage.setItem(key,value);
      return result('saved',revision);
    }catch{return result('unavailable',revision);}
  }
  retry.addEventListener('click',()=>persist());
  if(!readable)result('unreadable',serial);
  // A close request never retries a submission or changes the saved record.
  // Wait for the latest acknowledged write, even if it supersedes an old one.
  window.workspaceCloseStatus=async()=>{
    for(let retry=0;retry<8;retry++){
      const before=serial;
      if(pending)await pending;
      if(before!==serial)continue;
      if(lastOutcome!=='saved'){
        const meaningful=['drafts','draftAttachments','turnBookmarks','mapSets']
          .some(name=>Object.keys(settings[name]||{}).length);
        if(readable||meaningful)return lastOutcome;
      }
      if(document.querySelector('#route-dialog[open] form[data-edited]'))return 'project';
      if(document.querySelector('#bookmark-dialog[open] form[data-edited]'))return 'bookmark';
      if(document.querySelector('#map-sets[open] form[data-edited]'))return 'set';
      const work=await window.projectCloseStatus?.();
      if(before!==serial)continue;
      return work||'saved';
    }
    return 'unknown';
  };
  return {settings,persist};
}
