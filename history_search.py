"""Bounded local Codex history search and exact item/turn anchoring."""

from base64 import urlsafe_b64decode, urlsafe_b64encode
from collections import defaultdict
from hashlib import sha256
from hmac import compare_digest, digest
import json
from pathlib import Path
import re
from secrets import token_bytes
from time import monotonic

PAGE_SIZE = 18
VISIBLE = {'userMessage': 'user', 'agentMessage': 'assistant'}


class HistorySearch:
    def __init__(self, catalog, visible_text, timestamp):
        self.catalog = catalog
        self.visible_text = visible_text
        self.timestamp = timestamp
        self.secret = token_bytes(32)

    def pack(self, binding, state):
        raw = json.dumps([binding, state], ensure_ascii=False, separators=(',', ':')).encode()
        return urlsafe_b64encode(digest(self.secret, raw, sha256) + raw).decode().rstrip('=')

    def unpack(self, value, binding):
        if value is None:
            return {}
        if not isinstance(value, str) or len(value) > 12000:
            raise ValueError('分页位置无效。')
        try:
            raw = urlsafe_b64decode(value + '=' * (-len(value) % 4))
            if len(raw) <= 32 or not compare_digest(raw[:32], digest(self.secret, raw[32:], sha256)):
                raise ValueError
            source, state = json.loads(raw[32:])
            if source != binding:
                raise ValueError
            return state
        except (ValueError, TypeError, UnicodeError):
            raise ValueError('分页位置只属于原聊天和搜索词，请重新查找。') from None

    def search(self, thread, query, scope, cursor, broker):
        if not isinstance(query, str) or len(query) > 180 or scope not in ('all', 'files'):
            raise ValueError('搜索关键词最多 180 字。')
        query = query if query.strip() else ''
        binding = [thread, scope, query]
        state = self.unpack(cursor, binding)
        if scope == 'all':
            if not query:
                return {'hits': [], 'total': 0, 'more': None, 'scanned': 0}
            return self.occurrences(thread, query, binding, state)
        return self.files(thread, query, binding, state, broker)

    def occurrences(self, thread, query, binding, state):
        hits, seen = [], set(state.get('recent', []))
        expression = re.compile(re.escape(query), re.IGNORECASE)
        source = state.get('cursor')
        for _ in range(3):
            page = self.catalog.transport.call('thread/searchOccurrences', {
                'threadId': thread, 'searchTerm': query, 'limit': PAGE_SIZE, **({'cursor': source} if source else {}),
            })
            groups = defaultdict(list)
            order = []
            for item in page['data']:
                turn, key = item['turnId'], item['itemId']
                if key not in seen:
                    seen.add(key)
                    groups[turn].append(key)
                    order.append(key)
            source = page.get('nextCursor')
            records = {}
            for turn, keys in groups.items():
                native_items = self.catalog.transport.call('thread/items/read', {
                    'threadId': thread, 'turnId': turn, 'itemIds': keys,
                })['data']
                for wrapper in native_items:
                    if wrapper['turnId'] != turn:
                        continue
                    item = wrapper['item']
                    text = self.visible_text(item)
                    match = expression.search(text)
                    if item['id'] not in keys or not match or item.get('type') not in VISIBLE:
                        continue
                    lower, upper = max(0, match.start() - 100), min(len(text), match.end() + 140)
                    excerpt = ('…' if lower else '') + text[lower:upper] + ('…' if upper < len(text) else '')
                    records[item['id']] = {'id': item['id'], 'turnId': turn, 'role': VISIBLE[item['type']], 'text': excerpt,
                                           'createdAt': self.item_date(wrapper)}
            hits.extend(records[key] for key in order if key in records)
            if hits or not source:
                break
        scanned = int(state.get('count', 0)) + len(hits)
        # Native occurrences are chronological, so repeats for one message remain adjacent.
        recent = (state.get('recent', []) + order)[-PAGE_SIZE * 2:]
        more = self.pack(binding, {'cursor': source, 'count': scanned, 'recent': recent}) if source else None
        return {'hits': hits, 'total': scanned if not more else None, 'more': more, 'scanned': scanned}

    def files(self, thread, query, binding, state, broker):
        files = []
        native_cursor, offset = state.get('cursor'), int(state.get('offset', 0))
        prior = int(state.get('count', 0))
        scope = self.catalog.attachment_manifests(thread)
        deadline = monotonic() + 0.7
        more_state = None
        for _ in range(3):
            page = self.catalog.transport.call('thread/turns/list', {
                'threadId': thread, 'itemsView': 'full', 'limit': 12, 'sortDirection': 'desc',
                **({'cursor': native_cursor} if native_cursor else {}),
            })
            candidates = []
            for turn in page['data']:
                for item in turn.get('items', []):
                    if item.get('type') == 'userMessage':
                        candidates.extend((f, item, turn) for f in self.user_candidates(item, scope)
                                          if self.filename_match(query, f))
                    elif item.get('type') == 'agentMessage' and broker:
                        payload = {'id': item['id'], 'role': 'assistant', 'text': self.visible_text(item)}
                        broker.decorate(thread, {'messages': [payload]})
                        candidates.extend((f, item, turn) for f in payload.get('artifacts', [])
                                          if self.filename_match(query, f))
            selected = candidates[offset:offset + PAGE_SIZE - len(files)]
            for summary, item, turn in selected:
                if summary.get('_hydrate'):
                    content = summary['_hydrate']
                    resolved = self.catalog.history_attachments({'content': [content]}, {})
                    summary = resolved[0] if resolved else {k: v for k, v in summary.items() if k != '_hydrate'}
                files.append(summary | {'messageId': item['id'], 'turnId': turn['id'],
                                        'createdAt': self.timestamp(turn.get('startedAt'))})
            offset += len(selected)
            if offset < len(candidates):
                more_state = {'cursor': native_cursor, 'offset': offset}
                break
            native_cursor, offset = page.get('nextCursor'), 0
            if not native_cursor:
                more_state = None
                break
            more_state = {'cursor': native_cursor, 'offset': 0}
            if len(files) >= PAGE_SIZE or monotonic() >= deadline:
                break
        count = prior + len(files)
        more = self.pack(binding, more_state | {'count': count}) if more_state else None
        return {'files': files, 'total': count if not more else None, 'more': more, 'scanned': count}

    @staticmethod
    def filename_match(query, file):
        return not query or query.casefold() in str(file.get('name') or '').casefold() or (
            query.casefold() in str(file.get('mime') or '').casefold()
        )

    def user_candidates(self, item, manifests):
        nonce = item.get('clientId')
        if nonce in manifests:
            return manifests[nonce]
        for part in item.get('content', []):
            value = part.get('text', '')
            if part.get('type') == 'text' and value.startswith('[工作台附件资料:'):
                candidate = value.partition(']')[0].partition(':')[2]
                if candidate in manifests:
                    return manifests[candidate]
        rows = []
        extensions = {'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp'}
        for part in item.get('content', []):
            if part.get('type') == 'localImage' and isinstance(part.get('path'), str):
                name = Path(part['path']).name or '历史图片'
                rows.append({'id': None, 'name': name, 'mime': 'image/*', 'available': False, '_hydrate': part})
            elif part.get('type') == 'image':
                value = part.get('url') or ''
                mime = value[5:value.find(';')] if value.startswith('data:image/') and ';' in value[:40] else 'image/*'
                rows.append({'id': None, 'name': '历史图片' + extensions.get(mime, ''), 'mime': mime,
                             'available': False, '_hydrate': part})
        return rows

    @staticmethod
    def item_date(wrapper):
        from datetime import datetime, timezone
        value = wrapper.get('startedAtMs') or wrapper.get('completedAtMs')
        return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat() if isinstance(value, (float, int)) else None

    def locate(self, thread, message, turn):
        for value in (message, turn):
            if not isinstance(value, str) or not 0 < len(value) <= 200:
                raise ValueError('该定位缺少准确的聊天回合和消息编号。')
        request = {'threadId': thread, 'turnId': turn}
        center = self.catalog.transport.call('thread/items/read', request | {'itemIds': [message]})['data']
        target = next((row for row in center if row['turnId'] == turn and row['item']['id'] == message and
                       row['item'].get('type') in VISIBLE), None)
        if target is None:
            raise ValueError('所选消息不在此聊天回合的可见历史中。')
        windows = []
        for sort in ('desc', 'asc'):
            part = self.catalog.transport.call('thread/items/list', request | {
                'cursor': {'type': 'item', 'itemId': message}, 'sortDirection': sort, 'limit': 30,
                'deferOutput': {'commandExecution': True, 'mcpToolCall': True},
            })
            windows.append(part['data'])
        rows = [*reversed(windows[0]), target, *windows[1]]
        manifests = self.catalog.attachment_manifests(thread)
        shaped = []
        seen = set()
        for row in rows:
            item = row['item']
            role = VISIBLE.get(item.get('type'))
            if not role or row['turnId'] != turn or item['id'] in seen:
                continue
            seen.add(item['id'])
            attachments = self.catalog.history_attachments(item, manifests) if role == 'user' else []
            text = self.visible_text(item)
            if text or attachments:
                shaped.append({'id': item['id'], 'turnId': turn, 'role': role, 'text': text,
                               'createdAt': self.item_date(row), 'attachments': attachments})
        if not any(row['id'] == message for row in shaped):
            raise ValueError('所选消息在当前回合没有可显示的正文或附件。')
        return {'messages': shaped, 'anchorId': message, 'locatedTurnId': turn, 'turnId': turn,
                'before': None, 'status': 'unknown', 'turnStatus': None,
                'capabilities': {'send': False}, 'activities': []}
