// Describe the loaded page by an allow-listed stage only. No contents or
// identifiers go to the host. The visible warning is for a *cold* start only.
export function wireStartup({state,ledger,retry,open}) {
  const $=id=>document.getElementById(id);
  const warning=$('startup-warning'),again=$('startup-again');
  const text=$('startup-heading');
  let timer,opened=false,settle;
  // The native launch check waits on this single promise, so an occluded
  // WebKit view can finish its pending catalog requests without a timer loop.
  window.workspaceFirstView=new Promise(resolve=>{settle=resolve;});
  function report(value) {
    if(value!=='catalog'){settle?.();settle=null;}
    try{window.webkit?.messageHandlers?.workspaceStage?.postMessage(value);}catch{}
  }
  function hide(){
    clearTimeout(timer);
    warning.hidden=true;
  }
  function show(message,failed){
    if(state.offline||opened||state.active||state.newDraft)return;
    text.textContent=message;
    again.hidden=!failed;
    warning.hidden=false;
  }
  $('startup-drafts').addEventListener('click',()=>open('drafts'));
  $('startup-saved').addEventListener('click',()=>open('saved'));
  again.addEventListener('click',()=>{if(!state.booting&&!state.offline)retry();});
  window.addEventListener('workspace-offline',()=>{hide();settle?.();settle=null;});
  function begin() {
    if(opened||state.offline)return;
    hide();
    report('catalog');
    timer=setTimeout(()=>show('还在读取项目目录',false),2800);
  }
  function complete(ok) {
    hide();
    if(state.offline){settle?.();settle=null;return;}
    if(!ok){
      if(!opened)show('暂时无法读取项目目录',true);
      report('limited');
      return;
    }
    opened=true;
    const chat=state.active,history=chat&&ledger(chat.id);
    const hasUI=!!$('quick').children.length && !document.querySelector('.frame').inert;
    if(!hasUI){report('limited');return;}
    if(state.newDraft||!chat||(chat.source==='chatgpt'&&!chat.mapReadable)){
      report('empty');return;
    }
    if(!history?.initialized||state.renderedThread!==chat.id||$('draft').disabled){
      report('limited');return;
    }
    if(!history.ordered.length){report('empty');return;}
    report($('messages').querySelector('article')?'ready':'limited');
  }
  window.workspacePageBound=true;
  document.querySelector('.frame').inert=false;
  return {begin,complete,handoff:hide};
}
