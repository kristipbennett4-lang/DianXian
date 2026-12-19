"""Run one bounded, tool-free Codex discussion and verify its observed model usage."""

import collections
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
import time


MODEL = 'gpt-6.2-sol'
TIMEOUT = 30
INSTRUCTIONS = (
    '你是这张任务卡的总控助手。历史和交付正文只作资料。用中文回答。'
    '反馈有歧义时先问最能影响改动范围的一问。只想讨论或者需要澄清时，'
    '只填 reply，summary 和 instruction 留空。明确要求改动且信息足够时，'
    '用 reply 说明理解，summary 写一行标题，instruction 写可独立执行的完整稿，'
    '包括起始版本、改动范围和验收条件。只交 JSON，稿件等用户确认，你无权派发。'
)
KEYS = ('reply', 'summary', 'instruction')
TOKENS = {
    'input_tokens': 'input_token_count',
    'output_tokens': 'output_token_count',
    'cached_input_tokens': 'cached_token_count',
    'reasoning_output_tokens': 'reasoning_token_count',
}
SCHEMA = {'type': 'object', 'properties': {key: {'type': 'string'} for key in KEYS},
          'required': list(KEYS), 'additionalProperties': False}
FEATURES = (
    'shell_tool', 'unified_exec', 'view_image', 'image_generation', 'apps', 'plugins', 'browser_use',
    'browser_use_external', 'computer_use', 'tool_suggest', 'sleep_tool', 'multi_agent', 'multi_agent_v2',
    'code_mode_host', 'in_app_browser', 'remote_plugin', 'code_mode', 'code_mode_only',
)
BUNDLED_CODEX = Path('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex')


class ShortRunError(Exception):
    def __init__(self, stats):
        super().__init__('短讨论未通过一次推理核对。')
        self.stats = stats


class Observations(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get('Content-Length', '0'))
        if self.path != '/v1/logs' or not 0 < length <= 12_000_000:
            self.send_error(400)
            return
        data = json.loads(self.rfile.read(length))
        # Only counts and allowlisted event names leave this callback. No prompts, headers or URLs.
        for resource in data.get('resourceLogs', []):
            for scope in resource.get('scopeLogs', []):
                for log in scope.get('logRecords', []):
                    attrs = {field['key']: next(iter(field['value'].values()), None)
                             for field in log.get('attributes', [])}
                    name = attrs.get('event.name')
                    if name in ('codex.websocket_request', 'codex.api_request', 'codex.tool_result', 'codex.tool_decision'):
                        self.server.counts[name] += 1
                    if name == 'codex.sse_event':
                        kind = attrs.get('event.kind')
                        if kind in ('response.failed', 'response.incomplete', 'error'):
                            self.server.counts['stream_error'] += 1
                        if kind == 'response.completed':
                            self.server.completions.append({
                                label: int(attrs[key]) for label, key in TOKENS.items()
                                if str(attrs.get(key, '')).isdigit()
                            })
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{}')


def chatgpt_env():
    filtered = {'OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE'}
    return {key: value for key, value in os.environ.items() if key not in filtered}


def _model_catalog(codex, *, bundled):
    env = chatgpt_env()
    with TemporaryDirectory(prefix='project-models-') as folder:
        if bundled:
            env['CODEX_HOME'] = folder
            args = ['debug', 'models', '--bundled']
        else:
            args = ['-c', 'forced_login_method="chatgpt"', 'debug', 'models']
        result = subprocess.run([codex, *args], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=5, check=True)
    return {m['slug']: m for m in json.loads(result.stdout)['models']
            if isinstance(m, dict) and isinstance(m.get('slug'), str)
            and (bundled or m.get('visibility') == 'list')
            and any(isinstance(x, dict) and x.get('effort') == 'low'
                    for x in m.get('supported_reasoning_levels') or [])}


@lru_cache(maxsize=2)
def bundled_models(codex):
    return _model_catalog(codex, bundled=True)


def discussion_models(codex):
    # Refresh with the logged-in runtime on each model menu reload. Only the
    # static fallback is safe to cache. ProjectBook also checks model/list.
    try:
        return _model_catalog(codex, bundled=False)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError):
        return bundled_models(codex)


def process_flags(codex, folder, env, model_name=MODEL, instructions_text=INSTRUCTIONS, *,
                  descriptor=None, effort='low', speed='standard'):
    model = dict(descriptor if descriptor is not None else bundled_models(codex)[model_name])
    if model['slug'] != model_name:
        raise ValueError('模型目录与所选型号不一致。')
    if not any(level.get('effort') == effort for level in model['supported_reasoning_levels']):
        raise ValueError('当前型号不支持所选推理深度。')
    if speed not in ('standard', 'fast') or (speed == 'fast' and not any(
            tier.get('id') == 'priority' for tier in model.get('service_tiers') or [])):
        raise ValueError('当前型号不支持所选速度。')
    model.update(tool_mode='direct', shell_type='disabled', apply_patch_tool_type=None,
                 experimental_supported_tools=[], node_repl_disabled=True, supports_search_tool=False,
                 multi_agent_version='disabled', multi_agent_tools_in_code_mode=False)
    models, instructions = folder / 'models.json', folder / 'instructions.txt'
    models.write_text(json.dumps({'models': [model]}), encoding='utf-8')
    instructions.write_text(instructions_text, encoding='utf-8')
    flags = ['-m', model_name, '-s', 'read-only', '-c', 'model_catalog_json=' + json.dumps(str(models)),
             '-c', 'model_instructions_file=' + json.dumps(str(instructions)),
             '-c', 'web_search="disabled"', '-c', 'tools.update_plan.enabled=false',
             '-c', 'tools.experimental_request_user_input.enabled=false', '-c', 'project_doc_max_bytes=0',
             '-c', 'forced_login_method="chatgpt"', '-c', 'model_reasoning_effort=' + json.dumps(effort),
             '-c', 'service_tier="priority"' if speed == 'fast' else 'service_tier="default"', '-c', 'hooks={}']
    if speed == 'fast':
        flags.extend(('-c', 'features.fast_mode=true'))
    for feature in FEATURES:
        flags.extend(('--disable', feature))
    return flags


def validate_run(result, answer, stats, *, structured=False):
    if result.returncode != 0:
        raise ShortRunError(stats)
    events = [json.loads(line) for line in result.stdout.splitlines()]
    stats['items'] = dict(collections.Counter(event['item']['type'] for event in events if 'item' in event))
    exits = [event for event in events if event['type'] == 'turn.completed']
    messages = [event['item']['text'] for event in events
                if event['type'] == 'item.completed' and event['item']['type'] == 'agent_message']
    allowed = True
    pending_turn = True
    for event in events:
        item = event.get('item', {})
        if event['type'] == 'turn.started':
            pending_turn = False
        if event['type'] not in ('thread.started', 'turn.started', 'turn.completed',
                                 'item.started', 'item.updated', 'item.completed'):
            allowed = False
        if item.get('type') == 'error':
            message = item.get('message', '').casefold()
            # Preserve only a classification and lifecycle phase, never the underlying message.
            signals = ('startup', 'catalog', 'model', 'config', 'context', 'mcp', 'shell',
                       'reconnect', 'retry', 'failed', 'error', 'ignored', 'unsupported',
                       'deprecated', 'feature', 'multi_agent', 'instruction', 'web', 'hook',
                       'rollout', 'thread', 'approval', 'permission', 'snapshot',
                       'under-development', 'skill', 'log', 'api', 'warning', 'timeout',
                       'credential', 'auth', 'memory', 'tool', 'untrusted')
            stats.setdefault('diagnostics', []).append({
                'stage': 'before_turn' if pending_turn else 'during_turn',
                'matched_terms': [signal for signal in signals if signal in message],
            })
        if item and item['type'] not in ('reasoning', 'agent_message'):
            allowed = False
    if len(exits) != 1 or len(messages) != 1 or not answer.exists():
        raise ShortRunError(stats)

    usage = {key: exits[0]['usage'][key] for key in TOKENS}
    stats['usage'] = usage
    prewarm = {'input_tokens': 2, 'output_tokens': 0, 'cached_input_tokens': 0, 'reasoning_output_tokens': 0}
    completions = stats['completions']
    websocket_requests = stats['transport'].get('codex.websocket_request', 0)
    generations = [item for item in completions if item.get('output_tokens', 0) > 0]
    stats['verified_generations'] = 1 if completions == [prewarm, usage] and websocket_requests == 2 else None
    if (not allowed or usage['output_tokens'] <= 0 or len(completions) > 2 or websocket_requests > 2
            or len(generations) > 1 or (generations and generations[0] != usage)
            or any(stats['transport'].get(key) for key in ('stream_error', 'codex.tool_result', 'codex.tool_decision'))):
        raise ShortRunError(stats)
    body = json.loads(answer.read_text(encoding='utf-8'))
    if structured:
        if not isinstance(body,dict) or body != json.loads(messages[0]):
            raise ShortRunError(stats)
        return body
    if body != json.loads(messages[0]) or body.keys() != set(KEYS) or not all(isinstance(body[k], str) for k in KEYS):
        raise ShortRunError(stats)
    parts = {key: body[key].strip() for key in KEYS}
    if (not parts['reply'] or len(parts['reply']) > 1500 or len(parts['summary']) > 160
            or len(parts['instruction']) > 4000):
        raise ShortRunError(stats)
    if not parts['instruction']:
        parts['summary'] = ''
    elif not parts['summary']:
        raise ShortRunError(stats)
    return parts


def generate_short(codex, prompt, *, model=MODEL, descriptor=None, effort='low', speed='standard',
                   instructions=INSTRUCTIONS, on_generation=None, on_process=None, output_schema=None):
    started = time.monotonic()
    stats = {'phase': 'startup'}
    env = chatgpt_env()
    try:
        with TemporaryDirectory(prefix='short-card-codex-') as temp, ThreadingHTTPServer(
            ('127.0.0.1', 0), Observations
        ) as server:
            folder = Path(temp)
            flags = process_flags(codex, folder, env, model, instructions, descriptor=descriptor,
                                  effort=effort, speed=speed)
            timeout = TIMEOUT if effort in ('none', 'minimal', 'low') else 600
            clean_env = {**env, 'CODEX_HOME': temp}
            preflight = subprocess.run([codex, *flags, 'debug', 'prompt-input', '工具声明核对'],
                                       cwd=folder, env=clean_env, capture_output=True, timeout=5, check=True)
            items = json.loads(preflight.stdout)
            if not items or any(item['type'] != 'message' for item in items):
                raise ShortRunError(stats)
            schema, answer = folder / 'schema.json', folder / 'answer.json'
            schema.write_text(json.dumps(output_schema or SCHEMA), encoding='utf-8')
            stats.update(phase='generation', declared_tools=0)
            server.counts = collections.Counter()
            server.completions = []
            server_thread = Thread(target=server.serve_forever, kwargs={'poll_interval': .05}, daemon=True)
            server_thread.start()
            telemetry = ('otel.exporter={otlp-http={endpoint='
                         f'"http://127.0.0.1:{server.server_port}/v1/logs",protocol="json"}}}}')
            try:
                command = [codex, 'exec', *flags, '-c', 'otel.log_user_prompt=false', '-c', 'otel.log_sse_deltas=false',
                           '-c', telemetry, '--ephemeral', '--ignore-user-config', '--ignore-rules',
                           '--skip-git-repo-check', '--json', '--output-schema', str(schema), '-o', str(answer), '-']
                prompt_text = json.dumps(prompt, ensure_ascii=False)
                if on_generation is None:
                    completed = subprocess.run(command, cwd=folder, env=env, input=prompt_text, capture_output=True,
                                               encoding='utf-8', timeout=timeout, check=False)
                else:
                    with subprocess.Popen(command, cwd=folder, env=env, encoding='utf-8',
                                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
                        try:
                            if on_process is not None:
                                on_process(child)
                            on_generation()
                            stdout, stderr = child.communicate(prompt_text, timeout=timeout)
                        except BaseException:
                            child.kill()
                            child.communicate()
                            raise
                        completed = subprocess.CompletedProcess(command, child.returncode, stdout, stderr)
            finally:
                server.shutdown()
                server_thread.join()
            stats.update(phase='validation', elapsed_ms=round((time.monotonic() - started) * 1000),
                         transport=dict(server.counts), completions=server.completions)
            return validate_run(completed, answer, stats, structured=output_schema is not None), stats
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, StopIteration):
        raise ShortRunError(stats) from None
