"""Cancellable environment inventory and checked freedesktop trash previews."""
import asyncio
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
from pathlib import Path
import secrets
import stat
import threading
import time

import psutil

from ..core.files import stat_identity, validate_plain_path
from ..platforms import system

_DAY = 86400
_WORKERS = 4
_PROTECTED = tuple(map(Path, (
    '/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/boot', '/etc',
    '/proc', '/sys', '/dev', '/run', '/var/lib',
)))
_ENVIRONMENTS = {'venv', 'conda', 'poetry', 'pipenv'}
_PRUNE = {'.git', '.hg', '.svn', 'node_modules', '.Trash', 'Trash'}


def _mounts():
    # st_dev alone cannot identify a bind mount on the same filesystem.
    return {
        Path(fields[4].replace(r'\040', ' ').replace(r'\011', '\t')
             .replace(r'\012', '\n').replace(r'\134', '\\'))
        for fields in (line.split() for line in Path('/proc/self/mountinfo').read_text().splitlines())
    }


def _live_paths():
    paths = {Path(value) for name in ('VIRTUAL_ENV', 'CONDA_PREFIX')
             if (value := os.environ.get(name)) and os.path.isabs(value)}
    for process in psutil.process_iter(['exe', 'cmdline']):
        for value in (process.info['exe'], *(process.info['cmdline'] or [])[:1]):
            if value and os.path.isabs(value):
                paths.add(Path(value))
    return paths


def _file_marker(path):
    try:
        return stat.S_ISREG(path.lstat().st_mode)
    except FileNotFoundError:
        return False


def _project_active(path, home, now):
    for parent in path.parents:
        if parent == home or parent == parent.parent:
            break
        if os.path.lexists(parent / '.git'):
            return True
        for name in ('pyproject.toml', 'requirements.txt', 'Pipfile', 'uv.lock', 'environment.yml'):
            try:
                if (parent / name).lstat().st_mtime >= now - 30 * _DAY:
                    return True
            except FileNotFoundError:
                continue
    return False


class PythonEnvironmentService:
    def __init__(self, home=None, recycle_path=None, on_progress=None):
        self._home = Path(home or Path.home())
        self._move = recycle_path or system.recycle
        self._progress = on_progress
        self._lock = threading.RLock()
        self._thread = None
        self._cancel = threading.Event()
        self._rows = {}
        self._previews = {}
        self._state = dict(job_id='', generation=0, busy=False, phase='idle',
                           files_seen=0, skipped=0, total=0, errors=[])

    def state(self):
        with self._lock:
            return {**self._state, 'errors': list(self._state['errors'])}

    def _emit(self):
        if self._progress:
            self._progress(self.state())

    def _locations(self):
        env = os.environ
        cache = Path(env.get('XDG_CACHE_HOME') or self._home / '.cache')
        data = Path(env.get('XDG_DATA_HOME') or self._home / '.local/share')
        return {
            Path(env.get('UV_CACHE_DIR') or cache / 'uv'): 'uv_cache',
            Path(env.get('PIP_CACHE_DIR') or cache / 'pip'): 'pip_cache',
        }, (
            Path(env.get('POETRY_VIRTUALENVS_PATH') or cache / 'pypoetry/virtualenvs'),
            Path(env.get('WORKON_HOME') or data / 'virtualenvs'),
        )

    def start(self, roots=None):
        if not Path('/proc/self/mountinfo').is_file():
            raise ValueError('Python 环境扫描仅支持 Linux')
        if roots is not None and (not isinstance(roots, list) or not roots or len(roots) > 32
                                  or any(not isinstance(root, str) or not os.path.isabs(root) for root in roots)):
            raise ValueError('请选择 1–32 个绝对路径目录')
        locations, stores = self._locations()
        requested = [Path(root) for root in roots] if roots else [self._home]
        checked = []
        for root in requested:
            path = validate_plain_path(root)
            if path == Path('/') or not path.is_dir() or any(path.is_relative_to(base) for base in _PROTECTED):
                raise ValueError('请选择可访问的普通目录，系统目录不可扫描')
            checked.append(path)
        if roots is None:
            conda = (*os.environ.get('CONDA_ENVS_PATH', '').split(os.pathsep), os.environ.get('CONDA_PREFIX'))
            configured = (*locations, *stores, *(Path(path) for path in conda if path))
            for path in configured:
                if path.is_absolute() and not path.is_relative_to(self._home) and os.path.lexists(path):
                    if not any(path.is_relative_to(base) for base in _PROTECTED):
                        checked.append(path)
        scoped = []
        for path in sorted(set(checked), key=lambda value: len(value.parts)):
            if not any(path.is_relative_to(root) for root in scoped):
                scoped.append(path)
        with self._lock:
            if self._state['busy']:
                raise ValueError('已有 Python 环境扫描正在运行')
            self._cancel = threading.Event()
            self._rows.clear()
            self._previews.clear()
            self._state.update(job_id=secrets.token_hex(8), generation=self._state['generation'] + 1,
                               busy=True, phase='scanning', files_seen=0, skipped=0, total=0, errors=[])
            self._thread = threading.Thread(target=self._run, args=(scoped, locations, stores),
                                            daemon=True, name='python-env-inventory')
            self._thread.start()
            return self.state()

    def cancel(self):
        self._cancel.set()
        return self.state()

    def shutdown(self):
        self._cancel.set()
        self.wait(timeout=1)

    def wait(self, timeout=None):
        thread = self._thread
        if thread is not None:
            thread.join(timeout)

    def rows(self, offset=0, limit=100, query='', kind='', sort='priority', descending=True):
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError('分页范围无效')
        if not isinstance(query, str) or not isinstance(kind, str):
            raise ValueError('无效的筛选条件')
        if sort not in ('path', 'kind', 'bytes', 'modified_at', 'priority') or type(descending) is not bool:
            raise ValueError('无效的排序条件')
        query = query.strip().casefold()
        with self._lock:
            results = sorted((row for row, _ in self._rows.values() if (not kind or row['kind'] == kind)
                              and query in row['path'].casefold()), key=lambda row: (-row['priority'], -row['bytes'], row['path']))
            if sort != 'priority' or not descending:
                results.sort(key=lambda row: row[sort].casefold() if sort == 'path' else row[sort], reverse=descending)
            return {'total': len(results), 'rows': [dict(row) for row in results[offset:offset+limit]]}

    def _run(self, roots, locations, stores):
        try:
            asyncio.run(self._walk(roots, locations, stores))
        except (OSError, ValueError) as error:
            with self._lock:
                self._state['errors'].append(str(error))
                self._state['phase'] = 'failed'
        finally:
            with self._lock:
                if self._state['phase'] != 'failed':
                    self._state['phase'] = 'cancelled' if self._cancel.is_set() else 'done'
                self._state['busy'] = False
            self._emit()

    async def _walk(self, roots, locations, stores):
        loop = asyncio.get_running_loop()
        now, live, mounts = time.time(), _live_paths(), _mounts()
        frontier = deque(roots)
        pending = set()
        last_emit = 0.0
        with ThreadPoolExecutor(max_workers=_WORKERS, thread_name_prefix='python-env-scan') as pool:
            while (frontier or pending) and not self._cancel.is_set():
                while frontier and len(pending) < _WORKERS and not self._cancel.is_set():
                    path = frontier.popleft()
                    pending.add(loop.run_in_executor(
                        pool, self._inspect, path, locations, stores, live, mounts, now,
                    ))
                if not pending:
                    break
                done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
                for future in done:
                    children, row, digest, files_seen, skips, errors = future.result()
                    frontier.extend(children)
                    with self._lock:
                        if row:
                            self._rows[row['id']] = (row, digest)
                        self._state['files_seen'] += files_seen
                        self._state['skipped'] += skips
                        self._state['errors'].extend(errors[:max(0, 50-len(self._state['errors']))])
                        self._state['total'] = len(self._rows)
                if time.monotonic() - last_emit >= 0.2:
                    self._emit()
                    last_emit = time.monotonic()

    def _inspect(self, path, locations, stores, live, mounts, now):
        try:
            if self._cancel.is_set():
                return [], None, '', 0, 0, []
            info = validate_plain_path(path).lstat()
            kind = locations.get(path)
            if not kind:
                if path.name == '__pycache__':
                    kind = 'pycache'
                elif not (path / 'conda-meta').is_symlink() and _file_marker(path / 'conda-meta/history'):
                    kind = 'conda'
                elif _file_marker(path / 'pyvenv.cfg'):
                    kind = ('poetry' if path.parent == stores[0] else 'pipenv'
                            if path.parent == stores[1] else 'venv')
            if kind:
                row, digest, seen, skips, errors = self._inventory(path, kind, info, live, mounts, now)
                return [], row, digest, seen, skips, errors
            with os.scandir(path) as entries:
                children = []
                files = 0
                for entry in entries:
                    if self._cancel.is_set():
                        break
                    if entry.is_dir(follow_symlinks=False):
                        child = path / entry.name
                        if entry.name not in _PRUNE and child not in mounts and child not in _PROTECTED:
                            children.append(child)
                    elif entry.is_file(follow_symlinks=False):
                        files += 1
            return children, None, '', files, 0, []
        except (OSError, ValueError) as error:
            return [], None, '', 0, 1, [f'{path}: {error}']

    def _inventory(self, path, kind, info, live, mounts, now, cancel=None):
        cancel = self._cancel if cancel is None else cancel
        manifest = hashlib.blake2b(digest_size=16)
        manifest.update(repr(stat_identity(info)).encode())
        total, latest, seen, skipped = 0, info.st_mtime, 0, 0
        errors = []
        directories = [path]
        owned = info.st_uid == os.getuid()
        cache_only = True
        inodes = set()
        while directories and not cancel.is_set():
            directory = directories.pop()
            try:
                with os.scandir(directory) as entries:
                    for entry in sorted(entries, key=lambda entry: entry.name):
                        if cancel.is_set():
                            break
                        child = directory / entry.name
                        try:
                            item = entry.stat(follow_symlinks=False)
                            if child in mounts or item.st_dev != info.st_dev:
                                raise ValueError('包含单独挂载点')
                            manifest.update(repr((str(child.relative_to(path)), item.st_mode,
                                                  item.st_uid, *stat_identity(item))).encode('utf-8', 'surrogateescape'))
                            latest = max(latest, item.st_mtime)
                            owned = owned and item.st_uid == os.getuid()
                            if stat.S_ISDIR(item.st_mode):
                                directories.append(child)
                                cache_only = False
                            elif stat.S_ISREG(item.st_mode):
                                seen += 1
                                cache_only = cache_only and child.suffix == '.pyc'
                                identity = (item.st_dev, item.st_ino)
                                if identity not in inodes:
                                    total += item.st_size
                                    inodes.add(identity)
                            elif stat.S_ISLNK(item.st_mode):
                                cache_only = False
                            else:
                                cache_only = False
                                raise ValueError('包含特殊文件')
                        except (OSError, ValueError) as error:
                            skipped += 1
                            if len(errors) < 50:
                                errors.append(f'{child}: {error}')
            except OSError as error:
                skipped += 1
                if len(errors) < 50:
                    errors.append(f'{directory}: {error}')

        env = kind in _ENVIRONMENTS
        expects_python = env and (kind != 'conda' or any((path / 'conda-meta').glob('python-[0-9]*.json')))
        interpreters = (path / 'bin/python', path / 'bin/python3', *(path / 'bin').glob('python3.*'))
        broken = (not any(item.is_file() and os.access(item, os.X_OK) for item in interpreters)
                  if expects_python else None)
        used = any(value.is_relative_to(path) for value in live)
        active = used or (_project_active(path, self._home, now) if env else now - latest < 30 * _DAY)
        stale = now - latest >= 30 * _DAY
        safe = (owned and path != self._home and path.is_relative_to(self._home)
                and path not in mounts and not any(path.is_relative_to(base) for base in _PROTECTED)
                and not any(part in _PRUNE or part.startswith(('.Trash-', '.redesk-vault-'))
                            for part in path.parts))
        recyclable = bool(safe and not active and stale and not skipped and not cancel.is_set()
                          and ((kind == 'venv' and broken) or (kind == 'pycache' and cache_only and seen)))
        priority = round(35 * min(total / 2**30, 1) + 25 * min(max(now-latest, 0) / (180*_DAY), 1)
                         + 25 * bool(broken) - 60 * active)
        evidence = ('当前进程使用或有近期项目活动' if active else '解释器缺失或不可执行' if broken
                    else 'uv 通过其原生命令维护缓存' if kind == 'uv_cache'
                    else '结构或缓存目录匹配')
        row = dict(id=hashlib.blake2b(os.fsencode(path), digest_size=12).hexdigest(),
                   path=str(path), kind=kind, bytes=total, modified_at=latest, broken=broken,
                   active=active, priority=max(0, min(100, priority)), evidence=evidence,
                   recyclable=recyclable)
        return row, manifest.hexdigest(), seen, skipped, errors

    def _recheck(self, row, digest):
        path = validate_plain_path(row['path'])
        fresh, current, *_ = self._inventory(path, row['kind'], path.lstat(), _live_paths(),
                                             _mounts(), time.time(), cancel=threading.Event())
        if current != digest or not fresh['recyclable']:
            raise ValueError('环境内容、归属或活动状态已变化，请重新扫描')
        return path

    def preview(self, id):
        if not isinstance(id, str):
            raise ValueError('无效的环境条目')
        with self._lock:
            item = self._rows.get(id)
            if self._state['busy'] or self._state['phase'] != 'done' or not item or not item[0]['recyclable']:
                raise ValueError('此条目只能查看，请使用完成的扫描结果')
            row, digest = item
            path = self._recheck(row, digest)
            token = secrets.token_urlsafe(24)
            self._previews = {token: (row, digest)}
            return dict(token=token, path=str(path), bytes=row['bytes'])

    def recycle(self, token, confirmed=False):
        if confirmed is not True or not isinstance(token, str):
            raise ValueError('必须确认回收预览')
        with self._lock:
            preview = self._previews.pop(token, None)
            if preview is None:
                raise ValueError('回收预览不存在或已失效')
            row, digest = preview
            path = self._recheck(row, digest)
            self._move(path)
            del self._rows[row['id']]
            self._state['generation'] += 1
            self._state['total'] = len(self._rows)
            return dict(path=str(path))
