const byId=id=>document.getElementById(id);
const states={running:'运行中',paused:'已暂停',stopped:'已停止',complete:'已完成',error:'已停止，需检查结果'};

export function wireLoop({api,getContext,formatTime,refresh}){
  const button=byId('loop'), dialog=byId('loop-dialog'), mode=byId('loop-mode');
  const form=byId('loop-form'), note=byId('loop-state'), error=byId('loop-error');
  const observed=new Map();
  let selection, record, busy=false, checking=false;
  function render(){
    const running=record && ['paused','running'].includes(record.state);
    byId('loop-settings').hidden=Boolean(running);
    byId('loop-send-fields').hidden=mode.value!=='send';
    byId('loop-pause').hidden=record?.state!=='running';
    byId('loop-resume').hidden=record?.state!=='paused';
    byId('loop-stop').hidden=!running;
    byId('loop-start').hidden=Boolean(running);
    for(const ctl of form.querySelectorAll('button:not(#loop-close)'))ctl.disabled=busy;
    if(!record){ note.textContent='';return;}
    const modeText=record.mode==='refresh'?'目录同步':record.model||'续聊';
    const count='已尝试 '+(record.runs+record.skipped)+' / '+record.maxRuns+' 次';
    note.textContent=[states[record.state]||record.state,modeText,count,
      record.development?'本聊天的体验改进':'',
      record.skipped?'跳过 '+record.skipped+' 次':'',
      record.nextAt?'下次 '+formatTime(record.nextAt):'',
      record.deadlineAt?'截止 '+formatTime(record.deadlineAt):'',
      record.pending?'当前轮仍在处理':'',record.error].filter(Boolean).join(' · ');
  }
  async function status(){
    const target=dialog.open?selection:getContext();
    if(!target||busy||checking)return;
    checking=true;
    try{
      const {loop}=await api('loop',{thread:target.id});
      const last=observed.get(target.id);
      if(last!==undefined&&loop?.mode==='refresh'&&loop.lastStatus==='complete'&&loop.lastAt!==last)refresh();
      observed.set(target.id,loop?.lastAt||null);
      if(dialog.open&&selection?.id===target.id){record=loop;render();}
    }catch(exception){if(dialog.open&&selection?.id===target.id)error.textContent=exception.message;}
    finally{checking=false;}
  }
  async function change(action){
    if(!selection||busy)return;
    const body={thread:selection.id,action};
    if(action==='start'){
      if(!form.reportValidity())return;
      Object.assign(body,{mode:mode.value,model:selection.model,
        intervalSeconds:Number(byId('loop-interval').value)*60,maxRuns:Number(byId('loop-limit').value),
        prompt:byId('loop-prompt').value,stopText:byId('loop-stop-text').value});
      if(body.mode==='send'&&(!selection.model||!body.prompt.trim())){
        error.textContent='请选择具体模型，并填写每轮要发送的内容。';return;
      }
    }
    busy=true;error.textContent='';render();
    try{
      const {loop}=await api('loop',{}, {method:'POST',body:JSON.stringify(body)});
      record=loop;
      observed.set(selection.id,loop?.lastAt||null);
    }catch(exception){error.textContent=exception.message;}
    finally{busy=false;render();}
  }
  button.addEventListener('click',()=>{
    selection=getContext();
    if(!selection)return;
    record=null;error.textContent='';mode.value='refresh';
    byId('loop-target').textContent=selection.title;
    byId('loop-model').textContent=selection.modelLabel||'请先在输入框选择具体模型。';
    mode.querySelector('option[value=send]').disabled=!(selection.canSchedule??selection.canSend)||!selection.model;
    byId('loop-prompt').value='';byId('loop-stop-text').value='';
    dialog.showModal();render();status();
  });
  mode.addEventListener('change',render);
  form.addEventListener('submit',event=>{event.preventDefault();change('start');});
  byId('loop-close').addEventListener('click',()=>dialog.close());
  for(const action of ['pause','resume','stop'])byId('loop-'+action).addEventListener('click',()=>change(action));
  setInterval(status,2500);
}
