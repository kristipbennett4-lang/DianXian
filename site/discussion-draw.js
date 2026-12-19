// The canvas and the accessible hit targets share one entry per real turn.
// The lower track carries the selected topic, the faint guide the paused question.
export function traceDiscussion(pen,lane,{start,step,y,row,snap,first,last}){
  const x=i=>start+i*step;
  const groupAt=i=>lane.plan.at.get(lane.turns[i]?.id);
  const level=i=>snap(y+(groupAt(i)?.depth||0)*row);
  const line=(x0,y0,x1,y1)=>{
    pen.beginPath();pen.moveTo(x0,y0);
    if(y0===y1)pen.lineTo(x1,y1);
    else pen.bezierCurveTo(x0+(x1-x0)*.49,y0,x1-(x1-x0)*.49,y1,x1,y1);
    pen.stroke();
  };
  const alpha=pen.globalAlpha;
  // Count no return until the next real main turn. Keep the paused part
  // distinguishable, including when the discussion is still on the branch.
  let root=-1;
  for(const group of lane.plan.groups){
    if(group.parent>=0&&level(group.parent)===y)root=group.parent;
    if(root<0||group.after==null&&group.to<lane.turns.length-1)continue;
    const until=group.after??group.to;
    if(until>=first&&root<=last){
      pen.setLineDash([2,5]);pen.globalAlpha=alpha*.50;
      line(x(root),y,x(until),y);
      pen.setLineDash([]);pen.globalAlpha=alpha;
    }
    root=-1;
  }
  for(const group of lane.plan.groups){
    if(group.parent<0||group.parent>last||group.from<first)continue;
    const from=x(group.parent),to=x(group.from),target=level(group.from);
    if(group.from===group.parent+1)line(from,level(group.parent),to,target);
    else{
      // A later choice may refer to an earlier question. Leave the trunk
      // at that exact question, without passing through any intervening dots.
      pen.beginPath();pen.moveTo(from,level(group.parent));
      pen.bezierCurveTo(from+step*.32,level(group.parent),from+step*.32,target,from+step*.85,target);
      pen.lineTo(to,target);pen.stroke();
    }
  }
  for(let i=Math.max(first,1);i<=last;i++){
    if(groupAt(i)?.from===i)continue;
    if(lane.gap===i)pen.setLineDash([1,6]);
    line(x(i-1),level(i-1),x(i),level(i));
    if(lane.gap===i)pen.setLineDash([]);
  }
}

export function positionCaptions(lane,{left,start,step,viewWidth,smallName,paint,pitch,zoom,active,showNames}){
  if(!lane.captions?.length)return;
  const taken=new Map();
  for(const [i,tag] of lane.captions.entries()){
    const group=lane.plan.groups[i],parent=lane.turns[group.parent];
    const begin=start+step*group.from,end=start+step*group.to;
    const prev=taken.get(group.depth)??(smallName?13:26);
    const origin=parent?start+step*group.parent:begin;
    const margin=smallName?10:16;
    const room=Math.min(origin-margin,viewWidth-margin)-prev;
    // Never cover a turn or an incoming bend. A clipped name is still
    // available from the selected point, navigation, and the outline.
    const tail=end+step+margin;
    const after=room<57&&group.to===lane.turns.length-1&&viewWidth-tail>74;
    tag.hidden=!showNames||end<0||begin>viewWidth||room<57&&!after;
    if(tag.hidden)continue;
    const w=Math.floor(Math.min(200,after?viewWidth-tail-6:room));
    tag.style.maxWidth=w+'px';
    tag.style.left=Math.round(left+(after?tail:prev))+'px';
    tag.style.top=Math.round((lane.y+group.depth*pitch)*zoom)+'px';
    tag.style.setProperty('--dot-color',paint);
    tag.toggleAttribute('data-current',active?.group===group);
    taken.set(group.depth,end+step+margin);
  }
}
