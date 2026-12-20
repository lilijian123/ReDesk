"""Run read-only Rust file operations while Python owns the workspace snapshot."""
import asyncio
from contextlib import suppress
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from threading import Event

from ...core.files import DirectorySnapshot, FileRecord, ScanProgress, _LINUX_VIRTUAL, free_disk_bytes


class UnsupportedNames(ValueError):
    """The Python path codec is needed for names that cannot be encoded as UTF-8."""


def available():
    return bool(os.environ.get('REDESK_NATIVE_SCANNER'))


async def _run(operation, options, cancel, progress=None, *, timeout=None, keep_partial=False):
    if cancel.is_set():
        return None
    with TemporaryDirectory(prefix='redesk-scanner-') as temporary:
        folder = Path(temporary)
        request, result, stop = (folder / name for name in ('request.json', 'result.json', 'stop'))
        if keep_partial:
            options['cancel_path'] = str(stop)
        try:
            with request.open('w', encoding='utf-8') as output:
                json.dump(options, output, ensure_ascii=False)
        except UnicodeEncodeError as error:
            raise UnsupportedNames() from error

        process = await asyncio.create_subprocess_exec(
            os.environ['REDESK_NATIVE_SCANNER'], '--native-scanner', operation, str(request), str(result),
            stdout=asyncio.subprocess.PIPE,
        )
        started = time.monotonic()
        stopped = None
        try:
            while True:
                now = time.monotonic()
                if cancel.is_set():
                    if not keep_partial:
                        return None
                    if stopped is None:
                        stop.touch()
                        stopped = now
                    elif now - stopped > 3:
                        return None
                if timeout is not None and now - started >= timeout:
                    raise OSError('系统目录扫描超时')
                try:
                    line = await asyncio.wait_for(process.stdout.readline(), timeout=.15)
                except asyncio.TimeoutError:
                    continue
                if not line:
                    raise OSError('原生文件工作进程提前退出')
                message = json.loads(line)
                if 'progress' in message:
                    if progress:
                        progress(message['progress'])
                    continue
                if await process.wait():
                    raise OSError('原生文件工作进程异常退出')
                if not message['ok']:
                    if message['error'] == '__redesk_non_utf8_path__':
                        raise UnsupportedNames()
                    raise ValueError(message['error'])
                with result.open(encoding='utf-8') as output:
                    return json.load(output)
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.terminate()
                await process.wait()


def scan(root, cancel, progress, minimum, exclusions, *, purpose=None, ignored_files=()):
    policy = None
    if purpose in ('cleanup', 'large', 'duplicates'):
        from ...core.cleanup import cleanup_rules, WEEK
        rules, _ = cleanup_rules(False, os.environ, Path.home().as_posix())
        policy = _policy(root, rules, time.time() - WEEK, purpose != 'cleanup')
        policy['large'] = purpose == 'large'
    system = root.is_relative_to('/usr')
    if system:
        from ...core.system_scan import _SCAN_FILE_LIMIT, _SCAN_SECONDS
    started = time.monotonic()
    data = asyncio.run(_run('scan', dict(
        root=str(root), minimum=minimum, policy=policy, ignored_files=list(map(str, ignored_files)),
        exclusions=sorted(map(str, exclusions)),
        virtual_paths=list(map(str, _LINUX_VIRTUAL)), limit=_SCAN_FILE_LIMIT if system else None,
    ), cancel, (lambda update: progress(ScanProgress(**update))) if progress else None,
        timeout=_SCAN_SECONDS if system else None, keep_partial=not system))
    if data is None:
        return None
    files = {entry[0]: FileRecord(root, *entry) for entry in data['files']}
    index = data.get('index')
    if index is not None:
        names = list(files)
        index = dict(purpose=purpose, matches={names[i]: key for key, ids in index['groups'].items() for i in ids},
                     large=tuple(files[names[i]] for i in index['large']))
    cancelled = cancel.is_set() or data['cancelled']
    return DirectorySnapshot(root, files, not (data['skipped'] or data['truncated'] or cancelled),
                             data['skipped'], tuple(data['errors']), cancelled, data['truncated'],
                             time.time(), time.monotonic() - started, free_disk_bytes(root),
                             tuple(data['directories']), 'rust', index)


def _policy(root, rules, cutoff, protected_only):
    from ...core.files import _LINUX_PROTECTED

    prefixes = [(str(Path(*parts)).rstrip('/') + '/', key, mode, risk == 'high')
                for parts in sorted(rules, key=len, reverse=True)
                for key, _, _, risk, _, mode, _ in rules[parts]]
    return dict(root=str(root).rstrip('/') + '/', cutoff=cutoff, protected_only=protected_only,
                rules=prefixes, system=list(map(str, _LINUX_PROTECTED)))


def classify(snapshot, rules, cutoff, protected_only, cancel):
    names = list(snapshot.files)
    policy = _policy(snapshot.root, rules, cutoff, protected_only)
    policy['files'] = [(name, snapshot.files[name].modified_ns) for name in names]
    matches = asyncio.run(_run('classify', policy, cancel or Event()))
    return None if matches is None else {names[i]: key for i, key in matches}


def duplicates(batch, cancel, progress, minimum, workers):
    from ...core.storage import DuplicateResult

    records = [record for record in batch.files.values() if record.size >= minimum]
    try:
        data = asyncio.run(_run('duplicates', dict(
            minimum=minimum, workers=workers, files=[
                (str(record.path), record.relative, *record.fingerprint, str(record.path).casefold())
                for record in records
            ],
        ), cancel, lambda update: progress(**update)))
    except UnsupportedNames:
        return None
    if data is None:
        return DuplicateResult(cancelled=True, snapshot_complete=batch.complete)
    groups = tuple(tuple(records[index] for index in group) for group in data.pop('groups'))
    return DuplicateResult(groups=groups, snapshot_complete=batch.complete, **data)


def matrix_snapshot(batch):
    return dict(roots=[dict(root=str(s.root), directories=s.directories,
                            files=[(r.relative, r.size, r.modified_ns) for r in s.files.values()])
                       for s in batch.snapshots])


def matrix(batch, cancel):
    try:
        return asyncio.run(_run('matrix', matrix_snapshot(batch), cancel))
    except UnsupportedNames:
        return None


def write_query_snapshot(host, fd, roots, groups, readonly):
    """Write only display data to a fresh, anonymous memfd owned by the Tauri host.

    v1: group JSON line followed by count × (<QqHHI> + UTF-8 relative path).
    The desktop keeps the original dev/inode/ctime and verifies all cleanup actions.
    """
    import struct

    if type(host) is not int or host < 1 or type(fd) is not int or fd < 0:
        raise ValueError('无效的文件索引句柄')
    name = '/memfd:redesk-file-index (deleted)'
    target = f'/proc/{host}/fd/{fd}'
    if os.readlink(target) != name:
        raise ValueError('文件索引只允许写入匿名内存')
    count = sum(len(group.records) for group in groups)
    if len(roots) > 65535 or len(groups) > 65536 or count > 1_200_000:
        return {'fallback': True}
    root_ids = {root: idx for idx, root in enumerate(roots)}
    reasons = {}
    pack = struct.Struct('<QqHHI').pack
    # No O_TRUNC: re-check the opened descriptor before writing a single byte.
    raw = os.open(target, os.O_WRONLY | os.O_CLOEXEC | os.O_NONBLOCK)
    with os.fdopen(raw, 'wb', buffering=262144) as output:
        info = os.fstat(raw)
        if (os.readlink(f'/proc/self/fd/{raw}') != name or info.st_uid != os.getuid()
                or info.st_nlink or info.st_size):
            raise ValueError('文件索引句柄已失效')
        try:
            for group in groups:
                header = dict(id=group.key, name=group.name, category=group.category,
                              risk=group.risk, reason=group.reason, recommended=group.recommended,
                              keep_one=group.keep_one, count=len(group.records))
                output.write(json.dumps(header, ensure_ascii=False).encode() + b'\n')
                for index, record in enumerate(group.records):
                    if index % 1024 == 0 and output.tell() > 128 * 1024**2:
                        return {'fallback': True}
                    reason = readonly.get(record)
                    reason_id = reasons.setdefault(reason, len(reasons) + 1) if reason is not None else 0
                    path = record.relative.encode('utf-8')
                    output.write(pack(record.size, record.modified_ns, root_ids[record.root], reason_id, len(path)))
                    output.write(path)
        except (UnicodeEncodeError, struct.error):
            return {'fallback': True}
    return dict(version=1, roots=list(map(str, roots)), groups=len(groups), count=count, reasons=list(reasons))
