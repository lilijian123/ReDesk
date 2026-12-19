"""Check lossless native framing and chronologically ordered MQSim export."""
from pathlib import Path
from shutil import which
import json
import os
import sqlite3
import struct
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
from unittest.mock import patch

from src.desktop.api import DesktopApi
from src.desktop.settings import DesktopSettings
from src.platforms.linux.trace_features import QueueDepth, TraceFeatures
from src.platforms.linux import collector
from src.platforms.linux.identity import _clock
from src.platforms.linux.native_monitor import Worker, available
from src.platforms.linux.long_trace import (LongTraceService, NativeRecords, _capture, _export,
                                            _ingest_export, _write_state, capture_target)
from src.platforms.linux.block_trace import mqsim_text
from src.platforms.linux.long_trace_records import export_mqsim, extract_fio_profile, render_fio


def record(stamp, sector, direction, device, payload=b'', stage=7, *, size=4096, pid=42, endian='<'):
    return struct.pack(endian + 'IIQQIIIIIHH', 0x65617407, 1, stamp, sector, size,
                       direction << 16 | stage, pid, device, 0, 0, len(payload)) + payload


def rust_fixture(directory):
    """Write a shared native trace and print the current Python results for cargo test."""
    devices = {'/dev/sdb': 8 << 20 | 16, '/dev/sda': 8 << 20, '/dev/sdc': 8 << 20 | 32}
    names = {device: name for name, device in devices.items()}
    device = devices['/dev/sda']
    first = record(30, 96, 1, device, b'data')
    raw = first + record(10, 48, 2, device) + record(20, 32, 1, devices['/dev/sdb'])
    for index in range(500):
        number = device if index % 4 else devices['/dev/sdb']
        stamp = 10_000_000 * (index + 1)
        size = (4096, 16384, 49152, 65536)[index % 4]
        direction = 1 if index % 3 else 2
        sector = index * 128
        raw += record(stamp, sector, direction, number, stage=7, size=size)
        raw += record(stamp + 5_000_000, sector, direction, number, stage=8, size=size)
    raw += record(0, 10, 1, devices['/dev/sdc'], stage=1)
    raw += record(1_000_000_000, 10, 1, devices['/dev/sdc'], stage=8)
    reference = directory / 'python'
    reference.mkdir()
    (reference / 'capture.blktrace').write_bytes(raw)
    trace = directory / 'capture.blktrace'
    trace.write_bytes(raw)
    depth = QueueDepth()
    features = TraceFeatures()
    short_rows = []
    for index, (_, stamp, number, sector, size, read) in enumerate(NativeRecords(on_depth=depth.add).feed(raw)):
        features.add(stamp, names[number], sector, size // 512, read)
        short_rows.append([stamp, index, names[number], sector, size // 512, 'R' if read else 'W'])
    depths = depth.snapshot(finished=True)
    preview = {**features.snapshot(), 'queue_depth': {names[number]: summary for number, summary in depths.items()}}
    count, paths = export_mqsim(reference, devices, lambda *_: None)
    profile = {**extract_fio_profile(trace, device), 'device': names[device]}
    job = render_fio(profile, str(directory))
    print(json.dumps(dict(
        devices=list(devices.items()), preview=preview, short_rows=short_rows,
        short_mqsim=mqsim_text(short_rows, names[device], short_rows[0][0]),
        short_depth={f'{number >> 20}:{number & ((1 << 20) - 1)}': summary for number, summary in depths.items()},
        profile=profile, job=job, count=count,
        paths=[[Path(path).name, Path(path).read_text(encoding='ascii')] for path in paths],
    ), ensure_ascii=False, allow_nan=False))


def test_features_are_bounded_and_count_the_complete_stream():
    feature = TraceFeatures()
    for index in range(500):
        feature.add(index * 10**9, '8:0', index * 64, (8, 32, 96, 128)[index % 4], index % 2 == 0)
    result = feature.snapshot()
    assert result['sizes'] == [125, 125, 125, 125]
    assert (result['reads'], result['writes']) == (250, 250)
    assert 0 < len(result['lba']) <= 128
    assert {point['device'] for point in result['lba']} == {'8:0'}
    assert {point['read'] for point in result['lba']} == {True, False}


def test_queue_depth_weights_time_and_uses_one_start_stage_per_device():
    depth = QueueDepth()
    for stamp, device, stage, sector in (
        (0, '8:0', 'D', 10),
        (500_000_000, '8:0', 'D', 20),
        (0, '8:16', 'Q', 10),
        (100_000_000, '8:16', 'I', 10),
        (1_000_000_000, '8:0', 'C', 10),
        (1_500_000_000, '8:0', 'C', 20),
        (1_500_000_000, '8:16', 'C', 10),
    ):
        depth.add(stamp, device, stage, sector, 8, True)
    result = depth.snapshot(finished=True)
    dispatch = result['8:0']
    assert dispatch['basis'] == 'D' and dispatch['max_qd'] == 2
    assert abs(dispatch['avg_qd'] - 4/3) < 1e-9
    assert dispatch['windows'] == [
        {'seconds': 0.0, 'avg_qd': 1.5, 'max_qd': 2},
        {'seconds': 1.0, 'avg_qd': 1.0, 'max_qd': 1},
    ]
    fallback = result['8:16']
    assert fallback['basis'] == 'I' and fallback['max_qd'] == 1
    assert fallback['matched'] == 1

    queue_only = QueueDepth()
    queue_only.add(0, '8:0', 'Q', 0, 8, True)
    queue_only.add(240_000_000_000, '8:0', 'C', 0, 8, True)
    wide = queue_only.snapshot(finished=True)['8:0']
    assert wide['basis'] == 'Q' and wide['avg_qd'] == 1 and wide['max_qd'] == 1
    assert len(wide['windows']) <= 120

    native_depth = QueueDepth()
    # Device depth still sees completion events when MQSim requests are PID-filtered.
    decoder = NativeRecords(pid=99, on_depth=native_depth.add)
    device = 8 << 20
    raw = b''.join(record(stamp, 10, 1, device, stage=stage) for stamp, stage in (
        (0, 1), (100_000_000, 7), (200_000_000, 6), (300_000_000, 7), (400_000_000, 8),
    ))
    assert not list(decoder.feed(raw))
    native = native_depth.snapshot(finished=True)[device]
    assert native['basis'] == 'D' and native['matched'] == 1
    assert native['max_qd'] == 1 and abs(native['avg_qd'] - .5) < 1e-9


def test_fio_profile_filters_device_and_orders_requests():
    with tempfile.TemporaryDirectory() as tmp:
        directory = Path(tmp) / 'fio workspace'
        directory.mkdir()
        raw = directory / 'capture.blktrace'
        device = 8 << 20
        raw.write_bytes(b''.join(record(stamp, sector, direction, number, stage=stage)
                                 for stamp, sector, direction, number, stage in (
            (20, 108, 2, device, 7), (0, 100, 1, device, 7), (10, 48, 1, device+16, 7),
            (30, 500, 1, device, 7), (40, 100, 1, device, 8),
            (50, 108, 2, device, 8), (60, 500, 1, device, 8),
        )))
        profile = extract_fio_profile(raw, device)
        assert profile['requests'] == 3
        assert profile['read_percent'] == 2/3*100
        assert profile['sequential_percent'] == 50
        assert profile['block_sizes'] == [{'bytes': 4096, 'requests': 3}]
        assert abs(profile['avg_iodepth'] - 5/3) < 1e-9 and profile['depth_basis'] == 'D'
        config = render_fio(profile, str(directory))
        assert 'rw=randrw\n' in config and 'rwmixread=67\n' in config
        assert 'percentage_random=50\n' in config and 'iodepth=2\n' in config
        assert 'bssplit=4096/100\n' in config and 'directory='+str(directory) in config

        fio = which('fio')
        if fio:
            job = directory / 'workload.fio'
            job.write_text(config, encoding='utf-8')
            subprocess.run([fio, '--parse-only', str(job)], check=True, timeout=20)
            print('fio --parse-only: OK')
        else:
            print('fio --parse-only: skipped (fio not installed)')

        filtered = extract_fio_profile(raw, device, pid=42, cutoff=20)
        assert filtered['requests'] == 2 and filtered['sequential_percent'] == 100

    try:
        render_fio(profile, '/tmp/test\nfilename=/dev/sda')
    except ValueError:
        pass
    else:
        raise AssertionError('Unsafe fio job path was accepted')


def test_open_capture_folder():
    with tempfile.TemporaryDirectory(prefix='采集 目录 ') as folder:
        output = Path(folder) / 'sdd.trace'
        output.touch()
        session = {'id': 'test', 'directory': folder, 'export': {'path': str(output)}}
        service = SimpleNamespace(state=lambda: {'sessions': [session]})
        api = SimpleNamespace(_long_trace=service)
        with (patch.dict(os.environ, {'WSL_DISTRO_NAME': 'Ubuntu'}),
              patch('subprocess.check_output', return_value='D:\\采集 目录\n') as convert,
              patch('subprocess.Popen') as launch):
            for kind in ('raw', 'mqsim'):
                assert DesktopApi._long_trace_open(api, 'test', kind) == {'path': folder}
                assert convert.call_args.args[0] == ['wslpath', '-w', folder]
                assert launch.call_args.args[0] == ['explorer.exe', 'D:\\采集 目录']
        with (patch.dict(os.environ, {'WSL_DISTRO_NAME': ''}),
              patch('os.uname', return_value=SimpleNamespace(release='linux')),
              patch('subprocess.Popen') as launch):
            launch.return_value.wait.return_value = 0
            DesktopApi._long_trace_open(api, 'test', 'raw')
            assert launch.call_args.args[0] == ['xdg-open', folder]
            launch.side_effect = [FileNotFoundError(), launch.return_value]
            DesktopApi._long_trace_open(api, 'test', 'mqsim')
            assert launch.call_args.args[0] == ['gio', 'open', folder]
            launch.side_effect = FileNotFoundError()
            try:
                DesktopApi._long_trace_open(api, 'test', 'raw')
            except ValueError as error:
                assert folder in str(error) and 'xdg-utils' in str(error)
            else:
                raise AssertionError('缺少文件管理器时应提示手动打开目录')


def test_device_roles_follow_mount_tree():
    tree = [
        {'name': '/dev/sda', 'size': '256G', 'model': ' SSD ', 'ro': False, 'children': [
            {'name': '/dev/sda1', 'mountpoints': ['/mnt/wslg/distro', '/']},
            {'name': '/dev/sda2', 'mountpoints': ['[SWAP]']}]},
        {'name': '/dev/sdb', 'size': '16G', 'ro': '0', 'mountpoints': ['[SWAP]']},
        {'name': '/dev/sdc', 'size': '722.9M', 'ro': True, 'mountpoints': [None]},
        {'name': '/dev/sdd', 'size': '1T', 'mountpoints': [None]},
    ]
    with (patch('subprocess.check_output', return_value=json.dumps({'blockdevices': tree})),
          patch.object(Path, 'is_block_device', return_value=True)):
        rows = DesktopApi._long_trace_devices()
    assert [row['path'] for row in rows] == ['/dev/sda', '/dev/sdb', '/dev/sdc', '/dev/sdd']
    assert [row['roles'] for row in rows] == [['system', 'swap'], ['swap'], ['readonly'], []]
    assert rows[0]['label'] == 'SSD · 256G' and rows[0]['size'] == '256G'
    assert all(not row['suggested'] for row in rows)
    legacy = {'blockdevices': [{'name': '/dev/sda', 'mountpoint': '/', 'ro': '1'}]}
    with (patch('subprocess.check_output', side_effect=[subprocess.CalledProcessError(1, 'lsblk'),
                                                        json.dumps(legacy)]),
          patch.object(Path, 'is_block_device', return_value=True)):
        assert DesktopApi._long_trace_devices()[0]['roles'] == ['system', 'readonly']


def test_txt_source_is_bound_to_stopped_session():
    with tempfile.TemporaryDirectory() as tmp:
        service = LongTraceService(tmp)
        service.root.mkdir()
        raw = Path(tmp) / 'capture.blktrace'
        raw.write_bytes(record(11, 2, 1, 8 << 20))
        identifier = 'c' * 32
        state = dict(id=identifier, directory=tmp, devices=['/dev/sda'], _device_numbers={'/dev/sda': 8 << 20},
                     pid=42, _cutoff=18, status='stopped', dropped=0, bytes_written=48)
        path = service.root / (identifier + '.json')
        _write_state(path, state)
        source = service.txt_source(identifier)
        assert source['raw'] == str(raw) and source['bytes'] == 48
        assert source['pid'] == 42 and source['cutoff'] == 18
        assert source['devices'] == {'/dev/sda': 8 << 20}
        assert source['inode'] == raw.stat().st_ino and source['mtime_ns'] == raw.stat().st_mtime_ns
        for change in ({'status': 'running'}, {'dropped': 1}, {'bytes_written': 47},
                       {'devices': ['/dev/sdb']}, {'id': 'b' * 32}):
            _write_state(path, {**state, **change})
            try:
                service.txt_source(identifier)
            except ValueError:
                continue
            raise AssertionError(f'不应导出异常会话：{change}')


def test_output_directories():
    with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {'HOME': tmp}):
        root = Path(tmp)
        service = LongTraceService(root / 'config')
        other = root / 'other'
        other.mkdir()
        volumes = [SimpleNamespace(device='/dev/sda1', mountpoint=path, opts='rw')
                   for path in ('/', '/home', str(other))]
        with (patch('psutil.disk_partitions', return_value=volumes),
              patch('src.platforms.linux.block_trace._disk_node', return_value=Path('/dev/sda'))):
            output = service.output_directories(['/dev/sda'])
            assert output['alternate'] is None
            assert service.output_directories(['/dev/sdb'])['alternate'] == str(other)
        default = root
        assert output['directory'] == str(default)
        (default / 'probe').write_bytes(b'ok')

        with (patch('src.platforms.linux.long_trace.stat.S_ISBLK', return_value=True),
              patch('src.platforms.linux.long_trace._launch') as launch,
              patch('src.platforms.linux.long_trace.shutil.disk_usage', return_value=SimpleNamespace(free=4*2**30)),
              patch('src.platforms.linux.long_trace.Path.is_file', return_value=True)):
            with patch('os.access', return_value=False):
                for path in ('/home', str(other), str(root / 'missing')):
                    try:
                        service.start(None, None, ['/dev/null'], path, {})
                    except ValueError as error:
                        assert path in str(error)
                        assert ('不存在' if path.endswith('missing') else '无写入权限') in str(error)
                    else:
                        raise AssertionError('不应在无效目录启动采集')
            launch.assert_not_called()
            assert not service.state()['sessions']
            session = service.start(None, None, ['/dev/null'], '', {})['sessions'][0]
            assert Path(session['directory']).parent == default
            launch.assert_called_once()


def test_output_rejects_unsafe_home():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        service = LongTraceService(root / 'config')
        restricted = root / 'read-only'
        restricted.mkdir(mode=0o500)
        alias = root / 'link-to-home'
        alias.symlink_to('/home')
        paths = ['/', '/home', str(alias)]
        if not os.access(restricted, os.W_OK):
            paths.append(str(restricted))  # root 可绕过 0500
        with (patch('src.platforms.linux.long_trace.stat.S_ISBLK', return_value=True),
              patch('src.platforms.linux.long_trace._launch') as launch):
            for home in paths:
                with patch.dict(os.environ, {'HOME': home}):
                    for path in ('', home):
                        try:
                            service.start(None, None, ['/dev/null'], path, {})
                        except ValueError as error:
                            assert '无写入权限' in str(error) and 'Errno' not in str(error)
                        else:
                            raise AssertionError('不应向系统目录或只读目录写入采集结果')
        launch.assert_not_called()
        assert not service.root.exists() and not list(restricted.iterdir())


def test_collector():
    with (patch.object(Path, 'is_dir', return_value=True),
          patch.object(Path, 'is_symlink', return_value=False),
          patch.object(Path, 'is_block_device', return_value=True),
          patch.object(Path, 'is_file', return_value=True),
          patch('os.geteuid', return_value=1000)):
        for options in (['-w', '30'], ['-b', '256', '-n', '3']):
            command = collector.command(options, ['/dev/nvme0n1', '/dev/sdb'])
            assert command[:4] == ['/usr/bin/sudo', '-n', '--', str(collector.HELPER)]
            argv = collector.checked_arguments(command[4:])
            assert argv[0] == '/usr/sbin/blktrace' and argv[9:] == ['-o', '-', *command[4:]]
        for args in (['-w', '30', '-d', '/dev/../etc/passwd'], ['-w', '30', '-o', 'file'],
                     ['-b', '4097', '-n', '4', '-d', '/dev/sda'], ['-w', '30', '-d', '/dev/sda', '-k']):
            try:
                collector.checked_arguments(args)
            except ValueError:
                continue
            raise AssertionError(args)

    child = SimpleNamespace(args=command, pid=42)
    with patch('subprocess.run') as send:
        collector.stop(child)
        assert send.call_args.kwargs['start_new_session']
        assert send.call_args.args[0] == ['/bin/kill', '-INT', '42']


def test_live_capture_target():
    pid = os.getpid()
    epoch, hz = _clock()
    ticks = int(Path('/proc/self/stat').read_bytes().rsplit(b')', 1)[1].split()[19])
    created = epoch + ticks / hz
    if available():
        worker = Worker('process')
        try:
            rows = worker.call('sample', {'epoch': epoch})['samples']
            assert next(row['created'] for row in rows if row['pid'] == pid) == created
        finally:
            worker.close()

    for supplied in (created, None):
        with tempfile.TemporaryDirectory() as tmp:
            service = LongTraceService(tmp)
            with (patch('src.platforms.linux.long_trace.stat.S_ISBLK', return_value=True),
                  patch('src.platforms.linux.long_trace.Path.is_file', return_value=True),
                  patch('src.platforms.linux.long_trace.shutil.disk_usage', return_value=SimpleNamespace(free=4*2**30)),
                  patch('src.platforms.linux.long_trace._launch') as launch):
                try:
                    service.start(pid, created - 1/hz, ['/dev/null'], tmp, {})
                except ValueError as error:
                    assert 'PID 已被复用' in str(error)
                else:
                    raise AssertionError('不应接受相差一个时钟计数的旧身份')
                launch.assert_not_called()
                session = service.start(pid, supplied, ['/dev/null'], tmp, {})['sessions'][0]
            assert session['created'] == created and session['pid'] == pid
            path = launch.call_args.args[1]
            state = json.loads(path.read_text())
            assert state['_start_ticks'] == ticks
            state['_worker'] = [pid, created - 1, ticks]
            _write_state(path, state)
            assert service.stop(session['id'])['sessions'][0]['status'] == 'starting'
            assert path.with_suffix('.stop').read_text() == 'manual'
            with (patch('src.platforms.linux.identity._clock', return_value=(epoch + 1, hz)),
                  patch('src.platforms.linux.long_trace._collector_command', return_value=['sleep', '3'])):
                _capture(path, state)
            assert state['status'] == 'stopped' and state['target_alive']


def test_capture_identity_units():
    pid = os.getpid()
    epoch, hz = _clock()
    ticks = int(Path('/proc/self/stat').read_bytes().rsplit(b')', 1)[1].split()[19])
    created = epoch + ticks / hz
    key = json.loads(json.dumps([pid, created]))
    assert capture_target(*key)[1:] == (created, ticks)
    assert capture_target(pid, None)[1:] == (created, ticks)
    for supplied in (created + 1/hz, ticks, created * 1000, str(created)):
        try:
            capture_target(pid, supplied)
        except ValueError:
            continue
        raise AssertionError(f'不应接受旧进程或错误的时间单位：{supplied}')
    with patch('subprocess.check_output', return_value='{"blockdevices": []}'):
        assert DesktopApi._long_trace_devices(key) == []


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
    test_features_are_bounded_and_count_the_complete_stream()
    test_queue_depth_weights_time_and_uses_one_start_stage_per_device()
    test_fio_profile_filters_device_and_orders_requests()
    test_open_capture_folder()
    test_device_roles_follow_mount_tree()
    test_txt_source_is_bound_to_stopped_session()
    test_output_directories()
    test_output_rejects_unsafe_home()
    test_collector()
    test_live_capture_target()
    test_capture_identity_units()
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
        job = 'c' * 32
        work = directory / ('.mqsim-' + job)
        work.mkdir()
        from src.platforms.linux.long_trace import _revision
        state = {'directory': tmp, 'bytes_written': raw.stat().st_size, '_raw_revision': _revision(raw.stat()),
                 '_mqsim_work': job, '_device_numbers': {'/dev/sda': 8 << 20, '/dev/sdb': 8 << 20 | 16},
                 'export': {'status': 'running', 'processed_bytes': 0, 'rows': 0}}
        _write_state(state_path, state)
        with sqlite3.connect(work / 'export.sqlite') as database:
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
            'options': {}, 'devices': ['/dev/sda','/dev/sdb'], 'samples': [], 'read_count': 2, 'write_count': 1,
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
    if len(sys.argv) == 3 and sys.argv[1] == '--rust-fixture':
        rust_fixture(Path(sys.argv[2]))
    else:
        main()
