"""Python trace fallback and compatibility path for existing SQLite export checkpoints."""
from collections import Counter
from contextlib import closing
from heapq import heappop, heappush
import os
from pathlib import Path
import sqlite3
import struct
from uuid import uuid4

from ...core.files import validate_cleanup_path
from .trace_features import QueueDepth


_MAGIC = 0x65617407
_STRUCT = 'IIQQIIIIIHH'
_BLOCK = 1024 * 1024
_DEPTH_STAGES = {1: 'Q', 6: 'R', 7: 'D', 8: 'C', 12: 'I'}
FIO_FILE_BYTES = 1024**3
FIO_RUNTIME_SECONDS = 30


class NativeRecords:
    def __init__(self, offset=0, pid=None, on_depth=None):
        self.offset = offset
        self.pending = b''
        self.header = None
        self.pid = pid
        self.cutoff = 0
        self.on_depth = on_depth

    def feed(self, chunk):
        data = self.pending + chunk
        if self.header is None and len(data) >= 4:
            if int.from_bytes(data[:4], 'little') == _MAGIC:
                self.header = struct.Struct('<' + _STRUCT)
            elif int.from_bytes(data[:4], 'big') == _MAGIC:
                self.header = struct.Struct('>' + _STRUCT)
            else:
                raise ValueError('无法识别 blktrace 原始记录版本')
        cursor = 0
        while self.header and len(data) - cursor >= self.header.size:
            magic, _, stamp, sector, size, action, pid, device, _, _, payload = self.header.unpack_from(data, cursor)
            if magic != _MAGIC:
                raise ValueError('blktrace 原始记录边界损坏')
            length = self.header.size + payload
            if len(data) - cursor < length:
                break
            cursor += length
            self.offset += length
            # BLK_TA_ISSUE (7), with BLK_TC_READ or BLK_TC_WRITE in the upper bits.
            direction = (action >> 16) & 3
            if action & (1 << 29) or direction not in (1, 2) or not size or size % 512:
                continue
            code = action & 0xff
            if self.on_depth is not None and code in _DEPTH_STAGES:
                self.on_depth(stamp, device, _DEPTH_STAGES[code], sector, size // 512, direction == 1)
            if code == 7 and (self.pid is None or (self.pid == pid and stamp <= self.cutoff)):
                yield self.offset, stamp, device, sector, size, direction == 1
        self.pending = data[cursor:]


def extract_fio_profile(raw, device, pid=None, cutoff=0, measured_depth=None):
    """Estimate one device workload, comparing consecutive dispatches in issue-time order."""
    depth = QueueDepth() if measured_depth is None else None

    def on_depth(stamp, number, stage, sector, sectors, read):
        if number == device:
            depth.add(stamp, number, stage, sector, sectors, read)

    decoder = NativeRecords(pid=pid, on_depth=on_depth if depth is not None else None)
    decoder.cutoff = cutoff
    sizes = Counter()
    pending = []
    reads = writes = sequential = pairs = late = 0
    last_stamp = previous_end = None
    latest = 0

    def drain(watermark):
        nonlocal last_stamp, previous_end, sequential, pairs, late
        while pending and (pending[0][0] <= watermark or len(pending) > 32_768):
            stamp, _, sector, size = heappop(pending)
            if last_stamp is not None and stamp < last_stamp:
                late += 1
                previous_end = None
                continue
            if previous_end is not None:
                pairs += 1
                sequential += sector == previous_end
            last_stamp, previous_end = stamp, sector + size // 512

    with raw.open('rb') as source:
        while chunk := source.read(_BLOCK):
            for offset, stamp, number, sector, size, read in decoder.feed(chunk):
                if number != device:
                    continue
                sizes[size] += 1
                reads += read
                writes += not read
                latest = max(latest, stamp)
                heappush(pending, (stamp, offset, sector, size))
                drain(latest - 250_000_000)
    if decoder.pending:
        raise ValueError('blktrace 文件末尾存在不完整记录')
    drain(latest)
    requests = reads + writes
    if not requests:
        raise ValueError('所选设备没有可用于 fio 的读写请求')
    if depth is not None:
        measured_depth = depth.snapshot(finished=True).get(device)
    average = measured_depth['avg_qd'] if measured_depth else None
    sequential_percent = sequential / pairs * 100 if pairs else None

    # Round to 4 KiB alignment and keep the most common sizes for the generated job.
    aligned = Counter()
    for size, count in sizes.items():
        aligned[min((size + 4095) // 4096 * 4096, 1024**2)] += count
    typical = aligned.most_common(6)
    total = sum(count for _, count in typical)
    shares = [count * 100 // total for _, count in typical]
    remainder = 100 - sum(shares)
    for index in sorted(range(len(typical)), key=lambda i: -(typical[i][1] * 100 % total))[:remainder]:
        shares[index] += 1

    mix = round(reads / requests * 100)
    return dict(requests=requests, read_percent=reads / requests * 100,
                rwmixread=max(1, min(99, mix)) if reads and writes else mix,
                rw='randrw' if reads and writes else 'randread' if reads else 'randwrite',
                sequential_percent=sequential_percent, percentage_random=round(100 - (sequential_percent or 0)),
                compared_pairs=pairs, late_requests=late,
                block_sizes=[dict(bytes=size, requests=count) for size, count in sizes.most_common(6)],
                fio_block_sizes=[dict(bytes=size, percent=share)
                                 for (size, _), share in zip(typical, shares) if share],
                avg_iodepth=average, depth_basis=measured_depth['basis'] if measured_depth else None,
                iodepth=max(1, min(128, round(average))) if average is not None else 1,
                size_bytes=FIO_FILE_BYTES, runtime_seconds=FIO_RUNTIME_SECONDS)


def fio_directory(directory):
    if (not isinstance(directory, str) or not Path(directory).is_absolute() or
            directory != directory.strip() or any(char in directory for char in '\r\n\0:;$#\\')):
        raise ValueError('测试目录需为绝对路径，不能包含 fio 配置分隔符')
    target = validate_cleanup_path(directory)
    if not target.is_dir() or not os.access(target, os.W_OK | os.X_OK):
        raise ValueError('请选择可写的测试文件目录')
    return target


def render_fio(profile, directory):
    target = fio_directory(directory)
    split = ':'.join(f"{item['bytes']}/{item['percent']}" for item in profile['fio_block_sizes'])
    fields = ['[global]', 'ioengine=libaio', 'direct=1', 'numjobs=1', f'directory={target}',
              'filename_format=redesk-fio-' + uuid4().hex + '.$jobnum.$filenum',
              f"rw={profile['rw']}", f"percentage_random={profile['percentage_random']}",
              f'bssplit={split}', f"iodepth={profile['iodepth']}", f"size={profile['size_bytes']}",
              f"runtime={profile['runtime_seconds']}", 'time_based=1', 'unlink=1', 'group_reporting=1']
    if profile['rw'] == 'randrw':
        fields.append(f"rwmixread={profile['rwmixread']}")
    return '\n'.join([*fields, '', '[redesk-workload]', ''])


def ingest_export(database, source, total, progress, pid=None, cutoff=0):
    database.executescript("""
        CREATE TABLE IF NOT EXISTS requests (
            device INTEGER, stamp INTEGER, offset INTEGER, sector INTEGER, sectors INTEGER, read INTEGER,
            PRIMARY KEY (device, stamp, offset)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS checkpoint (offset INTEGER, rows INTEGER);
        INSERT INTO checkpoint SELECT 0, 0 WHERE NOT EXISTS (SELECT 1 FROM checkpoint);
        CREATE TABLE IF NOT EXISTS rendered (
            device INTEGER PRIMARY KEY, stamp INTEGER, offset INTEGER, size INTEGER
        );
    """)
    offset, rows = database.execute('SELECT offset, rows FROM checkpoint').fetchone()
    decoder = NativeRecords(offset, pid)
    decoder.cutoff = cutoff
    source.seek(offset)
    while chunk := source.read(min(_BLOCK, total - source.tell())):
        batch = [(device, stamp, end, sector, count // 512, read)
                 for end, stamp, device, sector, count, read in decoder.feed(chunk)]
        rows += len(batch)
        with database:
            database.executemany('INSERT INTO requests VALUES (?, ?, ?, ?, ?, ?)', batch)
            database.execute('UPDATE checkpoint SET offset = ?, rows = ?', (decoder.offset, rows))
        progress(decoder.offset, rows)
    if decoder.pending:
        raise ValueError('blktrace 文件末尾存在不完整记录')
    return rows


def export_mqsim(directory, device_numbers, progress, pid=None, cutoff=0, *, raw=None):
    raw = raw if raw is not None else directory / 'capture.blktrace'
    total = raw.stat().st_size
    staging = directory / 'export.sqlite'
    with closing(sqlite3.connect(staging)) as database, raw.open('rb') as source:
        rows = ingest_export(database, source, total, progress, pid, cutoff)
        origin, = database.execute('SELECT MIN(stamp) FROM requests').fetchone()
        paths = []
        for node, device in device_numbers.items():
            target = directory / (Path(node).name + '.trace')
            partial = target.with_suffix('.trace.part')
            checkpoint = database.execute('SELECT stamp, offset, size FROM rendered WHERE device = ?',
                                          (device,)).fetchone()
            stamp, offset, size = checkpoint or (-1, 0, 0)
            if not partial.exists() and target.exists():
                paths.append(str(target))
                continue
            with partial.open('r+b' if partial.exists() else 'wb') as output:
                output.truncate(size)
                output.seek(size)
                requests = database.execute(
                    'SELECT stamp, offset, sector, sectors, read FROM requests '
                    'WHERE device = ? AND (stamp, offset) > (?, ?) ORDER BY stamp, offset',
                    (device, stamp, offset))
                while batch := requests.fetchmany(8192):
                    output.writelines(f'{stamp - origin} 0 {sector} {sectors} {read}\n'.encode('ascii')
                                      for stamp, _, sector, sectors, read in batch)
                    output.flush()
                    os.fsync(output.fileno())
                    stamp, offset, *_ = batch[-1]
                    with database:
                        database.execute('INSERT OR REPLACE INTO rendered VALUES (?, ?, ?, ?)',
                                         (device, stamp, offset, output.tell()))
            if partial.stat().st_size:
                partial.replace(target)
                paths.append(str(target))
            else:
                partial.unlink()
    if not paths:
        raise ValueError('所选设备没有可导出的读写请求')
    return rows, paths
