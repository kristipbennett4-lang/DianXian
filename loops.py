"""Run explicitly configured local loops while the workspace bridge is open."""

from contextlib import closing, contextmanager
from datetime import datetime, timezone
from fcntl import flock, LOCK_EX, LOCK_NB
import os
from pathlib import Path
from re import fullmatch
from secrets import token_urlsafe
from sqlite3 import OperationalError
from time import time
from threading import Event, Thread
from uuid import UUID, uuid4

from data import SourceUnavailable


class Loops:
    def __init__(self, catalog, *, clock=time):
        self.catalog = catalog
        self.clock = clock
        self.done = Event()
        self.worker = None

    @contextmanager
    def db(self):
        with closing(self.catalog.connect_journal()) as db, db:
            db.execute('''CREATE TABLE IF NOT EXISTS workspace_loop_v16 (
                thread TEXT PRIMARY KEY, mode TEXT NOT NULL, prompt TEXT NOT NULL, model TEXT,
                interval INTEGER NOT NULL, maximum INTEGER NOT NULL, stop_text TEXT NOT NULL,
                state TEXT NOT NULL, next_at REAL, last_at REAL, runs INTEGER NOT NULL,
                skipped INTEGER NOT NULL, last_status TEXT, error TEXT, pending TEXT, reserved_at REAL,
                turn TEXT, created_at REAL NOT NULL, deadline_at REAL)''')
            db.execute('BEGIN IMMEDIATE')
            columns = {column['name'] for column in db.execute('PRAGMA table_info(workspace_loop_v16)')}
            for column in ('development_root', 'restore_model', 'loop_owner'):
                if column not in columns:
                    db.execute(f'ALTER TABLE workspace_loop_v16 ADD COLUMN {column} TEXT')
            yield db

    @staticmethod
    def public(row):
        if not row:
            return {'loop': None}

        def stamp(key):
            return datetime.fromtimestamp(row[key], timezone.utc).isoformat() if row[key] is not None else None

        return {'loop': {
            'thread': row['thread'], 'mode': row['mode'], 'prompt': row['prompt'], 'model': row['model'],
            'intervalSeconds': row['interval'], 'maxRuns': row['maximum'], 'stopText': row['stop_text'],
            'state': row['state'], 'nextAt': stamp('next_at'), 'lastAt': stamp('last_at'), 'deadlineAt': stamp('deadline_at'),
            'runs': row['runs'], 'skipped': row['skipped'], 'lastStatus': row['last_status'],
            'error': row['error'], 'pending': row['pending'], 'turnId': row['turn'],
            'development': bool(row['development_root']),
        }}

    def status(self, thread):
        thread = str(UUID(thread))
        with self.db() as db:
            return self.public(db.execute('SELECT * FROM workspace_loop_v16 WHERE thread=?', (thread,)).fetchone())

    def change(self, body):
        thread = str(UUID(body['thread']))
        action = body['action']
        if action not in ('start', 'pause', 'resume', 'stop'):
            raise ValueError('未知循环操作。')
        now = self.clock()
        if action == 'start':
            mode, interval, maximum = body['mode'], body['intervalSeconds'], body['maxRuns']
            prompt, stop_text, model = body.get('prompt', ''), body.get('stopText', ''), body.get('model')
            deadline = body.get('deadlineAt')
            if mode not in ('send', 'refresh') or type(interval) is not int or not 60 <= interval <= 604800:
                raise ValueError('间隔须为 1 分钟到 7 天。')
            if type(maximum) is not int or not 1 <= maximum <= 999:
                raise ValueError('执行次数须为 1 至 999。')
            if deadline is not None and (type(deadline) not in (int, float) or not now + interval <= deadline <= now + 604800):
                raise ValueError('截止时间须晚于或等于首次运行，且在七天内。')
            if not isinstance(stop_text, str) or len(stop_text) > 200:
                raise ValueError('停止文本最多 200 字。')
            if mode == 'send':
                if not isinstance(prompt, str) or not prompt.strip() or len(prompt) > 12000:
                    raise ValueError('请输入这条聊天要循环执行的指令。')
                if not isinstance(model, str) or model not in {item['id'] for item in self.catalog.models()['models']}:
                    raise ValueError('发送循环须选择目录中的具体模型。')
                history = self.catalog.history(thread)
                if (not history.get('capabilities', {}).get('send')
                        and history.get('status') not in ('active', 'running')):
                    raise SourceUnavailable('这条聊天当前没有可核对的独立续聊入口。')
            else:
                self.catalog.history(thread)
                prompt, stop_text, model = '', '', None
        with self.db() as db:
            row = db.execute('SELECT * FROM workspace_loop_v16 WHERE thread=?', (thread,)).fetchone()
            if action == 'start':
                if row and (row['state'] in ('running', 'paused') or row['pending']):
                    raise SourceUnavailable('请先停止现有循环，并等待已发送的一轮结算。')
                db.execute('''INSERT OR REPLACE INTO workspace_loop_v16
                           (thread,mode,prompt,model,interval,maximum,stop_text,state,next_at,created_at,deadline_at,runs,skipped)
                           VALUES (?,?,?,?,?,?,?,?,?,?,?,0,0)''',
                           (thread, mode, prompt.strip(), model, interval, maximum, stop_text.strip(), 'running',
                            now + interval, now, deadline))
            elif not row:
                raise SourceUnavailable('这条聊天还没有设置循环。')
            elif action == 'pause' and row['state'] == 'running':
                db.execute("UPDATE workspace_loop_v16 SET state='paused',next_at=NULL WHERE thread=?", (thread,))
            elif action == 'resume' and row['state'] == 'paused':
                if row['deadline_at'] is not None and now + row['interval'] > row['deadline_at']:
                    raise SourceUnavailable('恢复后的下次触发已超过截止时间。')
                db.execute("UPDATE workspace_loop_v16 SET state='running',next_at=? WHERE thread=?",
                           (now + row['interval'], thread))
            elif action == 'stop':
                db.execute("UPDATE workspace_loop_v16 SET state='stopped',next_at=NULL WHERE thread=?", (thread,))
            elif action != 'stop':
                raise SourceUnavailable('当前循环状态无法执行该操作。')
            return self.public(db.execute('SELECT * FROM workspace_loop_v16 WHERE thread=?', (thread,)).fetchone())

    def configure_development(self, thread, root, restore_model):
        """Bind an explicitly paused, unchanged plan through the local control process."""
        thread = str(UUID(thread))
        path = Path(root).resolve(strict=True)
        if not path.is_dir() or path == Path('/') or path == Path.home():
            raise ValueError('开发循环需要实际项目目录。')
        if restore_model not in {entry['id'] for entry in self.catalog.models()['models']}:
            raise ValueError('原有模型不可核对。')
        with self.db() as db:
            row = db.execute('SELECT * FROM workspace_loop_v16 WHERE thread=?', (thread,)).fetchone()
            if not row or row['state'] != 'paused' or row['pending'] or row['runs'] or row['skipped']:
                raise SourceUnavailable('只能设置尚未执行、当前暂停的开发循环。')
            db.execute('UPDATE workspace_loop_v16 SET development_root=?,restore_model=?,loop_owner=? WHERE thread=?',
                       (str(path), restore_model, token_urlsafe(32), thread))
        return self.status(thread)

    def start(self, *, skip_offline=True):
        self.worker = Thread(target=self.run, args=(skip_offline,), name='workspace-loop', daemon=True)
        self.worker.start()

    def close(self):
        self.done.set()
        if self.worker:
            self.worker.join(timeout=2)

    def run(self, skip_offline=True):
        while not self.done.is_set():
            try:
                # Validate the private journal directory before placing the lock beside it.
                with closing(self.catalog.connect_journal()):
                    pass
                break
            except OperationalError:
                self.done.wait(1)
            except (OSError, SourceUnavailable):
                return
        if self.done.is_set():
            return
        try:
            descriptor = os.open(
                self.catalog.journal.with_suffix('.scheduler.lock'),
                os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600,
            )
        except (OSError, SourceUnavailable):
            return
        try:
            waited = False
            while not self.done.is_set():
                try:
                    flock(descriptor, LOCK_EX | LOCK_NB)
                except BlockingIOError:
                    waited = True
                    self.done.wait(1)
                else:
                    break
            if self.done.is_set():
                return
            # A standby takes over the live schedule. Only a cold start skips offline ticks.
            while not self.done.wait(1):
                try:
                    if skip_offline and not waited:
                        self.skip_offline()
                        skip_offline = False
                    self.tick()
                except (OSError, SourceUnavailable, OperationalError):
                    continue
        except (OSError, SourceUnavailable):
            return
        finally:
            os.close(descriptor)

    def skip_offline(self):
        now = self.clock()
        with self.db() as db:
            self.expire(db, now)
            db.execute("UPDATE workspace_loop_v16 SET next_at=?+interval WHERE state='running' AND next_at<=?",
                       (now, now))

    @staticmethod
    def expire(db, now):
        db.execute("UPDATE workspace_loop_v16 SET state='complete',next_at=NULL,last_status='expired' "
                   "WHERE state IN ('running','paused') AND pending IS NULL AND deadline_at IS NOT NULL AND deadline_at<?",
                   (now,))

    def stopped_by_user(self, thread, first_page, since):
        page = first_page
        for _ in range(12):
            earliest = None
            for item in page.get('messages', []):
                created = item.get('createdAt')
                if not isinstance(created, str):
                    continue
                try:
                    instant = datetime.fromisoformat(created.replace('Z', '+00:00')).timestamp()
                except ValueError:
                    continue
                earliest = instant if earliest is None else min(earliest, instant)
                if instant >= since and item.get('role') == 'user':
                    command = ''.join((item.get('text') or '').split()).casefold().rstrip('。.!！')
                    if fullmatch(r'(?:请|先|帮我)?(?:停止|暂停|取消)(?:(?:这个|本次|本聊天的|该))?(?:循环|loop)', command):
                        return True
            cursor = page.get('before')
            if earliest is None or earliest < since or not cursor:
                return False
            page = self.catalog.history(thread, cursor)
        raise SourceUnavailable('从最近历史无法确认是否已请求停止循环。')

    def tick(self):
        now = self.clock()
        with self.db() as db:
            self.expire(db, now)
            pending = db.execute('SELECT * FROM workspace_loop_v16 WHERE pending IS NOT NULL').fetchall()
        for row in pending:
            if self.done.is_set():
                return
            if row['deadline_at'] is not None and row['deadline_at'] + 60 < now:
                self.finish(row['thread'], row['pending'], 'unknown', error='待核对回合超过计划截止时间，后续已停止。')
            elif row['reserved_at'] + 45 <= now or row['turn']:
                self.reconcile(row)
        with self.db() as db:
            if self.done.is_set():
                return
            row = db.execute("""SELECT * FROM workspace_loop_v16 WHERE state='running'
                AND pending IS NULL AND next_at<=? ORDER BY next_at LIMIT 1""", (now,)).fetchone()
            if not row:
                return
            nonce = str(uuid4())
            db.execute('UPDATE workspace_loop_v16 SET pending=?,reserved_at=?,next_at=?,last_at=?,turn=NULL WHERE thread=?',
                       (nonce, now, now + row['interval'], now, row['thread']))
        thread = row['thread']
        if row['mode'] == 'refresh':
            try:
                self.catalog.projects()
                self.catalog.history(thread)
            except (OSError, SourceUnavailable, ValueError):
                self.finish(thread, nonce, 'failed', error='无法刷新这条聊天。')
            else:
                self.finish(thread, nonce, 'complete', count=True)
            return
        try:
            history = self.catalog.history(thread)
            if self.stopped_by_user(thread, history, row['created_at']):
                self.finish(thread, nonce, 'user-stopped')
            elif history.get('status') in ('active', 'running'):
                self.finish(thread, nonce, 'skipped')
            elif not history.get('capabilities', {}).get('send'):
                self.finish(thread, nonce, 'failed', error='这条聊天已无法通过独立窗口续聊。')
            else:
                with self.db() as db:
                    current = db.execute('SELECT state FROM workspace_loop_v16 WHERE thread=? AND pending=?',
                                         (thread, nonce)).fetchone()
                if self.done.is_set() or not current or current['state'] != 'running':
                    self.finish(thread, nonce, 'not-sent')
                    return
                options = {}
                if row['development_root']:
                    options.update(development_root=row['development_root'], owner_token=row['loop_owner'],
                                   development_restore_model=row['restore_model'])
                result = self.catalog.send(thread, row['prompt'], nonce, row['model'],
                                           expected_turn_id=history.get('turnId'), **options)
                self.accept(thread, nonce, result, row)
        except (OSError, ValueError, SourceUnavailable):
            self.finish(thread, nonce, 'unknown', error='循环的提交结果无法核对，已停止以避免重复发送。')

    def accept(self, thread, nonce, result, row):
        state = result.get('status')
        if result.get('approvalRequired'):
            self.pause_for_approval(thread, nonce, result.get('turnId'), row['loop_owner'])
            return
        if state in ('accepted', 'running') and result.get('turnId'):
            with self.db() as db:
                db.execute('UPDATE workspace_loop_v16 SET turn=?,last_status=? WHERE thread=? AND pending=?',
                           (result['turnId'], state, thread, nonce))
        elif state in ('busy', 'skipped', 'stale') or result.get('code') in ('busy', 'stale'):
            self.finish(thread, nonce, 'skipped')
        elif state in ('failed', 'blocked', 'unavailable'):
            restored = self.restore_model(thread, result.get('turnId'), row) if result.get('sent') else True
            message = (result.get('error') or '模型未完成本轮循环。') if restored else '无法安全恢复原模型，后续循环已停止。'
            self.finish(thread, nonce, 'failed', error=message)
        elif state == 'complete':
            if self.restore_model(thread, result.get('turnId'), row):
                self.complete_turn(thread, nonce, result.get('turnId'))
            else:
                self.finish(thread, nonce, 'failed', error='无法安全恢复原模型，后续循环已停止。')
        else:
            self.finish(thread, nonce, 'unknown', error=result.get('error') or '提交结果未知，循环已停止。')

    def reconcile(self, row):
        thread, nonce = row['thread'], row['pending']
        if row['mode'] == 'refresh':
            self.finish(thread, nonce, 'skipped')
            return
        try:
            owner = row['loop_owner']
            result = self.catalog.send_status(thread, nonce, **({'owner_token': owner} if owner else {}))
        except (SourceUnavailable, ValueError, KeyError, OSError):
            self.finish(thread, nonce, 'unknown', error='上一轮缺少可核对的回执，循环已停止。')
            return
        self.accept(thread, nonce, result, row)

    def restore_model(self, thread, turn, row):
        if not row['restore_model']:
            return True
        if not turn:
            return False
        try:
            return bool(self.catalog.restore_development_model(thread, turn, row['loop_owner'], row['restore_model']))
        except (SourceUnavailable, KeyError, ValueError, OSError):
            return False

    def pause_for_approval(self, thread, nonce, turn, owner):
        with self.db() as db:
            changed = db.execute('''UPDATE workspace_loop_v16
                SET state='paused',next_at=NULL,last_status='approval',error='此轮需要你的批准或输入，后续已暂停。'
                WHERE thread=? AND pending=? AND state IN ('running','paused')
                AND last_status IS NOT 'approval' ''', (thread, nonce)).rowcount
        if changed and owner and turn:
            try:
                self.catalog.interrupt(thread, turn, owner)
            except (SourceUnavailable, KeyError, ValueError, OSError):
                pass

    def complete_turn(self, thread, nonce, turn):
        stop = self.status(thread)['loop']['stopText']
        try:
            messages = self.catalog.history(thread)['messages'] if stop else []
        except (SourceUnavailable, ValueError, KeyError, OSError):
            self.finish(thread, nonce, 'unknown', error='无法核对停止条件，循环已停止。')
            return
        reached = any(item.get('role') == 'assistant' and item.get('turnId') == turn
                      and stop in (item.get('text') or '') for item in messages)
        self.finish(thread, nonce, 'complete', count=True, reached=reached)

    def finish(self, thread, nonce, result, *, count=False, reached=False, error=None):
        with self.db() as db:
            row = db.execute('SELECT * FROM workspace_loop_v16 WHERE thread=? AND pending=?', (thread, nonce)).fetchone()
            if not row:
                return
            runs = row['runs'] + int(count)
            skipped = row['skipped'] + int(result == 'skipped')
            state = row['state']
            if state in ('running', 'paused'):
                if error:
                    state = 'error'
                elif result == 'user-stopped':
                    state = 'stopped'
                elif reached or runs + skipped >= row['maximum']:
                    state = 'complete'
            next_at = max(self.clock(), row['next_at'] or self.clock()) if state == 'running' else None
            if next_at is not None and next_at <= self.clock():
                next_at += row['interval']
            if next_at is not None and row['deadline_at'] is not None and next_at > row['deadline_at']:
                state, next_at = 'complete', None
            db.execute('''UPDATE workspace_loop_v16 SET state=?,next_at=?,runs=?,skipped=?,last_status=?,
                          error=?,pending=NULL,reserved_at=NULL WHERE thread=? AND pending=?''',
                       (state, next_at, runs, skipped, result, error, thread, nonce))
