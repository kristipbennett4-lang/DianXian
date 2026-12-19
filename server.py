#!/usr/bin/env python3
"""Private loopback app bridge. Catalog and history reads never start a model turn."""

import argparse
from base64 import b64encode
from hmac import compare_digest
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
from secrets import token_urlsafe
import signal
from sqlite3 import OperationalError
import stat
import sys
from threading import Thread
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, unquote, urlsplit

from data import AppServer, Catalog, SourceUnavailable
from desktop_catalog import DesktopCatalog
from project_book import ProjectBook
from artifacts import Artifacts
import attachments
from attachments import Store, identify_image
from cloud_import import import_catalog, summary
from loops import Loops
from task_routes import DispatchDenied, TaskRoutes


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def deliver(self, data, media, status=HTTPStatus.OK):
        self.send_response(status)
        self.send_header('Content-Type', media)
        self.send_header('Content-Length', len(data))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header('Content-Security-Policy',
                         "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                         "base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'")
        try:
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            # The caller can reconcile by nonce after it loses a response.
            return

    def json(self, payload, status=HTTPStatus.OK):
        self.deliver(json.dumps(payload, ensure_ascii=False).encode(), 'application/json; charset=utf-8', status)

    def route(self):
        expected = '127.0.0.1:' + str(self.server.server_port)
        if self.headers.get('Host') != expected or self.headers.get('Sec-Fetch-Site') == 'cross-site':
            return None
        if self.headers.get('Origin') not in (None, 'http://' + expected):
            return None
        request = urlsplit(self.path)
        prefix = '/' + self.server.capability + '/'
        if not request.path.startswith(prefix):
            return None
        return unquote(request.path[len(prefix):]), parse_qs(request.query)

    def native(self):
        secret = getattr(self.server, 'native_key', None)
        supplied = self.headers.get('X-Workspace-Native', '')
        return bool(secret and compare_digest(secret.encode(), supplied.encode()))

    def known_file(self, key):
        store = self.server.artifacts if key.startswith('artifact-') else self.server.attachment_store
        return store.lookup(key)

    @staticmethod
    def read_file(info, maximum, *, allow_prefix=False):
        descriptor = os.open(info['path'], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(descriptor, 'rb') as stream:
            data = os.fstat(stream.fileno())
            if not stat.S_ISREG(data.st_mode) or data.st_size <= 0 or not allow_prefix and data.st_size > maximum:
                raise SourceUnavailable('文件过大或无法在聊天中显示。')
            return stream.read(maximum + 1)

    def image(self, key):
        maximum = 20 * 1024 * 1024
        if key.startswith('inline-'):
            contents = self.server.attachment_store.lookup_inline(key)['bytes']
        elif key.startswith('artifact-'):
            contents = self.server.artifacts.read_media(key, maximum)['bytes']
        else:
            contents = self.read_file(self.known_file(key), maximum)
        content_type = identify_image(contents) if len(contents) <= maximum else None
        if not content_type:
            raise SourceUnavailable('此文件无法作为图片在聊天中显示。')
        self.deliver(contents, content_type)

    def preview(self, key, page):
        artifact = key.startswith('artifact-')
        info = self.server.artifacts.media_lookup(key) if artifact else self.known_file(key)
        mime = info.get('mime', '')
        suffix = Path(info['name']).suffix.lower().lstrip('.')
        if mime == 'application/pdf' or suffix == 'pdf':
            maximum = 20 * 1024 * 1024
            contents = self.server.artifacts.read_media(key, maximum)['bytes'] if artifact else self.read_file(info, maximum)
            if not contents.startswith(b'%PDF-') or len(contents) > maximum:
                raise SourceUnavailable('无法读取此 PDF。')
            with TemporaryDirectory(prefix='workspace-pdf-preview-') as folder:
                file = Path(folder)/'document.pdf'
                file.write_bytes(contents)
                pages, image = attachments.render_pdf(file, page)
            if identify_image(image) != 'image/png':
                raise SourceUnavailable('无法生成 PDF 页预览。')
            return {'kind': 'pdf', 'pages': pages, 'page': page, 'src': 'data:image/png;base64,' + b64encode(image).decode('ascii')}
        if not (mime.startswith('text/') or suffix in attachments.TEXT_TYPES
                or mime in ('application/json', 'application/xml', 'application/javascript')):
            raise SourceUnavailable('此格式可使用本机预览。')
        maximum = 100 * 1024
        contents = (self.server.artifacts.read_media(key, 20 * 1024 * 1024)['bytes'][:maximum+1]
                    if artifact else self.read_file(info, maximum, allow_prefix=True))
        clipped = len(contents) > maximum
        content = contents[:maximum].decode('utf-8-sig', errors='replace')
        if any(ord(char) < 32 and char not in '\t\r\n' for char in content):
            raise SourceUnavailable('此文件无法作为文字显示。')
        return {'kind': 'text', 'text': content, 'clipped': clipped}

    @staticmethod
    def attachment_ids(body):
        entries = body.get('attachments', [])
        if not isinstance(entries, list) or len(entries) > 8:
            raise ValueError('每条消息最多添加 8 个附件。')
        ids = [value.get('id') if isinstance(value, dict) else value for value in entries]
        if not all(isinstance(value, str) and 0 < len(value) <= 128 for value in ids):
            raise ValueError('附件编号无效。')
        return ids

    def do_GET(self):
        result = self.route()
        if result is None:
            self.json({'error': '页面地址无效。'}, HTTPStatus.NOT_FOUND)
            return
        path, params = result
        try:
            if path == 'api/projects':
                payload = self.server.catalog.projects()
                if payload.get('catalogRevision') and params.get('since') == [payload['catalogRevision']]:
                    self.json({'unchanged': True})
                    return
                if getattr(self.server,'book',None):
                    payload.setdefault('capabilities',{}).update(projectPoints=True,parallelOriginal=True,parallelExecution=True)
                self.json(payload)
            elif path == 'api/project-writer' and getattr(self.server,'book',None):
                self.json(self.server.book.control.availability(params['project'][0],params['thread'][0]))
            elif path == 'api/project-turns' and getattr(self.server,'book',None):
                self.json(self.server.catalog.project_turns(
                    params['project'][0], params['thread'][0], params.get('cursor',[None])[0]))
            elif path == 'api/project-points' and params.get('pending') == ['1'] and getattr(self.server,'book',None):
                self.json({'pending':self.server.book.pending()})
            elif path == 'api/project-points' and getattr(self.server,'book',None):
                book = self.server.book
                payload = book.read(params['project'][0], params.get('point',[None])[0],
                                    params.get('before',[None])[0], thread=params.get('inbox',[None])[0])
                broker = getattr(self.server, 'artifacts', None)
                if broker and hasattr(book, 'path'):
                    broker.decorate_execution(payload, book.path.parent)
                self.json(payload)
            elif path == 'api/native-file' and self.native():
                key = params['id'][0]
                info = self.known_file(key)
                self.json({**info, 'path': str(info['path'])})
            elif path == 'api/media':
                self.image(params['id'][0])
            elif path == 'api/preview':
                self.json(self.preview(params['id'][0], int(params.get('page', ['1'])[0])))
            elif path == 'api/create':
                self.json(self.server.catalog.create_status(
                    params['project'][0], params['nonce'][0], owner_token=getattr(self.server, 'window_owner', None),
                ))
            elif path == 'api/reference':
                self.json(self.server.catalog.reference(params['thread'][0], params['turn'][0]))
            elif path == 'api/send':
                owner = getattr(self.server, 'window_owner', None)
                kwargs = {'owner_token': owner} if owner else {}
                self.json(self.server.catalog.submit_status(params['thread'][0], params['nonce'][0], **kwargs))
            elif path == 'api/fork-send':
                owner = getattr(self.server, 'window_owner', None)
                self.json(self.server.catalog.fork_send_status(params['thread'][0], params['nonce'][0], owner_token=owner))
            elif path == 'api/loop':
                self.json(self.server.loops.status(params['thread'][0]))
            elif path == 'api/cloud-status':
                self.json(summary(self.server.catalog.cloud()))
            elif path == 'api/models':
                catalog = self.server.catalog.models()
                if getattr(self.server,'book',None):
                    catalog['projectOptions'] = {}
                    catalog['projectModels'] = self.server.book.models(catalog['models'], catalog['projectOptions'])
                self.json(catalog)
            elif path == 'api/threads':
                self.json(self.server.catalog.threads(params.get('project', [''])[0]))
            elif path == 'api/dispatched':
                sources = list(dict.fromkeys(params.get('thread', [])))
                if not 0 < len(sources) <= 12:
                    raise ValueError('请选择有效的任务来源聊天。')
                routes = getattr(self.server, 'task_routes', None)
                index_only = params.get('index') == ['1']
                sections, unavailable, denied = [], [], []
                if routes:
                    for thread in sources:
                        try:
                            sections.append(routes.list(thread, include_results=False) if index_only else routes.list(thread))
                        except (DispatchDenied, ValueError):
                            denied.append(thread)
                        except (SourceUnavailable, OSError, OperationalError):
                            unavailable.append(thread)
                if index_only:
                    self.json({'lanes': [], 'indexOnly': True, 'unavailableSources': unavailable,
                               'deniedSources': denied,
                               'tasks': [{k: task[k] for k in ('id', 'sourceThread', 'threadId') if k in task}
                                         for section in sections for task in section['tasks']]})
                    return
                lanes = {}
                for section in sections:
                    for lane in section['lanes']:
                        if lane['id'] not in lanes or lane['dispatch']['origin'] == 'codex-spawn':
                            lanes[lane['id']] = lane
                self.json({
                    'lanes': list(lanes.values()),
                    'tasks': list({task['id']: task for section in sections for task in section['tasks']}.values()),
                    'unavailableSources': unavailable,
                    'deniedSources': denied,
                })
            elif path in ('api/search', 'api/files'):
                thread = params['thread'][0]
                query = params.get('query', params.get('q', ['']))[0]
                scope = 'files' if path == 'api/files' else params.get('scope', ['all'])[0]
                cursor = params.get('cursor', [None])[0]
                self.json(self.server.catalog.search_thread(
                    thread, query, scope=scope, cursor=cursor, artifact_broker=getattr(self.server, 'artifacts', None),
                ))
            elif path == 'api/locate':
                thread = params['thread'][0]
                result = self.server.catalog.locate_message(thread, params['message'][0], params['turn'][0])
                broker = getattr(self.server, 'artifacts', None)
                self.json(broker.decorate(thread, result) if broker and result.get('source') != 'chatgpt' else result)
            elif path == 'api/history':
                thread = params.get('thread', [''])[0]
                history = self.server.catalog.history(thread, params.get('cursor', [None])[0])
                broker = getattr(self.server, 'artifacts', None)
                self.json(broker.decorate(thread, history) if broker and history.get('source') != 'chatgpt' else history)
            elif path in ('api/map', 'api/map/overview'):
                overview = path.endswith('/overview')
                map_reader = self.server.catalog.map_overview if overview else self.server.catalog.map_page
                options = {}
                if overview:
                    if params.get('fresh') == ['1']:
                        options['fresh'] = True
                    for parameter, argument, shape in (
                        ('projects', 'project_ids', list), ('threads', 'thread_ids', list),
                        ('threadSelection', 'thread_selection', dict),
                    ):
                        if parameter in params:
                            value = json.loads(params[parameter][0])
                            if not isinstance(value, shape):
                                raise ValueError('点线勾选格式无效。')
                            options[argument] = value
                page = map_reader(
                    params.get('project', [''])[0], params.get('thread', [''])[0],
                    after=params.get('afterLane', [None])[0], lane=params.get('lane', [None])[0],
                    cursor=params.get('cursor', [None])[0],
                    **options,
                )
                broker = getattr(self.server, 'artifacts', None)
                self.json(broker.decorate_map(page) if broker else page)
            elif path.startswith('api/'):
                self.json({'error': '接口不可用。'}, HTTPStatus.NOT_FOUND)
            else:
                asset = (self.server.assets / (path or 'index.html')).resolve()
                if not asset.is_relative_to(self.server.assets) or not asset.is_file():
                    self.json({'error': '页面文件不存在。'}, HTTPStatus.NOT_FOUND)
                    return
                media = mimetypes.guess_type(asset.name)[0] or 'application/octet-stream'
                self.deliver(asset.read_bytes(), media)
        except SourceUnavailable as exc:
            self.json({'error': str(exc)}, HTTPStatus.SERVICE_UNAVAILABLE)
        except (KeyError, OSError, ValueError, TypeError, OperationalError):
            self.json({'error': '本机数据暂时无法读取。'}, HTTPStatus.SERVICE_UNAVAILABLE)

    def do_POST(self):
        result = self.route()
        if result is None or result[0] not in ('api/rename', 'api/create', 'api/send', 'api/fork-send', 'api/loop',
                                              'api/cloud-import', 'api/attachments', 'api/interrupt', 'api/cancel-writer-wait', 'api/project-points'):
            self.json({'error': '接口不可用。'}, HTTPStatus.NOT_FOUND)
            return
        closing = getattr(self.server, 'closing', None)
        if closing is not None and closing.is_set():
            self.json({'error': '本机会话连接正在关闭，请重新打开后核对。'}, HTTPStatus.SERVICE_UNAVAILABLE)
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if result[0] == 'api/attachments':
                if not self.native():
                    self.json({'error': '请从窗口的附件入口选择文件。'}, HTTPStatus.FORBIDDEN)
                    return
                if not 0 < size <= 20 * 1024 * 1024:
                    raise ValueError('单个附件须不超过 20 MB，且不能为空。')
                info = self.server.attachment_store.stage(
                    self.rfile.read(size), unquote(self.headers['X-Workspace-Filename']), self.headers.get_content_type(),
                )
                self.json({key: info.get(key) for key in ('id', 'name', 'mime', 'size', 'sendable', 'sendReason') if key in info})
                return
            limit = 4_000_000 if result[0] == 'api/cloud-import' else 100_000
            if self.headers.get_content_type() != 'application/json' or not 0 < size <= limit:
                raise ValueError
            body = json.loads(self.rfile.read(size))
            if not isinstance(body, dict):
                raise ValueError
            if result[0] == 'api/project-points' and getattr(self.server,'book',None):
                if 'attachments' in body:
                    body['attachments']=self.attachment_ids(body)
                response = self.server.book.change(body)
            elif result[0] == 'api/project-points':
                raise ValueError('此连接不支持项目阶段。')
            elif result[0] == 'api/cloud-import':
                response = import_catalog(self.server.catalog, body)
            elif result[0] == 'api/loop':
                response = self.server.loops.change(body)
            elif result[0] == 'api/interrupt':
                book = getattr(self.server,'book',None)
                sender = book.control if book else self.server.catalog
                response = sender.interrupt(body['thread'], body['turnId'], self.server.window_owner)
            elif result[0] == 'api/cancel-writer-wait':
                response = self.server.catalog.cancel_writer_wait(body['thread'], body['nonce'])
            elif result[0] == 'api/rename':
                response = self.server.catalog.rename(body['thread'], body['title'])
            else:
                ids = self.attachment_ids(body)
                kwargs = {key: body[key] for key in ('effort', 'speed') if key in body}
                if ids:
                    kwargs['attachment_ids'] = ids
                if getattr(self.server, 'window_owner', None):
                    kwargs['owner_token'] = self.server.window_owner
                if result[0] == 'api/send':
                    continuation = body.get('continueOnWriter', False)
                    if not isinstance(continuation, bool):
                        raise ValueError('接续发送选项无效。')
                    if 'references' in body:
                        kwargs['references'] = body['references']
                    if 'retryWriter' in body:
                        if not isinstance(body['retryWriter'], bool):
                            raise ValueError('等候发送选项无效。')
                        kwargs['retry_writer'] = body['retryWriter']
                    response = self.server.catalog.submit(
                        body['thread'], body['text'], body['nonce'], body.get('model'),
                        expected_turn_id=body['expectedTurnId'], continue_on_writer=continuation,
                        **kwargs,
                    )
                elif result[0] == 'api/fork-send':
                    response = self.server.catalog.fork_send(
                        body['thread'], body['text'], body['nonce'], body['attemptNonce'], body.get('model'), **kwargs,
                    )
                else:
                    response = self.server.catalog.create(
                        body['project'], body['text'], body['nonce'], body.get('model'), **kwargs,
                    )
            self.json(response)
        except SourceUnavailable as exc:
            payload = {'error': str(exc)}
            if result[0] == 'api/fork-send':
                payload.update(status='failed', sent=False)
            self.json(payload, HTTPStatus.CONFLICT)
        except ValueError as exc:
            if result[0] in ('api/loop', 'api/cloud-import', 'api/attachments', 'api/project-points') and str(exc):
                self.json({'error': str(exc)}, HTTPStatus.BAD_REQUEST)
            else:
                self.json({'error': '请核对操作参数或提交编号。'}, HTTPStatus.BAD_REQUEST)
        except (KeyError, TypeError, UnicodeError):
            self.json({'error': '请核对操作参数或提交编号。'}, HTTPStatus.BAD_REQUEST)
        except (OSError, OperationalError):
            self.json({'error': '操作结果需核对。请回原生 Codex 查看。'}, HTTPStatus.SERVICE_UNAVAILABLE)


def main():
    from data import APP_SUPPORT
    parser = argparse.ArgumentParser()
    parser.add_argument('--assets', type=Path, required=True)
    parser.add_argument('--stages-db', type=Path)
    parser.add_argument('--native-key')
    parser.add_argument('--watch-parent', action='store_true')
    parser.add_argument('--live-loop-schedule', action='store_true')
    args = parser.parse_args()
    lifetime = sys.stdin.buffer if args.watch_parent else None
    if lifetime is not None:
        # Keep the private attachment capability out of process arguments and logs.
        native_key = lifetime.readline(129)
        if not native_key.endswith(b'\n') or not 16 <= len(native_key) <= 128:
            return
        args.native_key = native_key.rstrip(b'\n').decode('ascii')
    def terminate(*_args):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM, terminate)
    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        server.assets = args.assets.resolve(strict=True)
        server.capability = token_urlsafe(24)
        runtime = args.assets.resolve().parent / 'CodexRuntime' / 'bin' / 'codex'
        transport = AppServer(str(runtime)) if runtime.is_file() else None
        server.native_key = args.native_key
        server.window_owner = token_urlsafe(32)
        server.attachment_store = Store()
        server.catalog = Catalog(transport, stages_db=args.stages_db, attachment_store=server.attachment_store,
                                 desktop=DesktopCatalog())
        server.artifacts = Artifacts(server.catalog)
        server.task_routes = TaskRoutes(server.catalog)
        server.book = ProjectBook(APP_SUPPORT / 'project-points.sqlite3',server.catalog,
                                  server.catalog.transport.executable,owner=server.window_owner)
        server.loops = Loops(server.catalog)
        server.closing = server.loops.done
        server.loops.start(skip_offline=not args.live_loop_schedule)
        if lifetime is not None:
            # The native host only writes by closing its end. EOF also arrives if it crashes.
            def wait_for_parent():
                os.read(0, 1)
                server.loops.done.set()
                server.shutdown()

            Thread(target=wait_for_parent, name='workspace-parent-watch', daemon=True).start()
        try:
            print(f'http://127.0.0.1:{server.server_port}/{server.capability}/', flush=True)
            server.serve_forever()
        finally:
            server.book.close()
            server.loops.close()
            server.catalog.transport.close()


if __name__ == '__main__':
    main()
