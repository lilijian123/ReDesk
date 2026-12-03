"""Check lossless native framing and chronologically ordered MQSim export."""
from pathlib import Path
import sqlite3
import struct
import tempfile
import time

from src.platforms.linux.long_trace import LongTraceService, NativeRecords, _export, _ingest_export, _write_state


def record(stamp, sector, direction, device, payload=b''):
    return struct.pack('<IIQQIIIIIHH', 0x65617407, 1, stamp, sector, 4096,
                       direction << 16 | 7, 42, device, 0, 0, len(payload)) + payload


def main():
    first = record(30, 96, 1, 8 << 20, b'data')
    second = record(10, 48, 2, 8 << 20)
    third = record(20, 32, 1, 8 << 20 | 16)
    decoder = NativeRecords()
    assert list(decoder.feed(first[:-1])) == []
    assert list(decoder.feed(first[-1:] + second)) == [
        (len(first), 30, 8 << 20, 96, 4096, True),
        (len(first + second), 10, 8 << 20, 48, 4096, False),
    ]
    assert not decoder.pending
    decoder = NativeRecords(pid=42)
    decoder.cutoff = 15
    assert len(list(decoder.feed(first + second + third))) == 1
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        raw = directory / 'capture.blktrace'
        raw.write_bytes(first + second + third)
        state_path = directory / 'state.json'
        state = {'directory': tmp, '_device_numbers': {'/dev/sda': 8 << 20, '/dev/sdb': 8 << 20 | 16},
                 'export': {'status': 'running', 'processed_bytes': 0, 'rows': 0}}
        _write_state(state_path, state)
        with sqlite3.connect(directory / 'export.sqlite') as database:
            with raw.open('rb') as source:
                _ingest_export(database, source, len(first), lambda *_: None)
        _export(state_path, state)
        assert state['export']['status'] == 'done'
        assert state['export']['rows'] == 3
        assert (directory / 'sda.trace').read_text() == '0 0 48 8 0\n20 0 96 8 1\n'
        assert (directory / 'sdb.trace').read_text() == '10 0 32 8 1\n'


    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        trace_dir = directory / 'trace'
        trace_dir.mkdir()
        (trace_dir / 'capture.blktrace').write_bytes(first + second + third)
        identifier = 'a' * 32
        service = LongTraceService(directory)
        service.root.mkdir()
        _write_state(service.root / (identifier + '.json'), {
            'id': identifier, 'started_at': time.time(), 'directory': str(trace_dir),
            'status': 'stopped', 'dropped': 0, 'bytes_written': len(first + second + third),
            'export': {'status': 'idle', 'processed_bytes': 0, 'rows': 0},
            '_device_numbers': {'/dev/sda': 8 << 20, '/dev/sdb': 8 << 20 | 16},
        })
        service.convert(identifier)
        del service
        reattached = LongTraceService(directory)
        deadline = time.monotonic() + 8
        while True:
            result = reattached.state()['sessions'][0]['export']
            if result['status'] != 'running' or time.monotonic() > deadline:
                break
            time.sleep(.03)
        assert result['status'] == 'done', result
        assert result['rows'] == 3
        assert (trace_dir / 'sda.trace').read_text() == '0 0 48 8 0\n20 0 96 8 1\n'


if __name__ == '__main__':
    main()
