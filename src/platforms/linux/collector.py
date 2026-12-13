#!/usr/bin/python3 -IS
"""Standalone blktrace entry point. The installed copy runs isolated, without project imports."""
import os
from pathlib import Path
import re
import signal
import subprocess
import sys


HELPER = Path(f'/usr/local/sbin/redesk-blktrace-{os.getuid()}')
_FILTER = ('-a', 'queue', '-a', 'issue', '-a', 'complete', '-a', 'requeue')


def arguments(options, devices):
    return [*options, *(part for node in devices for part in ('-d', node))]


def command(options, devices):
    args = arguments(options, devices)
    if os.geteuid() != 0 and HELPER.is_file():
        return ['/usr/bin/sudo', '-n', '--', str(HELPER), *args]
    prefix = ['/usr/bin/sudo', '-n', '--'] if os.geteuid() != 0 else []
    return [*prefix, '/usr/sbin/blktrace', *_FILTER, '-o', '-', *args]


def stop(child):
    # sudo may ignore SIGINT from its own process group. Keep the original tty
    # for authentication and send the interrupt from a separate session.
    if child.args[0] == '/usr/bin/sudo':
        subprocess.run(['/bin/kill', '-INT', str(child.pid)], start_new_session=True,
                       stderr=subprocess.DEVNULL, check=False)
    else:
        child.send_signal(signal.SIGINT)


def checked_arguments(args):
    if args[:2] == ['-w', '30']:
        options, rest = args[:2], args[2:]
    elif (len(args) >= 4 and args[0] == '-b' and args[2] == '-n'
          and args[1].isdecimal() and 4 <= int(args[1]) <= 4096
          and args[3].isdecimal() and 2 <= int(args[3]) <= 32):
        options, rest = ['-b', str(int(args[1])), '-n', str(int(args[3]))], args[4:]
    else:
        raise ValueError('无效的采集参数')
    devices = rest[1::2]
    if not devices or rest[::2] != ['-d'] * len(devices) or len(set(devices)) != len(devices):
        raise ValueError('请选择不重复的块设备')
    for node in devices:
        if (not re.fullmatch(r'/dev/[A-Za-z0-9_.+-]+', node)
                or not (Path('/sys/block') / Path(node).name).is_dir()
                or Path(node).is_symlink() or not Path(node).is_block_device()):
            raise ValueError('仅支持本机整盘块设备')
    return ['/usr/sbin/blktrace', *_FILTER, '-o', '-', *arguments(options, devices)]


if __name__ == '__main__':
    os.chdir('/')
    try:
        argv = checked_arguments(sys.argv[1:])
    except ValueError as error:
        sys.exit(str(error))
    os.execve(argv[0], argv, {'LC_ALL': 'C'})
