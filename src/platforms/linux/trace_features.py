"""Bounded preview of issued block requests without retaining the full trace."""
from collections import Counter
from heapq import heappop, heappush
from itertools import zip_longest
from random import Random


class TraceFeatures:
    def __init__(self):
        self._origin = None
        self._reads = 0
        self._writes = 0
        self._sizes = [0, 0, 0, 0]
        self._lba = []
        self._random = Random(0)

    def add(self, stamp, device, sector, sectors, read):
        if self._origin is None:
            self._origin = stamp
        self._reads += int(read)
        self._writes += int(not read)
        size = sectors * 512
        bucket = 0 if size <= 4096 else 1 if size <= 16384 else 2 if size < 65536 else 3
        self._sizes[bucket] += 1
        if len(self._lba) < 128:
            index = len(self._lba)
        else:
            index = self._random.randrange(self._reads + self._writes)
            if index >= 128:
                return
        point = dict(seconds=max(0, stamp-self._origin)/10**9,
                     device=device, sector=str(sector), read=read)
        if index == len(self._lba):
            self._lba.append(point)
        else:
            self._lba[index] = point

    def snapshot(self):
        return dict(reads=self._reads, writes=self._writes, sizes=list(self._sizes),
                    lba=list(self._lba))


QUEUE_TRACE_FILTER = ('-a', 'queue', '-a', 'issue', '-a', 'complete', '-a', 'requeue')
_WINDOW_NS = 10**9
_MAX_WINDOWS = 120
_MAX_PENDING = 32_768
_REORDER_NS = 250_000_000


class _DepthSeries:
    def __init__(self, origin):
        self.origin = origin
        self.last = origin
        self.width = _WINDOW_NS
        self.buckets = []
        self.pending = Counter()
        self.depth = 0
        self.matched = 0
        self.overflow = 0

    def _advance(self, stamp):
        while (stamp - self.origin) // self.width >= _MAX_WINDOWS:
            self.buckets = [
                (left_area + right_area, max(left_peak, right_peak))
                for (left_area, left_peak), (right_area, right_peak) in
                zip_longest(self.buckets[::2], self.buckets[1::2], fillvalue=(0, 0))
            ]
            self.width *= 2
        index = (stamp - self.origin) // self.width
        self.buckets.extend([(0, 0)] * (index + 1 - len(self.buckets)))
        while self.last < stamp:
            bucket = (self.last - self.origin) // self.width
            end = min(stamp, self.origin + (bucket + 1) * self.width)
            area, peak = self.buckets[bucket]
            self.buckets[bucket] = (area + self.depth * (end - self.last), max(peak, self.depth))
            self.last = end

    def change(self, stamp, request, stage):
        self._advance(stamp)
        if stage in ('D', 'I', 'Q'):
            if self.depth >= _MAX_PENDING:
                self.overflow += 1
                return
            self.pending[request] += 1
            self.depth += 1
        elif request in self.pending:
            self.pending[request] -= 1
            if self.pending[request] == 0:
                del self.pending[request]
            self.depth -= 1
            self.matched += stage == 'C'

    def snapshot(self, stamp):
        self._advance(stamp)
        duration = stamp - self.origin
        if not duration or not self.matched:
            return None
        windows = [
            dict(seconds=index*self.width/10**9,
                 avg_qd=area/min(self.width, duration-index*self.width), max_qd=peak)
            for index, (area, peak) in enumerate(self.buckets) if index*self.width < duration
        ]
        return dict(window_seconds=self.width/10**9, avg_qd=sum(area for area, _ in self.buckets)/duration,
                    max_qd=max(point['max_qd'] for point in windows), matched=self.matched,
                    unmatched_starts=self.depth+self.overflow, windows=windows)


class _DeviceDepth:
    def __init__(self, origin):
        self.origin = self.last = origin
        self.starts = {}
        self.completions = 0

    def add(self, stamp, stage, request):
        self.last = stamp
        if stage in ('D', 'I', 'Q'):
            if stage not in self.starts:
                self.starts[stage] = _DepthSeries(self.origin)
            self.starts[stage].change(stamp, request, stage)
        elif stage == 'C':
            self.completions += 1
            for series in self.starts.values():
                series.change(stamp, request, stage)
        elif 'D' in self.starts:  # A requeued request is no longer in the driver.
            self.starts['D'].change(stamp, request, stage)

    def snapshot(self, late):
        for basis in ('D', 'I', 'Q'):
            if basis in self.starts:
                result = self.starts[basis].snapshot(self.last)
                if result is not None:
                    return dict(**result, basis=basis, late_events=late,
                                unmatched_completions=self.completions-result['matched'])
                if basis == 'D':
                    break
        return None


class QueueDepth:
    """Estimate device depth from matching sectors, request lengths and directions."""
    def __init__(self):
        self._pending = []
        self._sequence = 0
        self._latest = 0
        self._devices = {}
        self._late = Counter()

    def add(self, stamp, device, stage, sector, sectors, read):
        self._sequence += 1
        self._latest = max(self._latest, stamp)
        heappush(self._pending, (stamp, self._sequence, device, stage, (sector, sectors, read)))
        self._drain(self._latest - _REORDER_NS)

    def _drain(self, cutoff):
        while self._pending and (self._pending[0][0] <= cutoff or len(self._pending) > _MAX_PENDING):
            stamp, _, device, stage, request = heappop(self._pending)
            series = self._devices.get(device)
            if series is None:
                series = self._devices[device] = _DeviceDepth(stamp)
            if stamp < series.last:
                self._late[device] += 1
            else:
                series.add(stamp, stage, request)

    def snapshot(self, finished=False):
        if finished:
            self._drain(self._latest)
        return {device: result for device, depth in self._devices.items()
                if (result := depth.snapshot(self._late[device])) is not None}
