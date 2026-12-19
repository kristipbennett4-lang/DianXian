// Only loaded conversation turns can supply an origin or a branch point.
// Choice lists are context, never work to be done and never additional dots.
const clean=value=>String(value||'').replace(/\s+/gu,' ').trim();
const short=text=>Array.from(clean(text)).slice(0,32).join('');
const caption=text=>short(clean(text).replace(/\*\*|__|`/gu,'').replace(/^[：:，,、\s「“『《]+|[。？！?!，,、」”』》\s]+$/gu,'').split(/[：:—；;。\n]/u)[0]);
const user=turn=>String(turn?.user?.text||'').trim();
const ordinal=value=>Number(value)||['零','一','二','三','四','五','六','七','八','九','十'].indexOf(value);
const signalCache=new WeakMap(),listCache=new WeakMap();
export function choices(text){
  const lines=String(text||'').slice(0,3500).replace(/\*\*|__/gu,'');
  const numbered=[...lines.matchAll(/(?:^|[\s：:，,。；;])[(（]?([1-9]|10|[一二三四五六七八九十])[.、．)）]\s*(?!\d)/gmu)];
  if(numbered.length>=2&&ordinal(numbered[0][1])===1){
    const items=[];
    for(const [n,mark] of numbered.entries()){
      if(ordinal(mark[1])!==n+1)break;
      items.push(caption(lines.slice(mark.index+mark[0].length,numbered[n+1]?.index).split('\n')[0]));
    }
    if(items.length>=2&&items.every(Boolean))return items;
  }
  const bullets=lines.split('\n').map(t=>t.match(/^\s*[-*•]\s+(.+)$/u)?.[1]).filter(Boolean);
  if(bullets.length>=2&&bullets.length<=12)return bullets.map(caption);
  const list=lines.match(/(?:[个项条种]?(?:问题|方向|方面|选项|环节|话题|部分|要点|议题|模块|方案))(?:分别是|包括|有|是)?[：:，,\s]+([^。！？\n]+)/u);
  if(list){
    const items=list[1].split(/[、，,；;]/u).map(caption).filter(Boolean);
    if(items.length>=2&&items.length<=12&&items.every(v=>v.length<=22))return items;
  }
  return [];
}
function options(turn){
  if(!listCache.has(turn)){
    const items=choices(user(turn));
    listCache.set(turn,items.length?items:choices(turn?.assistant?.text));
  }
  return listCache.get(turn);
}
const back=/^(?:嗯|好[的了]?|行|可以|那|现在|接下来|然后|咱们|我们|还是|再|先|把话题|让我们|[，,。\s])*(?:回到|说回|聊回|再回到|切回|返回|接回|回归|回去继续|继续(?:刚才的|原来的?|之前的?|主线|最初的?))(?!底部|顶部|首页|上一页|设置|列表|主页|桌面|起点站)/u;
const topicLead=/^(?:(?:这样吧|好的?|那就?|接下来|现在|咱们|我们|先来|请你?|想要?|就|可以|还是|再|接着|暂时|[，,。\s]))*(先聚焦(?:于)?|聚焦(?:于)?|先集中(?:讨论|看|解决)|单独(?:聊聊?|说说?|讨论|看看?|研究)|专门(?:聊聊?|研究|说说?|讨论)|只(?:谈谈?|看|说说?|聊聊?|讨论|聚焦)|换个话题|聊点别的|先转到|另外聊|先(?:说说?|聊聊?|看看?|讨论|解决|讲讲?|谈谈?|分析|处理|研究|从)|选(?:择)?|换到|再看|就看|改看|再说|再聊|看|聊|谈|说|从)\s*(?:一下|下|其中的?|这几个里的?)?\s*[，,：:\s]*(.+)/u;
const execution=/^(?:把.{0,18})?(?:派发|转派|分派|开(?:一个|个|几个)?子(?:任务|代理|线程)|让.{0,14}(?:去|负责|执行)|调用.{0,8}(?:工具|代理)|执行记录|回件|工作回执|子任务|worker|subagent)/iu;
const skip=/^(?:这[个项件轮点]?(?:事|问题|东西|话题)?|那[个项件点]?(?:事|问题|东西|话题)?|一个|某一个|其中一个|第.{1,3}个?问题|一下|其他|其它|如何|什么|为什么|哪个|所有|全部|都|看看|继续|再说|再看|它|一下子|部分|项目|任务|主线|问题|细节)$/u;
function signal(turn){
  if(signalCache.has(turn))return signalCache.get(turn);
  const text=user(turn).slice(0,460);
  let result=null;
  // Quoted examples, tool logs, agent instructions and mere lists do not
  // change the focus. Only a user's own choice can start an automatic branch.
  if(text&&!/^(?:>|[「“"『]|比如|例如|假如|如果|假设|举例|示例|我说的|他说|你说|<|# |[{\[])/u.test(text)&&!execution.test(text)){
    const first=text.split(/[。！？!\n]/u)[0].trim();
    const part=text.match(topicLead);
    const picked=(part?.[2]||first).trim();
    const numbered=picked.match(/^第\s*(10|[1-9一二三四五六七八九十])\s*(?:个问题|个|项|条|点|方面|部分|题|问|$)(?![年月周天日小时分钟])/u)
      ||picked.match(/^(10|[1-9])(?:[。！!]|$)/u);
    const several=/(?:和|与|以及|、|还有|然后|先后|分别|再)[^，。！？]{0,5}第?\s*(?:10|[1-9一二三四五六七八九十])(?:个|项|条|点|题|问)/u.test(picked);
    if(back.test(first)&&!/(?:不要|别|不是|能否|如何|怎么|为什么)/u.test(first.split(/[，,：:]/u)[0]))result={back:true};
    else if(!several&&(part||numbered)){
      const title=caption((part?.[2]||first).split(/[，。？！?,!]/u)[0].replace(/(?:的问题|这(?:一)?[项点块]|这个问题|这部分|这一项|入手|开始|再说|说起|吧|呢|好了|了)+$/u,''));
      if(title&&!execution.test(title)&&!/(?:其中一[个项]|具体一点|一次|一会儿|第一步|^这[个件]|你说的|例子|比如|例如|假如|假设|提到的|能不能|可以吗|什么|哪[个里]|工具调用|子代理|子任务|执行记录|回件|先不|^别|不要|取消)/u.test(title)&&!/^(?:其中)?(?:一个|某个|某一个|第几个|这一个|一点|一项|其他|这个|那个)(?:问题|话题|方向|方面|选项)?$/u.test(title)&&!/(?:分别|再[看说聊做]|都要|然后|之后|依次|涌现|[、；;]|几个|一共|派发|全部|所有|不想|不(?:要|用|能)|为什么|怎么|如何|是什么|[和与及]其它)/u.test(title)){
        result={title,number:numbered?ordinal(numbered[1]):0,
          direct:/^(?:先聚焦|聚焦|先集中|单独|专门|只(?:谈|看|聊|说|聚焦|讨论)|换个话题|另|先转到)/u.test(part?.[1]||'')};
      }
    }
  }
  signalCache.set(turn,result);
  return result;
}
function choice(turns,index,focus,gap=null){
  for(let n=index-1;n>=Math.max(index>=gap&&gap?gap:0,index-8);n--){
    const t=turns[n];
    if(!user(t)||execution.test(user(t)))continue;
    const items=options(t);
    if(!items.length)continue;
    const matches=focus.number?[focus.number-1]:items.flatMap((name,i)=>
      name.length>=2&&focus.title.length>=2&&(name.includes(focus.title)||focus.title.includes(name))?[i]:[]);
    if(matches.length===1&&items[matches[0]]&&!execution.test(items[matches[0]])){
      return {parent:n,title:items[matches[0]],item:matches[0]+1,total:items.length,options:items};
    }
    if(focus.number)return null;
  }
  return null;
}
function topicAt(turns,index,focus,gap){
  const fromList=choice(turns,index,focus,gap);
  if(fromList)return fromList;
  if(focus.number||skip.test(focus.title)||focus.title.length<2||focus.title.length>22)return null;
  if(!user(turns[index-1]))return null;
  if(focus.direct)return {parent:index-1,title:focus.title};
  return null;
}

// Corrections use turn IDs within one chat. Never store numerical offsets:
// fetching an older page moves every visible index and some forks reuse IDs.
export function rulesFor(settings,id){
  const values=Object.hasOwn(settings.mapDiscussions||{},id)?settings.mapDiscussions[id]:null;
  return Array.isArray(values)?values.filter(rule=>rule&&typeof rule.start==='string'&&
    (rule.off||typeof rule.title==='string'&&typeof rule.origin==='string')):[];
}
function overrides(turns,rules){
  const byIndex=new Map();
  if(!rules?.length)return byIndex;
  const positions=new Map(turns.map((t,i)=>[t.id,i]));
  for(const rule of rules){
    let first=positions.get(rule.start);
    if(rule.off){
      if(first!=null)byIndex.set(first,{off:true,start:rule.start});
      continue;
    }
    if(!rule.title?.trim())continue;
    const parent=positions.get(rule.origin);
    let last=rule.end==null?null:positions.get(rule.end);
    if(first==null||last==null&&rule.end!=null){
      // A related chat can reopen as its last three turns. Preserve only
      // verified members while its origin or end is on another history page.
      if(!Array.isArray(rule.members))continue;
      const known=rule.members.map(id=>positions.get(id)).filter(i=>i!=null);
      if(!known.length)continue;
      first??=known[0];
      if(rule.end!=null)last??=known.at(-1);
    }
    if(parent>=first||last!=null&&last<first||first==null)continue;
    byIndex.set(first,{parent:parent??-1,from:first,until:last,manual:true,title:short(rule.title),start:rule.start,rule});
  }
  return byIndex;
}
const withProjects=new WeakSet();
export function hasProjectCanvas(settings,on){
  if(on)withProjects.add(settings);else withProjects.delete(settings);
}
export function topicMode(settings){
  return ['ask','manual','auto'].includes(settings?.discussionMode)?settings.discussionMode:
    withProjects.has(settings)?'ask':'auto';
}
export function discussion(turns,rules=[],gap=null,mode='auto'){
  // Reminders belong to the inspected conversation. Other rows need only
  // confirmed ranges. Detect the original endpoints when that row is opened.
  const groups=[],at=new Map();
  let proposals;
  const plan={groups,at,gap,mode,depth:0,
    get proposals(){
      return proposals??=(mode==='ask'?discussion(turns,rules,gap).groups.filter(g=>!g.manual):[]);
    }};
  if(mode!=='auto'&&!rules?.length)return plan;
  const edits=overrides(turns,rules);
  let current=null;
  for(let i=0;i<turns.length;i++){
    if(i===gap)current=null;
    const turn=turns[i],edit=edits.get(i);
    if(edit?.off){
      if(!current?.manual)current=null;
      if(!current)continue;
    }
    if(edit&&!edit.off)current={...edit};
    else if(!edit&&i&&i!==gap&&current?.until==null&&(current||mode==='auto')){
      const focus=signal(turn);
      if(focus?.back)current=null;
      else if(mode==='auto'&&focus){
        const next=topicAt(turns,i,focus,gap);
        if(next&&current?.title!==next.title){
          // A second selection can point back to the same list. It is a
          // sibling of the first choice even if the two choices touch.
          current={...next,from:i,start:turn.id,manual:false};
        }
      }
    }
    if(!current)continue;
    if(current.from===i)groups.push(current);
    current.to=i;
    at.set(turn.id,current);
    if(current.until===i)current=null;
  }
  const ends=[];
  for(const group of groups){
    const next=turns[group.to+1];
    const parent=turns[group.parent];
    // Non-overlapping turns of focus can share a row. A sibling going back
    // to an earlier list needs its own curve, never a link to its sibling.
    let depth=(at.get(parent?.id)?.depth||0)+1;
    const begin=parent?group.parent:group.from;
    while(ends[depth]>begin)depth++;
    group.depth=depth;
    ends[depth]=group.to+1;
    group.origin=parent?.id||group.rule?.origin;
    group.after=next&&group.to+1!==gap&&!at.has(next.id)?group.to+1:null;
  }
  plan.depth=groups.reduce((n,g)=>Math.max(n,g.depth),0);
  return plan;
}

export function manualRule(turns,parent,from,to,title){
  if(!turns[from]||!turns[parent]||parent>=from||!Number.isInteger(parent)||!Number.isInteger(from)||
    to!=null&&(!Number.isInteger(to)||!turns[to]||to<from)||!clean(title))return null;
  return {origin:turns[parent].id,start:turns[from].id,end:turns[to]?.id??null,
    title:short(title),members:turns.slice(from,to==null?undefined:to+1).map(t=>t.id)};
}

// A user may name a branch before sending its first message. This is local
// presentation state. Only the ordinary chat composer can consume it.
export function preparedFor(settings,id){
  const row=Object.hasOwn(settings.nextDiscussions||{},id)?settings.nextDiscussions[id]:null;
  return row&&['origin','title','token'].every(key=>typeof row[key]==='string'&&row[key])?row:null;
}
export function prepareDiscussion(settings,id,next){
  const rows=settings.nextDiscussions;
  const updated={...(rows&&typeof rows==='object'&&!Array.isArray(rows)?rows:{})};
  if(next){
    if(!next.origin||!short(next.title)||!next.token)return false;
    Object.defineProperty(updated,id,{value:{origin:next.origin,title:short(next.title),token:next.token},
      enumerable:true,configurable:true,writable:true});
  }else delete updated[id];
  if(Object.keys(updated).length)settings.nextDiscussions=updated;
  else delete settings.nextDiscussions;
  return true;
}
export function settleDiscussion(settings,id,turns){
  const next=preparedFor(settings,id),attempt=settings.sendAttempts?.[id];
  if(!next||attempt?.discussionToken!==next.token||attempt.key!==JSON.stringify([id,''])||
    !attempt.turnId||attempt.turnId===attempt.expectedTurnId||attempt.receiptThread||attempt.continueOnWriter||
    attempt.sent===false||!['accepted','running','complete'].includes(attempt.status))return false;
  // No guessing by recency, title or text. A different window could have
  // appended another turn between our submit and its matching receipt.
  const start=turns.findIndex(t=>t.id===attempt.turnId&&t.user);
  const parent=turns.findIndex(t=>t.id===next.origin);
  if(start<0||parent>=start)return false;
  const rule={origin:next.origin,start:attempt.turnId,end:null,title:next.title,members:[attempt.turnId]};
  const rows=rulesFor(settings,id);
  if(!rows.some(r=>r.start===rule.start)){
    settings.mapDiscussions={...settings.mapDiscussions,[id]:[...rows,rule]};
  }
  prepareDiscussion(settings,id,null);
  delete attempt.discussionToken;
  return true;
}

// A gradual change of subject is uncertain. Look for an emerging phrase in
// two successive user turns and offer it only for confirmation in the editor.
// Nothing here can draw a branch or add anything to the conversation.
const common=/(?:这个|那个|现在|这里|还是|具体|一下|什么|怎么|继续|之前|可以|我们|问题|没有|需要|时候|然后|如何|能不能|多少|出来|能否|我想|是不是|给我|帮我|哪些|知道|为什么|应该|这样|另外|能不|确认|尽量|感觉|目前|看看|好像|任务|工作|项目|结果|最好|但是|有点|觉得|还有|已经|所有|可不|一个|一点|哪[个里些]|进行|这[一块点些]|不好|希望|一样|不要|不能|最后|开始|直接|稍微|调整|再把|有没有|能再|想要|更好|比较|特别|还要|再来|一版|优化|有些|先把|咱们|执行|派发|回件|记录|全部|特别是|第二|第三|一次|聊天|这个问题|人工|那么|要不|最初|告诉|一下子|下一步|接下来|起来|当前|这一|版本|保存|代码|准备|上面|下面|如果|请问|把它|原因|事情|效果|开头|内容|最终|方面|不对|例子|对话|思路)/u;
function sharedPhrase(a,b,old){
  const words=a.match(/[\p{Script=Han}]{2,}|[a-z][a-z0-9.+-]{2,}/giu)||[];
  let best='';
  for(const word of words){
    if(!/[\p{Script=Han}]/u.test(word)){
      if(word.length<=22&&b.toLowerCase().includes(word.toLowerCase())&&!old.toLowerCase().includes(word.toLowerCase())&&word.length>best.length)best=word;
      continue;
    }
    for(let i=0;i<word.length;i++){
      for(let n=Math.min(9,word.length-i);n>Math.max(best.length,1);n--){
        const term=word.slice(i,i+n);
        if(!common.test(term)&&!/^[的在用给让对从把向再先请你我他她它也还和与就想很要看把是了做说去这那]|[的在给用再也让都和想要把能是了做去吗吧呢有会不又太没很就比可得该好更才时还]$/u.test(term)&&b.includes(term)&&!old.includes(term)){
          best=term;break;
        }
      }
    }
  }
  return best;
}
const canSuggest=text=>text&&text.length<=220&&!execution.test(text)&&
  !/^(?:>|["“「]|比如|例如|举例|假如|如果|假设|假定|示例|只举|<|#|[{\[])|(?:派发|分派|执行记录|工作回执|转派|回件|子任务|子代理|subagent|worker|Message Type:|工单收件|任务回执|比如说|举个例子)/iu.test(text);
// A single question can justify a quiet hint when it picks up an idea from
// a reply, or the user introduces an aside. No domain-specific vocabulary.
function tentative(a,prior,old){
  if(!/[?？]|怎么|如何|用哪|多少|能否|为什么|能不能|要不要|吗|呢/u.test(a))return '';
  const introduce=/^(?:对了|顺便(?:问(?:一句|一下|下)?)?|话说|说到这里|话题一转|还有个问题|换个问题|另外(?:想问)?|突然想到|插一句|话题(?:怎么)?(?:变成|转到|跑到))[\s，,。:：]*/u;
  const lead=introduce.test(a);
  const sentence=a.replace(introduce,'').replace(/^(?:那(?:么)?|这个|关于|你说的|刚才提到的|再问一下|咱们的?|我们的?)/u,'');
  const subject=sentence.match(/^([\p{Script=Han}a-z0-9.+-]{2,15}?)(?:这(?:一)?(?:块|件事|个问题)|[，,:：]|需要|是不是|应该|要用|可以|能否|要不要|怎么|用哪|如何|能不能|得用|要多少|用什么|到底|为什么|要做|呢[?？]?$)/iu)?.[1];
  if(!subject||common.test(subject)||skip.test(subject)||execution.test(subject)||
      /^(?:不|为|做|想|我要|你|看|把|让|发|先|他|哪|是|请|就|还|给|帮|能|调|有没有|有个)|(?:的话|[了吗呢后时能要得的])$/u.test(subject)||
      old.includes(subject))return '';
  const reply=String(prior.assistant?.text||'').slice(0,2000);
  return lead||reply.includes(subject)?subject:'';
}
function continuesTopic(a,b,shared){
  // Closing a list or folding work back into the original brief is not a
  // diversion. A shared noun by itself is not enough to interrupt the user.
  if(!shared||/(?:一起|同时|汇总|整合|整理成|合并|回到|都要|都做|分别|做完|照着|继续按|按照|交付|顺便把|原来的)/u.test(b))return false;
  const question=/[?？]|怎么|如何|用哪|多少|能否|为什么|能不能|要不要|吗|呢/u;
  const cites=text=>text.indexOf(shared)>=0&&text.indexOf(shared)<9;
  return question.test(a)&&question.test(b)||
    (cites(a)&&cites(b)&&(question.test(a)||question.test(b)||shared.length>=4));
}
function reasonFor(list){
  return list?.item?'你在 '+list.total+' 项里单独谈到了第 '+list.item+' 项。':'你明确提出了一个新的讨论重点。';
}
export function possibleShifts(turns,plan,rules=[]){
  if(plan.mode==='manual')return [];
  const suggestions=[],ignored=new Set(rules.map(r=>r.start));
  const proposals=plan.proposals||[];
  for(const group of proposals){
    if(ignored.has(group.start)||plan.at.has(group.start))continue;
    suggestions.push({...group,suggestion:true,reason:reasonFor(group)});
  }
  const past=Math.max(1,turns.length-48);
  const reserved=new Set();
  for(const group of suggestions)for(let i=Math.max(past,group.from);i<=group.to;i++)reserved.add(i);
  for(let i=past;i<turns.length;i++){
    const t=turns[i],u=turns[i+1],a=user(t),b=user(u),prior=turns[i-1];
    if(i===plan.gap||reserved.has(i)||!user(prior)||!canSuggest(a)||ignored.has(t.id)||signal(t)?.back)continue;
    const active=plan.at.get(t.id);
    if(active&&(active.from===i||active.until!=null||active.parent<0))continue;
    const old=turns.slice(Math.max(0,i-4,i>plan.gap?plan.gap||0:0),i).map(v=>user(v).slice(0,400)).join(' ');
    const pair=i+1!==plan.gap&&u&&a!==b&&canSuggest(b)&&!reserved.has(i+1)&&!plan.at.has(u.id)&&!ignored.has(u.id)&&!signal(u)?.back;
    let list=choice(turns,i,{title:a},plan.gap);
    if(list&&(list.title.length<2||common.test(list.title)||!/[？?]|怎么|如何|用哪|多少|能否|为什么/u.test(a)))list=null;
    if(active&&(!list||list.parent!==active.parent||active.title===list.title||active.item===list.item))continue;
    let title=list?.title;
    let reason=title?reasonFor(list):'';
    let to=i;
    if(pair){
      const shared=sharedPhrase(a,b,old);
      if(continuesTopic(a,b,shared)&&(!title||title.includes(shared))){
        if(!title){
          title=shared;
          list=choice(turns,i,{title},plan.gap);
          reason='你连续两轮都提到了「'+shared+'」。';
        }
        to=i+1;
      }
    }
    if(!title){
      const focus=signal(t);
      const picked=focus?.title;
      if(picked&&!focus.number&&picked.length>=2&&picked.length<=18&&
         !skip.test(picked)&&!common.test(picked)&&!old.includes(picked)&&
         /先(?:看|讨论|说|谈|讲|聊|解决|从)/u.test(a)&&String(prior.assistant?.text||'').slice(0,2000).includes(picked)){
        title=picked;reason='你从上一轮的回复中选出了一个重点。';
      }else{
        title=tentative(a,prior,old);reason='你在这一轮单独问到了「'+title+'」。';
      }
    }
    if(!title)continue;
    suggestions.push({...list,parent:list?.parent??i-1,from:i,to,start:t.id,title:list?.title||title,reason,suggestion:true,
      sibling:active?.start});
    i=to;
  }
  return suggestions.sort((a,b)=>b.from-a.from).slice(0,8);
}
