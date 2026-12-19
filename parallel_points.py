"""One user submission, bounded concurrent analysis and one durable original-chat turn.

The short inferences are ephemeral, cannot use tools, and never write to the
original thread. Only the initiating process can promote their results to a
native submission. Nothing is replayed from a DB row after a restart.
"""
import json
import re
from time import time
from uuid import uuid5, NAMESPACE_URL

from data import REFERENCE_TAG
import point_execution


SCHEMA = """
CREATE TABLE IF NOT EXISTS point_thought (
    job TEXT PRIMARY KEY REFERENCES job(id), lead TEXT NOT NULL, ordinal INTEGER NOT NULL,
    thread TEXT NOT NULL, title TEXT NOT NULL, revision INTEGER NOT NULL, offer TEXT,
    heading TEXT NOT NULL, parent TEXT, effort TEXT, speed TEXT, analysis TEXT, error TEXT, began INTEGER, ended INTEGER,
    UNIQUE(lead,ordinal));
CREATE INDEX IF NOT EXISTS thought_lead ON point_thought(lead);
CREATE INDEX IF NOT EXISTS thought_thread ON point_thought(thread);
CREATE TABLE IF NOT EXISTS point_files (
    project TEXT NOT NULL, batch TEXT NOT NULL, ids TEXT NOT NULL, files TEXT NOT NULL, PRIMARY KEY(project,batch));
"""


def now():
    return int(time()*1000)


def encode(x):
    return json.dumps(x, ensure_ascii=False, separators=(',',':'))


def remember_files(db,body,request):
    # Only public attachment descriptors, never paths or extracted text.
    if body.get('attachments'):
        db.execute('INSERT OR IGNORE INTO point_files VALUES(?,?,?,?)',
                   (body['project'],request,encode(body['attachments']),encode(body['_verifiedFiles'])))


def parse_sections(answer, headings):
    """Do not guess by position, leak a neighbouring answer or adopt code examples."""
    if len(headings)==1:
        return [answer]
    if len(answer)>24000:
        return None
    current = fence = None
    sections = {}
    for line in answer.splitlines():
        token=re.match(r'^\s*(`{3,}|~{3,})',line)
        if not fence and token:
            fence=token[1]
        elif fence and line.strip().startswith(fence):
            fence=None
        elif not fence and line.strip().startswith('## '):
            current=line.strip()
            if current not in headings or current in sections:
                return None
            sections[current]=[]
            continue
        if current:
            sections[current].append(line)
    values=['\n'.join(sections.get(h,[])).strip() for h in headings]
    return values if all(values) and not fence else None


def outline(graph, code):
    p=next((p for p in graph['points'] if p['id']==code),None)
    if not p or p['status']=='done':
        raise ValueError('有阶段已经结束或不属于当前项目。')
    route=next(r for r in graph['routes'] if r['id']==p['route'])
    return p, ' '.join(route['title'].split())[:48]


def brief(db, key, graph, code, thread):
    """Only deliberate stage context and finished work from this exact chat."""
    p,name=outline(graph, code)
    past=db.execute("""SELECT j.input,j.reply FROM job j LEFT JOIN coordinator c ON c.job=j.id
      LEFT JOIN point_thought t ON t.job=j.id AND j.mode='execution'
      WHERE j.project=? AND j.stage=? AND coalesce(c.thread,t.thread)=? AND j.status='complete'
      ORDER BY j.rowid DESC LIMIT 3""",(key,code,thread)).fetchall()
    return dict(route=name,goal=p['goal'],issue=p['issue'][:500],
                decisions=[d['text'][:350] for d in p['decisions'][-4:]],
                references=[{'user':r['user'][:350],'assistant':r['assistant'][:460]}
                            for r in p['refs'] if r['thread']==thread][-2:],
                discussion=[{'question':r['input'][:420],'reply':r['reply'][:750]} for r in reversed(past)],
                adopted=[m['result'][:350] for m in graph['merges'] if code in (m['from'],m['to'])][-3:])


def history_excerpt(history):
    # Never include a partial reply, a document, a tool trace or editable text.
    # References are taken only from the verified recipient's visible history.
    rounds={}
    latest=history.get('turnId') if history.get('status')!='idle' else None
    for item in history.get('messages') or []:
        turn,role=item.get('turnId'),item.get('role')
        value=item.get('text')
        if not turn or turn==latest or role not in ('user','assistant') or not isinstance(value,str):
            continue
        if not value.strip() or value.startswith(REFERENCE_TAG):
            continue
        rounds.setdefault(turn,{})[role]=value[:400 if role=='user' else 650]
    return [(t,v) for t,v in rounds.items() if v.keys()=={'user','assistant'}][-5:]


def recent_main(db,key,thread,history,main):
    result=[]
    for turn,pair in reversed(history):
        rows=db.execute('SELECT j.stage FROM job j JOIN coordinator c ON j.id=c.job '
                        'WHERE c.project=? AND c.thread=? AND c.turn=?',(key,thread,turn)).fetchall()
        # Point history is already available as scoped discussion. Never send
        # a sibling's paragraph or multi-section response as shared context.
        if rows or any(x.get('user')==pair.get('user') for x in main['references']):
            continue
        result.append(pair)
        if len(result)>=2:
            break
    return result[::-1]


def separated(stage, value):
    """Opt-in compact shorthand in execution mode. Never split ordinary prose."""
    lines = [line.strip() for line in value.splitlines() if line.strip()]
    if len(lines)<2 or '```' in value or '~~~' in value:
        return None
    labels=[re.fullmatch(r'([A-Z])(?:分支)?\s*[:：]\s*(\S.*)',line) for line in lines]
    if not all(labels) or re.search(r'参考|借鉴|协作|配合|共同|一起|依赖|等.{0,24}(?:再|后|回)|先.{1,60}再|做完|完成后|依据.{1,24}结果',value,re.S):
        return None
    if len(set(m[1] for m in labels))!=len(lines) or len(lines)>5:
        raise ValueError('请分成 2 到 5 项，每行开头使用不同的大写字母。')
    return [(stage, line) for line in lines]


def manual(body):
    items=body.get('items')
    if (not isinstance(items,list) or not 2<=len(items)<=5 or
        any(not isinstance(x,dict) or not isinstance(x.get('point'),str) or
            not isinstance(x.get('text'),str) or not 0<len(x['text'].strip())<=5000 for x in items)
        or len({x['point'] for x in items})!=len(items) and not (
            body.get('execute') is True and all(x['point']==body.get('point') for x in items))):
        raise ValueError('请给 2 到 5 个不同的阶段分别写下要解决的事。')
    return [(x['point'],x['text'].strip()) for x in items]


def submit(control,body,request,checksum,review,tasks,collaborate=False,routing=None,ordered=False):
    execute = bool(review.get('executeRoot'))
    if execute and len(tasks)>1 and body.get('attachments'):
        raise ValueError('为避免把附件发给其他分支，请单独发给需要它的任务。')
    book=control.book
    key,thread=review['project'],review['thread']
    model=review['model']
    effort=body.get('analysisEffort') or body.get('effort') or review.get('inheritedEffort') or None
    speed=body.get('speed','standard')
    # No silent change to a cheaper model or an incompatible effort.
    desc=book.discussion_options(model,effort,speed)
    if not effort and desc:
        # Resolve only a genuine model default. Never change a selected effort.
        effort=desc.get('default_reasoning_level') or 'low'
        book.discussion_options(model,effort,speed)
    title=book.scope(key)
    stages=[code for code,_ in tasks]
    local_group = execute and len(tasks)>1 and len(set(stages))==1 and stages[0]==review['point']
    if len(stages)>5 or not local_group and len(set(stages))!=len(tasks):
        raise ValueError('需要不同的阶段。')
    ids=[str(uuid5(NAMESPACE_URL,'point-analysis:'+key+':'+request+':'+code+(':'+str(i) if local_group else '')))
         for i,code in enumerate(stages)]
    lead=ids[0]
    result=dict(jobs=ids,points=stages,revision=review['revision'],parallel=True,accepted=False)
    if execute:
        result.update(execution=True)
    with book.db(True) as db:
        consume_routing(db,routing,key,request)
        prior=db.execute('SELECT checksum,result FROM event WHERE project=? AND request=?',(key,request)).fetchone()
        if prior:
            if prior['checksum']!=checksum:
                raise ValueError('操作编号已使用。')
            return json.loads(prior['result'])
        graph,rev=book.graph(db,key,title)
        if rev!=review['revision'] or control.closed.is_set():
            raise ValueError('项目已有更新，请刷新后重新核对。')
        for code in stages:
            control.validate(db,key,graph,code,thread,direct=True,parallel=True)
        for old in db.execute('''SELECT t.lead FROM job j JOIN point_thought t ON t.job=j.id WHERE j.project=?
                      AND j.stage=? AND t.thread=? AND j.input=? AND j.status IN ('queued','waiting','running','starting')
                      AND t.parent IS ? AND t.ordinal=1 AND j.peers=? AND j.mode!='routing'
                      AND coalesce((SELECT ids FROM point_files f WHERE f.project=j.project AND f.batch=j.batch),'[]')=? ''',
                      (key,stages[0],thread,tasks[0][1],body.get('replyTo'),encode([] if local_group else stages[1:]),encode(body.get('attachments') or []))):
            same=[tuple(r) for r in db.execute('''SELECT j.stage,j.input FROM job j
                JOIN point_thought t ON t.job=j.id WHERE t.lead=? ORDER BY t.ordinal''',(old['lead'],))]
            if same==tasks:
                raise ValueError('这条问题正在处理，请在总控中看进度。')
        if body.get('replyTo'):
            if len(stages)!=1 or not isinstance(body['replyTo'],str):
                raise ValueError('请指定一条要追问的问题。')
            review['parent']=parent(db,key,thread,stages[0],body['replyTo'])
        if review.get('borrow'):
            review['reference']=borrow(db,key,graph,review)
        if body.get('attachments'):
            review['hasFiles']=True
        main=next(p for p in reversed(graph['points']) if p['route']=='main')
        packets={code:brief(db,key,graph,code,thread) for code in stages}
        for i,((stage,question),job) in enumerate(zip(tasks,ids),1):
            heading='## '+str(i)+' · '+packets[stage]['route']
            offer=book.offer(db,key,graph,stage,thread)
            if offer and len(stages)>1 and stage==main['id']:
                # Siblings must decide their own contributions on this very turn.
                offer=None
            peers=[x for x in stages if x!=stage]
            prompt={'_options':{'effort':effort,'speed':speed},
                'mode':'original-analysis','main_goal':graph['points'][0]['goal'],
                'current_stage':main['goal'],'focus':packets[stage],'input':question,
                'main_decisions':[d['text'][:300] for d in main['decisions'][-3:]],
                'peers':[packets[x] for x in peers] if collaborate else []}
            if review.get('parent'):
                prompt['follow_up']=review['parent']
                prompt['focus']={**prompt['focus'],'discussion':[]}
            elif stage==main['id']:
                prompt['recent_main']=recent_main(db,key,thread,review.get('recent',[]),packets[stage])
            if review.get('reference'):
                prompt['borrow']=review['reference']
            if review.get('hasFiles') and not execute:
                prompt['document_notice']='附件仅提交给原聊天。禁止推断文件内容，请基于文字给出可行步骤，注明附件待原聊天核对。'
            db.execute("""INSERT INTO job(id,project,stage,batch,mode,model,input,peers,status,prompt)
                        VALUES(?,?,?,?,'joint',?,?,?,'queued',?)""",
                       (job,key,stage,request,model,question,encode(peers),encode(prompt)))
            db.execute("""INSERT INTO point_thought(job,lead,ordinal,thread,title,revision,offer,heading,parent,effort,speed)
                          VALUES(?,?,?,?,?,?,?,?,?,?,?)""",(job,lead,i,thread,review['title'],rev,encode(offer),heading,
                               body.get('replyTo'),effort,speed))
            if execute:
                prompt.update(mode='point-execution')
                parent_job = body.get('replyTo')
                prerequisite = lead if ordered and i>1 else None
                if parent_job and db.execute("""SELECT 1 FROM job WHERE id=? AND mode='execution'
                         AND status IN ('waiting','queued','starting','running')""",(parent_job,)).fetchone():
                    prerequisite = parent_job
                db.execute('UPDATE job SET prompt=? WHERE id=?',(encode(prompt),job))
                point_execution.add(db,job,review,prerequisite)
        remember_files(db,body,request)
        # Request and transport details stay in memory. A reopened window can only read receipts.
        db.execute('INSERT INTO event VALUES(?,?,?,?,?)',(key,request,checksum,encode(result),now()))
    if not execute:
        with control.lock:
            control.groups[lead]=(review,request,body.get('attachments') or [])
    book.pump()
    return result


def done(book,job,answer,error):
    control=book.control
    with book.db(True) as db:
        row=db.execute('SELECT lead FROM point_thought WHERE job=?',(job,)).fetchone()
        lead=row['lead']
        if not db.execute("""UPDATE job SET status='waiting',prompt=NULL
                         WHERE id=? AND mode='joint' AND status IN ('starting','running')""",(job,)).rowcount:
            return
        db.execute('UPDATE point_thought SET analysis=?,error=?,ended=? WHERE job=?',
                   (answer,error,now(),job))
        if db.execute('SELECT 1 FROM point_thought WHERE lead=? AND ended IS NULL',(lead,)).fetchone():
            return
    with control.lock:
        group=control.groups.pop(lead,None)
    if not group:
        return
    try:
        from threading import Lock
        with control.lock:
            write=control.delivery_locks.setdefault(group[0]['thread'],Lock())
        # Only serialize the actual turn/start or queue/add. No model waits here.
        with write:
            promote(control,lead,*group)
    except Exception as e:
        # An uncertain on-wire send is reconciled by its existing journal only.
        abort(book,lead,str(e) if isinstance(e,ValueError) else '未能核对原聊天，分析已保留。请查看原聊天。')


def abort(book,lead,message):
    with book.db(True) as db:
        db.execute("""UPDATE job SET status='failed',error=?,finished=?,prompt=NULL
            WHERE id IN (SELECT job FROM point_thought WHERE lead=?) AND mode='joint'
            AND status IN ('waiting','starting','queued','running')""",(message,now(),lead))


def promote(control,lead,review,request,files):
    book=control.book
    key,thread=review['project'],review['thread']
    control.target(key,thread)
    history=book.catalog.history(thread)
    if history.get('threadId')!=thread or not history.get('turnId'):
        raise ValueError('无法核对原聊天。未发送，请核对最新内容。')
    if history['turnId']!=review['expected']:
        # Another question from this window may have been accepted while we
        # were thinking. Never skip an unrelated Desktop turn.
        with book.db() as db:
            cursor=history['turnId']
            for _ in range(20):
                if cursor==review['expected']:
                    break
                prior=db.execute('SELECT expected FROM coordinator WHERE project=? AND thread=? AND turn=? '
                      'AND pending>=0 AND job IN (SELECT job FROM point_thought WHERE ordinal=1)',
                      (key,thread,cursor)).fetchone()
                if not prior:
                    raise ValueError('分析期间原聊天已有新回合。未发送，请核对最新内容。')
                cursor=prior['expected']
            else:
                raise ValueError('原聊天有多轮更新，请先查看。')
        review=dict(review,expected=history['turnId'])
    owner=control.writer_state(thread)
    shared=owner=='occupied' or owner=='local' and history.get('status')=='running'
    if shared and (not review['shared'] and not review['canShare'] or
                   review['model']!=(history.get('modelSettings') or {}).get('model')):
        raise ValueError('原聊天设置已变化。分析已保留，请核对后再发。')
    if review['shared'] and not shared:
        settings=history.get('modelSettings') or {}
        if (history.get('status')!='idle' or settings.get('model')!=review['model'] or
            settings.get('effort')!=review.get('inheritedEffort')):
            raise ValueError('原聊天连接或设置已切换，分析保留在各点，未自动提交。')
        review=dict(review,effort=settings.get('effort'))
    review=dict(review,shared=shared)
    with book.db(True) as db:
        graph,rev=book.graph(db,key,'')
        rows=db.execute("""SELECT t.*,j.stage,j.input,j.status,j.mode FROM point_thought t JOIN job j ON j.id=t.job
                         WHERE t.lead=? ORDER BY t.ordinal""",(lead,)).fetchall()
        touched={r['stage'] for r in rows}|{review.get('borrow')}
        if (control.closed.is_set() or not rows or
            not book.unchanged_since(db,key,graph,rev,review['revision'],thread,touched) or
            any(r['mode']!='joint' or r['status']!='waiting' for r in rows)):
            raise ValueError('阶段或任务已变化，未提交原聊天。')
        # A failed thought does not cancel a user-authorized original message.
        # Its original question is retained with an explicit lack of evidence.
        packet=[]
        for r in rows:
            p,name=outline(graph,r['stage'])
            offer=json.loads(r['offer'])
            item={'阶段':p['goal'],'路线':name,'分析供核对':r['analysis'] or '分析未完成，请直接处理本题。'}
            if len(rows)>1:
                item.update({'答复标题':r['heading'],'问题':r['input'][:1800]})
            if offer:
                item['可汇入']=offer['context']
            if review.get('parent'):
                item['本轮只追问这一项']=review['parent']
            if review.get('reference'):
                item['借鉴资料']=review['reference']
            packet.append(item)
        instructions=('你是项目主控。按本轮用户原话处理。各点并行分析是参考资料，不代表授权、已执行或已验收。'
                      '核对已有分析，直接补充必要工作，避免重做。需实际操作时在本轮按授权执行，'
                      '只讨论时直接回答，不能用分析冒充执行。')
        if len(rows)>1:
            instructions+=('按各点分别答复，逐字使用每个「答复标题」单独一行作为二级标题，每个恰好一次，'
                           '不要其他二级标题。各点只写本点内容。')
        if any(x.get('可汇入') for x in packet):
            instructions+=('用户要求暂缓、只有计划或未核实的工作不要汇入。只有确定可用于主线的新结论，'
                           '才在相应答复末尾逐字单列对应的「汇入标题」，下一段写依据、采纳内容和影响。')
        context=REFERENCE_TAG+'\n'+instructions+'\n'+encode({'主线':graph['points'][0]['goal'],'各点':packet})
        if len(context)>20000:
            raise ValueError('分析内容超过原聊天可接收范围。已保存在各点，未发送。')
        review['background']=context
        for r in rows:
            job=r['job']
            db.execute("""UPDATE job SET status='starting',mode='original',started=? WHERE id=?""",(now(),job))
            db.execute("""INSERT INTO coordinator(job,project,thread,title,expected,pending,preview)
                          VALUES(?,?,?,?,?,?,?)""",(job,key,thread,review['title'],review['expected'],
                              2 if job==lead else 0, review['ticket']+':'+job))
        if shared:
            db.execute('INSERT INTO shared_queue(job) VALUES(?)',(lead,))
        with control.lock:
            control.busy.add(lead)
    receipt=control.deliver(lead,review,files)
    with book.db() as db:
        item=json.loads(db.execute('SELECT result FROM event WHERE project=? AND request=?',(key,request)).fetchone()[0])
    control.ack(item,receipt,review,key,request)


def receive(book,db,lead,state,answer,error,turn,anchor,model):
    rows=db.execute("""SELECT t.*,j.project,j.stage FROM point_thought t JOIN job j ON j.id=t.job
                     WHERE t.lead=? ORDER BY t.ordinal""",(lead,)).fetchall()
    if not rows:
        return
    sections=parse_sections(answer,[r['heading'] for r in rows]) if answer else None
    if answer and not sections:
        state='failed'
        error='原聊天已回复，但未按阶段分开。请点「定位原话」看整轮，未自动汇入。'
    for i,r in enumerate(rows):
        if r['job']!=lead:
            db.execute('UPDATE coordinator SET turn=?,anchor=? WHERE job=?',(turn,anchor,r['job']))
        db.execute('UPDATE job SET status=?,reply=?,error=?,finished=?,model=coalesce(?,model) WHERE id=?',
                   (state,sections[i][:24000] if sections else None,error,
                    None if state in ('running','starting') else now(),model,r['job']))
    if sections:
        revision=rows[0]['revision']
        for r,reply in zip(rows,sections):
            offer=json.loads(r['offer'])
            if offer and book.adopt(db,r['project'],r['stage'],r['job'],revision,offer,reply):
                revision=db.execute('SELECT revision FROM board WHERE project=?',(r['project'],)).fetchone()[0]


def decorate(db,key,rows):
    attachments={}
    batches=list({j['batch'] for j in rows})
    for pos in range(0,len(batches),300):
        subset=batches[pos:pos+300]
        marks=','.join('?' for _ in subset)
        for batch,files in db.execute(f'SELECT batch,files FROM point_files WHERE project=? AND batch IN ({marks})',
                                      [key,*subset]):
            attachments[batch]=json.loads(files)
    for j in rows:
        if j['batch'] in attachments:
            j['files']=attachments[j['batch']]
        if j['mode'] not in ('original','joint','routing','execution'):
            continue
        t=db.execute("""SELECT t.lead,t.began,t.ended,t.analysis,t.error,t.thread,t.title,t.parent,t.effort,t.speed,q.submission,
                        c.turn,c.pending FROM point_thought t LEFT JOIN shared_queue q ON q.job=t.lead
                        LEFT JOIN coordinator c ON c.job=t.lead WHERE t.job=?""",(j['id'],)).fetchone()
        if not t:
            continue
        j['thought']={k:t[k] for k in ('lead','began','ended','analysis','error','thread','title','parent','effort','speed')}
        if j['mode']=='original' and t['submission'] and not t['turn'] and t['pending']>0:
            j['controller']['queued']=True


def active(control,review,routing=None):
    with control.book.db() as db:
        return bool(db.execute("""SELECT 1 FROM job j
            LEFT JOIN coordinator c ON c.job=j.id LEFT JOIN point_thought t ON t.job=j.id
            WHERE j.project=? AND (c.thread=? OR t.thread=?) AND j.id IS NOT ? AND j.mode!='execution'
            AND j.status IN ('waiting','queued','starting','running') LIMIT 1""",
            (review['project'],review['thread'],review['thread'],routing)).fetchone())


def cancel(db,key,job):
    row=db.execute("""SELECT lead FROM point_thought t JOIN job j ON t.job=j.id
              WHERE t.job=? AND j.project=? AND j.mode IN ('joint','routing')""",(job,key)).fetchone()
    if not row:
        return None
    lead=row['lead']
    changed=db.execute("""UPDATE job SET status='cancelled',prompt=NULL,finished=?
             WHERE project=? AND mode IN ('joint','routing') AND id IN (SELECT job FROM point_thought WHERE lead=?)
             AND status IN ('queued','waiting','starting','running')""",(now(),key,lead)).rowcount
    if not changed:
        raise ValueError('已结束，请刷新查看。')
    return lead


def inbox(db,key,thread,fields):
    # Keep every active question even if the same stage has been used several times.
    return [dict(r) for r in db.execute(f"""WITH scoped AS (
          SELECT rowid AS seq,id AS jobid,status IN ('queued','waiting','starting','running') AS busy
          FROM job WHERE project=? AND id IN
          (SELECT job FROM coordinator WHERE thread=? AND project=? UNION SELECT job FROM point_thought WHERE thread=?)
        ), recent AS (SELECT jobid FROM scoped WHERE NOT busy ORDER BY seq DESC LIMIT 30)
        SELECT rowid AS cursor,{fields} FROM job WHERE id IN (
          SELECT jobid FROM scoped WHERE busy UNION ALL SELECT jobid FROM recent)
        ORDER BY (status IN ('queued','waiting','starting','running')) DESC,rowid DESC""",
       (key,thread,key,thread))]


def parent(db,key,thread,stage,job):
    row=db.execute("""SELECT j.input,j.reply,t.analysis,j.stage FROM job j
           LEFT JOIN coordinator c ON c.job=j.id LEFT JOIN point_thought t ON t.job=j.id
           WHERE j.id=? AND j.project=? AND (c.thread=? OR t.thread=?) AND
           j.status NOT IN ('failed','interrupted','cancelled')""",(job,key,thread,thread)).fetchone()
    if not row or stage!=row['stage']:
        raise ValueError('无法在这条聊天核对追问对象。草稿已保留。')
    return {'前问':row['input'][:2400],'正式答复':(row['reply'] or '')[:2200],
            '并行分析':(row['analysis'] or '')[:1500]}


def borrow(db,key,graph,review):
    return '\n只借鉴下方阶段已有资料，不向该阶段发起新任务。\n'+encode(brief(
        db,key,graph,review['borrow'],review['thread']))[:3500]


def start_routing(control,body,request,checksum,review,slots,automatic):
    """Reserve a visible, recoverable place while the intent check is running."""
    book=control.book
    key,thread,stage=review['project'],review['thread'],review['point']
    job=str(uuid5(NAMESPACE_URL,'point-routing:'+key+':'+request))
    result=dict(jobs=[job],points=[stage],revision=review['revision'],parallel=True,
                routing=True,accepted=False,batch=request)
    if review.get('executeRoot'):
        result['execution']=True
    with book.db(True) as db:
        graph,rev=book.graph(db,key,'')
        if rev!=review['revision'] or control.closed.is_set():
            raise ValueError('项目已有更新，未发出。')
        for code in set([stage]+slots):
            control.validate(db,key,graph,code,thread,direct=True,parallel=True)
        if db.execute("""SELECT 1 FROM job j JOIN point_thought t ON t.job=j.id WHERE j.project=?
                  AND j.stage=? AND t.thread=? AND j.mode='routing' AND j.input=? AND j.peers=?
                  AND j.status IN ('queued','starting','running')
                  AND coalesce((SELECT ids FROM point_files f WHERE f.project=j.project AND f.batch=j.batch),'[]')=?""",
                  (key,stage,thread,review['text'],encode(slots),encode(body.get('attachments') or []))).fetchone():
            raise ValueError('这条问题正在识别分工。')
        remember_files(db,body,request)
        db.execute("""INSERT INTO job(id,project,stage,batch,mode,model,input,peers,status)
            VALUES(?,?,?,?,'routing',?,?,?,'queued')""",(job,key,stage,request,review['model'],review['text'],encode(slots)))
        db.execute("""INSERT INTO point_thought(job,lead,ordinal,thread,title,revision,heading)
            VALUES(?,?,1,?,?,?,'')""",(job,job,thread,review['title'],rev))
        db.execute('INSERT INTO event VALUES(?,?,?,?,?)',(key,request,checksum,encode(result),now()))
    with control.lock:
        control.groups[job]=(dict(body,slots=slots),request,checksum,review,automatic)
    book.pump()
    return result


def route(control,job):
    with control.lock:
        args=control.groups.pop(job,None)
    if not args:
        return
    body,request,checksum,review,automatic=args
    try:
        with control.book.db(True) as db:
            if not db.execute("UPDATE job SET status='running',started=? WHERE id=? AND status='starting'",
                              (now(),job)).rowcount:
                return
        tasks,decision=control.plan(body,review,job,automatic)
        control._enqueue(body,request,checksum,planned=(job,tasks,decision))
        return
    except ValueError as exc:
        error=str(exc)
    except Exception:
        error='总控未能核对分工，请检查连接和原聊天。不会自动重发。'
    with control.book.db(True) as db:
        db.execute("UPDATE job SET status='failed',error=?,finished=? WHERE id=? AND mode='routing' AND status='running'",
                   (error,now(),job))


def consume_routing(db,job,key,request):
    # Replace the reservation with real jobs atomically. A simultaneous cancel
    # or shutdown takes precedence if it reached this database first.
    if not job:
        return
    if not db.execute("""SELECT 1 FROM job WHERE id=? AND project=? AND batch=?
                     AND mode='routing' AND status='running'""",(job,key,request)).fetchone():
        raise ValueError('已取消分工。')
    db.execute('DELETE FROM point_thought WHERE job=?',(job,))
    db.execute('DELETE FROM job WHERE id=?',(job,))
    db.execute('DELETE FROM event WHERE project=? AND request=?',(key,request))
