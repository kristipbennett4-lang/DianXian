// The server returns a complete, ordered window of persisted turns. On resume
// the latest page may be entirely newer than what is currently on screen.
// Keep an overlap, or keep an earlier-page cursor. Never glue disjoint pages.
export async function connectHistory(conversation, latest, earlier) {
  const active=conversation.latestTurns;
  const rows=latest.messages||[];
  if(!active||!conversation.initialized)return {rows};
  const known=new Set(active);
  const cursors=new Set();
  const pages=[latest];
  let page=latest;
  // Limit work on a resume after a very long absence. Older turns remain
  // accessible through the cursor of the oldest contiguous page.
  while(known.size&&!page.windowTurns.some(id=>known.has(id))&&page.before&&pages.length<8){
    if(cursors.has(page.before))throw Error('历史分页重复，请刷新后重试。');
    cursors.add(page.before);
    page=await earlier(page.before);
    if(page.threadId!==latest.threadId||!Array.isArray(page.windowTurns))throw Error('聊天历史未能核对。');
    pages.unshift(page);
  }
  const turns=new Set(pages.flatMap(p=>p.windowTurns));
  const ordered=conversation.ordered;
  const overlap=ordered.findIndex(id=>turns.has(conversation.records.get(id)?.turnId));
  const incoming=pages.length===1?rows:[...new Map(pages.flatMap(p=>p.messages||[]).map(m=>[m.id,m])).values()];
  const from=Math.max(0,overlap);
  const resetCursor=overlap<=0;
  const same=ordered.length-from<=incoming.length&&incoming.slice(0,ordered.length-from)
    .every((m,i)=>m.id===ordered[from+i]);
  if(same)return {rows:incoming,before:page.before,resetCursor};
  const prefix=ordered.slice(0,from).map(id=>conversation.records.get(id));
  return {rows:[...prefix,...incoming],replace:true,before:page.before,resetCursor};
}
