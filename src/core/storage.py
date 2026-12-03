"""只读空间统计和分阶段内容比对，不提供自动删除。"""
from collections import defaultdict, deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
import hashlib
import os
import shutil
from pathlib import Path
import stat
import threading

from .files import FileRecord, validate_plain_path, validate_record
from ..platforms import system


@dataclass
class UsageResult:
    logical_bytes: int = 0
    allocated_bytes: int = 0
    slack_bytes: int = 0
    saved_bytes: int = 0
    unique_files: int = 0
    hardlinks: int = 0
    small_files: int = 0
    skipped: int = 0
    cancelled: bool = False
    snapshot_complete: bool = True
    directories: dict = field(default_factory=dict)
    buckets: list = field(default_factory=lambda: [0] * 5)
    errors: list = field(default_factory=list)
    volume: object = None

    @property
    def complete(self):
        return self.snapshot_complete and not self.cancelled and not self.skipped


@dataclass
class DuplicateResult:
    groups: tuple = ()
    hardlinks: int = 0
    skipped: int = 0
    checked: int = 0
    cancelled: bool = False
    snapshot_complete: bool = True
    errors: list = field(default_factory=list)

    @property
    def redundant_bytes(self):
        return sum(group[0].size * (len(group) - 1) for group in self.groups)

    @property
    def complete(self):
        return self.snapshot_complete and not self.cancelled and not self.skipped


class Cancelled(Exception):
    """停止当前读取，不将未确认内容计为重复。"""


def live_record(record, check_parents=True):
    root = Path(os.path.abspath(record.root))
    path = Path(os.path.abspath(record.path))
    if path.relative_to(root).as_posix() != record.relative:
        raise ValueError('文件路径与快照不一致')
    if check_parents:
        validate_plain_path(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or system.is_link(info):
        raise ValueError('不读取链接或特殊文件')
    live = FileRecord.from_stat(path, root, info)
    if live.observation != record.observation or (record.inode and live.fingerprint != record.fingerprint):
        raise ValueError('文件已变化，请重新扫描')
    if not live.inode:
        raise ValueError('无法确认文件身份')
    return live


@contextmanager
def checked_file(record, cancel, metadata=False):
    if cancel.is_set():
        raise Cancelled()
    live = live_record(record)
    flags = os.O_RDONLY | getattr(os, 'O_BINARY', 0) | getattr(os, 'O_NOFOLLOW', 0)
    opened = system.open_metadata(live.path) if metadata else os.fdopen(os.open(live.path, flags), 'rb')
    with opened as stream:
        current = FileRecord.from_stat(live.path, live.root, os.fstat(stream.fileno()))
        if current.fingerprint != live.fingerprint:
            raise ValueError('文件身份在打开时发生变化')
        yield stream, live
        current = FileRecord.from_stat(live.path, live.root, os.fstat(stream.fileno()))
        if current.fingerprint != live.fingerprint:
            raise ValueError('文件在读取过程中发生变化')
        # 结束时核对路径身份；已打开句柄的前后身份和时间必须同时稳定。
        live_record(live, check_parents=False)


def note_error(result, record, error):
    result.skipped += 1
    if len(result.errors) < 8:
        result.errors.append(f'{record.relative}：{error}')


def analyze_usage(snapshot, cancel=None, progress=None):
    cancel = cancel or threading.Event()
    result = UsageResult(snapshot_complete=snapshot.complete)
    try:
        result.volume = shutil.disk_usage(snapshot.root)
    except OSError:
        pass
    seen = set()
    total = len(snapshot.files)
    for index, record in enumerate(snapshot.files.values()):
        if cancel.is_set():
            break
        try:
            with checked_file(record, cancel, metadata=True) as (stream, live):
                allocated = system.allocated_bytes(stream)
            identity = live.device, live.inode
            if identity in seen:
                result.hardlinks += 1
                continue
            seen.add(identity)
            result.unique_files += 1
            result.logical_bytes += live.size
            result.allocated_bytes += allocated
            result.slack_bytes += max(0, allocated - live.size)
            result.saved_bytes += max(0, live.size - allocated)
            result.small_files += live.size < 1024 * 1024
            bucket = next((i for i, limit in enumerate((4096, 1024**2, 10 * 1024**2, 100 * 1024**2))
                           if live.size < limit), 4)
            result.buckets[bucket] += 1
            key = live.relative.split('/')[0] + '/' if '/' in live.relative else '根目录文件'
            entry = result.directories.setdefault(key, [0, 0, 0])
            entry[0] += live.size
            entry[1] += allocated
            entry[2] += 1
        except Cancelled:
            break
        except (OSError, ValueError) as error:
            note_error(result, record, error)
        if progress and index % 64 == 0:
            progress('读取分配空间', index + 1, total)
    result.cancelled = cancel.is_set()
    result.directories = dict(sorted(result.directories.items(), key=lambda item: -item[1][1]))
    return result


SAMPLE_BYTES = 16 * 1024
SMALL_FULL_BYTES = 64 * 1024


def file_digest(record, cancel, sample):
    digest = hashlib.blake2b(digest_size=32)
    with checked_file(record, cancel) as (stream, live):
        if sample and live.size > SMALL_FULL_BYTES:
            tail = live.size - SAMPLE_BYTES
            for offset in (0, tail // 2, tail):
                if cancel.is_set():
                    raise Cancelled()
                stream.seek(offset)
                digest.update(stream.read(SAMPLE_BYTES))
        else:
            while True:
                if cancel.is_set():
                    raise Cancelled()
                block = stream.read(1024 * 1024)
                if not block:
                    break
                digest.update(block)
    return digest.digest(), live


def _hash_files(records, cancel, sample, executor, workers):
    def read(record):
        try:
            digest, live = file_digest(record, cancel, sample)
            return digest, live, None
        except (OSError, ValueError, Cancelled) as error:
            return None, record, error

    if workers == 1:
        for record in records:
            if cancel.is_set(): break
            yield read(record)
        return
    remaining, pending = iter(records), deque()
    try:
        while not cancel.is_set():
            while len(pending) < workers * 2:
                record = next(remaining, None)
                if record is None: break
                pending.append(executor.submit(read, record))
            if not pending: break
            yield pending.popleft().result()
    finally:
        for future in pending: future.cancel()


def find_duplicates(snapshot, cancel=None, progress=None, *, minimum_bytes=1, workers=None):
    if minimum_bytes < 1:
        raise ValueError('最小文件大小必须大于0')
    cancel = cancel or threading.Event()
    result = DuplicateResult(snapshot_complete=snapshot.complete)
    sizes = defaultdict(list)
    for record in snapshot.files.values():
        if cancel.is_set():
            result.cancelled = True
            return result
        if record.size >= minimum_bytes:
            sizes[record.size].append(record)
    candidates = []
    for group in sizes.values():
        if len(group) < 2:
            continue
        identities, unique = set(), []
        for record in sorted(group, key=lambda item: str(item.path).casefold()):
            identity = record.device, record.inode
            if record.inode and record.device:
                if identity in identities:
                    result.hardlinks += 1
                    continue
                identities.add(identity)
            unique.append(record)
        if len(unique) > 1:
            candidates.extend(unique)
    samples = defaultdict(list)
    hashes = defaultdict(list)
    seen = set()
    if workers is None:
        roots = snapshot.roots if hasattr(snapshot, 'roots') else (snapshot.root,)
        workers = min((system.duplicate_workers(root) for root in roots), default=1)
    if type(workers) is not int or not 1 <= workers <= 4:
        raise ValueError('内容比对并发数应为1至4')
    workers = min(workers, os.cpu_count() or 1, max(1, len(candidates)))
    # One open for head/middle/tail sampling; bounded work avoids a future per file.
    with ThreadPoolExecutor(max_workers=workers) as executor:
        for sample, stage in ((True, '筛选内容指纹'), (False, '完整内容校验')):
            records = (sorted(candidates, key=lambda record: str(record.path).casefold()) if sample else
                       [record for group in samples.values() if len(group) > 1 for record in group])
            if progress: progress(stage, 0, len(records))
            for index, (digest, live, error) in enumerate(_hash_files(records, cancel, sample, executor, workers)):
                if isinstance(error, Cancelled):
                    cancel.set()
                    break
                if error is not None:
                    note_error(result, live, error)
                elif sample:
                    identity = live.device, live.inode
                    if identity in seen:
                        result.hardlinks += 1
                    else:
                        seen.add(identity)
                        target = hashes if live.size <= SMALL_FULL_BYTES else samples
                        target[(live.size, digest)].append(live)
                        result.checked += 1
                else:
                    hashes[(live.size, digest)].append(live)
                if progress and (index % 16 == 0 or index + 1 == len(records)):
                    progress(stage, index + 1, len(records))
            if cancel.is_set(): break
    confirmed = []
    for group in hashes.values():
        if len(group) < 2 or cancel.is_set():
            continue
        valid = []
        for record in group:
            try:
                valid.append(validate_record(record.root, record))
            except (OSError, ValueError) as error:
                note_error(result, record, error)
        if len(valid) > 1:
            confirmed.append(tuple(sorted(valid, key=lambda record: str(record.path).casefold())))
    result.cancelled = cancel.is_set()
    result.groups = () if result.cancelled else tuple(sorted(
        confirmed, key=lambda group: (-group[0].size * (len(group) - 1), group[0].relative)))
    return result
