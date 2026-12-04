"""Manual resource limits and persisted cgroup v2 rules."""
from collections import deque
import re
import os
import sys
import threading
import time

import psutil

from ..core.processes import matching_process
from ..core.process_analysis import AnalysisHistory, sample_analysis
from .resources import _key, _json, _report_json
from .pressure_guard import PressureGuard


def normalize_limits(cpu_cores=None, memory_bytes=None, hard_memory=False, device=None,
                     read_bps=None, write_bps=None, cpu_weight=None, memory_high=None, memory_max=None):
    if type(hard_memory) is not bool:
        raise ValueError('无效的硬内存上限选项')
    if cpu_cores is not None and (type(cpu_cores) not in (float, int)
            or not .01 <= cpu_cores <= (os.cpu_count() or 1)):
        raise ValueError('CPU 核心当量应在 0.01 和逻辑处理器数之间')
    for value in (memory_bytes, memory_high, memory_max, read_bps, write_bps):
        if value is not None and (type(value) not in (int, float) or not 0 < value <= 2**63 - 1 or int(value) != value):
            raise ValueError('字节数和字节速率必须是有效正整数')
    if cpu_weight is not None and (type(cpu_weight) is not int or not 1 <= cpu_weight <= 10000):
        raise ValueError('CPU 权重必须是 1 到 10000 的整数')
    if memory_bytes is not None and (memory_high is not None or memory_max is not None):
        raise ValueError('请使用一种内存限额格式')
    if memory_high is not None and memory_max is not None and memory_high > memory_max:
        raise ValueError('内存软限额不能超过硬限额')
    if all(value is None for value in (cpu_cores, cpu_weight, memory_bytes, memory_high, memory_max, read_bps, write_bps)):
        raise ValueError('至少填写一个资源限制')
    if device is not None and not isinstance(device, str):
        raise ValueError('无效的块设备')
    if (read_bps is not None or write_bps is not None) and not re.fullmatch(r'[0-9]+:[0-9]+', device or ''):
        raise ValueError('I/O 限制需选择 major:minor 形式的真实块设备')
    return dict(cpu_cores=cpu_cores, cpu_weight=cpu_weight, hard_memory=hard_memory, device=device,
                memory_bytes=int(memory_bytes) if memory_bytes is not None else None,
                memory_high=int(memory_high) if memory_high is not None else None,
                memory_max=int(memory_max) if memory_max is not None else None,
                read_bps=int(read_bps) if read_bps is not None else None,
                write_bps=int(write_bps) if write_bps is not None else None)


def match_rule(row, rules):
    values = {'name': row.name}
    for rule in rules:
        dimension = rule['dimension']
        if dimension not in values:
            try:
                process = matching_process(row.key)
                values[dimension] = process.exe() if dimension == 'exe' else ' '.join(process.cmdline())
            except psutil.Error:
                values[dimension] = ''
        value = values[dimension]
        if (rule['value'] in value if dimension == 'cmdline' else rule['value'] == value):
            return rule
    return None


class ProcessControl:
    def __init__(self, backend=None, protected_pids=(), pressure_config=None):
        if backend is None:
            if sys.platform == 'win32':
                from ..platforms.windows.control import Controller
            else:
                from ..platforms.linux.control import Controller
            backend = Controller()
        self._backend = backend
        self._protected_pids = frozenset((*protected_pids, os.getpid(), 4 if sys.platform == 'win32' else 1))
        self._pressure_guard = (PressureGuard(backend, self._protected_pids, pressure_config)
                                if sys.platform.startswith('linux') else None)
        self._lock = threading.RLock()
        self._closed = threading.Event()
        self._managed, self._histories = {}, {}
        self._previous_io = {}
        self._events = deque(maxlen=200)
        self._worker = threading.Thread(target=self._run, daemon=True, name='resource-limit-effects')
        self._worker.start()

    def state(self):
        with self._lock:
            return _json({'capabilities': {**self._backend.capabilities(), 'logical_cpus': os.cpu_count() or 1},
                          'managed': list(self._managed.values()), 'events': list(self._events),
                          'pressure_guard': self._pressure_guard.state() if self._pressure_guard else None})

    def update_pressure(self, rows, sample):
        with self._lock:
            if self._pressure_guard is not None and not self._closed.is_set():
                self._pressure_guard.update(rows, sample)

    def configure_pressure(self, config):
        with self._lock:
            if self._pressure_guard is None:
                raise ValueError('压力护栏仅支持 Linux')
            self._pressure_guard.configure(config)

    def restore_pressure(self):
        with self._lock:
            if self._pressure_guard is None:
                raise ValueError('压力护栏仅支持 Linux')
            self._pressure_guard.restore(manual=True)

    def apply(self, key, confirmed=False, **limits):
        key = _key(key)
        if confirmed is not True:
            raise ValueError('应用资源限制需要明确确认')
        if key[0] in self._protected_pids:
            raise ValueError('不限制本应用自身或系统基础进程')
        limits = normalize_limits(**limits)
        if any(limits[name] is not None for name in ('cpu_weight', 'memory_high', 'memory_max')):
            if self._backend.capabilities().get('platform') != 'Linux':
                raise ValueError('这些限额仅支持 Linux cgroup v2')
        self._apply(key, limits)
        return self.state()

    def _apply(self, key, limits, rule=None):
        with self._lock:
            if self._closed.is_set(): raise ValueError('管控服务已关闭')
            matching_process(key)
            if self._pressure_guard is not None:
                self._pressure_guard.restore_for(key)
            backend_limits = {name: value for name, value in limits.items()
                              if name not in ('cpu_weight', 'memory_high', 'memory_max') or value is not None}
            native = self._backend.apply(key, **backend_limits)
            stamp = time.time()
            previous = self._managed.get(key)
            self._managed[key] = {'key': key, 'active': True, 'limits': limits, 'native': native,
                                  'applied_at': stamp, 'cleared_at': None, 'error': '', 'rule': rule,
                                  'report': previous['report'] if previous else None,
                                  'report_time_offset': previous.get('report_time_offset') if previous else None,
                                  'controlled_memory': previous['controlled_memory'] if previous else []}
            self._managed[key]['controlled_io'] = previous.get('controlled_io', {}) if previous else {}
            self._histories.setdefault(key, AnalysisHistory())
            self._events.append({'key': key, 'action': 'modify' if previous and previous['active'] else 'apply',
                                 'timestamp': stamp, 'limits': limits, 'rule': rule})

    def apply_rules(self, rows, rules):
        with self._lock:
            if self._closed.is_set() or (not rules and not any(item['rule'] for item in self._managed.values())):
                return
            capabilities = self._backend.capabilities()
            if capabilities.get('platform') != 'Linux':
                return
            ranked = sorted(reversed(rules), key=lambda rule: (
                ('cmdline', 'name', 'exe').index(rule['dimension']), rule['updated_at']), reverse=True)
            active = {row.key for row in rows}
            for key in self._managed.keys() - active:
                if self._managed[key]['rule'] is not None:
                    try:
                        self._backend.retire(key)
                    except OSError:
                        continue
                    del self._managed[key], self._histories[key]
                    self._previous_io.pop(key, None)
            for row in rows:
                previous = self._managed.get(row.key)
                if (previous and previous['rule'] is None) or row.key[0] in self._protected_pids:
                    continue
                try:
                    rule = match_rule(row, ranked)
                    if rule is None:
                        if previous and previous['active']:
                            self._clear(row.key, previous['rule'])
                        continue
                    match = {field: rule[field] for field in ('id', 'name', 'dimension', 'updated_at')}
                    if (previous and previous['active'] and previous['rule'] == match
                            and self._backend.is_attached(row.key)):
                        continue
                    self._apply(row.key, rule['limits'], match)
                except (psutil.Error, OSError, ValueError):
                    # The process may exit or be outside the delegated subtree.
                    continue

    def clear(self, key, confirmed=False):
        key = _key(key)
        if confirmed is not True: raise ValueError('解除资源限制需要明确确认')
        self._clear(key)
        return self.state()

    def _clear(self, key, rule=None):
        with self._lock:
            if self._closed.is_set(): raise ValueError('管控服务已关闭')
            if key not in self._managed: raise ValueError('该进程没有本应用管理的限制')
            if self._pressure_guard is not None:
                self._pressure_guard.restore_for(key)
            self._backend.clear(key)
            stamp = time.time()
            self._managed[key].update(active=False, cleared_at=stamp, error='', rule=rule)
            self._events.append({'key': key, 'action': 'clear', 'timestamp': stamp, 'rule': rule})

    def _run(self):
        while not self._closed.wait(1):
            with self._lock: keys = tuple(self._managed)
            for key in keys:
                try:
                    sample = sample_analysis(key)
                    with self._lock:
                        if self._closed.is_set(): return
                        entry = self._managed.get(key)
                        if entry is None: continue
                        entry['report'] = _report_json(self._histories[key].add(sample))
                        entry['report_time_offset'] = time.time() - sample.captured_at
                        reading = self._backend.memory_usage(key)
                        entry['controlled_memory'] = (entry['controlled_memory'] + [[time.time(), reading]])[-120:]
                        if self._backend.capabilities().get('io'):
                            counters, stamp = self._backend.io_usage(key), time.time()
                            before = self._previous_io.get(key)
                            device = counters['device']
                            if entry['controlled_io'].get('device') != device:
                                entry['controlled_io'] = {'device': device, 'read_bps': [], 'write_bps': []}
                                before = None
                            for field, curve in (('read_bytes', 'read_bps'), ('write_bytes', 'write_bps')):
                                value = None
                                if before and before[0] < stamp and before[1]['device'] == device:
                                    old, new = before[1][field], counters[field]
                                    if old is not None and new is not None and new >= old: value = (new - old) / (stamp - before[0])
                                entry['controlled_io'][curve] = (entry['controlled_io'].get(curve, []) + [[stamp, value]])[-120:]
                            self._previous_io[key] = stamp, counters
                        entry['error'] = ''
                except (psutil.Error, OSError, ValueError) as error:
                    with self._lock:
                        if key in self._managed: self._managed[key]['error'] = str(error)

    def shutdown(self):
        self._closed.set()
        with self._lock:
            try:
                if self._pressure_guard is not None:
                    self._pressure_guard.restore('ReDesk 正在关闭')
            finally:
                self._backend.shutdown()
