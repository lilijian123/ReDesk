"""Regression checks for desktop state publication and observation."""
from types import SimpleNamespace
import time
import unittest
from unittest.mock import patch

from src.desktop.resources import AppService


class ApplicationScanTest(unittest.TestCase):
    def test_finished_scan_exposes_the_generation_used_by_the_table(self):
        service = AppService()
        self.addCleanup(service.shutdown)
        result = SimpleNamespace(cancelled=False, apps=[], errors=[], skipped=0, elapsed=0)
        with patch('src.desktop.resources.system.scan_apps', return_value=result):
            self.assertEqual(service.state()['generation'], 0)
            for generation in (1, 2):
                service.scan()
                deadline = time.monotonic() + 2
                while service.state()['busy'] and time.monotonic() < deadline:
                    time.sleep(.01)
                self.assertFalse(service.state()['busy'])
                self.assertEqual(service.state()['generation'], generation)
                self.assertEqual(service.rows()['total'], 0)


class PublicationBoundaryTest(unittest.TestCase):
    def test_recycling_does_not_mutate_the_last_published_snapshot(self):
        import tempfile
        from src.desktop.dependencies import DependencyService
        from src.desktop.state_stream import publication
        with tempfile.TemporaryDirectory() as directory:
            service = DependencyService(state_dir=directory, recycle_residue=lambda *_: {
                'moved_bytes': 1, 'results': [{'status': 'vaulted'}]})
            preview = SimpleNamespace(entries={'a': {'path': directory + '/entry', 'package': 'test', 'identity': ()}},
                                      token='current')
            preview.public = lambda *_: {'count': len(preview.entries)}
            service._residues = preview
            service._result = {'residues': preview.public()}
            before = {'dependencies': service.state()}
            with patch.object(service, '_collect', return_value=({}, [])):
                result = service.residue_recycle('current', ['a'], confirmed=True)
            self.assertEqual(result['success'], 1)
            self.assertEqual(before['dependencies']['result']['residues']['count'], 1)
            after = {'dependencies': service.state()}
            self.assertEqual(publication(before, after, True)['payload'],
                             [(('dependencies',), after['dependencies'])])

    def test_stale_trace_actions_and_unconfirmed_switches_preserve_current_target(self):
        from unittest.mock import Mock
        from src.desktop.resources import ProcessService
        with patch('src.desktop.resources.threading.Thread'), patch('src.platforms.linux.native_monitor.available', return_value=False):
            service = ProcessService()
        self.addCleanup(service.shutdown)
        service._key = (30, 40)
        trace = service._block_trace = Mock(active=True)
        with self.assertRaisesRegex(ValueError, '重新选择'):
            service.trace(enabled=False, key=[30, 39])
        with patch.object(service, '_reading', return_value=SimpleNamespace(name='reader')), \
                patch('src.desktop.resources.matching_process'):
            for prior in (None, [30, 39]):
                with self.assertRaisesRegex(ValueError, '跟踪'):
                    service.select([32, 41], switch_from=prior)
            trace.close.assert_not_called()
            self.assertEqual(service._key, (30, 40))
            service.select([32, 41], switch_from=[30, 40])
            trace.close.assert_called_once()
            self.assertEqual(service._key, (32, 41))


class StreamTest(unittest.TestCase):
    def test_legacy_first_frame_and_unchanged_state(self):
        from src.desktop.state_stream import publication
        state = {'memory': {'selected': None}}
        full = {'event': 'python-state', 'payload': state}
        self.assertEqual(publication(None, state, True), full)
        self.assertEqual(publication({}, state, False), full)
        self.assertIsNone(publication(dict(state), state, True))

    def test_sparse_updates_round_trip_even_when_keys_disappear(self):
        from copy import deepcopy
        from src.desktop.state_stream import publication
        selected = {'key': [12, 34], 'report': {'mappings': [{'path': 'unchanged'}], 'metrics': {'rss': 1}}}
        before = {'memory': {'selected': selected, 'pressure': {'some': 2}},
                  'long_trace': {'sessions': [{'id': 'abc', 'bytes_written': 3, 'samples': [1]}]},
                  'files': {'workspaces': {'cleanup': {'busy': True, 'progress': {'total': 4}}}}}
        cases = [before]
        update = deepcopy(before)
        update['memory']['selected']['report']['metrics']['rss'] = 2
        update['long_trace']['sessions'][0]['bytes_written'] = 0
        update['files']['workspaces']['cleanup'].pop('progress')
        cases.append(update)
        closed = deepcopy(update)
        closed['memory'].update(selected=None, pressure=None)
        closed['long_trace']['sessions'].insert(0, {'id': 'new'})
        cases += [closed, before]
        for previous, current in zip(cases, cases[1:]):
            event = publication(previous, current, True)
            self.assertEqual(event['event'], 'python-delta')
            snapshot = deepcopy(previous)
            for path, value in event['payload']:
                obj = snapshot
                for key in path[:-1]:
                    obj = obj[key]
                obj[path[-1]] = value
            self.assertEqual(snapshot, current)
        self.assertNotIn('mappings', str(publication(before, update, True)))

    def test_repeated_samples_do_not_resend_unchanged_history(self):
        import json
        from src.desktop.state_stream import publication
        state = {'memory': {'updated': 0, 'pressure': {'some': 0}, 'selected': None},
                 'long_trace': {'sessions': [{'id': str(i), 'samples': list(range(100))} for i in range(12)]}}
        before = after = 0
        for i in range(1, 21):
            sample = {**state, 'memory': {**state['memory'], 'updated': i, 'pressure': {'some': i / 10}}}
            before += len(json.dumps(publication(state, sample, False)))
            after += len(json.dumps(publication(state, sample, True)))
            state = sample
        self.assertLess(after, before // 10)


class CapabilityCacheTest(unittest.TestCase):
    def test_display_cache_expires_and_is_never_used_for_explicit_reads(self):
        from unittest.mock import Mock
        from src.desktop.process_control import ProcessControl
        backend = Mock()
        backend.capabilities.side_effect = [{'cpu': True}, {'cpu': False}, {'cpu': True}]
        control = ProcessControl(backend=backend)
        self.addCleanup(control.shutdown)
        with patch('src.desktop.process_control.time.monotonic', return_value=10) as clock:
            for _ in range(5):
                self.assertTrue(control.state(live=True)['capabilities']['cpu'])
            self.assertEqual(backend.capabilities.call_count, 1)
            self.assertFalse(control.state()['capabilities']['cpu'])
            self.assertFalse(control.state(live=True)['capabilities']['cpu'])
            clock.return_value += 2
            self.assertTrue(control.state(live=True)['capabilities']['cpu'])
        self.assertEqual(backend.capabilities.call_count, 3)


class TraceDisplayTest(unittest.TestCase):
    def test_reuse_only_stable_history_and_never_for_operations(self):
        import tempfile
        from src.platforms.linux import long_trace
        with tempfile.TemporaryDirectory() as config:
            service = long_trace.LongTraceService(config)
            service.root.mkdir()
            path = service.root / ('1' * 32 + '.json')
            session = {'id': path.stem, 'status': 'stopped', 'started_at': 2, 'bytes_written': 20,
                       'export': {'status': 'idle'}, 'options': {}, 'samples': [], 'devices': [],
                       'read_count': 1, 'write_count': 0, '_worker': [10, 20]}
            long_trace._write_state(path, session)
            with patch.object(long_trace, '_read_state', wraps=long_trace._read_state) as read:
                for _ in range(5):
                    current = service.state(live=True)['sessions'][0]
                    self.assertNotIn('_worker', current)
                    self.assertEqual(current['bytes_written'], 20)
                self.assertEqual(read.call_count, 1)
                service.state()
                self.assertEqual(read.call_count, 2)
                session.update(bytes_written=21)
                long_trace._write_state(path, session)
                self.assertEqual(service.state(live=True)['sessions'][0]['bytes_written'], 21)
                self.assertEqual(read.call_count, 3)
                session['export']['status'] = 'running'
                long_trace._write_state(path, session)
                with patch.object(long_trace, '_worker_alive', side_effect=[True, False]):
                    self.assertEqual(service.state(live=True)['sessions'][0]['export']['status'], 'running')
                    self.assertEqual(service.state(live=True)['sessions'][0]['export']['status'], 'failed')
                self.assertEqual(read.call_count, 5)
                self.assertNotIn('error', long_trace._read_state(path)['export'])
                path.unlink()
                self.assertEqual(service.state(live=True), {'sessions': []})
