"""Isolated project ledger. No network, no native writes and no real model."""
import json
from pathlib import Path
from threading import Event, RLock, Barrier
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from time import monotonic, sleep
import unittest
from uuid import uuid4

from project_book import ProjectBook


class Test(unittest.TestCase):
    def setUp(self):
        area=TemporaryDirectory()
        self.addCleanup(area.cleanup)
        self.path=Path(area.name)/'book.sqlite3'
        self.catalog=SimpleNamespace(lock=RLock(), project_cache=[
            {'id':'A','source':'codex','title':'海岛试玩'}, {'id':'B','source':'codex','title':'另一项目'}],
            cache={'A':{'chat':{'title':'玩法'},'worker':{'executionOnly':True}},'B':{}},
            reference=lambda thread,turn,with_anchor=False:{'message':'user-message' if with_anchor else '','user':'已核对的原话','assistant':'当时的答复'})
        self.calls=[]
        self.block=Event()
        self.block.set()
        self.sync=None
        self.service=ProjectBook(self.path,self.catalog,None,self.runner)
        self.addCleanup(self.stop)

    def stop(self):
        self.block.set()
        self.idle()
        self.service.close()

    def runner(self,model,prompt,started):
        started()
        self.calls.append(prompt)
        if self.sync:
            self.sync.wait(4)
        if not self.block.wait(5) or prompt['input']=='出错':
            raise RuntimeError()
        return '答复：'+prompt['input']

    def idle(self):
        end=monotonic()+7
        while self.service.working and monotonic()<end:
            sleep(.02)
        self.assertFalse(self.service.working)

    def state(self,key='A'):
        return self.service.read(key)

    def body(self,action,code='root',key='A',**extras):
        return dict(action=action,point=code,project=key,revision=self.state(key)['revision'],
                    request=str(uuid4()),confirm=True,**extras)

    def do(self,*args,**kwargs):
        return self.service.change(self.body(*args,**kwargs))

    def routes(self):
        return self.do('branch',items=[{'title':name} for name in ['音乐','动效','建模','配色','联机']])['created']

    def think(self,mode,*rows,**options):
        return self.do('discuss',mode=mode,model='mock',items=[dict(point=p,text=t) for p,t in rows],**options)

    def test_old_note_uses_exact_link_never_latest_and_does_not_rewrite(self):
        a=self.routes()[0]
        job=self.think('single',(a,'最初讨论，尚未派发'))['jobs'][0]
        self.idle()
        with self.assertRaises(ValueError):
            self.do('merge',a,target='root',job=job,result='1')
        self.do('merge',a,target='root',job=job,result='原记录')
        with self.service.db(True) as db:
            graph,rev=self.service.graph(db,'A','')
            graph['merges'][0]['result']='1'
            db.execute('UPDATE board SET graph=? WHERE project=?',(json.dumps(graph),'A'))
        self.think('single',(a,'更新的讨论'))
        self.idle()
        m,=self.state()['merges']
        self.assertEqual(m['linkedReply'],'答复：最初讨论，尚未派发')
        self.assertEqual(m['linkedMode'],'single')
        with self.service.db() as db:
            self.assertEqual(self.service.graph(db,'A',''),(graph,rev))
            self.assertFalse(self.service.context(db,'A',graph,'root')['adopted'])
            self.assertFalse(self.service.offer(db,'A',graph,'root','unrelated-chat'))

    def test_single_ai_uses_own_reply_only(self):
        a=self.routes()[0]
        def decide(model,prompt,started):
            started()
            self.calls.append(prompt)
            return '### 汇入主线 · 音乐\n主线采用温和的木琴音色，录制仍待完成。'
        self.service.run=decide
        job=self.think('single',(a,'把选定的音色带回主线'))['jobs'][0]
        self.idle()
        self.assertIn('### 汇入主线 · 音乐',self.calls[0]['adoption'])
        self.assertNotIn('_adoption',self.calls[0])
        m,=self.state()['merges']
        self.assertEqual(m['decisionJob'],job)
        self.assertEqual(m['result'],'主线采用温和的木琴音色，录制仍待完成。')

    def test_repeated_merges_from_one_permanent_route_and_restart(self):
        self.do('edit',goal='做一款能玩的游戏',issue='还缺试玩')
        main=self.do('advance',goal='第一版试玩',result='确定玩法')['point']
        music=self.do('branch',main,items=[{'title':'音乐','goal':'第一关配乐'}])['point']
        self.do('merge',music,target=main,result='短笛主题',version='1.0')
        another=self.do('advance',main,goal='第二关')['point']
        more=self.do('advance',music,goal='第二关配乐')['point']
        self.do('merge',more,target=another,result='夜景版本',version='2.0')
        st=ProjectBook(self.path,self.catalog,None,self.runner).read('A')
        self.assertEqual(len(st['routes']),2)
        self.assertEqual(st['points'][-1]['route'],st['points'][2]['route'])
        self.assertEqual(st['points'][-1]['status'],'open')
        self.assertEqual([(m['from'],m['to']) for m in st['merges']],[(music,main),(more,another)])
        self.assertEqual(self.calls,[])
        self.do('unmerge',more,merge=st['merges'][-1]['id'])
        self.assertEqual((len(self.state()['points']),len(self.state()['merges'])),(5,1))

    def test_origin_and_directed_adoption_context(self):
        self.think('single',('root','应该先做哪几件事'))
        self.idle()
        job=self.state()['last'][0]['id']
        a,b=self.do('branch',items=[{'title':'灯塔'},{'title':'音乐'}],originJob=job,
                    ref={'thread':'chat','turn':'choice'},originRef={'thread':'chat','turn':'origin'})['created']
        root=self.state()['points'][0]
        self.assertEqual(root['refs'][0]['message'],'user-message')
        self.assertEqual(root['refs'][0]['turn'],'origin')
        self.assertEqual(self.state()['points'][1]['refs'][0]['turn'],'choice')
        self.do('branch',items=[{'title':'配色'},{'title':'调研'}],refFor='调研',
                ref={'thread':'chat','turn':'selected'},originRef={'thread':'chat','turn':'origin'})
        self.assertFalse(self.state()['points'][-2]['refs'])
        self.assertEqual(self.state()['points'][-1]['refs'][0]['turn'],'selected')
        with self.assertRaises(ValueError):
            self.do('branch',b,items=[{'title':'转向了'}],originJob=job)
        self.think('single',(b,'怎么先做旋律'))
        self.idle()
        self.assertEqual(self.calls[-1]['focus']['source_discussion']['question'],'应该先做哪几件事')
        self.do('merge',b,target='root',result='采用木琴')
        trial=self.do('advance',goal='第二版试玩')['point']
        self.think('single',(trial,'有什么进展'))
        self.idle()
        self.assertEqual(self.calls[-1]['focus']['previous_results'][0]['result'],'采用木琴')

    def test_sibling_reply_links_do_not_follow_newer_jobs(self):
        a,b,c,*_=self.routes()
        result=self.think('parallel',(a,'音乐'),(b,'动效'),(c,'建模'))
        self.idle()
        self.think('single',(c,'后来的一轮'))
        self.idle()
        link=self.service.read('A',a)['items'][0]['related']
        self.assertEqual(link,{b:result['jobs'][1],c:result['jobs'][2]})
        self.assertNotEqual(link[c],self.service.read('A',c)['items'][0]['id'])
        self.assertEqual(next(j for j in self.state()['last'] if j['stage']==b)['related'][a],result['jobs'][0])

    def test_interruption_and_replay_protection(self):
        a,b,*_=self.routes()
        self.block.clear()
        first=self.body('discuss',mode='single',items=[{'point':a,'text':'开场节奏'}],model='mock')
        result=self.service.change(first)
        self.assertEqual(result,self.service.change(first))
        self.think('wait',(b,'等待开场'),peer=a,waitFor=result['jobs'][0])
        self.assertTrue(self.service.pending())
        self.service.close()
        self.block.set()
        self.idle()
        before=len(self.calls)
        fresh=ProjectBook(self.path,self.catalog,None,self.runner)
        self.assertEqual({j['status'] for j in fresh.read('A')['last']},{'interrupted'})
        self.assertFalse(fresh.pending())
        self.assertEqual(fresh.change(first),result)
        self.assertEqual(before,len(self.calls))
        fresh.close()

    def test_rejecting_stale_model_precedes_queue(self):
        self.assertEqual(self.service.models([{'id':'selected'}]),['selected'])
        with self.assertRaises(ValueError):
            self.think('single',('root','未授权的型号'))
        self.assertFalse(self.state()['last'])
        self.assertEqual(self.calls,[])

    def test_100_turns_one_stage(self):
        self.do('edit',goal='角色面数',issue='低配设备能否流畅运行')
        for i in range(100):
            self.think('single',('root',str(i)))
            self.idle()
        self.assertEqual(len(self.state()['points']),1)
        before=None
        items=[]
        while True:
            page=self.service.read('A','root',before)
            items.extend(page['items'])
            before=page['more']
            if not before:break
        self.assertEqual([int(row['input']) for row in items],list(reversed(range(100))))
        self.assertLessEqual(len(self.calls[-1]['focus']['discussion']),4)

    def test_reference_collaborate_and_context(self):
        a,b,*_=self.routes()
        self.do('decision',b,text='动作到第七帧结束')
        self.think('reference',(a,'参考动作'),peer=b)
        self.idle()
        self.assertEqual(self.service.read('A',b)['items'],[])
        self.assertEqual(self.calls[-1]['peers'][0]['decisions'],['动作到第七帧结束'])
        self.think('collaborate',(a,'节奏'),(b,'动作'))
        self.idle()
        ra,rb=[self.service.read('A',i)['items'][0] for i in [a,b]]
        self.assertEqual((ra['batch'],ra['peers'],ra['reply']),(rb['batch'],[b],'答复：节奏'))
        self.assertEqual(rb['peers'],[a])
        self.do('merge',a,target='root',result='成品',job=ra['id'])
        self.think('single',('root','接下来做什么'))
        self.idle()
        self.assertEqual(self.calls[-1]['focus']['adopted'][0]['result'],'成品')
        self.assertNotIn('动作到第七帧',json.dumps(self.calls[-1],ensure_ascii=False))

    def test_five_concurrent_and_correct_targets(self):
        codes=self.routes()
        self.sync=Barrier(5)
        self.think('parallel',*[(p,str(i)) for i,p in enumerate(codes)])
        self.idle()
        self.assertEqual(len(self.calls),5)
        for i,p in enumerate(codes):
            self.assertEqual(self.service.read('A',p)['items'][0]['reply'],'答复：'+str(i))
        self.assertEqual(self.service.read('A','root')['items'],[])

    def test_wait_resumes_once_busy_and_atomic_reject(self):
        a,b,c,*_=self.routes()
        self.block.clear()
        ref=self.think('single',(a,'节奏'))['jobs'][0]
        self.think('wait',(b,'调整动作'),peer=a,waitFor=ref)
        with self.assertRaises(ValueError):
            self.think('parallel',(c,'不能漏发'),(b,'已有任务'))
        with self.assertRaises(ValueError):
            self.do('advance',b,goal='不应推进')
        self.block.set()
        self.idle()
        self.assertEqual([x['input'] for x in self.calls],['节奏','调整动作'])
        self.assertEqual(self.calls[-1]['requested_reply'],'答复：节奏')
        self.assertEqual(self.service.read('A',c)['items'],[])
        with self.assertRaises(ValueError):
            self.think('wait',(b,'过期'),peer=a,waitFor=ref)

    def test_cancel_and_failed_prerequisite(self):
        a,b,c,*_=self.routes()
        self.block.clear()
        ref=self.think('single',(a,'出错'))['jobs'][0]
        waiting=self.think('wait',(b,'不应执行'),peer=a,waitFor=ref)['jobs'][0]
        self.think('wait',(c,'也不应执行'),peer=a,waitFor=ref)
        self.do('cancel',job=waiting)
        self.block.set()
        self.idle()
        self.assertEqual(len(self.calls),1)
        self.assertEqual([self.service.read('A',p)['items'][0]['status'] for p in [a,b,c]],
                         ['failed','cancelled','failed'])

    def test_unconfirmed_invalid_duplicate_conflicting_and_cross_project(self):
        new=self.body('branch',items=[{'title':'配乐'}])
        with self.assertRaises(ValueError):self.service.change(new|dict(confirm=False))
        first=self.service.change(new)
        self.assertEqual(first,self.service.change(new))
        with self.assertRaises(ValueError):self.service.change(new|dict(items=[{'title':'错改'}]))
        with self.assertRaises(ValueError):self.do('branch',items=[{'title':'角色'},{'title':'配乐'}])
        with self.assertRaises(ValueError):self.do('status',first['point'],key='B',status='done')
        with self.assertRaises(ValueError):self.do('merge',first['point'],target='other',result='不应落入')
        with self.assertRaises(ValueError):self.state('unknown')
        self.assertEqual(len(self.state()['routes']),2)
        self.assertEqual(len(self.state('B')['routes']),1)
        self.assertEqual(self.calls,[])

    def test_verified_reference_not_worker_or_forged_quote(self):
        ref={'thread':'chat','turn':'id','user':'伪造原话'}
        self.do('attach',ref=ref)
        self.do('attach',ref=ref)
        self.assertEqual([s['user'] for s in self.state()['points'][0]['refs']],['已核对的原话'])
        for bad in ['worker','other']:
            with self.assertRaises(ValueError):self.do('attach',ref=ref|dict(thread=bad))
        with self.assertRaises(ValueError):self.do('attach',key='B',ref=ref)
        self.do('detach',thread='chat',turn='id')
        self.assertFalse(self.state()['points'][0]['refs'])


if __name__=='__main__':
    unittest.main(verbosity=2)
