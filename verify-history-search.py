#!/usr/bin/env python3
"""Verify same-thread search, bounded old-turn context and file source anchoring."""

from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from data import Catalog, SourceUnavailable
from artifacts import Artifacts


class Fixture:
    def __init__(self, thread, files):
        self.thread = thread
        self.calls = []
        self.hidden = {'id': 'internal', 'type': 'userMessage', 'content': [
            {'type': 'text', 'text': '[工作台附件资料:fake]\n先聊 B.+ 中'},
        ]}
        self.user = {'id': 'user-old', 'type': 'userMessage', 'content': [
            {'type': 'text', 'text': '可见原话：先聊 B.+ 中'},
        ]}
        self.assistant = {'id': 'assistant-old', 'type': 'agentMessage', 'text': ' '.join(
            f'[成品](<{item}>)' for item in files
        )}

    def call(self, method, params):
        self.calls.append((method, params))
        if params.get('threadId') != self.thread:
            raise ValueError('foreign')
        if method == 'thread/searchOccurrences':
            cursor = params.get('cursor')
            if cursor == 'old':
                return {'data': [{'itemId': 'user-old','turnId': 'exact-turn'}]}
            return {'data': [{'itemId':'internal','turnId':'exact-turn'},
                             {'itemId':'user-old','turnId':'exact-turn'}], 'nextCursor':'old'}
        if method == 'thread/items/read':
            found = [entry for entry in (self.hidden, self.user, self.assistant) if entry['id'] in params['itemIds']]
            return {'data':[{'turnId':'exact-turn','item':entry,'startedAtMs':1000} for entry in found]}
        if method == 'thread/items/list':
            if params['sortDirection'] == 'desc':
                row = self.user
            else:
                row = self.assistant
            return {'data':[{'turnId':'exact-turn','item':row}]}
        if method == 'thread/turns/list':
            return {'data':[{'id':'exact-turn','items':[self.user,self.assistant]}]}
        raise AssertionError(method)


class Search(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name)
        outputs = path/'outputs'
        outputs.mkdir()
        self.files = [outputs/f'中文 图 {i}.png' for i in range(21)]
        for file in self.files:
            file.write_bytes(b'fixture image')
        self.key = str(uuid4())
        self.native = Fixture(self.key, self.files)
        self.catalog = Catalog(self.native, snapshot=path/'cloud.json', journal=path/'conversation')
        self.catalog.known.add(self.key)
        self.catalog.thread_index[self.key] = {'cwd': str(path)}
        self.broker = Artifacts(self.catalog)

    def test_search_is_literal_dedupes_occurrences_and_keeps_invisible_material_out(self):
        phrase = '先聊 B.+ 中'
        first = self.catalog.search_thread(self.key, phrase)
        self.assertEqual([row['id'] for row in first['hits']], ['user-old'])
        self.assertIsNotNone(first['more'])
        second = self.catalog.search_thread(self.key, phrase, cursor=first['more'])
        self.assertEqual(second, {'hits': [], 'total': 1, 'more': None, 'scanned': 1})
        with self.assertRaises(ValueError):
            self.catalog.search_thread(self.key, 'different', cursor=first['more'])
        with self.assertRaises(ValueError):
            self.catalog.search_thread(self.key, phrase, cursor=first['more']+'A')
        with self.assertRaises(SourceUnavailable):
            self.catalog.search_thread(str(uuid4()), phrase)

    def test_exact_old_item_with_same_turn_context(self):
        located = self.catalog.locate_message(self.key, 'assistant-old', 'exact-turn')
        self.assertEqual(located['anchorId'], 'assistant-old')
        self.assertEqual(located['locatedTurnId'], 'exact-turn')
        self.assertEqual([row['id'] for row in located['messages']], ['user-old','assistant-old'])
        self.assertFalse(located['capabilities']['send'])
        with self.assertRaises(ValueError):
            self.catalog.locate_message(self.key, 'assistant-old', 'foreign-turn')

    def test_browse_all_files_then_filter_filename_or_type_and_exact_source(self):
        page = self.catalog.search_thread(self.key, 'PNG', scope='files', artifact_broker=self.broker)
        self.assertEqual(len(page['files']), 18)
        self.assertIsNone(page['total'])
        next_page = self.catalog.search_thread(
            self.key,'PNG',scope='files',cursor=page['more'],artifact_broker=self.broker)
        self.assertEqual(len(next_page['files']), 3)
        self.assertEqual(next_page['total'], 21)
        self.assertEqual(len({row['id'] for row in page['files'] + next_page['files']}), 21)
        found = self.catalog.search_thread(self.key, '中文 图 17', scope='files', artifact_broker=self.broker)['files']
        self.assertEqual((found[0]['messageId'], found[0]['turnId']), ('assistant-old', 'exact-turn'))
        self.assertTrue(found[0]['inlineAllowed'])
        self.assertNotIn('path', found[0])


if __name__ == '__main__':
    unittest.main()
