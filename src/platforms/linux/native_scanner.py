"""Run read-only Rust file operations while Python owns the workspace snapshot."""
import asyncio
from contextlib import suppress
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time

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


def scan(root, cancel, progress, minimum, exclusions):
    system = root.is_relative_to('/usr')
    if system:
        from ...core.system_scan import _SCAN_FILE_LIMIT, _SCAN_SECONDS
    started = time.monotonic()
    data = asyncio.run(_run('scan', dict(
        root=str(root), minimum=minimum, exclusions=sorted(map(str, exclusions)),
        virtual_paths=list(map(str, _LINUX_VIRTUAL)), limit=_SCAN_FILE_LIMIT if system else None,
    ), cancel, (lambda update: progress(ScanProgress(**update))) if progress else None,
        timeout=_SCAN_SECONDS if system else None, keep_partial=not system))
    if data is None:
        return None
    files = {entry[0]: FileRecord(root, *entry) for entry in data['files']}
    cancelled = cancel.is_set() or data['cancelled']
    return DirectorySnapshot(root, files, not (data['skipped'] or data['truncated'] or cancelled),
                             data['skipped'], tuple(data['errors']), cancelled, data['truncated'],
                             time.time(), time.monotonic() - started, free_disk_bytes(root),
                             tuple(data['directories']), 'rust')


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


def matrix(batch, cancel):
    from ...core.batch import record_key

    chars = set()
    roots = []
    for snapshot in batch.snapshots:
        root = str(snapshot.root)
        files = [(record.relative, record.size, record.modified_ns, record_key(record))
                 for record in snapshot.files.values()]
        for name in (root, *snapshot.directories):
            if not name.isascii():
                chars.update(char for char in name if not char.isascii())
        for relative, *_ in files:
            if not relative.isascii():
                chars.update(char for char in relative if not char.isascii())
        roots.append(dict(root=root, directories=snapshot.directories, files=files))
    try:
        return asyncio.run(_run('matrix', dict(
            roots=roots, casefold={char: char.casefold() for char in chars if char.casefold() != char},
        ), cancel))
    except UnsupportedNames:
        return None
