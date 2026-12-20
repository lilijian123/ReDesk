"""Threaded desktop adapters over the existing read-only resource samplers."""
from dataclasses import asdict, is_dataclass
import base64
import math
import re
import shlex
from pathlib import Path
import threading
import time

import psutil

from ..core.ai import summarize_report, summarize_trend
from ..core.memory import MemoryHistory, sample_memory
from ..core.process_analysis import AnalysisHistory, sample_analysis
from ..core.processes import (cpu_percentage, matching_process, sample_process_details,
                              summarize_memory)
from ..platforms import system


def _json(value):
    if is_dataclass(value):
        value = asdict(value)
    if isinstance(value, dict):
        return {str(key): _json(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [_json(item) for item in value]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, Path):
        return str(value)
    return value


def _page(offset, limit):
    if type(offset) is not int or type(limit) is not int or offset < 0 or limit < 1:
        raise ValueError('无效的分页参数')
    return offset, min(limit, 200)


def _key(value):
    if not isinstance(value, (tuple, list)) or len(value) != 2:
        raise ValueError('无效的进程身份')
    pid, created = value
    if (type(pid) is not int or pid <= 0 or type(created) not in (int, float)
            or not math.isfinite(created) or created <= 0):
        raise ValueError('无效的进程身份')
    return pid, created


def _report_json(report):
    result = _json({name: getattr(report, name) for name in
        ('key', 'metrics', 'seconds', 'samples', 'deep_age', 'deep_at')})
    result['curves'] = {}
    for name, points in report.curves.items():
        indices = sorted({round(index * (len(points) - 1) / 59) for index in range(60)}) if len(points) > 60 else range(len(points))
        result['curves'][name] = _json([points[index] for index in indices])
    for name in ('threads', 'open_files', 'mappings', 'findings', 'errors'):
        result[name] = _json(getattr(report, name)[:200])
    return result


def _diagnostic_sample(report, pressure, cgroup=None):
    """一次性返回本地完整曲线，不写入状态流或外发的抽样摘要。"""
    rss = report.curves['rss']
    origin, end = rss[0][0], rss[-1][0]
    trends = {name: [[at - origin, value] for at, value in report.curves[name]]
              for name in ('rss', 'cpu_percent', 'read_bps', 'write_bps')}
    return _json(dict(window_seconds=report.seconds, sample_count=report.samples,
                      captured_at=time.time() - (time.monotonic() - end),
                      metrics={name: report.metrics.get(name) for name in (*trends, 'uss', 'threads')},
                      trends=trends, system_pressure=pressure, cgroup_v2=cgroup))


class ProcessService:
    def __init__(self, on_refresh=None, process_host=None, needs_rows=None):
        self._on_refresh = on_refresh
        self._needs_rows = needs_rows
        self._process_count = 0
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._fast_wake, self._deep_wake = threading.Event(), threading.Event()
        self._icon_wake = threading.Event()
        self._icons, self._icon_queue, self._icon_pending = {}, {}, set()
        self._memory_history = MemoryHistory()
        self._history = AnalysisHistory()
        self._snapshot = None
        self._pressure = None
        self._read_pressure = None
        self._native_process = None
        if system.NAME == 'Linux':
            from ..platforms.linux import native_monitor
            from ..platforms.linux.native_process import NativeProcessMonitor
            from ..platforms.linux.psi import read_pressure
            if native_monitor.available():
                self._native_process = NativeProcessMonitor(process_host)
            else:
                self._read_pressure = read_pressure
        self._rows = ()
        self._parents = {}
        self._key = None
        self._name = ''
        self._generation = 0
        self._details = self._previous_details = self._report = None
        self._sent_report = self._sent_json = None
        self._sample_at = None
        self._trace = None
        self._block_trace = None
        self._trace_requested = False
        self._trace_listener = None
        self._trace_seen = set()
        self._message = ''
        self._stopping = False
        # Deep reads can block on OS permissions and large mappings. They never
        # share a worker with the basic sampler or whole-process-list sampler.
        self._threads = [threading.Thread(target=lambda: self._loop(self._sample_all, 1),
                                          daemon=True, name='desktop-process-list'),
                         threading.Thread(target=lambda: self._loop(self._sample_selected, 1, self._fast_wake),
                                          daemon=True, name='desktop-process-basic'),
                         threading.Thread(target=lambda: self._loop(self._sample_deep, 5, self._deep_wake),
                                          daemon=True, name='desktop-process-deep'),
                         threading.Thread(target=lambda: self._loop(self._load_icons, 60, self._icon_wake),
                                          daemon=True, name='desktop-process-icons')]
        for worker in self._threads:
            worker.start()

    def _loop(self, action, interval, wake=None):
        wake = wake or self._closed
        while not self._closed.is_set():
            try:
                action()
            except Exception as error:
                # Sampling failures must not silently kill future refreshes.
                with self._lock:
                    if not self._closed.is_set() and self._key:
                        self._message = str(error)
            wake.wait(interval)
            if wake is not self._closed:
                wake.clear()

    @property
    def _native_rows(self):
        return self._native_process is not None and self._native_process.compact

    def _sample_all(self):
        selected, generation = self._selection()
        if self._native_process:
            controls = self._on_refresh is not None and (self._needs_rows is None or self._needs_rows())
            sampled = self._native_process.sample(self._memory_history, selected, controls)
            if sampled is None:
                return
            snapshot, pressure, count, control_rows = sampled
        else:
            snapshot = sample_memory(self._memory_history)
            pressure = self._read_pressure() if self._read_pressure else None
            count, control_rows = len(snapshot.processes), snapshot.processes
        with self._lock:
            if self._closed.is_set():
                return
            self._snapshot, self._pressure, self._process_count = snapshot, pressure, count
            if self._native_rows:
                # A concurrent selection may already have installed a newer reading.
                if self._current(selected, generation):
                    self._rows = snapshot.processes
            else:
                self._rows = snapshot.processes
                self._parents = {row.key: row.parent_key for row in self._rows if row.parent_key is not None}
                active = {row.key for row in self._rows}
                self._icons = {key:data for key,data in self._icons.items() if key in active}
                self._icon_queue = {key:None for key in self._icon_queue if key in active}
                self._icon_pending.intersection_update(active)
        if self._on_refresh is not None and control_rows is not None and not self._closed.is_set():
            self._on_refresh(control_rows, {**(pressure or {}), 'sampled_at': snapshot.timestamp})

    def incident_replay(self):
        if self._native_process is None:
            return {'supported': False, 'events': []}
        return self._native_process.replay()

    def note_growth(self, event):
        if self._native_process is not None and not self._closed.is_set():
            self._native_process.note_growth(event)

    def icons(self, keys):
        if not isinstance(keys, list) or len(keys)>32:
            raise ValueError('每次最多请求32个可见进程图标')
        keys = tuple(dict.fromkeys(_key(key) for key in keys))
        native = self._native_rows
        if native:
            keys = self._native_process.active(keys)
        with self._lock:
            if self._closed.is_set(): raise ValueError('资源服务已关闭')
            if not native:
                active = {row.key:row.key for row in self._rows}
                if any(key not in active for key in keys): raise ValueError('进程已退出或身份已变化')
                keys = tuple(active[key] for key in keys)
            for key in keys:
                if key not in self._icons and key not in self._icon_pending and len(self._icon_pending)<128:
                    self._icon_pending.add(key)
                    self._icon_queue[key] = None
            if self._icon_queue: self._icon_wake.set()
            return {'icons': {f'{key[0]}:{key[1]}':self._icons[key] for key in keys if key in self._icons},
                    'pending':any(key not in self._icons for key in keys)}

    def _load_icons(self):
        with self._lock:
            keys = tuple(self._icon_queue)[:32]
            for key in keys: self._icon_queue.pop(key, None)
        if not keys or self._closed.is_set(): return
        try:
            images = system.load_process_icons(keys, self._closed)
        except Exception:
            images = {}
        with self._lock:
            # The native snapshot validates each batch before cache lookup;
            # load_process_icons also rechecks the live boot-time identity.
            active = set(keys) if self._native_rows else {row.key for row in self._rows}
            for key in keys:
                self._icon_pending.discard(key)
                if key not in active or self._closed.is_set(): continue
                data = images.get(key, b'')
                if isinstance(data, tuple) and data[0] == 'image/svg+xml':
                    mime, data = data
                else:
                    mime = 'image/png'
                    if not isinstance(data, bytes) or not data.startswith(b'\x89PNG\r\n\x1a\n'):
                        data = b''
                self._icons[key] = (f'data:{mime};base64,' + base64.b64encode(data).decode('ascii')
                                    if data and len(data) <= 65536 else '')
            while self._native_rows and len(self._icons) > 512:
                self._icons.pop(next(iter(self._icons)))
            if self._icon_queue: self._icon_wake.set()

    def _selection(self):
        with self._lock:
            return self._key, self._generation

    def _current(self, key, generation):
        return not self._closed.is_set() and key == self._key and generation == self._generation

    def _sample_selected(self):
        key, generation = self._selection()
        if not key:
            return
        self._notify_trace()
        try:
            if self._native_process:
                sample, details = self._native_process.basic(key)
            else:
                sample, details = sample_analysis(key), None
            with self._lock:
                if not self._current(key, generation):
                    return
                self._report = self._history.add(sample)
                self._sample_at = sample.captured_at
            if details is None:
                details = sample_process_details(key)
            with self._lock:
                if self._current(key, generation):
                    self._previous_details, self._details = self._details, details
        except Exception as error:
            with self._lock:
                if self._current(key, generation):
                    self._message = str(error)

    def _sample_deep(self):
        key, generation = self._selection()
        if not key:
            return
        try:
            sample = (self._native_process.deep(key) if self._native_process
                      else sample_analysis(key, deep=True))
            with self._lock:
                if self._current(key, generation):
                    report = self._history.update_details(sample)
                    if report is not None:
                        self._report = report
        except Exception as error:
            with self._lock:
                if self._current(key, generation):
                    self._message = str(error)

    def stream_state(self):
        return self.state(live=True)

    def state(self, *, live=False):
        with self._lock:
            snapshot = self._snapshot
            result = {'total': snapshot.total if snapshot else 0,
                      'available': snapshot.available if snapshot else 0,
                      'percent': snapshot.percent if snapshot else None,
                      'process_count': self._process_count, 'pressure': self._pressure,
                      'updated': snapshot.timestamp if snapshot else None, 'selected': None}
            if self._key:
                row = next((row for row in self._rows if row.key == self._key), None)
                details = _json(self._details) if self._details else None
                if details is not None:
                    details['memory'] = _json(summarize_memory(row.points)) if row else None
                    details['cpu_percent'] = cpu_percentage(self._previous_details, self._details)
                # AI summaries are generated on demand. The live UI consumes
                # the bounded report, not a duplicate of its curves and metrics.
                if live:
                    if self._report is not self._sent_report:
                        self._sent_report = self._report
                        self._sent_json = _report_json(self._report) if self._report else None
                    report = self._sent_json
                else:
                    report = _report_json(self._report) if self._report else None
                result['selected'] = {'key': list(self._key), 'name': self._name,
                    'rss': row.rss if row else None, 'details': details,
                    'report': report, 'trace': self._trace_state(), 'message': self._message,
                    'block_trace': _json(self._block_trace.snapshot()) if self._block_trace else None}
                if not live:
                    try:
                        result['selected']['summary'] = self._summary()
                    except ValueError:
                        result['selected']['summary'] = None
                    result['selected']['report_time_offset'] = time.time() - time.monotonic()
            return result if live else _json(result)

    def rows(self, offset=0, limit=100, query='', sort='rss', tree=False, key=None,
             expand_tree=True, tree_exceptions=None):
        if self._native_rows:
            return self._native_process.rows(offset=offset, limit=limit, query=query, sort=sort,
                                             tree=tree, key=key, expand_tree=expand_tree,
                                             tree_exceptions=tree_exceptions)
        offset, limit = _page(offset, limit)
        if type(tree) is not bool or type(expand_tree) is not bool:
            raise ValueError('无效的进程树开关')
        if tree_exceptions is not None and not isinstance(tree_exceptions, list):
            raise ValueError('无效的进程树展开状态')
        exceptions = {_key(item) for item in (tree_exceptions or [])}
        if sort not in ('rss', 'delta', 'name', 'pid', 'seconds'):
            raise ValueError('无效的进程排序方式')
        query = str(query).strip().casefold()
        identity = _key(key) if key is not None else None
        with self._lock:
            rows = [row for row in self._rows if (row.key == identity if identity is not None
                    else not query or query in row.name.casefold() or query in str(row.key[0]))]
            parents = dict(self._parents)
        if sort == 'name':
            rows.sort(key=lambda row: (row.name.casefold(), row.key))
        elif sort == 'pid':
            rows.sort(key=lambda row: row.key)
        else:
            field = 'observed_seconds' if sort == 'seconds' else sort
            rows.sort(key=lambda row: (getattr(row, field) is not None, getattr(row, field) or 0), reverse=True)
        ancestors, children = {}, {}
        if tree:
            active = {row.key for row in rows}
            for row in rows:
                parent = parents.get(row.key)
                if parent not in active or parent == row.key or parent[1] > row.key[1]: parent = None
                children.setdefault(parent, []).append(row)
            ordered, visited = [], set()
            def visit(row, lineage=(), visible=True):
                if row.key in visited: return
                visited.add(row.key)
                if visible:
                    ancestors[row.key] = lineage
                    ordered.append(row)
                show_children = visible and (expand_tree != (row.key in exceptions))
                child_lineage = lineage + (row.key,) if show_children else ()
                for child in children.get(row.key, ()):
                    visit(child, child_lineage, show_children)

            for row in children.get(None, ()): visit(row)
            for row in rows:
                if row.key not in visited: visit(row)
            rows = ordered
        return _json({'total': len(rows), 'rows': [{'id': f'{row.key[0]}:{row.key[1]}',
            'key': row.key, 'name': row.name, 'rss': row.rss, 'delta': row.delta,
            'seconds': row.observed_seconds, 'depth': len(ancestors.get(row.key, ())),
            'ancestor_keys': ancestors.get(row.key, ()),
            'has_children': bool(children.get(row.key)),
            'parent_key': parents.get(row.key)} for row in rows[offset:offset + limit]]})

    def command_line(self, key):
        try:
            arguments = matching_process(_key(key)).cmdline()
        except (psutil.AccessDenied, psutil.ZombieProcess):
            return None
        return shlex.join(arguments) if arguments else None

    def _reading(self, key):
        if self._closed.is_set():
            raise ValueError('资源服务已关闭')
        if self._native_rows:
            row = self._native_process.lookup(key)
        else:
            with self._lock:
                row = next((row for row in self._rows if row.key == key), None)
        if row is None:
            raise ValueError('进程不在已采样列表中，请刷新后重选')
        return row

    def select(self, key, switch_from=None):
        key = _key(key)
        previous = _key(switch_from) if switch_from is not None else None
        row = self._reading(key)
        try:
            if self._native_process:
                self._native_process.identity(key)
            else:
                matching_process(key)
        except psutil.NoSuchProcess as error:
            raise ValueError('进程已退出，请重新选择') from error
        except psutil.AccessDenied as error:
            raise ValueError('没有权限查看该进程') from error
        with self._lock:
            if self._closed.is_set():
                raise ValueError('资源服务已关闭')
            if self._stopping and key != self._key:
                raise ValueError('请等待当前进程结束请求返回后再切换')
            if key != self._key:
                # A late click may arrive before the live frame showing a new
                # trace. Require consent for this exact old identity, not a flag.
                trace = self._trace.snapshot() if self._trace is not None else None
                protected = ((trace is not None and (trace.active or trace.events))
                             or (self._block_trace is not None
                                 and (self._block_trace.active or self._block_trace.rows)))
                if (protected or previous is not None) and previous != self._key:
                    raise ValueError('跟踪目标已变化，请重新核对当前进程后再切换')
                if self._block_trace is not None:
                    self._block_trace.close()
                    self._block_trace = None
                old_trace, self._trace = self._trace, None
                self._trace_requested = False
                self._trace_seen.clear()
                if old_trace:
                    old_trace.close()
                self._generation += 1
                self._key, self._name = key, row.name
                if self._native_rows:
                    self._rows = (row,)
                self._details = self._previous_details = self._report = self._sample_at = None
                self._sent_report = self._sent_json = None
                self._history.reset()
                self._message = ''
        self._fast_wake.set()
        self._deep_wake.set()
        return {'key': list(key), 'name': row.name}

    def _summary(self):
        if (self._closed.is_set() or self._report is None or self._sample_at is None
                or not 0 <= time.monotonic() - self._sample_at <= 15):
            raise ValueError('尚无15秒内的有效进程样本，请等待采样后重试')
        return _json(summarize_report(self._report, system.NAME, self._name))

    def summary(self, key=None):
        with self._lock:
            if key is not None and _key(key) != self._key:
                raise ValueError('当前进程已切换，请重新选择分析对象')
            summary = self._summary()
            report, pressure = self._report, self._pressure
        matching_process(report.key)
        return summary, report.key, _diagnostic_sample(report, pressure)

    def ai_context(self, key):
        key = _key(key)
        row = self._reading(key)
        with self._lock:
            pressure = _json(self._pressure)
            report = self._report if (key == self._key and self._sample_at is not None
                                      and time.monotonic() - self._sample_at <= 3) else None

        if report is None or report.samples < 3 or report.seconds < 2:
            history = AnalysisHistory()
            sample = lambda: self._native_process.basic(key)[0] if self._native_process else sample_analysis(key)
            report = history.add(sample())
            for _ in range(2):
                time.sleep(1)
                report = history.add(sample())

        process = matching_process(key)
        try:
            arguments = process.cmdline()
        except (psutil.AccessDenied, psutil.ZombieProcess):
            arguments = []
        # Send the executable name and option names only; arbitrary argument values may be secrets.
        cmdline = None
        if arguments:
            executable = re.split(r'[/\\]', arguments[0])[-1][:128]
            options = [argument.split('=', 1)[0] for argument in arguments[1:33]
                       if re.fullmatch(r'--[a-zA-Z][a-zA-Z0-9_-]{0,31}|-[a-zA-Z]', argument.split('=', 1)[0])]
            cmdline = ' '.join([executable, *options, *(['[…]'] if arguments[1:] else [])])
        cgroup = None
        if system.NAME == 'Linux':
            try:
                lines = Path(f'/proc/{key[0]}/cgroup').read_text(errors='replace').splitlines()
                cgroup = next((line[3:1027] for line in lines if line.startswith('0::')), None)
            except OSError:
                pass
        matching_process(key)
        summary = summarize_report(report, system.NAME, row.name)
        if row.points:
            summary['trends']['rss_recent'] = summarize_trend(row.points)
        summary['process']['cmdline'] = cmdline
        summary.update(cgroup_v2=cgroup, system_pressure=pressure,
                       cmdline_scope='仅提供可执行文件名和选项名，参数值已隐藏。')
        return _json(summary), key, _diagnostic_sample(report, pressure, cgroup)

    def stop(self, key, force=False, confirmed=False, descendants=False):
        key = _key(key)
        if confirmed is not True or type(force) is not bool or type(descendants) is not bool:
            raise ValueError('结束进程需要明确确认')
        if force and not getattr(system, 'CAN_FORCE_STOP', False):
            raise ValueError('当前平台不支持强制结束')
        with self._lock:
            if self._closed.is_set() or key != self._key:
                raise ValueError('只能结束当前选中的进程身份')
            if self._stopping:
                raise ValueError('正在等待结束请求结果')
            generation = self._generation
            self._stopping = True
            self._message = '正在发送结束请求，尚未确认退出'
        try:
            options = {"force": True} if force else {}
            if descendants:
                options["descendants"] = True
            stop = self._native_process.stop if self._native_process else system.stop_process
            result = stop(key, **options)
            with self._lock:
                if self._current(key, generation):
                    self._message = result.message
            return _json(result)
        except Exception as error:
            with self._lock:
                if self._current(key, generation):
                    self._message = str(error)
            raise
        finally:
            with self._lock:
                self._stopping = False

    def _trace_state(self):
        if self._trace is None:
            return None
        state = self._trace.snapshot()
        result = _json({name: getattr(state, name) for name in
                       ('key', 'active', 'status', 'dropped', 'unparsed', 'finished', 'permission_denied')})
        result['events'] = _json(state.events[-200:])
        return result

    def set_trace_listener(self, callback):
        self._trace_listener = callback

    def _notify_trace(self):
        with self._lock:
            if self._trace is None or self._trace_listener is None: return
            trace = self._trace.snapshot()
            events = trace.events
            key, name = trace.key, self._name
            current = {(event.timestamp, event.tid, event.operation, event.path) for event in events}
            pending = [event for event in events if
                       (event.timestamp, event.tid, event.operation, event.path) not in self._trace_seen]
            self._trace_seen = current
            callback = self._trace_listener
        for event in pending:
            if not event.path or not Path(event.path).is_absolute():
                continue
            write = (event.operation in ('write', 'pwrite64', 'writev', 'pwritev', 'pwritev2')
                     and event.bytes_count is not None and event.bytes_count > 0 and event.success is not False)
            if write or (event.operation in ('unlink', 'unlinkat') and event.success is True):
                callback(event.path, source='ptrace' if system.NAME == 'Linux' else 'etw',
                         writer=(key, name, event.timestamp) if write else None)

    def trace(self, enabled=True, key=None):
        if type(enabled) is not bool:
            raise ValueError('无效的跟踪开关')
        with self._lock:
            if self._closed.is_set() or not self._key:
                raise ValueError('请先选择进程')
            if key is not None and _key(key) != self._key:
                raise ValueError('请重新选择要跟踪的进程')
            if enabled:
                if self._trace is None or not self._trace_requested or self._trace.snapshot().finished:
                    matching_process(self._key)
                    if self._trace is not None:
                        self._trace.close()
                    self._trace = system.FileTrace(self._key)
                    self._trace_seen.clear()
                    self._trace.start()
                    self._trace_requested = True
            elif self._trace is not None:
                self._trace.close()
                self._trace_requested = False
            return self._trace_state()

    def shutdown(self):
        with self._lock:
            self._closed.set()
            self._generation += 1
            if self._block_trace is not None:
                self._block_trace.close()
            if self._trace is not None:
                self._trace.close()
                self._trace = None
        self._fast_wake.set()
        self._deep_wake.set()
        self._icon_wake.set()
        if self._native_process:
            self._native_process.close()

    def block_trace(self, key, enabled, path=None, whole_device=False, pid_devices=False, device_paths=None):
        if system.NAME != 'Linux':
            raise ValueError('块 I/O 追踪仅支持 Linux')
        if type(enabled) is not bool:
            raise ValueError('无效的追踪开关')
        if path is not None and (not isinstance(path, str) or not Path(path).is_absolute() or '\x00' in path):
            raise ValueError('请选择绝对路径的文件')
        if type(whole_device) is not bool or (whole_device and not path):
            raise ValueError('请选择目标设备上的文件')
        if (type(pid_devices) is not bool or (pid_devices and path is not None)
                or (device_paths is not None and (not pid_devices or not isinstance(device_paths, list)
                    or any(not isinstance(item, str) or not Path(item).is_absolute() or '\x00' in item
                           for item in device_paths)))):
            raise ValueError('无效的进程块设备采集范围')
        key = _key(key)
        from ..platforms.linux.block_trace import BlockTrace
        with self._lock:
            if self._closed.is_set() or key != self._key:
                raise ValueError('请重新选择要追踪的进程')
            if enabled and (self._block_trace is None or not self._block_trace.active):
                self._block_trace = BlockTrace(key, path, whole_device, pid_devices, device_paths or ())
                self._block_trace.start()
            elif not enabled and self._block_trace is not None:
                self._block_trace.close()
            return self._block_trace.snapshot() if self._block_trace else None

    def block_trace_export(self, key, device):
        if system.NAME != 'Linux':
            raise ValueError('块 I/O 追踪仅支持 Linux')
        key = _key(key)
        from ..platforms.linux import native_trace
        from ..platforms.linux.block_trace import mqsim_text
        with self._lock:
            capture = self._block_trace
            if key != self._key or capture is None or capture.active:
                raise ValueError('请先完成当前进程的块 I/O 采集')
            if capture.partial:
                raise ValueError('采集不完整，无法导出')
            rows = capture.rows
            origin = rows[0][0] if capture.pid_devices and rows else None
        command = native_trace.command('short_mqsim')
        if command:
            return native_trace.run(command, rows=rows, header=dict(device=device, origin=origin))
        return mqsim_text(rows, device, origin)


class AppService:
    def __init__(self):
        self._lock = threading.RLock()
        self._closed = False
        self._cancel = threading.Event()
        self._generation = 0
        self._apps = ()
        self._busy = False
        self._error = ''
        self._errors = ()
        self._stage = '尚未扫描'
        self._skipped = 0
        self._elapsed = self._started = 0

    def state(self):
        with self._lock:
            return _json({'generation': self._generation, 'busy': self._busy,
                          'count': len(self._apps), 'error': self._error,
                          'errors': list(self._errors[:100]), 'stage': self._stage,
                          'skipped': self._skipped,
                          'elapsed': time.monotonic() - self._started if self._busy else self._elapsed})

    def scan(self, roots=None):
        if roots is not None:
            if not isinstance(roots, (list, tuple)) or not roots or any(not isinstance(root, (str, Path)) for root in roots):
                raise ValueError('无效的应用扫描目录')
            roots = tuple(Path(root) for root in roots)
        with self._lock:
            if self._closed:
                raise ValueError('应用服务已关闭')
            if self._busy:
                raise ValueError('应用扫描正在进行')
            self._generation += 1
            generation = self._generation
            self._cancel = cancel = threading.Event()
            self._apps, self._errors = (), ()
            self._error, self._stage = '', '正在扫描'
            self._skipped, self._elapsed = 0, 0
            self._started, self._busy = time.monotonic(), True

        def current():
            return not self._closed and not cancel.is_set() and generation == self._generation

        def progress(value):
            with self._lock:
                if current():
                    self._stage = str(value.stage)

        def run():
            try:
                result = system.scan_apps(roots, cancel, progress)
                with self._lock:
                    if current():
                        self._apps, self._errors = result.apps, result.errors
                        self._skipped, self._elapsed = result.skipped, result.elapsed
                        self._stage = '已停止' if result.cancelled else '部分结果' if result.errors or result.skipped else '扫描完成'
            except Exception as error:
                with self._lock:
                    if current():
                        self._error, self._stage = str(error), '扫描失败'
                        self._elapsed = time.monotonic() - self._started
            finally:
                with self._lock:
                    if current():
                        self._busy = False

        threading.Thread(target=run, daemon=True, name='desktop-app-scan').start()
        return self.state()

    def rows(self, offset=0, limit=100, query='', source=''):
        offset, limit = _page(offset, limit)
        query = str(query).strip().casefold()
        with self._lock:
            rows = [(index, app) for index, app in enumerate(self._apps)
                    if (not source or app.source == source) and (not query or query in
                        ' '.join((app.name, app.version, app.publisher, str(app.path or ''))).casefold())]
        return {'total': len(rows), 'rows': [{'id': str(index), 'name': app.name,
            'source': app.source, 'version': app.version, 'publisher': app.publisher,
            'drive': app.drive, 'path': str(app.path) if app.path else ''}
            for index, app in rows[offset:offset + limit]]}

    def shutdown(self):
        with self._lock:
            self._closed = True
            self._generation += 1
            self._cancel.set()
            if self._busy:
                self._stage = '已请求停止'
                self._elapsed = time.monotonic() - self._started
            self._busy = False
