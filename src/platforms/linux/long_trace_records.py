"""Decode the native Linux blk_io_trace v7 stream and export MQSim files."""
from contextlib import closing
import os
from pathlib import Path
import sqlite3
import struct


_MAGIC = 0x65617407
_STRUCT = 'IIQQIIIIIHH'
_BLOCK = 1024 * 1024
_DEPTH_STAGES = {1: 'Q', 6: 'R', 7: 'D', 8: 'C', 12: 'I'}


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


def export_mqsim(directory, device_numbers, progress, pid=None, cutoff=0):
    raw = directory / 'capture.blktrace'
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
