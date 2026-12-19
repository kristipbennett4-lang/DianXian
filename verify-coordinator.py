"""Project controller against the real send journal with only a simulated app-server."""
from importlib.util import spec_from_file_location, module_from_spec
from pathlib import Path
from coordinator import overview
from tempfile import TemporaryDirectory
from unittest.mock import patch
import unittest
from uuid import uuid4

from data import Catalog, REFERENCE_TAG, item_text
from project_book import ProjectBook

spec=spec_from_file_location('wire',Path(__file__).with_name('verify-continuation.py'))
wire=module_from_spec(spec)
spec.loader.exec_module(wire)


class Test(unittest.TestCase):
    def setUp(self):
        area=TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.path=Path(area.name)
        self.native=wire.Fixture(self.path)
        self.thread=self.native.thread
        self.client=Catalog(self.native,snapshot=self.path/'snap',journal=self.path/'sends')
        self.client.known.add(self.thread)
        self.client.project_cache=[{'id':'A','source':'codex','title':'送信试玩'},
                                   {'id':'B','source':'codex','title':'无关项目'}]
        self.client.cache={'A':{self.thread:{'source':'codex','title':'小岛探险','id':self.thread}},'B':{}}
        self.calls=[]
        self.restart()
        no_state=patch('task_routes.is_dispatched_agent',return_value=False)
        self.agents=no_state.start()
        self.addCleanup(no_state.stop)
        self.do('controller',thread=self.thread)

    def restart(self):
        if hasattr(self,'book'):
            self.book.close()
        self.book=ProjectBook(self.path/'book',self.client,None,run=self.short,owner='my-window')
        self.addCleanup(self.book.close)

    def short(self,model,prompt,started):
        started()
        self.calls.append(prompt)
        return '测试回复'

    def state(self):
        self.book.control.next_check.clear()
        return self.book.read('A')

    def command(self,action,point='root',**data):
        return {'action':action,'project':'A','point':point,'revision':self.state()['revision'],
                'request':str(uuid4()),'confirm':True,**data}

    def do(self,*args,**kwargs):
        return self.book.change(self.command(*args,**kwargs))

    def review(self,point='root',text='请核对背包。'):
        args=self.command('review',point,thread=self.thread,model=self.native.model,text=text)
        sheet=self.book.change(args)
        self.assertEqual(sheet['expected'],self.native.previous)
        return sheet,dict(args,action='control',ticket=sheet['ticket'],confirmController=True)

    def sends(self):
        return [p for method,p in self.native.calls if method=='turn/start']

    def test_original_is_bound_to_chat_stage_and_tail_and_never_resends(self):
        self.do('controller',thread='')
        a,b=self.do('branch',items=[{'title':'猫叫'},{'title':'另一个私密分支'}])['created']
        body=self.command('original',a,thread=self.thread,expected=self.native.previous,
                          model=self.native.model,effort='ultra',speed='fast',text='继续')
        for change in [dict(thread=str(uuid4())),dict(expected='stale'),dict(point='bad'),dict(revision=-1)]:
            with self.assertRaises(ValueError):
                self.book.change({**body,**change})
        self.agents.return_value=True
        with self.assertRaises(ValueError):
            self.book.change(body)
        self.agents.return_value=False
        self.assertFalse(self.sends())
        answer=self.book.change(body)
        self.assertTrue(answer['accepted'])
        self.assertEqual(answer,self.book.change(body))
        self.assertEqual(len(self.sends()),1)
        request=self.sends()[0]
        self.assertEqual(request['threadId'],self.thread)
        self.assertEqual(item_text({'type':'userMessage','content':request['input']}),'继续')
        self.assertIn('猫叫',request['input'][1]['text'])
        self.assertNotIn('私密',request['input'][1]['text'])
        self.restart()
        self.finish()
        state=self.state()
        self.assertNotIn('controller',state)
        self.assertEqual([(j['mode'],j['stage'],j['status']) for j in state['last']],[('original',a,'complete')])
        self.assertEqual(len(self.sends()),1)

    def pair(self):
        a=self.do('branch',items=[{'title':'环境音'}])['created'][0]
        return self.command('original',a,thread=self.thread,model=self.native.model,effort='ultra',
                            speed='fast',expected=self.native.previous,slots=[a,'root'],text='主线修复崩溃。音效换成海浪声。')

    def launch_pair(self):
        body=self.pair()
        with patch('point_routing.classify',return_value=dict(route='both',one=[1],two=[0],question='')) as ai:
            result=self.book.change(body)
            self.assertEqual(self.book.change(body),result)
            ai.assert_called_once()
        self.assertEqual(len(self.sends()),1)
        self.assertEqual(result['points'],['root',body['point']])
        self.assertNotIn('海浪声',self.sends()[0]['input'][0]['text'])
        current={j['stage']:j for j in self.state()['last']}
        self.assertEqual(current[body['point']]['status'],'waiting')
        self.assertEqual(current[body['point']]['related']['root'],result['jobs'][0])
        return body,result

    def test_automatic_distinct_turns_one_per_stage(self):
        body,result=self.launch_pair()
        first=self.native.turn
        self.finish()
        self.native.turn=str(uuid4())
        self.state()
        self.assertEqual(len(self.sends()),2)
        self.assertEqual({s['threadId'] for s in self.sends()},{self.thread})
        self.assertTrue(all((s['effort'],s['serviceTierForTurn'])==('ultra','priority') for s in self.sends()))
        self.assertIn('海浪声',self.sends()[1]['input'][0]['text'])
        self.assertNotIn('崩溃',self.sends()[1]['input'][0]['text'])
        self.native.mark(self.native.model)
        self.native.latest['items']=[
            {'type':'userMessage','id':'second','clientId':self.sends()[1]['clientUserMessageId'],'content':self.sends()[1]['input']},
            {'id':'answer','type':'agentMessage','text':'第二项回件'}]
        latest={j['stage']:j for j in self.state()['last']}
        self.assertEqual(latest['root']['controller']['turn'],first)
        self.assertEqual(latest[body['point']]['controller']['turn'],self.native.turn)
        self.assertEqual(latest[body['point']]['reply'],'第二项回件')
        self.assertEqual(self.book.change(body),result)
        self.assertEqual(len(self.sends()),2)

    def test_no_followup_after_cancel(self):
        body,result=self.launch_pair()
        self.do('cancel',body['point'],job=result['jobs'][1])
        self.finish()
        self.assertIn('cancelled',[j['status'] for j in self.state()['last']])
        self.assertEqual(len(self.sends()),1)

    def test_ai_adopts_once_and_undo_does_not_replay(self):
        body=self.pair()
        del body['slots']
        sent=self.book.change(body)
        self.assertIn('### 汇入主线 · 环境音',self.sends()[0]['input'][1]['text'])
        self.assertFalse(self.state()['merges'])
        self.finish('已核对。\n\n### 汇入主线 · 环境音\n试玩采用两秒海浪声，循环接缝已复听。')
        board=self.state()
        m,=board['merges']
        self.assertEqual((m['from'],m['to'],m['job'],m['decisionJob']),
                         (body['point'],'root',sent['jobs'][0],sent['jobs'][0]))
        self.assertEqual(m['result'],'试玩采用两秒海浪声，循环接缝已复听。')
        self.assertEqual(self.book.change(body),sent)
        self.restart()
        self.assertEqual(self.state()['merges'],[m])
        self.do('unmerge',body['point'],merge=m['id'])
        self.assertFalse(self.state()['merges'])
        self.assertEqual(len(self.sends()),1)

    def test_main_accepts_specific_reply_and_keeps_both_anchors(self):
        a=self.pair()['point']
        with self.book.db(True) as db:
            db.execute("""INSERT INTO job(id,project,stage,batch,mode,model,input,peers,status,reply,finished)
                VALUES('first','A',?,'batch','original','model','问题','[]','complete','海浪声已实测',2)""",(a,))
            db.execute("INSERT INTO coordinator VALUES('first','A',?,'测试','expected','turn','anchor',0,'ticket')",(self.thread,))
            graph,_=self.book.graph(db,'A','')
            self.assertFalse(self.book.offer(db,'A',graph,'root','another-thread'))
        sent=self.do('original',thread=self.thread,expected=self.native.previous,model=self.native.model,text='把海浪声方案带回主线')
        self.assertIn('海浪声已实测',self.sends()[0]['input'][1]['text'])
        self.finish('### 汇入主线 · 环境音\n主线采用实测通过的海浪声。')
        m,=self.state()['merges']
        self.assertEqual((m['job'],m['decisionJob'],m['decisionStage']),('first',sent['jobs'][0],'root'))

    def test_stale_and_unscoped_and_quoted_decisions_do_not_write(self):
        body=self.pair()
        self.do('original',body['point'],thread=self.thread,expected=self.native.previous,model=self.native.model,text='先看效果')
        self.do('decision',text='确认别的内容')
        self.finish('### 汇入主线 · 环境音\n主线采用实测通过的海浪声。')
        self.assertFalse(self.state()['merges'])
        self.assertIn('没有新增汇入',self.state()['last'][0]['error'])
        from project_book import adoption_sections
        self.assertFalse(adoption_sections('引用\n```md\n### 汇入主线 · 环境音\n主线采用实测通过的海浪声。\n```'))
        self.assertFalse(adoption_sections('### 汇入主线 · 环境音\n1'))

    def test_reviewed_control_adopts_only_scoped_final_answer(self):
        a=self.pair()['point']
        preview,body=self.review(a)
        self.assertIn('### 汇入主线 · 环境音',preview['background'])
        self.book.change(body)
        self.finish('### 汇入主线 · 错误分支\n主线采用实测通过的海浪声。')
        self.assertFalse(self.state()['merges'])

    def test_no_followup_after_restart(self):
        self.launch_pair()
        self.restart()
        self.finish()
        self.assertIn('interrupted',[j['status'] for j in self.state()['last']])
        self.assertEqual(len(self.sends()),1)

    def test_no_followup_after_failed_first(self):
        self.launch_pair()
        self.native.mark(self.native.model,'interrupted')
        self.assertEqual([j['status'] for j in self.state()['last']],['failed','failed'])
        self.assertEqual(len(self.sends()),1)

    def test_no_followup_after_revision_change(self):
        self.launch_pair()
        self.do('branch',items=[{'title':'新事项'}])
        self.finish()
        self.assertIn('failed',[j['status'] for j in self.state()['last']])
        self.assertEqual(len(self.sends()),1)

    def test_unknown_scope_bad_classifier_or_ambiguity_never_sends(self):
        body=self.pair()
        for slots in [['root','root'],['other',body['point']],[],None]:
            with self.assertRaises(ValueError):
                self.book.change(dict(body,slots=slots))
        for decision in [dict(route='both',one=[1],two=[1],question=''),
                         dict(route='both',one=[3],two=[0],question=''),
                         dict(route='ask',one=[],two=[],question='各自要做什么？'),
                         dict(route='both',one=['无关指令'],two=[1],question=''),
                         dict(route='both',one=[0],two=[1],question='',thread='other')]:
            with patch('point_routing.classify',return_value=decision),self.assertRaises(ValueError):
                self.book.change(body)
        with patch('point_routing.classify',side_effect=RuntimeError),self.assertRaises(ValueError):
            self.book.change(body)
        self.assertFalse(self.sends())
        self.assertFalse(self.state()['last'])

    def test_single_other_slot(self):
        body=self.pair()
        body['text']='只做主线。'
        with patch('point_routing.classify',return_value=dict(route='two',one=[],two=[],question='')):
            self.assertEqual(self.book.change(body)['points'],['root'])
        self.assertEqual(len(self.sends()),1)
        self.assertEqual(self.sends()[0]['input'][0]['text'],body['text'])

    def test_engine_choices_bound_to_review(self):
        args=self.command('review',thread=self.thread,model=self.native.model,text='核对',
                          effort='ultra',speed='fast')
        sheet=self.book.change(args)
        body=dict(args,action='control',ticket=sheet['ticket'],confirmController=True)
        for changed in (dict(effort='high'),dict(speed='standard'),dict(speed='unknown'),dict(effort='bad')):
            with self.assertRaises(ValueError):
                self.book.change({**body,**changed})
        self.assertFalse(self.sends())
        self.assertTrue(self.book.change(body)['accepted'])
        self.assertEqual([(x['effort'],x['serviceTierForTurn']) for x in self.sends()],[('ultra','priority')])

    def finish(self,text='确认能看清邮差的轮廓。'):
        self.native.mark(self.native.model)
        self.native.latest['items']=[
            {'id':'user-id','type':'userMessage','clientId':self.sends()[0]['clientUserMessageId'],'content':self.sends()[0]['input']},
            {'id':'m1','type':'agentMessage','text':'先检查建筑。'},
            {'id':'m2','type':'agentMessage','text':text}]

    def test_exact_review_no_draft_copy_receipt_and_adoption(self):
        self.do('edit',goal='做出海岛游戏',issue='先试玩')
        newer=self.do('advance',goal='第二版试玩',result='用手柄操作')['point']
        a,b=self.do('branch',newer,items=[{'title':'音乐'},{'title':'建模'}])['created']
        self.do('merge',a,target=newer,result='海浪声',version='v1')
        preview,body=self.review(b)
        self.assertIn('用手柄操作',preview['background'])
        self.assertIn('海浪声',preview['background'])
        self.assertFalse(self.sends())
        answer=self.book.change(body)
        self.assertTrue(answer['accepted'])
        self.assertEqual(answer,self.book.change(body))
        self.assertEqual(len(self.sends()),1)
        request=self.sends()[0]
        self.assertEqual(request['threadId'],self.thread)
        self.assertEqual(request['input'][1]['text'],preview['background'])
        self.assertTrue(request['input'][1]['text'].startswith(REFERENCE_TAG))
        self.assertEqual(item_text({'type':'userMessage','content':request['input']}),body['text'])
        with self.assertRaises(ValueError):self.book.change({**body,'request':str(uuid4())})
        with self.assertRaises(ValueError):self.do('controller',thread='')
        self.assertEqual(len(self.state()['points']),4)
        self.finish()
        board=self.state()
        self.assertEqual(len(board['merges']),1)
        self.assertEqual(board['last'][0]['controller']['message'],'user-id')
        self.assertEqual(board['last'][0]['stage'],b)
        self.assertEqual(board['last'][0]['reply'],'确认能看清邮差的轮廓。')
        self.assertEqual(board['last'][0]['status'],'complete')
        self.do('merge',b,job=answer['jobs'][0],result='轮廓已确认',target=newer)
        self.assertEqual(len(self.state()['merges']),2)
        self.do('controller',thread='')
        self.assertNotIn('controller',self.state())
        self.assertEqual(self.state()['last'][0]['controller']['thread'],self.thread)
        self.assertEqual(len(self.sends()),1)
        self.assertEqual(self.calls,[])

    def test_stale_content_stale_binding_stale_project(self):
        _,body=self.review()
        for mutation in ({'text':'改成直接发工单'},{'ticket':'oops'},{'model':'other'},{'confirmController':False},
                         {'confirm':False},{'thread':str(uuid4())},{'project':'B'}):
            with self.assertRaises(ValueError):self.book.change({**body,**mutation})
        self.do('decision',text='刚确认了新内容')
        with self.assertRaises(ValueError):self.book.change(body)
        _,body=self.review()
        self.client.cache['A'][self.thread]['title']='改过名称'
        with self.assertRaises(ValueError):self.book.change(body)
        self.assertFalse(self.sends())
        self.assertFalse(self.state()['last'])

    def test_workers_and_other_projects_are_not_controllers(self):
        self.do('controller',thread='')
        for source in ({'source':'chatgpt'},{'source':'codex','executionOnly':True}):
            self.client.cache['A'][self.thread]=source
            with self.assertRaises(ValueError):self.do('controller',thread=self.thread)
        self.client.cache['A'][self.thread]={'source':'codex'}
        self.agents.return_value=True
        with self.assertRaises(ValueError):self.do('controller',thread=self.thread)
        with self.assertRaises(ValueError):self.do('controller',thread=str(uuid4()))
        self.assertFalse(self.sends())

    def test_changed_tail_and_busy_never_switch_recipient(self):
        _,body=self.review()
        self.native.status='active'
        with self.assertRaises(ValueError):self.book.change(body)
        self.native.status='idle'
        self.native.latest['id']=str(uuid4())
        self.native.lifecycle(self.native.latest['id'],'task_complete')
        with self.assertRaises(ValueError):self.book.change(body)
        self.assertFalse(self.sends())

    def test_acknowledgement_loss_and_restart_only_poll_receipt(self):
        _,body=self.review()
        self.native.lose=True
        self.assertFalse(self.book.change(body)['accepted'])
        self.finish()
        self.restart()
        self.assertEqual(self.state()['last'][0]['status'],'complete')
        self.book.change(body)
        self.assertEqual(len(self.sends()),1)

    def test_no_journal_before_crash_preserves_question_and_unblocks_manual_choice(self):
        _,body=self.review()
        with patch.object(self.client,'send',side_effect=RuntimeError('no insert')):
            self.book.change(body)
        self.assertFalse(self.sends())
        self.restart()
        self.book.control.created+=1
        point=self.state()['last'][0]
        self.assertEqual((point['input'],point['status']),(body['text'],'failed'))
        self.assertFalse(self.sends())
        self.assertFalse(self.book.pending())

    def test_no_changing_closed_or_wrong_point_on_resume(self):
        self.do('controller',thread='')
        data={'user':'看上一版','assistant':'回到主线','message':'anchor'}
        with patch.object(self.client,'reference',return_value=data):
            ref={'thread':self.thread,'turn':self.native.previous}
            with self.assertRaises(ValueError):
                self.do('controller',thread=self.thread,goal='已绑定',ref=ref,anchor='wrong')
            self.assertNotIn('controller',self.state())
            self.do('controller',thread=self.thread,goal='原来的目标',ref=ref,anchor='anchor')
            self.do('controller',thread='')
            with self.assertRaises(ValueError):
                self.do('controller',thread=self.thread,goal='新的目标',ref=ref,anchor='anchor')
            self.assertEqual(self.state()['points'][0]['goal'],'原来的目标')
            self.assertFalse(self.sends())

    def test_partial_is_scoped_ephemeral_and_unavailable_after_an_interrupt(self):
        _,body=self.review()
        result=self.book.change(body)
        job=result['jobs'][0]
        self.native.latest['items'].append({'type':'fileChange','id':'work','status':'inProgress'})
        stream={'partial':'工作预览','streamItem':'part-1','status':'inProgress'}
        self.native.observed=lambda *args:stream
        snapshot=self.state()['last'][0]
        self.assertEqual(snapshot['progress'],{'text':'工作预览','label':'修改文件','canInterrupt':True})
        self.assertIsNone(snapshot['reply'])
        with self.book.db() as db:
            self.assertNotIn('工作预览',str(dict(db.execute('SELECT * FROM job WHERE id=?',(job,)).fetchone())))
        with self.assertRaises(ValueError):
            self.do('advance',goal='不能采纳半条消息')
        with self.assertRaises(wire.SourceUnavailable):
            self.client.interrupt(self.thread,self.native.turn,'some-other-window')
        self.client.interrupt(self.thread,self.native.turn,'my-window')
        self.client.interrupt(self.thread,self.native.turn,'my-window')
        stream.clear()
        completed=self.state()['last'][0]
        self.assertEqual(completed['status'],'failed')
        self.assertNotIn('progress',completed)
        self.assertEqual(len([m for m,p in self.native.calls if m=='turn/interrupt']),1)
        self.assertEqual(len(self.sends()),1)

    def test_partial_for_wrong_turn_is_not_exposed(self):
        _,body=self.review()
        self.book.change(body)
        receipt={'threadId':self.thread,'turnId':self.native.turn,'status':'running','canInterrupt':False,
                 'streamingMessage':{'role':'assistant','turnId':'unrelated','text':'其他聊天回复'},
                 'messages':[{'turnId':'unrelated','role':'assistant','text':'错误内容'}]}
        with patch.object(self.client,'send_status',return_value=receipt):
            entry=self.state()['last'][0]
        self.assertEqual(entry['progress']['text'],'')
        self.assertFalse(entry['progress']['canInterrupt'])
        self.finish()
        self.assertNotIn('progress',self.state()['last'][0])

    def test_scope_does_not_transfer_sibling_decisions_or_unfinished_ideas(self):
        a,b=self.do('branch',items=[{'title':'音乐'},{'title':'角色建模'}])['created']
        self.do('decision',a,text='音量暂定为六成')
        self.do('edit',a,title='音乐',goal='铃声',issue='高频刺耳')
        self.do('status',a,status='blocked')
        self.do('decision',b,text='背包改成圆角')
        sheet,_=self.review(b)
        context=sheet['background']
        self.assertNotIn('音量暂定为六成',context)
        self.assertTrue(all(s in context for s in ('高频刺耳','受阻','背包改成圆角')))
        sheet,_=self.review(b,'现在音乐的音量有决定了吗？')
        self.assertIn('音量暂定为六成',sheet['background'])
        self.assertFalse(self.sends())

    def test_bounded_many_routes_high_priority_counts(self):
        for i in range(8):
            group=self.do('branch',items=[{'title':'问题'+str(100+i*10+j),'goal':'一'*180} for j in range(10)])['created']
            if not i:
                self.do('status',group[0],status='waiting')
        sheet,_=self.review(group[-1],'问题101的进度')
        with self.book.db() as db:
            graph,_=self.book.graph(db,'A','测试')
            context=overview(db,'A',graph,group[-1],'问题101的进度')
        self.assertEqual(sum(context['各线状态统计'].values()),81)
        self.assertEqual(len(context['各线最新进展'])+context['未展开路线数'],81)
        self.assertLess(len(sheet['background']),6500)
        self.assertTrue({'问题100','问题101','问题179','主线'}.issubset(r['路线'] for r in context['各线最新进展']))
        self.assertFalse(self.sends())


if __name__=='__main__':
    unittest.main(verbosity=2)
