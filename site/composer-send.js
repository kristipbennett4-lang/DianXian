const isReturn=event=>['Enter','NumpadEnter','Return'].includes(event.key)||
  ['Enter','NumpadEnter'].includes(event.code);

export function wireComposerReturn({draft,form,button,onBlocked}){
  let composing=false,committedUntil=0;
  draft.addEventListener('compositionstart',()=>{composing=true;committedUntil=0;});
  draft.addEventListener('compositionend',()=>{
    composing=false;
    // WebKit may deliver the commit before the Enter keydown that committed it.
    committedUntil=performance.now()+45;
  });
  draft.addEventListener('blur',()=>{composing=false;committedUntil=0;});
  window.addEventListener('keyup',event=>{if(isReturn(event))committedUntil=0;},true);
  draft.addEventListener('keydown',event=>{
    if(!isReturn(event)||event.shiftKey||event.ctrlKey||event.metaKey||event.altKey)return;
    if(event.isComposing||composing||event.keyCode===229||performance.now()<committedUntil)return;
    event.preventDefault();
    if(event.repeat)return;
    if(button.disabled||button.hidden){onBlocked();return;}
    if(form.requestSubmit)form.requestSubmit(button);
    else button.click();
  });
  return {isComposing:()=>composing};
}

export function failureState(attempt){
  if(!attempt||attempt.status!=='failed')return null;
  if(attempt.sent===false&&['native_thread_open','continuation_thread_open'].includes(attempt.code)){
    const thread=attempt.code==='continuation_thread_open'?'接续聊天':'原聊天';
    return {retry:true,message:thread+'正由另一个窗口连接。这次消息未发出，草稿已保留。'};
  }
  if(attempt.sent===false||(!attempt.turnId&&/thread\/resume|尚未提交|没有提交|未发出/.test(attempt.error||''))){
    const causes={
      busy:'聊天仍在处理上一轮。',stale:'聊天刚有更新。',resume_unavailable:'暂时无法连接这条聊天。',
      transport_unavailable:'暂时无法连接这条聊天。',
      writer_wait_cancelled:'已取消等待。',
      writer_wait_expired:'等待结束，聊天仍由另一窗口占用。',
      writer_wait_throttled:'聊天仍由另一窗口占用。',
    };
    const resume=/thread\/resume/.test(attempt.error||'');
    return {retry:true,message:(causes[attempt.code]||(resume?'暂时无法连接这条聊天。':attempt.error||'没能提交这条消息。'))+
      '消息未发出，草稿已保留。'};
  }
  if(attempt.sent===true||attempt.turnId)return {retry:false,message:'这轮已提交，但没有完成。草稿已保留，可查看原聊天的回合。'};
  return {retry:false,message:'发送结果仍需核对。草稿已保留。'};
}
