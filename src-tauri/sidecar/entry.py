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
from src.desktop.state_stream import publication


def serve(settings_dir, host_pid=None):
    settings_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    ai.SECRET_ROOT = settings_dir
    protected = (host_pid,) if host_pid is not None else ()
    if getattr(sys, 'frozen', False):
        protected += (os.getppid(),)
    output = sys.stdout
    write_lock = threading.Lock()
    with contextlib.redirect_stdout(sys.stderr):
        def write(message):
            line = json.dumps(message, ensure_ascii=False, allow_nan=False)
            with write_lock:
                output.write(line + '\n')
                output.flush()

        process_host = None
        if sys.platform.startswith('linux') and os.getenv('REDESK_PROCESS_HOST') == '1':
            from src.platforms.linux.process_host import ProcessHost
            process_host = ProcessHost(write)
        api = DesktopApi(settings_dir=settings_dir, protected_pids=protected,
                         process_host=process_host, file_host=host_pid)

        def send(id, reply):
            try:
                write({'id': id, 'reply': reply})
            except (ValueError, TypeError):
                write({'id': id, 'reply': {'ok': False, 'error': '桌面数据格式异常，请检查采集记录'}})

        incremental = os.environ.get('REDESK_STATE_STREAM') == '1'
        stop_events = threading.Event()
        publish_now = threading.Event()
        refresh_stream = threading.Event()

        def publish():
            last = None
            while not stop_events.is_set():
                publish_now.clear()
                if refresh_stream.is_set():
                    refresh_stream.clear()
                    last = None
                snapshot = api.call('_stream_state' if incremental else 'state')
                if not snapshot['ok']:
                    # Don't freeze the UI on an old sample after a transient read error.
                    if incremental and last is not None:
                        write({'event': 'python-stream-error', 'payload': snapshot['error']})
                    last = None
                    publish_now.wait(1)
                    continue
                state = snapshot['data']
                frame = publication(last, state, incremental)
                if frame is not None:
                    try:
                        write(frame)
                    except OSError:
                        return
                    except (ValueError, TypeError):
                        if incremental and last is not None:
                            write({'event': 'python-stream-error', 'payload': '桌面数据格式异常，请检查采集记录'})
                        last = None
                        publish_now.wait(1)
                        continue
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
                publish_now.wait(0.2 if busy else 0.5)

        def dispatch(id, action, payload):
            if action in ('_trace_text', '_long_trace_fio_source', '_long_trace_txt_source'):
                try:
                    if action == '_trace_text':
                        data = api._processes.block_trace_export(**payload)
                    elif api._long_trace is None:
                        raise ValueError('长期块 I/O 采集仅支持 Linux')
                    elif action == '_long_trace_txt_source':
                        data = api._long_trace.txt_source(**payload)
                    else:
                        data = api._long_trace.fio_source(**payload)
                    reply = {'ok': True, 'data': data}
                except (OSError, ValueError, TypeError, KeyError, RuntimeError) as error:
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
            if incremental and reply.get('ok'):
                if action == 'state' and payload == {'refresh_stream': True}:
                    # Re-establish the very next frame as a complete baseline,
                    # even if the reader discarded a corrupt patch mid-stream.
                    refresh_stream.set()
                    publish_now.set()
                elif action in ('scan', 'duplicates', 'demo', 'block_trace', 'process_select',
                                'process_trace', 'long_trace_convert', 'directory_add', 'directory_remove',
                                'pressure_guard_save', 'process_limit_apply', 'process_limit_clear',
                                'cleanup_execute', 'deps_uninstall', 'ai') or action.endswith(
                                    ('_scan', '_start', '_stop', '_restore', '_cancel', '_recycle', '_purge')):
                    # Avoid a stale UI after direct user action without waking
                    # the publisher for row reads or other high-rate queries.
                    publish_now.set()
            send(id, reply)

        publisher = threading.Thread(target=publish, name='desktop-state-events', daemon=True)
        publisher.start()
        shutdown_id = None
        try:
            with (ThreadPoolExecutor(max_workers=1, thread_name_prefix='desktop-actions') as actions,
                  ThreadPoolExecutor(max_workers=1, thread_name_prefix='desktop-controls') as controls,
                  contextlib.closing(process_host) if process_host else contextlib.nullcontext()):
                for line in sys.stdin:
                    request = json.loads(line)
                    if process_host and 'process_reply' in request:
                        process_host.receive(request)
                        continue
                    id, action, payload = request['id'], request['action'], request['payload']
                    if action == '_stop_sidecar':
                        shutdown_id = id
                        break
                    control = action in ('state', 'scan_cancel', 'duplicates_cancel', 'python_env_cancel')
                    (controls if control else actions).submit(dispatch, id, action, payload)
        finally:
            stop_events.set()
            publish_now.set()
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
