import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

async function local(file){
  const source=await readFile(new URL((process.env.WORKSPACE_TEST_SITE||'./site')+'/'+file,import.meta.url));
  return import('data:text/javascript;base64,'+source.toString('base64'));
}
const {discussion,manualRule,possibleShifts,rulesFor}=await local('discussion.js');
const {traceDiscussion}=await local('discussion-draw.js');
const chat=(...source)=>source.map((record,i)=>{
  const [text,reply]=Array.isArray(record)?record:[record];
  return {id:'t'+i,user:text?{text}:null,assistant:reply?{text:reply}:null};
});
const five=['怎么把这个游戏做完整？','1. 核心玩法\n2. 角色建模\n3. 场景搭建\n4. 配乐\n5. 联机'];
const summary=plan=>plan.groups.map(g=>[g.title,g.parent,g.from,g.to,g.after,g.depth]);

test('five choices, one actual detour and a verified return to the game',()=>{
  const t=chat(five,'咱们先聚焦第二个问题。','帽子小一点。','回到游戏主线，怎么让玩家找到路？','还有呢？');
  const plan=discussion(t);
  assert.deepEqual(summary(plan),[['角色建模',0,1,2,3,1]]);
  assert.equal(plan.groups[0].total,5);
  assert.equal(plan.groups[0].item,2);
  assert.equal(plan.groups[0].options[4],'联机');
  assert.equal(plan.at.get('t2'),plan.at.get('t1'));
  assert.deepEqual([...plan.at.keys()],['t1','t2']);
});
test('ordinary lists, questions about the list, quotations and execution events are not divergences',()=>{
  for(const message of [
    '咱们先聚焦其中一个。','先看第六个','把五个问题一起做完','五个问题，给我一份清单。',
    '我想看看五个问题。','第二个月再说。','第一点和第二点一起解决。','先看第二个和第三个。',
    '比如咱们先看第二个。','不要只看第二项。','“先看第二个”是什么意思？',
    '派发给两个人去做。','先聚焦执行记录','让他们去做建模。','请继续。','继续按计划做。','🟢',
  ])assert.equal(discussion(chat(five,message)).groups.length,0,message);
  assert.equal(discussion(chat(five,[null,'先看第二项。'])).groups.length,0);
  assert.equal(discussion(chat(['列一下有哪些执行任务','1. 派发给甲\n2. 派发给乙'],'先看第二项。')).groups.length,0);
  assert.equal(discussion(chat('单独讨论建模','继续画图')).groups.length,0);
});
test('choice can be by name, item, inline Chinese list, or a clear change without a list',()=>{
  for(const choice of ['先看第二个','选第二项','先说角色建模吧。','咱们先聚焦建模','2','就看第二条']){
    assert.equal(discussion(chat(five,choice)).groups[0]?.title,'角色建模',choice);
  }
  assert.equal(discussion(chat('游戏有五个问题：玩法、建模、场景、配乐、联机','先聊建模')).groups[0]?.item,2);
  assert.equal(discussion(chat(['看一下项目','一、概念设计\n二、贴图\n三、联机'],'先聚焦第二个')).groups[0]?.title,'贴图');
  assert.equal(discussion(chat('想做一个闯关游戏','单独聊聊角色建模。')).groups[0]?.title,'角色建模');
});
test('two sibling choices originate at the list and never link to one another',()=>{
  const turns=chat(five,'先来看第二个。','继续调整比例','再看第四个','回到游戏');
  const plan=discussion(turns);
  assert.deepEqual(summary(plan),[['角色建模',0,1,2,null,1],['配乐',0,3,3,4,2]]);
  const paths=[];
  const pen={setLineDash(){},beginPath(){},moveTo(x,y){this.at=[x,y];},lineTo(){},stroke(){},
    bezierCurveTo(a,b,c,d,x,y){paths.push([this.at,y]);}};
  traceDiscussion(pen,{plan,turns},{start:10,step:70,y:33,row:40,first:0,last:4,snap:Math.round});
  assert.deepEqual(paths,[[[10,33],73],[[10,33],113],[[220,113],33]]);
});
test('adjacent sibling-like terms without a new choice do not split; sequential independent detours can reuse space',()=>{
  const plan=discussion(chat(five,'先看第二个','先说建模','说回游戏','单独聊音乐','回到主线'));
  assert.deepEqual(summary(plan),[['角色建模',0,1,2,3,1],['音乐',3,4,4,5,1]]);
});
test('an organic drift is a suggestion only, and can be ignored or attached to the exact turn',()=>{
  const t=chat('先聊聊我们的游戏。','角色建模需要多少面？','建模能不能做低模？');
  const plan=discussion(t);
  assert.equal(plan.groups.length,0);
  const [guess]=possibleShifts(t,plan);
  assert.equal(guess.title,'建模');
  assert.equal(guess.parent,0);
  assert.deepEqual(possibleShifts(t,plan,[{start:guess.start,off:true}]),[]);
  assert.equal(discussion(t).at.size,0);
  const named=chat(five,'角色建模需要多少面？');
  assert.equal(possibleShifts(named,discussion(named))[0].title,'角色建模');
  const dup=chat('开始吧','请切换城市试试','请切换城市试试');
  assert.deepEqual(possibleShifts(dup,discussion(dup)),[]);
});
test('manual edits survive prepending history, partial reopening, siblings with shared IDs and per-chat suppression',()=>{
  const t=chat(five,'先看第二个','换个帽子','试试蓝色','给我看看','开工');
  const rule=manualRule(t,0,1,3,'  邮差的帽子  ');
  assert.equal(rule.title,'邮差的帽子');
  assert.equal(rule.end,'t3');
  assert.deepEqual(rule.members,['t1','t2','t3']);
  const stored={mapDiscussions:{A:[rule],B:[{start:'t1',off:true}]}};
  const pre=[{id:'older',user:{text:'之前的讨论'}},...t];
  assert.deepEqual(summary(discussion(pre,rulesFor(stored,'A'))),[['邮差的帽子',1,2,4,5,1]]);
  assert.deepEqual(summary(discussion(t.slice(2),[rule])),[['邮差的帽子',-1,0,1,2,1]]);
  assert.deepEqual(summary(discussion(t.slice(-2),[rule])),[]);
  assert.deepEqual(summary(discussion(t,rulesFor(stored,'B'))),[]);
  assert.equal(discussion(t,rulesFor(stored,'C')).groups[0].title,'角色建模');
  assert.equal(rulesFor(stored,'__proto__').length,0);
  assert.deepEqual(rulesFor({mapDiscussions:{A:[{},null,3,'bad']}},'A'),[]);
  assert.equal(manualRule(t,1,1,2,'x'),null);
  assert.equal(manualRule(t,0,2,1,'x'),null);
  assert.equal(manualRule(t,0,1,2,' '),null);
  assert.equal(manualRule(t,0,1,2,'🐯'.repeat(48)).title,'🐯'.repeat(32));
});
test('unbounded manual edits close at a real return, not the end of a loaded page',()=>{
  const turns=chat('做个游戏','给角色换衣服','再改一下','接回主线','继续');
  const rule=manualRule(turns.slice(0,2),0,1,null,'服装');
  assert.equal(discussion(turns.slice(0,2),[rule]).groups[0].after,null);
  assert.deepEqual(summary(discussion(turns,[rule])),[['服装',0,1,2,3,1]]);
});
test('a gap in search or history is not a neighboring discussion turn',()=>{
  const t=chat(five,'先说第二个','再说第三个','建模怎么做','建模能优化吗');
  assert.equal(discussion(t,[],1).groups.length,0);
  const withGap=discussion(t,[],2);
  assert.deepEqual(summary(withGap),[['角色建模',0,1,1,null,1]]);
  const u=chat('做一个游戏','角色建模怎么做？','建模能优化吗？');
  assert.deepEqual(possibleShifts(u,discussion(u,[],2)),[]);
});

test('review and manual views leave other conversations alone until inspection',()=>{
  let reads=0;
  const watched=()=>chat(five,'我们先聚焦第二个问题。','背包改圆一点。','回到游戏主线。')
    .map(({id,user,assistant})=>({id,get user(){reads++;return user},get assistant(){reads++;return assistant}}));
  const a=watched(),b=watched();
  const plan=discussion(a,[],null,'ask'),manual=discussion(b,[],null,'manual');
  assert.equal(reads,0);
  assert.equal(plan.depth,0);assert.equal(plan.at.size,0);assert.equal(plan.groups.length,0);
  assert.deepEqual(possibleShifts(b,manual),[]);assert.equal(reads,0);
  const proposals=plan.proposals;
  assert.ok(reads>0);
  assert.deepEqual(proposals.map(g=>[g.title,g.from,g.to,g.after]),[['角色建模',1,2,3]]);
  const count=reads;
  assert.equal(plan.proposals,proposals);assert.equal(count,reads);
  assert.equal(possibleShifts(a,plan)[0].start,'t1');
  assert.equal(plan.groups.length,0);assert.equal(plan.at.size,0);
});
test('confirmed ranges still draw before a reminder is opened and keep real returns',()=>{
  const turns=chat(five,'先聚焦第二个问题。','再调整一下帽子','回到游戏主线。','单独聊音乐','回到试玩。');
  const rule=manualRule(turns.slice(0,2),0,1,null,'邮差建模');
  for(const mode of ['ask','manual']){
    const plan=discussion(turns,[rule],null,mode);
    assert.deepEqual(summary(plan),[['邮差建模',0,1,2,3,1]]);
    assert.equal(plan.at.get('t2').title,'邮差建模');
    const suggestions=possibleShifts(turns,plan,[rule]);
    assert.equal(suggestions.some(s=>s.start==='t1'),false);
    assert.equal(suggestions.some(s=>s.start==='t4'),mode==='ask');
    assert.deepEqual(summary(plan),[['邮差建模',0,1,2,3,1]]);
  }
});
test('lazy proposals respect history gaps and never reuse another conversation’s ordinal',()=>{
  const a=chat(five,'先聚焦第二个。','再试试','回到主线。');
  const b=chat(['音效有什么问题？','1. 风声\n2. 脚步声'],'先聚焦第二个。','近一点','回到主线。');
  const planA=discussion(a,[],null,'ask'),planB=discussion(b,[],null,'ask');
  assert.equal(planB.proposals[0].title,'脚步声');
  assert.equal(planA.proposals[0].title,'角色建模');
  assert.equal(discussion(a,[],1,'ask').proposals.length,0);
  assert.equal(discussion(a,[],null,'auto').at.get('t1').title,'角色建模');
});
