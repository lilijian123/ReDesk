"""Bounded directory growth evidence and local history."""
from collections import deque
from heapq import nlargest
import json
import os
from pathlib import Path
import secrets
import tempfile
import time

import psutil

from ..platforms import system


WINDOW_SECONDS = 60
THRESHOLD_BYTES = 500 * 1024**2
_TEMP = Path(tempfile.gettempdir())


def temporary_candidate(record, classified):
    if classified is not None:
        return classified.risk != 'high' and classified.category in ('system', 'apps', 'browser', 'dev', 'build')
    return record.path.is_relative_to(_TEMP) and record.path.suffix.casefold() in ('.tmp', '.temp', '.part')


class DirectoryGrowth:
    def __init__(self, file, worker=None):
        self.file = file
        self._worker = worker
        self.events = []
        self.error = ''
        self.anchors = {}
        self.changes = {}
        self.io_samples = deque(maxlen=32)
        self._previous_io = None
        try:
            raw = json.loads(file.read_text(encoding='utf-8'))
            if not isinstance(raw, list) or not all(isinstance(item, dict) and
                    isinstance(item.get('id'), str) and isinstance(item.get('root_id'), str) and
                    isinstance(item.get('files'), list) and isinstance(item.get('suspects'), list)
                    and all(isinstance(file, dict) and {'path', 'identity', 'can_recycle'} <= file.keys()
                            for file in item['files']) for item in raw):
                raise ValueError('无效的空间突增账本')
            self.events = raw[:50]
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            self.error = '未能读取空间突增账本。'

    def sample_io(self, stamp, force=False):
        if system.NAME != 'Linux':
            return
        previous = self._previous_io
        if not force and previous and stamp - previous[0] < 5:
            return
        previous_wall = previous[1] if previous else None
        previous_counters = previous[2] if previous else {}
        current, deltas = {}, {}
        if self._worker is not None:
            from ..platforms.linux.identity import _clock
            epoch, frequency = _clock()
            try:
                samples = self._worker.call('io', dict(epoch=epoch, frequency=frequency))
            except (OSError, ValueError):
                samples = None
        else:
            samples = None
        if samples is None:
            samples = self._python_io()
        for pid, created, written, name in samples:
            key = pid, created
            current[key] = written
            baseline = previous_counters.get(key)
            if baseline is None and previous_wall is not None and created >= previous_wall:
                baseline = 0
            if baseline is not None and written > baseline:
                try:
                    deltas[key] = name() if callable(name) else name, written - baseline
                except (OSError, ValueError, psutil.Error):
                    continue
        self._previous_io = stamp, time.time(), current
        self.io_samples.append((stamp, deltas))

    @staticmethod
    def _python_io():
        for process in psutil.process_iter():
            try:
                created = system.process_created(process)
                written = process.io_counters().write_bytes
                if written >= 0:
                    yield process.pid, created, written, process.name
            except (OSError, ValueError, psutil.Error):
                continue

    def stop_sampling(self):
        self._previous_io = None
        self.io_samples.clear()

    def quiet(self, id, monotonic):
        if self._worker is not None:
            try:
                self._worker.call('quiet', dict(id=id, now=monotonic, timestamp=time.time()))
                return
            except (OSError, ValueError):
                self._worker = None
        anchor = self.anchors.get(id)
        if anchor is not None:
            self.anchors[id] = monotonic, time.time(), anchor[2]

    def forget(self, id):
        if self._worker is not None:
            try:
                self._worker.call('forget', dict(id=id))
            except (OSError, ValueError):
                self._worker = None
        self.anchors.pop(id, None)
        self.changes.pop(id, None)

    def observe(self, id, previous, current, total, monotonic, classification, patch=None):
        if self._worker is not None:
            try:
                result = self._worker.call('observe', dict(
                    id=id, now=monotonic, timestamp=current.timestamp, total=total,
                    removed=[os.fsencode(p).hex() for p in patch['removed']] if patch else None,
                    complete=current.complete, files=[
                        [os.fsencode(path).hex(), [record.device, record.inode, record.size]]
                        for path, record in (patch['files'] if patch else current.files).items()
                    ] if current.complete else [],
                ))
            except (OSError, ValueError):
                self._worker = None
            else:
                if result is None:
                    return None
                files = []
                for path, gain, added in result['files']:
                    relative = os.fsdecode(bytes.fromhex(path))
                    record = current.files[relative]
                    files.append(dict(path=str(record.path), size_bytes=record.size, growth_bytes=gain,
                                      change='new' if added else 'expanded',
                                      can_recycle=temporary_candidate(record, classification.get(relative)),
                                      identity=[record.device, record.inode, record.size, record.modified_ns, record.ctime_ns]))
                result.update(id=secrets.token_hex(12), root_id=id, path=str(current.root),
                              ended_at=current.timestamp, duration_seconds=monotonic-result['_start'], files=files)
                return result
        if not current.complete:
            self.forget(id)
            return None
        anchor = self.anchors.get(id)
        self.anchors[id] = monotonic, current.timestamp, total
        if anchor is None or previous is None:
            return None
        start, start_wall, before = anchor
        window = self.changes.setdefault(id, deque())
        cutoff = monotonic - WINDOW_SECONDS
        while window and window[0][0] < cutoff:
            window.popleft()
        if start < cutoff:
            return None
        delta = total - before
        if delta:
            recent = []
            if delta > 0:
                def increases():
                    for relative, record in current.files.items():
                        old = previous.files.get(relative)
                        before_size = old.size if old else 0
                        increase = record.size - before_size
                        if increase > 0:
                            yield relative, record.device, record.inode, increase, before_size, old is None
                recent = nlargest(16, increases(), key=lambda item: item[3])
            window.append((start, start_wall, delta, recent))
        growth = minimum = drop = 0
        for index, part in enumerate(window, start=1):
            growth += part[2]
            if growth < minimum:
                minimum, drop = growth, index
        for _ in range(drop):
            window.popleft()
        growth -= minimum
        if growth < THRESHOLD_BYTES:
            return None

        leaders = {}
        for _, _, _, recent in window:
            for relative, device, inode, _, before_size, added in recent:
                active = current.files.get(relative)
                if active is None or (active.device, active.inode) != (device, inode):
                    continue
                leaders.setdefault(relative, (before_size, added))
        files = []
        for relative in nlargest(8, leaders, key=lambda name: current.files[name].size - leaders[name][0]):
            record = current.files[relative]
            before_size, added = leaders[relative]
            gain = record.size - before_size
            if gain <= 0:
                continue
            files.append(dict(path=str(record.path), size_bytes=record.size, growth_bytes=gain,
                              change='new' if added else 'expanded',
                              can_recycle=temporary_candidate(record, classification.get(relative)),
                              identity=[record.device, record.inode, record.size, record.modified_ns, record.ctime_ns]))
        first, wall, _, _ = window[0]
        window.clear()
        return dict(id=secrets.token_hex(12), root_id=id, path=str(current.root),
                    started_at=wall, ended_at=current.timestamp, duration_seconds=monotonic-first,
                    growth_bytes=growth, files=files, _start=first, _end=monotonic)

    def record(self, event, traced):
        start, end = event.pop('_start'), event.pop('_end')
        suspects = {}
        for stamp, deltas in self.io_samples:
            if start < stamp <= end:
                for key, (name, size) in deltas.items():
                    entry = suspects.setdefault(key, dict(key=list(key), name=name, write_bytes=0, path_count=0))
                    entry['write_bytes'] += size
        paths = {Path(item['path']) for item in event['files']}
        for (key, path), (observed, name, _) in traced.items():
            if start <= observed <= end and path in paths:
                entry = suspects.setdefault(key, dict(key=list(key), name=name, write_bytes=None, path_count=0))
                entry['path_count'] += 1
        event['suspects'] = [
            {**item, 'evidence': 'trace' if item['path_count'] else 'io'} for item in
            nlargest(5, suspects.values(), key=lambda item: (item['path_count'], item['write_bytes'] or 0))
        ]
        self.events = [event, *self.events[:49]]
        try:
            temporary = self.file.with_suffix('.tmp')
            temporary.write_text(json.dumps(self.events, ensure_ascii=False), encoding='utf-8')
            os.replace(temporary, self.file)
            self.error = ''
        except OSError:
            self.error = '空间突增记录暂未写入本机。'

    def public(self):
        return [{**event, 'files': [{key: value for key, value in item.items() if key != 'identity'}
                                    for item in event['files']]} for event in self.events]
