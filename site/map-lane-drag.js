const byId=id=>document.getElementById(id);
const laneSelector='.lane-title[data-removable]';
const identity=title=>({id:title.dataset.lane,project:title.dataset.project});
const outside=(element,x,y)=>{
  const {left,right,top,bottom}=element.getBoundingClientRect();
  return x<left||x>right||y<top||y>bottom;
};

export function wireMapLaneDrag({remove,describe}){
  const labels=byId('map-labels'),target=byId('map-lane-drop'),view=byId('map-view');
  let hold, anchor, blockedClick=0;
  const selected=new Set();
  const titles=()=>[...labels.querySelectorAll(laneSelector)];
  function paint(){
    for(const title of titles()){
      const marked=selected.has(title.dataset.lane);
      title.setAttribute('aria-pressed',String(marked));
      title.toggleAttribute('data-selected',marked);
    }
  }
  function clear(){
    selected.clear();anchor=null;paint();
  }
  function finish(){
    if(!hold)return;
    const previous=hold;
    hold=null;
    target.hidden=true;
    target.removeAttribute('data-active');
    if(previous.dragging)blockedClick=performance.now()+100;
    if(previous.title.hasPointerCapture(previous.pointer))previous.title.releasePointerCapture(previous.pointer);
  }
  function choose(title,range){
    const key=title.dataset.lane;
    if(range&&anchor){
      const available=titles().filter(node=>!node.hidden);
      const from=available.findIndex(item=>item.dataset.lane===anchor),to=available.indexOf(title);
      if(from>=0&&to>=0)for(const item of available.slice(Math.min(from,to),Math.max(from,to)+1))selected.add(item.dataset.lane);
      else selected.add(key);
    }else{
      if(selected.has(key))selected.delete(key);
      else selected.add(key);
      anchor=key;
    }
    describe(selected.size?'已选 '+selected.size+' 条线路。拖动标题可移出。':'');
    paint();
  }
  labels.addEventListener('click',event=>{
    const title=event.target.closest(laneSelector);
    if(!title)return;
    event.stopPropagation();
    if(event.detail&&!event.metaKey&&!event.ctrlKey&&!event.shiftKey&&performance.now()<blockedClick)return;
    if(!event.detail||event.metaKey||event.ctrlKey||event.shiftKey)choose(title,event.shiftKey);
    else if(!selected.has(title.dataset.lane)){clear();choose(title,false);}
  });
  labels.addEventListener('pointerdown',event=>{
    const title=event.target.closest(laneSelector);
    if(!title||hold||event.defaultPrevented||event.button!==0||event.pointerType!=='mouse'||event.metaKey||event.ctrlKey||event.shiftKey)return;
    event.preventDefault();
    title.focus({preventScroll:true});
    const group=selected.has(title.dataset.lane)?titles().filter(item=>selected.has(item.dataset.lane)):[title];
    hold={title,pointer:event.pointerId,x:event.clientX,y:event.clientY,items:group.map(identity),dragging:false};
    try{title.setPointerCapture(event.pointerId);}catch{}
  });
  window.addEventListener('pointermove',event=>{
    if(hold?.pointer!==event.pointerId)return;
    if(!(event.buttons&1)){finish();return;}
    if(!hold.dragging&&Math.hypot(event.clientX-hold.x,event.clientY-hold.y)<6)return;
    event.preventDefault();
    if(!hold.dragging){
      hold.dragging=true;
      target.hidden=false;
      target.textContent='从图中移除 '+hold.items.length+' 条线路';
    }
    target.toggleAttribute('data-active',!outside(target,event.clientX,event.clientY));
  },{passive:false});
  window.addEventListener('pointerup',event=>{
    if(hold?.pointer!==event.pointerId)return;
    const items=hold.dragging&&!outside(target,event.clientX,event.clientY)?hold.items:null;
    finish();
    if(items){clear();remove(items);}
  },true);
  for(const type of ['pointercancel','lostpointercapture'])window.addEventListener(type,event=>{
    if(hold?.pointer===event.pointerId)finish();
  },true);
  window.addEventListener('blur',finish);
  view.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&(hold||selected.size)){
      event.stopPropagation();finish();clear();describe('');
      return;
    }
    const title=event.target.closest(laneSelector);
    if(!title||!['Delete','Backspace'].includes(event.key))return;
    event.preventDefault();
    const group=selected.has(title.dataset.lane)?titles().filter(item=>selected.has(item.dataset.lane)):[title];
    clear();
    remove(group.map(identity));
  });
  return {reset:()=>{finish();clear();},paint};
}
