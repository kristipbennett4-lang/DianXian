// The disconnected page remains the owner of edits until a local save succeeds.
// The native host creates a fresh loopback address only after an explicit retry.
export function wireConnection({state,persist,offline}){
  const frame=document.querySelector('.frame'),banner=document.getElementById('connection-warning');
  const text=banner.querySelector('span'),retry=document.getElementById('reconnect');
  let ticket=0;
  function disconnect(reason){
    ticket++;
    state.offline=true;
    frame.inert=false;
    banner.hidden=false;retry.disabled=false;
    text.textContent=(reason||'本机连接已中断。')+'仍可查看已加载的内容和编辑草稿。';
    retry.textContent='重新连接';
    offline();
  }
  window.addEventListener('workspace-offline',event=>disconnect(event.detail));
  if(window.workspaceOfflineReason)disconnect(window.workspaceOfflineReason);
  retry.addEventListener('click',async()=>{
    if(!state.offline||retry.disabled||document.querySelector('dialog[open]'))return;
    const current=++ticket;
    retry.disabled=true;
    frame.inert=true;
    retry.textContent='正在连接…';
    text.textContent='正在保存草稿并恢复本机连接。不会重发消息。';
    try{
      if(!await persist()){
        if(current===ticket)disconnect('请先解决本机保存问题。');
        return;
      }
      if(current!==ticket)return;
      const reply=await window.webkit?.messageHandlers?.restartWorkspace?.postMessage('reconnect');
      if(reply==='connecting')return;
    }catch{}
    if(current===ticket)disconnect('连接未能恢复，请稍后重试。');
  });
}
