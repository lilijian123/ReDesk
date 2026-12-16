"""Private JSON Lines transport for stateful Linux monitor workers."""
import json
import os
import shutil
import subprocess
from threading import Lock


def available():
    command = os.environ.get('REDESK_NATIVE_MONITOR')
    return bool(command and shutil.which(command))


class Worker:
    def __init__(self, domain):
        self._domain = domain
        self._process = None
        self._closed = False
        self._lock = Lock()

    def call(self, action, payload=None):
        with self._lock:
            if self._closed:
                raise ValueError('系统监测服务已关闭')
            if self._process is None:
                self._process = subprocess.Popen(
                    [os.environ['REDESK_NATIVE_MONITOR'], '--native-monitor', self._domain],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding='utf-8',
                )
            process = self._process
            try:
                process.stdin.write(json.dumps({'action': action, 'payload': payload or {}},
                                               ensure_ascii=True, allow_nan=False) + '\n')
                process.stdin.flush()
                line = process.stdout.readline()
            except (BrokenPipeError, OSError) as error:
                raise ValueError('系统监测工作进程已退出') from error
            if not line:
                raise ValueError('系统监测工作进程已退出')
            reply = json.loads(line)
            if not reply['ok']:
                raise ValueError(reply['error'])
            return reply['data']

    def close(self):
        with self._lock:
            self._closed = True
            if self._process is not None:
                process = self._process
                try:
                    process.stdin.close()
                    process.wait(timeout=2)
                except (BrokenPipeError, subprocess.TimeoutExpired):
                    if process.poll() is None:
                        process.terminate()
                    process.wait()
                finally:
                    process.stdout.close()
                    self._process = None
