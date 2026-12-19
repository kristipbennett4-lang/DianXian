"""No model calls: exercise durable continuation with independent client instances."""

from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
import json
import unittest
from uuid import uuid4
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from data import AppServer, Catalog, RESUME_NATIVE_WRITER, SourceUnavailable
from server import Handler


class Fixture:
    def __init__(self, folder):
        self.thread, self.previous, self.turn = [str(uuid4()) for _ in range(3)]
        self.rollout = folder / 'fixture.jsonl'
        self.events = []
        self.status = 'idle'
        self.latest = {'id': self.previous, 'status': 'completed'}
        self.model = 'selected-model'
        self.calls = []
        self.entered, self.resume = Event(), Event()
        self.block = self.lose = False
        self.lifecycle(self.previous, 'task_complete')

    def write(self, kind, payload):
        with self.rollout.open('a', encoding='utf-8') as log:
            log.write(json.dumps({'type': kind, 'payload': payload}) + '\n')

    def lifecycle(self, turn, kind):
        self.write('event_msg', {'type': kind, 'turn_id': turn})

    def call(self, method, params):
        self.calls.append((method, params))
        if method == 'thread/read':
            return {'thread': {'id': self.thread, 'path': str(self.rollout), 'status': {'type': self.status}}}
        if method == 'thread/turns/list':
            return {'data': [self.latest]}
        if method == 'model/list':
            return {'data': [{'model': self.model, 'hidden': False, 'supportedReasoningEfforts': [
                {'reasoningEffort': 'high'}, {'reasoningEffort': 'ultra'},
            ], 'serviceTiers': [{'id': 'priority'}]}]}
        if method == 'account/read':
            return {'account': {'type': 'chatgpt'}}
        if method == 'thread/resume':
            return {'thread': {'id': self.thread}, 'model': self.model}
        if method == 'turn/start':
            if self.block:
                self.entered.set()
                assert self.resume.wait(5)
            self.latest = {'id': self.turn,'status': 'inProgress',
                           'items':[{'type':'userMessage','clientId':params['clientUserMessageId'],'content':[]}]}
            self.lifecycle(self.turn, 'task_started')
            if self.lose:
                raise SourceUnavailable('timeout')
            return {'turn': self.latest}
        if method == 'turn/interrupt':
            self.mark(self.model, 'interrupted')
            return {}
        raise AssertionError(method)

    def mark(self, model, status='completed'):
        self.latest['status'] = status
        self.write('turn_context', {'turn_id': self.turn, 'model': model})
        self.lifecycle(self.turn, 'task_complete' if status == 'completed' else 'turn_aborted')


class DirectContinuation(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.native = Fixture(self.folder)
        self.catalog = self.client()

    def client(self):
        client = Catalog(self.native, snapshot=self.folder/'snapshot', journal=self.folder/'journal')
        client.known.add(self.native.thread)
        return client

    def send(self, client=None, nonce=None, expected=None):
        return (client or self.catalog).send(self.native.thread, '本轮原话', nonce or str(uuid4()), self.native.model,
                                            expected or self.native.previous)

    def test_two_windows_same_nonce_and_two_nonces(self):
        self.native.block = True
        nonce = str(uuid4())
        answers = []
        worker = Thread(target=lambda: answers.append(self.send(nonce=nonce)))
        worker.start()
        self.assertTrue(self.native.entered.wait(5))
        rejected_nonce = str(uuid4())
        try:
            peer = self.client()
            self.assertEqual(self.send(peer, nonce)['status'], 'unknown')
            with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as http:
                http.catalog = peer
                http.capability = 'isolated'
                incoming = Thread(target=http.serve_forever, daemon=True)
                incoming.start()
                try:
                    endpoint = f'http://127.0.0.1:{http.server_port}/{http.capability}/api/send'
                    body = {'thread': self.native.thread, 'text': '本轮原话', 'model': self.native.model,
                            'nonce': rejected_nonce, 'expectedTurnId': self.native.previous}
                    request = Request(endpoint, data=json.dumps(body).encode(),
                                      headers={'Content-Type': 'application/json'})
                    with urlopen(request, timeout=3) as posted:
                        rejected = json.load(posted)
                    self.assertEqual((rejected['status'], rejected['sent'], rejected['code']),
                                     ('failed', False, 'send_pending'))
                    params = urlencode({'thread': self.native.thread, 'nonce': rejected_nonce})
                    with urlopen(endpoint + '?' + params, timeout=3) as checked:
                        recovered = json.load(checked)
                    self.assertEqual((recovered['status'], recovered['sent'], recovered['code']),
                                     ('failed', False, 'send_pending'))
                finally:
                    http.shutdown()
                    incoming.join(2)
        finally:
            self.native.resume.set()
            worker.join(5)
        self.assertEqual(answers[0]['turnId'], self.native.turn)
        self.assertEqual(self.send(peer, nonce)['turnId'], self.native.turn)
        self.native.mark(self.native.model)
        self.assertEqual(peer.submit_status(self.native.thread, nonce)['status'], 'complete')
        self.assertEqual(self.send(peer, rejected_nonce)['code'], 'send_pending')
        self.assertEqual(sum(method == 'turn/start' for method, _ in self.native.calls), 1)

    def test_native_writer_requires_explicit_fork_and_starts_only_the_existing_child_once(self):
        source = self.native.thread
        child, first, fork_nonce = [str(uuid4()) for _ in range(3)]
        original = self.native.call

        def transport(method, params):
            if method == 'thread/read':
                result = original(method, params)
                result['thread']['id'] = params['threadId']
                result['thread']['reasoningEffort'] = 'ultra'
                return result
            if method == 'thread/resume':
                if params['threadId'] == source:
                    raise SourceUnavailable(RESUME_NATIVE_WRITER)
                return {'thread': {'id': child}, 'model': self.native.model}
            if method == 'thread/fork':
                self.native.calls.append((method, params))
                return {'thread': {'id': child}, 'model': self.native.model}
            if method in ('thread/goal/get', 'thread/goal/clear'):
                self.native.calls.append((method, params))
                return {'goal': {'status': 'active'}} if method.endswith('get') else {'cleared': True}
            return original(method, params)

        self.native.call = transport
        failed = self.catalog.send(source, '本轮原话', first, self.native.model, self.native.previous,
                                   speed='standard')
        self.assertEqual((failed['status'], failed['code'], failed['sent']), ('failed', 'native_thread_open', False))
        self.assertFalse(any(k in ('turn/start', 'thread/fork') for k, _ in self.native.calls))
        with self.assertRaises(SourceUnavailable):
            self.catalog.fork_send(source, '另一条消息', fork_nonce, first, self.native.model, speed='standard')
        accepted = self.catalog.fork_send(source, '本轮原话', fork_nonce, first, self.native.model,
                                          owner_token='test', speed='standard')
        self.assertEqual((accepted['status'], accepted['threadId'], accepted['sourceThreadId']),
                         ('accepted', child, source))
        restarted = self.client()
        retry = restarted.fork_send(source, '本轮原话', str(uuid4()), first, self.native.model, speed='standard')
        self.assertEqual((retry['threadId'], retry['forkNonce']), (child, fork_nonce))
        self.native.mark(self.native.model)
        self.assertEqual(restarted.fork_send_status(source, fork_nonce)['threadId'], child)
        requests = [value for method, value in self.native.calls if method == 'turn/start']
        self.assertEqual(len(requests), 1)
        self.assertEqual((requests[0]['threadId'], requests[0]['effort'], requests[0]['serviceTierForTurn']),
                         (child, 'ultra', 'default'))
        forks = [value for method, value in self.native.calls if method == 'thread/fork']
        self.assertEqual(len(forks), 1)
        self.assertTrue(forks[0]['deferGoalContinuation'])
        cleared = [value['threadId'] for method, value in self.native.calls if method == 'thread/goal/clear']
        self.assertEqual(cleared, [child])

    def test_manual_continue_offers_existing_child_and_never_replays_an_old_failed_click(self):
        source = self.native
        child_folder = self.folder / 'child'
        child_folder.mkdir()
        child = Fixture(child_folder)
        child.previous = source.previous
        child.latest = {'id': source.previous, 'status': 'completed'}
        child.lifecycle(source.previous, 'task_complete')
        calls = []
        original = source.call

        def transport(method, params):
            calls.append((method, params))
            if method == 'thread/resume' and params['threadId'] == source.thread:
                raise SourceUnavailable(RESUME_NATIVE_WRITER)
            if method == 'thread/fork':
                return {'thread': {'id': child.thread}, 'model': source.model}
            if method == 'thread/goal/get':
                return {'goal': None}
            if params.get('threadId') == child.thread:
                return child.call(method, params)
            return original(method, params)

        source.call = transport
        opts = {'model': source.model, 'expected_turn_id': source.previous, 'continue_on_writer': True}
        old = str(uuid4())
        failed = self.send(nonce=old)
        self.assertEqual(failed['code'], 'native_thread_open')
        self.assertTrue(failed['canCreateContinuation'])
        self.assertEqual(self.catalog.submit(source.thread, '本轮原话', old, **opts)['code'], 'native_thread_open')
        self.assertFalse(any(method == 'thread/fork' for method, _ in calls))
        first = str(uuid4())
        result = self.catalog.submit(source.thread, '本轮原话', first, **opts)
        self.assertTrue(result['continued'])
        self.assertEqual(result['threadId'], child.thread)
        self.assertEqual(self.catalog.submit(source.thread, '本轮原话', first, **opts)['threadId'], child.thread)
        with self.assertRaises(ValueError):
            self.catalog.submit(source.thread, '另一条原话', first, **opts)
        child.mark(child.model)
        self.assertEqual(self.catalog.submit_status(source.thread, first)['status'], 'complete')
        child.turn = str(uuid4())
        second = str(uuid4())
        blocked = self.catalog.submit(source.thread, '下一句', second, **opts)
        self.assertFalse(blocked['canCreateContinuation'])
        self.assertFalse(blocked['sent'])
        self.assertEqual(blocked['continuationThreadId'], child.thread)
        checked = self.catalog.submit_status(source.thread, second)
        self.assertEqual(checked['continuationThreadId'], child.thread)
        sent = self.catalog.submit(child.thread, '下一句', str(uuid4()), model=source.model,
                                  expected_turn_id=child.latest['id'])
        self.assertEqual((sent['threadId'], sent['turnId']), (child.thread, child.turn))
        self.assertEqual(sum(method == 'thread/fork' for method, _ in calls), 1)
        self.assertEqual([params['threadId'] for method, params in calls if method == 'turn/start'],
                         [child.thread, child.thread])

    def test_abandoned_claim_can_only_clear_before_official_fork_is_reserved(self):
        thread, nonce = self.native.thread, str(uuid4())

        def occupied(method, params):
            if method == 'thread/resume':
                raise SourceUnavailable(RESUME_NATIVE_WRITER)
            return Fixture.call(self.native, method, params)

        self.native.call = occupied
        self.assertEqual(self.send(nonce=nonce)['code'], 'native_thread_open')
        from time import time
        with self.catalog.connect_journal() as db:
            db.execute('INSERT INTO manual_continuations VALUES (?,?,NULL,?)', (nonce, thread, 'fixture'))
            db.execute('INSERT INTO manual_fork_claims VALUES (?,?,?)', (thread, nonce, time()))
        self.assertEqual(self.client().submit_status(thread, nonce)['status'], 'unknown')
        with self.catalog.connect_journal() as db:
            db.execute('UPDATE manual_fork_claims SET created=0')
        recovered = self.client().submit_status(thread, nonce)
        self.assertEqual((recovered['code'], recovered['sent']), ('native_thread_open', False))
        self.assertFalse(any(k in ('thread/fork', 'turn/start') for k, _ in self.native.calls))

    def test_native_in_progress_and_moved_turn_do_not_call_start(self):
        self.native.lifecycle(self.native.previous, 'task_started')
        self.assertEqual(self.send()['code'], 'busy')
        self.native.lifecycle(self.native.previous, 'task_complete')
        self.assertEqual(self.send(expected='stale')['code'], 'stale')
        self.assertFalse(any(method == 'turn/start' for method, _ in self.native.calls))

    def test_timeout_recovers_by_user_message_id_after_restart_without_replay(self):
        self.native.lose = True
        nonce = str(uuid4())
        self.assertEqual(self.send(nonce=nonce)['status'], 'unknown')
        restarted = self.client()
        self.assertEqual(self.send(restarted, nonce)['status'], 'unknown')
        rejected = self.send(restarted)
        self.assertEqual((rejected['status'], rejected['sent'], rejected['code']),
                         ('failed', False, 'send_pending'))
        self.native.mark(self.native.model)
        settled = restarted.send_status(self.native.thread, nonce)
        self.assertEqual((settled['status'], settled['actualModel']), ('complete', self.native.model))
        self.assertEqual(sum(method == 'turn/start' for method, _ in self.native.calls), 1)
        self.native.lose = False
        finished = self.native.turn
        self.native.turn = str(uuid4())
        deliberate = self.send(restarted, expected=finished)
        self.assertEqual((deliberate['status'], deliberate['turnId']), ('accepted', self.native.turn))
        self.assertEqual(sum(method == 'turn/start' for method, _ in self.native.calls), 2)

    def test_exact_historical_reference_uses_shared_preview_and_excludes_attachments_and_tools(self):
        active, earlier = self.native.thread, self.native.previous
        original = self.native.call

        def transport(method, params):
            if method == 'thread/items/list':
                self.assertEqual((params['threadId'], params['turnId']), (active, earlier))
                return {'data': [{'turnId': earlier, 'item': item} for item in [
                    {'type': 'userMessage', 'content': [{'type': 'text', 'text': '见 /Users/test/private.txt'},
                                                        {'type': 'image', 'url': 'PRIVATE_IMAGE'}]},
                    {'type': 'agentMessage', 'text': '对应答复'},
                    {'type': 'commandExecution', 'output': 'PRIVATE_TOOL'},
                ]]}
            return original(method, params)

        self.native.call = transport
        refs = [{'thread': active, 'turn': earlier}]
        preview = self.catalog.reference(**refs[0])
        self.assertEqual(preview, {'user': '见 [路径已省略]', 'assistant': '对应答复'})
        with self.assertRaises(SourceUnavailable):
            self.catalog.reference(str(uuid4()), earlier)
        nonce = str(uuid4())
        result = self.catalog.submit(active, '实际指令', nonce, self.native.model, earlier, references=refs)
        self.assertEqual(result['status'], 'accepted')
        request = [row for method, row in self.native.calls if method == 'turn/start'][0]
        self.assertEqual(request['input'][0]['text'], '实际指令')
        self.assertIn(json.dumps(preview, ensure_ascii=False), request['input'][1]['text'])
        self.assertNotIn('PRIVATE_', json.dumps(request))
        with self.assertRaises(ValueError):
            self.catalog.submit(active, '实际指令', nonce, self.native.model, earlier)

    def test_http_preview_and_send_never_read_agent_prompt_from_an_old_reference(self):
        source, child, ref_turn = self.native.thread, str(uuid4()), str(uuid4())
        self.catalog.known.add(child)
        original = self.native.call
        reference_reads = []

        def transport(method, params):
            if params.get('threadId') == child:
                reference_reads.append(method)
                if method != 'thread/read':
                    self.fail('private dispatch history was requested')
                return {'thread': {'id': child, 'source': {'subAgent': {'threadSpawn': {'parentThreadId': source}}}}}
            return original(method, params)

        self.native.call = transport
        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as bridge:
            bridge.catalog = self.catalog
            bridge.capability = uuid4().hex
            worker = Thread(target=bridge.serve_forever, daemon=True)
            worker.start()
            try:
                endpoint = f'http://127.0.0.1:{bridge.server_port}/{bridge.capability}/api/'
                with self.assertRaises(HTTPError) as error:
                    urlopen(endpoint + 'reference?' + urlencode({'thread': child, 'turn': ref_turn}), timeout=4)
                self.assertIn('只能查看正式回件', json.load(error.exception)['error'])
                body = {'thread': source, 'text': '允许对原聊天发送的隔离请求', 'nonce': str(uuid4()),
                        'model': self.native.model, 'expectedTurnId': self.native.previous,
                        'references': [{'thread': child, 'turn': ref_turn}]}
                request = Request(endpoint + 'send', data=json.dumps(body).encode(), headers={'Content-Type': 'application/json'})
                with urlopen(request, timeout=4) as response:
                    sent = json.load(response)
                self.assertEqual((sent['status'], sent['sent']), ('failed', False))
            finally:
                bridge.shutdown()
                worker.join(5)
        self.assertEqual(reference_reads, ['thread/read', 'thread/read'])
        self.assertFalse(any(method == 'turn/start' for method, _ in self.native.calls))

    def test_writer_wait_throttle_cancel_preflight_and_no_replay(self):
        thread, nonce = self.native.thread, str(uuid4())
        resume_started, release_resume = Event(), Event()
        original, conflict, pause = self.native.call, True, False

        def transport(method, params):
            if method == 'thread/resume':
                if conflict:
                    self.native.calls.append((method, params))
                    raise SourceUnavailable(RESUME_NATIVE_WRITER)
                if pause:
                    resume_started.set()
                    assert release_resume.wait(5)
            return original(method, params)

        self.native.call = transport
        kwargs = {'model': self.native.model, 'expected_turn_id': self.native.previous}
        text = 'exact writer wait draft'
        self.assertEqual(self.catalog.submit(thread, text, nonce, **kwargs)['code'], 'native_thread_open')
        self.assertEqual(self.catalog.submit(thread, text, nonce, retry_writer=True, **kwargs)['code'],
                         'native_thread_open')
        with self.catalog.connect_journal() as db:
            db.execute('UPDATE writer_retry SET last_poll=1e30 WHERE nonce=?', (nonce,))
        self.assertEqual(self.catalog.submit(thread, text, nonce, retry_writer=True, **kwargs)['code'],
                         'native_thread_open')
        self.assertEqual(sum(method == 'thread/resume' for method, _ in self.native.calls), 2)
        with self.catalog.connect_journal() as db:
            db.execute('UPDATE writer_retry SET last_poll=0 WHERE nonce=?', (nonce,))
        conflict, pause = False, True
        results = []
        worker = Thread(target=lambda: results.append(self.catalog.submit(thread, text, nonce, retry_writer=True, **kwargs)))
        worker.start()
        try:
            self.assertTrue(resume_started.wait(5))
            peer = self.client()
            self.assertEqual(peer.cancel_writer_wait(thread, nonce), {'status': 'cancelled', 'sent': False})
            self.assertEqual(peer.submit_status(thread, nonce)['code'], 'writer_wait_cancelled')
        finally:
            release_resume.set()
            worker.join(5)
        self.assertEqual(results[0]['code'], 'writer_wait_cancelled')
        self.assertEqual(self.client().submit_status(thread, nonce)['sent'], False)
        self.assertFalse(any(method == 'turn/start' for method, _ in self.native.calls))

    def test_writer_wait_stale_expired_and_unknown_are_not_submitted(self):
        thread = self.native.thread
        original = self.native.call
        conflict = True

        def transport(method, params):
            if method == 'thread/resume' and conflict:
                raise SourceUnavailable(RESUME_NATIVE_WRITER)
            return original(method, params)

        self.native.call = transport
        old = self.native.previous
        def post(nonce, wait=False, text='same frozen draft'):
            return self.catalog.submit(thread, text, nonce, self.native.model, old, retry_writer=wait)

        first, second, third = (str(uuid4()) for _ in range(3))
        self.assertEqual(post(first)['code'], 'native_thread_open')
        with self.assertRaises(ValueError):
            post(first, wait=True, text='changed')
        for changed in ({'model': 'another-model'}, {'expected_turn_id': 'moved'}, {'effort': 'ultra'},
                        {'speed': 'fast'}, {'attachment_ids': [str(uuid4())]},
                        {'references': [{'thread': thread, 'turn': old}]}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                baseline = {'model': self.native.model, 'expected_turn_id': old}
                self.catalog.submit(thread, 'same frozen draft', first, retry_writer=True, **(baseline | changed))
        self.assertEqual(post(first, wait=True)['code'], 'native_thread_open')
        with self.catalog.connect_journal() as db:
            db.execute('UPDATE writer_retry SET deadline=0 WHERE nonce=?', (first,))
        self.assertEqual(post(first, wait=True)['code'], 'writer_wait_expired')
        self.assertEqual(post(second)['code'], 'native_thread_open')
        self.assertEqual(post(third)['code'], 'native_thread_open')
        conflict = False
        self.native.lose = True
        self.assertEqual(post(third, wait=True)['status'], 'unknown')
        self.assertEqual(post(third, wait=True)['status'], 'unknown')
        self.native.mark(self.native.model)
        self.assertEqual(self.catalog.submit_status(thread, third)['status'], 'complete')
        self.assertEqual(post(second, wait=True)['code'], 'stale')
        self.assertEqual(sum(method == 'turn/start' for method, _ in self.native.calls), 1)

    def test_expired_writer_wait_after_restart_can_be_reconciled_without_a_turn(self):
        source, tail, nonce = self.native.thread, self.native.previous, str(uuid4())
        original = self.native.call

        def rejected(method, params):
            if method == 'thread/resume':
                raise SourceUnavailable(RESUME_NATIVE_WRITER)
            return original(method, params)

        self.native.call = rejected
        self.assertEqual(self.send(nonce=nonce)['code'], 'native_thread_open')
        with self.catalog.connect_journal() as db:
            db.execute("UPDATE continuation SET status='preparing',error=NULL WHERE nonce=?", (nonce,))
            db.execute('INSERT INTO writer_retry VALUES (?,0,0,0)', (nonce,))
        restarted = self.client()
        receipt = restarted.submit_status(source, nonce)
        self.assertEqual((receipt['status'], receipt['code'], receipt['sent']), ('failed', 'writer_wait_expired', False))
        self.assertFalse(any(method == 'turn/start' for method, _ in self.native.calls))
        self.native.call = original
        accepted = self.send(restarted, expected=tail)
        self.assertEqual((accepted['status'], accepted['turnId']), ('accepted', self.native.turn))

    def test_explicit_continuation_aborts_when_source_becomes_active_after_writer_refusal(self):
        source, turn, nonce = self.native.thread, self.native.previous, str(uuid4())
        original = self.native.call
        def transport(method, params):
            if method == 'thread/resume':
                self.native.lifecycle(turn, 'task_started')
                raise SourceUnavailable(RESUME_NATIVE_WRITER)
            return original(method, params)

        self.native.call = transport
        response = self.catalog.submit(source, 'explicit retry', nonce, model=self.native.model,
                                       expected_turn_id=turn, continue_on_writer=True)
        self.assertEqual((response['code'], response['sent'], response['canCreateContinuation']), ('busy', False, False))
        self.assertEqual(self.client().submit_status(source, nonce)['code'], 'busy')
        self.assertFalse(any(method in ('turn/start', 'thread/fork') for method, _ in self.native.calls))

    def test_pending_receipt_delivers_saved_messages_and_sanitized_activity(self):
        thread, nonce = self.native.thread, str(uuid4())
        initial = self.send(nonce=nonce)
        self.assertTrue(initial['sent'])
        self.native.latest.update({'status': 'interrupted', 'items': [
            {'type': 'userMessage', 'id': 'user-item', 'clientId': nonce, 'content': [
                {'type': 'text', 'text': '原话'}, {'type': 'image', 'url': 'data:private'}]},
            {'type': 'agentMessage', 'id': 'assistant-item', 'text': '已处理部分内容'},
            {'type': 'commandExecution', 'id': 'tool-item', 'status': 'failed', 'output': 'PRIVATE_TOOL'},
            {'type': 'reasoning', 'id': 'reasoning-item', 'text': 'PRIVATE_REASONING'},
        ]})
        self.native.write('turn_context', {'turn_id': self.native.turn, 'model': self.native.model})
        self.native.write('response_item', {'type': 'custom_tool_call_output',
                                            'output': 'PreToolUse hook blocked Astra; use gpt-6.2-sol and fork_turns. PRIVATE_HOOK'})
        restarted = self.client()
        progress = restarted.send_status(thread, nonce)
        self.assertEqual((progress['status'], progress['turnStatus']), ('running', 'inProgress'))
        self.assertEqual([row['id'] for row in progress['messages']], ['user-item', 'assistant-item'])
        self.assertEqual(progress['activities'][0]['kind'], 'commandExecution')
        self.assertTrue(progress['toolBlocked'])
        self.assertEqual(progress['toolBlockCode'], 'astra_requires_sol')
        self.assertNotIn('PRIVATE_', json.dumps(progress))
        self.native.mark(self.native.model)
        settled = restarted.send_status(thread, nonce)
        self.assertEqual(settled['status'], 'complete')
        self.assertEqual(restarted.send_status(thread, nonce)['messages'], settled['messages'])

    def test_streaming_chunks_keep_the_current_assistant_message_identity(self):
        app = AppServer()
        key = self.native.thread
        for item, delta in [('earlier', 'previous'), ('answer', 'actual '), ('answer', 'answer')]:
            app.event({'method': 'item/agentMessage/delta',
                       'params': {'threadId': key, 'turnId': self.native.turn, 'itemId': item, 'delta': delta}})
        latest = app.observed(key, self.native.turn)
        self.assertEqual((latest['streamItem'], latest['partial']), ('answer', 'actual answer'))

    def test_interrupt_and_model_fallback_preserve_failure(self):
        nonce = str(uuid4())
        self.assertEqual(self.send(nonce=nonce)['status'], 'accepted')
        self.native.mark('different-model', status='interrupted')
        settled = self.client().send_status(self.native.thread, nonce)
        self.assertEqual((settled['status'], settled['actualModel'], settled['sent']), ('failed', 'different-model', True))

    def test_owned_interrupt_once_and_no_native_or_other_window_stop(self):
        nonce = str(uuid4())
        receipt = self.catalog.send(self.native.thread, '显式本窗口提交', nonce, self.native.model,
                                    self.native.previous, owner_token='window-a')
        self.assertTrue(receipt['canInterrupt'])
        for tool, owner in [(self.catalog, 'window-b'), (self.client(), 'window-a')]:
            with self.assertRaises(SourceUnavailable):
                tool.interrupt(self.native.thread, self.native.turn, owner)
        with self.assertRaises(SourceUnavailable):
            self.catalog.interrupt(self.native.thread, self.native.previous, 'window-a')
        response = self.catalog.interrupt(self.native.thread, self.native.turn, 'window-a')
        self.assertEqual(response['status'], 'interrupting')
        self.assertEqual(self.catalog.interrupt(self.native.thread, self.native.turn, 'window-a'), response)
        self.assertEqual(sum(method == 'turn/interrupt' for method, _ in self.native.calls), 1)
        final = self.catalog.send_status(self.native.thread, nonce, owner_token='window-a')
        self.assertEqual((final['status'], final['turnStatus'], final['canInterrupt']), ('failed', 'interrupted', False))

    def test_permissions_and_mcp_requests_are_only_observed(self):
        app = AppServer()
        thread, turn = self.native.thread, self.native.turn
        for method in ('item/permissions/requestApproval', 'mcpServer/elicitation/request', 'item/tool/requestUserInput'):
            app.event({'id': 7, 'method': method, 'params': {'threadId': thread, 'turnId': turn}})
            self.assertEqual(app.observed(thread, turn)['approvalMethod'], method)
            self.assertTrue(app.observed(thread, turn)['approvalRequired'])
        self.assertIsNone(app.process)

    def test_existing_explicit_standard_preserves_effort_and_rejects_silent_fallback(self):
        nonce = str(uuid4())
        result = self.catalog.send(self.native.thread, '配置测试', nonce, self.native.model,
                                   self.native.previous, effort='ultra', speed='standard')
        self.assertEqual((result['requestedEffort'], result['requestedSpeed']), ('ultra', 'standard'))
        sent = [params for method, params in self.native.calls if method == 'turn/start']
        self.assertEqual((sent[0]['effort'], sent[0]['serviceTierForTurn']), ('ultra', 'default'))
        self.assertNotIn('serviceTier', sent[0])
        self.native.latest['status'] = 'completed'
        self.native.write('turn_context', {'turn_id': self.native.turn, 'model': self.native.model, 'effort': 'high'})
        self.native.lifecycle(self.native.turn, 'task_complete')
        final = self.catalog.send_status(self.native.thread, nonce)
        self.assertEqual((final['status'], final['recordedEffort'], final['recordedServiceTier']), ('failed', 'high', None))

    def test_existing_follows_requested_inheritance_without_passing_configuration(self):
        nonce = str(uuid4())
        result = self.catalog.send(self.native.thread, '跟随配置', nonce, self.native.model, self.native.previous,
                                   speed=None)
        self.assertIsNone(result['requestedSpeed'])
        sent = [params for method, params in self.native.calls if method == 'turn/start'][0]
        self.assertNotIn('serviceTierForTurn', sent)
        self.assertNotIn('effort', sent)

    def test_centers_invalid_effort_preflight_with_no_model_start(self):
        reply = self.catalog.send(self.native.thread, '配置测试', str(uuid4()), self.native.model,
                                  self.native.previous, effort='invalid', speed='fast')
        self.assertEqual(reply['status'], 'failed')
        self.assertIn('不支持', reply['error'])
        self.assertFalse(any(method == 'thread/resume' or method == 'turn/start' for method, _ in self.native.calls))

    def test_only_explicit_development_is_scoped_and_restores_without_a_turn(self):
        nonce = str(uuid4())
        root = self.folder
        sender = self.native
        ordinary = sender.call
        selected = sender.model
        current_model = 'original-astra'
        def run(method, params):
            nonlocal current_model
            if method == 'thread/settings/update':
                sender.calls.append((method, params))
                current_model = params['model']
                return {}
            result = ordinary(method, params)
            if method == 'thread/resume':
                result.update(model=current_model, cwd=str(root), runtimeWorkspaceRoots=[str(root)],
                              sandbox={'type': 'dangerFullAccess'}, approvalPolicy='never')
            elif method == 'thread/read':
                result['thread'].update(cwd=str(root), model=current_model)
            elif method == 'turn/start':
                current_model = params['model']
            return result
        sender.call = run
        self.catalog.cache['fixture'] = {sender.thread: {}}
        self.catalog.native_project['fixture'] = {'roots': [{'path': str(root)}]}
        denied = self.catalog.send(sender.thread, '越出范围', str(uuid4()), selected, sender.previous,
                                   owner_token='loop-local', development_root='')
        self.assertEqual(denied['status'], 'failed')
        outcome = self.catalog.send(sender.thread, '仅改项目目录', nonce, selected, sender.previous,
                                    owner_token='loop-local', development_root=root,
                                    development_restore_model='original-astra')
        self.assertEqual(outcome['status'], 'accepted')
        started = [params for method, params in sender.calls if method == 'turn/start']
        self.assertEqual(len(started), 1)
        self.assertEqual(started[0]['model'], selected)
        self.assertEqual(started[0]['sandboxPolicy']['writableRoots'], [str(root.resolve())])
        self.assertFalse(started[0]['sandboxPolicy']['networkAccess'])
        self.assertEqual(started[0]['approvalPolicy'], 'on-request')
        self.assertFalse(self.catalog.restore_development_model(sender.thread, sender.turn, 'loop-local', 'original-astra'))
        sender.mark(selected)
        self.assertFalse(self.catalog.restore_development_model(sender.thread, sender.turn, 'other', 'original-astra'))
        self.assertTrue(self.client().restore_development_model(sender.thread, sender.turn, 'loop-local', 'original-astra'))
        self.assertEqual(current_model, 'original-astra')
        restored = [params for method, params in sender.calls if method == 'thread/settings/update']
        self.assertEqual(restored, [{'threadId': sender.thread, 'model': 'original-astra',
                                     'sandboxPolicy': {'type':'dangerFullAccess'}, 'approvalPolicy':'never'}])


if __name__ == '__main__':
    unittest.main()
