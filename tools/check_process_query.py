"""Checks for the Linux Rust process snapshot and its desktop adapter."""
from concurrent.futures import ThreadPoolExecutor
import os
from queue import Queue
import sys
import time
import unittest
from unittest.mock import patch

from src.desktop.resources import ProcessService


@unittest.skipUnless(sys.platform.startswith('linux'), 'Linux process transport')
class ProcessHostTests(unittest.TestCase):
    def test_concurrent_replies_are_correlated_and_close_wakes_waiters(self):
        from src.platforms.linux.process_host import ProcessHost
        pending = Queue()
        host = ProcessHost(pending.put)
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(host.call, 'sample')
            one = pending.get(timeout=3)
            second = pool.submit(host.call, 'lookup')
            two = pending.get(timeout=3)
            host.receive({'process_reply': two['seq'], 'ok': True, 'data': 'lookup'})
            self.assertEqual(second.result(timeout=2), 'lookup')
            self.assertFalse(first.done())
            host.close()
            with self.assertRaisesRegex(ValueError, '已关闭'):
                first.result(timeout=2)
            # A late reply has no consumer and must not reopen the channel.
            host.receive({'process_reply': one['seq'], 'ok': True, 'data': 'stale'})
            with self.assertRaisesRegex(ValueError, '已关闭'):
                host.call('sample')

    def test_missing_native_executable_falls_back_to_python_without_losing_tree_rows(self):
        with patch.dict(os.environ, REDESK_NATIVE_MONITOR='/proc/self/missing-redesk-worker'):
            process = ProcessService()
            self.addCleanup(process.shutdown)
            self.assertIsNone(process._native_process)
            deadline = time.monotonic() + 10
            while not process.state()['process_count'] and time.monotonic() < deadline:
                time.sleep(0.03)
            rows = process.rows(query=str(os.getpid()), tree=True)['rows']
            self.assertTrue(any(row['key'][0] == os.getpid() for row in rows))


@unittest.skipUnless(sys.platform.startswith('linux') and os.getenv('REDESK_NATIVE_MONITOR'),
                     'requires a Linux monitor binary')
class NativeProcessQueryTests(unittest.TestCase):
    def test_native_sample_keeps_rows_in_rust_until_asked(self):
        from src.platforms.linux.native_monitor import Worker
        from src.platforms.linux.identity import _clock
        worker = Worker('process')
        self.addCleanup(worker.close)
        request = {'epoch': _clock()[0], 'compact': True}
        summary = worker.call('sample', request)
        self.assertNotIn('samples', summary.keys())
        self.assertNotIn('controls', summary)
        page = worker.call('rows', {'query': str(os.getpid()), 'tree': True})
        row = next(row for row in page['rows'] if row['key'][0] == os.getpid())
        selected = worker.call('sample', {**request, 'key': row['key'], 'controls': True})
        self.assertGreaterEqual(selected['process_count'], 1)
        self.assertEqual(len(selected['controls']), selected['process_count'])
        self.assertEqual(selected['selected']['key'], row['key'])
        self.assertTrue(selected['selected']['points'])
        self.assertTrue(all(set(item) == {'key', 'name', 'rss'} for item in selected['controls']))
        wrong = [row['key'][0], row['key'][1] + 1]
        self.assertEqual(worker.call('rows', {'key': wrong})['total'], 0)
        with self.assertRaises(ValueError):
            worker.call('active', {'keys': [wrong]})

    def test_control_inventory_is_requested_only_when_needed(self):
        from src.desktop.process_control import ProcessControl
        from src.desktop.pressure_guard import guard_config
        control = ProcessControl()
        self.addCleanup(control.shutdown)
        self.assertFalse(control.needs_refresh([]))
        self.assertTrue(control.needs_refresh([{'dimension': 'name'}]))
        control.configure_pressure(guard_config(enabled=True))
        self.assertTrue(control.needs_refresh([]))
        control.configure_pressure(guard_config(enabled=False))
        self.assertFalse(control.needs_refresh([]))

    def test_service_shares_a_single_snapshot_for_list_icons_and_selection(self):
        process = ProcessService()
        self.addCleanup(process.shutdown)
        deadline = time.monotonic() + 10
        while not process.state()['process_count'] and time.monotonic() < deadline:
            time.sleep(0.03)
        self.assertGreater(process.state()['process_count'], 0)
        self.assertEqual(len(process._rows), 0, 'the native desktop must not mirror the entire list')
        rows = process.rows(query=str(os.getpid()), tree=True)['rows']
        row = next(item for item in rows if item['key'][0] == os.getpid())
        key = row['key']
        self.assertEqual(process.rows(key=key, query='no-match')['total'], 1)
        self.assertIn('icons', process.icons([key]))
        wrong = [key[0], key[1] + 60]
        with self.assertRaises(ValueError):
            process.icons([wrong])
        with self.assertRaises(ValueError):
            process.select(wrong)
        self.assertEqual(process.select(key)['key'], key)
        self.assertIsNotNone(process.state()['selected']['rss'])
        self.assertTrue(process.incident_replay()['supported'])
        self.assertLessEqual(len(process._rows), 1)


if __name__ == '__main__':
    unittest.main()
