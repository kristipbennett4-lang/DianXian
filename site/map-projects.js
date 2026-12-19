const byId=id=>document.getElementById(id);

function element(tag,parent,text=''){
  const node=document.createElement(tag);
  if(text)node.textContent=text;
  parent.append(node);
  return node;
}

export function wireMapProjects({projects, read, selection, change}){
  const dialog=byId('map-project-dialog'), input=byId('map-project-search');
  const options=byId('map-project-options'), empty=byId('map-project-empty');
  const counts=byId('map-project-selection');
  const expanded=new Set(), records=new Map(), rows=new Map();
  const normalize=text=>(text||'').normalize('NFKC').toLocaleLowerCase().trim();
  let searchRun=0, timer, changing=false;

  function load(project){
    const cached=records.get(project.id);
    if(cached)return cached;
    const pending=read(project.id).then(data=>data.threads||[]).catch(error=>{
      records.delete(project.id);
      throw error;
    });
    records.set(project.id,pending);
    return pending;
  }

  function updateChecks(){
    const {projects:ids,threads,automatic}=selection();
    const precise=threads!==null;
    let total=0, inherited=0;
    for(const [id,row] of rows){
      const subset=threads?.[id];
      const whole=ids.includes(id)&&(!precise||!subset);
      const selected=new Set(subset||[]);
      if(whole)inherited++;
      else total+=selected.size;
      const exactFull=Boolean(row.threads?.length&&row.threads.every(item=>selected.has(item.id)));
      row.checkbox.checked=whole||exactFull;
      row.checkbox.indeterminate=!whole&&!exactFull&&selected.size>0;
      row.checkbox.disabled=changing||row.threads?.length===0;
      row.size.textContent=whole?'全部':selected.size?selected.size+' 条已选':Number.isInteger(row.project.count)?row.project.count+' 条':'';
      for(const field of row.contents.querySelectorAll('input[data-thread]')){
        field.checked=whole||selected.has(field.dataset.thread);
        field.disabled=changing;
      }
    }
    counts.textContent=automatic?(precise?'跟随左栏聊天。勾选可固定多条。':'当前沿用左栏项目。勾选后只显示你选的聊天。'):
      inherited?[inherited+' 个项目',total?total+' 条单选聊天':''].filter(Boolean).join(' · '):total+' 条聊天已选';
  }

  function updateEmpty(){
    empty.hidden=[...rows.values()].some(row=>!row.section.hidden);
    empty.textContent=input.value.trim()?'没有符合条件的项目或聊天。':'暂无可选的本机项目。';
  }

  function distinguish(threads){
    const groups=new Map(), captions=new Map();
    for(const item of threads){
      const title=normalize(item.title);
      if(!groups.has(title))groups.set(title,[]);
      groups.get(title).push(item);
    }
    for(const group of groups.values()){
      if(group.length<2)continue;
      const dates=group.map(({updatedAt})=>{
        if(!updatedAt)return '';
        const timestamp=typeof updatedAt==='number'&&updatedAt<1e12?updatedAt*1000:updatedAt;
        const date=new Date(timestamp);
        return Number.isFinite(date.valueOf())?date.toLocaleString('zh-CN',{
          year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false
        }):'';
      });
      group.forEach((item,index)=>{
        const date=dates[index];
        const ordinal=!date||dates.filter(value=>value===date).length>1?'同名 '+(index+1):'';
        captions.set(item.id,[date,ordinal].filter(Boolean).join(' · '));
      });
    }
    return captions;
  }

  function renderThreads(row){
    row.contents.replaceChildren();
    row.contents.hidden=!row.open;
    row.disclose.setAttribute('aria-expanded',String(row.open));
    row.disclose.title=row.open?'收起聊天':'展开聊天';
    row.disclose.querySelector('span').textContent=row.open?'▾':'▸';
    if(!row.open)return;
    if(row.error){
      const retry=element('button',row.contents,'读取失败，重试');
      retry.type='button';retry.className='quiet-button';
      retry.addEventListener('click',()=>loadRow(row));
      return;
    }
    if(!row.threads){element('p',row.contents,'正在读取聊天…');return;}
    const query=normalize(input.value);
    const visible=query&&!normalize(row.project.title).includes(query)
      ? row.threads.filter(item=>normalize(item.title).includes(query)) : row.threads;
    if(!visible.length){element('p',row.contents,query?'本项目没有匹配的聊天。':'此项目没有可选聊天。');return;}
    const captions=distinguish(row.threads);
    for(const item of visible){
      const label=element('label',row.contents);
      const checkbox=element('input',label);
      checkbox.type='checkbox';checkbox.value=item.id;checkbox.dataset.thread=item.id;
      const title=element('span',label,item.title||'未命名聊天');title.title=item.title||'未命名聊天';
      const caption=captions.get(item.id);
      if(caption)element('small',label,caption);
      checkbox.addEventListener('change',()=>apply(row,item.id,checkbox.checked));
    }
    updateChecks();
  }

  async function loadRow(row){
    row.error=false;renderThreads(row);
    try{row.threads=await load(row.project);}
    catch{row.error=true;}
    if(rows.get(row.project.id)!==row)return;
    renderThreads(row);updateChecks();
  }

  async function apply(row,thread,checked){
    if(changing)return;
    changing=true;updateChecks();
    const {project}=row;
    try {
      if(checked||thread){
        row.threads=await load(project);
        if(!row.threads.length)return;
      }
      change(project.id,thread,checked,row.threads||[]);
    } catch {
      row.open=true;row.error=true;
      renderThreads(row);
    } finally {
      changing=false;updateChecks();
    }
  }

  function makeRow(project){
    const section=element('section',options);section.dataset.project=project.id;
    const head=element('div',section);head.className='project-option';
    const checkbox=element('input',head);checkbox.type='checkbox';checkbox.value=project.id;
    checkbox.setAttribute('aria-label','全选或取消 '+project.title+' 的聊天');
    const disclose=element('button',head);
    disclose.type='button';disclose.className='project-disclose';element('span',disclose).setAttribute('aria-hidden','true');
    element('strong',disclose,project.title+(project.source==='chatgpt'?' · 云端只读':''));disclose.title=project.title;
    const size=element('small',head);
    const contents=element('div',section);contents.className='project-threads';
    const row={project,section,checkbox,disclose,size,contents,open:expanded.has(project.id)};
    disclose.addEventListener('click',()=>{
      row.open=!row.open;
      if(row.open)expanded.add(project.id);
      else expanded.delete(project.id);
      if(row.open&&!row.threads)loadRow(row);
      else renderThreads(row);
    });
    checkbox.addEventListener('change',()=>apply(row,null,checkbox.checked));
    rows.set(project.id,row);
    if(row.open)loadRow(row);
    else renderThreads(row);
  }

  async function filter(){
    const run=++searchRun, query=normalize(input.value);
    if(!query){
      for(const row of rows.values()){
        row.section.hidden=false;
        row.open=expanded.has(row.project.id);
        renderThreads(row);
      }
      updateEmpty();
      return;
    }
    const pending=[];
    for(const row of rows.values()){
      const matches=normalize(row.project.title).includes(query);
      row.section.hidden=!matches;
      row.open=matches&&expanded.has(row.project.id);
      renderThreads(row);
      if(!matches)pending.push(row);
    }
    empty.hidden=false;empty.textContent='正在查找本机聊天…';
    await Promise.all(Array.from({length:Math.min(4,pending.length)}, async ()=>{
      while(run===searchRun&&pending.length){
        const row=pending.shift();
        try {row.threads=await load(row.project);}
        catch {continue;}
        if(run!==searchRun||!dialog.open)return;
        const matches=row.threads.some(item=>normalize(item.title).includes(query));
        row.section.hidden=!matches;
        row.open=matches;
        renderThreads(row);
      }
    }));
    if(run===searchRun&&dialog.open){updateEmpty();updateChecks();}
  }

  input.addEventListener('input',()=>{
    ++searchRun;
    clearTimeout(timer);
    timer=setTimeout(filter,130);
  });
  dialog.addEventListener('close',()=>{++searchRun;clearTimeout(timer);});
  function open(){
    if(dialog.open){dialog.close();return;}
    options.replaceChildren();rows.clear();records.clear();
    input.value='';
    for(const project of projects())makeRow(project);
    updateChecks();updateEmpty();
    dialog.show();
    input.focus();
  }
  return {open};
}
