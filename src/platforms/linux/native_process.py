"""Adapt native procfs samples to existing Python history and detail models."""
import os
import time

from ...core.memory import MemorySnapshot, ProcessSample
from ...core.process_analysis import AnalysisSample, MemoryMapping, OpenFile, ThreadUsage
from ...core.processes import ProcessDetails, StopResult
from .identity import _clock
from .native_monitor import Worker


class NativeProcessMonitor:
    def __init__(self):
        self._list = Worker('process')
        self._basic = Worker('process')
        self._deep = Worker('process')
        self._control = Worker('process')
        self._epoch = _clock()[0]
        self._sample_at = None

    def sample(self, history):
        data = self._list.call('sample', {'epoch': self._epoch})
        sampled = data['sample_at']
        if sampled == self._sample_at:
            return None
        self._sample_at = sampled
        processes = history.update([ProcessSample(**row) for row in data['samples']], sampled)
        return (MemorySnapshot(data['total'], data['available'], data['percent'],
                               tuple(processes), data['timestamp'], data['unreadable']),
                data['pressure'])

    def replay(self):
        return self._list.call('replay')

    def note_growth(self, event):
        self._list.call('replay_growth', {key: event[key] for key in
                        ('id', 'path', 'ended_at', 'ended_mono', 'growth_bytes', 'suspects')})

    def basic(self, key):
        data = self._basic.call('basic', {'epoch': self._epoch, 'key': key})
        captured = time.monotonic()
        return (AnalysisSample(key, captured, data['metrics'], errors=tuple(data['errors']),
                               counter_at=data['counter_at'], status=data['status']),
                ProcessDetails(key, captured_at=captured, **data['details']))

    def deep(self, key):
        data = self._deep.call('deep', {'epoch': self._epoch, 'key': key})
        return AnalysisSample(key, time.monotonic(), data['metrics'],
                              tuple(ThreadUsage(**row) for row in data['threads']),
                              tuple(OpenFile(**row) for row in data['open_files']),
                              tuple(MemoryMapping(**row) for row in data['mappings']),
                              data['deep_at'], tuple(data['errors']), thread_at=data['thread_at'])

    def identity(self, key):
        self._control.call('identity', {'epoch': self._epoch, 'key': key})

    def stop(self, key, *, force=False, descendants=False):
        data = self._control.call('stop', {'epoch': self._epoch, 'key': key, 'owner': os.getpid(),
                                           'force': force, 'descendants': descendants})
        return StopResult(key, data['exited'], data['message'])

    def close(self):
        for worker in (self._list, self._basic, self._deep, self._control):
            worker.close()
