"""Validate explicitly selected cloud catalog files without importing chat bodies."""

from datetime import datetime, timezone
from math import isfinite
from re import fullmatch

from data import SourceUnavailable, persist_cloud_snapshot, private_json


def timestamp(value, *, allow_epoch=False):
    if allow_epoch and type(value) in (int, float) and isfinite(value):
        return datetime.fromtimestamp(value / 1000 if value > 100_000_000_000 else value, timezone.utc)
    if not isinstance(value, str) or len(value) > 48:
        raise ValueError('快照需要有效的同步时间。')
    result = datetime.fromisoformat(value.replace('Z', '+00:00'))
    return result.astimezone(timezone.utc) if result.tzinfo else result.replace(tzinfo=timezone.utc)


def identity(value):
    if not isinstance(value, str) or not fullmatch(r'[A-Za-z0-9_-]{1,128}', value):
        raise ValueError('快照包含无效的项目或聊天编号。')
    return value


def title(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 300:
        raise ValueError('快照包含无效的标题。')
    return value.strip()


def summary(snapshot):
    projects = snapshot.get('projects') or []
    return {'syncedAt': snapshot.get('syncedAt'), 'projects': len(projects),
            'threads': sum(len(project.get('threads') or []) for project in projects)}


def import_catalog(catalog, raw):
    synced = timestamp(raw.get('syncedAt'))
    rows = raw.get('projects')
    if not isinstance(rows, list) or not rows or len(rows) > 2000:
        raise ValueError('快照应包含 1 至 2000 个项目。')
    projects, seen_projects, seen_threads = [], set(), set()
    for project in rows:
        key = identity(project['id'])
        if key in seen_projects:
            raise ValueError('快照中项目重复。')
        seen_projects.add(key)
        threads = []
        for thread in project['threads']:
            thread_id = identity(thread['id'])
            if thread_id in seen_threads or len(seen_threads) >= 20000:
                raise ValueError('快照中的聊天重复或数量过多。')
            seen_threads.add(thread_id)
            clean = {'id': thread_id, 'title': title(thread['title'])}
            if thread.get('updatedAt') is not None:
                clean['updatedAt'] = timestamp(thread['updatedAt'], allow_epoch=True).isoformat()
            threads.append(clean)
        projects.append({'id': key, 'title': title(project['title']), 'threads': threads, 'count': len(threads)})
    cleaned = {'syncedAt': synced.isoformat(), 'projects': projects}
    with catalog.lock:
        if getattr(catalog, 'account_tag', None):
            cleaned['accountTag'] = catalog.account_tag
            cleaned['manualImport'] = True
        existing = catalog.cloud()
        if existing.get('syncedAt') and synced < timestamp(existing['syncedAt']):
            raise SourceUnavailable('所选云快照早于当前快照，已保留当前目录。')
        persist_cloud_snapshot(cleaned, catalog.snapshot)
        if private_json(catalog.snapshot) != cleaned:
            raise OSError('Cloud catalog was not saved')
        catalog.cloud_index = None
    return summary(cleaned)
