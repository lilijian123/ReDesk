"""可取消、代次隔离的DeepSeek请求，不依赖Qt网络对象。"""
import json
import re
import threading
import urllib.error
import urllib.request

from ..core.ai import API_URL, TRUNCATION_NOTICE, build_request, number, parse_response, validate_key
from .process_control import normalize_limits
from .resources import _key


def plain_answer(text):
    text = re.sub(r'[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]', '', text)
    text = re.sub(r'^[ \t]*(?:#{1,6}|[-*+])[ \t]+', '', text, flags=re.MULTILINE)
    text = re.sub(r'\*\*([^*]+)\*\*|`([^`]+)`', lambda match: match[1] or match[2], text)
    return text.strip()


def _unique_fields(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError('诊断字段重复')
    return result


def _invalid_number(_):
    raise ValueError('诊断中包含非 JSON 数值')


def _read_answer(text):
    candidate = text.strip().removeprefix('\ufeff').strip()
    fenced = candidate.startswith('```')
    complete = not fenced or candidate.endswith('```')
    if fenced:
        candidate = re.sub(r'^json\b', '', candidate[3:].removesuffix('```'), flags=re.IGNORECASE).strip()
    if len(candidate) > 16384:
        return {'text': '回答过长，无法生成报告，请重试。'}
    try:
        reply = json.loads(candidate, object_pairs_hook=_unique_fields, parse_constant=_invalid_number)
    except (ValueError, RecursionError):
        if candidate.startswith('{') or re.match(r'^\[\s*[\[{"\]]', candidate):
            # 截断时最多保留一条完整的摘要字符串，绝不尝试补全参数或恢复操作。
            match = re.search(r'"(?:summary|text)"\s*:\s*("(?:[^"\\]|\\.)*")', candidate)
            if match:
                try:
                    return {'text': json.loads(match[1])}
                except ValueError:
                    pass
            return {'text': '未获得完整的诊断内容，请重试。'}
        return {'text': candidate}
    if isinstance(reply, dict):
        return reply if complete else {'text': _prose(reply)}
    return {'text': reply if isinstance(reply, str) else '未获得可读的诊断内容，请重试。'}


def _prose(reply):
    # 只拼接可读内容；即使格式错误，也不将原始 JSON、路径操作或参数作为报告展示。
    if isinstance(reply.get('text'), str) and reply['text'].strip():
        return plain_answer(reply['text']) or '未获得可读的诊断内容，请重试。'
    parts = [reply.get('summary'), reply.get('behavior')]
    if isinstance(reply.get('findings'), list):
        parts.extend(reply['findings'][:6])
    if isinstance(reply.get('prediction'), dict):
        parts.append(reply['prediction'].get('description'))
    return plain_answer('\n'.join(p for p in parts if isinstance(p, str))) or '未获得可读的诊断内容，请重试。'


def _memory_limit(limits, minimum):
    if not isinstance(limits, dict) or limits.keys() != {'memory_high'}:
        return None
    value = limits['memory_high']
    # 除本地限额规则外，字节数还必须可在 JS 编辑框中无损往返。
    if type(value) is not int or not minimum <= value < 2**53:
        return None
    return {'memory_high': normalize_limits(memory_high=value)['memory_high']}


def structured_answer(text, subject=None, allow_cleanup=False, allow_priority=False):
    """兼容旧版 text/actions 调用；不再接收任何清理路径或硬上限。"""
    reply = _read_answer(text)
    actions = []
    choices = reply.get('actions')
    if not subject or not isinstance(reply.get('text'), str) or not isinstance(choices, list):
        return _prose(reply), actions
    for action in choices[:3]:
        if (not isinstance(action, dict) or type(action.get('pid')) is not int
                or action['pid'] != subject[0]):
            continue
        kind = action.get('kind')
        if kind == 'low_priority' and allow_priority and action.keys() == {'kind', 'pid'}:
            actions.append(dict(kind=kind, key=list(subject)))
        elif kind in ('limit', 'save_rule') and action.keys() == {'kind', 'pid', 'limits'}:
            limits = _memory_limit(action['limits'], 1)
            if limits:
                actions.append(dict(kind=kind, key=list(subject), limits=limits))
    return _prose(reply), actions


def _line(value, limit=180):
    if isinstance(value, str) and len(value) <= limit:
        return ' '.join(plain_answer(value).split())
    return ''


def _report_fields(reply, file):
    status, findings = reply.get('status'), reply.get('findings')
    summary, behavior = _line(reply.get('summary')), _line(reply.get('behavior'))
    if (status not in ('stable', 'observe', 'risk', 'high_risk', 'insufficient') or not summary or not behavior
            or not isinstance(findings, list) or len(findings) > 6 or not isinstance(reply.get('recommendations'), list)):
        return None
    findings = [_line(item) for item in findings]
    if not all(findings):
        return None
    result = dict(status=status, summary=summary, behavior=behavior, findings=findings)
    if file:
        label = _line(reply.get('label'), 40)
        if label:
            result['label'] = label
    elif 'prediction' in reply:
        prediction = reply['prediction']
        if not isinstance(prediction, dict):
            return None
        trend, confidence = prediction.get('trend'), prediction.get('confidence')
        description = _line(prediction.get('description'))
        if (trend not in ('stable', 'rising', 'falling', 'fluctuating', 'unknown')
                or confidence not in ('low', 'medium', 'high') or not description):
            return None
        result['prediction'] = dict(trend=trend, confidence=confidence, description=description)
    return result


def _check_samples(report, summary):
    count = number(summary.get('sample_count')) or 0
    seconds = number(summary.get('window_seconds')) or 0
    metrics = summary.get('metrics') or {}
    measured = any(number(metrics.get(k)) is not None for k in ('rss', 'cpu_percent', 'read_bps', 'write_bps'))
    if count < 3 or seconds < 2 or not measured:
        report.update(status='insufficient', summary='有效样本不足，暂时无法判断资源是否持续异常。', findings=[])
    if report['status'] == 'insufficient':
        report['prediction'] = dict(trend='unknown', confidence='low', description='请积累更多样本后再判断趋势。')
    elif 'prediction' not in report:
        report['prediction'] = dict(trend='unknown', confidence='low', description='本次未返回趋势判断，可继续采样后重新分析。')
    elif count < 10 or seconds < 60:
        prediction = report['prediction']
        prediction['confidence'] = 'low'
        if '短' not in prediction['description']:
            prediction['description'] = '样本较短，仅供短期参考。' + prediction['description']


def _process_draft(item, summary, subject):
    # 目标完全来自请求时的本地进程身份，不采纳模型提供的 PID、名称、路径或其他控制参数。
    if not subject or summary.get('platform') != 'Linux':
        return None
    pid, created = subject
    if pid <= 1 or pid != summary.get('process', {}).get('pid'):
        return None
    action = item['action']
    guard = summary.get('pressure_guard') or {}
    if (action == 'low_priority' and summary.get('can_suggest_low_priority') is True
            and not guard.get('allowlisted') and not guard.get('low_priority')):
        return dict(kind='low_priority', key=[pid, created])
    if action not in ('set_limit', 'save_rule'):
        return None
    if action == 'set_limit' and item.get('limits', {}) == {}:
        return dict(kind='limit', key=[pid, created], limits={})
    rss = number(summary['metrics'].get('rss'))
    if rss is None:
        return None
    limits = _memory_limit(item.get('limits'), max(16 * 1024**2, rss))
    if limits:
        return dict(kind='limit' if action == 'set_limit' else 'save_rule', key=[pid, created], limits=limits)
    return None


def _recommendations(choices, status, summary, subject, file, readonly):
    suggestions, drafts = {}, {}
    if not file and status == 'insufficient':
        return [dict(action='observe', priority='primary', reason='等待更多资源样本后重新分析。')], []
    for item in choices[:6]:
        if not isinstance(item, dict) or item.keys() - {'action', 'priority', 'reason', 'limits'}:
            continue
        action, priority, reason = item.get('action'), item.get('priority'), _line(item.get('reason'))
        if (not isinstance(action, str) or action in suggestions or not reason
                or priority not in ('primary', 'secondary')
                or ('limits' in item and action not in ('set_limit', 'save_rule'))):
            continue
        if file:
            if (summary.get('kind') != 'file' or action not in ('reveal', 'exclude')
                    or (readonly and action != 'reveal')):
                continue
            if readonly:
                reason = '仅查看文件所在位置，核对用途。'
        elif action != 'observe':
            draft = _process_draft(item, summary, subject)
            if not draft:
                continue
            drafts[action] = draft
        suggestions[action] = dict(action=action, priority=priority, reason=reason)
    if not file and status in ('stable', 'observe'):
        suggestions.setdefault('observe', dict(action='observe', priority='primary', reason='继续采样后复核资源变化。'))
        primary = 'observe'
    else:
        primary = next((k for k, v in suggestions.items() if v['priority'] == 'primary'), next(iter(suggestions), None))
    ordered = sorted(suggestions, key=lambda action: action != primary)[:3]
    for action in ordered:
        suggestions[action]['priority'] = 'primary' if action == primary else 'secondary'
    return [suggestions[k] for k in ordered], [drafts[k] for k in ordered if k in drafts]


def _validated_answer(text, mode, summary, subject):
    reply = _read_answer(text.removesuffix(TRUNCATION_NOTICE))
    file = mode == 'cleanup'
    truncated = text.endswith(TRUNCATION_NOTICE)
    report = None if truncated else _report_fields(reply, file)
    if report is None:
        # 普通文本和旧版回答仍可阅读，但不能借旧版 actions 绕过新格式的校验。
        return dict(text=_prose(reply) + (TRUNCATION_NOTICE if truncated else ''), actions=[])
    readonly = file and (summary.get('read_only') or summary.get('risk') == 'high' or not summary.get('scan_complete'))
    if not file:
        _check_samples(report, summary)
    elif readonly:
        if summary.get('risk') == 'high':
            report['status'] = 'high_risk'
        report['summary'] = '此项仅供查看，请保留原文件。' if summary.get('scan_complete') else '扫描尚未完成，请先保留原文件。'
    report['recommendations'], actions = _recommendations(
        reply['recommendations'], report['status'], summary, subject, file, readonly)
    return dict(text=_prose(report), actions=actions, diagnosis=report)


class AiService:
    def __init__(self):
        self._lock = threading.RLock()
        self._generation, self._closed, self._response = 0, False, None
        self._state = {'busy': False, 'text': '', 'error': '', 'target': '', 'mode': '', 'request': 0, 'actions': []}
        self._payload = None

    def state(self):
        with self._lock: return dict(self._state)

    def request_data(self, request):
        with self._lock:
            if type(request) is not int or request != self._state['request'] or self._payload is None:
                raise ValueError('该次请求已失效，请查看当前分析请求')
            return json.loads(self._payload)

    def ask(self, summary, mode, key, model, target, subject=None):
        if not key: raise ValueError('请先在设置中保存 DeepSeek API Key。')
        key = validate_key(key)
        payload = build_request(summary, mode, model)
        # 校验时使用本次实际发送的数据，不能读后续采样或切换后的进程身份。
        snapshot = json.loads(payload['messages'][-1]['content'])
        subject = _key(subject) if subject is not None else None
        with self._lock:
            if self._closed: raise ValueError('应用已关闭')
            self.cancel()
            self._generation += 1
            generation = self._generation
            self._payload = json.dumps(payload, ensure_ascii=False, allow_nan=False)
            self._state = {'busy': True, 'text': '', 'error': '', 'target': str(target), 'mode': mode,
                           'request': generation, 'actions': []}
            started = dict(self._state)
        threading.Thread(target=self._run, args=(generation, payload, key, subject, mode, snapshot), daemon=True).start()
        return started

    def _finish(self, generation, error='', **answer):
        with self._lock:
            if not self._closed and generation == self._generation:
                self._state.update(busy=False, error=error, **answer)

    def _run(self, generation, payload, key, subject, mode, summary):
        response = None
        try:
            with self._lock:
                if self._closed or generation != self._generation: return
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
            answer = _validated_answer(parse_response(data, response.status), mode, summary, subject)
            self._finish(generation, **answer)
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

    def cancel(self, request=None):
        with self._lock:
            if request is not None and (type(request) is not int or request != self._generation):
                return dict(self._state)
            self._generation += 1
            response, self._response = self._response, None
            if self._state['busy']:
                self._state.update(busy=False, error='已取消请求；已发出的请求可能仍产生API用量。')
            state = dict(self._state)
        if response is not None:
            threading.Thread(target=response.close, daemon=True).start()
        return state

    def shutdown(self):
        with self._lock:
            self._closed = True
            self.cancel()

    def reset_process(self):
        with self._lock:
            if self._state['mode'] not in ('analyze', 'predict'): return
            self.cancel()
            self._state = {'busy': False, 'text': '', 'error': '', 'target': '', 'mode': '',
                           'request': self._generation, 'actions': []}
            self._payload = None
