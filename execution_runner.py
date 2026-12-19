"""One temporary Codex execution per branch. No writer lock or native send."""
from contextlib import suppress
import json
import os
from pathlib import Path
import signal
import subprocess
import tempfile
from threading import Timer
from urllib.parse import quote

from short_ai import FEATURES, chatgpt_env

# No browser, plugins, network or delegation from a tool call. Retain the
# model's native local tools (including code mode where the model requires it).
_DISABLED = [f for f in FEATURES if f not in ('shell_tool', 'unified_exec', 'view_image')
             and not f.startswith('code_mode')]
_BLOCKED = '尚未核实原聊天的项目写权限。可切回「原聊天」处理，草稿已保留。'
_PROVIDER = 'openai'


def _context(location, turn):
    # Desktop can keep a turn alive for hours. A fixed 4 MB tail may miss the
    # relevant permissions. Scan backwards in bounded blocks, parsing only
    # turn_context lines, never another message or a tool transcript.
    where = Path(location or '')
    home = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex').resolve()
    if (where.suffix != '.jsonl' or where.is_symlink() or
            not where.resolve().is_relative_to(home/'sessions')):
        raise ValueError(_BLOCKED)
    with where.open('rb') as fd:
        at = fd.seek(0, 2)
        carry = b''
        while at:
            count = min(at, 1024*1024)
            at -= count
            fd.seek(at)
            rows = (fd.read(count) + carry).split(b'\n')
            carry = rows.pop(0)[:8*1024*1024] if at else b''
            for raw in reversed(rows):
                if b'turn_context' not in raw[:140]:
                    continue
                event = json.loads(raw)
                if event.get('type') == 'turn_context':
                    scope = event.get('payload') or {}
                    if scope.get('turn_id') == turn:
                        return scope
                    raise ValueError('原聊天已开始新一轮，请核对后再发。')
    raise ValueError(_BLOCKED)


def authorized_root(catalog, key, thread, expected=None):
    """The renderer can select a known thread. It cannot supply a path."""
    try:
        with catalog.lock:
            catalog.check_coordinator(key, thread)
            native = catalog.native_project.get(key) or {}
            meta = catalog.transport.call('thread/read', {'threadId': thread, 'includeTurns': False})['thread']
            if (meta.get('id') != thread or meta.get('ephemeral') or
                    meta.get('projectId') and meta['projectId'] != native.get('id')):
                raise ValueError('聊天与本机项目不匹配，请刷新后重试。')
            if meta.get('modelProvider') != _PROVIDER:
                raise ValueError('并行执行需要本机 ChatGPT 登录的 Codex 原聊天。')
            if not expected:
                latest = catalog.transport.call('thread/turns/list',
                    dict(threadId=thread, itemsView='notLoaded', limit=1, sortDirection='desc'))['data']
                expected = latest[0]['id']
            root = Path(meta['cwd']).resolve(strict=True)
            registered = [Path(item['path']).resolve() for item in native['roots'] if item.get('path')]
        if (not root.is_dir() or root in (Path('/'), Path.home()) or
                any(p.is_relative_to(root) for p in (Path.home(), Path('/Applications'), Path('/System'))) or
                not any(root.is_relative_to(p) and p not in (Path('/'), Path.home()) for p in registered)):
            raise ValueError('无法对应原聊天和本机项目目录。可切回原聊天处理。')
        record = _context(meta['path'], expected)
        sandbox = (record.get('sandbox_policy') or {}).get('type')
        if (Path(record['cwd']).resolve(strict=True) != root or not record.get('approval_policy')
                or sandbox not in ('workspace-write', 'danger-full-access')):
            raise ValueError(_BLOCKED)
        profile = record.get('permission_profile') or {}
        if sandbox == 'workspace-write':
            entries = (profile.get('file_system') or record.get('file_system_sandbox_policy') or {}).get('entries') or []
            writable = False
            for item in entries:
                spec = item.get('path') or {}
                if item.get('access') in ('deny', 'none'):
                    raise ValueError(_BLOCKED)
                if spec.get('type') == 'path':
                    path = Path(spec['path']).resolve()
                    if path == root and item.get('access') == 'write':
                        writable = True
                    if (path.is_relative_to(root) and item.get('access') != 'write' and
                            (path == root or not path.relative_to(root).parts[0].startswith('.'))):
                        raise ValueError(_BLOCKED)
            if not writable:
                raise ValueError(_BLOCKED)
        elif profile.get('type') not in ('disabled', None):
            raise ValueError(_BLOCKED)
        return root
    except (OSError, KeyError, TypeError, IndexError, json.JSONDecodeError) as exc:
        raise ValueError(_BLOCKED) from exc


def command(exe, work, desc, model, effort, speed, images):
    if not desc or desc.get('slug') != model or not any(
            v['effort'] == effort for v in desc['supported_reasoning_levels']):
        raise ValueError('无法核对并行执行的型号与推理档位，请刷新模型目录。')
    if effort in ('persistent', 'ultra'):
        raise ValueError('请为临时执行选择单次推理档位，原聊天保持原设置。')
    if speed not in ('fast', 'standard') or speed == 'fast' and not any(
            v.get('id') == 'priority' for v in desc.get('service_tiers') or []):
        raise ValueError('不支持当前速度。')
    if model.split('-')[-1] == 'astra':
        guard = Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')/'astra-execution-guard'
        if (guard/'guard.py').exists() and not (guard/'paused-by-user').exists():
            raise ValueError('本机要求 Astra 转交 SOL 执行，请选择 SOL 或交原聊天转派。')
    meta = dict(desc, experimental_supported_tools=[], multi_agent_version='disabled',
                multi_agent_tools_in_code_mode=False, supports_search_tool=False,
                node_repl_disabled=True)
    models = work.parent/'models.json'
    models.write_text(json.dumps({'models':[meta]}), encoding='utf-8')
    scratch = work/'.point-tmp'
    scratch.mkdir(mode=0o700)
    # Explicit profile, no inherited extra writable roots, MCP servers, plugins
    # or API keys. Login is still provided by the installed official CLI.
    developer = '/Library/Developer/CommandLineTools'
    env = {'TMPDIR': str(scratch)+'/', 'HOME': str(scratch), 'PYTHONDONTWRITEBYTECODE':'1',
           'PATH': '/usr/bin:/bin:/usr/sbin:/sbin', 'LANG':'en_US.UTF-8'}
    filesystem = ['":minimal"="read"', '"/System/Library/OpenSSL"="read"', '":workspace_roots"={"."="write"}']
    if Path(developer).is_dir():
        env.update(DEVELOPER_DIR=developer, PATH=developer+'/usr/bin:'+env['PATH'])
        filesystem.append(json.dumps(developer)+'="read"')
    for node in [Path('/opt/homebrew/bin/node'), Path('/usr/local/bin/node'),
                 *sorted((Path.home()/'.local').glob('node-v*-darwin-*/bin/node'), reverse=True)]:
        if node.is_file() and os.access(node, os.X_OK):
            base = node.resolve().parent
            if base.name == 'bin' and base.parent.name not in ('local','homebrew'):
                filesystem.append(json.dumps(str(base.parent))+'="read"')
                env['PATH'] = str(base)+':'+env['PATH']
            break
    settings = ['model_catalog_json='+json.dumps(str(models)), 'forced_login_method="chatgpt"',
                'model_reasoning_effort='+json.dumps(effort),
                'service_tier="priority"' if speed=='fast' else 'service_tier="default"',
                'web_search="disabled"', 'approval_policy="never"', 'allow_login_shell=false',
                'default_permissions="point"', 'permissions.point.filesystem={'+','.join(filesystem)+'}',
                'permissions.point.network.enabled=false', 'shell_environment_policy.inherit="none"',
                'shell_environment_policy.set={'+','.join(k+'='+json.dumps(v) for k,v in env.items())+'}']
    if speed == 'fast':
        settings.append('features.fast_mode=true')
    args = [str(exe), 'exec', '--ephemeral', '--json', '--ignore-user-config', '--skip-git-repo-check',
            '-C', str(work), '-m', model]
    for flag in settings:
        args.extend(('-c', flag))
    for feature in _DISABLED:
        args.extend(('--disable', feature))
    for file in images:
        args.extend(('--image', file))
    return args+['-']


def stop(child):
    if child.poll() is not None:
        return
    def send(sig):
        if child.poll() is None:
            with suppress(ProcessLookupError, PermissionError):
                os.killpg(child.pid, sig)
    send(signal.SIGTERM)
    timer = Timer(1.5, send, (signal.SIGKILL,))
    timer.daemon = True
    timer.start()


def run(exe, work, desc, model, effort, speed, payload, parts, register, progress):
    images = [part['path'] for part in parts if part['type']=='localImage']
    supplied = [part['text'] for part in parts if part['type']=='text']
    args = command(exe, work, desc, model, effort, speed, images)
    answer = error = ''
    seen, completed, failed = set(), set(), set()
    done = False
    last_success = False
    # No prompt or attachment text in process arguments. Report tool facts,
    # never raw shell arguments, internal reasoning or stdout.
    with tempfile.TemporaryFile() as prompt, tempfile.TemporaryFile() as errors:
        prompt.write(('\n'.join([payload, *supplied])).encode())
        prompt.seek(0)
        with subprocess.Popen(args, cwd=work, env=chatgpt_env(), stdin=prompt, stdout=subprocess.PIPE,
                              stderr=errors, start_new_session=True) as child:
            try:
                register(child)
                for raw in child.stdout:
                    event = json.loads(raw)
                    kind = event.get('type')
                    item = event.get('item') or {}
                    what = item.get('type')
                    if kind in ('error','turn.failed'):
                        error = '执行进程没有正常回件，请核对模型、登录和网络。'
                        detail = str(event.get('error') or event.get('message') or '').lower()
                        if 'rate limit' in detail or 'usage limit' in detail:
                            error = 'Codex 报告额度或频率限制，本次没有自动重发。'
                        elif 'unauthorized' in detail or 'authenticat' in detail or 'logged in' in detail:
                            error = '请先核对本机 Codex 的 ChatGPT 登录。'
                    elif kind == 'turn.started':
                        progress('处理任务', 0, 0, 0, '')
                    elif kind == 'turn.completed':
                        done = True
                    elif kind in ('item.started','item.completed') and what in ('command_execution','file_change'):
                        token = item['id']
                        seen.add(token)
                        if kind == 'item.completed':
                            completed.add(token)
                            last_success = item.get('status') not in ('failed','declined','cancelled') and item.get('exit_code') in (0,None)
                            if not last_success:
                                failed.add(token)
                        step = '修改文件' if what=='file_change' else '运行命令'
                        if completed == seen:
                            step = '核对工具结果'
                        progress(step, len(seen), len(completed), len(failed), '')
                    elif kind=='item.completed' and what=='agent_message':
                        answer = (item.get('text') or '').strip()
                        if answer:
                            progress('整理回复', len(seen), len(completed), len(failed), answer[-900:])
                code = child.wait()
            finally:
                stop(child)
        if seen != completed:
            raise ValueError('还有工具缺少结束回执。本项未写回。')
        if code or not done or not answer or error:
            raise ValueError(error or '未取得完整执行回执，本次不自动重试。')
    # Use relative names: temporary work paths are gone after publication.
    for prefix in (str(work)+'/', quote(str(work))+'/'):
        answer = answer.replace(prefix, '')
    return answer[:64000], bool(seen), last_success and len(completed)>len(failed)
