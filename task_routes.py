"""Read the exact per-thread dispatch relationships that Codex already recorded."""

from contextlib import closing
from datetime import datetime, timezone
import os
from pathlib import Path
from re import fullmatch
import sqlite3
import stat
from uuid import UUID

from data import SourceUnavailable

OFFICIAL_STATE = Path.home() / '.codex' / 'state_5.sqlite'

TURN_STATES = {'inProgress': 'running', 'running': 'running', 'pending': 'queued',
               'failed': 'failed', 'interrupted': 'failed', 'cancelled': 'failed',
               'canceled': 'failed', 'aborted': 'failed'}
CARD_STATES = {'queued': 'queued', 'starting': 'queued', 'running': 'running',
               'complete': 'complete', 'failed': 'failed'}


class DispatchDenied(SourceUnavailable):
    """The current catalog no longer authorizes this source."""


def readonly(path):
    path = Path(path)
    try:
        entry = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(entry.st_mode) or entry.st_uid != os.getuid():
        return None
    db = sqlite3.connect(path.absolute().as_uri() + '?mode=ro', uri=True, timeout=0.4)
    db.row_factory = sqlite3.Row
    return db


def tables(db):
    return {row['name'] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def is_dispatched_agent(thread):
    """Recognize a projected spawn without opening its messages or its rollout."""
    db = readonly(OFFICIAL_STATE)
    if db is None:
        return False
    with closing(db):
        if not {'thread_spawn_edges', 'threads'} <= tables(db):
            return False
        return db.execute(
            "SELECT 1 FROM thread_spawn_edges e JOIN threads t ON t.id=e.child_thread_id "
            "WHERE e.child_thread_id=? AND t.thread_source='subagent'", (thread,),
        ).fetchone() is not None


def uuid_text(value):
    try:
        return str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        return None


def time_label(value):
    if isinstance(value, (int, float)):
        try:
            return datetime.fromtimestamp(value, timezone.utc).isoformat()
        except (OverflowError, OSError, ValueError):
            pass
    return None


class TaskRoutes:
    def __init__(self, catalog, *, state=None, history=None):
        self.catalog = catalog
        codex = Path.home() / '.codex'
        self.state = state or OFFICIAL_STATE
        self.history = history or codex / 'thread_history_1.sqlite'

    def scope(self, thread):
        source = uuid_text(thread)
        if source is None:
            raise ValueError('任务来源编号无效。')
        if not self.catalog.lock.acquire(timeout=0.25):
            raise SourceUnavailable('本机项目目录正在更新。')
        try:
            matches = [key for key, items in self.catalog.cache.items() if source in items]
            if not self.catalog.rename_available:
                raise SourceUnavailable('正式目录暂未更新，无法核对派发来源。')
            if source not in self.catalog.known or source not in self.catalog.thread_index or len(matches) != 1:
                raise DispatchDenied('只能读取已核实项目聊天的执行记录。')
            key = matches[0]
            found = next((row for row in self.catalog.project_cache if row['id'] == key), None)
            if found is None:
                raise DispatchDenied('执行记录仅适用于已核实的本机项目。')
            permitted = self.catalog.known & self.catalog.thread_index.keys()
            source_title = self.catalog.cache[key][source].get('title') or '派发源聊天'
            native = self.catalog.native_project.get(key) or {}
            roots = native.get('roots', [])
            stages = self.catalog.stages_db
            if stages is None and len(roots) == 1 and isinstance(roots[0].get('path'), str):
                stages = Path(roots[0]['path']) / 'task-panel' / 'panel.coord.sqlite3'
        finally:
            self.catalog.lock.release()
        return source, key, found['title'], source_title, permitted, stages

    def list(self, thread, *, include_results=True):
        source, project, title, source_title, permitted, stages = self.scope(thread)
        tasks, lanes = [], {}
        state = readonly(self.state)
        if state is not None:
            with closing(state):
                if {'thread_spawn_edges', 'threads'} <= tables(state):
                    edges = state.execute(
                        "SELECT e.child_thread_id,e.status AS edge_status,c.id,c.agent_nickname,c.agent_path,c.archived,"
                        " (c.thread_source='subagent' AND c.creator_account_id IS p.creator_account_id "
                        " AND c.creator_user_id IS p.creator_user_id) AS child_allowed "
                        'FROM thread_spawn_edges e JOIN threads p ON p.id=e.parent_thread_id '
                        'LEFT JOIN threads c ON c.id=e.child_thread_id '
                        'WHERE e.parent_thread_id=? ORDER BY c.created_at,e.child_thread_id', (source,),
                    ).fetchall()
                    self.spawn_rows(edges, source, project, title, tasks, lanes, include_results)
        if stages:
            self.card_rows(stages, source, project, title, permitted, tasks, lanes)
        for task in tasks:
            task['sourceTitle'] = source_title
        return {'lanes': list(lanes.values()), 'tasks': tasks}

    def spawn_rows(self, edges, source, project, project_title, tasks, lanes, include_results):
        # While the work list is closed we only need to fence off legacy
        # references. Do not open history, parse messages or transfer replies.
        history = readonly(self.history) if include_results and edges else None
        try:
            projected = history is not None and {'thread_turns', 'thread_items'} <= tables(history)
            if projected:
                # Keep the status and the final-answer lists on the same read snapshot.
                history.execute('BEGIN')
            # Older installations do not expose a turn-level origin.
            can_locate = projected and {'root_turn_id', 'first_user_item_id'} <= {
                row['name'] for row in history.execute('PRAGMA table_info(thread_turns)')}
            for edge in edges:
                child = uuid_text(edge['child_thread_id'])
                # A child missing from the official index is real but is not readable here.
                # A present child that failed the identity/account check is not surfaced.
                if child is None or edge['id'] is not None and not edge['child_allowed']:
                    continue
                nickname = (edge['agent_nickname'] or '').strip()[:50]
                path = (edge['agent_path'] or '').rsplit('/', 1)[-1]
                agent = path if fullmatch(r'[A-Za-z0-9_-]{1,48}', path) else ''
                label = agent.replace('_', ' ')
                name = ' · '.join(dict.fromkeys(part for part in (label, nickname) if part)) or '执行任务'
                readable = edge['id'] is not None
                status, turns, latest_result, older = (
                    self.projected_turns(history, child) if projected and readable else ('unknown', [], False, False)
                )
                if edge['edge_status'] == 'closed' and status in ('running', 'queued'):
                    status = 'unknown'
                task = {'id': 'spawn:' + child, 'title': name, 'status': status, 'sourceThread': source,
                        'origin': 'codex-spawn', 'resultAvailable': latest_result,
                        'agentName': agent or None, 'agentNickname': nickname or None,
                        'savedResultCount': len(turns), 'olderResultsAvailable': older,
                        'sourceOpenURL': 'codex://threads/' + source,
                        'openURL': 'codex://threads/' + (child if readable else source)}
                if readable:
                    task['threadId'] = child
                    if can_locate:
                        task.update(self.origin(history, source, child))
                tasks.append(task)
                if readable and not edge['archived']:
                    lanes[child] = {'id': child, 'title': name, 'projectId': project,
                                    'projectTitle': project_title, 'source': 'codex', 'readOnly': True,
                                    'turns': turns, 'before': None, 'openURL': task['openURL'],
                                    'dispatch': task}
        finally:
            if history is not None:
                history.close()

    @staticmethod
    def origin(history, source, child):
        """A verified message in this exact parent, with no title or time heuristic."""
        row = history.execute(
            """SELECT parent.turn_id, parent.first_user_item_id
            FROM thread_turns parent
            JOIN thread_items item ON item.thread_id=parent.thread_id
              AND item.turn_id=parent.turn_id AND item.item_id=parent.first_user_item_id
              AND item.item_type='userMessage'
            WHERE parent.thread_id=? AND parent.turn_id=(
              SELECT root_turn_id FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal LIMIT 1
            ) LIMIT 1""", (source, child),
        ).fetchone()
        if row and all(isinstance(value, str) and 0 < len(value) <= 200 for value in row):
            return {'sourceTurn': row['turn_id'], 'sourceMessage': row['first_user_item_id']}
        return {}

    @staticmethod
    def projected_turns(history, child):
        latest = history.execute(
            'SELECT turn_id,status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1',
            (child,),
        ).fetchone()
        if latest is None:
            return 'unknown', [], False, False
        rows = history.execute(
            """SELECT * FROM (
                SELECT t.turn_id,t.status,t.started_at,t.rollout_ordinal,i.item_id,
                CASE WHEN i.item_type='agentMessage' AND json_valid(i.item_json)
                THEN CASE WHEN json_extract(i.item_json,'$.type')='agentMessage'
                    AND json_extract(i.item_json,'$.phase')='final_answer'
                    AND json_type(i.item_json,'$.text')='text'
                THEN substr(json_extract(i.item_json,'$.text'),1,900) END END AS final_reply
                FROM thread_turns t JOIN thread_items i
                    ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id AND i.item_id=t.final_agent_item_id
                WHERE t.thread_id=? AND t.status='completed'
                ) WHERE length(trim(final_reply, char(9)||char(10)||char(13)||' ')) > 0
                ORDER BY rollout_ordinal DESC LIMIT 4""", (child,),
        ).fetchall()
        latest_result = bool(rows and rows[0]['turn_id'] == latest['turn_id'] and latest['status'] == 'completed')
        status = 'complete' if latest_result else TURN_STATES.get(latest['status'], 'unknown')
        turns = [{'id': row['turn_id'], 'anchor': row['item_id'], 'status': row['status'],
                          'createdAt': time_label(row['started_at']),
                          'assistant': {'id': row['item_id'], 'text': row['final_reply'].strip()}}
                 for row in reversed(rows[:3])]
        return status, turns, latest_result, len(rows) > 3

    @staticmethod
    def card_rows(stages, source, project, project_title, permitted, tasks, lanes):
        coord = readonly(stages)
        if coord is None:
            return
        with closing(coord):
            if not {'turn', 'node', 'execution_draft'} <= tables(coord):
                return
            confirmed = coord.execute(
                """SELECT t.id,t.status,t.result IS NOT NULL AS has_result,n.title,d.target
                   FROM turn t JOIN execution_draft d ON d.turn=t.id AND d.state='approved'
                   JOIN node n ON d.stage=n.id AND t.thread=n.thread AND t.project=n.project
                   WHERE t.thread=? AND t.mode='exec-work' ORDER BY t.rowid""", (source,),
            ).fetchall()
        if not confirmed:
            return
        cards = readonly(Path(stages).with_name(Path(stages).name.removesuffix('.coord.sqlite3') + '.sqlite3'))
        try:
            registered = cards is not None and 'coord_dispatch' in tables(cards)
            for row in confirmed:
                dispatch = cards.execute(
                    "SELECT session FROM coord_dispatch WHERE id=? AND target=? AND action='work'",
                    (row['id'], row['target']),
                ).fetchone() if registered else None
                child = uuid_text(dispatch['session']) if dispatch else None
                status = CARD_STATES.get(row['status'], 'unknown')
                if status == 'running' and dispatch is None:
                    status = 'queued'
                if status == 'complete' and (dispatch is None or not row['has_result']):
                    status = 'unknown'
                task = {'id': 'task-card:' + row['id'], 'title': (row['title'] or '已确认工单')[:100],
                        'status': status, 'sourceThread': source, 'origin': 'task-card',
                        'resultAvailable': status == 'complete',
                        'sourceOpenURL': 'codex://threads/' + source,
                        'openURL': 'codex://threads/' + source}
                if child is not None and child in permitted:
                    task.update(threadId=child, openURL='codex://threads/' + child)
                    # This ledger binds the execution chat, but not an exact native turn.
                    # Reusing that chat keeps one line and leaves each task receipt independently listed.
                    if child not in lanes or lanes[child]['dispatch']['origin'] == 'task-card':
                        lanes[child] = {'id': child, 'title': task['title'], 'projectId': project,
                                        'projectTitle': project_title, 'source': 'codex', 'readOnly': True,
                                        'turns': [], 'before': None, 'openURL': task['openURL'],
                                        'dispatch': task}
                tasks.append(task)
        finally:
            if cards is not None:
                cards.close()
