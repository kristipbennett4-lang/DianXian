export function wireSidebarMapDrag({drop, projectDrop, mode}){
  const sidebar=document.getElementById('sidebar-scroll');
  const map=document.getElementById('map'), tab=document.getElementById('map-mode');
  const canvas=document.getElementById('route-canvas');
  const count=document.getElementById('sidebar-map-selection');
  const selector='[data-map-thread]';
  const selected=new Map();
  let anchor, hold, suppressClick;
  const rowAt=target=>target instanceof Element?target.closest(selector):null;
  const rows=()=>[...sidebar.querySelectorAll(selector)];
  const identity=row=>({
    id:row.dataset.mapThread,project:row.dataset.mapProject,source:row.dataset.mapSource,
    title:row.querySelector('.sidebar-title').textContent,mapReadable:row.dataset.mapReadable==='true',
  });
  const key=item=>JSON.stringify([item.project,item.id]);
  const contains=(element,x,y)=>{
    const box=element.getBoundingClientRect();
    return box.width>0&&box.height>0&&x>=box.left&&x<=box.right&&y>=box.top&&y<=box.bottom;
  };

  function paint(){
    for(const row of rows()){
      const marked=selected.has(key(identity(row)));
      row.toggleAttribute('data-map-selected',marked);
      if(marked)row.setAttribute('aria-description','已选中，拖进点线或回合画布可添加。');
      else row.removeAttribute('aria-description');
    }
    count.hidden=!selected.size;
    const text=selected.size+' 条已选 · 清除';
    if(count.textContent!==text)count.textContent=text;
  }
  count.addEventListener('click',()=>{selected.clear();anchor=null;paint();});
  new MutationObserver(paint).observe(sidebar,{childList:true,subtree:true});
  sidebar.addEventListener('click',event=>{
    const row=rowAt(event.target);
    if(!row)return;
    if(suppressClick&&event.detail){
      suppressClick=false;event.preventDefault();event.stopImmediatePropagation();return;
    }
    const item=identity(row),id=key(item);
    if(!event.metaKey&&!event.ctrlKey&&!event.shiftKey){
      selected.clear();anchor=id;paint();return;
    }
    if((item.source!=='codex'&&!item.mapReadable)||!item.project)return;
    event.preventDefault();event.stopImmediatePropagation();
    if(event.shiftKey){
      const visible=rows(), at=visible.indexOf(row), first=visible.findIndex(item=>key(identity(item))===anchor);
      const range=visible.slice(Math.min(first<0?at:first,at),Math.max(first<0?at:first,at)+1);
      for(const entry of range){
        const value=identity(entry);
        if((value.source==='codex'||value.mapReadable)&&value.project)selected.set(key(value),value);
      }
      if(first<0)anchor=id;
    }else{
      if(selected.has(id))selected.delete(id);
      else selected.set(id,item);
      anchor=id;
    }
    paint();
  },true);

  function finish(){
    if(!hold)return;
    hold.ghost?.remove();
    delete document.documentElement.dataset.sidebarDragging;
    delete map.dataset.threadDrop;
    delete tab.dataset.threadDrop;
    delete canvas.dataset.threadDrop;
    const {row,pointer}=hold;
    hold=null;
    if(row.hasPointerCapture(pointer))row.releasePointerCapture(pointer);
  }

  function destination(x,y){
    if(mode()==='project'&&contains(canvas,x,y))return canvas;
    if(mode()==='map'&&contains(map,x,y))return map;
    if(!tab.disabled&&contains(tab,x,y))return tab;
    return null;
  }

  sidebar.addEventListener('pointerdown',event=>{
    const row=rowAt(event.target);
    if(!row||event.pointerType!=='mouse'||event.button!==0||hold||event.metaKey||event.ctrlKey||event.shiftKey)return;
    suppressClick=false;
    const item=identity(row),id=key(item);
    hold={row,pointer:event.pointerId,x:event.clientX,y:event.clientY,items:selected.has(id)?[...selected.values()]:[item]};
  });
  window.addEventListener('pointermove',event=>{
    if(!hold||event.pointerId!==hold.pointer)return;
    if(!hold.ghost){
      if(Math.hypot(event.clientX-hold.x,event.clientY-hold.y)<6)return;
      const ghost=document.createElement('span');ghost.className='sidebar-map-ghost';
      ghost.textContent=hold.items.length>1?hold.items.length+' 条聊天':hold.items[0].title;
      document.body.append(ghost);hold.ghost=ghost;
      document.documentElement.dataset.sidebarDragging='';
      try{hold.row.setPointerCapture(event.pointerId);}catch{}
    }
    event.preventDefault();
    hold.ghost.style.left=(event.clientX+12)+'px';
    hold.ghost.style.top=(event.clientY+12)+'px';
    const target=destination(event.clientX,event.clientY);
    map.toggleAttribute('data-thread-drop',target===map);
    canvas.toggleAttribute('data-thread-drop',target===canvas);
    tab.toggleAttribute('data-thread-drop',target===tab);
  },{capture:true,passive:false});
  window.addEventListener('pointerup',event=>{
    if(!hold||event.pointerId!==hold.pointer)return;
    const target=hold.ghost&&destination(event.clientX,event.clientY);
    const items=hold.items;
    if(hold.ghost){
      suppressClick=true;
      setTimeout(()=>{suppressClick=false;},0);
    }
    finish();
    if(target===canvas){projectDrop(items);selected.clear();anchor=null;paint();}
    else if(target)drop(items);
  },true);
  for(const name of ['pointercancel','lostpointercapture'])window.addEventListener(name,event=>{
    if(hold?.pointer===event.pointerId){suppressClick=Boolean(hold.ghost);finish();}
  },true);
  window.addEventListener('blur',()=>{suppressClick=Boolean(hold?.ghost);finish();});
  window.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&hold){event.preventDefault();suppressClick=Boolean(hold.ghost);finish();}
  },true);
}
