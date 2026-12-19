import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const local=async file=>import('data:text/javascript;base64,'+(await readFile(
  new URL((process.env.WORKSPACE_TEST_SITE||'./site')+'/'+file,import.meta.url))).toString('base64'));
const {projectLayout,statusFor,working,routingHint,effectOf}=await local('project-layout.js');
const {topicMode,hasProjectCanvas,discussion,choices,possibleShifts}=await local('discussion.js');
const project={
  routes:[{id:'main'},{id:'music',parent:'demo'},{id:'fx',parent:'demo'},{id:'sound',parent:'theme'}],
  points:[['root','main',0],['demo','main',1],['theme','music',2],['animation','fx',3],['wave','sound',4],
    ['v2','main',7],['night','music',8],['jump','fx',10]].map(([id,route,seq])=>({id,route,seq})),
  merges:[{from:'theme',to:'demo',seq:5},{from:'theme',to:'demo',seq:6},{from:'night',to:'v2',seq:9}]
};
test('branches share the real point and every adoption is a distinct event',()=>{
  const a=projectLayout(project),node=id=>a.byId.get(id);
  assert.equal(a.points.length,8);assert.equal(a.routes.length,4);
  assert.equal(node('theme').origin,node('demo'));
  assert.equal(node('animation').origin,node('demo'));
  assert.equal(node('theme').col,node('animation').col);
  assert.equal(node('wave').origin,node('theme'));
  assert.equal(node('night').origin,node('theme'));
  assert.equal(node('night').row,node('theme').row);
  assert.equal(node('v2').row,0);
  assert.equal(new Set([...a.points,...a.merges].map(p=>p.col+','+p.row)).size,11);
  assert.deepEqual(a.merges.map(m=>[m.source.id,m.target.id]),[['theme','demo'],['theme','demo'],['night','v2']]);
});
test('folding branches preserves delivered work, stable colors and horizontal positions',()=>{
  const a=projectLayout(project),b=projectLayout(project,['music','main']);
  assert.deepEqual(b.routes.map(r=>r.id),['main','fx']);
  assert(!b.byId.has('wave'));
  assert.deepEqual(a.merges.map(m=>m.col),b.merges.map(m=>m.col));
  for(const p of b.points){
    assert.equal(p.col,a.byId.get(p.id).col);assert.equal(p.lane.color,a.byId.get(p.id).lane.color);
  }
});
test('a source-only project starts at exactly one point even with many receipts',()=>{
  const x=projectLayout({routes:[{id:'main'}],points:[project.points[0]],merges:[],last:Array(200).fill({stage:'root'})});
  assert.equal(x.columns,0);assert.equal(x.points.length,1);
});
test('explicit two-way and directed phrases only',()=>{
  for(const s of ['让左边借鉴右边','请左边参考右侧的结果','把左槽借鉴右槽'])assert.equal(routingHint(s),'left',s);
  for(const s of ['右边参考左边','让右边那个点借鉴左边的点'])assert.equal(routingHint(s),'right',s);
  for(const s of ['两个一起协作','两边一起配合','双方共同讨论'])assert.equal(routingHint(s),'both',s);
  for(const s of ['不要让左边借鉴右边','比如，左边借鉴右边','两点一起协作是什么意思？','协作按钮的位置','右边参考左边还是左边参考右边','先看第二个'])assert.equal(routingHint(s),'',s);
  assert.deepEqual(effectOf('right',['A','B'],'C'),{mode:'reference',point:'B',peer:'A'});
  assert.deepEqual(effectOf('wait',['A','B'],'B'),{mode:'wait',point:'B',peer:'A'});
  for(const slots of [['A','A'],['A',null],[null,null]])
    assert.deepEqual(effectOf('both',slots,'C'),{mode:'single',point:'C'});
});
test('selection never falsifies processing or overwrites explicit status',()=>{
  const p={status:'waiting'};
  for(const status of ['waiting','queued','running','starting']){
    assert(working({status}));assert.equal(statusFor(p,{id:'x',status},'x'),status==='waiting'?'await':status);
  }
  assert.equal(statusFor(p,{id:'y',status:'complete'},'x'),'unread');
  assert.equal(statusFor(p,{id:'y',status:'complete'},'y'),'waiting');
  assert.equal(statusFor({status:'done'},{id:'y',status:'complete'}),'done');
});
test('recognition requires confirmation on the project canvas, with manual opt-out',()=>{
  const prefs={};hasProjectCanvas(prefs,true);
  const text='1. 核心玩法\n2. 角色建模\n3. 关卡设计\n4. 背景音乐\n5. 联机体验';
  const turns=[{id:'root',user:{text:'还有哪些问题？'},assistant:{text}},{id:'choice',user:{text:'先看第二个。'}}];
  assert.equal(choices(text).length,5);
  assert.equal(topicMode(prefs),'ask');assert.deepEqual(prefs,{});
  const proposal=discussion(turns,[],null,topicMode(prefs));
  assert.equal(proposal.groups.length,0);
  assert.equal(possibleShifts(turns,proposal)[0].title,'角色建模');
  prefs.discussionMode='manual';
  assert.equal(possibleShifts(turns,discussion(turns,[],null,topicMode(prefs))).length,0);
});
