"""可取消、代次隔离的DeepSeek请求，不依赖Qt网络对象。"""
import json
import re
import threading
import urllib.error
import urllib.request

from ..core.ai import API_URL, build_request, parse_response, validate_key
from .process_control import normalize_limits


def plain_answer(text):
    text = re.sub(r'^\s*#{1,6}\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'^\s*[-*+]\s+', '', text, flags=re.MULTILINE)
    text = re.sub(r'\*\*([^*]+)\*\*|`([^`]+)`', lambda match: match[1] or match[2], text)
    return text.strip()


def structured_answer(text, subject=None, allow_cleanup=False, allow_priority=False):
    candidate = re.sub(r'^\s*```(?:json)?\s*|\s*```\s*$', '', text, flags=re.IGNORECASE)
    try:
        reply = json.loads(candidate)
    except ValueError:
        return plain_answer(text), []
    if not isinstance(reply, dict) or not isinstance(reply.get('text'), str):
        return plain_answer(text), []
    actions = []
    choices = reply.get('actions')
    for action in choices[:3] if isinstance(choices, list) else ():
        if not isinstance(action, dict):
            continue
        kind = action.get('kind')
        matches_process = subject is not None and type(action.get('pid')) is int and action['pid'] == subject[0]
        if kind == 'low_priority' and allow_priority and matches_process:
            actions.append(dict(kind=kind, key=list(subject)))
        elif kind in ('limit', 'save_rule') and matches_process:
            limits = action.get('limits')
            if not isinstance(limits, dict) or limits.keys() - {
                    'cpu_cores', 'cpu_weight', 'memory_high', 'memory_max', 'device', 'read_bps', 'write_bps'}:
                continue
            try:
                normalized = normalize_limits(**limits)
            except ValueError:
                continue
            actions.append(dict(kind=kind, key=list(subject), limits={key: normalized[key] for key in limits}))
        elif kind == 'cleanup' and allow_cleanup:
            path = action.get('path')
            if isinstance(path, str) and 0 < len(path.strip()) <= 1024:
                actions.append(dict(kind=kind, path=path.strip()))
    return plain_answer(reply['text']), actions


class AiService:
    def __init__(self):
        self._lock = threading.RLock()
        self._generation, self._closed, self._response = 0, False, None
        self._state = {'busy': False, 'text': '', 'error': '', 'target': '', 'mode': '', 'request': 0}
        self._payload = None

    def state(self):
        with self._lock: return dict(self._state)

    def request_data(self, request):
        with self._lock:
            if request != self._state['request'] or self._payload is None:
                raise ValueError('该次请求已失效，请查看当前分析请求')
            return json.loads(self._payload)

    def ask(self, summary, mode, key, model, target, subject=None):
        if not key: raise ValueError('请先在设置中保存 DeepSeek API Key。')
        key = validate_key(key)
        payload = build_request(summary, mode, model)
        self.cancel()
        with self._lock:
            if self._closed: raise ValueError('应用已关闭')
            self._generation += 1
            generation = self._generation
            self._payload = json.dumps(payload, ensure_ascii=False, allow_nan=False)
            self._state = {'busy': True, 'text': '', 'error': '', 'target': str(target), 'mode': mode, 'request': generation}
        allow_cleanup = mode == 'cleanup' and not summary['read_only'] and summary['scan_complete']
        threading.Thread(target=self._run, args=(generation, payload, key, subject, allow_cleanup, summary.get('can_suggest_low_priority', False)), daemon=True).start()
        return self.state()

    def _finish(self, generation, text='', error='', subject=None, allow_cleanup=False, allow_priority=False):
        text, actions = structured_answer(text, subject, allow_cleanup, allow_priority)
        with self._lock:
            if not self._closed and generation == self._generation:
                self._state.update(busy=False, text=text, error=error, actions=actions)

    def _run(self, generation, payload, key, subject, allow_cleanup, allow_priority):
        response = None
        try:
            request = urllib.request.Request(API_URL, json.dumps(payload, ensure_ascii=False, allow_nan=False).encode('utf-8'),
                {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + key}, method='POST')
            # 不跟随重定向，防止认证头发送给非官方端点。
            class NoRedirect(urllib.request.HTTPRedirectHandler):
                def redirect_request(self, *args, **kwargs): return None
            opener = urllib.request.build_opener(NoRedirect())
            response = opener.open(request, timeout=60)
            with self._lock:
                if self._closed or generation != self._generation: return
                self._response = response
            data = bytearray()
            while True:
                with self._lock:
                    if self._closed or generation != self._generation: return
                chunk = response.read(8192)
                if not chunk: break
                data.extend(chunk)
                if len(data) > 1024*1024: raise ValueError('DeepSeek 回答过大，请重试。')
            self._finish(generation, parse_response(data, response.status), subject=subject, allow_cleanup=allow_cleanup,
                         allow_priority=allow_priority)
        except urllib.error.HTTPError as error:
            try:
                try: parse_response(b'', error.code)
                except ValueError as failure: self._finish(generation, error=str(failure))
            finally:
                error.close()
        except ValueError as error:
            self._finish(generation, error=str(error))
        except (OSError, RuntimeError) as error:
            reason = error.reason if isinstance(error, urllib.error.URLError) else error
            if isinstance(reason, TimeoutError):
                self._finish(generation, error='DeepSeek 请求超时，请检查网络后重试。')
            else:
                self._finish(generation, error='DeepSeek 请求未完成，请检查网络后重试。')
        finally:
            if response is not None: response.close()
            with self._lock:
                if generation == self._generation: self._response = None

    def cancel(self):
        with self._lock:
            self._generation += 1
            response, self._response = self._response, None
            if self._state['busy']:
                self._state.update(busy=False, error='已取消请求；已发出的请求可能仍产生API用量。')
        if response is not None:
            threading.Thread(target=response.close, daemon=True).start()
        return self.state()

    def shutdown(self):
        self.cancel()
        with self._lock: self._closed = True

    def reset_process(self):
        with self._lock:
            if self._state['mode'] not in ('analyze', 'predict'): return
            self.cancel()
            self._state = {'busy': False, 'text': '', 'error': '', 'target': '', 'mode': '', 'request': self._generation}
            self._payload = None
