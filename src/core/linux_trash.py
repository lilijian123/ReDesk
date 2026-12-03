"""Same-volume freedesktop Trash paths for app-managed recovery records."""
from contextlib import contextmanager
import ctypes
from datetime import datetime
import os
from pathlib import Path
import stat
from urllib.parse import quote_from_bytes

from .files import stat_identity, validate_plain_path


def _private_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = validate_plain_path(path).lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError(f'回收目录必须由当前用户独占：{path}')
    return path


def trash_destination(source, data_home):
    root = data_home / 'Trash'
    existing = next(path for path in (data_home, *data_home.parents) if path.exists())
    validate_plain_path(existing)
    data_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    validate_plain_path(data_home)
    device = source.lstat().st_dev
    top = None
    if data_home.stat().st_dev != device:
        from send2trash.plat_other import find_mount_point
        top = Path(find_mount_point(str(source)))
        if top.stat().st_dev != device:
            raise ValueError('无法定位同卷回收站')
        shared = top / '.Trash'
        # The shared directory is usable only as a sticky, real directory.
        try:
            mode = shared.lstat().st_mode
        except FileNotFoundError:
            mode = 0
        root = (shared / str(os.getuid()) if stat.S_ISDIR(mode) and mode & stat.S_ISVTX
                else top / f'.Trash-{os.getuid()}')
    if root == source or source in root.parents or root in source.parents:
        raise ValueError('不能回收回收站目录或其中的项目')
    _private_directory(root)
    files = _private_directory(root / 'files')
    _private_directory(root / 'info')
    if files.stat().st_dev != device:
        raise ValueError('回收目录与源文件不在同一卷')
    return files, top


def write_trash_info(target, source, top):
    relative = source.relative_to(top) if top else source
    info = trash_info_path(target)
    path = quote_from_bytes(os.fsencode(relative), safe='/')
    date = datetime.now().strftime('%Y-%m-%dT%H:%M:%S')
    descriptor = os.open(info, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, 'w', encoding='ascii', newline='\n') as stream:
        stream.write(f'[Trash Info]\nPath={path}\nDeletionDate={date}\n')
    return info


def trash_info_path(target):
    return target.parent.parent / 'info' / f'{target.name}.trashinfo'

@contextmanager
def _directory_fd(directory):
    flags = os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open('/', flags)
    try:
        for part in directory.parts[1:]:
            current = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = current
        yield fd
    finally:
        os.close(fd)


def move_trash_item(source, target, identity):
    with _directory_fd(source.parent) as src, _directory_fd(target.parent) as dst:
        current = os.stat(source.name, dir_fd=src, follow_symlinks=False)
        if stat_identity(current) != identity:
            raise ValueError('文件身份在移动前变化，请重新预览')
        if current.st_dev != os.fstat(dst).st_dev:
            raise ValueError('只允许在同卷内移动回收项目')
        # renameat2 with RENAME_NOREPLACE keeps restore and move atomic without clobber.
        rename = ctypes.CDLL(None, use_errno=True).renameat2
        rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
        rename.restype = ctypes.c_int
        if rename(src, os.fsencode(source.name), dst, os.fsencode(target.name), 1) != 0:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error), str(target))
