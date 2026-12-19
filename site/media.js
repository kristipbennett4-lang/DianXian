const byId=id=>document.getElementById(id);
const imageTypes=new Set(['image/png','image/jpeg','image/gif','image/webp']);
export const canImage=item=>Boolean(item?.id&&item.available!==false&&item.inlineAllowed!==false&&imageTypes.has(item.mime));
export const canOpenFile=item=>Boolean(item?.id&&!item.id.startsWith('inline-')&&item.available!==false);

function address(endpoint,id){
  const url=new URL('api/'+endpoint,location.href);
  url.searchParams.set('id',id);
  return url.href;
}

function make(tag,text,cls){
  const node=document.createElement(tag);
  if(text)node.textContent=text;
  if(cls)node.className=cls;
  return node;
}

let current=[], index=0, level=1, page=1, pages=0, generation=0, priorFocus;
let priorScroll=[];
function available(){
  return current[index];
}

function fit(img){
  if(!img.naturalWidth)return;
  const maxW=Math.min(innerWidth*.77,1100);
  const maxH=innerHeight*.68;
  const fit=Math.min(1,maxW/img.naturalWidth,maxH/img.naturalHeight);
  img.style.width=Math.round(img.naturalWidth*fit*level)+'px';
}
function redraw(){
  const item=available(), holder=byId('media-stage'), status=byId('media-status');
  if(!item)return;
  const token=++generation;
  holder.replaceChildren();holder.scrollTop=0;holder.scrollLeft=0;
  byId('media-title').textContent=item.name;
  byId('media-prev').hidden=current.length<2;
  byId('media-next').hidden=current.length<2;
  byId('media-position').textContent=current.length>1?(index+1)+' / '+current.length:'';
  byId('media-prev').textContent='上一张';byId('media-next').textContent='下一张';
  byId('media-prev').disabled=false;byId('media-next').disabled=false;
  byId('media-zoom-reset').textContent='1×';
  byId('media-quicklook').hidden=true;
  byId('media-open').hidden=!canOpenFile(item);
  const image=canImage(item);
  for(const id of ['media-zoom-in','media-zoom-out','media-zoom-reset'])byId(id).hidden=!image;
  status.textContent='正在读取预览…';
  if(image){
    const img=make('img');
    img.alt=item.name;img.decoding='async';
    img.addEventListener('load',()=>{
      if(token!==generation)return;
      status.textContent='';
      fit(img);
    });
    img.addEventListener('error',()=>{
      if(token===generation){img.remove();status.textContent='这张图片暂时无法读取。';byId('media-quicklook').hidden=!canOpenFile(item);}
    });
    img.src=address('media',item.id);
    holder.append(img);return;
  }
  const url=new URL(address('preview',item.id));url.searchParams.set('page',String(page));
  fetch(url,{cache:'no-store'}).then(response=>response.ok?response.json():Promise.reject()).then(data=>{
    if(token!==generation)return;
    if(data.kind==='text'){
      holder.append(make('pre',data.text||''));
      status.textContent=data.clipped?'仅显示文件开头，可用「打开文件」查看完整内容。':'';
    }else if(data.kind==='pdf'&&typeof data.src==='string'&&/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(data.src)){
      pages=Number(data.pages)||1;page=Number(data.page)||1;
      const img=make('img',null,'pdf-page');img.alt='第 '+page+' 页';img.src=data.src; holder.append(img);
      const previous=byId('media-prev'), next=byId('media-next');
      previous.textContent='上一页';next.textContent='下一页';
      previous.hidden=next.hidden=pages<2;previous.disabled=page<=1;next.disabled=page>=pages;
      byId('media-position').textContent=page+' / '+pages;
      status.textContent='';
    }else{
      status.textContent='此格式可用系统预览。';byId('media-quicklook').hidden=false;
    }
  }).catch(()=>{if(token===generation){status.textContent='无法读取内嵌预览。';byId('media-quicklook').hidden=false;}});
}
function move(delta){
  if(pages>1){const next=page+delta;if(next>=1&&next<=pages){page=next;redraw();}return;}
  if(current.length<2)return;
  index=(index+current.length+delta)%current.length;
  level=1;redraw();
}
function changeZoom(next){
  const image=byId('media-stage').querySelector('img');
  if(!canImage(available())||!image)return;
  level=Math.max(1,Math.min(4,next));
  fit(image);
  byId('media-zoom-reset').textContent=level+'×';
}
export function openMedia(item,items=[item],trigger=document.activeElement){
  if(!item?.id||item.available===false)return;
  current=canImage(item)?items.filter(canImage):[item];
  if(!current.some(candidate=>candidate.id===item.id))current=[item];
  index=current.findIndex(candidate=>candidate.id===item.id);
  page=1;pages=0;
  level=1;byId('media-zoom-reset').textContent='1×';
  const dialog=byId('media-dialog');
  if(!dialog.open){
    priorFocus=trigger;
    priorScroll=['history','map','point-cards','draft-files'].map(id=>byId(id)).filter(Boolean)
      .map(element=>({element,top:element.scrollTop,left:element.scrollLeft}));
    dialog.showModal();
    byId('media-close').focus({preventScroll:true});
  }
  redraw();
}
export function thumbnail(item,items,eager=false){
  if(!canImage(item))return null;
  const preview=make('button',null,'image-preview');preview.type='button';
  preview.setAttribute('aria-label','查看大图：'+item.name);
  function load(retry=false){
    const img=make('img');img.alt=item.name;img.loading=eager||retry?'eager':'lazy';img.decoding='async';
    img.addEventListener('load',()=>{preview.dataset.retry='';});
    img.addEventListener('error',()=>{
      if(!retry&&preview.isConnected){
        load(true);
        return;
      }
      preview.dataset.retry='true';
      preview.replaceChildren(make('span','图片暂不可用 · 点此重新加载','thumbnail-unavailable'));
    });
    preview.replaceChildren(img);
    const source=new URL(address('media',item.id));
    if(retry)source.searchParams.set('refresh',Date.now().toString());
    img.src=source.href;
  }
  load();
  preview.addEventListener('click',()=>{
    if(preview.dataset.retry==='true'){preview.dataset.retry='';load(true);}
    else openMedia(item,items,preview);
  });
  return preview;
}

export function wireMedia(){
  const dialog=byId('media-dialog');
  byId('media-close').addEventListener('click',()=>dialog.close());
  dialog.addEventListener('click',event=>{
    if(event.target!==dialog)return;
    const rect=dialog.getBoundingClientRect();
    if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)dialog.close();
  });
  dialog.addEventListener('close',()=>{
    if(dialog.open)return;
    generation++;
    byId('media-stage').replaceChildren();
    for(const {element,top,left} of priorScroll){element.scrollTop=top;element.scrollLeft=left;}
    priorScroll=[];
    priorFocus?.focus({preventScroll:true});
  });
  dialog.addEventListener('keydown',event=>{
    if(event.key==='Escape'){event.preventDefault();dialog.close();return;}
    if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();move(event.key==='ArrowLeft'?-1:1);}
    if(event.key==='+'||event.key==='=')changeZoom(level+.5);
    if(event.key==='-')changeZoom(level-.5);
  });
  byId('media-prev').addEventListener('click',()=>move(-1));
  byId('media-next').addEventListener('click',()=>move(1));
  byId('media-zoom-in').addEventListener('click',()=>changeZoom(level+.5));
  byId('media-zoom-out').addEventListener('click',()=>changeZoom(level-.5));
  byId('media-zoom-reset').addEventListener('click',()=>changeZoom(1));
  byId('media-open').addEventListener('click',()=>{
    const item=available();
    if(item)window.webkit?.messageHandlers?.attachmentAction?.postMessage({id:item.id,action:'open'});
  });
  byId('media-quicklook').addEventListener('click',()=>{
    const item=available();
    if(item)window.webkit?.messageHandlers?.attachmentAction?.postMessage({id:item.id,action:'preview'});
  });
}
