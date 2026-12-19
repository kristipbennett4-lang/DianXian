// A stage can be used by multiple deliverables. Put diamonds on the main
// route in adoption order. A diamond is always a link, never another stage.
export function projectLayout(board,hidden=[]){
  const rows=new Map(), byId=new Map(),points=[],merges=[],routes=[];
  const omitted=new Set(hidden);
  board.routes.forEach((r,i)=>rows.set(r.id,{...r,color:i,items:[],tip:0}));
  const parent=new Map(board.points.map(p=>[p.id,p.route]));
  for(const r of rows.values()){
    const prior=rows.get(parent.get(r.parent));
    r.hidden=Boolean(prior?.hidden||r.id!=='main'&&omitted.has(r.id));
    r.row=routes.length;
    if(!r.hidden)routes.push(r);
  }
  let previousJoin=-1;
  const events=[...board.points,...board.merges].sort((a,b)=>a.seq-b.seq);
  for(const event of events){
    if(event.from){
      const from=byId.get(event.from),target=byId.get(event.to),main=routes[0];
      if(!from||!target)continue;
      const col=Math.max(main.tip,from.col,from.lane.tip)+1;
      const entry={...event,col,row:0,source:from,target,lane:from.lane};
      merges.push(entry);main.tip=previousJoin=col;
      from.lane.tip=Math.max(from.lane.tip,col);
      continue;
    }
    const r=rows.get(event.route);
    if(!r)continue;
    const last=r.items.at(-1),origin=last||byId.get(r.parent);
    const col=last?Math.max(r.tip+1,previousJoin+1):origin?origin.col+1:0;
    const p={...event,col,row:r.row,lane:r,origin};
    r.items.push(p);byId.set(p.id,p);
    if(!r.hidden)points.push(p);
    r.tip=col;
  }
  for(const r of rows.values())if(r.hidden)for(const p of r.items)byId.delete(p.id);
  // Collapsing a sibling must never shift later main milestones in time.
  return {points,byId,merges,routes,columns:Math.max(0,...Array.from(rows.values(),r=>r.tip))};
}
export const statuses={open:'进行中',waiting:'等我确认',blocked:'遇到阻碍',done:'已完成',
  analysing:'分析中',analysed:'分析已回',pending:'排队中',queued:'排队中',running:'处理中',starting:'准备中',await:'等回复',scheduled:'待发送',unread:'新回复',failed:'未取得回复',interrupted:'已中断'};
export const working=j=>['queued','starting','running','waiting'].includes(j?.status);
export function statusFor(p,last,seen){
  if(last?.thought?.analysis&&working(last))return 'analysed';
  if(last?.mode==='joint'&&last?.status==='running')return 'analysing';
  if(last?.mode==='followup'&&last.status==='waiting')return 'scheduled';
  if(last?.controller?.queued)return 'queued';
  if(working(last))return last.status==='waiting'?'await':last.status;
  if(p.status==='done')return 'done';
  if(last&&seen!==last.id){
    if(last.status==='complete')return 'unread';
    if(['failed','interrupted'].includes(last.status))return last.status;
  }
  return p.status;
}
export function effectOf(mode,slots,selected){
  const [l,r]=slots;
  if(l&&r&&l!==r){
    if(mode==='left')return {mode:'reference',point:l,peer:r};
    if(mode==='right')return {mode:'reference',point:r,peer:l};
    if(mode==='both')return {mode:'collaborate',point:l,peer:r};
    if(mode==='wait'&&slots.includes(selected))return {mode:'wait',point:selected,peer:selected===l?r:l};
  }
  return {mode:'single',point:selected};
}
// Only unambiguous requests at the start of a sentence can change routing.
// Always show the exact targets before confirming a multi-point operation.
export function routingHint(value){
  const s=String(value||'').trim().replace(/^(?:(?:请你?|麻烦|现在|帮我|让|把|先|咱们|我们|就|可以|[，, ])+)/u,'');
  if(!s||/^(?:别|不要|先别|不是|假如|例|如果|比如|“|「)|什么意思|是不是|能否|要不要|还是|或者|[?？]/u.test(s))return '';
  const left='(?:左边?|左侧|左槽|第一个点|左边的点|左边那个点|1号点)';
  const right='(?:右边?|右侧|右槽|第二个点|右边的点|右边那个点|2号点)';
  const route=(a,b)=>new RegExp('^'+a+'(?:的?点)?(?:先|去|来|直接|也)?(?:参考|借鉴|照着|借用|用一下)(?:一下)?'+b,'u').test(s);
  if(route(left,right))return 'left';
  if(route(right,left))return 'right';
  if(/^(?:两个点?|两边|两点|左右(?:两边|两个点)?|这两个点?|双方)(?:一起|互相|共同|相互)?(?:协作|配合|合作|对齐|讨论)/u.test(s))return 'both';
  return '';
}
