"""Process-tree, PID, ext4 file and whole-device block requests for MQSim replay."""
from bisect import bisect_left
from collections import Counter
from glob import glob
import os
from pathlib import Path
from select import select
import re
import signal
from stat import S_ISREG
import subprocess
import tempfile
import threading
import time

import psutil

from ...core.processes import matching_process
from . import native_trace
from .long_trace_records import NativeRecords
from .trace_features import QUEUE_TRACE_FILTER, QueueDepth, TraceFeatures


_EVENT = re.compile(
    r'^\s*(\d+)/(\d+)\s+(\d+)\.(\d{1,9}):\s+block:block_rq_issue:\s+'
    r'(\d+),(\d+)\s+(\S+)\s+\d+\s+\([^)]*\)\s+(\d+)\s+\+\s+(\d+)\b',
    re.MULTILINE,
)
_DURATION = 30
_MAX_BYTES = 8 * 1024 * 1024
_DEVICE_MAX_BYTES = 128 * 1024 * 1024
_BLKPARSE_FORMAT = r'ROW %T.%9t %p %D %a %d %S %n\n'
_DEVICE_ROW = re.compile(
    r'^ROW\s+(\d+)\.(\d{9})\s+(\d+)\s+(\d+),\s*(\d+)\s+'
    r'(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s*$'
)
_EXTENT = re.compile(r'^\s*\d+:\s*\d+\s*\.\.\s*\d+:\s*(\d+)\s*\.\.\s*(\d+):', re.MULTILINE)


def parse_trace(source, pid=None):
    rows = []
    matches = list(_EVENT.finditer(source))
    if len(matches) != source.count(': block:block_rq_issue:'):
        raise ValueError('无法识别此内核的块请求格式')
    for match in matches:
        tgid, tid, seconds, fraction, major, minor, flags, sector, count = match.groups()
        kind = flags.lstrip('F')[:1]
        if (pid is None or int(tgid) == pid) and kind in ('R', 'W') and int(count):
            rows.append((int(seconds) * 10**9 + int(fraction.ljust(9, '0')),
                         int(tid), f'{major}:{minor}', int(sector), int(count), kind))
    return sorted(rows, key=lambda row: row[0])


def parse_blktrace(lines, tids=None):
    rows = []
    stats_found = False
    skipped = False
    for line in lines:
        if line.startswith('Skips:'):
            stats = re.match(r'^Skips:\s+(\d+) forward \((\d+) -', line)
            stats_found |= stats is not None
            skipped |= stats is None or any(map(int, stats.groups()))
        if not line.startswith('ROW '):
            continue
        match = _DEVICE_ROW.fullmatch(line)
        if not match:
            raise ValueError('无法识别 blkparse 块请求格式')
        seconds, fraction, tid, major, minor, action, flags, sector, count = match.groups()
        tid = int(tid)
        kind = flags.lstrip('F')[:1]
        if action == 'D' and kind in ('R', 'W') and int(count) and (tids is None or tid in tids):
            rows.append((int(seconds) * 10**9 + int(fraction), tid, f'{major}:{minor}',
                         int(sector), int(count), kind))
    return sorted(rows, key=lambda row: row[0]), not stats_found or skipped


def _disk_node(path):
    info = os.stat(path)
    disk = Path('/sys/dev/block', f'{os.major(info.st_dev)}:{os.minor(info.st_dev)}').resolve()
    if not disk.is_dir():
        raise ValueError('挂载点没有可追踪的本地块设备')
    if (disk / 'partition').exists():
        disk = disk.parent
    node = Path('/dev') / disk.name
    if not node.is_block_device():
        raise ValueError(f'当前命名空间无法访问块设备 {node}')
    return node


def _thread_births(pid):
    births = {}
    for task in Path('/proc', str(pid), 'task').iterdir():
        try:
            fields = (task / 'stat').read_text().rsplit(')', 1)[1].split()
            births[int(task.name)] = int(fields[19])
        except FileNotFoundError:
            continue
    return births


def file_layout(path):
    """Return the disk ID and 512-byte sector ranges of an ext4 file."""
    source = Path(path)
    info = source.stat()
    if not S_ISREG(info.st_mode):
        raise ValueError('请选择普通文件')
    device = f'{os.major(info.st_dev)}:{os.minor(info.st_dev)}'
    fstype = subprocess.check_output(['/usr/bin/findmnt', '-n', '-o', 'FSTYPE', '-T', str(source)],
                                     text=True, timeout=5).strip()
    disk = Path('/sys/dev/block', device).resolve()
    if fstype != 'ext4' or not disk.is_dir():
        raise ValueError('按文件采集需要 Linux ext4 文件')
    start = 0
    if (disk / 'partition').is_file():
        start = int((disk / 'start').read_text())
        disk = disk.parent
    if str(disk).startswith('/sys/devices/virtual/'):
        raise ValueError('按文件采集需要直连块设备上的 ext4 文件')
    major, minor = map(int, (disk / 'dev').read_text().split(':'))
    mapping = subprocess.check_output(['/usr/sbin/filefrag', '-v', '-e', '-b512', str(source)],
                                      text=True, env={**os.environ, 'LC_ALL': 'C'}, timeout=10)
    extents = tuple(sorted((start + int(first), start + int(last) + 1)
                           for first, last in _EXTENT.findall(mapping)))
    extent_lines = (line for line in mapping.splitlines() if _EXTENT.match(line))
    if not extents or any(re.search(r'\b(delalloc|unknown_loc|unwritten|inline|shared|encoded)\b', line)
                          for line in extent_lines):
        raise ValueError('该文件没有可确认的磁盘扇区')
    return (info.st_dev, info.st_ino, info.st_size), (major, minor), extents


def file_requests(rows, device, extents):
    starts = [first for first, _ in extents]
    selected = []
    for row in rows:
        if row[2] != device:
            continue
        sector, count = row[3:5]
        index = bisect_left(starts, sector + count) - 1
        if index >= 0 and extents[index][1] > sector:
            selected.append(row)
    return selected


def mqsim_text(rows, device, origin=None):
    selected = [row for row in rows if row[2] == device]
    if not selected:
        raise ValueError('该设备没有可导出的读写请求')
    if origin is None:
        origin = selected[0][0]
    return ''.join(f'{stamp-origin} 0 {sector} {count} {int(kind == "R")}\n'
                   for stamp, _, _, sector, count, kind in selected)


def _perf():
    if 'microsoft' in os.uname().release.lower():
        # Ubuntu's /usr/bin/perf wrapper looks for the running Microsoft kernel.
        # The installed Linux perf binary works with the WSL tracepoint directly.
        installed = glob('/usr/lib/linux-tools-*/perf') + glob('/usr/lib/linux-tools/*/perf')
        if installed:
            return max(installed, key=lambda path: tuple(map(int, re.findall(r'\d+', path))))
    if Path('/usr/bin/perf').is_file():
        return '/usr/bin/perf'
    raise ValueError('未找到 perf。Ubuntu 可安装 linux-tools-generic。')


class BlockTrace:
    def __init__(self, key, path=None, whole_device=False, pid_devices=False, device_paths=()):
        self.key = key
        self.path = path
        self.whole_device = whole_device
        self.pid_devices = pid_devices
        self.device_paths = device_paths
        self.capture_devices = []
        self.attributed_threads = 0
        self.dropped = None
        self.status = '正在启动采集…'
        self.rows = []
        self.reads = 0
        self.devices = {}
        self.partial = False
        self.features = None
        self.queue_depth = {}
        self._stop = threading.Event()
        self._worker = threading.Thread(target=self._run, name='block-io-trace')

    def start(self):
        self._worker.start()

    def close(self):
        self._stop.set()

    @property
    def active(self):
        return self._worker.is_alive()

    def snapshot(self):
        active = self.active
        rows = self.rows
        origin = rows[0][0] if rows else 0
        return {'active': active, 'stopping': active and self._stop.is_set(),
                'status': self.status, 'count': len(rows), 'partial': self.partial, 'path': self.path,
                'whole_device': self.whole_device, 'dropped': self.dropped, 'reads': self.reads, 'writes': len(rows) - self.reads,
                'devices': self.devices, 'capture_devices': self.capture_devices,
                'attributed_threads': self.attributed_threads, 'features': self.features,
                'events': [(stamp - origin, tid, device, str(sector), count, kind)
                           for stamp, tid, device, sector, count, kind in rows[-100:]]}

    def _run(self):
        try:
            if os.geteuid() != 0:
                self.status = '等待 sudo 授权，请查看启动 ReDesk 的终端'
                with subprocess.Popen(['/usr/bin/sudo', '-v']) as authorization:
                    while authorization.poll() is None and not self._stop.wait(.1):
                        pass
                    if self._stop.is_set():
                        if authorization.poll() is None:
                            authorization.terminate()
                        self.status = '已取消采集'
                        return
                    if authorization.returncode:
                        raise ValueError('sudo 授权未完成，请从 Ubuntu 终端启动 ReDesk 后重试。')
            if self.path or self.pid_devices:
                self._device_capture()
                return
            perf = _perf()
            target = matching_process(self.key)
            pids = [target.pid, *(child.pid for child in target.children(recursive=True))]
            scope = ['-p', ','.join(map(str, pids))]
            command = [perf, 'record', '-q', '-B', '--max-size', f'{_MAX_BYTES // 1024**2}M',
                       '-e', 'block:block_rq_issue', '-c', '1', *scope, '-o', '-',
                       '--', '/bin/sh', '-c', 'echo REDESK_PERF_READY >&2; exec "$@"',
                       'perf-workload', '/usr/bin/timeout', str(_DURATION),
                       '/usr/bin/dd', 'of=/dev/null', 'bs=1', 'count=1', 'status=none']
            if os.geteuid() != 0:
                command[:0] = ['/usr/bin/sudo', '-n', '--']
            with tempfile.TemporaryFile() as data, tempfile.TemporaryFile() as errors:
                # Only perf is elevated; its binary output goes to an already open file.
                # Closing stdin ends perf's waiting workload and flushes recorded samples.
                with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=data, stderr=errors,
                                      env={**os.environ, 'LC_ALL': 'C'}) as child:
                    self.status = '正在启动 perf 采集…'
                    while child.poll() is None and not self._stop.wait(.02):
                        if b'REDESK_PERF_READY' in os.pread(errors.fileno(), 8192, 0):
                            self.status = f'perf 正在采集，最多 {_DURATION} 秒'
                    child.stdin.close()
                    result = child.wait()
                # GNU timeout returns 124 at the capture limit; perf propagates it.
                if result not in (0, 124, -signal.SIGTERM, 128 + signal.SIGTERM):
                    errors.seek(0)
                    message = errors.read(2048).decode('utf-8', 'replace').strip()
                    if message.startswith('sudo:'):
                        raise ValueError('sudo 未授权运行 perf，请重新开始采集。')
                    if 'not found for kernel' in message:
                        raise ValueError('未找到可用的 perf。Ubuntu 可安装 linux-tools-generic。')
                    raise ValueError(message or f'perf 采集失败（{result}）')
                data_size = data.seek(0, os.SEEK_END)
                data.seek(0)
                decoded = subprocess.run(
                    [perf, 'script', '--ns', '--show-lost-events', '-F', 'trace:pid,tid,time,event,trace', '-i', '-'],
                    stdin=data, capture_output=True, text=True, errors='replace', timeout=15,
                    env={**os.environ, 'LC_ALL': 'C'},
                )
                if decoded.returncode:
                    raise ValueError(decoded.stderr.strip() or 'perf 记录无法解码')
                rows = parse_trace(decoded.stdout)
                self.rows = rows
                errors.seek(0)
                capture_log = errors.read().decode(errors='replace')
                self.partial = data_size >= _MAX_BYTES or bool(re.search(
                    r'PERF_RECORD_LOST|\blost\s+[1-9]\d*|\b[1-9]\d*\s+(?:events|chunks) lost',
                    decoded.stdout + decoded.stderr + capture_log, re.IGNORECASE))
                self.status = '采集完成' if rows else '本次未观测到磁盘读写'
                if self.partial:
                    self.status = '记录达到大小上限或内核报告事件丢失，无法导出'
        except (OSError, ValueError, psutil.Error, subprocess.SubprocessError) as error:
            self.status = '采集失败：' + str(error)[:500]
        finally:
            command = native_trace.command('short_rows')
            if command and self.rows:
                try:
                    summary = native_trace.run(command, rows=self.rows)
                except (OSError, ValueError, subprocess.SubprocessError) as error:
                    self.status = '采集失败：' + str(error)[:500]
                    self.partial = True
                else:
                    self.devices = summary.pop('devices')
                    self.features = {**summary, 'queue_depth': self.queue_depth}
                    self.reads = self.features['reads']
            else:
                features = TraceFeatures()
                for stamp, _, device, sector, count, kind in self.rows:
                    features.add(stamp, device, sector, count, kind == 'R')
                self.features = {**features.snapshot(), 'queue_depth': self.queue_depth}
                self.reads = self.features['reads']
                self.devices = dict(Counter(row[2] for row in self.rows))


    def _device_capture(self):
        files = self.device_paths
        layout = None
        if self.pid_devices:
            target = matching_process(self.key)
            if not files:
                root = Path('/proc', str(target.pid), 'root')
                files = tuple(root / entry.path.lstrip('/') for entry in target.open_files())
        else:
            files = (self.path,)
            if not self.whole_device:
                layout = file_layout(self.path)

        nodes = set()
        for path in files:
            try:
                nodes.add(_disk_node(path))
            except (OSError, ValueError):
                if not self.pid_devices or self.device_paths:
                    raise
        if not nodes:
            raise ValueError('没有发现可追踪的块设备，请添加目标设备上的文件')
        self.capture_devices = sorted(map(str, nodes))
        births = _thread_births(target.pid) if self.pid_devices else None
        trace = ['/usr/sbin/blktrace', *QUEUE_TRACE_FILTER, '-o', '-', '-w', str(_DURATION)]
        for node in self.capture_devices:
            trace.extend(('-d', node))
        if os.geteuid() != 0:
            # Privilege is granted only to the installed collector, with fixed options.
            trace[:0] = ['/usr/bin/sudo', '-n', '--']
        environment = {**os.environ, 'LC_ALL': 'C'}
        size_limit = False
        with tempfile.TemporaryFile(dir='/dev/shm') as data, tempfile.TemporaryFile(dir='/dev/shm') as errors:
            with subprocess.Popen(trace, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=errors, env=environment) as child:
                self.status = f'正在启动 {len(nodes)} 台设备的 blktrace 采集…'
                stopped = None
                deadline = time.monotonic() + _DURATION + 10
                while True:
                    now = time.monotonic()
                    if stopped is None and (self._stop.is_set() or size_limit or now > deadline):
                        child.send_signal(signal.SIGINT)
                        stopped = now
                    if stopped is not None and now - stopped > 5:
                        child.kill()
                        raise ValueError('块设备采集未能正常停止')
                    if not select([child.stdout], [], [], .1)[0]:
                        continue
                    chunk = os.read(child.stdout.fileno(), 65536)
                    if not chunk:
                        break
                    if data.tell() == 0 and stopped is None:
                        self.status = f'blktrace 正在采集 {len(nodes)} 台设备，最多 {_DURATION} 秒'
                    remaining = _DEVICE_MAX_BYTES - data.tell()
                    data.write(chunk[:remaining])
                    size_limit |= len(chunk) > remaining
                result = child.wait(timeout=5)
            errors.seek(0)
            log = errors.read(8192).decode('utf-8', 'replace')
            lost = re.search(r'You have (\d+) .*dropped events', log)
            self.dropped = int(lost[1]) if lost else 0
            if size_limit:
                self.partial = True
                self.status = '原始采集达到 128 MiB 容量限制，无法导出'
                return
            if result:
                if self._stop.is_set():
                    self.partial = data.tell() > 0
                    self.status = '已取消采集'
                    return
                raise ValueError(log.strip()[-700:] or 'blktrace 执行失败')

            tids = None
            if births is not None:
                matching_process(self.key)
                end_births = _thread_births(target.pid)
                tids = {tid for tid, birth in births.items() if end_births.get(tid) == birth}
                self.attributed_threads = len(tids)
            # A buffered read can move the descriptor inherited by Rust past the first record.
            if not data.tell():
                self.partial = self.dropped > 0
                self.status = '采集已丢失事件，无法导出' if self.partial else '本次未观测到磁盘读写'
                return
            data.seek(0)
            command = native_trace.command('short_depth')
            if command:
                self.queue_depth = native_trace.run(command, stdin=data)
            else:
                depth = QueueDepth()
                decoder = NativeRecords(on_depth=depth.add)
                while chunk := data.read(1024 * 1024):
                    for _ in decoder.feed(chunk):
                        pass
                self.queue_depth = {f'{device >> 20}:{device & ((1 << 20)-1)}': summary
                                    for device, summary in depth.snapshot(finished=True).items()}
            data.seek(0)
            decoded = subprocess.run(['/usr/bin/blkparse', '-i', '-', '-a', 'issue', '-f', _BLKPARSE_FORMAT],
                                     stdin=data, capture_output=True, text=True, errors='replace',
                                     timeout=15, env=environment)
            if decoded.returncode:
                raise ValueError(decoded.stderr.strip() or 'blkparse 记录无法解码')
            rows, skipped = parse_blktrace(decoded.stdout.splitlines(), tids)

        self.partial = self.dropped > 0 or skipped or bool(re.search(r'\b(?:read|write|poll) failed', log))
        if layout:
            if file_layout(self.path) != layout:
                raise ValueError('采集期间文件或扇区映射发生变化，请重新采集')
            major, minor = layout[1]
            rows = file_requests(rows, f'{major}:{minor}', layout[2])
        self.rows = rows
        self.status = '采集完成' if rows else '本次未观测到符合范围的块读写'
        if self.partial:
            self.status = '采集不完整或缺少序列统计，无法导出'
