// A saved set is a list of verified thread IDs. No transcript, copied draft,
// hidden dispatch route, task permission or sending destination is included.
const $=id=>document.getElementById(id);
const node=(tag,text,cls)=>{
  const el=document.createElement(tag);el.textContent=text;
  if(cls)el.className=cls;
  return el;
};
const clean=name=>name.trim().normalize('NFKC').toLowerCase();
export function wireMapSets({settings,persist,projects,lanes,apply,available,read}){
  const pane=$('map-sets'),list=$('map-sets-list'),input=$('map-set-name');
  const feedback=$('map-sets-status'),form=$('map-set-save'),automatic=$('map-sets-auto');
  const saved=()=>Array.isArray(settings.mapSets)?settings.mapSets:[];
  let selection,editing,run=0;
  const say=text=>{feedback.textContent=text;};
  function action(text,fn,cls='quiet-button'){
    const el=node('button',text,cls);el.type='button';el.addEventListener('click',fn);return el;
  }
  function snapshot(){
    const groups=new Map();
    const valid=new Map(projects().map(p=>[p.id,p]));
    for(const lane of lanes()){
      if(!valid.has(lane.project))continue;
      if(!groups.has(lane.project))groups.set(lane.project,new Set());
      groups.get(lane.project).add(lane.id);
    }
    return [...groups].map(([id,ids])=>({project:id,title:valid.get(id).title,ids:[...ids]}));
  }
  function summary(groups){
    return groups.map(g=>g.title+' · '+g.ids.length+' 条').join('　');
  }
  input.addEventListener('input',()=>form.toggleAttribute('data-edited',input.value!==(editing?.name||'')));
  function reset(){
    form.removeAttribute('data-edited');
    editing=null;input.value='';
    form.querySelector('button').textContent='保存组合';
    const total=selection.reduce((sum,g)=>sum+g.ids.length,0);
    form.querySelector('button').disabled=!total;
    $('map-sets-current').textContent=total?'保存画布上已加载的 '+total+' 条聊天线路，不含自动派发和临时预览。':'先在同屏项目中选择聊天，即可保存组合。';
    automatic.disabled=!Array.isArray(settings.mapProjects);
    say('只切换同屏线路，槽位和草稿保持原样。');
  }
  function draw(){
    list.replaceChildren();
    if(!saved().length)list.append(node('p','保存后，可以在这里一键恢复常用线路。','map-sets-empty'));
    for(const item of saved()){
      const row=node('article',''),desc=node('div','');
      desc.append(node('strong',item.name),node('p',summary(item.groups)));
      const rename=action('改名',()=>{
        form.removeAttribute('data-edited');
        editing=item;input.value=item.name;form.querySelector('button').textContent='保存名称';
        form.querySelector('button').disabled=false;input.focus();input.select();
        say('正在修改「'+item.name+'」的名称。');
      });
      const remove=action('移除',()=>{
        if(remove.textContent!=='确认移除'){
          remove.textContent='确认移除';say('只移除这个组合，保留聊天记录和画布。');return;
        }
        settings.mapSets=saved().filter(row=>row!==item);persist();draw();reset();
        say('已移除「'+item.name+'」。');
      });
      const use=action('切换',()=>activate(item),'quiet-button map-set-apply');
      row.append(desc,rename,remove,use);list.append(row);
    }
  }
  function busy(value){
    pane.setAttribute('aria-busy',String(value));
    for(const el of pane.querySelectorAll('button:not(#map-sets-close),input'))el.disabled=value;
    if(!value){
      form.querySelector('button').disabled=!editing&&!selection.length;
      automatic.disabled=!Array.isArray(settings.mapProjects);
    }
  }
  async function activate(item){
    const token=++run;
    busy(true);say('正在核对项目和聊天…');
    const current=()=>run===token&&pane.open&&available();
    try{
      const valid=new Set(projects().map(p=>p.id)),verified=[];
      for(const group of item.groups){
        if(!valid.has(group.project))continue;
        const page=await read(group.project);
        if(!current())return;
        const readable=new Set(page.threads.filter(t=>t.source==='codex'||t.mapReadable).map(t=>t.id));
        const ids=group.ids.filter(id=>readable.has(id));
        if(ids.length)verified.push([group.project,ids]);
      }
      if(!current())return;
      if(!verified.length){say('这个组合的聊天目前不可读。已保留原画布。');return;}
      const missing=item.groups.flatMap(g=>g.ids).length-verified.flatMap(([,ids])=>ids).length;
      pane.close();
      await apply({projects:verified.map(([id])=>id),threads:Object.fromEntries(verified)},item.name,missing);
    }catch{
      if(current())say('暂时不能核对这个组合，原画布仍保留。');
    }finally{if(token===run)busy(false);}
  }
  $('map-sets-open').addEventListener('click',()=>{
    if(!available()||pane.open)return;
    $('map-project-dialog').close();selection=snapshot();reset();draw();busy(false);pane.showModal();
  });
  $('map-sets-close').addEventListener('click',()=>pane.close());
  pane.addEventListener('close',()=>{run++;$('map-project-picker').focus({preventScroll:true});});
  automatic.addEventListener('click',()=>{
    if(!available())return;
    pane.close();apply(null,automatic.textContent.replace(/^跟随/,''));
  });
  form.addEventListener('submit',event=>{
    event.preventDefault();
    const name=input.value.trim();
    if(!name||(!editing&&!selection.length)){say('请输入组合名称。');input.focus();return;}
    if(saved().some(item=>item!==editing&&clean(item.name)===clean(name))){
      say('这个名称已在使用，请换一个名称。');input.select();return;
    }
    if(editing)editing.name=name;
    else settings.mapSets=[{name,groups:selection},...saved()];
    persist();reset();draw();say('已记录「'+name+'」。');
  });
}
