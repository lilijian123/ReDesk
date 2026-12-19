"""Opt-in memory pressure policy over the existing cgroup delegation."""
from collections import deque
import time

import psutil


def guard_config(enabled=False, threshold=10, low_priority=None, allowlist=None, mode="shadow"):
    if mode not in ("live", "shadow"):
        raise ValueError("无效的护栏模式")
    if type(enabled) is not bool or type(threshold) not in (int, float) or not .1 <= threshold <= 100:
        raise ValueError('内存 PSI 阈值必须在 0.1% 到 100% 之间')
    lists = []
    for values in (low_priority, allowlist):
        values = [] if values is None else values
        if not isinstance(values, list) or any(not isinstance(value, str) or not value.strip() for value in values):
            raise ValueError('请输入有效的进程名称')
        lists.append(list(dict.fromkeys(value.strip().casefold() for value in values)))
    return dict(enabled=enabled, mode=mode, threshold=threshold, low_priority=lists[0], allowlist=lists[1])


def stored_guard_config(values):
    if not isinstance(values, dict):
        raise ValueError('无效的护栏配置')
    # Only an explicitly enabled legacy rule continues enforcing real limits.
    return guard_config(**{'mode': 'live' if values.get('enabled') else 'shadow', **values})


class PressureGuard:
    def __init__(self, backend, protected_pids, config=None):
        self._backend = backend
        self._protected_pids = protected_pids
        self._config = stored_guard_config(config) if config is not None else guard_config()
        self._active = None
        self._lease = None
        self._restore_reason = None
        self._events = deque(maxlen=20)
        self._samples = deque(maxlen=120)
        self._paused = False
        self._recovered = 0
        self._message = ''

    def state(self):
        shadow = self._active and self._active['mode'] == 'shadow'
        return dict(config=self._config, active=None if shadow else self._active,
                    shadow_active=self._active if shadow else None, samples=list(self._samples), paused=self._paused,
                    events=list(reversed(self._events)), message=self._message)

    def configure(self, config):
        if config != self._config:
            self.restore('护栏策略已更新' if config['enabled'] else '护栏已关闭')
            self._recovered = 0
            self._message = ''
        if not config['enabled']:
            self._paused = False
        self._config = config

    def restore(self, reason='手动恢复', manual=False):
        if manual:
            self._paused = True
            self._recovered = 0
        if self._active:
            self._restore_reason = reason
            try:
                note = '' if self._active['mode'] == 'shadow' else self._backend.pressure_restore(self._lease)
            except (OSError, ValueError) as error:
                self._message = '恢复未完成：' + str(error)
                raise
            now = time.time()
            self._events.append({**self._active, 'action': 'restore', 'timestamp': now, 'reason': note or reason,
                                 'duration_seconds': max(0, now-self._active['timestamp'])})
            self._active = self._lease = self._restore_reason = None
            self._message = note or reason

    def restore_for(self, key):
        if self._active and self._active['key'] == key:
            self.restore('进程限额已由用户或持久化规则接管', manual=True)

    def update(self, rows, sample):
        config = self._config
        memory = sample.get('memory') if sample else None
        pressure = memory['some'] if memory else None
        self._samples.append(((sample or {}).get('sampled_at') or time.time(), pressure))
        allowlist = frozenset(config['allowlist'])
        ranked = {name: rank for rank, name in enumerate(config['low_priority'])}
        try:
            if self._restore_reason is not None:
                self.restore(self._restore_reason)
                return
            if not config['enabled'] or pressure is None:
                self._recovered = 0
                self.restore('护栏已关闭' if not config['enabled'] else '内存 PSI 不可用')
                return
            if pressure <= config['threshold'] / 2:
                self._recovered += 1
                if self._recovered >= 5:
                    self._paused = False
                    self.restore('内存压力已恢复')
            else:
                self._recovered = 0
            if self._active:
                active = self._active
                name = active['name'].casefold()
                try:
                    allowed = (not self._paused and name in ranked and
                               self._backend.pressure_allowed(active['key'], active['name'],
                                   self._protected_pids, allowlist, self._lease))
                except (OSError, ValueError, psutil.Error):
                    allowed = False
                if not allowed:
                    self.restore('目标已离开、进入白名单或不再符合护栏策略')
                return
        except (OSError, ValueError):
            return  # Keep the lease visible so a subsequent refresh can retry restoration.
        if self._paused or pressure < config['threshold'] or not ranked:
            return
        capabilities = self._backend.capabilities()
        if not capabilities['memory']:
            self._message = capabilities['reason']
            return
        candidates = (row for row in rows if row.name.casefold() in ranked
                      and row.name.casefold() not in allowlist and row.key[0] not in self._protected_pids
                      and (row.rss or 0) >= 64 * 1024**2)
        self._message = '未发现符合护栏条件且可继续收紧的进程'
        for row in sorted(candidates, key=lambda row: (ranked[row.name.casefold()], -row.rss)):
            try:
                if not self._backend.pressure_allowed(row.key, row.name, self._protected_pids, allowlist):
                    continue
                if config['mode'] == 'shadow':
                    lease = self._backend.pressure_preview(row.key, row.rss)
                else:
                    lease = self._backend.pressure_apply(row.key, row.rss)
                if lease is None:
                    continue
            except (OSError, ValueError, psutil.Error) as error:
                self._message = '无法保护 ' + row.name + '：' + str(error)
                continue
            self._active = dict(key=row.key, name=row.name, kind=lease['kind'], mode=config['mode'],
                                threshold=config['threshold'], trigger_some=pressure,
                                high_bytes=lease['high_bytes'], timestamp=time.time())
            self._lease = lease
            self._message = ''
            self._events.append({**self._active, 'action': 'apply', 'reason': '内存 PSI 已达到阈值'})
            break
