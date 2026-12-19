"""Read Codex's official app-server protocol and a private, optional cloud catalog."""

import atexit
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import queue
import re
import shutil
import sqlite3
import stat
import subprocess
from threading import Lock, RLock, Thread
from time import monotonic, time
from uuid import NAMESPACE_URL, UUID, uuid5

from attachments import DOCUMENT_TAG, AttachmentError, Store
from desktop_catalog import fingerprint, from_checkpoint
from history_search import HistorySearch

APP_CLI = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'
APP_SUPPORT = Path.home() / 'Library' / 'Application Support' / 'Codex Workspace'
BOUND_CLOUD = Path('/private/tmp') / f'codex-workspace-cloud-{os.getuid()}'
MAP_PAGE_SIZE = 2
MAP_TURN_LIMIT = 3
MAP_CACHE_SECONDS = 20
TURN_TERMINAL = ('completed', 'failed', 'interrupted')
REFERENCE_TAG = '[工作区历史引用，仅作背景]'
REFERENCE_PATH = re.compile(r"""(?i)(?:file:(?://)?|(?<![\w/:])(?:[A-Z]:[\\/]|/|~/))[^\s`'"<>）)\]】]+""")
LEGACY_SPEED = object()
TOOL_ACTIVITY = {
    'commandExecution': '运行命令', 'fileChange': '修改文件', 'mcpToolCall': '调用工具',
    'dynamicToolCall': '调用工具', 'webSearch': '搜索资料', 'imageGeneration': '生成图片',
}
APPROVAL_METHODS = {
    'item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
    'item/permissions/requestApproval', 'mcpServer/elicitation/request',
    'item/tool/requestUserInput', 'applyPatchApproval', 'execCommandApproval',
}
SEND_BUSY = '原聊天正在处理。请等本轮结束，草稿已保留。'
SEND_STALE = '原聊天最新回合已更新。请刷新后再发送。'
SEND_UNKNOWN_THREAD = '所选聊天不属于已读取的本机目录。请刷新目录，草稿已保留。'
SEND_PENDING = '此聊天已有一条待核对的发送。请先核对上一条，或等回复结束再重试。'
RESUME_NATIVE_WRITER = '原聊天正由 Codex 持有，这条消息没有发出。草稿已保留。'
MANUAL_FORK_CLAIM_SECONDS = 60
CONTINUATION_WRITER = '接续聊天正由另一个 Codex 窗口持有。这条消息没有发出。草稿已保留。'
WRITER_WAIT_SECONDS = 45
WRITER_WAIT_POLL_SECONDS = 1.5
WRITER_WAIT_EXPIRED = '等待写入已到期。这条消息没有发出，草稿已保留。'
WRITER_WAIT_CANCELLED = '已取消等待写入。这条消息没有发出，草稿已保留。'
CONTINUATION_UNVERIFIED = '已有接续聊天，但尚未核对是否可以继续。草稿已保留。'
RESUME_UNAVAILABLE = 'Codex 无法恢复这条原聊天，消息没有发出。草稿已保留。'
TRANSPORT_UNAVAILABLE = '无法连接本机 Codex App Server。'
UNASSIGNED = '__unassigned__'


class SourceUnavailable(Exception):
    """Safe to show in the local client; protocol stderr and payloads stay private."""


class MissingContinuation(SourceUnavailable):
    """No durable submission record exists for this thread and nonce."""


def stamp(value):
    if isinstance(value, (float, int)):
        return datetime.fromtimestamp(value, timezone.utc).isoformat()
    return value if isinstance(value, str) and value else None


class AppServer:
    def __init__(self, executable=None):
        self.executable = executable or (APP_CLI if Path(APP_CLI).is_file() else shutil.which('codex'))
        self.process = None
        self.lock = Lock()
        self.request_id = 0
        self.live = {}
        self.live_lock = Lock()
        atexit.register(self.close)

    def close(self):
        process, self.process = self.process, None
        if process and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

    def read(self, process, replies):
        try:
            for line in process.stdout:
                response = json.loads(line)
                if 'id' in response and 'method' not in response:
                    replies.put(response)
                elif 'method' in response:
                    self.event(response)
        except (OSError, ValueError):
            pass
        finally:
            replies.put(None)

    def event(self, response):
        method = response['method']
        supported = ('turn/started', 'turn/completed', 'item/agentMessage/delta', 'model/rerouted')
        if method not in supported and method not in APPROVAL_METHODS:
            return
        params = response.get('params') or {}
        turn = params.get('turn') or {}
        thread = params.get('threadId') or params.get('conversationId')
        turn_id = params.get('turnId') or turn.get('id')
        with self.live_lock:
            if thread and not turn_id and method in ('applyPatchApproval', 'execCommandApproval'):
                active = [key[1] for key, row in self.live.items() if key[0] == thread and row.get('status') == 'inProgress']
                if len(active) == 1:
                    turn_id = active[0]
            if not thread or not turn_id:
                return
            key = thread, turn_id
            if key not in self.live and len(self.live) >= 80:
                del self.live[next(iter(self.live))]
            state = self.live.setdefault(key, {})
            if method == 'item/agentMessage/delta':
                delta = params.get('delta', '')
                item_id = params.get('itemId')
                if item_id and state.get('streamItem') != item_id:
                    state['streamItem'] = item_id
                    state['partial'] = ''
                state['partial'] = (state.get('partial', '') + delta)[-24000:]
            elif method == 'model/rerouted':
                state['model'] = params.get('toModel')
            elif method.startswith('turn/'):
                state['status'] = turn.get('status')
            else:
                state['approvalRequired'] = True
                state['approvalMethod'] = method

    def observed(self, thread, turn):
        with self.live_lock:
            return dict(self.live.get((thread, turn), {}))

    def rpc(self, method, params):
        self.request_id += 1
        request = self.request_id
        self.process.stdin.write(json.dumps({'id': request, 'method': method, 'params': params}) + '\n')
        self.process.stdin.flush()
        while True:
            result = self.replies.get(timeout=15)
            if result is None:
                raise EOFError
            if result.get('id') != request:
                continue
            if 'error' in result:
                error = result['error']
                if method == 'thread/resume':
                    message = str(error.get('message', '')).casefold()
                    if error.get('code') == -32600 and 'already has an active writer' in message:
                        raise SourceUnavailable(RESUME_NATIVE_WRITER)
                    raise SourceUnavailable(RESUME_UNAVAILABLE)
                raise SourceUnavailable(f'Codex 未能读取 {method}。')
            return result['result']

    def call(self, method, params):
        if method not in ('project/list', 'thread/list', 'thread/read', 'thread/turns/list',
                          'thread/queue/add', 'thread/queue/list', 'thread/queue/delete',
                          'thread/name/set', 'thread/start', 'thread/resume', 'thread/fork', 'thread/loaded/list', 'turn/start', 'model/list',
                          'account/read', 'turn/interrupt', 'thread/searchOccurrences', 'thread/items/read',
                          'thread/items/list', 'thread/settings/update', 'thread/goal/get', 'thread/goal/clear'):
            raise ValueError('本地数据连接不支持此操作。')
        with self.lock:
            try:
                if self.process is None or self.process.poll() is not None:
                    if self.executable is None:
                        raise SourceUnavailable('没有找到本机 Codex App Server。')
                    self.process = subprocess.Popen(
                        [self.executable, 'app-server', '--stdio'], stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, encoding='utf-8',
                    )
                    self.replies = queue.Queue()
                    Thread(target=self.read, args=(self.process, self.replies), daemon=True).start()
                    self.rpc('initialize', {
                        'clientInfo': {'name': 'codex-workspace', 'version': '1.0.0'},
                        'capabilities': {'experimentalApi': True},
                    })
                    self.process.stdin.write('{"method":"initialized"}\n')
                    self.process.stdin.flush()
                return self.rpc(method, params)
            except (EOFError, OSError, queue.Empty, KeyError) as exc:
                self.close()
                raise SourceUnavailable(TRANSPORT_UNAVAILABLE) from exc


def pages(transport, method, params):
    used = set()
    result = []
    while True:
        page = transport.call(method, params)
        if not isinstance(page.get('data'), list):
            raise SourceUnavailable('Codex 未返回可核对的目录页。')
        result.extend(page['data'])
        cursor = page.get('nextCursor')
        if not cursor:
            return result
        if cursor in used:
            raise SourceUnavailable('Codex 目录的分页游标重复。')
        used.add(cursor)
        params = {**params, 'cursor': cursor}


def private_json(path):
    metadata = path.parent.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
        raise ValueError('目录快照的访问权限有误。')
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags), encoding='utf-8') as handle:
        metadata = os.fstat(handle.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
            raise ValueError('目录快照的访问权限有误。')
        return json.load(handle)


def persist_cloud_snapshot(snapshot, destination):
    destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    parent = destination.parent.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        return
    from tempfile import NamedTemporaryFile
    with NamedTemporaryFile(dir=destination.parent, mode='w', encoding='utf8', delete=False) as file:
        json.dump(snapshot, file, ensure_ascii=False)
        temporary = Path(file.name)
    try:
        temporary.replace(destination)
    finally:
        temporary.unlink(missing_ok=True)


def clean_title(value):
    return value.strip() if isinstance(value, str) and value.strip() else '无标题聊天'


def thread_status(value):
    status = value.get('type') if isinstance(value, dict) else value
    return {'active': 'running', 'running': 'running', 'inProgress': 'running', 'idle': 'idle', 'completed': 'idle',
            'systemError': 'failed', 'failed': 'failed', 'interrupted': 'interrupted'}.get(status, 'unknown')


def workspace_root(value):
    if not isinstance(value, str) or not os.path.isabs(value):
        return None
    try:
        path = os.path.realpath(value)
    except (ValueError, OSError, RecursionError):
        return None
    return path if path not in (os.path.sep, str(Path.home())) else None


def is_execution_thread(row):
    # Never classify from a title, agent-like wording, or fork ancestry.
    origin = row.get('source')
    return (row.get('executionOnly') is True
            or row.get('thread_source') == 'subagent' or row.get('threadSource') == 'subagent'
            or origin in ('subAgent', 'subagent')
            or isinstance(origin, dict) and ('subAgent' in origin or 'subagent' in origin))


def public_thread(row, *, source='codex'):
    key = row['id']
    live = source == 'codex'
    return {**({'executionOnly': True} if live and is_execution_thread(row) else {}),
            **({'recencyAt': stamp(row['recencyAt'])} if live and row.get('recencyAt') else {}),
            'id': key, 'title': clean_title(row.get('name') or row.get('title')),
            'updatedAt': stamp(row.get('updatedAt')), 'status': thread_status(row.get('status')),
            'source': source, 'openURL': f'thread://{key}?hostId=local' if live else f'https://chatgpt.com/c/{key}'}


def item_text(item):
    if item.get('type') == 'agentMessage':
        return item.get('text') or ''
    return '\n'.join(content['text'] for content in item.get('content', [])
                     if content.get('type') == 'text' and isinstance(content.get('text'), str)
                     and not content['text'].startswith((DOCUMENT_TAG, REFERENCE_TAG)))


def activity_summary(turn):
    """Expose recorded activity types and statuses without raw tool input or output."""
    if not turn:
        return []
    return [{'id': item['id'], 'kind': item['type'], 'label': TOOL_ACTIVITY[item['type']],
             'status': item.get('status')}
            for item in turn.get('items', []) if item.get('type') in TOOL_ACTIVITY and item.get('id')][-12:]


def saved_tail(location, turn_id, *, settings=False, exact=False):
    """Read only lifecycle and model evidence from the official rollout's bounded tail."""
    if not isinstance(location, str) or not location.endswith('.jsonl'):
        return None, None, {} if settings else None
    with open(location, 'rb') as source:
        offset = max(0, os.fstat(source.fileno()).st_size - 4 * 1024 * 1024)
        source.seek(offset)
        if offset:
            source.readline()
        latest = status = model = window_turn = None
        recorded = {}
        for line in source:
            if not line.endswith(b'\n'):
                return latest, 'incomplete', recorded if settings else model
            record = json.loads(line)
            event = record.get('payload') or {}
            if record.get('type') == 'turn_context' and event.get('turn_id'):
                window_turn = event['turn_id']
            if record.get('type') == 'turn_context' and window_turn == turn_id:
                model = event.get('model')
                recorded.update({'model': model, 'effort': event.get('effort'),
                                 'serviceTier': event.get('service_tier')})
            if (settings and window_turn == turn_id and status not in TURN_TERMINAL and
                    record.get('type') == 'response_item' and
                    event.get('type') in ('function_call_output', 'custom_tool_call_output')):
                output = str(event.get('output', ''))[:8192].casefold()
                if 'pretooluse' in output and any(marker in output for marker in ('blocked', 'denied', '拦截')):
                    recorded['toolBlocked'] = True
                    recorded['lastActivityAt'] = record.get('timestamp')
                    if all(word in output for word in ('astra', 'gpt-6.2-sol', 'fork_turns')):
                        recorded['toolBlockCode'] = 'astra_requires_sol'
            if record.get('type') != 'event_msg':
                continue
            lifecycle = {'task_started': 'active', 'task_complete': 'completed',
                         'turn_aborted': 'interrupted'}.get(event.get('type'))
            if lifecycle:
                event_turn = event.get('turn_id')
                if event_turn:
                    latest, status = event_turn, lifecycle
                    window_turn = event_turn
                elif lifecycle == 'interrupted' and latest:
                    status = lifecycle
                if exact and latest == turn_id and status in TURN_TERMINAL:
                    break
        return latest, status, recorded if settings else model


class Catalog:
    def __init__(self, transport=None, snapshot=None, *, import_snapshot=True, journal=None,
                 stages_db=None, attachment_store=None, desktop=None):
        self.transport = transport or AppServer()
        self.desktop = desktop
        self.view = None
        self.account_tag = None
        self.view_stale = False
        self.cloud_index = None
        self.snapshot = Path(snapshot) if snapshot else APP_SUPPORT / 'cloud-catalog.json'
        self.import_snapshot = import_snapshot and snapshot is None
        self.journal = Path(journal) if journal else APP_SUPPORT / 'create-receipts.sqlite3'
        self.stages_db = Path(stages_db) if stages_db else None
        self.attachments = attachment_store or Store()
        self.known = set()
        self.cloud_known = set()
        self.cache = {}
        self.project_cache = []
        self.project_index = {}
        self.thread_index = {}
        self.archived_ids = set()
        self.native_project = {}
        self.started_here = {}
        self.map_cache = {}
        self.owned_turns = {}
        self.unassigned = None
        self.rename_available = False
        self.lock = RLock()
        self.history_search = HistorySearch(self, item_text, stamp)

    def connect_journal(self):
        self.journal.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        parent = self.journal.parent.lstat()
        if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.getuid() or parent.st_mode & 0o077:
            raise SourceUnavailable('新聊天回执无法安全保存。')
        fd = os.open(self.journal, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            target = os.fstat(fd)
            if not stat.S_ISREG(target.st_mode) or target.st_uid != os.getuid() or target.st_mode & 0o077:
                raise SourceUnavailable('新聊天回执无法安全保存。')
        finally:
            os.close(fd)
        db = sqlite3.connect(self.journal)
        db.row_factory = sqlite3.Row
        db.execute('CREATE TABLE IF NOT EXISTS receipt (nonce TEXT PRIMARY KEY, request TEXT NOT NULL, '
                   'project TEXT NOT NULL, thread TEXT, turn TEXT, status TEXT NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS continuation (nonce TEXT PRIMARY KEY, request TEXT NOT NULL, '
                   'thread TEXT NOT NULL, expected TEXT NOT NULL, model TEXT, turn TEXT, actual_model TEXT, '
                   'status TEXT NOT NULL, error TEXT)')
        db.execute("CREATE UNIQUE INDEX IF NOT EXISTS one_local_sender ON continuation(thread) "
                   "WHERE status IN ('preparing','submitting','accepted','running','unknown')")
        db.execute('CREATE TABLE IF NOT EXISTS attachment_manifest (thread TEXT NOT NULL, nonce TEXT NOT NULL, '
                   'records TEXT NOT NULL, PRIMARY KEY(thread,nonce))')
        db.execute('CREATE TABLE IF NOT EXISTS development_restore (nonce TEXT PRIMARY KEY, owner_digest TEXT NOT NULL, '
                   'prior_model TEXT NOT NULL, settings TEXT NOT NULL, restored INTEGER NOT NULL DEFAULT 0)')
        db.execute('CREATE TABLE IF NOT EXISTS continuation_forks (nonce TEXT PRIMARY KEY, '
                   'source_attempt TEXT NOT NULL UNIQUE, source_thread TEXT NOT NULL, '
                   'project TEXT NOT NULL, expected TEXT NOT NULL, request TEXT NOT NULL, child TEXT, error TEXT)')
        db.execute('CREATE TABLE IF NOT EXISTS manual_continuations (nonce TEXT PRIMARY KEY, '
                   'source TEXT NOT NULL, target TEXT, request TEXT NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS manual_fork_claims (source TEXT PRIMARY KEY, nonce TEXT NOT NULL, '
                   'created REAL NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS writer_retry (nonce TEXT PRIMARY KEY, deadline REAL NOT NULL, '
                   'last_poll REAL NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0)')
        db.execute('CREATE TABLE IF NOT EXISTS turn_preferences (nonce TEXT PRIMARY KEY, request_effort TEXT, '
                   'request_speed TEXT, recorded_effort TEXT, recorded_tier TEXT)')
        return db

    def app_threads(self):
        if not self.journal.exists():
            return {}
        from contextlib import closing
        with closing(self.connect_journal()) as db:
            result = {}
            for row in db.execute("SELECT project,thread FROM receipt WHERE status='accepted'"):
                result.setdefault(row['project'], set()).add(row['thread'])
            for row in db.execute('SELECT project,child FROM continuation_forks WHERE child IS NOT NULL'):
                result.setdefault(row['project'], set()).add(row['child'])
        return result

    def read_snapshot(self, imported, saved):
        consumed = None
        loaded = {}
        if self.import_snapshot:
            try:
                consumed = private_json(BOUND_CLOUD / imported)
            except (OSError, ValueError):
                pass
        try:
            loaded = private_json(saved)
        except (OSError, ValueError):
            pass
        def permitted(value):
            return isinstance(value, dict) and (not self.desktop or not value.get('accountTag') or
                                                 value['accountTag'] == self.account_tag)
        if not permitted(loaded):
            loaded = {}
        if not permitted(consumed):
            consumed = None
        if consumed and (not loaded or str(consumed.get('syncedAt')) >= str(loaded.get('syncedAt'))):
            if consumed != loaded:
                try:
                    persist_cloud_snapshot(consumed, saved)
                except OSError:
                    pass
            return consumed
        return loaded

    def cloud(self):
        if self.cloud_index is not None:
            return self.cloud_index
        return self.read_snapshot('catalog.json', self.snapshot)

    def sync_desktop(self, account):
        tag = fingerprint(account)
        if self.account_tag is not None and self.account_tag != tag:
            self.view = None
            self.map_cache.clear()
            self.started_here.clear()
        self.account_tag = tag
        current = self.desktop.read(self.project_index, account)
        self.view_stale = current is None
        self.cloud_index = None
        if current is None and self.view is None and tag:
            try:
                current = from_checkpoint(self.project_index, self.local_snapshot(), self.cloud(),
                                          self.read_snapshot('sidebar.json', self.snapshot.with_name('sidebar.json')), tag)
            except (TypeError, ValueError, KeyError, AttributeError):
                current = None
        if current is not None:
            self.view = current
        if self.view is not None:
            raw = self.cloud()
            saved = {p['id']: p for p in raw.get('projects', [])}
            # Desktop can supply a new name before a new cloud history has
            # been exported. Never attribute a made-up sync time to that list.
            projects = []
            for key, title in self.view['titles'].items():
                row = saved.get(key, {'count': None, 'threads': [], 'syncedAt': None,
                                      'error': '此云项目还没有聊天目录快照。'})
                projects.append({**row, 'id': key, 'title': title})
            if raw.get('manualImport') is True:
                projects.extend(p for k, p in saved.items() if k not in self.view['titles'])
            self.cloud_index = {**raw, 'projects': projects}

    def local_snapshot(self):
        return self.read_snapshot('local-catalog.json', self.snapshot.with_name('local-catalog.json'))

    def sidebar(self):
        raw = self.read_snapshot('sidebar.json', self.snapshot.with_name('sidebar.json'))
        def records(section):
            output = []
            for item in raw.get(section, []):
                key = item.get('id')
                source = item.get('source')
                if not isinstance(key, str) or source not in ('codex', 'chatgpt') or not item.get('title'):
                    continue
                try:
                    if str(UUID(key)) != key:
                        continue
                except ValueError:
                    continue
                if source == 'codex' and (key in self.archived_ids or
                                          (self.desktop and key not in self.known)):
                    continue
                native = self.thread_index.get(key, {}) if source == 'codex' else {}
                summary = public_thread({**item, **native, 'name': native.get('name') or item['title']}, source=source)
                if source == 'chatgpt' and item.get('remoteHost') == 'durable':
                    summary.update(remoteHost='durable', openURL=f'codex://threads/{key}?hostId=durable')
                output.append({**summary, 'projectId': item.get('projectId')})
            return output
        account = raw.get('account')
        display_name = account.get('displayName') if isinstance(account, dict) else None
        result = {
            'pinned': records('pinned'), 'recent': records('recent'), 'sidebarSyncedAt': raw.get('syncedAt'),
            'account': {'displayName': display_name} if isinstance(display_name, str) and '@' not in display_name else None,
            'sections': raw.get('sections', []), 'preferences': raw.get('preferences', {}),
            'projectOrder': raw.get('projectOrder', []),
        }
        if self.view is not None:
            self.align_sidebar(result)
        return result

    def align_sidebar(self, sidebar):
        view = self.view
        order = [*view['order'], *sidebar['projectOrder'], *view['fallback_order'], *view['projects'], *view['titles']]
        allowed = self.cache.keys() | view['titles'].keys()
        sidebar['projectOrder'] = list(dict.fromkeys(k for k in order if k in allowed))
        placed = {tid: project for project, rows in self.cache.items() for tid in rows}
        cloud = {t['id']: public_thread(t, source='chatgpt') | {'projectId': p['id']}
                 for p in self.cloud().get('projects', []) for t in p.get('threads', [])}
        for item in sidebar['pinned'] + sidebar['recent']:
            if item['source'] == 'chatgpt':
                cloud.setdefault(item['id'], item)
        pins = [tid for tid in view['pins'] if tid in placed]
        pins += [tid for tid, row in self.thread_index.items()
                 if (row.get('section') or {}).get('name') == 'Pinned' and tid in placed]
        pinned = {tid: self.cache[placed[tid]][tid] | {'projectId': placed[tid]} for tid in pins}
        pinned.update({tid: cloud[tid] for tid in view['cloud_pins'] if tid in cloud})
        pinned.update({r['id']: r for r in sidebar['pinned'] if r.get('remoteHost') == 'durable'})
        sidebar['pinned'] = [pinned[tid] for tid in dict.fromkeys([*view['pin_order'], *pinned]) if tid in pinned]
        # A host shortcut can point into a project. Keep that shortcut and
        # resolve its destination by ID, even if history has a null projectId.
        recent = [r for r in sidebar['recent'] if r['id'] not in pinned]
        # Keep the host's mixed-source ordering exactly. Only insert local
        # activity newer than the host checkpoint, and never add project rows.
        cutoff = sidebar.get('sidebarSyncedAt') or ''
        changed = []
        for tid, row in self.cache[UNASSIGNED].items():
            if tid in pinned or row.get('executionOnly'):
                continue
            when = row.get('recencyAt') or row.get('updatedAt') or ''
            if when > cutoff:
                changed.append(row | {'projectId': None})
        changed.sort(key=lambda x: x.get('recencyAt') or x.get('updatedAt') or '', reverse=True)
        moved = {t['id'] for t in changed}
        sidebar['recent'] = (changed + [t for t in recent if t['id'] not in moved])[:max(15, len(sidebar['recent']))]

    def sync_index(self):
        projects = pages(self.transport, 'project/list', {'limit': 100})
        rows = pages(self.transport, 'thread/list', {
            'archived': False, 'currentAccountOnly': True, 'useStateDbOnly': True, 'limit': 100,
        })
        self.project_index = {row['id']: row for row in projects}
        self.thread_index = {row['id']: row for row in rows}
        try:
            archived = pages(self.transport, 'thread/list', {
                'archived': True, 'currentAccountOnly': True, 'useStateDbOnly': True, 'limit': 100,
            })
            self.archived_ids = {row['id'] for row in archived}
        except SourceUnavailable:
            pass
        self.archived_ids.difference_update(self.thread_index)
        for key in self.thread_index.keys() & self.started_here.keys():
            del self.started_here[key]

    def live_projects(self, authoritative):
        """Attach historical metadata only to live IDs. Desktop IDs are the
        durable keys used by drafts, point maps and project controllers."""
        saved = {row['id']: row for row in authoritative.get('projects', [])}
        by_native = {v: k for k, v in self.view['projects'].items()}
        projects = []
        for native, row in self.project_index.items():
            stable = by_native.get(native, native)
            cloud = self.view['links'].get(stable)
            name = row.get('name') or saved.get(stable, {}).get('title')
            projects.append({'id': stable, 'native': native, 'localTitle': name,
                             'title': self.view['titles'].get(cloud) or name, 'linkedProjectId': cloud,
                             'threads': saved.get(stable, {}).get('threads', [])})
        return {'projects': projects, 'unassignedThreads': authoritative.get('unassignedThreads', [])}

    def project_listing(self, authoritative, error):
        live = self.view is not None
        if live:
            authoritative = self.live_projects(authoritative)
        baseline = {row['id']: row for row in authoritative.get('projects', [])}
        self.native_project = {}
        native_roots = {}
        for key, row in self.project_index.items() if not live else ():
            for root in row.get('roots', []):
                path = workspace_root(root.get('path'))
                if path:
                    native_roots.setdefault(path, set()).add(key)

        listings = dict(baseline)
        claimed_native = set()
        for key, project in baseline.items():
            if live:
                native = project['native']
                self.native_project[key] = self.project_index[native]
                claimed_native.add(native)
                continue
            paths = [project.get('path'), *project.get('rootPaths', [])]
            matches = set().union(*(native_roots.get(workspace_root(path), set()) for path in paths))
            named = {match for match in matches if self.project_index[match].get('name') == project.get('title')}
            primary = native_roots.get(workspace_root(project.get('path')), set())
            if len(named) == 1:
                matches = named
            elif len(primary) == 1:
                matches = primary
            native = key if key in self.project_index else next(iter(matches)) if len(matches) == 1 else None
            if native:
                self.native_project[key] = self.project_index[native]
                claimed_native.add(native)
        for key, project in self.project_index.items():
            if key not in claimed_native:
                listings[key] = {}
                self.native_project[key] = project

        roots = {}
        native_owners = {}
        explicit = {}
        context = {
            row['id']: row for row in authoritative.get('unassignedThreads', [])
        }
        for key, project in listings.items():
            native = self.native_project.get(key, {})
            if native:
                native_owners.setdefault(native['id'], set()).add(key)
            paths = [project.get('path'), *project.get('rootPaths', []),
                     *(root.get('path') for root in native.get('roots', []))]
            for value in paths:
                path = workspace_root(value)
                if path:
                    roots.setdefault(path, set()).add(key)
            for row in project.get('threads', []):
                context[row['id']] = row
                explicit.setdefault(row['id'], set()).add(key)

        for key, ids in self.app_threads().items():
            if key in listings:
                for thread_id in ids:
                    explicit.setdefault(thread_id, set()).add(key)

        self.cache = {key: {} for key in listings}
        unassigned = {}
        ids = self.thread_index.keys() | self.started_here.keys()
        if not live and (not self.desktop or error):
            ids |= context.keys()
        for thread_id in ids - self.archived_ids:
            saved = context.get(thread_id, {})
            observed = self.thread_index.get(thread_id, self.started_here.get(thread_id, {}))
            row = {**saved, **observed}
            row['name'] = observed.get('name') or saved.get('title')
            native = observed.get('projectId')
            candidates = native_owners.get(native, set()) if native else explicit.get(thread_id, set())
            membership = 'project'
            direct = bool(native)
            if live and native and native in listings:
                candidates = {native}
            elif live and not native:
                if thread_id in self.view['blocked']:
                    candidates, direct = set(), True
                elif thread_id in self.view['placed']:
                    owner = self.view['placed'][thread_id]
                    candidates = {owner} if owner in listings else native_owners.get(owner, set())
                    direct = True
            if not candidates and not direct:
                candidates = roots.get(workspace_root(row.get('cwd')), set())
                membership = 'workspace'
            if len(candidates) == 1:
                key = next(iter(candidates))
                self.cache[key][thread_id] = {**public_thread(row), 'membership': membership}
            else:
                unassigned[thread_id] = public_thread(row)
        self.cache[UNASSIGNED] = unassigned

        return [{
            'id': key, 'title': clean_title(project.get('title') or self.project_index.get(key, {}).get('name')),
            **({'linkedProjectId': project.get('linkedProjectId'), 'localTitle': project.get('localTitle'),
                'threadOrder': self.view['manual'].get(project.get('linkedProjectId') or key, [])} if live else {}),
            'source': 'codex', 'freshness': 'snapshot' if project and not live else ('stale' if error else 'live'),
            'metadataFreshness': 'stale' if error else 'live',
            'syncedAt': project.get('syncedAt', authoritative.get('syncedAt')),
            'count': len(self.cache[key]),
            'error': project.get('error') or error, 'canCreate': not error and key in self.native_project,
        } for key, project in listings.items()]

    def projects(self):
        with self.lock:
            error = None
            try:
                self.sync_index()
            except SourceUnavailable as exc:
                error = str(exc)
            if self.desktop and not error:
                try:
                    account = self.transport.call('account/read', {'refreshToken': False})
                    self.sync_desktop(account)
                except SourceUnavailable:
                    self.view_stale = True
            self.rename_available = not error
            authoritative = self.local_snapshot()
            self.project_cache = self.project_listing(authoritative, error)
            self.unassigned = {
                'id': UNASSIGNED, 'title': '未归项目', 'source': 'codex',
                'freshness': 'snapshot' if authoritative and not self.view else ('stale' if error else 'live'),
                'syncedAt': None if self.view else authoritative.get('syncedAt'), 'count': len(self.cache[UNASSIGNED]),
                'error': error, 'canCreate': False,
            }
            self.known = {key for records in self.cache.values() for key in records}
            output = list(self.project_cache)
            cloud = self.cloud()
            for project in cloud.get('projects', []):
                if not isinstance(project, dict) or not isinstance(project.get('id'), str):
                    continue
                output.append({'id': project['id'], 'title': clean_title(project.get('title')), 'source': 'chatgpt',
                               'freshness': 'snapshot', 'count': project.get('count'),
                               'syncedAt': project.get('syncedAt', cloud.get('syncedAt')), 'error': project.get('error'),
                               'mapReadable': any(self.cloud_turns(project['id'], row['id']).get('turns')
                                                  for row in project.get('threads', []))})
            sidebar = self.sidebar()
            if self.desktop:
                sidebar['desktopSync'] = True
                sidebar['cloudSyncedAt'] = cloud.get('syncedAt')
                sidebar['desktopMatched'] = self.view is not None
                sidebar['expandedProjects'] = bool(self.view and self.view['expanded'])
                if self.view:
                    opened = set(self.view['open_projects'])
                    for project in output:
                        project['sidebarExpanded'] = project['id'] in opened
                sidebar['desktopStale'] = bool(self.view_stale or error)
                # One revision includes labels, membership, order, thread status
                # and cloud checkpoint. A refresh cannot mix two generations.
                directory = {p['id']: self.threads(p['id']) for p in [*output, self.unassigned]}
                signature = json.dumps([output, directory, sidebar], sort_keys=True, ensure_ascii=False)
                sidebar['catalogRevision'] = sha256(signature.encode()).hexdigest()
                sidebar['directory'] = directory
            visible = [*sidebar['pinned'], *sidebar['recent']]
            placement = {}
            for key, entries in self.cache.items():
                for item in entries:
                    placement[item] = key if item not in placement else None
            for item in visible:
                key = placement.get(item['id'])
                if item['source'] == 'codex' and key is not None:
                    item['mapProjectId'] = key
            self.known.update(item['id'] for item in visible if item['source'] == 'codex')
            self.cloud_known = {item['id'] for item in visible if item['source'] == 'chatgpt'}
            position = {key: rank for rank, key in enumerate(sidebar['projectOrder'])}
            output.sort(key=lambda row: position.get(row['id'], len(position)))
            return {'projects': output, 'error': error, 'capabilities': {
                        'send': not error, 'rename': self.rename_available, 'sendNew': bool(not error and self.native_project),
                        'forkOnWriter': not error, 'continueOnWriter': not error,
                        'references': not error, 'createStatus': True, 'retryWriter': not error,
                        'dispatched': True},
                    'unassignedCount': self.unassigned['count'],
                    'unassigned': self.unassigned, **sidebar}

    def threads(self, key):
        with self.lock:
            cloud = self.cloud()
            snapshot = next((item for item in cloud.get('projects', []) if item.get('id') == key), None)
            if snapshot is not None:
                return {'threads': [public_thread(row, source='chatgpt') | {
                            'mapReadable': bool(self.cloud_turns(key, row['id']).get('turns')),
                        } for row in snapshot.get('threads', [])],
                        'count': snapshot.get('count'), 'freshness': 'snapshot', 'error': snapshot.get('error'),
                        'syncedAt': snapshot.get('syncedAt', cloud.get('syncedAt'))}
            project = self.unassigned if key == UNASSIGNED else next(
                (row for row in self.project_cache if row['id'] == key), None)
            if project is None:
                raise SourceUnavailable('请从已读取的 Codex 项目中选择。')
            entries = self.cache.get(key, {})
            records = sorted(entries.values(), key=lambda row: (
                row.get('recencyAt') or row.get('updatedAt') or '', row['id']), reverse=True)
            return {'threads': records, 'count': project['count'], 'error': project['error'],
                    'freshness': project['freshness'], 'syncedAt': project.get('syncedAt'),
                    'metadataFreshness': project.get('metadataFreshness')}

    def cloud_turns(self, project, key):
        try:
            if str(UUID(key)) != key:
                return {}
        except (ValueError, TypeError, AttributeError):
            return {}
        filename = f'cloud-turns/{key}.json'
        data = self.read_snapshot(filename, self.snapshot.parent / filename)
        if (data.get('projectId') != project or data.get('threadId') != key or
                data.get('source') != 'chatgpt' or not isinstance(data.get('turns'), list)):
            return {}
        return data

    def cloud_project_for_thread(self, key):
        return next((item['id'] for item in self.cloud().get('projects', [])
                     if any(row.get('id') == key for row in item.get('threads', []))), None)

    def cloud_history(self, project, key):
        data = self.cloud_turns(project, key) if project else {}
        turns = data.get('turns', [])
        messages = [
            {'id': item['id'], 'role': 'user' if item['type'] == 'userMessage' else 'assistant',
             'text': item_text(item), 'turnId': turn['id'], 'turnStatus': turn.get('status'),
             'createdAt': stamp(turn.get('startedAt'))}
            for turn in reversed(turns) for item in turn.get('items', []) if item_text(item)
        ]
        return {
            'messages': messages, 'before': None, 'turnId': turns[0]['id'] if turns else None,
            'status': 'unknown', 'source': 'chatgpt', 'syncedAt': data.get('syncedAt'),
            'historyPartial': not data or bool(data.get('partial')),
            'capabilities': {'send': False, 'rename': False},
            'error': None if data else '此快照包含云项目聊天目录。请在 ChatGPT 打开原聊天。',
        }

    def history(self, key, before=None):
        with self.lock:
            if key not in self.known:
                project = self.cloud_project_for_thread(key)
                if project or key in self.cloud_known:
                    return self.cloud_history(project, key)
                raise SourceUnavailable('请从项目内已读取的聊天中选择。')
            row = self.transport.call('thread/read', {'threadId': key, 'includeTurns': False})['thread']
            if row.get('id') != key:
                raise SourceUnavailable('当前聊天与请求的聊天不符，请刷新。')
            params = {'threadId': key, 'itemsView': 'full', 'limit': 12, 'sortDirection': 'desc'}
            if before:
                params['cursor'] = before
            listing = self.transport.call('thread/turns/list', params)
            if not isinstance(listing.get('data'), list):
                raise SourceUnavailable('Codex 未返回可核对的聊天历史页。')
            turns = listing['data']
            messages = []
            manifests = self.attachment_manifests(key)
            for turn in reversed(turns):
                for item in turn.get('items', []):
                    kind = item.get('type')
                    role = {'userMessage': 'user', 'agentMessage': 'assistant'}.get(kind)
                    content = item_text(item) if role else ''
                    attachments = self.history_attachments(item, manifests) if role == 'user' else []
                    if content or attachments:
                        messages.append({'id': item['id'], 'role': role, 'text': content, 'turnId': turn['id'],
                                         'createdAt': stamp(turn.get('startedAt')), 'attachments': attachments,
                                         'turnStatus': turn.get('status')})
            latest = turns[0] if turns and not before else None
            status = thread_status(row.get('status'))
            can_send = False
            recorded = {}
            with closing(self.connect_journal()) as db:
                fork = self.continuation_ancestry(db, key)
                continuation = self.continuation_availability(db, key, latest['id'] if latest else None)
            if latest:
                try:
                    saved, lifecycle, recorded = saved_tail(row.get('path'), latest['id'], settings=True)
                    can_send = (status not in ('running', 'failed') and latest.get('status') in TURN_TERMINAL
                                and (saved == latest['id'] and lifecycle in TURN_TERMINAL or
                                     self.inherited_tail(row, latest['id'], saved, lifecycle, fork)))
                    if lifecycle == 'active' or latest.get('status') == 'inProgress':
                        status = 'running'
                    elif can_send:
                        status = 'idle'
                except (OSError, ValueError):
                    pass
            return {'messages': messages, 'before': listing.get('nextCursor'), 'status': status,
                    'executionOnly': is_execution_thread(row),
                    'threadId': key, 'windowTurns': [t['id'] for t in reversed(turns)],
                    'turnId': latest['id'] if latest else turns[0]['id'] if turns else None,
                    'turnStatus': latest.get('status') if latest else None,
                    'activities': activity_summary(latest),
                    'modelSettings': {'model': row.get('model'), 'effort': row.get('reasoningEffort')},
                    'turnSettings': recorded,
                    'capabilities': {'send': can_send, 'rename': self.rename_available},
                    **continuation}

    @staticmethod
    def normalize_references(references):
        if references is None:
            return []
        if not isinstance(references, list) or len(references) > 2:
            raise ValueError('最多可引用两个本机保存回合。')
        result = []
        for ref in references:
            if not isinstance(ref, dict) or set(ref) != {'thread', 'turn'} or not all(
                    isinstance(value, str) and 0 < len(value) <= 200 for value in ref.values()):
                raise ValueError('引用必须指向实际的本机聊天和回合。')
            entry = {'thread': str(UUID(ref['thread'])), 'turn': ref['turn']}
            if entry in result:
                raise ValueError('同一保存回合只能引用一次。')
            result.append(entry)
        return result

    def reference(self, thread, turn, *, with_anchor=False):
        from task_routes import is_dispatched_agent

        ref = self.normalize_references([{'thread': thread, 'turn': turn}])[0]
        thread, turn = ref['thread'], ref['turn']
        with self.lock:
            if thread not in self.known:
                raise SourceUnavailable('引用回合须属于已读取的本机聊天。')
            row = self.transport.call('thread/read', {'threadId': thread, 'includeTurns': False})['thread']
            if row['id'] != thread:
                raise SourceUnavailable('无法核对引用回合。')
            official_agent = is_execution_thread(row)
            try:
                if official_agent or is_dispatched_agent(thread):
                    raise SourceUnavailable('自动派发的子聊天只能查看正式回件，不能作为发送引用。')
            except (OSError, sqlite3.Error) as exc:
                raise SourceUnavailable('暂时无法核对引用来源。') from exc
            query = {'threadId': thread, 'limit': 100, 'sortDirection': 'desc', 'itemsView': 'summary'}
            seen = set()
            contains_newer_turn = False
            for _ in range(20):
                result = self.transport.call('thread/turns/list', query)
                turns = result['data']
                match = next((index for index, entry in enumerate(turns) if entry['id'] == turn), None)
                if match is not None:
                    if turns[match].get('status') not in TURN_TERMINAL:
                        break
                    if not contains_newer_turn and match == 0:
                        saved, lifecycle, _ = saved_tail(row.get('path'), turn)
                        with closing(self.connect_journal()) as db:
                            fork = self.continuation_ancestry(db, thread)
                        if (saved != turn or lifecycle not in TURN_TERMINAL) and not self.inherited_tail(
                                row, turn, saved, lifecycle, fork):
                            break
                    item_query = {'threadId': thread, 'turnId': turn, 'sortDirection': 'asc', 'limit': 100,
                                  'deferOutput': {'commandExecution': True, 'mcpToolCall': True}}
                    items, item_cursors = [], set()
                    for _ in range(10):
                        listing = self.transport.call('thread/items/list', item_query)
                        items.extend(entry['item'] for entry in listing['data'] if entry['turnId'] == turn
                                     and entry['item'].get('type') in ('userMessage', 'agentMessage'))
                        item_cursor = listing.get('nextCursor')
                        if not item_cursor:
                            break
                        if item_cursor in item_cursors:
                            raise SourceUnavailable('引用回合的内容分页未能核对。')
                        item_cursors.add(item_cursor)
                        item_query['cursor'] = item_cursor
                    else:
                        raise SourceUnavailable('引用回合的内容超出可核对范围。')
                    quote = {}
                    for label, kind in [('user', 'userMessage'), ('assistant', 'agentMessage')]:
                        content = '\n\n'.join(item_text(item) for item in items if item.get('type') == kind)
                        quote[label] = REFERENCE_PATH.sub('[路径已省略]', content).strip()[:2400]
                    if not any(quote.values()):
                        raise SourceUnavailable('所选回合没有可引用的文字。')
                    if with_anchor:
                        quote['message'] = next((item['id'] for item in items if item.get('id') and item_text(item).strip()), '')
                    return quote
                cursor = result.get('nextCursor')
                if not cursor or cursor in seen:
                    break
                seen.add(cursor)
                query['cursor'] = cursor
                contains_newer_turn |= bool(turns)
            raise SourceUnavailable('未找到可核对的已保存回合。草稿已保留。')

    @staticmethod
    def preference_options(effort, speed):
        if effort is not None and (not isinstance(effort, str) or not effort or len(effort) > 40):
            raise ValueError('推理深度无效。')
        if speed is not LEGACY_SPEED and speed is not None and speed not in ('standard', 'fast'):
            raise ValueError('速度设置无效。')
        return ({'effort': effort} if effort is not None else {}) | (
            {'speed': speed} if speed is not LEGACY_SPEED else {}
        )

    def transport_options(self, model, effort, speed):
        if effort is not None or speed == 'fast':
            supported = next((entry for entry in self.models()['models'] if entry['id'] == model), None)
            if not supported:
                raise SourceUnavailable('请先选择一个仍在目录中的模型，再设置推理或快速。')
            options = supported.get('supportedReasoningEfforts') or []
            if effort is not None and not any(row['reasoningEffort'] == effort for row in options):
                raise SourceUnavailable('所选模型不支持这档推理深度。未发送，草稿已保留。')
            if speed == 'fast':
                if not any(row['id'] == 'priority' for row in supported.get('serviceTiers', [])):
                    raise SourceUnavailable('所选模型不支持快速服务档。未发送，草稿已保留。')
                account = self.transport.call('account/read', {'refreshToken': False}).get('account') or {}
                if account.get('type') != 'chatgpt':
                    raise SourceUnavailable('快速档仅在当前 ChatGPT 登录下可选。未发送，草稿已保留。')
        params = {'effort': effort} if effort is not None else {}
        if speed is LEGACY_SPEED or speed == 'standard':
            params['serviceTierForTurn'] = 'default'
        elif speed == 'fast':
            params['serviceTierForTurn'] = 'priority'
        return params

    @staticmethod
    def record_preferences(db, nonce, effort, speed):
        if effort is not None or speed is not LEGACY_SPEED:
            db.execute('INSERT INTO turn_preferences(nonce,request_effort,request_speed) VALUES (?,?,?)',
                       (nonce, effort, 'standard' if speed is LEGACY_SPEED else speed))

    @staticmethod
    def preference_receipt(db, nonce):
        row = db.execute('SELECT * FROM turn_preferences WHERE nonce=?', (nonce,)).fetchone()
        if row is None:
            return {}
        return {'requestedEffort': row['request_effort'], 'requestedSpeed': row['request_speed'],
                'recordedEffort': row['recorded_effort'], 'recordedServiceTier': row['recorded_tier']}

    def attachment_manifests(self, key):
        if not self.journal.exists():
            return {}
        with closing(sqlite3.connect(self.journal.absolute().as_uri() + '?mode=ro', uri=True)) as db:
            try:
                rows = db.execute('SELECT nonce,records FROM attachment_manifest WHERE thread=?', (key,)).fetchall()
            except sqlite3.OperationalError:
                return {}
        return {nonce: json.loads(records) for nonce, records in rows}

    def search_thread(self, thread, query, *, scope='all', cursor=None, artifact_broker=None):
        with self.lock:
            if thread not in self.known:
                raise SourceUnavailable('查找限已读取的本机 Codex 聊天。')
        return self.history_search.search(thread, query, scope, cursor, artifact_broker)

    def locate_message(self, thread, message, turn_id):
        with self.lock:
            if thread not in self.known:
                project = self.cloud_project_for_thread(thread)
                if project:
                    history = self.cloud_history(project, thread)
                    matches = [row for row in history['messages']
                               if (not message or row['id'] == message) and (not turn_id or row['turnId'] == turn_id)]
                    if (message or turn_id) and matches:
                        row = matches[0]
                        return history | {'anchorId': row['id'], 'locatedTurnId': row['turnId']}
                raise SourceUnavailable('此消息不在可读取的聊天记录中。')
        return self.history_search.locate(thread, message, turn_id)

    def history_attachments(self, item, manifests):
        nonce = item.get('clientId')
        if nonce in manifests:
            return manifests[nonce]
        references = []
        for content in item.get('content', []):
            if content.get('type') == 'localImage':
                entry = self.attachments.image_summary(content.get('path'))
                if entry:
                    references.append(entry)
            elif content.get('type') == 'image':
                references.append(self.attachments.inline_url(content.get('url')) or {
                    'id': None, 'name': '图片', 'mime': 'image/*', 'size': None, 'available': False,
                })
            elif content.get('type') == 'text' and isinstance(content.get('text'), str):
                message = content['text']
                if message.startswith(DOCUMENT_TAG):
                    marker = message.partition(']')[0][len(DOCUMENT_TAG):]
                    if marker in manifests:
                        return manifests[marker]
        return references

    @staticmethod
    def save_attachments(db, thread, nonce, records):
        if records:
            db.execute('INSERT INTO attachment_manifest VALUES (?,?,?)',
                       (thread, nonce, json.dumps(records, ensure_ascii=False)))

    def cloud_map_lane(self, entry):
        data = self.cloud_turns(entry['projectId'], entry['id'])
        turns = []
        for turn in reversed(data.get('turns', [])):
            visible = {}
            for item in turn.get('items', []):
                text = item_text(item).strip()
                if text:
                    role = 'user' if item['type'] == 'userMessage' else 'assistant'
                    visible[role] = {'id': item['id'], 'text': text[:900], 'attachments': [], 'truncated': role in visible or len(text) > 900}
            if visible:
                anchor = (visible.get('user') or visible['assistant'])['id']
                turns.append({'id': turn['id'], 'anchor': anchor, 'createdAt': stamp(turn.get('startedAt')),
                              'status': turn.get('status'), **visible})
        return entry | {'turns': turns, 'before': None, 'syncedAt': data.get('syncedAt'),
                        'historyPartial': not data or bool(data.get('partial'))}

    def project_turns(self, project, thread, cursor=None):
        """One explicitly requested ordinary chat, with the same page size as the reader."""
        from task_routes import is_dispatched_agent
        with self.lock:
            item = self.cache.get(project, {}).get(thread)
            if (not item or item.get('source') != 'codex' or is_execution_thread(item)
                    or project == UNASSIGNED or item.get('id') != thread
                    or thread not in self.known or is_dispatched_agent(thread)):
                raise ValueError('请从本项目中选择普通聊天。')
            row = {'id': thread, 'projectId': project}
            if thread not in self.current_map_members([row]):
                raise ValueError('聊天已移出项目、归档或暂时无法核对。')
            return self.map_lane(row, cursor, compact=True, fresh=True)

    def map_lane(self, entry, cursor, *, fresh=False, compact=False):
        key = (entry['id'], cursor, compact)
        now = monotonic()
        cached = self.map_cache.get(key)
        if not fresh and cached is not None and now - cached[0] < MAP_CACHE_SECONDS:
            return entry | cached[1]
        self.map_cache = {key: value for key, value in self.map_cache.items()
                          if now - value[0] < MAP_CACHE_SECONDS}
        params = {'threadId': entry['id'], 'limit': 12 if compact else MAP_TURN_LIMIT, 'itemsView': 'full', 'sortDirection': 'desc'}
        if cursor:
            params['cursor'] = cursor
        result = self.transport.call('thread/turns/list', params)
        if not isinstance(result.get('data'), list):
            raise SourceUnavailable('Codex 未返回可核对的聊天历史页。')
        turns = []
        manifests = self.attachment_manifests(entry['id'])
        for turn in reversed(result['data']):
            messages = {}
            artifact_sources = []
            for item in turn.get('items', []):
                kind = {'userMessage': 'user', 'agentMessage': 'assistant'}.get(item.get('type'))
                if not kind:
                    continue
                text_value = item_text(item).strip()
                excerpt = text_value[:900]
                attachments = self.history_attachments(item, manifests) if kind == 'user' else []
                if not compact and kind == 'assistant' and text_value and len(artifact_sources) < 60:
                    artifact_sources.append({'id': item['id'], 'text': text_value[:32000]})
                if excerpt or attachments:
                    saved = messages.get(kind, {})
                    collected = {row.get('id') or (row['name'], row.get('mime')): row
                                 for row in [*saved.get('attachments', []), *attachments]}
                    messages[kind] = {'id': item['id'], 'text': excerpt, 'attachments': list(collected.values()),
                                      'truncated': bool(saved) or len(excerpt) < len(text_value)}
                    if compact:
                        messages[kind]['attachments'] = [{'name': f.get('name', '附件')} for f in collected.values()]
            if messages:
                anchor = (messages.get('user') or messages['assistant'])['id']
                turns.append({'id': turn['id'], 'anchor': anchor, 'createdAt': stamp(turn.get('startedAt')),
                              'status': turn.get('status'), **messages,
                              **({} if compact else {'artifactSources': artifact_sources, 'activities': activity_summary(turn)})})
        snapshot = {'turns': turns, 'before': result.get('nextCursor')}
        if compact:
            return entry | snapshot
        if len(self.map_cache) >= 64:
            del self.map_cache[next(iter(self.map_cache))]
        self.map_cache[key] = (now, snapshot)
        return entry | snapshot

    def map_stages(self, project, threads):
        from contextlib import closing
        native = self.native_project.get(project) or {}
        roots = native.get('roots', [])
        if self.stages_db:
            path = self.stages_db
        elif len(roots) == 1:
            path = Path(roots[0]['path']) / 'task-panel' / 'panel.coord.sqlite3'
        else:
            return []
        if not path.is_file():
            return []
        placeholders = ', '.join('?' for _ in threads)
        with closing(sqlite3.connect(path.absolute().as_uri() + '?mode=ro', uri=True, timeout=0.5)) as db:
            db.row_factory = sqlite3.Row
            records = db.execute(
                'SELECT id,thread,route,parent,title,goal,issue,kind,complete,waiting,source FROM node '
                f'WHERE thread IN ({placeholders}) ORDER BY rowid', threads,
            ).fetchall()
        groups = {}
        for row in records:
            ref = json.loads(row['source'])
            if not isinstance(ref, dict) or ref.get('thread') != row['thread']:
                continue
            source = {'thread': row['thread'], 'message': ref.get('message'), 'quote': (ref.get('quote') or '')[:900]}
            data = {key: row[key] for key in ('id', 'route', 'parent', 'title', 'goal', 'issue', 'kind')}
            data['status'] = 'complete' if row['complete'] else 'waiting' if row['waiting'] else 'open'
            groups.setdefault(row['thread'], []).append(data | {'source': source})
        return [{'threadId': key, 'stages': stages} for key, stages in groups.items()]

    def map_page(self, project, thread, *, after=None, lane=None, cursor=None):
        with self.lock:
            members = {key: value for key, value in self.cache.get(project, {}).items()
                       if not is_execution_thread(value)}
            if thread not in members:
                return {'lanes': [], 'stageGroups': [], 'more': None, 'warnings': []}
            candidates = [entry for key, entry in members.items() if key != thread]
            candidates.sort(key=lambda item: (item.get('updatedAt') or '', item['id']), reverse=True)
            if lane:
                if lane == thread or lane not in members or after:
                    raise ValueError('该线路不在当前项目点线页。')
                entries, more = [members[lane]], None
            else:
                if cursor:
                    raise ValueError('请指定需要翻阅的线路。')
                ids = [item['id'] for item in candidates]
                if after and after not in ids:
                    raise ValueError('线路列表已更新，请从首页刷新。')
                start = ids.index(after) + 1 if after else 0
                entries = candidates[start:start + MAP_PAGE_SIZE]
                more = entries[-1]['id'] if start + len(entries) < len(candidates) else None
            lanes, warnings = [], []
            for item in entries:
                try:
                    lanes.append(self.map_lane(item, cursor))
                except (SourceUnavailable, KeyError, TypeError):
                    warnings.append({'threadId': item['id'], 'message': '该线程的实际回合暂时无法读取。'})
                    lanes.append(item | {'turns': [], 'before': None})
            try:
                stage_groups = self.map_stages(project, [thread, *[item['id'] for item in entries]])
            except (OSError, sqlite3.Error, ValueError, TypeError):
                stage_groups = []
                warnings.append({'threadId': thread, 'message': '登记的阶段暂时无法读取。'})
            return {'lanes': lanes, 'stageGroups': stage_groups, 'more': more, 'warnings': warnings}

    def selected_map_threads(self, projects, thread_ids, thread_selection, members):
        if thread_ids is None and thread_selection is None:
            return None, []
        if thread_ids is not None and thread_selection is not None:
            raise ValueError('请使用一种聊天勾选方式。')
        if thread_selection is not None and (
            not isinstance(thread_selection, dict) or any(key not in projects for key in thread_selection)
        ):
            raise ValueError('聊天勾选必须对应本次选中的项目。')

        def identities(value):
            if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
                raise ValueError('聊天勾选格式无效。')
            try:
                return list(dict.fromkeys(str(UUID(item)) for item in value))
            except ValueError:
                raise ValueError('聊天编号无效。') from None

        warnings = {}
        if thread_selection is not None:
            choices = {key: identities(rows) for key, rows in thread_selection.items()}
        else:
            choices = {key: [] for key in projects}
            for item in identities(thread_ids):
                groups = [key for key in projects if item in members.get(key, {})]
                if len(groups) != 1:
                    warnings[item] = '无法确认这条聊天在已选项目目录中的归属。'
                    continue
                choices[groups[0]].append(item)
        membership = {}
        incorrect_owner = False
        for key, threads in choices.items():
            for item in threads:
                if item not in members.get(key, {}):
                    warnings[item] = '聊天已移出此目录，或原来的归属暂不可核对。'
                    incorrect_owner = incorrect_owner or any(item in entries for entries in members.values())
                elif item in membership:
                    warnings[item] = '聊天的目录归属有冲突。请刷新目录后重试。'
                else:
                    membership[item] = key
        selected = {key: [item for item in rows if membership.get(item) == key and item not in warnings]
                    for key, rows in choices.items()}
        if warnings and not any(selected.values()) and (
            incorrect_owner or not any(key not in selected for key in projects)
        ):
            raise ValueError(next(iter(warnings.values())))
        return selected, [{'threadId': item, 'message': warning} for item, warning in warnings.items()]

    def current_map_members(self, entries):
        if not entries:
            return set()
        ids = {row['id']: row['projectId'] for row in entries}
        page = self.transport.call('thread/list', {
            'includedThreadIds': list(ids), 'limit': len(ids), 'useStateDbOnly': True,
            'currentAccountOnly': True, 'archived': False,
        })
        active = set()
        for row in page['data']:
            key = ids.get(row['id'])
            native = self.native_project.get(key, {}).get('id')
            native_owner = row.get('projectId')
            agrees = native_owner is None if key == UNASSIGNED else native_owner in (None, key, native)
            if key and agrees and not row.get('archived') and not is_execution_thread(row):
                active.add(row['id'])
        return active

    def map_overview(self, project, thread, *, after=None, lane=None, cursor=None, project_ids=None,
                     thread_ids=None, thread_selection=None, fresh=False):
        with self.lock:
            catalog = {row['id']: row for row in self.project_cache if row.get('source') == 'codex'}
            if self.unassigned is not None:
                catalog[UNASSIGNED] = self.unassigned
            members_by_project = dict(self.cache)
            for cloud in self.cloud().get('projects', []):
                key = cloud['id']
                if key in catalog:
                    continue
                catalog[key] = {'id': key, 'title': clean_title(cloud.get('title')),
                                'count': cloud.get('count'), 'source': 'chatgpt'}
                members_by_project[key] = {row['id']: public_thread(row, source='chatgpt')
                                           for row in cloud.get('threads', [])}
            if project_ids is None:
                project_ids = []
            if (not isinstance(project_ids, list) or
                    any(not isinstance(key, str) or key not in catalog for key in project_ids)):
                raise ValueError('这些线路必须来自已经读取的项目。')
            selection = list(dict.fromkeys(project_ids))
            for key in selection:
                if catalog[key]['source'] == 'codex':
                    members_by_project[key] = {identity: row for identity, row in members_by_project.get(key, {}).items()
                                               if not is_execution_thread(row)}
            choices, warnings = self.selected_map_threads(selection, thread_ids, thread_selection, members_by_project)
            anchor_included = (project in selection and catalog[project]['source'] == 'codex'
                               and thread in members_by_project.get(project, {}) and
                               (choices is None or project not in choices or thread in choices[project]))
            groups = []
            for key in selection:
                members = members_by_project.get(key, {})
                exact = choices.get(key) if choices is not None else None
                wanted = exact if exact is not None else members
                rows = [members[identity] | {'projectId': key, 'projectTitle': catalog[key]['title'],
                                             'source': catalog[key]['source']}
                        for identity in wanted if not (anchor_included and key == project and identity == thread)]
                groups.append(rows if exact is not None else sorted(
                    rows, key=lambda row: (row.get('updatedAt') or '', row['id']), reverse=True,
                ))
            ordered = []
            seen = {thread} if anchor_included else set()
            # Take each project's next lane before a project contributes another one.
            for index in range(max(map(len, groups), default=0)):
                for group in groups:
                    if index >= len(group):
                        continue
                    entry = group[index]
                    if entry['id'] not in seen:
                        seen.add(entry['id'])
                        ordered.append(entry)
            identifiers = [item['id'] for item in ordered]
            binding = sha256(json.dumps(['map-overview', project, thread, selection, choices],
                                        sort_keys=True, ensure_ascii=False).encode()).hexdigest()
            if after and choices is not None:
                after = self.history_search.unpack(after, binding).get('lane')
            if lane:
                if lane not in identifiers or after:
                    raise ValueError('该线路不属于当前选中的项目。')
                entries, more = [ordered[identifiers.index(lane)]], None
            else:
                if cursor or after and after not in identifiers:
                    raise ValueError('线路页已更新，请回到第一页。')
                start = identifiers.index(after) + 1 if after else 0
                stop = start + max(MAP_PAGE_SIZE, min(MAP_PAGE_SIZE * 2, len(selection)))
                entries = ordered[start:stop]
                more = entries[-1]['id'] if stop < len(ordered) else None
                if choices is not None and more:
                    more = self.history_search.pack(binding, {'lane': more})
            lanes, stages = [], []
            if choices is not None:
                requested = [row for row in entries if row['source'] == 'codex']
                if anchor_included:
                    requested.append({'id': thread, 'projectId': project})
                try:
                    active = self.current_map_members(requested)
                except (SourceUnavailable, KeyError, TypeError):
                    active = set()
                warnings.extend({'threadId': row['id'], 'message': '该线程已归档、移出项目或暂不可核对。'}
                                for row in requested if row['id'] not in active)
                entries = [item for item in entries if item['source'] == 'chatgpt' or item['id'] in active]
                anchor_included = anchor_included and thread in active
            included = {key: [] for key in selection}
            if anchor_included:
                included[project].append(thread)
            for row in entries:
                cloud = row['source'] == 'chatgpt'
                if not cloud:
                    included[row['projectId']].append(row['id'])
                try:
                    snapshot = self.cloud_map_lane(row) if cloud else self.map_lane(row, cursor, fresh=fresh)
                    if snapshot['turns'] or (lane and cursor):
                        # A tool-only page can still lead to older visible turns.
                        lanes.append(snapshot)
                    elif choices is not None:
                        warnings.append({'threadId': row['id'], 'message': '此云聊天暂无正文快照，可在 ChatGPT 查看。' if cloud else '这条已选聊天没有可显示的回合。'})
                except (SourceUnavailable, KeyError, TypeError):
                    warnings.append({'threadId': row['id'], 'message': '该线程的实际回合暂时无法读取。'})
            for key, threads in included.items():
                if not threads:
                    continue
                try:
                    stages.extend(group | {'projectId': key, 'projectTitle': catalog[key]['title']}
                                  for group in self.map_stages(key, threads))
                except (OSError, sqlite3.Error, ValueError, TypeError):
                    warnings.append({'threadId': threads[0], 'message': '该项目登记的阶段暂时无法读取。'})
            return {'lanes': lanes, 'stageGroups': stages, 'more': more, 'warnings': warnings,
                    'projects': [{k: catalog[key][k] for k in ('id', 'title', 'count', 'source')} for key in selection],
                    'anchorIncluded': anchor_included}

    def rename(self, key, name):
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 160:
            raise ValueError('聊天标题须为 1 到 160 字。')
        with self.lock:
            if key not in self.known or not self.rename_available:
                raise SourceUnavailable('只能为当前可读取的本机聊天修改标题。')
            name = name.strip()
            self.transport.call('thread/name/set', {'threadId': key, 'name': name})
            row = self.transport.call('thread/read', {'threadId': key, 'includeTurns': False})['thread']
            if row.get('name') != name:
                raise SourceUnavailable('已提交改名，请刷新核对原生标题。')
            self.thread_index[key] = row
            if key in self.started_here:
                self.started_here[key] = row
            for records in self.cache.values():
                if key in records:
                    records[key] = public_thread(row)
            return {'thread': public_thread(row), 'status': 'accepted'}

    @staticmethod
    def continuation_receipt(row, live=None):
        live = live or {}
        phase = 'unknown' if row['status'] in ('preparing', 'submitting') else row['status']
        code = {SEND_BUSY: 'busy', SEND_STALE: 'stale', SEND_PENDING: 'send_pending',
                RESUME_NATIVE_WRITER: 'native_thread_open',
                CONTINUATION_WRITER: 'continuation_thread_open', SEND_UNKNOWN_THREAD: 'unknown_thread',
                WRITER_WAIT_EXPIRED: 'writer_wait_expired', WRITER_WAIT_CANCELLED: 'writer_wait_cancelled',
                RESUME_UNAVAILABLE: 'resume_unavailable', TRANSPORT_UNAVAILABLE: 'transport_unavailable'}.get(row['error'])
        return {
            'threadId': row['thread'], 'turnId': row['turn'], 'status': phase,
            'model': row['model'], 'actualModel': row['actual_model'], 'error': row['error'],
            'partial': live.get('partial') or '', 'approvalRequired': bool(live.get('approvalRequired')),
            'approvalMethod': live.get('approvalMethod'),
            'sent': True if row['turn'] else None if phase == 'unknown' else False,
            'code': code,
        }

    @staticmethod
    def inherited_tail(row, expected, saved, lifecycle, fork):
        # App Server records forkedFromId and returns inherited turns even though
        # it does not copy the source turn's lifecycle events into the child rollout.
        return (fork is not None and saved is None and lifecycle is None
                and row.get('forkedFromId') == fork['source_thread'] and expected == fork['expected'])

    @staticmethod
    def continuation_ancestry(db, thread):
        return db.execute('SELECT * FROM continuation_forks WHERE child=? ORDER BY rowid DESC LIMIT 1',
                          (thread,)).fetchone()

    def continuation_availability(self, db, thread, expected, receipt=None):
        child = db.execute('SELECT * FROM continuation_forks WHERE source_thread=? AND expected=? '
                           'ORDER BY child IS NULL, rowid DESC LIMIT 1', (thread, expected)).fetchone()
        destination = child['child'] if child else None
        availability = {'continuationThreadId': destination,
                        'continuationOpenURL': f'thread://{destination}?hostId=local' if destination else None,
                        'continuationProjectId': child['project'] if destination else None,
                        'continuationPending': child is not None and not destination}
        if receipt is None:
            return availability
        return receipt | availability | {
            'canCreateContinuation': child is None and receipt['code'] in
            ('native_thread_open', 'continuation_thread_open') and receipt['sent'] is False,
        }

    def check_coordinator(self, project, thread):
        from task_routes import is_dispatched_agent

        with self.lock:
            row = self.cache.get(project,{}).get(thread)
            if not row or row.get('source')!='codex' or thread not in self.known or is_execution_thread(row):
                raise ValueError('主控聊天已不在本项目中。')
            try:
                live = self.transport.call('thread/read',{'threadId':thread,'includeTurns':False})['thread']
                if live.get('id')!=thread or is_execution_thread(live) or is_dispatched_agent(thread):
                    raise ValueError('请使用本项目的普通聊天，执行聊天只接收已确认的工单。')
            except (KeyError, OSError, sqlite3.Error, SourceUnavailable) as exc:
                raise ValueError('暂时无法核实主控聊天，请刷新后重试。') from exc

    def checked_tail(self, key, expected, *, resumed=False, fork=None):
        row = self.transport.call('thread/read', {'threadId': key, 'includeTurns': False})['thread']
        status = thread_status(row.get('status'))
        if status == 'running':
            raise SourceUnavailable(SEND_BUSY)
        if row['id'] != key or status == 'failed' or (resumed and status != 'idle'):
            raise SourceUnavailable('原聊天当前未确认空闲。草稿已保留。')
        turns = self.transport.call('thread/turns/list', {
            'threadId': key, 'limit': 1, 'sortDirection': 'desc', 'itemsView': 'summary',
        })['data']
        try:
            saved, lifecycle, _ = saved_tail(row.get('path'), expected)
        except (OSError, ValueError):
            raise SourceUnavailable('无法核对原聊天的保存记录。草稿已保留。') from None
        if lifecycle == 'active' or turns and turns[0].get('status') == 'inProgress':
            raise SourceUnavailable(SEND_BUSY)
        if not turns or turns[0]['id'] != expected or turns[0].get('status') not in TURN_TERMINAL:
            raise SourceUnavailable(SEND_STALE)
        if (saved != expected or lifecycle not in TURN_TERMINAL) and not self.inherited_tail(
                row, expected, saved, lifecycle, fork):
            raise SourceUnavailable(SEND_STALE)
        return row

    def remember_owner(self, thread, turn, owner):
        if not owner:
            return
        if len(self.owned_turns) >= 48:
            del self.owned_turns[next(iter(self.owned_turns))]
        self.owned_turns[(thread, turn)] = {
            'owner': owner, 'connection': getattr(self.transport, 'process', None),
        }

    def known_owner(self, thread, turn, owner):
        info = self.owned_turns.get((thread, turn))
        return info if owner and info and owner == info['owner'] and (
            info['connection'] is getattr(self.transport, 'process', None)
        ) else None

    def interrupt(self, thread, turn_id, owner_token):
        thread = str(UUID(thread))
        if not isinstance(turn_id, str) or not 0 < len(turn_id) <= 200:
            raise ValueError('需要明确要停止的本轮回合。')
        with self.lock:
            owner = self.known_owner(thread, turn_id, owner_token)
            if not owner:
                raise SourceUnavailable('这个回合由其他窗口或原生 Codex 发起。')
            if owner.get('interrupt'):
                return owner['interrupt']
            observed = getattr(self.transport, 'observed', lambda *_: {})(thread, turn_id)
            if observed.get('status') in TURN_TERMINAL:
                raise SourceUnavailable('该回合已结束。')
            latest = self.transport.call('thread/turns/list', {
                'threadId': thread, 'limit': 1, 'sortDirection': 'desc', 'itemsView': 'summary',
            })['data']
            if not self.known_owner(thread, turn_id, owner_token) or not latest or latest[0]['id'] != turn_id or (
                latest[0].get('status') != 'inProgress'
            ):
                raise SourceUnavailable('该回合已结束，或无法确认仍由此窗口处理。')
            result = {'threadId': thread, 'turnId': turn_id, 'status': 'unknown'}
            owner['interrupt'] = result
            try:
                self.transport.call('turn/interrupt', {'threadId': thread, 'turnId': turn_id})
            except SourceUnavailable:
                return result
            result['status'] = 'interrupting'
            return result

    def development_policy(self, thread, metadata, resumed, requested_root):
        if not isinstance(requested_root, (str, Path)) or not requested_root:
            raise SourceUnavailable('开发循环缺少已授权的项目位置。')
        try:
            root = Path(requested_root).resolve(strict=True)
            cwd = Path(resumed.get('cwd') or metadata['cwd']).resolve(strict=True)
            registered = {
                Path(item['path']).resolve() for project, members in self.cache.items() if thread in members
                for item in self.native_project.get(project, {}).get('roots', [])
            }
            running_roots = {Path(path).resolve() for path in resumed.get('runtimeWorkspaceRoots') or []}
        except (OSError, ValueError, TypeError, KeyError):
            raise SourceUnavailable('无法核对循环的项目位置及实际运行目录。') from None
        if (not root.is_dir() or root in (Path('/'), Path.home()) or root != cwd or root not in registered
                or any(not other.is_relative_to(root) for other in running_roots)):
            raise SourceUnavailable('循环只能在此聊天已核对的项目目录内改动文件。')
        policy = resumed.get('sandbox')
        approval = resumed.get('approvalPolicy')
        if not isinstance(policy, dict) or policy.get('type') not in ('workspaceWrite', 'dangerFullAccess') or approval is None:
            raise SourceUnavailable('现有 Codex 会话未授予可核对的项目内写权限。')
        active = resumed.get('activePermissionProfile') or {}
        if policy['type'] == 'workspaceWrite' and active.get('id') not in (None, ':workspace'):
            raise SourceUnavailable('现有自定义权限无法安全换成循环范围。请手动完成需要写入的任务。')
        restore = {'approvalPolicy': approval}
        if isinstance(resumed.get('reasoningEffort'), str):
            restore['effort'] = resumed['reasoningEffort']
        if active.get('id'):
            restore['permissions'] = active['id']
        else:
            restore['sandboxPolicy'] = policy
        scope = {'sandboxPolicy': {'type': 'workspaceWrite', 'writableRoots': [str(root)],
                                    'networkAccess': False, 'excludeSlashTmp': True, 'excludeTmpdirEnvVar': True},
                 'approvalPolicy': 'on-request' if approval == 'never' else approval}
        return scope, restore

    def restore_development_model(self, thread, turn_id, owner_token, model):
        """Restore the captured original thread settings without starting a new turn."""
        if not isinstance(owner_token, str) or not owner_token:
            return False
        owner_digest = sha256(owner_token.encode()).hexdigest()
        with self.lock, closing(self.connect_journal()) as db:
            db.execute('BEGIN IMMEDIATE')
            state = db.execute('SELECT r.*, c.model AS sent_model FROM development_restore r '
                               'JOIN continuation c ON c.nonce=r.nonce '
                               'WHERE c.thread=? AND c.turn=? AND r.owner_digest=?',
                               (thread, turn_id, owner_digest)).fetchone()
            if state is None or state['prior_model'] != model:
                return False
            if state['restored']:
                return True
            try:
                row = self.checked_tail(thread, turn_id)
                if row.get('model') not in (model, state['sent_model']):
                    return False
                if thread_status(row.get('status')) != 'idle':
                    # A prior process can have closed after dispatch. Reattach this exact
                    # terminal thread for a metadata-only settings operation.
                    resumed = self.transport.call('thread/resume', {'threadId': thread, 'excludeTurns': True})
                    if resumed['thread']['id'] != thread or resumed.get('model') not in (model, state['sent_model']):
                        return False
                    self.checked_tail(thread, turn_id, resumed=True)
                original = json.loads(state['settings'])
                self.transport.call('thread/settings/update', {'threadId': thread, 'model': model, **original})
                after = self.transport.call('thread/read', {'threadId': thread, 'includeTurns': False})['thread']
                if (after.get('id') != thread or after.get('model') != model or
                        ('effort' in original and after.get('reasoningEffort') != original['effort'])):
                    return False
                db.execute('UPDATE development_restore SET restored=1 WHERE nonce=?', (state['nonce'],))
                db.commit()
                return True
            except (SourceUnavailable, OSError, KeyError, TypeError, ValueError):
                return False

    @staticmethod
    def writer_wait_error(db, nonce):
        row = db.execute('SELECT deadline,cancelled FROM writer_retry WHERE nonce=?', (nonce,)).fetchone()
        if row is None or row['cancelled']:
            return WRITER_WAIT_CANCELLED
        if row['deadline'] <= time():
            return WRITER_WAIT_EXPIRED
        return None

    def cancel_writer_wait(self, thread, nonce):
        thread, nonce = str(UUID(thread)), str(UUID(nonce))
        # Cancellation must be able to commit while another HTTP handler is in
        # read-only preflight or waiting for the resume response.
        with closing(self.connect_journal()) as db:
            db.execute('BEGIN IMMEDIATE')
            row = db.execute('SELECT * FROM continuation WHERE thread=? AND nonce=?', (thread, nonce)).fetchone()
            if row is None:
                return {'status': 'cancelled', 'sent': False}
            state = db.execute('SELECT 1 FROM writer_retry WHERE nonce=?', (nonce,)).fetchone()
            if state is None and (row['status'] != 'failed' or
                                  row['error'] not in (RESUME_NATIVE_WRITER, CONTINUATION_WRITER)):
                return {'status': 'checking', 'sent': None}
            db.execute('INSERT OR IGNORE INTO writer_retry VALUES (?,?,0,1)', (nonce, time()))
            db.execute('UPDATE writer_retry SET cancelled=1 WHERE nonce=?', (nonce,))
            db.execute("UPDATE continuation SET status='failed',error=? WHERE nonce=? AND turn IS NULL "
                       "AND (status='preparing' OR (status='failed' AND error IN (?,?)))",
                       (WRITER_WAIT_CANCELLED, nonce, RESUME_NATIVE_WRITER, CONTINUATION_WRITER))
            db.commit()
            if row['status'] in ('submitting', 'accepted', 'running', 'unknown', 'complete') or row['turn']:
                return {'status': 'checking', 'sent': None}
            return {'status': 'cancelled', 'sent': False}

    def rearm_writer_wait(self, db, prior):
        nonce = prior['nonce']
        if (prior['status'] != 'failed' or prior['turn'] or
                prior['error'] not in (RESUME_NATIVE_WRITER, CONTINUATION_WRITER)):
            return False
        if db.execute('SELECT 1 FROM manual_continuations WHERE nonce=?', (nonce,)).fetchone():
            return False
        now = time()
        db.execute('INSERT OR IGNORE INTO writer_retry VALUES (?,?,0,0)', (nonce, now + WRITER_WAIT_SECONDS))
        wait_error = self.writer_wait_error(db, nonce)
        if wait_error:
            db.execute('UPDATE continuation SET error=? WHERE nonce=?', (wait_error, nonce))
            db.commit()
            return False
        waiter = db.execute('SELECT last_poll FROM writer_retry WHERE nonce=?', (nonce,)).fetchone()
        if now - waiter['last_poll'] < WRITER_WAIT_POLL_SECONDS:
            return False
        active = db.execute("SELECT 1 FROM continuation WHERE thread=? AND status IN "
                            "('preparing','submitting','accepted','running','unknown')", (prior['thread'],)).fetchone()
        if active:
            db.execute('UPDATE continuation SET error=? WHERE nonce=?', (SEND_PENDING, nonce))
            db.commit()
            return False
        db.execute("UPDATE continuation SET status='preparing',error=NULL WHERE nonce=?", (nonce,))
        db.execute('UPDATE writer_retry SET last_poll=? WHERE nonce=?', (now, nonce))
        db.commit()
        return True

    def send(self, thread, text, nonce, model=None, expected_turn_id=None, attachment_ids=None, owner_token=None,
             development_root=None, development_restore_model=None, effort=None, speed=LEGACY_SPEED, references=None, retry_writer=False,
             coordinator=None):
        if not isinstance(text, str) or len(text) > 12000 or (not text.strip() and not attachment_ids):
            raise ValueError('请输入消息或选择附件，文字最多 12000 字。')
        if model is not None and (not isinstance(model, str) or not model or len(model) > 200):
            raise ValueError('模型选择无效。')
        nonce = str(UUID(nonce))
        thread = str(UUID(thread))
        if not isinstance(expected_turn_id, str) or not 0 < len(expected_turn_id) <= 200:
            raise ValueError('请先刷新当前聊天以核对最新回合。')
        ids = attachment_ids if attachment_ids is not None else []
        request = [text, model, expected_turn_id]
        if ids:
            request.append(ids)
        options = self.preference_options(effort, speed)
        if options:
            request.append({'turnPreferences': options})
        references = self.normalize_references(references)
        if references:
            request.append({'references': references})
        if coordinator:
            key,context = coordinator
            if not context.startswith(REFERENCE_TAG+'\n') or len(context)>20000:
                raise ValueError('请核对主控所需的项目记录。')
            request.append({'project':key,'context':context})
        if development_root is not None:
            if not owner_token or not model:
                raise ValueError('开发循环必须明确绑定本窗口和本轮模型。')
            if effort is not None or speed not in (LEGACY_SPEED, 'standard'):
                raise ValueError('开发循环保持原推理设置与标准速度。')
            request.append({'developmentRoot': str(development_root), 'restoreModel': development_restore_model})
        elif development_restore_model is not None:
            raise ValueError('只有明确开发范围的循环可以设置恢复模型。')
        digest = sha256(json.dumps(request, ensure_ascii=False).encode()).hexdigest()
        with self.lock, closing(self.connect_journal()) as db:
            db.execute('BEGIN IMMEDIATE')
            prior = db.execute('SELECT * FROM continuation WHERE nonce=?', (nonce,)).fetchone()
            fork = self.continuation_ancestry(db, thread)
            if prior is not None:
                if (prior['thread'], prior['request']) != (thread, digest):
                    raise ValueError('该提交编号已用于另一条消息。')
                if not retry_writer or not self.rearm_writer_wait(db, prior):
                    prior = db.execute('SELECT * FROM continuation WHERE nonce=?', (nonce,)).fetchone()
                    return self.continuation_availability(db, thread, expected_turn_id, self.continuation_receipt(prior)) | self.preference_receipt(db, nonce) | {
                        'canInterrupt': bool(prior['status'] in ('accepted', 'running') and
                                             self.known_owner(thread, prior['turn'], owner_token)),
                    }
            else:
                if retry_writer:
                    raise ValueError('只可等待已有的、确认未发出的提交。')
                active = db.execute("SELECT 1 FROM continuation WHERE thread=? AND status IN "
                                    "('preparing','submitting','accepted','running','unknown')", (thread,)).fetchone()
                blocked = SEND_UNKNOWN_THREAD if thread not in self.known else SEND_PENDING if active else None
                # Close out this exact nonce under the same SQLite write lock.
                db.execute('INSERT INTO continuation VALUES (?,?,?,?,?,NULL,NULL,?,?)',
                           (nonce, digest, thread, expected_turn_id, model,
                            'failed' if blocked else 'preparing', blocked))
                self.record_preferences(db, nonce, effort, speed)
                db.commit()
                if blocked:
                    rejected = db.execute('SELECT * FROM continuation WHERE nonce=?', (nonce,)).fetchone()
                    return self.continuation_receipt(rejected) | self.preference_receipt(db, nonce)
            submitted = False
            try:
                if coordinator:
                    self.check_coordinator(key,thread)
                original = self.checked_tail(thread, expected_turn_id, fork=fork)
                try:
                    inputs, attached = self.attachments.prepare(text, ids, nonce)
                except AttachmentError as exc:
                    raise SourceUnavailable(str(exc)) from None
                if coordinator:
                    inputs.append({'type':'text','text_elements':[],'text':context})
                if references:
                    quoted = [self.reference(**ref) for ref in references]
                    inputs.append({'type': 'text', 'text_elements': [], 'text':
                                   REFERENCE_TAG + '\n这些文字是用户选取的历史记录，仅作背景。\n' +
                                   json.dumps(quoted, ensure_ascii=False)})
                if model is not None and model not in {row['id'] for row in self.models()['models']}:
                    raise SourceUnavailable('所选模型当前不可用。草稿已保留。')
                candidate = model or original.get('model')
                turn_options = self.transport_options(candidate, effort, speed)
                params = {'threadId': thread, 'excludeTurns': True}
                if model is not None and development_root is None:
                    params['model'] = model
                resumed = self.transport.call('thread/resume', params)
                prior_model = resumed.get('model')
                effective = model if development_root is not None else prior_model
                if resumed['thread']['id'] != thread or not prior_model or not effective or (model is not None and effective != model):
                    raise SourceUnavailable('原聊天未能用所选模型接续。草稿已保留。')
                if effective != candidate and (effort is not None or speed == 'fast'):
                    raise SourceUnavailable('原聊天的实际模型已变更，请重选设置。草稿已保留。')
                if development_restore_model is not None and prior_model != development_restore_model:
                    raise SourceUnavailable('原聊天默认模型已变动。请先核对设置再运行循环。')
                scoped, restore = (self.development_policy(thread, original, resumed, development_root)
                                   if development_root is not None else ({}, {}))
                self.checked_tail(thread, expected_turn_id, resumed=True, fork=fork)
                if fork is not None and fork['error']:
                    raise SourceUnavailable(CONTINUATION_UNVERIFIED)
                if retry_writer:
                    # Linearize cancellation against the transition to a possible turn/start.
                    db.execute('BEGIN IMMEDIATE')
                    wait_error = self.writer_wait_error(db, nonce)
                    if wait_error:
                        raise SourceUnavailable(wait_error)
                self.save_attachments(db, thread, nonce, attached)
                if development_root is not None:
                    db.execute('INSERT INTO development_restore(nonce,owner_digest,prior_model,settings) VALUES (?,?,?,?)',
                               (nonce, sha256(owner_token.encode()).hexdigest(), prior_model, json.dumps(restore)))
                db.execute("UPDATE continuation SET status='submitting',model=? WHERE nonce=?", (effective, nonce))
                db.commit()
                submitted = True
                turn = self.transport.call('turn/start', {
                    'threadId': thread, 'clientUserMessageId': nonce, 'model': effective,
                    'input': inputs,
                    **turn_options, **scoped,
                })['turn']
                if turn['id'] == expected_turn_id:
                    raise SourceUnavailable('原线程状态已变动。请查看原回合以核对消息。')
                self.remember_owner(thread, turn['id'], owner_token)
                db.execute("UPDATE continuation SET turn=?, status='accepted' WHERE nonce=?", (turn['id'], nonce))
            except (SourceUnavailable, KeyError, ValueError, OSError, TypeError) as exc:
                error = str(exc) if isinstance(exc, SourceUnavailable) and not submitted else (
                    '发送已提交但暂未确认结果。请查看原线程的回执。' if submitted else '续聊校验失败。草稿已保留。'
                )
                if retry_writer and not submitted:
                    error = self.writer_wait_error(db, nonce) or error
                if error == RESUME_NATIVE_WRITER and fork is not None:
                    error = CONTINUATION_WRITER
                db.execute("UPDATE continuation SET status=?, error=? WHERE nonce=?",
                           ('unknown' if submitted else 'failed', error, nonce))
            db.commit()
            receipt = self.continuation_receipt(db.execute('SELECT * FROM continuation WHERE nonce=?', (nonce,)).fetchone())
            return self.continuation_availability(db, thread, expected_turn_id, receipt) | self.preference_receipt(db, nonce) | {
                'canInterrupt': bool(receipt['status'] == 'accepted' and owner_token),
            }

    @staticmethod
    def manual_child_nonce(thread, nonce):
        return str(uuid5(NAMESPACE_URL, f'codex-workspace:{thread}:{nonce}:continuation'))

    def submit(self, thread, text, nonce, model=None, expected_turn_id=None, attachment_ids=None,
               owner_token=None, effort=None, speed=LEGACY_SPEED, continue_on_writer=False, references=None,
               retry_writer=False):
        if retry_writer and continue_on_writer:
            raise ValueError('等待原聊天和新建接续须分别操作。')
        references = self.normalize_references(references)
        args = {'owner_token': owner_token, 'effort': effort, 'speed': speed, 'attachment_ids': attachment_ids,
                'references': references}
        if not continue_on_writer:
            return self.send(thread, text, nonce, model, expected_turn_id, **args, retry_writer=retry_writer)
        thread, nonce = str(UUID(thread)), str(UUID(nonce))
        request = [thread, text, model, expected_turn_id, attachment_ids or [], self.preference_options(effort, speed)]
        if references:
            request.append(references)
        fingerprint = sha256(json.dumps(request, ensure_ascii=False).encode()).hexdigest()
        with self.lock, closing(self.connect_journal()) as db:
            db.execute('BEGIN IMMEDIATE')
            active = db.execute('SELECT source,request FROM manual_continuations WHERE nonce=?', (nonce,)).fetchone()
            previous = db.execute('SELECT 1 FROM continuation WHERE nonce=?', (nonce,)).fetchone()
            if active:
                if (active['source'], active['request']) != (thread, fingerprint):
                    raise ValueError('该提交编号已用于另一条消息。')
                db.rollback()
                return self.submit_status(thread, nonce, owner_token)
            if previous:
                db.rollback()
                return self.send(thread, text, nonce, model, expected_turn_id, **args)
            db.execute('INSERT INTO manual_continuations VALUES (?,?,NULL,?)', (nonce, thread, fingerprint))
            db.commit()

            status = self.send(thread, text, nonce, model, expected_turn_id, **args)
            if status['code'] not in ('native_thread_open', 'continuation_thread_open') or status['sent'] is not False:
                return status
            child_nonce = self.manual_child_nonce(thread, nonce)
            db.execute('BEGIN IMMEDIATE')
            availability = self.continuation_availability(db, thread, expected_turn_id, status)
            if not availability['canCreateContinuation']:
                db.rollback()
                return availability
            db.execute('DELETE FROM manual_fork_claims WHERE source=? AND created<?',
                       (thread, time() - MANUAL_FORK_CLAIM_SECONDS))
            claim = db.execute('SELECT 1 FROM manual_fork_claims WHERE source=?', (thread,)).fetchone()
            if claim:
                db.rollback()
                return status | {'error': '已有一条接续正在核对。草稿已保留。'}
            db.execute('INSERT INTO manual_fork_claims VALUES (?,?,?)', (thread, nonce, time()))
            db.commit()
            try:
                return self.fork_send(thread, text, child_nonce, nonce, model, auto_claim=nonce, **args) | {'continued': True}
            except SourceUnavailable as exc:
                db.execute("UPDATE continuation SET error=? WHERE nonce=? AND status='failed' AND turn IS NULL",
                           (str(exc), nonce))
                db.commit()
                return self.send_status(thread, nonce, owner_token)
            finally:
                db.execute('DELETE FROM manual_fork_claims WHERE source=? AND nonce=?', (thread, nonce))
                db.commit()

    def submit_status(self, thread, nonce, owner_token=None):
        thread, nonce = str(UUID(thread)), str(UUID(nonce))
        with self.lock, closing(self.connect_journal()) as db:
            manual = db.execute('SELECT * FROM manual_continuations WHERE nonce=? AND source=?',
                                (nonce, thread)).fetchone()
            if manual is None:
                return self.send_status(thread, nonce, owner_token)
            child_nonce = self.manual_child_nonce(thread, nonce)
            if manual['target']:
                fork = db.execute('SELECT * FROM continuation_forks WHERE child=?', (manual['target'],)).fetchone()
                if fork:
                    raw = self._fork_send_receipt(db, dict(fork) | {'nonce': child_nonce}, owner_token)
                    if raw:
                        raw = self.send_status(manual['target'], child_nonce, owner_token)
                    return self.fork_receipt(fork, raw) | {'continued': True}
            fork = db.execute('SELECT 1 FROM continuation_forks WHERE nonce=? AND source_thread=?',
                              (child_nonce, thread)).fetchone()
            if fork:
                return self.fork_send_status(thread, child_nonce, owner_token) | {'continued': True}
            claim = db.execute('SELECT created FROM manual_fork_claims WHERE source=? AND nonce=?',
                               (thread, nonce)).fetchone()
            if claim and claim['created'] < time() - MANUAL_FORK_CLAIM_SECONDS:
                released = db.execute(
                    'DELETE FROM manual_fork_claims WHERE source=? AND nonce=? AND created=? '
                    'AND NOT EXISTS (SELECT 1 FROM continuation_forks WHERE source_attempt=?)',
                    (thread, nonce, claim['created'], nonce),
                ).rowcount
                db.commit()
                if released:
                    claim = None
            if claim:
                return {'threadId': thread, 'turnId': None, 'status': 'unknown', 'sent': None,
                        'error': '正在核对接续聊天。草稿已保留。'}
            status = db.execute('SELECT 1 FROM continuation WHERE nonce=? AND thread=?', (nonce, thread)).fetchone()
            if status:
                return self.send_status(thread, nonce, owner_token)
            return {'threadId': thread, 'turnId': None, 'status': 'unknown', 'sent': None,
                    'error': '尚未核对到发送回执。草稿已保留。'}

    @staticmethod
    def fork_receipt(fork, send_receipt=None):
        child = fork['child']
        reply = send_receipt or {
            'threadId': child, 'turnId': None, 'status': 'failed' if child else 'unknown', 'sent': False,
            'error': fork['error'] or ('已建立接续聊天，草稿没有发出。可在接续聊天中重试。' if child else
                                      '尚无法确认是否建立了接续聊天。已阻止重复建立。'),
        }
        return reply | {'sourceThreadId': fork['source_thread'], 'projectId': fork['project'],
                        'forkNonce': fork['nonce'], 'openURL': f'thread://{child}?hostId=local' if child else None}

    def fork_send(self, thread, text, nonce, attempt_nonce, model=None, attachment_ids=None,
                  owner_token=None, effort=None, speed=LEGACY_SPEED, auto_claim=None, references=None):
        thread, nonce, attempt_nonce = (str(UUID(value)) for value in (thread, nonce, attempt_nonce))
        if nonce == attempt_nonce:
            raise ValueError('请使用新的接续提交编号。')
        ids = attachment_ids or []
        with self.lock, closing(self.connect_journal()) as db:
            db.execute('BEGIN IMMEDIATE')
            attempt = db.execute('SELECT * FROM continuation WHERE nonce=? AND thread=?',
                                 (attempt_nonce, thread)).fetchone()
            if (attempt is None or attempt['status'] != 'failed' or attempt['turn'] or
                    attempt['error'] not in (RESUME_NATIVE_WRITER, CONTINUATION_WRITER)):
                raise SourceUnavailable('原聊天没有已确认的未发送记录，不能另开接续聊天。')
            expected = attempt['expected']
            check = [text, model, expected]
            if ids:
                check.append(ids)
            options = self.preference_options(effort, speed)
            if options:
                check.append({'turnPreferences': options})
            references = self.normalize_references(references)
            if references:
                check.append({'references': references})
            fingerprint = sha256(json.dumps(check, ensure_ascii=False).encode()).hexdigest()
            if fingerprint != attempt['request']:
                raise SourceUnavailable('接续草稿或发送设置已改变。请先在原聊天重新确认。')
            existing = db.execute('SELECT * FROM continuation_forks WHERE nonce=? OR source_attempt=? OR '
                                  '(source_thread=? AND expected=? AND request=?)',
                                  (nonce, attempt_nonce, thread, expected, fingerprint)).fetchone()
            if existing:
                if (existing['source_thread'], existing['request']) != (thread, fingerprint):
                    raise ValueError('该接续编号已用于另一条消息。')
                return self.fork_receipt(existing, self._fork_send_receipt(db, existing, owner_token))
            if db.execute('SELECT 1 FROM continuation_forks WHERE source_thread=? AND expected=?',
                          (thread, expected)).fetchone():
                raise SourceUnavailable('这个回合已有接续聊天。草稿已保留。')
            if auto_claim:
                claim = db.execute('SELECT nonce FROM manual_fork_claims WHERE source=?', (thread,)).fetchone()
                if claim is None or claim['nonce'] != auto_claim:
                    raise SourceUnavailable('接续尚未建立。可重新点击发送。草稿已保留。')
            if thread not in self.known:
                raise SourceUnavailable('原聊天不属于已读取的本机目录。')
            project = next((key for key, entries in self.cache.items() if thread in entries), UNASSIGNED)
            source = self.checked_tail(thread, expected, fork=self.continuation_ancestry(db, thread))
            actual = model or source.get('model')
            if not actual or actual not in {entry['id'] for entry in self.models()['models']}:
                raise SourceUnavailable('原聊天的所选模型当前不可用。草稿已保留。')
            effective_effort = effort if effort is not None else source.get('reasoningEffort')
            self.transport_options(actual, effective_effort, speed)
            try:
                self.attachments.prepare(text, ids, nonce)
            except AttachmentError as exc:
                raise SourceUnavailable(str(exc)) from None
            db.execute('INSERT INTO continuation_forks VALUES (?,?,?,?,?,?,NULL,NULL)',
                       (nonce, attempt_nonce, thread, project, expected, fingerprint))
            db.commit()
            try:
                # A complete copy preserves interrupted turns. Verify the exact tail
                # on the copy before using it for the one user-authorized message.
                response = self.transport.call('thread/fork', {
                    'threadId': thread, 'model': actual, 'excludeTurns': True, 'deferGoalContinuation': True,
                })
                new = response['thread']
                child = str(UUID(new['id']))
                if child == thread:
                    raise SourceUnavailable('接续聊天编号与源聊天重复。')
            except (SourceUnavailable, KeyError, ValueError, OSError, TypeError):
                row = db.execute('SELECT * FROM continuation_forks WHERE nonce=?', (nonce,)).fetchone()
                return self.fork_receipt(row)
            db.execute('UPDATE continuation_forks SET child=? WHERE nonce=?', (child, nonce))
            db.commit()
            self.known.add(child)
            self.started_here[child] = new
            self.cache.setdefault(project, {})[child] = public_thread(new)
            row = db.execute('SELECT * FROM continuation_forks WHERE nonce=?', (nonce,)).fetchone()
            try:
                if response.get('model') != actual:
                    raise SourceUnavailable('接续聊天的模型与选择不符。草稿没有发出。')
                self.checked_tail(child, expected, resumed=True, fork=row)
                child_goal = self.transport.call('thread/goal/get', {'threadId': child})['goal']
                if child_goal is not None:
                    cleared = self.transport.call('thread/goal/clear', {'threadId': child})
                    if not cleared.get('cleared'):
                        raise SourceUnavailable('接续聊天仍有自动目标，草稿没有发出。')
            except (SourceUnavailable, KeyError, ValueError, OSError, TypeError):
                db.execute('UPDATE continuation_forks SET error=? WHERE nonce=?',
                           ('已建立接续聊天，但历史或模型尚未核对。草稿没有发出。', nonce))
                db.commit()
                row = db.execute('SELECT * FROM continuation_forks WHERE nonce=?', (nonce,)).fetchone()
                return self.fork_receipt(row)
            row = db.execute('SELECT * FROM continuation_forks WHERE nonce=?', (nonce,)).fetchone()
            try:
                receipt = self.send(child, text, nonce, model=actual, expected_turn_id=expected, attachment_ids=ids,
                                    owner_token=owner_token, effort=effective_effort, speed=speed, references=references)
            except (SourceUnavailable, ValueError):
                receipt = None
            return self.fork_receipt(row, receipt)

    def _fork_send_receipt(self, db, fork, owner_token):
        receipt = db.execute('SELECT * FROM continuation WHERE nonce=? AND thread=?',
                             (fork['nonce'], fork['child'])).fetchone()
        if receipt is None:
            return None
        return self.continuation_receipt(receipt) | self.preference_receipt(db, fork['nonce']) | {
            'canInterrupt': self.known_owner(fork['child'], receipt['turn'], owner_token),
        }

    def fork_send_status(self, thread, nonce, owner_token=None):
        thread, nonce = str(UUID(thread)), str(UUID(nonce))
        with self.lock, closing(self.connect_journal()) as db:
            fork = db.execute('SELECT * FROM continuation_forks WHERE nonce=? AND source_thread=?',
                              (nonce, thread)).fetchone()
            if fork is None:
                raise SourceUnavailable('没有找到该次接续的回执。')
            receipt = self._fork_send_receipt(db, fork, owner_token)
        if receipt is not None:
            receipt = self.send_status(fork['child'], nonce, owner_token=owner_token)
        return self.fork_receipt(fork, receipt)

    def send_progress(self, thread, turn, live, recorded):
        messages = []
        manifest = self.attachment_manifests(thread)
        for item in turn.get('items', []):
            role = {'userMessage': 'user', 'agentMessage': 'assistant'}.get(item.get('type'))
            if not role or not item.get('id'):
                continue
            text = item_text(item)
            attachments = self.history_attachments(item, manifest) if role == 'user' else []
            if text or attachments:
                messages.append({'id': item['id'], 'role': role, 'text': text[:24000],
                                 'turnId': turn['id'], 'createdAt': stamp(turn.get('startedAt')),
                                 'attachments': attachments})
        stream = None
        if live.get('streamItem') and live.get('partial') and live.get('status') not in TURN_TERMINAL:
            stream = {'id': live['streamItem'], 'role': 'assistant', 'turnId': turn['id'], 'text': live['partial']}
        return {
            'messages': messages, 'streamingMessage': stream,
            'activities': activity_summary(turn), 'toolBlocked': bool(recorded.get('toolBlocked')),
            'toolBlockCode': recorded.get('toolBlockCode'), 'lastActivityAt': recorded.get('lastActivityAt'),
        }

    def queue_original(self, project, thread, expected, nonce, text, context, attachment_ids=None):
        """Only called after a durable reservation. queue/add itself is NOT idempotent."""
        with self.lock:
            self.check_coordinator(project, thread)
            if not context.startswith(REFERENCE_TAG+'\n') or len(context)>20000:
                raise ValueError('请核对主控所需的项目记录。')
            latest = self.transport.call('thread/turns/list', {
                'threadId':thread, 'limit':1, 'sortDirection':'desc', 'itemsView':'summary'})['data']
            if not latest or latest[0]['id']!=expected:
                raise ValueError('原聊天有更新，请看完最新回合再发送。草稿已保留。')
            if attachment_ids:
                try:
                    inputs,attached=self.attachments.prepare(text,attachment_ids,nonce)
                except AttachmentError as exc:
                    raise ValueError(str(exc)) from None
                with closing(self.connect_journal()) as db, db:
                    self.save_attachments(db, thread, nonce, attached)
            else:
                inputs=[{'type':'text','text_elements':[],'text':text}]
            inputs.append({'type':'text','text_elements':[],'text':context})
            result = self.transport.call('thread/queue/add', {
                'threadId':thread, 'clientUserMessageId':nonce, 'input':inputs})
            item = result['queuedSubmission']
            if item.get('clientUserMessageId')!=nonce or not item.get('id') or item.get('input')!=inputs:
                raise SourceUnavailable('原聊天队列回执不完整。')
            return {'threadId':thread, 'status':'queued', 'queueId':item['id']}

    def withdraw_original(self, project, thread, nonce, submission):
        # Deleting a queued submission is distinct from interrupting an
        # already-running turn. Never fall back to interrupt or to matching text.
        with self.lock:
            self.check_coordinator(project,thread)
            match=next((r for r in pages(self.transport,'thread/queue/list',{'threadId':thread})
                        if r.get('id')==submission and r.get('clientUserMessageId')==nonce),None)
            if not match:
                return False
            return self.transport.call('thread/queue/delete',dict(
                threadId=thread,queuedSubmissionId=submission)).get('deleted') is True

    def queue_status(self, thread, expected, nonce, queue_id, turn_id):
        """A peer cannot rely on owner notifications or on the newest turn being ours."""
        with self.lock:
            if not turn_id:
                for item in pages(self.transport,'thread/queue/list',{'threadId':thread}):
                    if item.get('clientUserMessageId')==nonce and item.get('id') and (
                            not queue_id or item['id']==queue_id):
                        return {'threadId':thread,'status':'queued','queueId':item['id']}
            params = {'threadId':thread,'sortDirection':'desc','limit':12,'itemsView':'full'}
            seen = set()
            while True:
                page = self.transport.call('thread/turns/list',params)
                for target in page['data']:
                    if target['id']==expected:
                        return {'missing':True}
                    if turn_id and target['id']!=turn_id:
                        continue
                    if any(i.get('type')=='userMessage' and i.get('clientId')==nonce
                           for i in target.get('items',[])):
                        break
                else:
                    cursor = page.get('nextCursor')
                    if not cursor or cursor in seen:
                        return {}
                    seen.add(cursor)
                    params['cursor']=cursor
                    continue
                break
            row = self.transport.call('thread/read',{'threadId':thread,'includeTurns':False})['thread']
            if row.get('id')!=thread:
                return {}
            turn = target['id']
            saved, lifecycle, recorded = saved_tail(row.get('path'),turn,settings=True,exact=True)
            # A live turn often looks interrupted to non-owners. Use the exact
            # lifecycle even when a later Desktop submission already completed.
            status = lifecycle if saved==turn else None
            if status not in TURN_TERMINAL and target.get('status')=='completed':
                status='completed'
            phase = 'complete' if status=='completed' else 'failed' if status in TURN_TERMINAL else 'running'
            return {'threadId':thread,'turnId':turn,'status':phase,'actualModel':recorded.get('model'),
                    'error':'原聊天中的本轮已中断或失败。' if phase=='failed' else None,
                    **self.send_progress(thread,target,{},recorded)}

    def send_status(self, thread, nonce, owner_token=None):
        nonce = str(UUID(nonce))
        thread = str(UUID(thread))
        with self.lock, closing(self.connect_journal()) as db:
            row = db.execute('SELECT * FROM continuation WHERE nonce=? AND thread=?', (nonce, thread)).fetchone()
            if row is None:
                raise MissingContinuation('没有找到该条发送的回执。')
            if row['status'] == 'preparing' and db.execute('SELECT 1 FROM writer_retry WHERE nonce=?', (nonce,)).fetchone():
                error = self.writer_wait_error(db, nonce)
                if error:
                    db.execute("UPDATE continuation SET status='failed',error=? WHERE nonce=? AND status='preparing'",
                               (error, nonce))
                    db.commit()
                    row = db.execute('SELECT * FROM continuation WHERE nonce=?', (nonce,)).fetchone()
            terminal_receipt = row['status'] in ('complete', 'failed')
            if row['status'] == 'preparing' or terminal_receipt and not row['turn']:
                return self.continuation_availability(db, thread, row['expected'], self.continuation_receipt(row)) | self.preference_receipt(db, nonce)
            live = getattr(self.transport, 'observed', lambda *_: {})(thread, row['turn']) if row['turn'] else {}
            try:
                result = self.transport.call('thread/read', {'threadId': thread, 'includeTurns': False})['thread']
                candidates = self.transport.call('thread/turns/list', {
                    'threadId': thread, 'limit': 12, 'sortDirection': 'desc', 'itemsView': 'full',
                })['data']
                target = next((turn for turn in candidates if turn['id'] != row['expected'] and
                               (turn['id'] == row['turn'] or any(item.get('clientId') == nonce
                                                                 for item in turn.get('items', [])))), None)
                if target is None:
                    return self.continuation_receipt(row, live) | self.preference_receipt(db, nonce) | {
                        'canInterrupt': bool(self.known_owner(thread, row['turn'], owner_token)),
                    }
                live = getattr(self.transport, 'observed', lambda *_: {})(thread, target['id'])
                try:
                    saved_turn, lifecycle, recorded = saved_tail(result.get('path'), target['id'], settings=True)
                except (OSError, ValueError):
                    saved_turn, lifecycle, recorded = None, None, {}
                progress = self.send_progress(thread, target, live, recorded)
                if terminal_receipt:
                    return self.continuation_receipt(row, live) | self.preference_receipt(db, nonce) | progress
                actual = live.get('model') or recorded.get('model') or row['actual_model']
                status = live.get('status')
                # A different connection can project an unfinished rollout as
                # interrupted. Only live terminal or matching saved evidence can
                # settle it. Saved completion can supersede a stale live start.
                if status not in TURN_TERMINAL and saved_turn == target['id'] and lifecycle in TURN_TERMINAL:
                    status = lifecycle
                if not status:
                    projected = target.get('status')
                    status = 'inProgress' if (projected in TURN_TERMINAL or lifecycle == 'active'
                                              or row['status'] == 'running') else projected
                phase = 'running' if status == 'inProgress' else 'accepted'
                error = None
                selected = self.preference_receipt(db, nonce)
                if actual and actual != row['model']:
                    error = 'Codex 回报的实际模型与选择不符。草稿已保留。'
                    phase = 'failed' if status in TURN_TERMINAL else 'running'
                elif (selected.get('requestedEffort') and recorded.get('effort') and
                      selected['requestedEffort'] != recorded['effort']):
                    error = '本机回合记录的推理深度与选择不符。草稿已保留。'
                    phase = 'failed' if status in TURN_TERMINAL else 'running'
                elif (selected.get('requestedSpeed') and recorded.get('serviceTier') and
                      {'fast': 'priority', 'standard': 'default'}[selected['requestedSpeed']] !=
                      {'fast': 'priority', 'standard': 'default'}.get(recorded['serviceTier'], recorded['serviceTier'])):
                    error = '本机回合记录的服务档与选择不符。草稿已保留。'
                    phase = 'failed' if status in TURN_TERMINAL else 'running'
                elif status == 'completed' and actual:
                    phase = 'complete'
                elif status in ('failed', 'interrupted'):
                    error, phase = '本轮未正常完成。草稿已保留。', 'failed'
                elif status == 'completed':
                    error, phase = '本轮有回件，但尚未取得实际模型证据。草稿已保留。', 'unknown'
                with db:
                    db.execute('UPDATE continuation SET turn=?, actual_model=?, status=?, error=? WHERE nonce=?',
                               (target['id'], actual, phase, error, nonce))
                    db.execute('UPDATE turn_preferences SET recorded_effort=?, recorded_tier=? WHERE nonce=?',
                               (recorded.get('effort'), recorded.get('serviceTier'), nonce))
                row = db.execute('SELECT * FROM continuation WHERE nonce=?', (nonce,)).fetchone()
                can_stop = phase in ('accepted', 'running') and self.known_owner(thread, row['turn'], owner_token)
                return self.continuation_receipt(row, live) | self.preference_receipt(db, nonce) | progress | {
                    'canInterrupt': bool(can_stop), 'turnStatus': status,
                }
            except (SourceUnavailable, KeyError, OSError, ValueError, TypeError):
                return self.continuation_receipt(row, live) | self.preference_receipt(db, nonce) | {
                    'canInterrupt': bool(self.known_owner(thread, row['turn'], owner_token)),
                }

    @staticmethod
    def creation_receipt(row):
        status = row['status']
        return {'threadId': row['thread'], 'turnId': row['turn'],
                'status': status if status in ('accepted', 'failed') else 'unknown',
                'sent': True if status == 'accepted' else False if status == 'failed' else None,
                'canInterrupt': False,
                'error': ('已建立聊天，首条消息未发送。草稿已保留。' if status == 'failed' else
                          '尚未确认首条消息的结果。草稿已保留。' if status != 'accepted' else None),
                'openURL': f"thread://{row['thread']}?hostId=local" if row['thread'] else None}

    def create_status(self, project, nonce, owner_token=None):
        nonce = str(UUID(nonce))
        with self.lock, closing(self.connect_journal()) as db:
            row = db.execute('SELECT * FROM receipt WHERE nonce=? AND project=?', (nonce, project)).fetchone()
            if row is None:
                raise SourceUnavailable('没有找到该条新聊天的回执。')
            if row['status'] in ('starting', 'submitting') and row['thread']:
                try:
                    candidates = self.transport.call('thread/turns/list', {
                        'threadId': row['thread'], 'limit': 25, 'sortDirection': 'asc', 'itemsView': 'full',
                    })['data']
                    turn = next((value for value in candidates if any(
                        item.get('type') == 'userMessage' and item.get('clientId') == nonce
                        for item in value.get('items', []))), None)
                    if turn:
                        db.execute("UPDATE receipt SET turn=?,status='accepted' WHERE nonce=? AND turn IS NULL",
                                   (turn['id'], nonce))
                        db.commit()
                        row = db.execute('SELECT * FROM receipt WHERE nonce=?', (nonce,)).fetchone()
                except (SourceUnavailable, KeyError, OSError, ValueError, TypeError):
                    pass
            if row['status'] == 'accepted':
                self.known.add(row['thread'])
            return self.creation_receipt(row) | self.preference_receipt(db, nonce) | {
                'canInterrupt': bool(row['status'] == 'accepted' and self.known_owner(
                    row['thread'], row['turn'], owner_token)),
            }

    def models(self):
        rows = pages(self.transport, 'model/list', {'includeHidden': False})
        return {'models': [
            {'id': row['model'], 'label': row.get('displayName') or row['model'],
             'isDefault': row.get('isDefault') is True,
             'defaultReasoningEffort': row.get('defaultReasoningEffort'),
             'supportedReasoningEfforts': [
                 {'reasoningEffort': item['reasoningEffort'], 'description': item.get('description') or ''}
                 for item in row.get('supportedReasoningEfforts') or []
                 if isinstance(item, dict) and isinstance(item.get('reasoningEffort'), str)
             ],
             'defaultServiceTier': row.get('defaultServiceTier'),
             'serviceTiers': [
                 {'id': item['id'], 'name': item.get('name') or item['id'], 'description': item.get('description') or ''}
                 for item in row.get('serviceTiers') or [] if isinstance(item, dict) and isinstance(item.get('id'), str)
             ]}
            for row in rows
            if isinstance(row, dict) and row.get('hidden') is False
            and isinstance(row.get('model'), str) and row['model']
        ]}

    def create(self, project, text, nonce, model=None, attachment_ids=None, owner_token=None, effort=None,
               speed=LEGACY_SPEED):
        if not isinstance(text, str) or len(text) > 12000 or (not text.strip() and not attachment_ids):
            raise ValueError('请输入首条消息或选择附件，文字最多 12000 字。')
        if model is not None and (not isinstance(model, str) or not model or len(model) > 200):
            raise ValueError('模型选择无效。')
        nonce = str(UUID(nonce))
        # Preserve existing receipts for submissions that inherited the model.
        ids = attachment_ids if attachment_ids is not None else []
        request = (json.dumps([model, text, ids], ensure_ascii=False) if ids else
                   text if model is None else json.dumps([model, text], ensure_ascii=False))
        preferences = self.preference_options(effort, speed)
        if preferences:
            request = json.dumps([model, text, ids, preferences], ensure_ascii=False)
        body_hash = sha256(request.encode()).hexdigest()
        from contextlib import closing
        with self.lock, closing(self.connect_journal()) as db:
            db.execute('BEGIN IMMEDIATE')
            prior = db.execute('SELECT * FROM receipt WHERE nonce=?', (nonce,)).fetchone()
            if prior is not None:
                if (prior['project'], prior['request']) != (project, body_hash):
                    raise ValueError('该提交编号已经用于另一条消息。')
                db.rollback()
                return self.create_status(project, nonce, owner_token)
            pending = db.execute("SELECT 1 FROM receipt WHERE project=? AND request=? AND status IN "
                                 "('creating','verifying','starting','submitting')", (project, body_hash)).fetchone()
            if pending:
                raise SourceUnavailable('同一首条消息有一份待核对回执。草稿已保留。')
            target = self.native_project.get(project)
            if not target or not self.rename_available:
                raise SourceUnavailable('此项目当前没有可核对的本机新聊天入口。')
            if model is not None and model not in {row['id'] for row in self.models()['models']}:
                raise SourceUnavailable('所选模型已不在 Codex 目录中。请刷新模型后重试。')
            turn_options = self.transport_options(model, effort, speed)
            inputs, attached = self.attachments.prepare(text, ids, nonce)
            db.execute("INSERT INTO receipt VALUES (?,?,?,NULL,NULL,'creating')", (nonce, body_hash, project))
            self.record_preferences(db, nonce, effort, speed)
            db.commit()
            params = {'projectId': target['id']}
            if model is not None:
                params['model'] = model
            if len(target.get('roots', [])) == 1:
                params['cwd'] = target['roots'][0]['path']
            key = None
            submitted = False
            try:
                started = self.transport.call('thread/start', params)
                thread = started['thread']
                key = str(UUID(thread['id']))
                db.execute("UPDATE receipt SET thread=?,status='verifying' WHERE nonce=?", (key, nonce))
                db.commit()
                if (thread.get('projectId') != target['id'] or
                        thread_status(thread.get('status')) not in ('idle', 'unknown') or thread.get('turns')):
                    raise SourceUnavailable('新线程状态或归属不符，尚未发送。')
                if model is not None and started.get('model') != model:
                    raise SourceUnavailable('新线程返回的模型与所选模型不符，尚未发送。')
                reviewed = self.transport.call('thread/read', {'threadId': key, 'includeTurns': False})['thread']
                if thread_status(reviewed.get('status')) != 'idle' or reviewed.get('id') != key:
                    raise SourceUnavailable('新线程尚未进入可安全发送的空闲状态。')
                self.known.add(key)
                self.started_here[key] = thread
                self.cache.setdefault(project, {})[key] = public_thread(thread)
                self.save_attachments(db, key, nonce, attached)
                db.execute("UPDATE receipt SET status='submitting' WHERE nonce=?", (nonce,))
                db.commit()
                submitted = True
                turn = self.transport.call('turn/start', {
                    'threadId': key, 'clientUserMessageId': nonce,
                    'input': inputs,
                    **({'model': model} if model is not None else {}), **turn_options,
                })['turn']
                self.remember_owner(key, turn['id'], owner_token)
                db.execute("UPDATE receipt SET turn=?,status='accepted' WHERE nonce=?", (turn['id'], nonce))
                db.commit()
            except (SourceUnavailable, ValueError, KeyError, OSError, TypeError):
                # thread/start may have created an empty chat. Only a verified
                # creation whose first turn wasn't attempted can be marked unsent.
                if key and not submitted:
                    db.execute("UPDATE receipt SET status='failed' WHERE nonce=?", (nonce,))
                    db.commit()
            row = db.execute('SELECT * FROM receipt WHERE nonce=?', (nonce,)).fetchone()
            return self.creation_receipt(row) | self.preference_receipt(db, nonce) | {
                'canInterrupt': bool(row['status'] == 'accepted' and owner_token),
            }
