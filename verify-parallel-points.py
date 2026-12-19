"""Deterministic gates exercise simultaneous work, without sending to real users or models."""
import json
from pathlib import Path
import runpy
from threading import Event, Lock
import time
import unittest
from unittest.mock import patch
from uuid import uuid4
from attachments import Store

import parallel_points
fixtures=runpy.run_path(str(Path(__file__).with_name('verify-coordinator.py')))


class Tests(unittest.TestCase):
    def setUp(self):
        h=self.h=fixtures['Test']()
        h.setUp()
        self.addCleanup(h.doCleanups)
        self.calls={}
        self.done={}
        self.guard=Lock()
        self.replies={}
        self.b=h.book
        self.b.run=self.answer
        self.stages=['root']+h.do('branch',items=[{'title':name} for name in ('音效','画面','关卡','故事')])['created']
        self.addCleanup(self.drain)

    def drain(self):
        for gate in list(self.done.values()):
            gate.set()
        self.until(lambda:not self.b.working)

    def until(self,test):
        limit=time.monotonic()+5
        while time.monotonic()<limit:
            matched=test()
            if matched:
                return matched
            time.sleep(.01)
        self.fail('事件超时 '+str([(r['input'],r['status'],r['error']) for r in self.inbox()]))

    def answer(self,model,prompt,started,**options):
        q=prompt['input']
        gate=self.done.setdefault(q,Event())
        started()
        with self.guard:
            self.calls[q]=prompt
        if not gate.wait(8) or q in self.replies:
            raise ValueError('模型中断')
        return q+'分析'

    def inbox(self):
        return self.b.read('A',thread=self.h.thread)['inbox']

    def body(self,q='输入',**data):
        return self.h.command('original',thread=self.h.thread,model=self.h.native.model,text=q,parallel=True,
                 expected=self.h.native.latest['id'],**data)

    def batch(self,n):
        return self.body(items=[dict(point=p,text='问题'+str(i)) for i,p in enumerate(self.stages[:n],1)])

    def overlap(self,n):
        body=self.batch(n)
        result=self.b.change(body)
        self.assertEqual(result,self.b.change(body))
        self.until(lambda:len(self.calls)==n)
        self.assertEqual({r['status'] for r in self.inbox()},{'running'})
        self.assertEqual(len(self.b.working),n)
        for i in range(n,1,-1):
            self.done['问题'+str(i)].set()
            self.until(lambda:sum(bool(r['thought']['analysis']) for r in self.inbox())==n-i+1)
            self.assertFalse(self.h.sends())
        self.assertEqual(self.inbox()[-1]['status'],'running')
        self.done['问题1'].set()
        self.drain()
        self.assertEqual(len(self.h.sends()),1)
        self.assertTrue(all(r['thought']['began'] for r in self.inbox()))
        self.assertTrue(max(r['thought']['began'] for r in self.inbox())<=min(r['thought']['ended'] for r in self.inbox()))
        self.assertEqual(self.b.change(body)['accepted'],True)
        payload=json.loads(self.h.sends()[0]['input'][1]['text'].splitlines()[-1])
        self.assertEqual(len(payload['各点']),n)
        self.assertEqual(len(self.calls),n)
        return payload['各点']

    def test_five_inverted_order_and_merge(self):
        entries=self.overlap(5)
        parts=[]
        for q in entries[::-1]:
            text=q['答复标题']+'\n'+q['问题']+'正式结果'
            if q.get('可汇入'):
                text+='\n\n'+q['可汇入'][0]['汇入标题']+'\n'+q['问题']+'依据和影响已核对。'
            parts.append(text)
        self.h.finish('\n\n'.join(parts))
        state=self.h.state()
        self.assertEqual(len(state['merges']),4)
        self.assertTrue(all(r['reply'].startswith(r['input']+'正式结果') for r in self.inbox()))
        self.assertEqual({r['controller']['turn'] for r in self.inbox()},{self.h.native.turn})
        self.assertFalse(self.b.pending())

    def test_two_no_cross_talk_or_invented_receipts(self):
        self.overlap(2)
        self.h.finish('无法区分的一个回复')
        self.h.state()
        self.assertTrue(all(r['status']=='failed' and not r['reply'] and r['controller']['turn'] for r in self.inbox()))
        self.assertFalse(self.h.state()['merges'])

    def test_changed_stage_never_replays(self):
        cmd=self.batch(2)
        self.b.change(cmd)
        self.until(lambda:len(self.calls)==2)
        self.h.do('decision',text='新的决定')
        self.drain()
        self.assertTrue(all(r['status']=='failed' and r['thought']['analysis'] for r in self.inbox()))
        self.assertFalse(self.h.sends())
        self.h.restart()
        self.h.book.change(cmd)
        self.assertFalse(self.h.sends())

    def test_cancel_only_this_request(self):
        cmd=self.batch(2)
        result=self.b.change(cmd)
        self.until(lambda:len(self.calls)==2)
        self.h.do('cancel',job=result['jobs'][1])
        self.drain()
        self.assertTrue(all(r['status']=='cancelled' for r in self.inbox()))
        self.assertFalse(self.h.sends())

    def test_named_targets_same_composer_no_classifier(self):
        h=self.h
        msg='音效：调低雨声\n画面：检查配色\n关卡：调整出口'
        with patch('point_routing.classify') as ai:
            result=self.b.change(self.body(msg))
            self.assertEqual(result['points'],self.stages[1:4])
            self.until(lambda:len(self.calls)==3)
            for x in msg.splitlines():
                self.assertEqual(self.calls[x]['focus']['route'],x[:2])
                self.assertFalse(self.calls[x]['peers'])
            ai.assert_not_called()
        self.drain()
        self.assertEqual(h.sends()[0]['input'][0]['text'],msg)
        self.assertEqual(len(h.sends()),1)

    def test_idle_named_target_one_official_no_extra_model(self):
        h=self.h
        result=self.b.change(self.body('@音效 把雨声调低'))
        self.assertEqual(result['points'],[self.stages[1]])
        self.assertTrue(result['accepted'])
        self.assertFalse(self.calls)
        self.assertEqual(len(h.sends()),1)

    def test_late_decision_cannot_freeze_next_question_and_cancel_just_one(self):
        wait,started=Event(),Event()
        def decide(*args,**kwargs):
            started.set()
            wait.wait(6)
            return dict(route='both',one=[0],two=[1],question='')
        with patch('point_routing.classify',side_effect=decide):
            try:
                first=self.body('音效换成雨声。画面换成黑白。')
                a=self.b.change(first)
                self.assertEqual(self.b.change(first),a)
                self.assertTrue(started.wait(2))
                self.assertTrue(a['routing'])
                b=self.b.change(self.body('另一个要求'))
                self.until(lambda:'另一个要求' in self.calls)
                self.h.do('cancel',job=b['jobs'][0])
            finally:
                wait.set()
            self.until(lambda:len(self.calls)==3)
        self.drain()
        self.assertEqual(len(self.h.sends()),1)
        self.assertEqual(self.h.sends()[0]['input'][0]['text'],first['text'])
        self.assertEqual({x['input']:x['status'] for x in self.inbox()}['另一个要求'],'cancelled')
        self.assertEqual(self.b.change(first)['points'],self.stages[1:3])

    def test_cancel_classifier_no_delayed_send(self):
        wait,started=Event(),Event()
        def decide(*args,**kwargs):
            started.set()
            wait.wait(5)
            return dict(route='current',one=[],two=[],question='')
        with patch('point_routing.classify',side_effect=decide):
            a=self.b.change(self.body('音效与画面有何关联？'))
            try:
                self.assertTrue(started.wait(2))
                self.h.do('cancel',job=a['jobs'][0])
            finally:
                wait.set()
            self.drain()
        self.assertEqual(self.inbox()[0]['status'],'cancelled')
        self.assertFalse(self.h.sends())

    def test_borrow_keeps_receiver_and_context(self):
        body=self.body('音效借鉴画面的节奏来设计')
        with patch('point_routing.classify',return_value=dict(route='borrowOne',one=[],two=[],question='')):
            self.b.change(body)
            self.until(lambda:self.calls)
        self.assertIn('画面',self.calls[body['text']]['borrow'])
        self.assertEqual([r['stage'] for r in self.inbox()],[self.stages[1]])
        self.drain()
        self.assertEqual(len(self.h.sends()),1)

    def test_collaboration_scope(self):
        body=self.body('音效和画面共同做一个片头')
        seen=[]
        def infer(model,prompt,started,**kwargs):
            seen.append(prompt)
            return self.answer(model,prompt,started)
        self.b.run=infer
        with patch('point_routing.classify',return_value=dict(route='cooperate',one=[],two=[],question='')):
            self.b.change(body)
            self.until(lambda:len(seen)==2)
        self.assertEqual({p['focus']['route'] for p in seen},{'音效','画面'})
        self.assertTrue(all(len(p['peers'])==1 and p['peers'][0]['route']!=p['focus']['route'] for p in seen))
        self.assertNotIn('关卡',str(seen))
        self.drain()
        self.assertEqual(len(self.h.sends()),1)

    def test_ambiguity_refuses_without_quota_retry(self):
        cmd=self.body('音效和画面先处理那个')
        with patch('point_routing.classify',return_value=dict(route='ask',one=[],two=[],question='哪个先做？')) as model:
            result=self.b.change(cmd)
            self.drain()
            self.assertEqual(self.b.change(cmd),result)
            self.assertEqual(model.call_count,1)
        self.assertIn('哪个先做',self.inbox()[0]['error'])
        self.assertFalse(self.calls or self.h.sends())

    def test_dependency_waits_actual_and_passes_reply(self):
        body=self.body('先做音效。再根据结果做画面。')
        with patch('point_routing.classify',return_value=dict(route='oneThenTwo',one=[0],two=[1],question='')):
            self.b.change(body)
            self.drain()
        h=self.h
        self.assertEqual(len(h.sends()),1)
        self.assertNotIn('画面',h.sends()[0]['input'][0]['text'])
        h.finish('正式回件：海风持续三秒')
        h.native.turn=str(uuid4())
        h.state()
        self.assertEqual(len(h.sends()),2,h.state()['last'])
        self.assertIn('海风持续三秒',h.sends()[1]['input'][1]['text'])
        self.assertNotIn('先做音效',h.sends()[1]['input'][0]['text'])
        self.assertFalse(self.calls)

    def share(self):
        h=self.h
        queued={}
        def accepted(project,thread,expected,nonce,text,background):
            queued[nonce]=(text,background)
            return {'status':'queued','queueId':nonce,'threadId':thread}
        h.client.queue_original=accepted
        h.client.queue_status=lambda t,e,n,q,u:dict(threadId=t,status='queued',queueId=q)
        h.client.history=lambda t:dict(status='running',threadId=t,turnId=h.native.previous,
            modelSettings={'model':h.native.model},capabilities={'send':False})
        self.b.control.writer_state=lambda t:'occupied'
        return queued

    def final_receipt(self,job,reply):
        h=self.h
        turn=str(uuid4())
        self.b.control.record(job,h.thread,h.native.previous,dict(threadId=h.thread,status='complete',turnId=turn,
            actualModel=h.native.model,messages=[
                dict(role='user',id='source',text='用户原话',turnId=turn),
                dict(role='assistant',id='answer',text=reply,turnId=turn)]))

    def test_concurrent_official_merges_do_not_cancel_unrelated_siblings(self):
        queued=self.share()
        jobs={}
        for name in ('音效','画面','关卡'):
            msg=name+'：请做一次检查'
            jobs[name]=self.b.change(self.body(msg))['jobs'][0]
        self.until(lambda:len(self.calls)==3)
        for name in ('音效','画面'):
            self.done[name+'：请做一次检查'].set()
        self.until(lambda:len(queued)==2)
        for name in ('画面','音效','关卡'):
            if name=='关卡':
                self.done[name+'：请做一次检查'].set()
                self.drain()
                self.assertEqual(len(queued),3)
            self.final_receipt(jobs[name],name+'已核对。\n\n### 汇入主线 · '+name+'\n已确认'+name+'的结论。')
        m=self.h.state()['merges']
        self.assertEqual([r['decisionJob'] for r in m],[jobs[k] for k in ('画面','音效','关卡')])
        self.assertFalse(self.b.pending())

    def test_retains_unrelated_drafts_independent_cancellation_and_cap(self):
        queued=self.share()
        jobs=[self.b.change(self.body('并发'+str(n)))['jobs'][0] for n in range(6)]
        self.until(lambda:len(self.calls)==5)
        self.assertEqual([r['status'] for r in self.inbox() if r['id']==jobs[5]],['queued'])
        with self.assertRaisesRegex(ValueError,'正在处理'):
            self.b.change(self.body('并发3'))
        self.h.do('cancel',job=jobs[3])
        self.done['并发3'].set()
        self.until(lambda:len(self.calls)==6)
        self.drain()
        self.assertEqual(len(queued),5)
        self.assertNotIn(jobs[3],queued)

    def test_same_instruction_different_files(self):
        queued=self.share()
        h=self.h
        store=h.client.attachments=Store(h.path/'isolated-files')
        ids=[store.stage(('档案'+str(i)).encode(),'附件'+str(i)+'.txt','text/plain')['id'] for i in range(2)]
        def receive(k,t,e,n,text,background,attachment_ids=None):
            queued[n]=attachment_ids
            return dict(threadId=t,status='queued',queueId=n)
        h.client.queue_original=receive
        sent=[]
        for value in ids:
            body=self.body('检查这份',attachments=[value])
            sent.append(self.b.change(body)['jobs'][0])
            self.assertEqual(self.b.change(body)['jobs'][0],sent[-1])
        with self.assertRaisesRegex(ValueError,'正在处理'):
            self.b.change(self.body('检查这份',attachments=[ids[0]]))
        self.until(lambda:len([r for r in self.inbox() if r['status']=='running'])==2)
        self.drain()
        self.assertEqual(queued,dict(zip(sent,([ids[0]],[ids[1]]))))
        rows={r['id']:r for r in self.inbox()}
        self.assertEqual([rows[j]['files'][0]['name'] for j in sent],['附件0.txt','附件1.txt'])
        self.assertNotIn('档案',str(self.calls))
        self.assertNotIn('附件0.txt',str(self.calls))
        for value in ids:
            result=self.b.change(self.body('',attachments=[value]))
            self.assertTrue(result['accepted'])
            self.assertEqual(queued[result['jobs'][0]],[value])
        self.assertNotIn('',self.calls)

    def test_main_a_live_b_c_then_follow_b_without_switching_or_finishing_a(self):
        queued=self.share()
        results={}
        for name in 'ABC':
            results[name]=self.b.change(self.body(name))
        self.until(lambda:len(self.calls)==3)
        self.assertTrue(all(r['stage']=='root' and r['status']=='running' for r in self.inbox()))
        self.done['B'].set()
        self.until(lambda:len(queued)==1)
        r=next(r for r in self.inbox() if r['input']=='B')
        self.assertEqual(r['thought']['analysis'],'B分析')
        extra=self.body('追问',replyTo=r['id'])
        self.b.change(extra)
        self.until(lambda:'追问' in self.calls)
        self.assertEqual(self.calls['追问']['follow_up']['并行分析'],'B分析')
        self.assertNotIn('A分析',str(self.calls['追问']))
        self.done['追问'].set()
        self.until(lambda:len(queued)==2)
        self.assertEqual(next(r for r in self.inbox() if r['input']=='追问')['thought']['analysis'],'追问分析')
        self.assertEqual({r['input'] for r in self.inbox() if r['status']=='running'},{'A','C'})
        self.assertEqual(self.b.read('A',thread='别的聊天')['inbox'],[])
        self.assertEqual(len(self.b.read('A')['routes']),5)
        self.drain()
        self.assertEqual(len(queued),4)

if __name__=='__main__':
    unittest.main(verbosity=2)
