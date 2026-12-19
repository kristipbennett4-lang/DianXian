import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import test from 'node:test';

const source=await readFile(new URL('./site/turn-index.js',import.meta.url));
const {recordKey,routeRow,anchor,statusOf,draftRows,filterRows,excerpt,matchingMessage,sourceHits,previewText,bookmarkList,draftTextBackup,navigationRows}=await import('data:text/javascript;base64,'+source.toString('base64'));
const lane={threadId:'A',projectId:'park',title:'河畔',projectTitle:'导航',source:'codex'};
const row=()=>routeRow(lane,{id:'first',user:{id:'q',text:'入口 ＡＢ１２',truncated:true},
  assistant:{id:'a',text:'原回复 <script>样例</script>',artifacts:[{name:'北门.png'}]},
  attachments:[{name:'地图.pdf'},{name:'地图.pdf'}],status:'completed'},{goal:'核对方向'});

test('thread and turn identify siblings even with punctuation or shared histories',()=>{
  assert.notEqual(recordKey('A','first'),recordKey('B','first'));
  assert.notEqual(recordKey('A/b','c'),recordKey('A','b/c'));
  assert.deepEqual(JSON.parse(recordKey('A"','🪴')),['A"','🪴']);
});
test('anchor omits text, artifacts, search cache and status',()=>{
  const value=row();
  filterRows([value],'ab12');
  const stored=JSON.stringify(anchor(value));
  assert.doesNotMatch(stored,/入口|原回复|北门|地图|tokens|completed|script|核对方向/);
  assert.equal(anchor(value).message,'q');
  assert.equal(value.truncated,true);
  assert.deepEqual(value.names,['地图.pdf','北门.png']);
});
test('all terms in any order, compatibility characters, accents and literal queries',()=>{
  const value={...row(),bookmark:{note:'Café 现场',pending:true}};
  const check=(q,filter)=>filterRows([value],q,filter).length;
  assert.equal(check('ab12 导航 地图 Café 原回复','files'),1);
  assert.equal(check('cafe\u0301 <script> .PDF','saved'),1);
  assert.equal(check('.*','pending'),0);
  assert.equal(check('ab12 不存在'),0);
  assert.equal(check('  ','attention'),1);
  assert.equal(check('','running'),0);
});
test('no status inference from reply contents',()=>{
  assert.deepEqual(statusOf(undefined),{kind:'unknown',label:''});
  assert.equal(statusOf('unknown').label,'');
  assert.equal(statusOf('completed').label,'回合结束');
  for(const flag of ['inProgress','running','active'])assert.equal(statusOf(flag).kind,'running');
  for(const flag of ['failed','waiting','cancelled','interrupted'])assert.equal(statusOf(flag).kind,'attention');
});
test('drafts include attachment-only and old records, with no collision between projects and slots',()=>{
  const newer=recordKey('new','park'),old=recordKey('A',''),file=recordKey('B','first');
  const draft=draftRows({drafts:{[newer]:'新首轮',[old]:'旧草稿','null':'discard','broken':'discard'},
    draftAttachments:{[file]:[{name:'现场照片.jpeg'}]},draftLocations:{[file]:{modified:200},[newer]:{modified:100}}});
  assert.equal(draft.length,3);
  assert.equal(draft[0].thread,'B');
  assert.equal(draft[1].project,'park');
  assert.equal(draft[2].turn,'');
  assert.equal(filterRows(draft,'现场 jpeg','point').length,1);
  assert.equal(filterRows(draft,'','new').length,1);
});
test('summary limits count Unicode code points',()=>{
  assert.equal(excerpt('   🪴🪴\t🪴 more',4),'🪴🪴 🪴');
});
test('only explicit bookmark fields appear in a copied list',()=>{
  const value=row();
  const main={...anchor(value),label:'核对日期',note:'现场对照\n周六再看',pending:true};
  const plain={...main,label:'路标',note:'',pending:false};
  assert.equal(bookmarkList([{...value,bookmark:plain},{...value,bookmark:main},{text:'私人草稿'}]),
    '## 待跟进\n\n- [ ] 核对日期\n  - 导航 · 河畔\n  - 现场对照\n  - 周六再看\n\n## 收藏\n\n- 路标\n  - 导航 · 河畔');
});
test('normalized highlights preserve literal text, combining marks and emoji',()=>{
  const source='🪴 ＡＢ１２ a+b [c] Cafe\u0301 ﬁ';
  const groups=sourceHits(source,'ab12 CAFÉ [c] a+b fi').map(([a,b])=>source.slice(a,b));
  assert.deepEqual(groups,['ＡＢ１２','a+b','[c]','Cafe\u0301','ﬁ']);
  assert.equal(sourceHits('一'.repeat(3500),'一').length,80);
  assert.equal(sourceHits('€€€','.').length,0);
});
test('a match near the end of a long intermediate reply retains the exact item ID',()=>{
  const text='🪴'.repeat(4300)+'全角编号 Ｓ７';
  const part={id:'progress',role:'assistant',text};
  const value={...row(),earlier:[part]};
  assert.equal(filterRows([value],'地图 s7').length,1);
  assert.equal(matchingMessage(value,'地图 s7').id,'progress');
  assert.equal(matchingMessage(value,'原回复').id,'a');
  assert.equal(matchingMessage(value,'入口').id,'q');
  const preview=previewText(text,'s7');
  assert.match(preview,/全角编号 Ｓ７/);
  assert.equal(Buffer.from(preview).toString(),preview);
  assert.ok(preview.length<3503);
});
test('text backup preserves Unicode, whitespace and attachment-only rows and excludes other metadata',()=>{
  const rows=draftRows({drafts:{'["abc","one"]':'  问题\n第二行 🪴  '},
    draftAttachments:{'["abc","one"]':[{id:'secret',name:'图示.png',path:'/private/raw.png'}],
      '["new","project-secret"]':[{id:'file-secret',name:'导览.pdf'}]},
    draftLocations:{'["abc","one"]':{title:'原聊天',projectTitle:'项目',message:'hidden-id'}}});
  const exported=draftTextBackup([...rows,{draft:false,text:'隐藏回复'}]);
  assert.equal(exported.count,2);
  assert.ok(exported.text.includes('  问题\n第二行 🪴  '));
  for(const value of ['点上草稿','新聊天草稿','项目 · 原聊天','图示.png','导览.pdf','（仅附件）'])assert.ok(exported.text.includes(value));
  for(const value of ['private','secret','abc','hidden-id','隐藏回复'])assert.ok(!exported.text.includes(value));
  assert.equal(draftTextBackup([]),null);
});
test('navigation reads one page until filtering, preserves order and looks across every lane',()=>{
  const first={id:'a',turns:Array.from({length:130},(_,i)=>i+1)};
  const lanes=[{id:'empty',turns:[]},first,{id:'b',turns:[200,201]}];
  let made=0;
  const rows=navigationRows(lanes,(lane,turn)=>{made++;return {title:lane.id,text:'第'+turn+'步',turn};});
  assert.equal(rows.length,132);
  assert.equal(made,0);
  first.turns.push(131);
  assert.equal(filterRows(rows,'','').at(59).turn,71);
  assert.equal(made,60);
  assert.equal(rows.at(0).turn,130);
  assert.equal(rows.findIndex(r=>r.turn===121),9);
  assert.equal(made,60);
  assert.equal(rows.at(130).turn,201);
  assert.equal(rows.at(131).turn,200);
  assert.equal(rows.at(132),undefined);
  assert.equal(filterRows(rows,'b 第200步','')[0].turn,200);
  assert.equal(made,132);
  assert.equal(navigationRows([],()=>{throw Error('unexpected')}).filter(()=>true).length,0);
});
