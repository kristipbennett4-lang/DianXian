const byId=id=>document.getElementById(id);

export function sendReferences({api,onChange}){
  const button=byId('send-references'),panel=byId('send-reference-dialog');
  const destination=byId('send-reference-destination');
  button.addEventListener('click',()=>{
    destination.textContent='发送至 '+byId('send-destination').textContent;
    panel.showModal();
  });
  const preview=byId('send-reference-preview');
  let entries=[],key='',result=[],status='';
  function render(){
    button.hidden=!entries.length;
    button.textContent=entries.length?'查看回合参考（'+entries.length+'）':'';
    preview.replaceChildren();
    const note=document.createElement('p');
    note.textContent=status||'只发送至上方目标。以下文字仅供参考，文件不会随回合附上。';
    preview.append(note);
    for(const [index,entry] of entries.entries()){
      const item=document.createElement('section');
      const title=document.createElement('strong');
      title.textContent=[entry.projectTitle,entry.title,entry.slot].filter(Boolean).join(' · ');
      item.append(title);
      for(const [label,text] of [['原话',result[index]?.user],['回复',result[index]?.assistant]]){
        if(!text)continue;
        const quote=document.createElement('p');
        quote.textContent=label+'\n'+text;
        item.append(quote);
      }
      preview.append(item);
    }
  }
  function update(next,enabled,policyProblem){
    const signature=next.length?JSON.stringify([enabled,policyProblem,next]):'';
    if(key===signature)return;
    key=signature;
    entries=next;
    result=[];
    if(panel.open)panel.close();
    status='';
    if(!entries.length){render();return;}
    if(policyProblem)status=policyProblem;
    else if(!enabled)status='当前连接无法核验回合参考。可移除插槽中的点后再发送。';
    else if(entries.some(entry=>entry.source!=='codex'||!entry.thread||!entry.turn)){
      status='此处只能引用已保存的本机聊天回合。请移除无法引用的点。';
    }else{
      status='正在核验已选回合…';
      Promise.all(entries.map(({thread,turn})=>api('reference',{thread,turn}))).then(values=>{
        if(key!==signature||entries!==next)return;
        if(values.some(value=>!value||!value.user&&!value.assistant))throw Error();
        result=values;
        status='';
        render();onChange();
      }).catch(()=>{
        if(key!==signature||entries!==next)return;
        status='无法核验已选回合。可重新放入该点，或移除后发送。';
        render();onChange();
      });
    }
    render();
  }
  return {
    update,
    problem:()=>status,
    read:()=>status?[]:entries.map(({thread,turn})=>({thread,turn})),
  };
}
