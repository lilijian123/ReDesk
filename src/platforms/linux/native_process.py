"""Consume compact Rust snapshot data and adapt process details for desktop services."""
import os
import time

from ...core.memory import MemorySnapshot, ProcessReading, ProcessSample
from ...core.process_analysis import AnalysisSample, MemoryMapping, OpenFile, ThreadUsage
from ...core.processes import ProcessDetails, StopResult
from .identity import _clock
from .native_monitor import Worker


class NativeProcessMonitor:
    def __init__(self, host=None):
        # Basic/deep/stop remain isolated, and never start a list sampler.
        self._list = host or Worker('process')
        self.compact = False
        self._basic = Worker('process')
        self._deep = Worker('process')
        self._control = Worker('process')
        self._epoch = _clock()[0]
        self._sample_at = None

    @staticmethod
    def _reading(row):
        if row is None:
            return None
        return ProcessReading(tuple(row['key']), row['name'], row['rss'], row['delta'],
                              row['seconds'], tuple(map(tuple, row['points'] or ())),
                              tuple(row['parent_key']) if row['parent_key'] else None)

    def sample(self, history, selected=None, controls=False):
        data = self._list.call('sample', {'epoch': self._epoch, 'compact': True,
                                         'key': selected, 'controls': controls})
        sampled = data['sample_at']
        if sampled == self._sample_at:
            return None
        self._sample_at = sampled
        self.compact = 'samples' not in data
        if self.compact:
            row = self._reading(data.get('selected'))
            processes = (row,) if row else ()
            count = data['process_count']
            control_rows = (tuple(ProcessReading(tuple(item['key']), item['name'], item['rss'],
                                                None, 0, ()) for item in data['controls'])
                            if controls else None)
        else:
            # An older standalone worker still provides raw samples.
            processes = tuple(history.update([ProcessSample(**row) for row in data['samples']], sampled))
            count, control_rows = len(processes), processes
        return (MemorySnapshot(data['total'], data['available'], data['percent'],
                               processes, data['timestamp'], data['unreadable']),
                data['pressure'], count, control_rows)

    def rows(self, **request):
        return self._list.call('rows', request)

    def lookup(self, key):
        return self._reading(self._list.call('lookup', {'key': key}))

    def active(self, keys):
        return tuple(map(tuple, self._list.call('active', {'keys': keys})))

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
