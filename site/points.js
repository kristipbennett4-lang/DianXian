import {icon} from './ui-icons.js';
import {discussion,rulesFor,topicMode} from './discussion.js';
import {positionCaptions,traceDiscussion} from './discussion-draw.js';
import {discussionPanel} from './discussion-panel.js';
import {lineColor} from './line-colors.js';
import {liftDot,followDot,dotTarget,landDot} from './dot-feedback.js';
import {describeDot} from './dot-copy.js';
import {recordKey,routeRow,statusOf,navigationRows} from './turn-index.js';
import {messageFiles} from './attachments.js';
import {renderRichText} from './rich-text.js';
const byId = id => document.getElementById(id);

export function mapController({settings, persist, showDraft, jumpToMessage, restricted,bookmarkButton,readEarlier,readOwnEarlier,register,canRegister}) {
  const viewport = byId('map'), extent = byId('map-extent'), world = byId('map-world');
  const canvas = byId('map-canvas'), labels=byId('map-labels'), hits = byId('map-hits'), cards = byId('point-cards'), tip = byId('tooltip');
  const slots = Array.from(byId('slots').querySelectorAll('.socket'));
  const clearButtons = Array.from(byId('slots').querySelectorAll('.slot-clear'));
  const slotFeedback = byId('slot-feedback'), temporaryBar=byId('map-temporary');
  let temporary=null,peekSlot=null;
  const pen = canvas.getContext('2d');
  const spacing=77,lead=172;
  const look={notes:settings.mapAppearance?.notes!==false,grid:settings.mapAppearance?.grid!==false,compact:settings.mapAppearance?.compact===true};
  let pitch=look.compact?30:38, verticalInset=0, nameInset=0;
  const zoomOut=byId('map-zoom-out'),zoomIn=byId('map-zoom-in'),zoomReset=byId('map-zoom-reset');
  const zoomLevels=[10,15,20,25,33,50,67,75,90,100,110,125,150,175,200];
  const viewHint='拖点入槽 · 滚轮缩放 · 空格拖动画布';
  const minimumHint='已缩至 10%，按住空格拖动可查看其余线路。';
  const readOnlyHint='只读预览 · 槽位和发送目标未变';
  const entries = new Map(), entriesByThread = new Map();
  const pointButtons=new WeakMap();
  // Preserve every real, labelled button. On a large map, skip browser layout
  // for offscreen groups while retaining keyboard focus and drag ownership.
  const bands=new Map(),bandSize=20;
  // WebKit spends a long time recalculating styles when hundreds of groups
  // toggle [hidden] at once. Keep that change local to each group's display.
  function setBandVisible(band,visible){
    if(!band||band.visible===visible)return;
    band.visible=visible;
    band.node.style.display=visible?'':'none';
  }
  function showBand(entry){
    setBandVisible(entry?.band,true);
  }
  function visibleBands(left,top,w,h){
    if(!bands.size)return;
    const focus=pointButtons.get(document.activeElement)?.band;
    // A fixed 64 screen-pixel margin at 10% would expose 21 extra lanes
    // on each side. Keep at least 12 px of overscan, beyond the hit radius.
    const margin=Math.min(64,Math.max(12,64*zoom));
    const right=(left+w+margin)/zoom,bottom=(top+h+margin)/zoom;
    const start=(left-margin)/zoom,head=(top-margin)/zoom;
    for(const band of bands.values()){
      const hidden=band!==focus&&band!==tabStop?.band&&band!==hold?.item?.band&&
        (band.bottom<head||band.y>bottom||band.last<start||band.first>right);
      setBandVisible(band,!hidden);
    }
  }
  function beginBand(key,first,last,y){
    let band=bands.get(key);
    if(!band){
      const node=document.createElement('div');
      band={node};
      setBandVisible(band,false);
      hits.append(node);bands.set(key,band);
    }
    band.y=band.bottom=y;band.first=first;band.last=last;
    return band;
  }
  let rebuildPending=false;
  function previewOnly(entry){
    return Boolean(entry&&(entry.lane.temporary||entry.lane.source==='chatgpt'||entry.lane.readOnly||restricted(entry.lane.threadId)));
  }
  const turnKey=(source,id)=>JSON.stringify([source,id]);
  function pointIn(lane,turn){return turn&&entries.get(turnKey(lane.id,turn.id));}
  function savedPoint(index){
    if(!slotKeys[index])return null;
    const source=slotSources[index]||thread;
    const candidates=(entriesByThread.get(turnKey(source,slotKeys[index]))||[]).filter(item=>!item.lane.temporary);
    return candidates.find(item=>item.lane.paintKey===slotPaintKeys[index])||candidates[0]||null;
  }
  let thread, visibleTurns = [], ownTurns = [], locatedTurns=[], locatedSelected=null, related = [], lanes = [], version, activeSlot = 0, slotKeys = [null, null], chosen, zoom = 1;
  let slotSources=[null,null],slotProjects=[null,null],slotPaintKeys=[null,null];
  let projectId='',projectTitle='',projectSource='',scope=[],selectedThreads=null,anchorVerified=false;
  let slotEntries=[null,null],slotLabels=[null,null];
  let cardSignature='',manualPosition=false;
  let width = 620, height = 150, threadTitle = '', initializedLocation = false, viewPosition, layoutFrame, hold = null, blockClickUntil = 0;

  const copyCache=new WeakMap();
  function dotCopy(turn){
    if(!copyCache.has(turn))copyCache.set(turn,describeDot(turn));
    return copyCache.get(turn);
  }
  function label(turn) {return dotCopy(turn).goal;}
  function issue(turn) {return dotCopy(turn).followup;}
  function bookmark(entry){
    return settings.turnBookmarks?.[entry.record||recordKey(entry.lane.threadId,entry.turn.id)];
  }
  function rowFor(entry){
    if(!entry)return null;
    return routeRow(entry.lane,entry.turn,dotCopy(entry.turn),{color:entryColor(entry),root:thread,
      lane:entry.lane.id,topic:entry.group?.title,readOnly:previewOnly(entry),onMap:true});
  }
  function currentEntry(){
    const own=visibleTurns.at(-1),first=lanes.find(lane=>lane.turns.length);
    return entries.get(chosen)||savedPoint(activeSlot)||entriesByThread.get(turnKey(thread,own?.id))?.[0]||
      pointIn(first,first?.turns.at(-1));
  }
  function overview(){
    const root=thread;
    const rows=navigationRows(lanes,(lane,turn)=>{
      const entry={lane,turn};
      return routeRow(lane,turn,dotCopy(turn),{color:entryColor(entry),root,
        lane:lane.id,topic:lane.plan.at.get(turn.id)?.title,readOnly:previewOnly(entry),onMap:true,bookmark:bookmark(entry)});
    });
    return {rows,lookup:key=>rowFor(entriesByThread.get(key)?.at(-1))};
  }
  const theme=matchMedia('(prefers-color-scheme: dark)');
  const colorIds=settings.laneColors||={};
  let allocation=Object.values(colorIds).reduce((next,id)=>Number.isSafeInteger(id)&&id<Number.MAX_SAFE_INTEGER&&id>=next?id+1:next,0);
  function color(key){
    return lineColor(colorIds[key],theme.matches);
  }
  function paintKey(lane){return JSON.stringify([lane.projectId||projectId,lane.threadId,lane.id]);}
  function entryColor(entry,key){return color(entry?.lane?.paintKey||key);}
  function closeTip() { tip.hidden = true; }
  function showTip(entry) {
    if (!entry || hold) { closeTip(); return; }
    const {turn, button} = entry;
    const mark=bookmark(entry);
    tip.firstElementChild.textContent = [previewOnly(entry)?'只读预览':button.getAttribute('aria-description'),zoom<.82||!titles.get(entry.lane.id)?.offsetWidth?entry.lane.title:'',entry.group?.title,mark?.label||label(turn)].filter(Boolean).join(' · ');
    tip.lastElementChild.textContent = [mark?.pending?'待跟进':'',statusOf(turn.status).label,mark?.note||issue(turn)||'暂无这一步的已保存回复。'].filter(Boolean).join(' · ');
    tip.style.setProperty('--dot-color',entryColor(entry));
    tip.hidden = false;
    const box = button.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(innerWidth-tip.offsetWidth-8, box.left+box.width/2-tip.offsetWidth/2))+'px';
    const y = box.top-tip.offsetHeight-8 >= 8 ? box.top-tip.offsetHeight-8 : box.bottom+8;
    tip.style.top = Math.max(8, Math.min(innerHeight-tip.offsetHeight-8, y))+'px';
  }
  function draw() {
    layoutFrame = undefined;
    const viewWidth=viewport.clientWidth, viewHeight=viewport.clientHeight;
    if (!pen || !viewWidth || !viewHeight) return;
    const left=viewport.scrollLeft, top=viewport.scrollTop-verticalInset;
    visibleBands(left-nameInset,top,viewWidth,viewHeight);
    const ratio=window.devicePixelRatio||1;
    canvas.style.width=viewWidth+'px';canvas.style.height=viewHeight+'px';
    canvas.style.left=left+'px';canvas.style.top=(top+verticalInset)+'px';
    const pixelsW=Math.max(1,Math.round(viewWidth*ratio)),pixelsH=Math.max(1,Math.round(viewHeight*ratio));
    if(canvas.width!==pixelsW)canvas.width=pixelsW;
    if(canvas.height!==pixelsH)canvas.height=pixelsH;
    pen.setTransform(ratio,0,0,ratio,0,0);
    pen.clearRect(0,0,viewWidth,viewHeight);
    const radius=Math.max(1.65,Math.min(7,zoom*5.7));
    const strokePixels=Math.max(1,Math.round((zoom<.35?1.1:2)*ratio));
    const stroke=strokePixels/ratio, half=(strokePixels%2)*.5;
    const snap=value=>(Math.round(value*ratio-half)+half)/ratio;
    const paper=getComputedStyle(viewport).getPropertyValue('--paper').trim();
    pen.lineWidth=stroke;pen.lineCap='round';
    const active=entries.get(chosen)||tabStop;
    const smallName=zoom<.82,showNames=zoom*pitch>=17;
    const roomy=smallName&&zoom>=.54&&nameInset>=28&&showNames;
    labels.toggleAttribute('data-roomy',roomy);
    labels.toggleAttribute('data-small-names',smallName);
    if(labels.style.display!==(showNames?'':'none'))labels.style.display=showNames?'':'none';
    // Lane titles remain laid out off the bottom of the viewport, so that
    // native keyboard focus and scrollIntoView can bring them back.
    if(showNames&&(!smallName||roomy))for(const label of projectLabels.values()){
      label.style.left=Math.round(left+(roomy?11:18))+'px';
      const pos=Number(label.dataset.y);
      label.style.top=Math.round(roomy?Math.max(1,(pos+35)*zoom-25):pos*zoom+1)+'px';
    }
    let textBottom=-Infinity;
    for(const lane of lanes){
      const y=snap(lane.y*zoom-top),paint=color(lane.paintKey);
      const start=(lead+lane.offset)*zoom+nameInset-left;
      const end=start+Math.max(0,lane.turns.length-1)*spacing*zoom;
      const short=lane.turns.length<=1?Math.max(4,18*zoom):0;
      const title=titles.get(lane.id);
      const inline=start>=(smallName?76:116)+short;
      positionCaptions(lane,{left,start,step:spacing*zoom,viewWidth,smallName,paint,pitch,zoom,active,showNames});
      const layout=[left,viewWidth,zoom,nameInset,lane.y,lane.bottom,lane.offset,lane.turns.length,paint,pitch,lane.heading?.dataset.project,inline?'':textBottom].join('/');
      if(showNames&&title.mapLayout!==layout){
        title.mapLayout=layout;
        // Leave the first point and its drag target clear. When panning into
        // a long line, place its name between rows instead of over a point.
        const available=inline?start-short-(smallName?18:36):viewWidth-34;
        title.style.left=Math.round(left+(smallName?7:16))+'px';
        const room=Math.max(32,Math.min(available,inline?(smallName&&!roomy?96:218):310));
        title.style.maxWidth=room+'px';
        const rowCenter=Math.round(lane.y*zoom),halfHeight=smallName||!inline?8:12;
        // During a horizontal pan the first visible point can sit under
        // the title. Use the gap above that row only if its text fits.
        const textTop=inline?rowCenter-halfHeight:
          Math.max(textBottom+1,rowCenter-Math.min(31,Math.round(pitch*zoom/2)+halfHeight));
        const shown=start<=viewWidth+2&&end>=0&&(inline||
          pitch*zoom>=31&&textTop+2*halfHeight<=rowCenter-Math.ceil(radius+2));
        title.style.display=shown?'':'none';
        title.style.top=textTop+'px';
        title.labelBottom=shown?textTop+2*halfHeight:0;
        title.toggleAttribute('data-overline',!inline);
        if(lane.heading){
          const bottom=roomy?Math.round((Number(lane.heading.dataset.y)+35)*zoom)-10:Math.round(Number(lane.heading.dataset.y)*zoom+1)+19;
          lane.heading.toggleAttribute('data-suppressed',shown&&textTop<bottom);
        }
        title.style.setProperty('--dot-color',paint);
        const note=endNotes.get(lane.id),remaining=viewWidth-end-short-43;
        const show=(!smallName||roomy)&&zoom<=1.45&&remaining>138&&lane.turns.length>0&&end>0;
        note.style.display=show?'':'none';
        if(show){
          note.style.left=Math.round(left+end+short+23)+'px';
          note.style.maxWidth=Math.floor(remaining)+'px';
          note.style.top=Math.round(lane.y*zoom-10)+'px';
        }
      }
      if(showNames)textBottom=Math.max(textBottom,title.labelBottom);
      if(lane.bottom*zoom-top< -16||y>viewHeight+16)continue;
      const viewing=active?.lane===lane;
      if(showNames){
        const note=endNotes.get(lane.id);
        const reference=slotEntries.find(point=>point?.lane===lane);
        const current=viewing?active:reference;
        const turn=current?.turn||lane.turns.at(-1);
        if(lane.plan.depth||note.offsetY){
          note.offsetY=(lane.plan.at.get(turn?.id)?.depth||0)*pitch;
          note.style.top=Math.round((lane.y+note.offsetY)*zoom-10)+'px';
        }
        if(look.notes&&note.turn!==turn){
          note.turn=turn;
          note.textContent=turn?label(turn):'';
        }
        title.toggleAttribute('data-viewing',viewing);
        note.toggleAttribute('data-viewing',viewing);
      }
      if(viewing&&(!smallName||roomy)&&start<viewWidth&&end>=0){
        const band=Math.min(32,Math.floor(pitch*zoom)-4);
        const center=snap(active.y*zoom-top);
        pen.fillStyle=paint;pen.globalAlpha=theme.matches?.12:.062;
        pen.beginPath();
        if(pen.roundRect)pen.roundRect(8,center-band/2,viewWidth-16,band,Math.min(9,band/2));
        else pen.rect(8,center-band/2,viewWidth-16,band);
        pen.fill();
      }
      // A fine guide distinguishes empty space before a short line from
      // its recorded history. Only the solid segment connects real turns.
      if(showNames&&inline&&start>lead*zoom+nameInset+56&&start<viewWidth){
        const from=smallName&&!roomy?119:248;
        if(start-short-from>65){
          pen.strokeStyle=paint;pen.lineWidth=1;pen.globalAlpha=theme.matches?.34:.26;
          pen.setLineDash([1,5]);pen.beginPath();pen.moveTo(from,y);pen.lineTo(start-short-13,y);pen.stroke();
          pen.setLineDash([]);pen.lineWidth=stroke;
        }
      }
      pen.strokeStyle=paint;pen.globalAlpha=zoom<.5?.85:.62;
      const first=Math.max(0,Math.floor(-start/(spacing*zoom))-1);
      const last=Math.min(lane.turns.length-1,Math.ceil((viewWidth-start)/(spacing*zoom))+1);
      if(lane.plan.depth||lane.gap)traceDiscussion(pen,lane,{start,step:spacing*zoom,y,row:pitch*zoom,snap,first,last});
      else{
        pen.beginPath();pen.moveTo(start-short,y);pen.lineTo(end+short,y);pen.stroke();
      }
      pen.globalAlpha=1;
      for(let i=first;i<=last;i++){
        const turn=lane.turns[i],x=start+i*spacing*zoom;
        const item=pointIn(lane,turn),y=snap(item.y*zoom-top);
        const slot=lane.temporary?-1:slotKeys.findIndex((id,index)=>id===turn.id&&(slotSources[index]||thread)===lane.threadId);
        const inserted=slot>=0,numbered=inserted&&zoom>=.90;
        const dotRadius=numbered?radius+1.5:radius;
        pen.strokeStyle=paint;pen.globalAlpha=1;
        const lifted=hold?.item?.lane===lane&&hold.item.turn===turn&&hold.sourceSlot==null;
        if(lifted)pen.globalAlpha=.24;
        const selected=chosen===item.key||(!chosen&&tabStop===item);
        if((inserted||selected)&&zoom>=.45&&!lifted){
          pen.fillStyle=paint;pen.globalAlpha=inserted?.16:.12;
          pen.beginPath();pen.arc(x,y,dotRadius+Math.min(7,6*zoom),0,2*Math.PI);pen.fill();
          pen.globalAlpha=1;pen.fillStyle=paper;
          pen.beginPath();pen.arc(x,y,dotRadius+Math.min(3.5,2.6*zoom),0,2*Math.PI);pen.fill();
          if(inserted&&slot===activeSlot)pen.stroke();
        }
        pen.beginPath();pen.arc(x,y,dotRadius,0,2*Math.PI);
        pen.fillStyle=inserted||i===lane.turns.length-1?paint:paper;
        pen.fill();pen.stroke();pen.globalAlpha=1;
        if(lifted)continue;
        // The two references can share a title, a color and even a line.
        // Use the keyboard shortcut on the dot and its matching socket.
        if(numbered){
          pen.save();
          pen.fillStyle=paper;
          pen.font='bold '+Math.round(dotRadius*1.54)+'px -apple-system, sans-serif';
          pen.textAlign='center';pen.textBaseline='middle';
          pen.fillText(String(slot+1),snap(x),y+.5);
          pen.restore();
        }
        const mark=bookmark(item),state=item.status;
        if(mark){
          const d=Math.max(2,Math.min(4,zoom*4)),cx=x+dotRadius+d+2,cy=y;
          pen.fillStyle=mark.pending?(theme.matches?'#ffd78c':'#b56809'):paint;
          pen.strokeStyle=paper;pen.lineWidth=1;
          pen.beginPath();pen.moveTo(cx,cy-d);pen.lineTo(cx+d,cy);pen.lineTo(cx,cy+d);pen.lineTo(cx-d,cy);pen.closePath();pen.fill();pen.stroke();
          pen.lineWidth=stroke;
        }
        if(zoom>=.5&&(state==='running'||state==='attention')){
          const d=dotRadius+Math.max(3.5,zoom*2.8);
          pen.strokeStyle=state==='running'?(theme.matches?'#64d5b1':'#087454'):(theme.matches?'#ffb6a4':'#ae482c');
          pen.lineWidth=2;
          pen.beginPath();pen.arc(x,y,d,Math.PI*.65,Math.PI*1.35);pen.stroke();
          if(state==='attention'){pen.beginPath();pen.arc(x,y,d,Math.PI*1.65,Math.PI*2.35);pen.stroke();}
          pen.lineWidth=stroke;
        }
      }
    }
  }
  // WebKit suspends animation frames in an occluded window. Do not leave the
  // restored map empty or its labels stacked while waiting for a visible frame.
  function paintNow(){
    if(layoutFrame!=null)cancelAnimationFrame(layoutFrame);
    draw();
  }
  let hiddenPaintQueued=false;
  function schedule() {
    if(document.hidden){
      if(!hiddenPaintQueued){
        hiddenPaintQueued=true;
        queueMicrotask(()=>{hiddenPaintQueued=false;paintNow();});
      }
      return;
    }
    if(layoutFrame==null)layoutFrame=requestAnimationFrame(draw);
  }
  document.addEventListener('visibilitychange',()=>{
    if(!viewport.clientWidth)return;
    zoomLayout();
    if(!document.hidden)paintNow();
  });
  // Views saved before 2.3 used 44 + 74 * column and 30px rows. Convert
  // the column once. Rows have shared project headings, so translate them
  // against real lanes on each rebuild until delayed data can fill the view.
  function readView(prior){
    if(!Number.isFinite(prior.x))return;
    const old=prior.rowPitch!==30&&prior.rowPitch!==38;
    const left=Math.max(0,prior.x)/zoom;
    const x=!old?prior.x:zoom*(left<=44?left*lead/44:lead+(left-44)*spacing/74);
    return {x,y:Number.isFinite(prior.y)?Math.max(0,prior.y):0,rowPitch:old?30:prior.rowPitch};
  }
  function restoredTop({y,rowPitch=pitch}){
    if(!y||rowPitch===pitch)return y;
    const delta=pitch-rowPitch;
    let row=0,best=Infinity,index=0;
    for(const lane of lanes){
      for(let depth=0;depth<=lane.plan.depth;depth++,index++){
        const distance=Math.abs((lane.y+depth*pitch-index*delta)*zoom-y);
        if(distance<best){best=distance;row=index;}
      }
    }
    return Math.round(y+row*delta*zoom);
  }
  function persistView() {
    if (!thread) return;
    const position=temporary?.previous||(viewPosition?{zoom,...viewPosition}:{zoom,x:viewport.scrollLeft,y:viewport.scrollTop});
    settings.map[thread] = {slots:slotKeys,slotSources,slotProjects,slotPaintKeys,slotLabels,activeSlot,
      zoom:position.zoom,x:position.x,y:position.y,rowPitch:position.rowPitch??pitch};
    persist();
  }
  function insetFor(scale){
    const room=viewport.clientHeight;
    const first=lanes[0]?.y,last=lanes.at(-1)?.bottom;
    // If the heading alone is pushing a short set out of a tiny viewport,
    // keep both rows on screen. The project is also present in the titlebar.
    if(projectLabels.size===1&&last>first&&last*scale+14>room&&
        room-(last-first)*scale>=28&&scale>=.46){
      return Math.floor((room-(last+first)*scale)/2);
    }
    return Math.max(0,Math.floor((room-height*scale)/2));
  }
  // On a short map there can be hundreds of spare pixels to the right,
  // even when a previously dense canvas was left at a reduced scale.
  // Keep the user's spacing and zoom, and give names some of this room.
  function spaceForNames(scale){
    if(scale<=.38||scale>=1.27)return 0;
    const room=viewport.clientWidth-width*scale;
    const target=Math.min(218,viewport.clientWidth*.34);
    const fraction=Math.min(1,(scale-.38)/.16);
    return Math.max(0,Math.floor(fraction*Math.min(target-lead*scale,room-141)));
  }
  function zoomLayout() {
    const viewWidth=viewport.clientWidth,viewHeight=viewport.clientHeight;
    verticalInset=insetFor(zoom);
    nameInset=spaceForNames(zoom);
    world.style.left=nameInset+'px';
    world.style.top=labels.style.top=verticalInset+'px';
    labels.toggleAttribute('data-trim-heading',verticalInset<0);
    world.style.width = width+'px';
    world.style.height = height+'px';
    world.style.transform = 'scale('+zoom+')';
    world.style.setProperty('--hit',Math.min(30/zoom,60)+'px');
    // WebKit samples a pixel around a hit, so overlapping rows at 10%
    // could return the next button even at the previous dot's exact centre.
    // Keep the wider horizontal target and the canvas nearest-point fallback.
    world.style.setProperty('--hit-height',Math.min(30/zoom,pitch)+'px');
    const overflowX=width*zoom>viewWidth;
    extent.style.width = (overflowX?width*zoom+viewWidth*.19:viewWidth)+'px';
    // An old graph with many worker rows can leave a large saved offset.
    // Do not scroll away the heading solely to display bottom padding.
    const fits=zoom>=.54&&zoom<.82&&nameInset>=28&&(lanes.at(-1)?.bottom||0)*zoom+10.5<=viewHeight;
    const overflowY=verticalInset>=0&&!fits&&height*zoom>viewHeight;
    extent.style.height = (overflowY?height*zoom:viewHeight)+'px';
    viewport.toggleAttribute('data-pan',lanes.length>0&&(overflowX||overflowY));
    const percent=Math.round(zoom*100);
    zoomReset.textContent=percent+'%';
    zoomReset.setAttribute('aria-label','当前缩放 '+percent+'%，恢复 100% 并定位当前回合');
    zoomOut.disabled=percent<=10;
    zoomIn.disabled=percent>=200;
    if(byId('map-description').textContent===minimumHint&&(percent>10||!viewport.hasAttribute('data-pan'))){
      byId('map-description').textContent=viewHint;
    }
    schedule();
  }
  function moveView(next,left,top){
    closeTip();
    viewPosition=undefined;manualPosition=true;
    zoom=next;
    zoomLayout();
    viewport.scrollLeft=left;
    viewport.scrollTop=top;
    persistView();
  }
  function zoomAt(next,x,y){
    moveView(next,(viewport.scrollLeft-nameInset+x)*next/zoom-x+spaceForNames(next),(viewport.scrollTop-verticalInset+y)*next/zoom-y+insetFor(next));
  }
  function stepZoom(increase){
    if(hold||!lanes.length)return;
    const percent=Math.round(zoom*100);
    const level=increase?zoomLevels.find(n=>n>percent):zoomLevels.findLast(n=>n<percent);
    if(!level)return;
    const current=entries.get(chosen)||savedPoint(activeSlot);
    const x=current?.x*zoom+nameInset-viewport.scrollLeft,y=current?.y*zoom+verticalInset-viewport.scrollTop;
    const visible=x>0&&x<viewport.clientWidth&&y>0&&y<viewport.clientHeight;
    zoomAt(level/100,visible?x:viewport.clientWidth/2,visible?y:viewport.clientHeight/2);
  }
  zoomOut.addEventListener('click',()=>stepZoom(false));
  zoomIn.addEventListener('click',()=>stepZoom(true));
  zoomReset.addEventListener('click',()=>{
    if(hold||!lanes.length)return;
    const lane=lanes.find(item=>item.id===thread)||lanes.find(item=>item.turns.length)||lanes[0];
    const current=entries.get(chosen)||savedPoint(activeSlot)||pointIn(lane,lane.turns.at(-1));
    moveView(1,(current?.x??lead+lane.offset)+spaceForNames(1)-viewport.clientWidth/2,(current?.y??lane.y)-viewport.clientHeight/2);
  });
  byId('map-zoom-fit').addEventListener('click',()=>{
    if(hold||!lanes.length)return;
    const scale=Math.min(1,viewport.clientWidth/width,viewport.clientHeight/height);
    moveView(Math.max(.1,scale),0,0);
    if(scale<.1)byId('map-description').textContent=minimumHint;
  });
  byId('map-empty-pick').addEventListener('click',()=>byId('map-project-picker').click());
  function cardHeading(part,projectName,name,detail){
    const heading=document.createElement('div');
    heading.className='point-origin';
    const kind=document.createElement('span'),path=document.createElement('span'),state=document.createElement('span');
    kind.className='origin-kind';kind.textContent=part;
    path.className='origin-path';path.textContent=[projectName,name].filter(Boolean).join('  /  ');
    path.title=path.textContent;
    state.className='origin-state';state.textContent=detail;
    heading.append(kind,path,state);
    heading.title=[part,path.textContent,detail].filter(Boolean).join(' · ');
    return heading;
  }
  function cardElement(entry, origin) {
    const {turn,lane}=entry;
    const item = document.createElement('article');
    item.dataset.origin = origin;
    const readOnly=previewOnly(entry);
    item.toggleAttribute('data-readonly',readOnly);
    item.dataset.thread=lane.threadId;
    item.dataset.turn=turn.id;
    item.style.setProperty('--dot-color',entryColor(entry));
    const previewLabel=readOnly?'只读预览':slotKeys.some(Boolean)?'仅查看':chosen===entry.key?'选中回合':'最近回合';
    const part=origin==='preview'?previewLabel:origin==='left'?'左槽':'右槽';
    const detail=[statusOf(turn.status).label,
      lane.temporary?'临时查看':'',lane.source==='chatgpt'?'云端 · 只读':''].filter(Boolean).join(' · ');
    const eyebrow=cardHeading(part,lane.projectTitle,lane.title,detail);
    const title = document.createElement('h2');
    title.textContent = label(turn);title.title=title.textContent;
    item.append(eyebrow,title);
    panel.addContext(item,entry);
    const mark=bookmark(entry);
    if(mark){
      const box=document.createElement('div'),label=document.createElement('strong');
      box.className='bookmark-note';
      label.textContent=(mark.pending?'待跟进 · ':'已收藏 · ')+mark.label;
      box.append(label,mark.note||'');item.append(box);
    }
    const files=messageFiles({attachments:turn.attachments||[...(turn.user?.attachments||[]),...(turn.assistant?.attachments||[])],
      artifacts:turn.artifacts||[...(turn.user?.artifacts||[]),...(turn.assistant?.artifacts||[])]},true);
    if(!files.hidden){
      for(const file of files.querySelectorAll('.file-tile')){
        const preview=file.querySelector('.image-preview');
        if(!preview)file.prepend(icon('file'));
        else{
          const img=preview.querySelector('img');
          if(img){
            const check=()=>{
              if(img.naturalWidth===1&&img.naturalHeight===1&&!preview.querySelector('.ui-icon')){
                preview.classList.add('micro-image');
                preview.prepend(icon('image'));
              }
            };
            if(img.complete)check();
            else img.addEventListener('load',check,{once:true});
          }
        }
      }
      item.append(files);
    }
    const copy=dotCopy(turn);
    for(const [heading,text] of [['回复',copy.result],['还差什么',copy.pending],['回复中的下一步',copy.planned]]){
      if(!text)continue;
      const body=document.createElement('p');
      const lead=document.createElement('strong');
      lead.textContent=heading+' ';
      body.append(lead,text);item.append(body);
    }
    const full=[];
    if(turn.user?.text||turn.source?.quote)full.push([turn.user?.truncated?'原话节选':'原话',turn.user?.text||turn.source.quote]);
    for(const prior of turn.earlier||[]){
      if(prior.text)full.push([prior.role==='user'?'早先的原话':'早先的回复',prior.text]);
    }
    if(turn.assistant?.text)full.push([turn.assistant.truncated?'回复节选':'完整回复',turn.assistant.text]);
    if(full.length){
      const details=document.createElement('details');
      const expand=document.createElement('summary');expand.textContent=turn.user?.truncated||turn.assistant?.truncated?'查看原话与回复节选':'查看原话与回复';details.append(expand);
      const showFull=()=>{
        for(const [heading,text] of full){
          const head=document.createElement('strong');head.textContent=heading;
          const body=document.createElement('div');body.className='rich-text';renderRichText(body,text,turn.artifacts||turn.assistant?.artifacts||[]);
          details.append(head,body);
        }
      };
      if(turn.earlier?.length||full.some(([,text])=>text.length>3500))details.addEventListener('toggle',showFull,{once:true});
      else showFull();
      item.append(details);
    }
    const actionsBar=document.createElement('div');actionsBar.className='turn-tools';
    const message=turn.user?.id || turn.anchor || turn.source?.message;
    if(origin==='preview'&&locatedSelected===entry.key&&!readOnly){
      const actions=document.createElement('div');actions.className='map-found-actions';
      for(const [index,label] of ['放入左槽','放入右槽'].entries()){
        const action=document.createElement('button');action.type='button';action.className='quiet-button';
        action.textContent=label;action.addEventListener('click',()=>place(entry.key,index));actions.append(action);
      }
      item.append(actions);
    }
    if(message){
      const link=document.createElement('button');
      link.type='button';link.className='quiet-button';link.textContent='定位原对话';
      link.addEventListener('click',()=>jumpToMessage(message, turn.source?.thread || lane.threadId,lane.title,lane.projectId,lane.source,lane.openURL,turn.id));
      actionsBar.append(link);
    }
    if(lane.before&&lane.id===lane.threadId&&lane.threadId!==thread&&!readOnly&&lane.source==='codex'){
      const older=document.createElement('button');
      older.className='quiet-button lane-earlier';
      older.textContent='读取此线更早回合';older.type='button';
      older.addEventListener('click',async()=>{
        if(older.disabled)return;
        older.disabled=true;older.textContent='读取中…';
        try{
          const result=await readEarlier(lane);
          if(!result)return;
          const next=pointIn(lane,result.latest);
          if(next&&chosen===entry.key&&!hold)navigate(next);
          byId('map-description').textContent=result.count?'已补入 '+result.count+' 个更早回合。':
            result.more?'此页没有新的可见回合，可继续往前读取。':'已读到这条线的起点。';
        }catch(error){
          if(older.isConnected)byId('map-description').textContent=error.message;
        }finally{
          older.disabled=false;older.textContent='读取此线更早回合';
        }
      });
      item.append(older);
    }
    const jump=actionsBar.querySelector('.quiet-button');
    if(jump){jump.title=jump.textContent;jump.setAttribute('aria-label',jump.textContent);jump.prepend(icon('external'));}
    actionsBar.append(bookmarkButton(rowFor(entry),true));
    item.insertBefore(actionsBar,title);
    return item;
  }
  function peekAt(index){
    const point=peekSlot===index&&entries.get(chosen);
    return point&&previewOnly(point)?point:null;
  }
  // Keep slot metadata on at most two real buttons. Refreshing references
  // should not rewrite the names of every turn on a large canvas.
  const describedSlots=new Map();
  function renderSlots() {
    const visible=[],descriptions=new Map();
    for (const [index, slot] of slots.entries()) {
      const live=savedPoint(index);
      if(live)slotEntries[index]=live;
      const entry=slotEntries[index];
      const side=index===0 ? '左槽' : '右槽';
      if(live)descriptions.set(live.button,side+' '+(index+1)+(activeSlot===index?'，当前草稿':''));
      slot.toggleAttribute('data-filled',Boolean(slotKeys[index]));
      const peek=peekAt(index),onlyPeek=peek&&!slotKeys[index];
      slot.toggleAttribute('data-peek',Boolean(peek));
      clearButtons[index].hidden=!slotKeys[index]&&!onlyPeek;
      const clearLabel=peek?'关闭只读预览':'移出'+side+'圆点';
      clearButtons[index].title=clearLabel;
      clearButtons[index].setAttribute('aria-label',clearLabel);
      slot.style.setProperty('--dot-color',entryColor(onlyPeek?peek:entry,slotPaintKeys[index]));
      if(peek)slot.style.setProperty('--peek-color',entryColor(peek));
      else slot.style.removeProperty('--peek-color');
      slot.setAttribute('aria-pressed',String(activeSlot===index));
      const accessible=entry ? side+' · '+label(entry.turn) : slotKeys[index] ? side+' · '+(slotLabels[index]?.goal||'已保留，来源尚未加载') : side+' · 空，可拖入圆点';
      const description=peek?(onlyPeek?'':accessible+' · ')+'只读预览 · '+label(peek.turn):accessible;
      slot.setAttribute('aria-label',description);slot.title=description;
      if(entry)visible.push({entry,origin:index===0?'left':'right'});
    }
    for(const button of describedSlots.keys())if(!descriptions.has(button)){
      describedSlots.delete(button);
      button.removeAttribute('aria-description');
    }
    for(const [button,text] of descriptions)if(describedSlots.get(button)!==text){
      describedSlots.set(button,text);
      button.setAttribute('aria-description',text);
    }
    const destination=byId('send-destination');
    const bound=Boolean(slotKeys[activeSlot]),boundEntry=slotEntries[activeSlot];
    if(bound){
      destination.style.setProperty('--recipient',entryColor(boundEntry,slotPaintKeys[activeSlot]));
      destination.dataset.slotSide=activeSlot?'右槽':'左槽';
    }else{
      destination.style.removeProperty('--recipient');
      delete destination.dataset.slotSide;
    }
    const located=entries.get(locatedSelected||chosen);
    if(located&&(previewOnly(located)||
      !slotKeys.some((id,index)=>id===located.turn.id&&(slotSources[index]||thread)===located.lane.threadId))){
      visible.unshift({entry:located,origin:'preview'});
    }
    if(!visible.length&&!slotLabels.some(Boolean)) {
      const last=visibleTurns.at(-1);
      const preview=entries.get(chosen)||entriesByThread.get(turnKey(thread,last?.id))?.[0]||pointIn(lanes[0],lanes[0]?.turns.at(-1));
      if(preview)visible.push({entry:preview,origin:'preview'});
    }
    const signature=JSON.stringify(visible.map(({entry,origin})=>[origin,entry.key,entry.turn,entry.lane.title,entryColor(entry),
      previewOnly(entry),entry.group&&[entry.group.title,entry.group.start,entry.group.origin,entry.group.after],entry.lane.before,
      entry.lane.plan.groups.filter(g=>g.origin===entry.turn.id).map(g=>[g.title,g.start]),entry.lane.turns.length,bookmark(entry),origin==='preview'&&[chosen,locatedSelected]]));
    const savedSignature=JSON.stringify([slotLabels,theme.matches]);
    if(signature+savedSignature!==cardSignature){
      cardSignature=signature+savedSignature;
      cards.replaceChildren(...visible.map(({entry,origin})=>cardElement(entry,origin)));
      for(const [index, saved] of slotLabels.entries()){
        if(!slotKeys[index]||slotEntries[index]||!saved)continue;
        const card=document.createElement('article');
        card.dataset.origin=index===0?'left':'right';
        card.style.setProperty('--dot-color',entryColor(null,slotPaintKeys[index]));
        const line=cardHeading(index===0?'左槽':'右槽',saved.projectTitle,saved.title,'上次保存的摘要');
        const head=document.createElement('h2');head.textContent=saved.goal||'来源回合尚未载入';
        card.append(line,head);
        if(saved.message){
          const link=document.createElement('button');link.type='button';link.className='quiet-button';link.textContent='定位原对话';
          link.addEventListener('click',()=>jumpToMessage(saved.message,slotSources[index],saved.title,slotProjects[index],saved.source,saved.openURL,slotKeys[index]));
          link.title=link.textContent;link.setAttribute('aria-label',link.title);link.prepend(icon('external'));
          const actions=document.createElement('div');actions.className='turn-tools';actions.append(link);
          card.append(actions);
        }
        cards.append(card);
      }
    }
    const receiving=bound?(activeSlot?'right':'left'):'';
    const focused=located?visible.find(row=>row.entry===located)?.origin:null;
    const reading=focused||receiving||'preview';
    for(const article of cards.children){
      const current=article.dataset.origin===receiving;
      article.toggleAttribute('data-recipient',current);
      if(current)article.setAttribute('aria-current','true');
      else article.removeAttribute('aria-current');
      article.toggleAttribute('data-reading',article.dataset.origin===reading);
    }
    if(cards.dataset.reading!==reading){
      cards.dataset.reading=reading;
      if(cards.clientWidth<600)showCard(reading);
    }
  }
  // After the two columns stack, show the round that was being inspected.
  // Vertical resizing alone must not reset a user's scroll through a long reply.
  let readerWidth=0;
  new ResizeObserver(()=>{
    const width=cards.clientWidth;
    if(width&&width!==readerWidth&&(width<600||readerWidth<600)&&cards.dataset.reading)
      showCard(cards.dataset.reading);
    readerWidth=width;
  }).observe(cards);
  function showCard(origin){
    const card=cards.querySelector('article[data-origin="'+origin+'"]');
    cards.scrollTop=0;
    if(card)cards.scrollTop=Math.max(0,card.getBoundingClientRect().top-cards.getBoundingClientRect().top-4);
  }
  for (const [index, slot] of slots.entries()) slot.addEventListener('click', () => {
    if(!slotKeys[index]&&peekAt(index)){showCard('preview');return;}
    activeSlot=index;
    markPoint(savedPoint(index));
    renderSlots();
    showCard(index===0?'left':'right');
    byId('map-description').textContent=viewHint;
    persistView();
    showDraft();
  });
  for (const [index,slot] of slots.entries())slot.addEventListener('pointerdown',event=>{
    const item=slotEntries[index]||peekAt(index);
    if(!item||hold||event.pointerType!=='mouse'||event.button!==0)return;
    beginPress(event,item,index);
  });
  function clearSlot(index,dragged=false){
    if(hold)return;
    if(peekAt(index)&&(!dragged||!slotKeys[index])){
      markPoint(savedPoint(activeSlot));
      renderSlots();
      byId('map-description').textContent=viewHint;
      slots[index].focus({preventScroll:true});
      return;
    }
    if(!slotKeys[index])return;
    const wasActive=index===activeSlot;
    const keyboard=document.activeElement===clearButtons[index];
    const other=1-index;
    slotKeys[index]=null;slotEntries[index]=null;slotLabels[index]=null;
    slotSources[index]=null;slotProjects[index]=null;slotPaintKeys[index]=null;
    if(wasActive&&slotKeys[other])activeSlot=other;
    markPoint(savedPoint(activeSlot));
    renderSlots();
    persistView();
    showDraft();
    if(keyboard)slots[activeSlot].focus({preventScroll:true});
    const message='已移出圆点。草稿已保留。';
    slotFeedback.textContent=message;
    byId('map-description').textContent=message;
    schedule();
  }
  for(const [index,button] of clearButtons.entries())button.addEventListener('click',()=>clearSlot(index));
  function place(key,index,event) {
    const entry=entries.get(key);
    if(!entry)return;
    if(previewOnly(entry)){
      select(entry,locatedSelected===entry.key,index);
      landDot(slots[index],event);
      slotFeedback.textContent=readOnlyHint;
      return;
    }
    const {lane,turn}=entry,other=1-index;
    if(slotKeys[other]===turn.id&&(slotSources[other]||thread)===lane.threadId){
      select(entry);
      landDot(slots[other],event);
      return;
    }
    slotKeys[index]=turn.id;
    markPoint(entry);
    slotEntries[index]=entry;
    slotLabels[index]={goal:label(turn),title:lane.title,projectTitle:lane.projectTitle,source:lane.source,openURL:lane.openURL,message:turn.user?.id||turn.anchor||turn.source?.message};
    slotSources[index]=lane.threadId;slotProjects[index]=lane.projectId;slotPaintKeys[index]=lane.paintKey;
    activeSlot=index;
    slotFeedback.textContent='';
    byId('map-description').textContent=viewHint;
    renderSlots();
    persistView();
    showDraft();
    showCard(index===0?'left':'right');
    landDot(slots[index],event);
    schedule();
  }
  function markPoint(entry,fromFind=false,previewIndex=null){
    peekSlot=previewIndex;
    locatedSelected=fromFind?entry.key:null;
    byId('map-located').hidden=!fromFind;
    const prior=entries.get(chosen);
    chosen=entry?.key||null;
    if(prior&&prior!==entry)prior.button.setAttribute('aria-pressed','false');
    if(entry)entry.button.setAttribute('aria-pressed','true');
    setTabStop(entry||currentEntry());
    panel.syncMap();
    schedule();
  }
  function select(entry,fromFind=false,previewIndex=null) {
    markPoint(entry,fromFind,previewIndex);
    byId('map-description').textContent=previewOnly(entry)?readOnlyHint:'拖进圆槽，或按 1、2 选择槽位。';
    renderSlots();
    const index=slotKeys.findIndex((id,i)=>id===entry.turn.id&&(slotSources[i]||thread)===entry.lane.threadId);
    showCard(previewOnly(entry)||index<0?'preview':index===0?'left':'right');
  }
  let tabStop=null;
  function setTabStop(entry){
    if(tabStop===entry)return;
    if(tabStop)tabStop.button.tabIndex=-1;
    tabStop=entry;
    if(entry)entry.button.tabIndex=0;
  }
  function describePoint(entry){
    const saved=bookmark(entry);
    const text=[entry.group?.title,label(entry.turn),saved?(saved.pending?'待跟进':'已收藏'):''].filter(Boolean).join(' · ');
    if(entry.description!==text){
      entry.button.setAttribute('aria-label',text);
      entry.description=text;
    }
  }
  function createPoint(key,turn) {
    const button=document.createElement('button');
    button.type='button';
    button.className='dot';
    button.tabIndex=-1;
    button.draggable=false;
    button.setAttribute('aria-pressed','false');
    const entry={key,turn,button,x:0};
    pointButtons.set(button,entry);
    button.addEventListener('focus',()=>{if(button.matches(':focus-visible'))showTip(entry);});
    button.addEventListener('blur',closeTip);
    button.addEventListener('click',event=>{
      if (event.detail && performance.now()<blockClickUntil) return;
      select(event.detail ? nearest(event.clientX,event.clientY) || entry : entry);
    });
    return entry;
  }
  const titles=new Map(),projectLabels=new Map(),endNotes=new Map(),captions=new Map();
  const panel=discussionPanel({settings,persist,label,register,canRegister,current:currentEntry,
    resolve:id=>lanes.find(lane=>lane.id===id),
    earlier:lane=>{
      if(restricted(lane.threadId)||lane.temporary&&!temporary?.track)return null;
      if(lane.threadId===thread)return byId('map-older').hidden?null:readOwnEarlier;
      return lane.before&&lane.source==='codex'&&!lane.readOnly?()=>readEarlier(lane):null;
    },
    rebuild:()=>{cardSignature='';rebuild();},
    jump:(id,turn)=>navigate(entries.get(turnKey(id,turn)))});

  function rebuild(force=false) {
    // Keep the painted and hit-tested routes fixed while an automatic update arrives.
    if(hold?.item){rebuildPending=true;return;}
    const oldFirst=visibleTurns[0]?.id;
    const priorX=entries.get(chosen)?.x;
    const includes=(project,id)=>scope.includes(project)&&(!selectedThreads?.[project]||selectedThreads[project].includes(id));
    const chosenChat=includes(projectId,thread);
    const showAnchor=chosenChat&&(!selectedThreads||anchorVerified);
    byId('map-peek-current').hidden=!thread||chosenChat||!!temporary||restricted(thread)||!ownTurns.length;
    byId('map-view').toggleAttribute('data-unselected-source',temporary?!temporary.track:!chosenChat);
    visibleTurns=showAnchor?ownTurns:[];
    const ownIds=locatedTurns.length?new Set(ownTurns.map(t=>t.id)):null;
    const earlier=locatedTurns.filter(turn=>!ownIds.has(turn.id));
    const segments=[{id:thread,title:threadTitle,threadId:thread,projectId,projectTitle,source:projectSource,
      gap:earlier.length&&earlier.length===locatedTurns.length?earlier.length:null,
      turns:showAnchor&&!temporary?(earlier.length?[...earlier,...ownTurns]:ownTurns):[]},
      ...related.map(lane=>({...lane,threadId:lane.id,projectId:lane.projectId||projectId,projectTitle:lane.projectTitle||projectTitle}))];
    if(temporary)segments.unshift({id:'temporary:'+thread,title:threadTitle,threadId:thread,projectId,projectTitle,
      source:projectSource,temporary:true,turns:temporary.turns});
    const groups=new Map();
    for(const lane of segments){
      if(lane.dispatch||lane.executionOnly||restricted(lane.threadId)||!lane.turns?.length)continue;
      if(!lane.temporary&&!includes(lane.projectId,lane.threadId))continue;
      const groupKey=lane.temporary?'temporary:'+thread:lane.projectId;
      const groupTitle=lane.temporary?'临时查看 · '+threadTitle:[lane.projectTitle,lane.source==='chatgpt'?'云端 · 只读':''].filter(Boolean).join(' · ');
      if(!groups.has(groupKey))groups.set(groupKey,{title:groupTitle,lanes:[],automatic:lane.temporary});
      groups.get(groupKey).lanes.push(lane);
    }
    for(const [id,group] of groups){
      const order=selectedThreads?.[id];
      if(order)group.lanes.sort((a,b)=>order.indexOf(a.threadId)-order.indexOf(b.threadId));
    }
    lanes=[];
    let y=10,assigned=false,heading;
    const projectOrder=[...new Set([...scope,...groups.keys()])].filter(id=>groups.has(id)&&!groups.get(id).automatic);
    for(const [id,group] of groups){
      if(!group.automatic)continue;
      groupLabel(id,group.title);
      for(const lane of group.lanes)appendLane(lane);
      y+=3;
    }
    for(const id of projectOrder){
      const group=groups.get(id);
      groupLabel(id,group.title);
      // Keep chats with the heading they belong to, even across pages.
      for(const [index,lane] of group.lanes.entries()){
        appendLane(lane);
        if(index===0)y+=3;
      }
    }
    function groupLabel(id,title){
      let label=projectLabels.get(id);
      if(!label){
        label=document.createElement('span');label.className='map-project-label';label.dataset.project=id;
        labels.append(label);projectLabels.set(id,label);
      }
      heading=label;
      label.dataset.y=y;
      const name=document.createElement('span');name.textContent=title||'当前项目';
      label.replaceChildren(icon('folder'),name);
      label.title=label.textContent;
      y+=35;
    }
    function appendLane(lane){
      lane.heading=heading;heading=null;
      lane.y=y;
      lane.paintKey=paintKey(lane.temporary?{...lane,id:lane.threadId}:lane);
      if(!lane.temporary&&(!Number.isSafeInteger(colorIds[lane.paintKey])||colorIds[lane.paintKey]<0)){colorIds[lane.paintKey]=allocation++;assigned=true;}
      lane.plan=discussion(lane.turns,rulesFor(settings,lane.threadId),lane.gap,topicMode(settings));
      lane.bottom=lane.y+lane.plan.depth*pitch;
      lanes.push(lane);
      y=lane.bottom+pitch;
    }
    for(const [id,label] of projectLabels)if(!groups.has(id)){label.remove();projectLabels.delete(id);}
    if(assigned)persist();
    const maxTurns=Math.max(0,...lanes.map(lane=>lane.turns.length));
    const seen=new Set(), seenLanes=new Set(),seenBands=new Set(),seenCaptions=new Set();
    const groupHits=lanes.reduce((n,lane)=>n+lane.turns.length,0)>480;
    entriesByThread.clear();
    for(const lane of lanes) {
      lane.offset=(Math.max(1,maxTurns)-Math.max(1,lane.turns.length))*spacing;
      seenLanes.add(lane.id);
      lane.captions=lane.plan.groups.map(group=>{
        const key=turnKey(lane.id,group.start);
        seenCaptions.add(key);
        let tag=captions.get(key);
        if(!tag){
          tag=document.createElement('button');tag.type='button';tag.className='topic-caption';
          tag.append(icon('map'),document.createElement('span'));
          tag.addEventListener('click',()=>panel.focus(lane.id,tag.dataset.first));
          labels.append(tag);captions.set(key,tag);
        }
        tag.dataset.first=lane.turns[group.from].id;
        tag.lastElementChild.textContent=group.title;
        tag.title='查看分支 · '+group.title+' · '+(group.to-group.from+1)+' 个回合';
        tag.setAttribute('aria-label',tag.title);
        return tag;
      });
      let title=titles.get(lane.id);
      if(!title){
        const removable=lane.id===lane.threadId;
        title=document.createElement(removable?'button':'span');
        title.className='lane-title';title.dataset.lane=lane.id;
        if(removable){
          title.type='button';title.dataset.removable='';
          title.setAttribute('aria-pressed','false');
          title.title='拖到移出区。按 ⌘ 多选，也可按 Delete 移出。';
        }
        titles.set(lane.id,title);labels.append(title);
      }
      title.dataset.project=lane.projectId;
      title.toggleAttribute('data-temporary',Boolean(lane.temporary));
      title.textContent=lane.title||'当前聊天';
      if(title.hasAttribute('data-removable'))title.title=title.textContent+' · 拖到移出区，按 ⌘ 多选或按 Delete 移出。';
      title.style.setProperty('--dot-color',color(lane.paintKey));title.dataset.projectPrefix='';
      let note=endNotes.get(lane.id);
      if(!note){
        note=document.createElement('span');
        note.className='lane-note';note.style.display='none';note.setAttribute('aria-hidden','true');
        labels.append(note);endNotes.set(lane.id,note);
      }
      // Invalidate a stale excerpt, but retain the previous frame until
      // draw() can switch the title, point and excerpt together.
      note.turn=null;
      let band=null;
      for(const [index,turn] of lane.turns.entries()){
        if(groupHits&&index%bandSize===0){
          const id=turnKey(lane.id,index);
          seenBands.add(id);
          const first=lead+lane.offset+spacing*index;
          band=beginBand(id,first,first+spacing*(Math.min(bandSize,lane.turns.length-index)-1),lane.y);
        }
        const key=turnKey(lane.id,turn.id),sourceKey=turnKey(lane.threadId,turn.id);
        seen.add(key);
        let entry=entries.get(key);
        if(!entry){entry=createPoint(key,turn);entries.set(key,entry);}
        if(entry.band!==band){
          entry.band=band;
          (band?.node||hits).append(entry.button);
        }
        const x=lead+lane.offset+spacing*index;
        if(entry.x!==x)entry.button.style.left=x+'px';
        const group=lane.plan.at.get(turn.id),row=lane.y+(group?.depth||0)*pitch;
        if(entry.y!==row)entry.button.style.top=row+'px';
        if(band)band.bottom=Math.max(band.bottom,row);
        if(group)entry.button.dataset.topic=group.title;
        else if(entry.group)delete entry.button.dataset.topic;
        entry.group=group;
        if(entry.lane?.projectId!==lane.projectId)entry.button.dataset.project=lane.projectId;
        if(entry.lane?.threadId!==lane.threadId)entry.button.dataset.thread=lane.threadId;
        if(!entry.lane)entry.button.dataset.turn=turn.id;
        entry.turn=turn;entry.lane=lane;entry.x=x;entry.y=row;
        entry.index=index;entry.record=sourceKey;entry.status=statusOf(turn.status).kind;
        if(!entriesByThread.has(sourceKey))entriesByThread.set(sourceKey,[]);
        entriesByThread.get(sourceKey).push(entry);
        const readOnly=previewOnly(entry),pressed=String(entry.key===chosen);
        if(entry.readOnly!==readOnly){
          entry.button.toggleAttribute('data-readonly',readOnly);
          entry.readOnly=readOnly;
        }
        if(entry.button.getAttribute('aria-pressed')!==pressed)entry.button.setAttribute('aria-pressed',pressed);
        describePoint(entry);
      }
    }
    for(const [key,entry] of entries)if(!seen.has(key)){entry.button.remove();entries.delete(key);}
    for(const [key,band] of bands)if(!seenBands.has(key)){band.node.remove();bands.delete(key);}
    for(const [key,tag] of captions)if(!seenCaptions.has(key)){tag.remove();captions.delete(key);}
    for(const [key,title] of titles)if(!seenLanes.has(key)){title.remove();titles.delete(key);}
    for(const [key,note] of endNotes)if(!seenLanes.has(key)){note.remove();endNotes.delete(key);}
    setTabStop(currentEntry());showBand(tabStop);
    // Fit the actual routes, excluding the scroll margin beyond the last dot.
    height=(lanes.at(-1)?.bottom||0)+24;
    width=lead+42+Math.max(0,maxTurns-1)*spacing;
    const counts=byId('map-counts');
    counts.textContent=lanes.length?new Set(lanes.map(lane=>lane.threadId)).size+' 条聊天  ·  '+entries.size+' 个回合':'';
    panel.update(lanes);
    byId('map-empty').hidden=Boolean(lanes.length);
    cards.toggleAttribute('data-empty-map',!lanes.length);
    byId('map-zoom').hidden=extent.hidden=!lanes.length;
    const currentX=entries.get(chosen)?.x;
    if(priorX!=null&&currentX!=null&&priorX!==currentX&&!viewPosition&&viewport.clientWidth){
      viewPosition={x:viewport.scrollLeft+(currentX-priorX)*zoom,y:viewport.scrollTop};
    }else if(oldFirst&&priorX==null) {
      const index=ownTurns.findIndex(turn=>turn.id===oldFirst);
      if(index>0)viewPosition={x:viewport.scrollLeft+index*spacing*zoom,y:viewport.scrollTop};
    }
    byId('map-description').textContent=previewOnly(entries.get(chosen))?readOnlyHint:temporary?'临时查看 · 槽位和发送目标保持原样。':!scope.length&&!lanes.length?'未选择聊天。':lanes.length ? viewHint : '还没有可显示的已保存回合。';
    renderSlots();
    zoomLayout();
    if(viewport.clientWidth) {
      if(viewPosition){
        // The first response often contains only one line. Keep a position
        // clamped by the short canvas until the selected projects arrive.
        const top=restoredTop(viewPosition);
        viewport.scrollLeft=viewPosition.x;
        viewport.scrollTop=top;
        if(Math.abs(viewport.scrollLeft-viewPosition.x)<=1&&Math.abs(viewport.scrollTop-top)<=1)
          viewPosition=undefined;
      }else if(!initializedLocation && ownTurns.length)viewport.scrollLeft=Math.max(0,(lead+spacing*(ownTurns.length-1))*zoom-viewport.clientWidth*.74);
      if(ownTurns.length)initializedLocation=true;
    }
  }
  function setTurns(turns,nextVersion,force=false,title='') {
    if(version===nextVersion && !force)return;
    version=nextVersion;ownTurns=turns;threadTitle=title;
    if(temporary?.track)temporary.turns=turns;
    rebuild(force);
  }
  function setScope(ids,threads){
    if(JSON.stringify([ids,threads])===JSON.stringify([scope,selectedThreads]))return;
    scope=[...ids];selectedThreads=threads;
    closeTip();
    rebuild();
  }
  function setRelated(data) {
    anchorVerified=data?.anchorIncluded===true;
    related=(data?.lanes||[]).filter(lane=>lane.id!==thread&&!lane.dispatch&&!lane.executionOnly);
    rebuild();
  }
  function refreshRestrictions(){
    if(restricted(thread))panel.setChat(null);
    if(lanes.some(lane=>restricted(lane.threadId)))rebuild();
    else renderSlots();
  }
  function setThread(id,project={}) {
    if (thread===id){
      if(id&&project.id){
        projectId=project.id;projectTitle=project.title||'';projectSource=project.source||'';
      }
      return;
    }
    persistView();
    finishHold();
    temporary=null;temporaryBar.hidden=true;
    thread=id;anchorVerified=false;manualPosition=false;projectId=project.id||'';projectTitle=project.title||'';projectSource=project.source||'';
    version=undefined;
    visibleTurns=[];ownTurns=[];locatedTurns=[];locatedSelected=null;related=[];lanes=[];
    slotFeedback.textContent='';
    byId('map-located').hidden=true;
    panel.reset();captions.clear();
    hits.replaceChildren();labels.replaceChildren();
    entries.clear();entriesByThread.clear();bands.clear();titles.clear();projectLabels.clear();endNotes.clear();
    chosen=null;peekSlot=null;tabStop=null;
    width=620;
    initializedLocation=false;
    const prior=settings.map[id] || {};
    slotEntries=[null,null];
    slotLabels=Array.isArray(prior.slotLabels)?[...prior.slotLabels]:[null,null];
    slotKeys=Array.isArray(prior.slots) ? [...prior.slots] : [null,null];
    slotSources=Array.isArray(prior.slotSources) ? [...prior.slotSources] : [null,null];
    slotProjects=Array.isArray(prior.slotProjects) ? [...prior.slotProjects] : [null,null];
    slotPaintKeys=Array.isArray(prior.slotPaintKeys) ? [...prior.slotPaintKeys] : [null,null];
    activeSlot=prior.activeSlot===1 ? 1 : 0;
    zoom=Number.isFinite(prior.zoom) ? Math.max(.1,Math.min(2,prior.zoom)) : 1;
    viewPosition=readView(prior);
    renderSlots();
    closeTip();
  }
  function nearest(x,y,radius=Math.min(15,30*zoom)) {
    const region=viewport.getBoundingClientRect();
    if(x<region.left || x>region.right || y<region.top || y>region.bottom || !lanes.length)return null;
    const box=world.getBoundingClientRect();
    const worldY=(y-box.top)/zoom,worldX=(x-box.left)/zoom;
    let best=null,distance=radius/zoom;
    for(const lane of lanes){
      if(worldY<lane.y-distance||worldY>lane.bottom+distance)continue;
      const index=Math.round((worldX-lead-lane.offset)/spacing);
      const entry=pointIn(lane,lane.turns[index]);
      if(!entry)continue;
      const next=Math.hypot(entry.x-worldX,entry.y-worldY);
      if(next<distance){best=entry;distance=next;}
    }
    return best;
  }
  function pressedPoint(event){
    // The hit buttons overlap at deep zoom. Resolve the closest painted centre
    // first, then use the DOM hit as a fallback for fractional WebKit bounds.
    if(event.target.closest('.topic-caption'))return null;
    const button=event.target.closest('.dot');
    const title=event.target.closest('.lane-title');
    const radius=title?Math.min(8,zoom*5.7+1):undefined;
    return nearest(event.clientX,event.clientY,radius)||pointButtons.get(button);
  }
  viewport.addEventListener('scroll',()=>{closeTip();schedule();},{passive:true});
  viewport.addEventListener('pointerleave',closeTip);
  viewport.addEventListener('pointermove',event=>{if(event.pointerType==='mouse'&&!hold)showTip(pressedPoint(event));});
  for(const node of [viewport,...slots]){
    for(const type of ['dragstart','selectstart'])node.addEventListener(type,event=>event.preventDefault(),true);
  }
  const spaceKey=event=>event.code==='Space'||event.key===' ';
  window.addEventListener('keydown',event=>{
    if(!spaceKey(event)||event.altKey||event.metaKey||event.ctrlKey||event.isComposing||
      !viewport.clientWidth||document.querySelector('dialog[open]'))return;
    const target=event.target instanceof Element?event.target:document.activeElement;
    if(target?.closest('input,textarea,select,[contenteditable],a,summary')||
      (target?.closest('button')&&!viewport.contains(target)&&!viewport.matches(':hover')))return;
    event.preventDefault();
    viewport.dataset.spacePan='';
  },true);
  window.addEventListener('keyup',event=>{
    if(spaceKey(event))delete viewport.dataset.spacePan;
  },true);
  viewport.addEventListener('wheel',event=>{
    if(hold){event.preventDefault();return;}
    if(event.ctrlKey || event.metaKey || event.altKey || !event.deltaY || !lanes.length || !event.cancelable)return;
    event.preventDefault();
    const next=Math.max(.1,Math.min(2,zoom*Math.exp(-event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?viewport.clientHeight:1)*.0018)));
    if(next===zoom)return;
    const rect=viewport.getBoundingClientRect();
    const x=event.clientX-rect.left-viewport.clientLeft,y=event.clientY-rect.top-viewport.clientTop;
    zoomAt(next,x,y);
    requestAnimationFrame(()=>showTip(nearest(event.clientX,event.clientY)));
  },{passive:false});
  viewport.addEventListener('click',event=>{
    if (event.target.closest('.dot,.lane-title,.topic-caption') || !event.detail || performance.now()<blockClickUntil) return;
    const entry=nearest(event.clientX,event.clientY);
    if(entry)select(entry);
  });
  function navigate(entry,{focus=true}={}){
    if(!entry||hold||!viewport.clientWidth)return false;
    viewPosition=undefined;manualPosition=true;
    showBand(entry);
    select(entry);
    const left=entry.x*zoom+nameInset-viewport.scrollLeft,top=entry.y*zoom+verticalInset-viewport.scrollTop;
    if(left<20||left>viewport.clientWidth-20)viewport.scrollLeft=Math.max(0,entry.x*zoom+nameInset-viewport.clientWidth/2);
    if(top<32||top>viewport.clientHeight-14)viewport.scrollTop=Math.max(0,entry.y*zoom-viewport.clientHeight/2);
    if(focus)entry.button.focus({preventScroll:true});
    persistView();
    return true;
  }
  function findEntry(row){
    if(row.lane){
      const item=entries.get(turnKey(row.lane,row.turn));
      if(item?.lane.threadId===row.thread)return item;
    }
    return entriesByThread.get(turnKey(row.thread,row.turn))?.[0];
  }
  viewport.addEventListener('keydown',event=>{
    if(event.key==='Escape'){finishHold();closeTip();}
    if(hold||event.altKey||event.ctrlKey||event.metaKey||event.isComposing||event.target.closest('.lane-title,.topic-caption'))return;
    if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End'].includes(event.key)){
      const here=pointButtons.get(event.target)||currentEntry();
      if(!here)return;
      event.preventDefault();
      let lane=here.lane,index=here.index;
      if(event.key==='ArrowUp'||event.key==='ArrowDown'){
        const step=event.key==='ArrowUp'?-1:1;
        const topic=step<0?here.group?.parent:lane.plan.groups.find(g=>g.parent===here.index)?.from;
        if(topic>=0){navigate(pointIn(lane,lane.turns[topic]));return;}
        let line=lanes.indexOf(lane);
        do{line+=step;}while(lanes[line]&&!lanes[line].turns.length);
        if(!lanes[line])return;
        lane=lanes[line];
        index=Math.max(0,lane.turns.length-here.lane.turns.length+here.index);
      }else if(event.key==='Home')index=0;
      else if(event.key==='End')index=lane.turns.length-1;
      else index+=event.key==='ArrowLeft'?-1:1;
      navigate(pointIn(lane,lane.turns[index]));
      return;
    }
    if(!['1','2'].includes(event.key)||event.repeat)return;
    const target=pointButtons.get(event.target)||entries.get(chosen);
    if(!target)return;
    event.preventDefault();
    closeTip();
    place(target.key,Number(event.key)-1);
  });
  function beginPress(event,item,sourceSlot){
    closeTip();
    viewPosition=undefined;
    event.preventDefault();
    const capture=sourceSlot==null?viewport:slots[sourceSlot];
    hold={id:event.pointerId,x:event.clientX,y:event.clientY,left:viewport.scrollLeft,top:viewport.scrollTop,
      item,sourceSlot,capture,preview:previewOnly(item),panButton:event.button===1?4:1};
    if(item){
      const paint=entryColor(item);
      document.documentElement.dataset.dotPress='';
      byId('slots').style.setProperty('--carry-color',paint);
      hold.ghost=liftDot(event,paint);
      if(sourceSlot!=null)slots[sourceSlot].setAttribute('data-lifted','');
      schedule();
    }else viewport.dataset.panning='';
    // Capture on a stable element before the pointer leaves a small dot.
    try{capture.setPointerCapture(event.pointerId);}catch{}
  }
  function finishHold() {
    if (!hold)return;
    const previous=hold;
    hold=null;
    previewRemove(previous);
    if(previous.capture.hasPointerCapture(previous.id))previous.capture.releasePointerCapture(previous.id);
    if(rebuildPending){rebuildPending=false;rebuild();}
  }
  function previewRemove(previous) {
    if(previous.ghost){
      previous.ghost.remove();
      byId('slots').style.removeProperty('--carry-color');
      if(previous.sourceSlot!=null)slots[previous.sourceSlot].removeAttribute('data-lifted');
      if(previous.moved)blockClickUntil=performance.now()+80;
      schedule();
    }
    delete viewport.dataset.panning;
    delete document.documentElement.dataset.dotPress;
    delete document.documentElement.dataset.dotDrag;
    slots.forEach(slot=>{slot.removeAttribute('data-drop');slot.removeAttribute('data-preview');});
  }
  viewport.addEventListener('pointerdown',event=>{
    if(event.pointerType!=='mouse'||hold||!lanes.length||event.ctrlKey||event.metaKey||![0,1].includes(event.button))return;
    const pan=event.button===1||viewport.hasAttribute('data-space-pan');
    const item=pan?null:pressedPoint(event);
    if(!pan&&!item){
      if(!event.target.closest('.lane-title,.topic-caption'))event.preventDefault();
      return;
    }
    event.stopPropagation();
    beginPress(event,item);
  },{capture:true,passive:false});
  window.addEventListener('pointermove',event=>{
    if(!hold||event.pointerId!==hold.id)return;
    const dx=event.clientX-hold.x,dy=event.clientY-hold.y;
    if(!hold.item){
      if(!(event.buttons&hold.panButton)){finishHold();return;}
      if(!hold.moved&&Math.hypot(dx,dy)<3)return;
      hold.moved=true;
      viewPosition=undefined;manualPosition=true;
      viewport.scrollLeft=hold.left-dx;viewport.scrollTop=hold.top-dy;
      return;
    }
    // A captured WebKit drag may temporarily lack the hardware button mask.
    // Pointer up, cancellation, lost capture and blur all release this grip.
    if(!(event.buttons&1)&&!hold.capture.hasPointerCapture(hold.id)){finishHold();return;}
    event.preventDefault();
    followDot(hold.ghost,event);
    if(!hold.moved){
      if(Math.hypot(dx,dy)<4)return;
      hold.moved=true;
      document.documentElement.dataset.dotDrag=hold.preview?'preview':'';
    }
    const selected=dotTarget(slots,event);
    slots.forEach((slot,index)=>{
      slot.toggleAttribute('data-drop',index===selected);
      slot.toggleAttribute('data-preview',index===selected&&hold.preview);
    });
  },{capture:true,passive:false});
  window.addEventListener('pointerup',event=>{
    if(!hold||event.pointerId!==hold.id)return;
    const drag=hold.item&&(hold.moved||Math.hypot(event.clientX-hold.x,event.clientY-hold.y)>=4);
    const index=drag ? dotTarget(slots,event) : -1;
    const id=hold.item?.key;
    const pan=!hold.item,panned=pan&&hold.moved,preview=hold.preview;
    const from=hold.sourceSlot,box=viewport.getBoundingClientRect();
    const onMap=drag&&event.clientX>=box.left&&event.clientX<=box.right&&
      event.clientY>=box.top&&event.clientY<=box.bottom;
    finishHold();
    if(from==null||drag)blockClickUntil=performance.now()+80;
    if(pan){if(panned)persistView();return;}
    const entry=entries.get(id);
    if(from==null){
      if(!entry||!viewport.clientWidth)return;
      if(!drag){
        showBand(entry);
        entry.button.focus({preventScroll:true});
        select(entry);
      }else if(index>=0){
        if(preview||previewOnly(entry)){
          select(entry,false,index);
          landDot(slots[index],event);
        }else place(id,index,event);
      }
      return;
    }
    if(from!=null&&onMap)clearSlot(from,true);
    else if(index>=0&&index!==from&&entry&&preview&&!slotKeys[from])place(id,index,event);
    else if(index>=0&&index!==from&&!slotKeys[index]&&entry&&!preview&&!previewOnly(entry)){
      clearSlot(from,true);
      place(id,index,event);
    }
  },true);
  for(const name of ['pointercancel','lostpointercapture'])window.addEventListener(name,event=>{if(hold?.id===event.pointerId)finishHold();},true);
  window.addEventListener('blur',()=>{delete viewport.dataset.spacePan;finishHold();closeTip();});
  window.addEventListener('keydown',event=>{if(event.key==='Escape'&&hold){event.preventDefault();finishHold();}},true);
  window.addEventListener('click',event=>{if(event.detail&&performance.now()<blockClickUntil){event.preventDefault();event.stopImmediatePropagation();}},true);
  for(const name of ['mousedown','auxclick'])viewport.addEventListener(name,event=>{if(event.button===1)event.preventDefault();});
  new ResizeObserver(zoomLayout).observe(viewport);
  theme.addEventListener('change',()=>{
    closeTip();
    renderSlots();
    schedule();
  });
  function watchResolution(){
    matchMedia('(resolution: '+(window.devicePixelRatio||1)+'dppx)').addEventListener('change',()=>{
      schedule();
      watchResolution();
    },{once:true});
  }
  watchResolution();
  function setLocated(turns){
    const preserved=locatedTurns.filter(turn=>slotKeys.some((id,index)=>id===turn.id&&(slotSources[index]||thread)===thread));
    locatedTurns=[...new Map([...preserved,...turns].map(turn=>[turn.id,turn])).values()];
    rebuild();
  }
  function focusTurn(id,{transient=false}={}){
    const entry=(entriesByThread.get(turnKey(thread,id))||[]).find(item=>Boolean(item.lane.temporary)===transient);
    if(!entry)return false;
    viewPosition=undefined;
    showBand(entry);
    select(entry,true);
    viewport.scrollLeft=Math.max(0,entry.x*zoom+nameInset-viewport.clientWidth/2);
    viewport.scrollTop=Math.max(0,entry.y*zoom-viewport.clientHeight/2);
    entry.button.focus({preventScroll:true});
    return true;
  }
  function viewTemporary(turns,id,{track=false}={}){
    if(restricted(thread)||!turns.some(turn=>turn.id===id))return false;
    const previous=temporary?.previous||{zoom,x:viewport.scrollLeft,y:viewport.scrollTop,rowPitch:pitch,
      ...viewPosition,manualPosition,chosen,locatedSelected};
    temporary={turns,previous,track};
    temporaryBar.hidden=false;
    zoom=Math.max(.75,zoom);
    rebuild();
    return focusTurn(id,{transient:true});
  }
  function closeTemporary({focus=false}={}){
    if(!temporary)return false;
    const {previous}=temporary;
    temporary=null;temporaryBar.hidden=true;
    ({zoom,manualPosition,chosen,locatedSelected}=previous);
    byId('map-located').hidden=!locatedSelected;
    viewPosition={x:previous.x,y:previous.y,rowPitch:previous.rowPitch};
    rebuild();
    if(focus)viewport.focus({preventScroll:true});
    return true;
  }
  byId('map-peek-current').addEventListener('click',()=>{
    if(!temporary&&ownTurns.length)viewTemporary(ownTurns,ownTurns.at(-1).id,{track:true});
  });
  byId('map-temporary-close').addEventListener('click',()=>closeTemporary({focus:true}));
  viewport.addEventListener('keydown',event=>{
    if(event.key==='Escape'&&closeTemporary({focus:true}))event.preventDefault();
  });
  function showLane(id){
    const lane=lanes.find(item=>item.id===id);
    if(!lane)return false;
    viewPosition=undefined;
    const last=pointIn(lane,lane.turns.at(-1));
    if(last){
      viewport.scrollLeft=Math.max(0,last.x*zoom+nameInset-viewport.clientWidth*.75);
      select(last);
    }
    viewport.scrollTop=Math.max(0,(last?.y??lane.y)*zoom+verticalInset-viewport.clientHeight*.5);
    persistView();
    return true;
  }
  function laneInView(id){
    const lane=lanes.find(item=>item.id===id);
    if(!lane||!viewport.clientWidth)return false;
    const first=(lead+lane.offset)*zoom+nameInset-viewport.scrollLeft, step=spacing*zoom;
    for(let i=Math.max(0,Math.ceil((5-first)/step));i<lane.turns.length&&first+i*step<=viewport.clientWidth-5;i++){
      const y=pointIn(lane,lane.turns[i]).y*zoom+verticalInset-viewport.scrollTop;
      if(y>=5&&y<=viewport.clientHeight-5)return true;
    }
    return false;
  }
  const appearance=byId('map-appearance');
  function syncAppearance(){
    for(const key of Object.keys(look))byId('map-'+key).checked=look[key];
    viewport.toggleAttribute('data-no-grid',!look.grid);
    labels.toggleAttribute('data-no-notes',!look.notes);
    labels.toggleAttribute('data-compact',look.compact);
  }
  function applyAppearance(next){
    if(hold){syncAppearance();return;}
    const wasCompact=look.compact;
    Object.assign(look,next);
    syncAppearance();
    if(!look.compact&&look.notes&&look.grid)delete settings.mapAppearance;
    else settings.mapAppearance={...look};
    if(wasCompact!==look.compact){
      // Preserve the closest visible row, without selecting it or changing slots.
      const mid=(viewport.scrollTop-verticalInset+viewport.clientHeight/2)/zoom;
      let pinned=null;
      if(!viewPosition)for(const lane of lanes){
        const depth=Math.min(lane.plan.depth,Math.max(0,Math.round((mid-lane.y)/pitch)));
        const y=lane.y+depth*pitch;
        if(!pinned||Math.abs(y-mid)<Math.abs(pinned.y-mid))pinned={id:lane.id,y,depth};
      }
      const offset=pinned?pinned.y*zoom+verticalInset-viewport.scrollTop:0;
      pitch=look.compact?30:38;
      rebuild();
      const same=pinned&&lanes.find(row=>row.id===pinned.id);
      // WebKit truncates fractional scrollTop. Round both ways so repeated
      // density changes cannot crawl a pixel up the map on every cycle.
      if(same)viewport.scrollTop=Math.max(0,Math.round((same.y+pinned.depth*pitch)*zoom+verticalInset-offset));
      if(thread)persistView();else persist();
    }else persist();
    schedule();
  }
  syncAppearance();
  for(const key of Object.keys(look)){
    byId('map-'+key).addEventListener('change',event=>applyAppearance({[key]:event.target.checked}));
  }
  byId('map-look-default').addEventListener('click',()=>applyAppearance({compact:false,grid:true,notes:true}));
  document.addEventListener('pointerdown',event=>{
    if(appearance.open&&!appearance.contains(event.target))appearance.open=false;
  },true);
  document.addEventListener('focusin',event=>{
    if(appearance.open&&!appearance.contains(event.target))appearance.open=false;
  });
  appearance.addEventListener('keydown',event=>{
    if(event.key!=='Escape')return;
    event.preventDefault();event.stopPropagation();
    appearance.open=false;
    appearance.querySelector('summary').focus({preventScroll:true});
  });
  function manualSources(){
    const source=related.filter(lane=>lane.source==='codex'&&!restricted(lane.id)&&scope.includes(lane.projectId||projectId)&&
      (!selectedThreads?.[lane.projectId]||selectedThreads[lane.projectId].includes(lane.id)));
    return source.map(lane=>({id:lane.id,title:lane.title,project:lane.projectId||projectId}));
  }
  function laneSelection(){
    return lanes.filter(lane=>lane.id===lane.threadId&&!lane.temporary).map(({projectId,threadId})=>({project:projectId,id:threadId}));
  }
  return {setThread,setTurns,setScope,setRelated,refreshRestrictions,showLane,laneInView,viewTemporary,closeTemporary,
    updateChatTopics:panel.setChat,openChatTopic:panel.openChatTurn,
    overview,focusedRecord:()=>rowFor(pointButtons.get(document.activeElement)||currentEntry()),
    focusRecord:row=>navigate(findEntry(row),{focus:false}),hasRecord:row=>Boolean(findEntry(row)),
    refreshBookmark:key=>{
      for(const entry of entriesByThread.get(key)||[])describePoint(entry);
      renderSlots();closeTip();schedule();
    },
    draftLocation:()=>slotKeys[activeSlot]?{...slotLabels[activeSlot],root:thread,thread:slotSources[activeSlot]||thread,
      project:slotProjects[activeSlot]||projectId,turn:slotKeys[activeSlot]}:null,
    draftSlot:row=>slotKeys.findIndex((id,i)=>id===row.turn&&(slotSources[i]||thread)===row.thread),
    freeSlot:row=>{const entry=findEntry(row);return entry&&!previewOnly(entry)?slotKeys.indexOf(null):-1;},
    putDraft:(row,index)=>{
      const entry=findEntry(row);
      if(hold||!entry||previewOnly(entry)||slotKeys[index])return false;
      place(entry.key,index);return true;
    },
    referenceAnchors:()=>slotKeys.flatMap((id,index)=>{
      if(!id)return [];
      const entry=savedPoint(index)||slotEntries[index],saved=slotLabels[index];
      const source=entry?.lane?.threadId||slotSources[index]||thread;
      return [{turn:id,thread:source,readOnly:restricted(source)||previewOnly(entry)||saved?.source==='chatgpt',
        source:entry?.lane?.source||saved?.source,title:entry?.lane?.title||saved?.title,
        projectTitle:entry?.lane?.projectTitle||saved?.projectTitle,slot:index===0?'左槽':'右槽'}];
    }),
    hasManualPosition:()=>manualPosition,hasLane:id=>lanes.some(lane=>lane.id===id),laneSelection,manualSources,showMapTop:()=>{viewPosition=undefined;viewport.scrollTop=0;},setLocated,focusTurn,draftPoint:()=>slotKeys[activeSlot],draftTarget:()=>{
    const id=slotKeys[activeSlot],entry=savedPoint(activeSlot)||slotEntries[activeSlot],saved=slotLabels[activeSlot];
    return id ? {id,thread:entry?.lane?.threadId||slotSources[activeSlot]||thread,project:entry?.lane?.projectId||slotProjects[activeSlot]||projectId,title:entry?.lane?.title||saved?.title,projectTitle:entry?.lane?.projectTitle||saved?.projectTitle,source:entry?.lane?.source||saved?.source,readOnly:restricted(entry?.lane?.threadId||slotSources[activeSlot]||thread)||previewOnly(entry)||saved?.source==='chatgpt'} : null;
  }};
}
