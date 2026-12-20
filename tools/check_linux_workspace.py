"""Linux checks for protected scans and the freedesktop Trash workflow."""
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from unittest import TestCase, main, skipUnless
from unittest.mock import Mock, patch
from types import SimpleNamespace

from src.core.batch import scan_batch
from src.core.cleanup import classify_cleanup
from src.core.files import prepare_cleanup, scan_directory
from src.desktop.ai import structured_answer
from src.desktop.pressure_guard import PressureGuard
from src.desktop.dependencies import ResiduePreview
from src.desktop.directory_growth import DirectoryGrowth
from src.desktop.directory_governance import DirectoryService
from src.desktop.files import FileService
from src.platforms.linux.psi import read_pressure
from src.platforms.linux.block_trace import mqsim_text, parse_blktrace



class DesktopFallbackTests(TestCase):
    def test_optional_tools_status_checks_runtime_not_only_path(self):
        from src.desktop.system_tools import linux_tool_status
        paths = {'filefrag': '/usr/sbin/filefrag', 'perf': '/usr/bin/perf', 'fio': '/usr/bin/fio'}
        def probe(command, **kwargs):
            return SimpleNamespace(returncode=int(command[0] == '/usr/bin/perf'))
        with patch('src.desktop.system_tools.shutil.which', side_effect=paths.get), \
             patch('src.desktop.system_tools.subprocess.run', side_effect=probe) as run:
            self.assertEqual(linux_tool_status(), {
                'blktrace': 'missing', 'filefrag': 'ready', 'perf': 'unusable',
                'fio': 'ready', 'python3-apt': 'ready',
            })
            self.assertTrue(all(call.kwargs['timeout'] <= 2 for call in run.call_args_list))

    def test_blktrace_without_blkparse_not_ready_and_probe_timeout(self):
        from src.desktop.system_tools import linux_tool_status
        with patch('src.desktop.system_tools.shutil.which', side_effect=lambda name: None if name == 'blkparse' else name), \
             patch('src.desktop.system_tools.subprocess.run', side_effect=subprocess.TimeoutExpired('probe', 2)):
            tools = linux_tool_status()
        self.assertEqual(tools['blktrace'], 'unusable')
        self.assertEqual(tools['perf'], 'unusable')

    def test_ai_distinguishes_network_timeout_without_leaking_details(self):
        from urllib.error import URLError
        from src.desktop.ai import AiService
        for failure in (TimeoutError('private address'), URLError(TimeoutError('private address'))):
            with self.subTest(failure=type(failure).__name__):
                service = AiService()
                with patch('src.desktop.ai.urllib.request.build_opener') as opener:
                    opener.return_value.open.side_effect = failure
                    service._run(0, {}, 'test-key', None, False, False)
                self.assertEqual(service.state()['error'], 'DeepSeek 请求超时，请检查网络后重试。')
                self.assertFalse(service.state()['busy'])


@skipUnless(sys.platform == 'linux', 'Linux integration')
class LinuxWorkspaceTests(TestCase):
    @skipUnless(os.environ.get('REDESK_NATIVE_SCANNER'), '需要已构建的 Rust 扫描器')
    def test_native_scanner_matches_python_on_large_tree(self):
        from threading import Event
        from src.core.batch import ScanBatch, build_matrix
        from src.core.storage import find_duplicates
        from src.platforms.linux import native_scanner

        with TemporaryDirectory() as base:
            root = Path(base)
            for number in range(24):
                folder = root / f'目录{number:02}'
                folder.mkdir()
                for index in range(130):
                    (folder / f'{index:03}.log').write_bytes(f'{number:02}/{index:03}'.encode())
            (root / '空目录').mkdir()
            excluded = root / '排除'
            excluded.mkdir()
            (excluded / 'nested.log').touch()
            content = b'a' * 131072
            (root / 'copy-A').write_bytes(content)
            (root / 'copy-B').write_bytes(content)
            (root / 'copy-different').write_bytes(content[:30000] + b'b' + content[30001:])
            os.link(root / 'copy-A', root / 'hard-link')
            (root / 'link').symlink_to(root / '目录00', target_is_directory=True)

            updates = []
            native = native_scanner.scan(root, Event(), updates.append, 0, [excluded])
            reference = scan_directory(root, backend='python', exclude_paths=[excluded])
            self.assertEqual(native.files, reference.files)
            self.assertEqual(set(native.directories), set(reference.directories))
            self.assertEqual((native.skipped, native.complete), (reference.skipped, reference.complete))
            self.assertEqual(updates[-1].files, len(reference.files))
            self.assertGreater(len(native.files), 3000)

            batch = ScanBatch((native,))
            view = native_scanner.matrix(batch, Event())
            expected = build_matrix(batch)
            self.assertEqual(view['nodes'], {key: FileService._matrix_nodes(batch, entries)
                                            for key, entries in expected.children.items()})

            result = native_scanner.duplicates(batch, Event(), lambda **_: None, 65536, 4)
            baseline = find_duplicates(batch, minimum_bytes=65536, workers=1)
            self.assertEqual(result, baseline)
            self.assertEqual(len(result.groups), 1)
            self.assertEqual(result.hardlinks, 1)

            (root / 'copy-B').write_bytes(b'changed')
            stale = native_scanner.duplicates(batch, Event(), lambda **_: None, 65536, 4)
            self.assertFalse(stale.groups)
            self.assertEqual(stale.skipped, 1)

    @skipUnless(os.environ.get('REDESK_NATIVE_SCANNER'), '需要已构建的 Rust 扫描器')
    def test_native_cleanup_matches_python(self):
        from dataclasses import replace
        from threading import Event
        from src.platforms.linux import native_scanner

        with TemporaryDirectory() as base:
            root = Path(base)
            for name in ('模型.GGUF', 'model-01-of-02.bin', 'weights/a.bin', 'other.pt',
                         'plain.bin', 'old.tmp', 'old.txt', 'private/.env', 'Downloads/a.tmp',
                         'pkg/Cargo.toml', 'pkg/target/debug/app', 'pkg/targeted/app',
                         'web/package.json', 'web/.next/asset', 'lib/__pycache__/a.pyc',
                         '.cache/pip/data', '.cache/pip/token', '.cache/pipeline/data',
                         '.cache/chromium/Profile 1/Cache/data', '.cache/chromium/Default/History',
                         '.cache/mozilla/firefox/user/cache2/data', '.cache/thumbnails/icon',
                         '.cache/huggingface/pip/asset', '.local/share/Trash/files/a'):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
                if name.startswith(('old', 'private', 'Downloads')):
                    os.utime(path, (1, 1))
            snapshot = native_scanner.scan(root, Event(), None, 0, [])
            for protected in (False, True):
                options = dict(home=root, environ={}, running={'chromium'}, now=time.time(),
                               protected_only=protected)
                expected = classify_cleanup(replace(snapshot, backend='python'), **options)
                with patch('src.core.cleanup.protected_cleanup_path', side_effect=AssertionError):
                    actual = classify_cleanup(snapshot, **options)
                self.assertEqual(actual.items, expected.items)
                self.assertEqual(actual.by_file, expected.by_file)
                self.assertTrue(actual.readonly_records())

    def test_residue_confidence_keeps_review_paths_out_of_recycle(self):
        def entry(path):
            return dict(path=path, owner='example-app', evidence='fixture', identity=(1, 2, 3))
        paths = ['/etc/example-app/settings.ini',
                 '/var/example-app/plugins/example.so',
                 '/home/demo/Documents/example.txt']
        preview = ResiduePreview([entry(path) for path in paths], [], review_only=[
            entry('/usr/lib/example-app/runtime.so'), entry('/home/demo/.config/example-app')])
        public = preview.public()
        self.assertEqual([item['confidence'] for item in public['items']], ['high', 'medium', 'low'])
        self.assertEqual([item['confidence'] for item in public['review_only']], ['medium', 'low'])
        self.assertEqual(len(preview.entries), 3)

    def test_psi_swap_and_zram_distinguish_missing_files_from_zero(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            pressure = root / 'pressure'
            pressure.mkdir()
            (pressure / 'memory').write_text('some avg10=12.50 avg60=0 total=0\nfull avg10=0.00 total=0\n')
            (root / 'swaps').write_text('Filename Type Size Used Priority\n/dev/zram0 partition 2048 512 100\n')
            block = root / 'block'
            zram = block / 'zram0'
            zram.mkdir(parents=True)
            (zram / 'disksize').write_text('2097152\n')
            (zram / 'mm_stat').write_text('524288 131072 196608 0 0\n')
            sample = read_pressure(root, block)
            self.assertEqual(sample['memory'], {'some': 12.5, 'full': 0.0})
            self.assertIsNone(sample['io'])
            self.assertEqual(sample['swap'], {'total_bytes': 2097152, 'used_bytes': 524288})
            self.assertEqual(sample['zram']['memory_bytes'], 196608)
            self.assertEqual(sample['zram']['logical_bytes'], 524288)

    @skipUnless(os.environ.get('REDESK_NATIVE_MONITOR') and os.access('/proc/pressure/memory', os.R_OK),
                '需要 Rust 监测进程和系统 PSI')
    def test_pressure_diagnostics_crosses_the_python_api(self):
        from src.desktop.api import DesktopApi
        from src.desktop.settings import DesktopSettings

        with TemporaryDirectory() as folder:
            root = Path(folder)
            with patch('src.core.ai.SECRET_ROOT', root):
                api = DesktopApi(settings=DesktopSettings(root), settings_dir=root)
                try:
                    def call(action, payload=None):
                        result = api.call(action, payload)
                        self.assertTrue(result['ok'], result)
                        return result['data']

                    initial = call('pressure_diagnostics')
                    self.assertIsNone(initial['experiment']['recording'])
                    self.assertEqual(initial['history'], [])
                    started = call('pressure_experiment_start', {'phase': 'baseline'})
                    self.assertEqual(started['experiment']['recording']['phase'], 'baseline')
                    self.assertEqual(call('state')['control']['pressure_guard']['diagnostics'], started)
                    stopped = call('pressure_experiment_cancel')
                    self.assertIsNone(stopped['experiment']['recording'])
                    self.assertEqual(call('pressure_diagnostics'), stopped)
                finally:
                    api.call('shutdown')

    def test_pressure_guard_targets_only_opted_in_processes_and_restores(self):
        backend = Mock()
        backend.pressure_allowed.return_value = True
        backend.capabilities.return_value = {'memory': True, 'reason': ''}
        backend.pressure_apply.return_value = {'kind': 'temporary', 'high_bytes': 100}
        guard = PressureGuard(backend, protected_pids={1, 5}, config={
            'enabled': True, 'mode': 'live', 'threshold': 10, 'low_priority': ['blocked', 'first', 'second'],
            'allowlist': ['blocked'],
        })
        rows = [SimpleNamespace(key=(pid, 100.), name=name, rss=size * 1024**2) for pid,name,size in (
            (5, 'first', 900), (8, 'blocked', 900), (9, 'unlisted', 900), (10, 'second', 800),
            (11, 'first', 200), (12, 'first', 300))]
        guard.update(rows, {'memory': {'some': 9.99, 'full': 9.99}})
        backend.pressure_apply.assert_not_called()
        for _ in range(3):
            guard.update(rows, {'memory': {'some': 10}})
        backend.pressure_apply.assert_called_once()
        self.assertEqual(guard.state()['active']['key'], (12, 100.))
        guard.restore(manual=True)
        guard.update(rows, {'memory': {'some': 20}})
        self.assertIsNone(guard.state()['active'])
        for _ in range(5):
            guard.update(rows, {'memory': {'some': 1}})
        guard.update(rows, {'memory': {'some': 20}})
        self.assertEqual(backend.pressure_apply.call_count, 2)
        for _ in range(4):
            guard.update(rows, {'memory': {'some': 5}})
        self.assertIsNotNone(guard.state()['active'])
        guard.update(rows, {'memory': {'some': 5}})
        self.assertIsNone(guard.state()['active'])
        self.assertEqual(backend.pressure_restore.call_count, 2)

        guard.update(rows, {'memory': {'some': 20}})
        backend.pressure_restore.side_effect = [OSError('busy'), '']
        with self.assertRaises(OSError):
            guard.configure({**guard.state()['config'], 'threshold': 11})
        self.assertIsNotNone(guard.state()['active'])
        guard.update(rows, {'memory': {'some': 20}})
        self.assertIsNone(guard.state()['active'])
        self.assertEqual(backend.pressure_apply.call_count, 3)

    def test_shadow_observes_five_lows_without_mutating_candidate(self):
        import psutil
        from src.desktop.pressure_guard import guard_config
        from src.platforms.linux.control import Controller
        from src.platforms.linux.identity import process_created

        with TemporaryDirectory() as directory:
            mount = Path(directory)
            root = mount / 'delegated'
            root.mkdir()
            (mount / 'cgroup.controllers').write_text('cpu memory io')
            (root / 'cgroup.subtree_control').write_text('cpu memory io')
            (root / 'cgroup.procs').write_text('')
            process = psutil.Process()
            row = SimpleNamespace(name=process.name(), key=(process.pid, process_created(process)), rss=100<<20)
            backend = Controller(root, mount)
            snapshot = lambda: {p.relative_to(mount): p.read_bytes() for p in mount.rglob('*') if p.is_file()}
            before = snapshot()
            guard = PressureGuard(backend, set(), guard_config(True, 10, [row.name], [], 'shadow'))
            with patch.object(backend, '_membership', return_value=root), \
                 patch.object(backend, '_write_high', side_effect=AssertionError('controller write')), \
                 patch.object(backend, 'pressure_apply', side_effect=AssertionError('live apply')), \
                 patch.object(backend, 'pressure_restore', side_effect=AssertionError('live restore')):
                guard.update([row], {'sampled_at': 1000., 'memory': {'some': 9.9}})
                self.assertEqual(guard.state()['samples'], [(1000., 9.9)])
                self.assertFalse(guard.state()['events'])
                guard.update([row], {'memory': {'some': 10}})
                self.assertIsNone(guard.state()['active'])
                self.assertEqual(guard.state()['shadow_active']['high_bytes'], 80<<20)
                for _ in range(4):
                    guard.update([row], {'memory': {'some': 5}})
                self.assertIsNotNone(guard.state()['shadow_active'])
                guard.update([row], {'memory': {'some': 5}})
                self.assertIsNone(guard.state()['shadow_active'])
                restore, apply = guard.state()['events']
                self.assertEqual((restore['action'], apply['action']), ('restore', 'apply'))
                self.assertEqual((apply['threshold'], apply['trigger_some']), (10, 10))
                self.assertGreaterEqual(restore['duration_seconds'], 0)
                for _ in range(130):
                    guard.update([], {})
                self.assertEqual(len(guard.state()['samples']), 120)
                self.assertTrue(all(value is None for _,value in guard.state()['samples']))
            self.assertEqual(snapshot(), before)
            self.assertEqual(list(root.glob('redesk-guard-*')), [])

    def test_guard_settings_migrate_and_only_persist_after_release(self):
        import json
        import threading
        from src.desktop.api import DesktopApi
        from src.desktop.settings import DesktopSettings
        from src.desktop.process_control import ProcessControl

        with TemporaryDirectory() as directory, patch('src.core.ai.read_secret', return_value=''):
            root = Path(directory)
            path = root / '.desktop-settings.json'
            data = dict(enabled=False, threshold=5, low_priority=['compile'], allowlist=[])
            path.write_text(json.dumps({'pressure_guard': data}))
            self.assertEqual(DesktopSettings(root).pressure_guard()['mode'], 'shadow')
            data['enabled'] = True
            path.write_text(json.dumps({'pressure_guard': data}))
            api = DesktopApi.__new__(DesktopApi)
            api._lock = threading.RLock()
            api._settings = DesktopSettings(root)
            self.assertEqual(api._settings.pressure_guard()['mode'], 'live')
            backend = Mock()
            backend.capabilities.return_value = {'memory': True, 'reason': ''}
            backend.pressure_allowed.return_value = True
            backend.pressure_apply.return_value = {'kind':'managed', 'high_bytes':4096}
            backend.pressure_restore.side_effect = [OSError('busy'), '']
            api._control = ProcessControl(backend=backend, pressure_config=api._settings.pressure_guard())
            self.addCleanup(api._control.shutdown)
            api._control.update_pressure([SimpleNamespace(key=(12897,2.),name='compile',rss=100<<20)], {'memory':{'some':7}})
            previous = path.read_bytes()
            with self.assertRaises(OSError):
                api._save_pressure_guard(**data, mode='shadow')
            self.assertEqual(path.read_bytes(), previous)
            self.assertIsNotNone(api._control.state()['pressure_guard']['active'])
            self.assertEqual(api._save_pressure_guard(**data, mode='shadow')['mode'], 'shadow')
            self.assertEqual(DesktopSettings(root).pressure_guard()['mode'], 'shadow')
            self.assertIsNone(api._control.state()['pressure_guard']['active'])
            with patch.object(api._settings, '_write', side_effect=OSError('disk full')), self.assertRaises(OSError):
                api._save_pressure_guard(**data, mode='live')
            self.assertEqual(api._control.state()['pressure_guard']['config']['mode'], 'shadow')
            self.assertEqual(DesktopSettings(root).pressure_guard()['mode'], 'shadow')

    def test_growth_accumulates_net_changes_and_ranks_trace_evidence(self):
        from src.core.files import DirectorySnapshot, FileRecord
        with TemporaryDirectory() as directory:
            root = Path(directory)
            ledger = DirectoryGrowth(root / 'growth.json')
            def snapshot(stamp, size):
                item = FileRecord(root, 'burst.tmp', size * 1024**2, 1, 1, 2, 3)
                return DirectorySnapshot(root, {item.relative: item}, True, 0, (), False, False, stamp, 0, None)
            old = snapshot(100, 0)
            middle = snapshot(110, 300)
            new = snapshot(130, 550)
            self.assertIsNone(ledger.observe('root', None, old, old.total_bytes, 0, {}))
            self.assertIsNone(ledger.observe('root', old, middle, middle.total_bytes, 10, {}))
            event = ledger.observe('root', middle, new, new.total_bytes, 30, {})
            self.assertEqual(event['growth_bytes'], 550 * 1024**2)
            self.assertEqual(event['started_at'], 100)
            self.assertEqual(event['files'][0]['growth_bytes'], 550 * 1024**2)
            ledger.io_samples.append((25, {(8, 1.0): ('unrelated', 1024**3), (7, 1.0): ('writer', 300)}))
            writes = {((7, 1.0), root / 'burst.tmp'): (25, 'writer', 125.0)}
            ledger.record(event, writes)
            reopened = DirectoryGrowth(root / 'growth.json')
            hit, suspect = reopened.events[0]['suspects']
            self.assertEqual(hit['evidence'], 'trace')
            self.assertEqual(suspect['evidence'], 'io')
            self.assertEqual(hit['path_count'], 1)
            self.assertIsNone(ledger.observe('root', new, snapshot(131, 551), 551 * 1024**2, 31, {}))
            # Long idle periods and prior shrinkage must not obscure a subsequent burst.
            ledger.quiet('root', 100)
            lower = snapshot(102, 100)
            self.assertIsNone(ledger.observe('root', new, lower, lower.total_bytes, 102, {}))
            burst = snapshot(105, 620)
            rebound = ledger.observe('root', lower, burst, burst.total_bytes, 105, {})
            self.assertEqual(rebound['growth_bytes'], 520 * 1024**2)
            self.assertEqual(rebound['files'][0]['growth_bytes'], 520 * 1024**2)
            stale = snapshot(200, 1200)
            self.assertIsNone(ledger.observe('root', burst, stale, stale.total_bytes, 200, {}))

    def test_ai_suggestions_are_bound_to_the_analyzed_target(self):
        text, actions = structured_answer(
            '{"text":"建议限制内存","actions":[{"kind":"limit","pid":7,"limits":{"memory_high":1024}},'
            '{"kind":"limit","pid":8,"limits":{"memory_high":1024}},{"kind":"exec","command":"unused"}]}',
            (7, 1.0))
        self.assertEqual(text, '建议限制内存')
        self.assertEqual([(item['kind'], item['key']) for item in actions], [('limit', [7, 1.0])])
        self.assertEqual(actions[0]['limits']['memory_high'], 1024)
        self.assertEqual(structured_answer('普通诊断文本'), ('普通诊断文本', []))

    def test_absolute_strace_permission_diagnostic(self):
        import psutil
        from src.platforms import system
        from src.platforms.linux.process_trace import FileTrace

        with TemporaryDirectory() as base, subprocess.Popen(['sleep', '10']) as target:
            try:
                tracer = Path(base) / 'strace'
                tracer.write_text('#!/bin/sh\necho "$0: attach: ptrace(PTRACE_SEIZE): Operation not permitted" >&2\nexit 1\n')
                tracer.chmod(0o700)
                trace = FileTrace((target.pid, system.process_created(psutil.Process(target.pid))))
                with patch('shutil.which', return_value=str(tracer)):
                    trace.start()
                    trace._thread.join(5)
                state = trace.snapshot()
                self.assertTrue(state.permission_denied)
                self.assertIn('ptrace 权限不足', state.status)
                self.assertFalse(state.active)
                self.assertEqual(state.unparsed, 0)
            finally:
                target.terminate()

    def test_quota_ranks_distinct_recent_write_paths_by_process_identity(self):
        with TemporaryDirectory() as base:
            folder = Path(base) / 'watched'
            folder.mkdir()
            directories = DirectoryService(Path(base) / 'state')
            self.addCleanup(directories.shutdown)
            directories.add(str(folder), 1024)
            for pid, name, paths in ((8, 'small', ['a', 'a']), (7, 'large', ['a', 'b'])):
                for path in paths:
                    directories.notify(str(folder / path), source='ptrace',
                                       writer=((pid, 1.0), name, 100.0))
            directories.notify(str(folder / 'deleted'), source='ptrace')
            writers = directories.state()['roots'][0]['top_writers']
            self.assertEqual([(writer['key'][0], writer['path_count']) for writer in writers], [(7, 2), (8, 1)])
            self.assertEqual(writers[0]['last_write_at'], 100.0)
            with patch('src.desktop.directory_governance._WRITER_WINDOW', 0):
                self.assertEqual(directories.state()['roots'][0]['top_writers'], [])

    @skipUnless(os.environ.get('REDESK_NATIVE_MONITOR') and os.environ.get('REDESK_NATIVE_SCANNER'),
                '需要原生目录监听和扫描器')
    def test_quota_file_events_apply_deltas_and_subtrees_resync(self):
        from src.platforms.linux import native_scanner

        with TemporaryDirectory() as base:
            root = Path(base) / 'watched'
            root.mkdir()
            (root / 'fixed').write_bytes(b'abc')
            service = DirectoryService(Path(base) / 'state')

            def wait_for(size, name):
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    state = service.state()['roots'][0]
                    if state['complete'] and not state['busy'] and state['bytes'] == size:
                        rows = {row['name']: row for row in service.rows(uid)['rows']}
                        if name in rows:
                            return rows
                    time.sleep(.025)
                self.fail(str(state))

            try:
                uid = service.add(str(root), 100)['id']
                wait_for(3, 'fixed')
                with patch.object(native_scanner, 'scan', wraps=native_scanner.scan) as walk:
                    model = root / 'new.gguf'
                    model.write_bytes(b'xyz')
                    self.assertTrue(wait_for(6, model.name)[model.name]['readonly'])
                    model.write_bytes(b'12345')
                    wait_for(8, model.name)
                    other = root / 'renamed.tmp'
                    model.rename(other)
                    rows = wait_for(8, other.name)
                    self.assertNotIn(model.name, rows)
                    self.assertFalse(rows[other.name]['readonly'])
                    with other.open('wb') as stream:
                        stream.truncate(501 * 1024**2)
                    wait_for(3 + 501 * 1024**2, other.name)
                    other.unlink()
                    wait_for(3, 'fixed')
                    event = service.growth_history()['events'][0]
                    self.assertEqual(event['files'][0]['path'], str(other))
                    self.assertGreaterEqual(event['growth_bytes'], 500 * 1024**2)
                    walk.assert_not_called()
                    (root / 'folder').mkdir()
                    (root / 'folder/data').write_bytes(b'a')
                    wait_for(4, 'data')
                    self.assertTrue(walk.called)
            finally:
                service.shutdown()

    @skipUnless(os.environ.get('REDESK_NATIVE_SCANNER'), '需要原生扫描器')
    def test_scan_indexes_match_reference_without_second_classification(self):
        from src.core.batch import analyze_batch
        from src.platforms.linux import native_scanner

        with TemporaryDirectory() as base:
            root = Path(base)
            for name in ('b.gguf', 'a.gguf', 'ignored.gguf', 'dir/__pycache__/mod.pyc', 'data'):
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open('wb') as file:
                    file.truncate(2**20)
            ignored = root / 'ignored.gguf'
            for purpose in ('cleanup', 'large', 'duplicates'):
                reference = analyze_batch(scan_batch([root], exclude_paths=[ignored]), purpose=purpose)
                with patch.object(native_scanner, 'classify', side_effect=AssertionError):
                    batch = scan_batch([root], purpose=purpose, ignored_files=[ignored])
                    result = analyze_batch(batch, purpose=purpose)
                self.assertEqual(result.cleanup.items, reference.cleanup.items)
                self.assertEqual(result.cleanup.by_file, reference.cleanup.by_file)
                self.assertEqual(result.large_records, reference.large_records)
                self.assertNotIn(str(ignored), batch.files)

    def test_scan_exclusions_prune_nested_directories_and_files(self):
        with TemporaryDirectory() as base:
            root = Path(base)
            hidden = root / 'excluded'
            hidden.mkdir()
            (hidden / 'inside.txt').write_text('hidden', encoding='utf-8')
            skipped = root / 'excluded.txt'
            skipped.write_text('hidden', encoding='utf-8')
            keep = root / 'keep.txt'
            keep.write_text('visible', encoding='utf-8')
            batch = scan_batch([root], exclude_paths=(hidden, skipped))
            self.assertEqual([record.path for record in batch.files.values()], [keep])
            self.assertNotIn(hidden.name, batch.snapshots[0].directories)

    def test_matrix_paths_are_bound_to_a_scan_and_report_breadcrumbs(self):
        with TemporaryDirectory() as base:
            root = Path(base)
            folder = root / 'nested'
            folder.mkdir()
            file = folder / 'sample.log'
            file.write_text('data', encoding='utf-8')
            service = FileService(purpose='matrix')
            try:
                service.scan([str(root)])
                deadline = time.monotonic() + 3
                while service.state()['busy'] and time.monotonic() < deadline:
                    time.sleep(.02)
                overview = service.matrix()
                if os.environ.get('REDESK_NATIVE_SCANNER'):
                    self.assertIsNotNone(service._matrix_worker)
                    self.assertFalse(service._matrices)
                root_node = overview['nodes'][0]
                scoped = service.matrix(relative=root_node['relative'])
                node = scoped['nodes'][0]
                self.assertEqual((node['count'], node['share']), (1, 1))
                self.assertGreater(node['modified_ns'], 0)
                self.assertEqual(service.matrix_target('', scoped['relative'], node['id'],
                                                       scoped['generation']), str(folder))
                nested = service.matrix(relative=node['relative'])
                self.assertEqual([crumb['name'] for crumb in nested['breadcrumbs']][-2:], [str(root), 'nested'])
                with self.assertRaisesRegex(ValueError, '矩阵结果已更新'):
                    service.matrix_target('', scoped['relative'], node['id'], scoped['generation'] - 1)
                with self.assertRaisesRegex(ValueError, '实际文件或子目录'):
                    service.matrix_target('', '', root_node['id'], overview['generation'])
            finally:
                service.shutdown()

    def test_parallel_records_and_model_migration_class(self):
        with TemporaryDirectory() as base:
            root = Path(base)
            for relative in ('one/model.safetensors', 'two/ordinary'):
                path = root / relative
                path.parent.mkdir()
                path.write_bytes(b'data')
            snapshot = scan_directory(root, workers=3)
            self.assertEqual(len(snapshot.files), 2)
            item = classify_cleanup(snapshot).by_file['one/model.safetensors']
            self.assertEqual((item.category, item.risk), ('ai', 'high'))
            self.assertIn('外部存储', item.reason)

    def test_model_weights_are_read_only_outside_cache_directories(self):
        with TemporaryDirectory() as base:
            root = Path(base)
            weights = {'local.GGUF', 'model.pt', 'pytorch_model-00001-of-00002.bin', 'adapter_model.bin'}
            for name in weights | {'firmware.bin', 'notes.pt'}:
                (root / name).write_bytes(b'fixture')
            result = classify_cleanup(scan_directory(root))
            self.assertEqual({name for name, item in result.by_file.items() if item.category == 'ai'}, weights)
            self.assertFalse(result.recommended_records())
            self.assertEqual({row.relative for row in result.readonly_records()}, weights | {'notes.pt'})

    def test_system_scan_is_read_only_and_virtual_paths_are_rejected(self):
        with self.assertRaisesRegex(ValueError, '虚拟文件系统'):
            scan_directory('/proc')
        root = Path('/usr/share/dpkg')
        snapshot = scan_batch([root]).snapshots[0]
        self.assertTrue(snapshot.files)
        record = next(iter(snapshot.files.values()))
        with self.assertRaisesRegex(ValueError, '受保护'):
            prepare_cleanup(root, [record])

    def test_group_preview_honors_keep_strategy(self):
        with TemporaryDirectory() as base:
            root = Path(base)
            older, newer = root / 'first', root / 'second'
            for path, stamp in ((older, 1_700_000_000), (newer, 1_700_000_100)):
                path.write_bytes(b'duplicate')
                os.utime(path, (stamp, stamp))
            service = FileService()
            try:
                service.scan([str(root)])
                deadline = time.monotonic() + 5
                while service.state()['busy'] and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertFalse(service.state()['busy'])
                service.duplicates(minimum=1)
                deadline = time.monotonic() + 5
                while service.state()['duplicates']['busy'] and time.monotonic() < deadline:
                    time.sleep(.01)
                group, = service.groups(tool='duplicates')
                self.assertEqual(group['keep_suggestions']['newest'], str(newer))
                plan = service.preview({'groups': [group['id']], 'keep': 'newest'}, tool='duplicates')
                self.assertEqual(plan['files'][0]['path'], str(older))
            finally:
                service.shutdown()

    @skipUnless(os.environ.get('REDESK_NATIVE_TRACE'), '需要已构建的 Rust 追踪工作进程')
    @skipUnless(Path('/usr/bin/blkparse').is_file(), '需要 blkparse')
    def test_short_capture_rewinds_descriptor_for_both_decoders(self):
        import psutil
        from src.platforms import system
        from src.platforms.linux import block_trace, native_trace
        from tools.check_long_trace import record

        process = psutil.Process()
        key = (process.pid, system.process_created(process))
        # More than one read buffer, with BLK_TC_READ plus ISSUE / COMPLETE.
        raw = b''.join(record(i * 1000 + stage, i * 8, 1 | flag, 8 << 20, stage=stage, pid=process.pid)
                       for i in range(128) for stage, flag in ((7, 1 << 6), (8, 1 << 7)))
        with TemporaryDirectory() as base:
            path = Path(base) / 'capture'
            path.write_bytes(raw)
            trace = block_trace.BlockTrace(key, pid_devices=True, device_paths=[str(path)])
            with patch.object(block_trace, '_disk_node', return_value='/dev/sda'), \
                    patch.object(block_trace, 'subprocess', wraps=subprocess) as collector:
                collector.PIPE, collector.DEVNULL = subprocess.PIPE, subprocess.DEVNULL
                collector.Popen.side_effect = lambda _, **kw: subprocess.Popen(['cat', path], **kw)
                trace._device_capture()
            self.assertEqual(trace.queue_depth['8:0']['matched'], 128)
            self.assertFalse(trace.partial)
            self.assertEqual(len(trace.rows), 128)
            text = native_trace.run(native_trace.command('short_mqsim'), rows=trace.rows, header={'device': '8:0'})
            self.assertEqual(text, mqsim_text(trace.rows, '8:0'))

    def test_block_issue_filter_and_shared_device_clock(self):
        rows, lost = parse_blktrace([
            'ROW 1.000000010 20 8, 16 D R 10 8',
            'ROW 1.000000011 20 8, 16 Q R 10 8',
            'ROW 1.000000012 30 8, 16 D R 10 8',
            'ROW 1.000000013 21 8, 32 D FW 90 4',
            'Skips: 0 forward (0 - 0.0%)',
        ], {20, 21})
        self.assertFalse(lost)
        self.assertEqual(len(rows), 2)
        self.assertEqual(mqsim_text(rows, '8:16', rows[0][0]), '0 0 10 8 1\n')
        self.assertEqual(mqsim_text(rows, '8:32', rows[0][0]), '3 0 90 4 0\n')
        self.assertTrue(parse_blktrace(['Skips: 1 forward (0 - 0%)'])[1])

    def test_freedesktop_metadata_restore_and_no_overwrite(self):
        with TemporaryDirectory() as base:
            root = Path(base)
            with patch.dict(os.environ, {'XDG_DATA_HOME': str(root / 'data')}):
                service = DirectoryService(state_dir=root / 'state')
                try:
                    monitored = root / 'monitored'
                    monitored.mkdir()
                    source = monitored / 'file with spaces'
                    source.write_bytes(b'payload')
                    service.add(str(monitored), 1024)
                    plan = service.preview([str(source)])
                    service.recycle(plan['token'], confirmed=True)
                    item = service.state()['vault'][0]
                    info = root / 'data' / 'Trash' / 'info' / (item['id'] + '.trashinfo')
                    self.assertIn('file%20with%20spaces', info.read_text())
                    self.assertEqual(Path(item['vault_path']).parent.parent, info.parent.parent)
                    source.write_bytes(b'conflict')
                    with self.assertRaises(ValueError):
                        service.restore(item['id'], confirmed=True)
                    source.unlink()
                    service.restore(item['id'], confirmed=True)
                    self.assertEqual(source.read_bytes(), b'payload')
                    self.assertFalse(info.exists())
                finally:
                    service.shutdown()


if __name__ == '__main__':
    main()
