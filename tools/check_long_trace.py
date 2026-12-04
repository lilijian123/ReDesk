"""Check lossless native framing and chronologically ordered MQSim export."""
from pathlib import Path
import sqlite3
import struct
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import patch

from src.desktop.settings import DesktopSettings
from src.platforms.linux.long_trace import LongTraceService, NativeRecords, _capture, _export, _ingest_export, _write_state


def record(stamp, sector, direction, device, payload=b''):
    return struct.pack('<IIQQIIIIIHH', 0x65617407, 1, stamp, sector, 4096,
                       direction << 16 | 7, 42, device, 0, 0, len(payload)) + payload


def test_disk_guard():
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp)
        (directory / '.desktop-settings.json').write_text('{}', encoding='utf-8')
        with patch('src.desktop.settings.ai.read_secret', return_value=''):
            settings = DesktopSettings(directory)
            assert settings.public()['long_trace_min_free_mib'] == 2048
            settings.save(long_trace_min_free_mib=3072)
            assert DesktopSettings(directory).public()['long_trace_min_free_mib'] == 3072

        service = LongTraceService(directory)
        with (patch('src.platforms.linux.long_trace.stat.S_ISBLK', return_value=True),
              patch('src.platforms.linux.long_trace.Path.is_file', return_value=True),
              patch('src.platforms.linux.long_trace._launch'),
              patch('src.platforms.linux.long_trace.shutil.disk_usage', return_value=SimpleNamespace(free=4*2**30))):
            session = service.start(None, None, ['/dev/null'], tmp, {'min_free_bytes': 2**30},
                                    minimum_free_bytes=3072*1024**2)['sessions'][0]
        assert session['options']['min_free_bytes'] == 3*2**30

        state = {'directory': tmp, 'raw_path': str(directory / 'capture.blktrace'), 'pid': None,
                 '_device_numbers': {}, 'device_stats': {}, 'target_alive': None, 'samples': [],
                 'status': 'starting', 'reason': None, 'bytes_written': 0, 'options': {'min_free_bytes': 2**31,
                 'stop_on_target_exit': False, 'stop_on_close': False},
                 **dict.fromkeys(('read_count', 'write_count', 'read_bytes', 'write_bytes'), 0)}
        raw = record(30, 96, 1, 8 << 20)
        command = [sys.executable, '-c', 'import os, signal, sys, time; '
                   f'data = bytes.fromhex({raw.hex()!r}); '
                   'signal.signal(signal.SIGINT, lambda *_: (os.write(1, data), sys.exit(0))); '
                   'os.write(1, data + data[:10]); time.sleep(5)']
        with (patch('src.platforms.linux.long_trace._collector_command', return_value=command),
              patch('src.platforms.linux.long_trace.shutil.disk_usage',
                    side_effect=[SimpleNamespace(free=3*2**30), SimpleNamespace(free=2**30)])):
            _capture(directory / 'state.json', state)
        assert state['reason'] == 'low_disk' and state['status'] == 'stopped'
        assert state['bytes_written'] == len(raw)
        assert Path(state['raw_path']).read_bytes() == raw


def main():
    test_disk_guard()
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
