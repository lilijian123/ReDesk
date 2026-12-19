"""Persistent Linux block capture, with a separate unprivileged worker."""
from contextlib import nullcontext, suppress
from functools import lru_cache
import json
import math
import errno
import os
from pathlib import Path
import re
from select import poll, select
import shutil
import signal
import stat
import subprocess
import sys
from threading import Thread
import time
from uuid import uuid4

import psutil

from .identity import _clock, process_start_ticks
from . import collector, native_trace
from .long_trace_records import (NativeRecords, export_mqsim, extract_fio_profile,
                                 fio_directory, ingest_export as _ingest_export, render_fio)
from .trace_features import QueueDepth, TraceFeatures


_ACTIVE = ('starting', 'running', 'stopping')
_METRICS = ('read_count', 'write_count', 'read_bytes', 'write_bytes')
_DEFAULT_OPTIONS = {'stop_on_close': False, 'stop_on_target_exit': False,
                    'min_free_bytes': 2 * 1024**3, 'buffer_kib': 512, 'buffer_count': 4}
_START_TIMEOUT = 15


def _write_state(path, state):
    temp = path.with_suffix(f'.{os.getpid()}.tmp')
    temp.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
    temp.replace(path)


def _read_state(path):
    return json.loads(path.read_text(encoding='utf-8'))


def _revision(info):
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def _checked_raw(state):
    raw = Path(state['directory']) / 'capture.blktrace'
    info = raw.lstat()
    if (not stat.S_ISREG(info.st_mode) or not info.st_size or info.st_size != state['bytes_written']
            or ('_raw_revision' in state and _revision(info) != state['_raw_revision'])):
        raise ValueError('原始采集为空或已变化，无法导出')
    return raw, info


def _process_alive(identity):
    try:
        process = psutil.Process(identity[0])
        # 老会话只有墙上时间。新会话用内核计数，避免校时后拒绝停止请求。
        same = (process_start_ticks(identity[0]) == identity[2] if len(identity) == 3
                else process.create_time() == identity[1])
        return same and process.status() != psutil.STATUS_ZOMBIE
    except psutil.NoSuchProcess:
        return False


def _worker_alive(state):
    identity = state.get('_worker')
    return (_process_alive(identity) if identity else time.time() - state.get('_launched', 0) < _START_TIMEOUT)


def _launch(mode, state_path):
    if getattr(sys, 'frozen', False):
        command = [sys.executable, '--long-trace-worker', mode, str(state_path)]
        environment = {**os.environ, 'PYINSTALLER_RESET_ENVIRONMENT': '1'}
    else:
        command = [sys.executable, '-m', __name__, mode, str(state_path)]
        environment = os.environ
    # Capture inherits the controlling terminal for Ubuntu's tty-scoped sudo
    # timestamp, but has a separate process group from the app and no stdio links.
    descriptors = [(os.POSIX_SPAWN_OPEN, number, os.devnull, os.O_RDWR, 0)
                   for number in (0, 1, 2)]
    pid = os.posix_spawn(command[0], command, environment, file_actions=descriptors, setpgroup=0)
    Thread(target=os.waitpid, args=(pid, 0), daemon=True).start()


@lru_cache(maxsize=8)
def _fio_profile(raw, revision, number, pid, cutoff, depth):
    measured = {'avg_qd': depth[0], 'basis': depth[1]} if depth else None
    return extract_fio_profile(raw, number, pid, cutoff, measured)


def _output_directory(path):
    try:
        destination = path.resolve(strict=True)
    except (FileNotFoundError, NotADirectoryError):
        raise ValueError(f'输出目录 {path} 不存在，请选择已有目录') from None
    except PermissionError:
        raise ValueError(f'无法访问目录 {path}，请更换为个人目录或可写分区') from None
    if not destination.is_dir():
        raise ValueError(f'{destination} 不是目录，请选择文件夹')
    if destination in (Path('/'), Path('/home')) or not os.access(destination, os.W_OK | os.X_OK):
        raise ValueError(f'目录 {destination} 无写入权限，请更换为个人目录或可写分区')
    return destination


def capture_target(pid, created):
    if type(pid) is not int or not 0 < pid <= 2**31 - 1:
        raise ValueError('请输入有效的 PID')
    changed = '进程已退出或 PID 已被复用，请重新选择'
    try:
        process = psutil.Process(pid)
        ticks = process_start_ticks(pid)
        if process.status() == psutil.STATUS_ZOMBIE:
            raise ValueError(changed)
    except psutil.NoSuchProcess:
        raise ValueError(changed) from None
    epoch, frequency = _clock()
    current = epoch + ticks / frequency
    if created is not None and created != current:
        raise ValueError(changed)
    return process, current, ticks


class LongTraceService:
    def __init__(self, settings_dir=None):
        config = Path(os.environ.get('XDG_CONFIG_HOME', Path.home() / '.config'))
        self.root = Path(settings_dir or config / 'redesk') / 'long-traces'
        self._display_cache = {}

    def _path(self, identifier):
        if not isinstance(identifier, str) or not re.fullmatch(r'[0-9a-f]{32}', identifier):
            raise ValueError('无效的采集会话 ID')
        return self.root / f'{identifier}.json'

    def state(self, *, live=False):
        sessions = []
        refreshed = {}
        unreadable = 0
        unreadable_files = []
        for path in self.root.glob('*.json'):
            try:
                # The publisher alone may reuse an immutable, public projection.
                # Control, export and recovery always read the full state afresh.
                if live:
                    info = path.stat()
                    stamp = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                    cached = self._display_cache.get(path)
                    if cached and cached[0] == stamp:
                        refreshed[path] = cached
                        sessions.append(cached[1])
                        continue
                state = _read_state(path)
                if (not isinstance(state, dict) or state.get('id') != path.stem
                        or type(state.get('started_at')) not in (int, float) or not math.isfinite(state['started_at'])
                        or state.get('status') not in (*_ACTIVE, 'stopped', 'failed')
                        or not isinstance(state.get('export'), dict)
                        or state['export'].get('status') not in ('idle', 'running', 'done', 'failed')
                        or not isinstance(state.get('options', {}), dict) or not isinstance(state.get('samples', []), list)
                        or not isinstance(state.get('devices', []), list)
                        or not all(key not in state or type(state[key]) is int for key in ('read_count', 'write_count'))):
                    raise ValueError('无效的会话记录')
                # Older captures may omit display fields, but remain valid for control and export.
                state.setdefault('options', {})
                state.setdefault('samples', [])
                numbers = state.get('_device_numbers')
                state.setdefault('devices', list(numbers) if isinstance(numbers, dict) else [])
                capture_active = state['status'] in _ACTIVE
                export_active = state['export']['status'] == 'running'
                if (capture_active or export_active) and not _worker_alive(state):
                    if capture_active:
                        state.update(status='failed', ended_at=state.get('updated_at') or state['started_at'],
                                     reason=state.get('reason') or 'worker_exit', error='采集进程意外退出，原始文件已保留')
                    if export_active:
                        state['export'].update(status='failed', error='转换进程意外退出，可继续转换')
                public = {key: value for key, value in state.items() if not key.startswith('_')}
                sessions.append(public)
                if live and not (capture_active or export_active):
                    refreshed[path] = stamp, public
            except (OSError, ValueError, KeyError, IndexError, TypeError, OverflowError, psutil.Error):
                unreadable += 1
                if len(unreadable_files) < 3:
                    unreadable_files.append(path.name[:80])
        if live:
            self._display_cache = refreshed
        return {'sessions': sorted(sessions, key=lambda item: item['started_at'], reverse=True),
                **({'unreadable_sessions': unreadable, 'unreadable_files': unreadable_files} if unreadable else {})}

    @staticmethod
    def output_directories(devices):
        from .block_trace import _disk_node

        default = _output_directory(Path.home())
        result = {'directory': str(default), 'alternate': None}
        if devices:
            for volume in psutil.disk_partitions():
                mount = Path(volume.mountpoint)
                if not volume.device.startswith('/dev/') or 'ro' in volume.opts.split(','):
                    continue
                try:
                    candidate = _output_directory(mount)
                    if candidate != default and str(_disk_node(candidate)) not in devices:
                        result['alternate'] = str(candidate)
                        break
                except (OSError, ValueError):
                    continue
        return result

    def start(self, pid, created, devices, directory, options, *, minimum_free_bytes=None):
        from fcntl import LOCK_EX, flock

        ticks = None
        if pid is not None:
            _, created, ticks = capture_target(pid, created)
        elif created is not None:
            raise ValueError('未选择进程时不应提供创建时间')
        if not isinstance(options, dict) or options.keys() - _DEFAULT_OPTIONS.keys():
            raise ValueError('无效的采集参数')
        defaults = _DEFAULT_OPTIONS if minimum_free_bytes is None else {
            **_DEFAULT_OPTIONS, 'min_free_bytes': minimum_free_bytes}
        options = {**defaults, **options}
        for name in ('stop_on_close', 'stop_on_target_exit'):
            if type(options[name]) is not bool:
                raise ValueError('无效的自动停止参数')
        if pid is None and options['stop_on_target_exit']:
            raise ValueError('按目标退出自动停止需要选择进程')
        for name, low, high in (('min_free_bytes', 16 * 1024**2, 2**63 - 1),
                                ('buffer_kib', 4, 4096), ('buffer_count', 2, 32)):
            value = options[name]
            if type(value) is not int or not low <= value <= high:
                raise ValueError(f'无效的采集参数 {name}')
        options['min_free_bytes'] = max(options['min_free_bytes'], defaults['min_free_bytes'])
        if not isinstance(devices, (list, tuple)) or not devices:
            raise ValueError('请选择要采集的块设备')
        device_numbers = {}
        for node in devices:
            if not isinstance(node, str) or not node.startswith('/dev/'):
                raise ValueError('请选择 /dev 下的块设备')
            path = Path(node).resolve(strict=True)
            info = path.stat()
            if path.parent != Path('/dev') or not stat.S_ISBLK(info.st_mode):
                raise ValueError(f'{node} 不是受支持的块设备')
            major, minor = os.major(info.st_rdev), os.minor(info.st_rdev)
            device_numbers[str(path)] = major << 20 | minor
        if not isinstance(directory, str):
            raise ValueError('请选择原始采集文件的保存目录')
        destination = (_output_directory(Path(directory).expanduser()) if directory.strip()
                       else Path(self.output_directories([])['directory']))
        free = shutil.disk_usage(destination).free
        if free <= options['min_free_bytes']:
            raise ValueError('保存目录所在分区的空间低于停止阈值')
        if not Path('/usr/sbin/blktrace').is_file():
            raise ValueError('未找到 blktrace，请安装 Ubuntu 的 blktrace 软件包')
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        with (self.root / 'start.lock').open('a') as lock:
            flock(lock, LOCK_EX)
            history = self.state()
            if history.get('unreadable_sessions'):
                raise ValueError('有采集记录无法读取，无法确认是否已有采集在运行。请先核实并修复或移开异常记录，再开始采集。')
            if any(item['status'] in _ACTIVE for item in history['sessions']):
                raise ValueError('已有长期采集正在运行')
            identifier = uuid4().hex
            directory = destination / f'redesk-trace-{identifier}'
            try:
                directory.mkdir(mode=0o700)
            except OSError as error:
                raise ValueError(f'无法在目录 {destination} 创建采集文件夹，请检查写入权限和剩余空间') from error
            state_path = self._path(identifier)
            now = time.time()
            state = {
                'id': identifier, 'pid': pid, 'created': created, 'devices': list(device_numbers),
                '_start_ticks': ticks, '_device_numbers': device_numbers, 'directory': str(directory),
                'raw_path': str(directory / 'capture.blktrace'), 'options': options, 'status': 'starting',
                'started_at': now, 'ended_at': None, 'reason': None, 'target_alive': pid is not None or None,
                'bytes_written': 0, **dict.fromkeys(_METRICS, 0), 'dropped': None, 'free_bytes': free,
                'device_stats': {node: dict.fromkeys(_METRICS, 0) for node in device_numbers},
                'samples': [], 'error': None,
                'export': {'status': 'idle', 'processed_bytes': 0, 'total_bytes': 0, 'rows': 0,
                           'path': None, 'paths': [], 'error': None},
                '_launched': now, '_owner': [os.getpid(), psutil.Process().create_time(), process_start_ticks(os.getpid())],
            }
            _write_state(state_path, state)
            try:
                _launch('capture', state_path)
            except OSError as error:
                state.update(status='failed', ended_at=time.time(), reason='worker_exit', error=str(error))
                _write_state(state_path, state)
                raise
        return self.state()

    def stop(self, id):
        path = self._path(id)
        state = _read_state(path)
        if state['status'] in _ACTIVE:
            path.with_suffix('.stop').write_text('manual', encoding='utf-8')
        return self.state()

    def convert(self, id):
        from fcntl import LOCK_EX, flock

        path = self._path(id)
        with (self.root / 'start.lock').open('a') as lock:
            flock(lock, LOCK_EX)
            state, raw, info = self._export_source(id)
            export = state['export']
            if export['status'] == 'done' or (export['status'] == 'running' and _worker_alive(state)):
                return self.state()
            # Old, unbound checkpoints cannot establish which file they came from.
            # Keep them untouched; new checkpoints live in a private job directory.
            state['_raw_revision'] = _revision(info)
            if '_mqsim_work' not in state:
                state['_mqsim_work'] = uuid4().hex
                (raw.parent / ('.mqsim-' + state['_mqsim_work'])).mkdir(mode=0o700)
            export.update(status='running', error=None, total_bytes=state['bytes_written'])
            state.pop('_worker', None)
            state['_launched'] = time.time()
            _write_state(path, state)
            try:
                _launch('export', path)
            except OSError as error:
                export.update(status='failed', error=str(error))
                _write_state(path, state)
                raise
        return self.state()

    def _export_source(self, id):
        state = _read_state(self._path(id))
        if state.get('id') != id:
            raise ValueError('采集会话 ID 不匹配')
        if state['status'] != 'stopped' or state.get('dropped'):
            raise ValueError('只支持已停止且没有报告事件丢失的采集')
        raw, info = _checked_raw(state)
        return state, raw, info

    def txt_source(self, id):
        state, raw, info = self._export_source(id)
        numbers = state['_device_numbers']
        if not numbers or set(numbers) != set(state.get('devices', numbers)):
            raise ValueError('采集设备与保存的设备列表不符')
        return dict(raw=str(raw), devices=numbers, pid=state.get('pid'), cutoff=state.get('_cutoff', 0),
                    dev=info.st_dev, inode=info.st_ino, bytes=info.st_size, mtime_ns=info.st_mtime_ns)

    def _fio_source(self, id, device):
        state, raw, info = self._export_source(id)
        if not isinstance(device, str) or device not in state['_device_numbers']:
            raise ValueError('请选择该采集会话中的块设备')
        measured = (state.get('features') or {}).get('queue_depth', {}).get(device)
        depth = dict(avg_qd=measured['avg_qd'], basis=measured['basis']) if measured is not None else None
        revision = info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns
        return dict(raw=str(raw), device_number=state['_device_numbers'][device], device=device,
                    pid=state.get('pid'), cutoff=state.get('_cutoff', 0), depth=depth), revision

    def fio_source(self, id, device, directory=None):
        source, _ = self._fio_source(id, device)
        if directory is not None:
            source['directory'] = str(fio_directory(directory))
        return source

    def fio_profile(self, id, device):
        source, revision = self._fio_source(id, device)
        measured = source['depth']
        depth = (measured['avg_qd'], measured['basis']) if measured is not None else None
        profile = _fio_profile(Path(source['raw']), revision, source['device_number'],
                               source['pid'], source['cutoff'], depth)
        return {**profile, 'device': device}

    def fio_text(self, id, device, directory):
        return render_fio(self.fio_profile(id, device), directory)

    def shutdown(self):
        for session in self.state()['sessions']:
            if session['status'] in _ACTIVE and session['options']['stop_on_close']:
                path = self._path(session['id'])
                if _read_state(path).get('_owner', [None])[0] == os.getpid():
                    path.with_suffix('.stop').write_text('app_close', encoding='utf-8')


def _collector_command(state):
    options = state['options']
    return collector.command(['-b', str(options['buffer_kib']), '-n', str(options['buffer_count'])],
                             state['devices'])


def _capture(path, state):
    directory = Path(state['directory'])
    command = native_trace.command('capture')
    if command is None:
        depth = QueueDepth()
        decoder = NativeRecords(pid=state['pid'], on_depth=depth.add)
        features = TraceFeatures()
    cutoff = offset = pending = 0
    target = poll()
    descriptor = None
    if state['pid'] is not None:
        if not hasattr(os, 'pidfd_open'):
            raise ValueError('按 PID 采集需要内核支持 pidfd')
        try:
            descriptor = os.pidfd_open(state['pid'])
        except ProcessLookupError:
            raise ValueError('目标进程已退出，请重新选择') from None
        target.register(descriptor)
    device_stats = {number: (node, state['device_stats'][node]) for node, number in state['_device_numbers'].items()}
    def preview(finished=False):
        if native is not None:
            snapshot = native_trace.exchange(native, dict(cutoff=cutoff, snapshot=True, finished=finished))
            state['device_stats'] = snapshot['device_stats']
            state.update({metric: sum(stats[metric] for stats in state['device_stats'].values())
                          for metric in _METRICS})
            return snapshot['features']
        return {**features.snapshot(), 'queue_depth': {
            device_stats[number][0]: result for number, result in depth.snapshot(finished).items()
            if number in device_stats}}

    stop_path = path.with_suffix('.stop')
    log_path = directory / 'collector.log'
    started = time.monotonic()
    next_report = started
    stopping = None
    try:
        if descriptor is not None:
            # 独立 Worker 的开机时间原点可能变化，直接核对 /proc/<pid>/stat 启动计数。
            if target.poll(0) or process_start_ticks(state['pid']) != state['_start_ticks']:
                raise ValueError('进程已退出或 PID 已被复用，请重新选择')
        transport = (subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                     if command else nullcontext())
        with transport as native, Path(state['raw_path']).open('xb') as output, log_path.open('w+b') as errors:
            if native is not None:
                native.stdin.write(native_trace.json_line(dict(pid=state['pid'], devices=state['_device_numbers'])))
                native.stdin.flush()
            with subprocess.Popen(_collector_command(state), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=errors, env={**os.environ, 'LC_ALL': 'C'}) as child:
                try:
                    while True:
                        now = time.monotonic()
                        if state['target_alive']:
                            watermark = time.monotonic_ns()
                            if target.poll(0):
                                state['target_alive'] = False
                            else:
                                cutoff = watermark
                        if now >= next_report:
                            state['free_bytes'] = shutil.disk_usage(directory).free
                            if state['status'] == 'starting' and now > started + .5 and child.poll() is None:
                                state['status'] = 'running'
                            if len(state['samples']) == 180:
                                state['samples'].pop(0)
                            feature_snapshot = preview()
                            state['samples'].append({'elapsed_seconds': now - started,
                                                     **{name: state[name] for name in _METRICS}})
                            output.flush()
                            state.update(updated_at=time.time(), _cutoff=cutoff, features=feature_snapshot)
                            _write_state(path, state)
                            next_report = now + 1
                        if stopping is None:
                            if state['free_bytes'] <= state['options']['min_free_bytes']:
                                state['reason'] = 'low_disk'
                                if pending:
                                    output.truncate(offset)
                                    state['bytes_written'] = offset
                                    if native is not None:
                                        native_trace.exchange(native, {'discard_pending': True})
                                    else:
                                        decoder.pending = b''
                                    pending = 0
                            elif state['target_alive'] is False and state['options']['stop_on_target_exit']:
                                state['reason'] = 'target_exit'
                            elif stop_path.is_file():
                                state['reason'] = stop_path.read_text(encoding='utf-8') or 'manual'
                            elif state['options']['stop_on_close'] and state.get('_owner') and not _process_alive(state['_owner']):
                                state['reason'] = 'app_close'
                            if state['reason']:
                                collector.stop(child)
                                stopping = now
                                state['status'] = 'stopping'
                                if native is not None:
                                    state.update(_cutoff=cutoff, features=preview())
                                _write_state(path, state)
                        elif now - stopping > 8:
                            child.terminate()
                            raise ValueError('采集进程未能在停止后及时退出')
                        if not select([child.stdout], [], [], .1)[0]:
                            continue
                        chunk = os.read(child.stdout.fileno(), 256 * 1024)
                        if not chunk:
                            break
                        if state['reason'] == 'low_disk':
                            continue  # Drain the collector without consuming the disk reserve.
                        output.write(chunk)
                        state['bytes_written'] += len(chunk)
                        if native is not None:
                            status = native_trace.exchange(native, dict(cutoff=cutoff, bytes=len(chunk)), chunk)
                            offset, pending = status['offset'], status['pending']
                            continue
                        decoder.cutoff = cutoff
                        for _, stamp, number, sector, size, read in decoder.feed(chunk):
                            if number in device_stats:
                                node, stats = device_stats[number]
                                features.add(stamp, node, sector, size // 512, read)
                                count, size_key = ('read_count', 'read_bytes') if read else ('write_count', 'write_bytes')
                                stats[count] += 1
                                stats[size_key] += size
                                state[count] += 1
                                state[size_key] += size
                        offset, pending = decoder.offset, len(decoder.pending)
                finally:
                    if child.poll() is None:
                        collector.stop(child)
                        child.stdout.close()
                        try:
                            child.wait(timeout=5)
                        except subprocess.TimeoutExpired:
                            child.kill()
                result = child.wait()
            output.flush()
            os.fsync(output.fileno())
            state['_raw_revision'] = _revision(os.fstat(output.fileno()))
            errors.seek(max(0, errors.seek(0, os.SEEK_END) - 65536))
            log = errors.read().decode('utf-8', 'replace')
            feature_snapshot = preview(finished=True)
    finally:
        if descriptor is not None:
            os.close(descriptor)
    state.update(_cutoff=cutoff, features=feature_snapshot,
                 dropped=sum(map(int, re.findall(r'(\d+) .*dropped events', log))))
    if result and 'sudo: a password is required' in log:
        raise ValueError('尚未授权块设备采集，请按 README 安装免密采集助手，或在启动终端执行 sudo -v')
    if (result and not (state['reason'] and result in (-signal.SIGINT, 128 + signal.SIGINT))) or pending or re.search(r'(?:BLKTRACESETUP|BLKTRACESTART|\b(?:read|write|poll) failed)', log):
        raise ValueError(log.strip()[-900:] or '采集未能完整停止')
    if state['reason'] is None:
        raise ValueError(log.strip()[-900:] or '采集进程提前退出')
    state.update(status='stopped', ended_at=time.time())


def _export(path, state):
    raw, _ = _checked_raw(state)
    token = state.get('_mqsim_work', '')
    if not isinstance(token, str) or not re.fullmatch(r'[0-9a-f]{32}', token) or '_raw_revision' not in state:
        raise ValueError('旧转换任务需重新发起以核实原始采集')
    work = raw.parent / ('.mqsim-' + token)
    if not stat.S_ISDIR(work.lstat().st_mode):
        raise ValueError('转换工作目录已变化')
    previous = 0.0

    def progress(offset, rows):
        nonlocal previous
        now = time.monotonic()
        state['export'].update(processed_bytes=offset, rows=rows)
        if now - previous > 1:
            _write_state(path, state)
            previous = now

    command = native_trace.command('export')
    if command and not (work / 'export.sqlite').exists():
        result = native_trace.run(command, progress=progress, header=dict(
            directory=str(work), raw=str(raw), devices=list(state['_device_numbers'].items()), pid=state.get('pid'),
            cutoff=state.get('_cutoff', 0)))
        rows, paths = result['rows'], result['paths']
    else:
        rows, paths = export_mqsim(work, state['_device_numbers'], progress,
                                  state.get('pid'), state.get('_cutoff', 0), raw=raw)
    _checked_raw(state)
    outputs = [Path(name) for name in paths]
    allowed = {work / (Path(node).name + '.trace') for node in state['_device_numbers']}
    if not outputs or any(item not in allowed or not stat.S_ISREG(item.lstat().st_mode) for item in outputs):
        raise ValueError('无效的 MQSim 转换结果')
    final, linked = [], []
    try:
        for item in outputs:
            target = raw.parent / item.name
            try:
                os.link(item, target)
                linked.append((item, target))
            except FileExistsError:
                if not os.path.samestat(item.lstat(), target.lstat()):
                    raise ValueError('已有同名轨迹文件，未覆盖；请先移开该文件') from None
            except OSError as error:
                if error.errno not in (errno.EOPNOTSUPP, errno.EPERM, errno.ENOSYS):
                    raise
                # A filesystem without hard links can still return the verified
                # staged file. The UI opens the actual returned directory.
                target = item
            final.append(str(target))
        _checked_raw(state)
        state['export'].update(status='done', processed_bytes=state['bytes_written'], rows=rows,
                               path=final[0], paths=final, error=None)
        _write_state(path, state)
    except (OSError, ValueError):
        for item, target in linked:
            with suppress(OSError):
                if os.path.samestat(item.lstat(), target.lstat()):
                    target.unlink()
        raise
    # Cleanup is not part of publication: it must not invalidate verified output.
    with suppress(OSError):
        (work / 'export.sqlite').unlink(missing_ok=True)
        for item, target in zip(outputs, final):
            if str(item) != target:
                item.unlink(missing_ok=True)
        work.rmdir()  # Will not remove a non-empty directory.


def run_worker(mode, state_path):
    signal.signal(signal.SIGHUP, signal.SIG_IGN)
    if mode not in ('capture', 'export') or os.geteuid() == 0:
        raise ValueError('无效的普通用户工作进程')
    path = Path(state_path)
    state = _read_state(path)
    state['_worker'] = [os.getpid(), psutil.Process().create_time(), process_start_ticks(os.getpid())]
    _write_state(path, state)
    try:
        if mode == 'capture':
            _capture(path, state)
        else:
            _export(path, state)
    except (OSError, ValueError, psutil.Error, subprocess.SubprocessError) as error:
        if mode == 'capture':
            state.update(status='failed', ended_at=time.time(), reason=state['reason'] or 'collector_exit',
                         error=str(error)[:1000])
        else:
            state['export'].update(status='failed', error=str(error)[:1000])
    finally:
        _write_state(path, state)


if __name__ == '__main__':
    run_worker(*sys.argv[1:])
