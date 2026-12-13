"""Read-only probes for optional Linux desktop tools."""
import os
import shutil
import subprocess
import sys


def _probe(command, failure='unusable'):
    env = os.environ.copy()
    if getattr(sys, 'frozen', False):
        # Run the host's tool with host libraries, not PyInstaller's.
        if 'LD_LIBRARY_PATH_ORIG' in env:
            env['LD_LIBRARY_PATH'] = env['LD_LIBRARY_PATH_ORIG']
        else:
            env.pop('LD_LIBRARY_PATH', None)
    try:
        status = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                stderr=subprocess.DEVNULL, timeout=2, check=False, env=env)
        return 'ready' if status.returncode == 0 else failure
    except FileNotFoundError:
        return 'missing'
    except (OSError, subprocess.TimeoutExpired):
        return 'unusable'


def linux_tool_status():
    blktrace, blkparse = shutil.which('blktrace'), shutil.which('blkparse')
    perf, fio = shutil.which('perf'), shutil.which('fio')
    return {
        'blktrace': ('ready' if blkparse else 'unusable') if blktrace else 'missing',
        'filefrag': 'ready' if shutil.which('filefrag') else 'missing',
        'perf': _probe([perf, '--version']) if perf else 'missing',
        'fio': _probe([fio, '--cmdhelp=rw']) if fio else 'missing',
        'python3-apt': _probe(['/usr/bin/python3', '-I', '-c', 'import apt'], failure='missing'),
    }
