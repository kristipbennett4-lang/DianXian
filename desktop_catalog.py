"""Read a bounded, account-matched view of ChatGPT Desktop's sidebar.

The app server owns the live list of local conversations and native project IDs.
Desktop supplies the user's project assignments, linked IDs and display order.
No logins, transcripts or unrelated settings are read from the desktop store.
"""
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3


GLOBAL = (
    'local-projects', 'app-server-project-id-by-legacy-project-id-by-host',
    'thread-project-assignments', 'thread-project-membership-host-ids',
    'projectless-thread-ids', 'project-order', 'pinned-thread-ids',
    'sidebar-project-thread-orders',
)
OWNER = (
    'chatgpt-sidebar-state-v2', 'unified-sidebar-project-order-v1',
    'unified-sidebar-pinned-order-v1', 'app-server-pinned-thread-order-v1',
    'sidebar-project-list-expanded-v1',
)
EXPANSION = 'sidebar-project-expanded-v1-'


def identity(account):
    if not isinstance(account, dict) or not isinstance(account.get('workspaceRouting'), dict):
        return None
    workspace = account['workspaceRouting'].get('chatgptAccountId')
    user = account.get('userId')
    if not (isinstance(workspace, str) and workspace and isinstance(user, str) and user):
        return None
    return workspace, user


def fingerprint(account):
    pair = identity(account)
    return sha256(json.dumps(pair).encode()).hexdigest() if pair else None


def strings(items):
    return [v for v in items if isinstance(v, str) and v] if isinstance(items, list) else []


def unique(items):
    return list(dict.fromkeys(items))


def from_checkpoint(native, local, cloud, sidebar, tag):
    """Offline metadata fallback, only for an export matched to this account."""
    if not tag or local.get('accountTag') != tag or local.get('format') != 2:
        return None
    rows = local.get('projects', [])
    saved = {p['nativeProjectId']: p for p in rows if p.get('nativeProjectId')}
    projects = {saved.get(key, {}).get('id', key): key for key in native}
    titles = {p['id']: p['title'] for p in cloud.get('projects', [])} if cloud.get('accountTag') == tag else {}
    links = {p['id']: p['linkedProjectId'] for p in rows
             if p['id'] in projects and p.get('linkedProjectId') in titles}
    placed = {r['id']: p['id'] for p in rows for r in p.get('threads', [])}
    pins = sidebar.get('pinned', []) if sidebar.get('accountTag') == tag else []
    return dict(projects=projects, links=links, titles=titles, order=[], fallback_order=[],
                placed=placed, blocked=set(strings(local.get('excluded'))), manual={},
                pins=[r['id'] for r in pins if r.get('source') == 'codex'],
                cloud_pins=[r['id'] for r in pins if r.get('source') == 'chatgpt'],
                pin_order=[r['id'] for r in pins], expanded=local.get('expanded') is True,
                open_projects=strings(local.get('openProjects')))


def backing(native, project, pair):
    raw = (native.get('metadata') or {}).get('codex.chatGptBacking', project.get('chatGptBacking'))
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return None
    if isinstance(raw, dict) and (raw.get('accountId'), raw.get('userId')) == pair:
        return raw.get('projectId')
    return None


class DesktopCatalog:
    def __init__(self, home=None):
        self.home = Path(home) if home else Path.home() / '.codex'

    def settings(self, workspace):
        path = self.home / '.codex-global-state.sqlite'
        if not path.is_file():
            raise ValueError('desktop catalog unavailable')
        sql = ("SELECT scope, key, value FROM settings WHERE "
               "(scope = 'global' AND key IN (" + ','.join('?' * len(GLOBAL)) + ")) OR "
               "(scope LIKE 'electron-owner-atoms:%' AND (key IN (" + ','.join('?' * len(OWNER)) +
               ") OR key GLOB ? OR key GLOB ?))")
        scopes = {}
        with closing(sqlite3.connect(path.absolute().as_uri() + '?mode=ro', uri=True, timeout=.2)) as db:
            db.execute('PRAGMA query_only=ON')
            patterns = (EXPANSION + 'codex:*', EXPANSION + 'chatgpt:*')
            for scope, key, value in db.execute(sql, GLOBAL + OWNER + patterns):
                scopes.setdefault(scope, {})[key] = json.loads(value)
        global_ = scopes.pop('global', {})
        owners = [r for r in scopes.values() if workspace in r.get('chatgpt-sidebar-state-v2', {})]
        if len(owners) != 1:
            raise ValueError('ambiguous desktop account')
        return global_, owners[0]

    def read(self, native, account):
        pair = identity(account)
        if not pair:
            return None
        try:
            settings, owner = self.settings(pair[0])
            return assemble(native, settings, owner, pair, 'local:' + str(self.home))
        except (OSError, sqlite3.Error, TypeError, KeyError, AttributeError, ValueError):
            # An older desktop, a migration in progress, or a busy file. Never
            # interpret a failed read as a request to delete all assignments.
            return None


def assemble(native, settings, owner, pair, host):
    sidebar = owner['chatgpt-sidebar-state-v2'][pair[0]]
    titles = {v['id']: v['name'] for v in sidebar['projects']
              if isinstance(v.get('id'), str) and isinstance(v.get('name'), str)}
    if len(titles) != len(sidebar['projects']):
        raise ValueError('incomplete cloud project list')
    local = settings['local-projects']
    assignments = settings['thread-project-assignments']
    excluded = settings.get('projectless-thread-ids', [])
    hosts = settings.get('thread-project-membership-host-ids', {})
    if (not isinstance(assignments, dict) or not isinstance(excluded, list) or
            not isinstance(local, dict) or not isinstance(hosts, dict)):
        raise ValueError('incomplete desktop catalog')
    mapping = settings.get('app-server-project-id-by-legacy-project-id-by-host', {}).get(host, {})
    reverse = {v: k for k, v in mapping.items() if k in local}
    projects, links = {}, {}
    for key, row in native.items():
        metadata = row.get('metadata') or {}
        stable = metadata.get('codex.localProjectId') or reverse.get(key) or key
        if stable in projects:
            raise ValueError('ambiguous desktop project ID')
        projects[stable] = key
        cloud = backing(row, local.get(stable, {}), pair)
        if cloud in titles:
            links[stable] = cloud
    # Never combine two projects merely because their display names match.
    from collections import Counter
    counts = Counter(links.values())
    links = {k: v for k, v in links.items() if counts[v] == 1}
    placed = {}
    for tid, entry in assignments.items():
        if hosts.get(tid, 'local') != 'local' or not isinstance(entry, dict):
            continue
        if entry.get('projectKind') == 'local':
            placed[tid] = entry.get('projectId')
    blocked = {tid for tid in strings(excluded) if hosts.get(tid, 'local') == 'local'}
    order = []
    for value in strings(owner.get('unified-sidebar-project-order-v1')):
        kind, _, key = value.partition(':project:')
        if (kind == 'codex' and key in projects) or (kind == 'chatgpt' and key in titles):
            order.append(key)
    fallback_order = [k for k in strings(settings.get('project-order')) if k in projects]
    manual = {}
    for key, row in settings.get('sidebar-project-thread-orders', {}).items():
        if key.startswith('linked:'):
            linked = json.loads(key[len('linked:'):])
            if len(linked) == 3 and tuple(linked[:2]) == pair:
                key = linked[2]
        elif key.startswith('local:'):
            key = key[len('local:'):]
        if key in projects or key in titles:
            ids = strings(row.get('threadIds'))
            if ids:
                manual[key] = unique(ids)
    pins = strings(owner.get('app-server-pinned-thread-order-v1', settings.get('pinned-thread-ids')))
    cloud_pins = [p.get('id') if isinstance(p, dict) else p for p in sidebar.get('pinnedConversations', [])]
    pin_order = [v.rsplit(':', 1)[-1] for v in strings(owner.get('unified-sidebar-pinned-order-v1'))]
    # "Show all projects" and "show the chats in this project" are two
    # independent controls. Linked projects use the cloud row when present.
    folded_into = set(links.values())
    open_projects = []
    for key in [*projects, *(k for k in titles if k not in folded_into)]:
        cloud = links.get(key, key if key in titles else None)
        state = owner.get(EXPANSION + 'chatgpt:' + cloud) if cloud else None
        if not isinstance(state, bool) and key in projects:
            state = owner.get(EXPANSION + 'codex:' + key)
        if state is True:
            open_projects.append(key)
    return dict(projects=projects, links=links, titles=titles, order=unique(order), fallback_order=fallback_order,
                placed=placed, blocked=blocked, manual=manual, pins=pins,
                cloud_pins=strings(cloud_pins), pin_order=pin_order,
                open_projects=open_projects,
                expanded=owner.get('sidebar-project-list-expanded-v1') is True)
