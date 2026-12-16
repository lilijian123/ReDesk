"""Read-only requests to the host's process snapshot over the existing stdio pair."""
from concurrent.futures import Future, TimeoutError
from threading import Lock


class ProcessHost:
    def __init__(self, write):
        self._write = write
        self._lock = Lock()
        self._pending = {}
        self._seq = 0
        self._closed = False

    def call(self, action, payload=None):
        with self._lock:
            if self._closed:
                raise ValueError('进程监测服务已关闭')
            if len(self._pending) >= 32:
                raise ValueError('进程监测请求过多，请稍后重试')
            self._seq += 1
            seq = self._seq
            self._pending[seq] = future = Future()
        try:
            self._write({'event': 'process-read', 'seq': seq, 'action': action,
                         'payload': payload or {}})
            reply = future.result(timeout=5)
        except TimeoutError as error:
            raise ValueError('进程快照读取超时') from error
        finally:
            with self._lock:
                self._pending.pop(seq, None)
        if not reply['ok']:
            raise ValueError(reply['error'])
        return reply['data']

    def receive(self, message):
        with self._lock:
            future = self._pending.pop(message['process_reply'], None)
        if future is not None:
            future.set_result(message)

    def close(self):
        # Wake blocked workers before the desktop thread pools are joined.
        with self._lock:
            self._closed = True
            pending, self._pending = self._pending, {}
        for future in pending.values():
            future.set_exception(ValueError('进程监测服务已关闭'))
