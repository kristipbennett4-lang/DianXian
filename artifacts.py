"""Authorize clickable file references from saved local assistant replies."""

from collections import OrderedDict
from mimetypes import guess_type
import os
from pathlib import Path
from re import compile
from secrets import token_urlsafe
from threading import Lock
from urllib.parse import unquote, urlsplit
import stat

from data import SourceUnavailable


LINK = compile(r"\[([^\]\n]{1,300})\]\(\s*(?:<([^>\n]+)>|((?:\\.|[^)\n])+))\s*\)")
CODE_PATH = compile(r"`((?:file://|/)[^`\n]+)`")
OUTPUT_COMPONENTS = {'outputs', 'output', 'artifacts', 'deliverables'}


class Artifacts:
    def __init__(self, catalog):
        self.catalog = catalog
        self.lock = Lock()
        self.entries = OrderedDict()

    def roots(self, thread):
        result = []
        row = getattr(self.catalog, 'thread_index', {}).get(thread, {})
        paths = [row.get('cwd')]
        for key, records in getattr(self.catalog, 'cache', {}).items():
            if thread in records:
                paths.extend(root.get('path') for root in self.catalog.native_project.get(key, {}).get('roots', []))
        for value in paths:
            if isinstance(value, str):
                try:
                    root = Path(value).resolve(strict=True)
                except (OSError, ValueError, RuntimeError):
                    continue
                if root not in (Path('/'), Path.home()) and root.is_dir() and root not in result:
                    result.append(root)
        return tuple(result)

    @staticmethod
    def authorized(candidate, roots):
        if '\x00' in candidate or len(candidate) > 4096:
            return None
        if candidate.startswith(('file://', 'sandbox:')):
            try:
                url = urlsplit(candidate)
            except ValueError:
                return None
            if url.netloc not in ('', 'localhost') or url.query or url.fragment:
                return None
            candidate = url.path
        candidate = unquote(candidate).replace('\\ ', ' ')
        if not candidate.startswith('/'):
            if ':' in candidate or not Path(candidate).suffix or '..' in Path(candidate).parts:
                return None
            candidates = [Artifacts.authorized(str(root / candidate), (root,)) for root in roots]
            matches = {path for path in candidates if path is not None}
            return matches.pop() if len(matches) == 1 else None
        # Generated document links can carry editor line numbers.
        path = Path(candidate)
        if not path.exists() and ':' in candidate.rsplit('/', 1)[-1]:
            base, line = candidate.rsplit(':', 1)
            if line.isdecimal():
                path = Path(base)
        try:
            if '..' in path.parts or path.is_symlink():
                return None
            real = path.resolve(strict=True)
            if not real.is_file():
                return None
            for root in roots:
                if real.is_relative_to(root) and not any(
                    part.startswith('.') for part in real.relative_to(root).parts
                ):
                    return real
        except (OSError, ValueError, RuntimeError):
            return None
        return None

    def register(self, path, roots, fingerprint, auto=False):
        entry = path, roots, fingerprint, auto
        with self.lock:
            previous = next((key for key, known in self.entries.items() if known == entry), None)
            key = previous or 'artifact-' + token_urlsafe(24)
            self.entries[key] = entry
            self.entries.move_to_end(key)
            if len(self.entries) > 1024:
                self.entries.popitem(last=False)
        return key

    def decorate_execution(self, payload, parent):
        """Only reveal retained copies for a real receipt in this private store."""
        base = parent.resolve()/'点线执行结果'
        done = {}
        for field in ('inbox','last','items'):
            for row in payload.get(field) or []:
                info = row.get('execution')
                if not info or not info.get('folder'):
                    continue
                folder = base/row['id']
                if folder.parent != base or str(folder) != info['folder']:
                    continue
                if row['id'] in done:
                    info.update(done[row['id']])
                    continue
                found = done[row['id']] = {}
                def bind(label, path):
                    if label in found:
                        return
                    try:
                        if self.authorized(str(path), (folder,)) != path or path.resolve(strict=True) != path:
                            return
                        if path.stat().st_nlink != 1:
                            return
                        key = self.register(path, (folder,), self.fingerprint(path))
                        found[label] = dict(id=key, name=path.name)
                    except (OSError, ValueError, RuntimeError):
                        pass
                bind('record', folder/'写入记录.json')
                for name in (info.get('priorFiles') or [])+(info.get('files') or []):
                    if Path(name).is_absolute() or '..' in Path(name).parts:
                        continue
                    bind('saved', folder/'分支结果'/name)
                    bind('before', folder/'改动前'/name)
                    if 'saved' in found and 'before' in found:
                        break
                info.update(found)

    def decorate(self, thread, result):
        roots = self.roots(thread)
        if not roots:
            return result
        for message in result.get('messages', []):
            if message.get('role') != 'assistant':
                continue
            text = message.get('text') or ''
            choices = [(a or b, True) for _, a, b in LINK.findall(text)] + [
                (value, False) for value in CODE_PATH.findall(text)
            ]
            seen, entries = set(), []
            for value, is_link in choices[:32]:
                path = self.authorized(value, roots)
                if path is None or path in seen:
                    continue
                seen.add(path)
                try:
                    fingerprint = self.fingerprint(path)
                except OSError:
                    continue
                auto = is_link and any(path.is_relative_to(root) and any(
                    part.casefold() in OUTPUT_COMPONENTS for part in path.relative_to(root).parts[:-1]
                ) for root in roots)
                key = self.register(path, roots, fingerprint, auto)
                try:
                    entries.append(self.info(key, path) | {'inlineAllowed': auto})
                except OSError:
                    continue
            if entries:
                message['artifacts'] = entries
        return result

    def decorate_map(self, result):
        lanes = []
        for lane in result.get('lanes', []):
            turns = []
            for cached in lane.get('turns', []):
                # Copy supplied sources: map response pages may be cached by Catalog.
                turn = dict(cached)
                sources = [part | {'role': 'assistant'} for part in turn.pop('artifactSources', [])]
                if sources and lane.get('source', 'codex') == 'codex':
                    decorated = self.decorate(lane['id'], {'messages': sources})
                    items = {item['id']: item for part in decorated['messages'] for item in part.get('artifacts', [])}
                    if items and 'assistant' in turn:
                        turn['assistant'] = turn['assistant'] | {'artifacts': list(items.values())}
                turns.append(turn)
            lanes.append(lane | {'turns': turns})
        return result | {'lanes': lanes}

    @staticmethod
    def fingerprint(path):
        info = path.stat()
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns

    @staticmethod
    def info(key, path):
        return {'id': key, 'name': path.name, 'mime': guess_type(path.name)[0] or 'application/octet-stream',
                'size': path.stat().st_size}

    def lookup(self, key):
        with self.lock:
            entry = self.entries.get(key)
        path = self.authorized(str(entry[0]), entry[1]) if entry else None
        if path is None or self.fingerprint(path) != entry[2]:
            raise SourceUnavailable('成品已移动、不可读或超出项目范围。请刷新聊天后重试。')
        return self.info(key, path) | {'path': str(path), 'inlineAllowed': entry[3]}

    def media_lookup(self, key):
        info = self.lookup(key)
        if not info['inlineAllowed']:
            raise SourceUnavailable('此项目文件只提供明确点击后的本地查看。')
        return info

    def read_media(self, key, limit):
        info = self.media_lookup(key)
        with self.lock:
            entry = self.entries.get(key)
        if not entry:
            raise SourceUnavailable('请刷新聊天以重新取得预览。')
        fd = os.open(info['path'], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source:
            st = os.fstat(source.fileno())
            actual = (st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or actual != entry[2] or st.st_size > limit:
                raise SourceUnavailable('预览文件已改变，或超过预览大小。')
            data = source.read(limit + 1)
        if len(data) > limit:
            raise SourceUnavailable('此文件超过预览大小。')
        return info | {'bytes': data}
