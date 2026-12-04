"""Unprivileged, bounded directory scans of the Linux /usr tree."""
import asyncio
from dataclasses import asdict
import json
import os
from pathlib import Path
import resource
import sys
from tempfile import TemporaryDirectory

from .files import DirectorySnapshot, FileRecord, ScanProgress, scan_directory, validate_plain_path

_SCAN_FILE_LIMIT = 250_000
_SCAN_SECONDS = 120


def run_worker(root, destination, minimum_bytes, exclusions='[]'):
    root = validate_plain_path(root)
    if os.geteuid() == 0 or not root.is_relative_to('/usr'):
        raise ValueError('系统目录扫描仅支持普通用户读取 /usr')
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    if soft == resource.RLIM_INFINITY or soft > 64:
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, hard))

    def publish(progress):
        print(json.dumps(asdict(progress), ensure_ascii=False), flush=True)

    snapshot = scan_directory(root, limit=_SCAN_FILE_LIMIT, progress=publish,
                              backend='python', minimum_bytes=minimum_bytes, workers=3,
                              exclude_paths=frozenset(map(Path, json.loads(exclusions))))
    with Path(destination).open('x', encoding='utf-8') as output:
        metadata = {name: getattr(snapshot, name) for name in snapshot.__dataclass_fields__
                    if name not in ('root', 'files')}
        json.dump({'snapshot': metadata, 'files': [
            [item.relative, item.size, item.modified_ns, item.device, item.inode, item.ctime_ns]
            for item in snapshot.files.values()
        ]}, output, ensure_ascii=False)


async def scan_system_directory(root, cancel, progress, minimum_bytes, exclude_paths=()):
    with TemporaryDirectory(prefix='redesk-system-scan-') as temporary:
        target = Path(temporary) / 'snapshot.json'
        entry = ['--scan-worker'] if getattr(sys, 'frozen', False) else ['-m', 'src.core.system_scan']
        process = await asyncio.create_subprocess_exec(
            sys.executable, *entry, str(root), str(target), str(minimum_bytes),
            json.dumps(sorted(map(str, exclude_paths))),
            stdout=asyncio.subprocess.PIPE, start_new_session=True,
        )
        loop = asyncio.get_running_loop()
        deadline = loop.time() + _SCAN_SECONDS
        try:
            while not cancel.is_set() and loop.time() < deadline:
                try:
                    line = await asyncio.wait_for(process.stdout.readline(), timeout=0.2)
                except asyncio.TimeoutError:
                    continue
                if not line:
                    break
                if progress:
                    progress(ScanProgress(**json.loads(line)))
            if cancel.is_set():
                return None
            if loop.time() >= deadline:
                raise OSError('系统目录扫描超时')
            if await process.wait():
                raise OSError('系统目录扫描进程失败')
            result = json.loads(target.read_text(encoding='utf-8'))
            files = {row[0]: FileRecord(root, *row) for row in result['files']}
            metadata = result['snapshot']
            for field in ('directories', 'errors'):
                metadata[field] = tuple(metadata[field])
            return DirectorySnapshot(root, files, **metadata)
        finally:
            if process.returncode is None:
                process.terminate()
                await process.wait()


if __name__ == '__main__':
    run_worker(sys.argv[1], sys.argv[2], int(sys.argv[3]), *sys.argv[4:])
