"""Stdio transport for the existing desktop business services."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import os
from pathlib import Path
import sys
import threading

from src.core import ai
from src.demo.workload import run_workload
from src.desktop.api import DesktopApi


def serve(settings_dir, host_pid=None):
    settings_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    ai.SECRET_ROOT = settings_dir
    protected = (host_pid, os.getppid()) if getattr(sys, "frozen", False) else (host_pid,)
    output = sys.stdout
    write_lock = threading.Lock()
    with contextlib.redirect_stdout(sys.stderr):
        api = DesktopApi(settings_dir=settings_dir, protected_pids=protected)

        def write(message):
            line = json.dumps(message, ensure_ascii=False, allow_nan=False)
            with write_lock:
                output.write(line + '\n')
                output.flush()

        def send(id, reply):
            write({'id': id, 'reply': reply})

        stop_events = threading.Event()

        def publish():
            last = None
            while not stop_events.is_set():
                snapshot = api.call('state')
                if not snapshot['ok']:
                    return
                state = snapshot['data']
                if state != last:
                    try:
                        write({'event': 'python-state', 'payload': state})
                    except OSError:
                        return
                    last = state
                selected = state['memory'].get('selected') or {}
                trace = selected.get('block_trace') or {}
                busy = (trace.get('active') or trace.get('stopping')
                        or any(item['status'] in ('starting', 'running', 'stopping')
                               or item['export']['status'] == 'running'
                               for item in state.get('long_trace', {}).get('sessions', ()))
                        or state.get('python_environments', {}).get('busy')
                        or state['apps'].get('busy') or state['dependencies'].get('busy')
                        or any(item['busy'] or item['duplicates']['busy']
                               for item in state['files']['workspaces'].values()))
                if stop_events.wait(0.2 if busy else 0.5):
                    return

        def dispatch(id, action, payload):
            if action in ('_trace_text', '_long_trace_fio_source'):
                try:
                    if action == '_trace_text':
                        data = api._processes.block_trace_export(**payload)
                    elif api._long_trace is not None:
                        data = api._long_trace.fio_source(**payload)
                    else:
                        raise ValueError('长期块 I/O 采集仅支持 Linux')
                    reply = {'ok': True, 'data': data}
                except (OSError, ValueError, TypeError, RuntimeError) as error:
                    reply = {'ok': False, 'error': str(error)}
            else:
                key = payload.get('key') if isinstance(payload, dict) else None
                if (action in ('process_stop', 'process_limit_apply')
                        and isinstance(key, list) and key and key[0] in protected):
                    reply = {'ok': False, 'error': '不能结束或限制 ReDesk 宿主进程'}
                else:
                    if action == 'process_stop' and isinstance(payload, dict):
                        payload.update(force=False, descendants=False)
                    reply = api.call(action, payload)
            send(id, reply)

        publisher = threading.Thread(target=publish, name='desktop-state-events', daemon=True)
        publisher.start()
        shutdown_id = None
        try:
            with (ThreadPoolExecutor(max_workers=1, thread_name_prefix='desktop-actions') as actions,
                  ThreadPoolExecutor(max_workers=1, thread_name_prefix='desktop-controls') as controls):
                for line in sys.stdin:
                    request = json.loads(line)
                    id, action, payload = request['id'], request['action'], request['payload']
                    if action == '_stop_sidecar':
                        shutdown_id = id
                        break
                    control = action in ('state', 'scan_cancel', 'duplicates_cancel', 'python_env_cancel')
                    (controls if control else actions).submit(dispatch, id, action, payload)
        finally:
            stop_events.set()
            publisher.join()
            api._shutdown()
        if shutdown_id is not None:
            send(shutdown_id, {'ok': True, 'data': None})


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--settings-dir', type=Path)
    parser.add_argument('--host-pid', type=int)
    parser.add_argument('--demo-workload', type=Path)
    parser.add_argument('--scan-worker', nargs=4)
    parser.add_argument('--long-trace-worker', nargs=2)
    parser.add_argument('--duration', type=float, default=120)
    args = parser.parse_args()
    if getattr(sys, 'frozen', False):
        if 'LD_LIBRARY_PATH_ORIG' in os.environ:
            os.environ['LD_LIBRARY_PATH'] = os.environ['LD_LIBRARY_PATH_ORIG']
        else:
            os.environ.pop('LD_LIBRARY_PATH', None)
    if args.long_trace_worker:
        from src.platforms.linux.long_trace import run_worker
        run_worker(*args.long_trace_worker)
    elif args.scan_worker:
        from src.core.system_scan import run_worker
        root, target, minimum, exclusions = args.scan_worker
        run_worker(root, target, int(minimum), exclusions)
    elif args.demo_workload:
        # The workload is a separate instance of the same bundled program.
        run_workload(args.demo_workload, args.duration)
    elif args.settings_dir:
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            parser.error('请以普通用户启动 ReDesk')
        serve(args.settings_dir, args.host_pid)
    else:
        parser.error('expected --settings-dir or --demo-workload')
