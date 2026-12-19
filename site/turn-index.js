// A fork can inherit the parent's turn identifiers. Always include the thread.
export const recordKey=(thread,turn)=>JSON.stringify([thread,turn]);
export function excerpt(text,max=100){
  const clean=String(text||'').replace(/\s+/gu,' ').trim();
  if(clean.length<=max)return clean;
  return Array.from(clean.slice(0,max*2)).slice(0,max).join('');
}
const fold=text=>String(text||'').normalize('NFKC').toLowerCase().trim();
export function statusOf(status){
  switch(status){
    case 'inProgress':case 'active':case 'running':return {kind:'running',label:'进行中'};
    case 'queued':return {kind:'queued',label:'待开始'};
    case 'failed':return {kind:'attention',label:'未完成'};
    case 'interrupted':case 'cancelled':return {kind:'attention',label:'已中断'};
    case 'waiting':return {kind:'attention',label:'等待中'};
    case 'open':return {kind:'queued',label:'待处理'};
    case 'complete':return {kind:'complete',label:'已完成'};
    case 'completed':return {kind:'complete',label:'回合结束'};
    default:return {kind:'unknown',label:''};
  }
}

export function routeRow(lane,turn,copy,extra={}){
  const text=turn.user?.text||turn.source?.quote||turn.goal||'';
  const reply=turn.assistant?.text||turn.issue||'';
  let names=[];
  if(turn.attachments?.length||turn.artifacts?.length||turn.user?.attachments?.length||
     turn.assistant?.attachments?.length||turn.user?.artifacts?.length||turn.assistant?.artifacts?.length){
    const files=[...(turn.attachments||[...(turn.user?.attachments||[]),...(turn.assistant?.attachments||[])]),
      ...(turn.artifacts||[...(turn.user?.artifacts||[]),...(turn.assistant?.artifacts||[])])];
    names=[...new Set(files.map(f=>f?.name).filter(Boolean))];
  }
  return {thread:lane.threadId,turn:turn.id,message:turn.user?.id||turn.anchor||turn.source?.message||turn.assistant?.id,
    project:lane.projectId,projectTitle:lane.projectTitle,title:lane.title,source:lane.source,
    goal:excerpt(copy.goal||text||reply||names[0]||'已保存的回合',100),
    text,reply,names,textId:turn.user?.id,replyId:turn.assistant?.id,earlier:turn.earlier,createdAt:turn.createdAt,truncated:Boolean(turn.user?.truncated||turn.assistant?.truncated),
    state:statusOf(turn.status),dispatch:Boolean(lane.dispatch),stage:Boolean(turn.source&&!turn.user),
    ...extra};
}

// Keep only the anchor, not a second copy of the original transcript.
export function anchor(row){
  const {thread,turn,message,project,projectTitle,title,source,dispatch,stage,root}=row;
  return {thread,turn,message,project,projectTitle:excerpt(projectTitle),title:excerpt(title),source,dispatch,stage,root};
}
export function draftRows(settings){
  const records=[];
  for(const key of new Set([...Object.keys(settings.drafts||{}),...Object.keys(settings.draftAttachments||{})])){
    const text=settings.drafts?.[key]||'',files=settings.draftAttachments?.[key]||[];
    if(!text&&!files.length)continue;
    let parts;
    try{parts=JSON.parse(key);}catch{continue;}
    if(!Array.isArray(parts)||!parts.every(v=>typeof v==='string'))continue;
    const question=parts.length===4&&parts[0].startsWith('project:')&&parts[2]&&parts[3];
    if(parts.length!==2&&!question)continue;
    const [thread,turn]=parts,meta=settings.draftLocations?.[key]||{};
    const names=files.map(f=>f.name||'附件');
    const base={...meta,key,text,names,goal:excerpt(text,100)||names.join('、'),draft:true};
    if(thread==='new')records.push({...base,project:turn,newChat:true});
    else if(thread.startsWith('project:'))records.push({...base,thread,turn,project:thread.slice(8),projectStage:true,...(question?{recipient:parts[2],question}:{})});
    else records.push({...base,thread,turn});
  }
  return records.sort((a,b)=>(b.modified||0)-(a.modified||0));
}
// Snapshot the lane order at open. Unfiltered navigation needs only the
// visible page, while a query or status filter must visit every loaded turn.
export function navigationRows(lanes,makeRow){
  const sections=lanes.filter(l=>l.turns.length).map(lane=>({lane,turns:lane.turns.slice()}));
  const length=sections.reduce((n,g)=>n+g.turns.length,0),cache=[];
  let section=0,remaining=sections[0]?.turns.length||0;
  function at(index){
    if(index<0||index>=length)return;
    while(cache.length<=index){
      if(!remaining)remaining=sections[++section].turns.length;
      const {lane,turns}=sections[section];
      cache.push(makeRow(lane,turns[--remaining]));
    }
    return cache[index];
  }
  return {length,at,filter(fn){at(length-1);return cache.filter(fn);},
    findIndex(fn){for(let i=0;i<length;i++)if(fn(at(i)))return i;return -1;}};
}
export function filterRows(rows,query,filter){
  const words=fold(query).split(/\s+/u).filter(Boolean);
  if(!words.length&&!filter)return rows;
  return rows.filter(row=>{
    if(filter==='pending'&&!row.bookmark?.pending)return false;
    if(filter==='files'&&!row.names?.length)return false;
    if(filter==='saved'&&!row.bookmark)return false;
    if(filter==='running'&&row.state?.kind!=='running')return false;
    if(filter==='attention'&&row.state?.kind!=='attention'&&!row.bookmark?.pending)return false;
    if(filter==='point'&&!row.turn)return false;
    if(filter==='new'&&!row.newChat)return false;
    if(!words.length)return true;
    if(!row.tokens)row.tokens=fold([row.title,row.projectTitle,row.topic,row.goal,row.text,row.reply,...(row.names||[]),
      ...(row.earlier||[]).map(part=>part.text),
      row.bookmark?.label,row.bookmark?.note,row.state?.label].filter(Boolean).join('\n'));
    return words.every(word=>row.tokens.includes(word));
  });
}

function queryTerms(query){
  return [...new Set(fold(query).split(/\s+/u).filter(Boolean))].sort((a,b)=>b.length-a.length);
}
// Match normalized strings, but always mark the actual graphemes in the source.
// In most text the UTF-16 offsets are unchanged and need no translation.
export function sourceHits(value,query,limit=80,phrase=false){
  const words=phrase?[fold(query)].filter(Boolean):queryTerms(query);
  if(!words.length||!value||limit<1)return [];
  const text=value.normalize('NFKC').toLowerCase(),hits=[];
  const escaped=words.map(s=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  const re=new RegExp(escaped.join('|'),'gu');
  for(const m of text.matchAll(re)){
    hits.push([m.index,m.index+m[0].length]);
    if(hits.length===limit)break;
  }
  if(!hits.length||text===value||(text.length===value.length&&value.normalize('NFKC')===value))return hits;
  const mapped=[];
  let offset=0,index=0,start;
  const segments=new Intl.Segmenter('zh',{granularity:'grapheme'}).segment(value);
  for(const part of segments){
    const end=offset+part.segment.normalize('NFKC').toLowerCase().length;
    while(index<hits.length&&hits[index][0]<end){
      start??=part.index;
      if(hits[index][1]>end)break;
      const stop=part.index+part.segment.length;
      if(!mapped.length||start>=mapped.at(-1)[1])mapped.push([start,stop]);
      start=undefined;index++;
    }
    if(index===hits.length)break;
    offset=end;
  }
  return mapped;
}
export function previewText(value,query,limit=3500){
  if(value.length<=limit)return value;
  const first=sourceHits(value,query,1)[0]?.[0]||0;
  let start=first>=limit-150?Math.max(0,first-160):0;
  if(start&&/[\uDC00-\uDFFF]/.test(value[start]))start--;
  let end=start+limit;
  if(/[\uD800-\uDBFF]/.test(value[end-1]))end--;
  return (start?'…':'')+value.slice(start,end)+(end<value.length?'…':'');
}
export function matchingMessage(row,query){
  const words=queryTerms(query);
  const extra=row.earlier||[];
  let id=row.message,score=0;
  if(words.length)for(const part of [
    {id:row.textId,text:row.text},{id:row.replyId,text:row.reply},...extra]){
    if(!part.id||!part.text)continue;
    const text=fold(part.text);
    const count=words.reduce((sum,word)=>sum+Number(text.includes(word)),0);
    if(count>score||count===score&&part.id===row.message){score=count;id=part.id;}
  }
  const prior=extra.find(part=>part.id===id);
  return {id,prior};
}

// Export only the visible bookmarks. Never lift the loaded reply, attachment
// handles, message identifiers, query or unsent draft into the clipboard.
export function bookmarkList(rows){
  const marks=rows.flatMap(row=>row.bookmark?[row.bookmark]:[]);
  const lines=[];
  for(const pending of [true,false]){
    const group=marks.filter(item=>Boolean(item.pending)===pending);
    if(!group.length)continue;
    if(lines.length)lines.push('');
    lines.push(pending?'## 待跟进':'## 收藏','');
    for(const b of group){
      lines.push((pending?'- [ ] ':'- ')+b.label);
      const location=[b.projectTitle,b.title].filter(Boolean).join(' · ');
      if(location)lines.push('  - '+location);
      if(b.note)for(const line of b.note.split(/\r?\n/))if(line.trim())lines.push('  - '+line.trim());
    }
  }
  return lines.join('\n');
}

// User-initiated text rescue. Whitelist fields instead of serializing the
// workspace, which may also contain receipts, local paths and message IDs.
export function draftTextBackup(rows){
  const drafts=rows.filter(row=>row?.draft&&(row.text||row.names?.length));
  if(!drafts.length)return null;
  const line=value=>String(value||'').replace(/[\r\n\t]+/g,' ').trim();
  const output=['项目与聊天 · 草稿备份','共 '+drafts.length+' 份，含草稿文字、来源标题和附件名。附件原件需另行保存。'];
  for(const [i,row] of drafts.entries()){
    const kind=row.newChat?'新聊天草稿':row.turn?'点上草稿':'聊天草稿';
    const title=[row.projectTitle,row.newChat?'':row.title].map(line).filter(Boolean).join(' · ');
    output.push('','────────────────────',String(i+1)+' / '+drafts.length+'　'+kind);
    if(title)output.push(title);
    for(const name of row.names||[])output.push('附件　'+line(name));
    output.push('',row.text||'（仅附件）');
  }
  return {text:output.join('\n')+'\n',count:drafts.length};
}
