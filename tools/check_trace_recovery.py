"""Regression checks for local trace recovery and monitor transport faults."""
import errno
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

from src.platforms.linux import long_trace, native_monitor
from tools.check_long_trace import record


class RecoveryChecks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.service = long_trace.LongTraceService(self.root)
        self.service.root.mkdir()
        self.path = self.service.root / ('a' * 32 + '.json')
        self.raw = self.root / 'capture.blktrace'
        self.row = record(5, 8, 1, 8 << 20)
        self.raw.write_bytes(self.row * 2)
        self.state = dict(id=self.path.stem, status='stopped', started_at=1, bytes_written=96,
                          dropped=0, directory=tmp.name, _device_numbers={'/dev/sda': 8 << 20},
                          options={}, samples=[], devices=['/dev/sda'], read_count=2, write_count=0,
                          export=dict(status='idle', rows=0, paths=[]))
        long_trace._write_state(self.path, self.state)

    def queue(self):
        with patch.object(long_trace, '_launch') as launch:
            self.service.convert(self.path.stem)
            launch.assert_called_once()
        return long_trace._read_state(self.path)

    def test_old_capture_without_display_fields_remains_accessible(self):
        legacy = {key: value for key, value in self.state.items()
                  if key not in ('options', 'samples', 'devices', 'read_count', 'write_count')}
        long_trace._write_state(self.path, legacy)
        for live in (False, True):
            listing = self.service.state(live=live)
            self.assertEqual(listing.get('unreadable_sessions', 0), 0)
            session, = listing['sessions']
            self.assertEqual((session['id'], session['devices'], session['samples'], session['options']),
                             (self.path.stem, ['/dev/sda'], [], {}))
        self.assertEqual(long_trace._read_state(self.path), legacy)

    def test_short_raw_never_queues(self):
        self.raw.write_bytes(self.row)
        with patch.object(long_trace, '_launch') as launch, self.assertRaises(ValueError):
            self.service.convert(self.path.stem)
        launch.assert_not_called()

    def test_worker_rechecks_raw_and_rejects_resume_after_same_size_replacement(self):
        state = self.queue()
        replacement = self.root / 'replacement'
        replacement.write_bytes(self.row * 2)
        replacement.replace(self.raw)
        with patch.object(long_trace.native_trace, 'command', return_value=None), self.assertRaises(ValueError):
            long_trace._export(self.path, state)
        self.assertFalse((self.root / 'sda.trace').exists())
        state['export']['status'] = 'failed'
        long_trace._write_state(self.path, state)
        with patch.object(long_trace, '_launch') as launch, self.assertRaises(ValueError):
            self.service.convert(self.path.stem)
        launch.assert_not_called()

    def test_changed_during_native_export_not_published(self):
        state = self.queue()
        def change(command, *, progress, header):
            output = Path(header['directory']) / 'sda.trace'
            output.write_text('not a verified result')
            self.raw.write_bytes(self.row)
            return dict(rows=1, paths=[str(output)])
        with patch.object(long_trace.native_trace, 'command', return_value=['test']), \
                patch.object(long_trace.native_trace, 'run', side_effect=change), self.assertRaises(ValueError):
            long_trace._export(self.path, state)
        self.assertNotEqual(state['export']['status'], 'done')
        self.assertEqual(state['export']['total_bytes'], 96)
        self.assertFalse((self.root / 'sda.trace').exists())

    def test_python_export_rechecks_after_read(self):
        state = self.queue()
        real_export = long_trace.export_mqsim
        def change(*args, **kwargs):
            result = real_export(*args, **kwargs)
            self.raw.write_bytes(self.row)
            return result
        with patch.object(long_trace.native_trace, 'command', return_value=None), patch.object(
                long_trace, 'export_mqsim', side_effect=change), self.assertRaises(ValueError):
            long_trace._export(self.path, state)
        self.assertFalse((self.root / 'sda.trace').exists())

    def test_verified_output_stays_done_when_scratch_cleanup_fails(self):
        state = self.queue()
        with patch.object(long_trace.native_trace, 'command', return_value=None), patch.object(
                Path, 'rmdir', side_effect=PermissionError):
            long_trace._export(self.path, state)
        persisted = long_trace._read_state(self.path)['export']
        self.assertEqual((persisted['status'], persisted['rows']), ('done', 2))
        self.assertTrue(Path(persisted['path']).is_file())

    def test_no_hardlinks_returns_verified_readable_file(self):
        state = self.queue()
        with patch.object(long_trace.native_trace, 'command', return_value=None), patch.object(
                os, 'link', side_effect=OSError(errno.EOPNOTSUPP, 'not supported')):
            long_trace._export(self.path, state)
        persisted = long_trace._read_state(self.path)['export']
        self.assertEqual(persisted['status'], 'done')
        self.assertEqual(len(Path(persisted['path']).read_text().splitlines()), 2)

    def test_existing_output_not_adopted_or_overwritten(self):
        output = self.root / 'sda.trace'
        output.write_text('previous result')
        with self.assertRaises((OSError, ValueError)), patch.object(long_trace.native_trace, 'command', return_value=None):
            state = self.queue()
            long_trace._export(self.path, state)
        self.assertEqual(output.read_text(), 'previous result')

    def test_history_skips_bad_records_but_preserves_healthy_and_recovers(self):
        bad, other = [self.service.root / (letter * 32 + '.json') for letter in 'bc']
        bad.write_text('{')
        other.write_text(json.dumps(dict(self.state, id=other.stem, started_at='invalid')))
        for live in (False, True):
            result = self.service.state(live=live)
            self.assertEqual([item['id'] for item in result['sessions']], [self.path.stem])
            self.assertEqual(result['unreadable_sessions'], 2)
            self.assertEqual(set(result['unreadable_files']), {bad.name, other.name})
        bad.unlink()
        long_trace._write_state(other, dict(self.state, id=other.stem, started_at=2))
        result = self.service.state(live=True)
        self.assertEqual([item['id'] for item in result['sessions']], [other.stem, self.path.stem])
        self.assertFalse(result.get('unreadable_sessions'))

    def test_control_loss_stays_closed_and_explains_recovery(self):
        dead = Mock(stdout=io.StringIO(''))
        with patch.dict(os.environ, REDESK_NATIVE_MONITOR='fake'), patch.object(
                native_monitor.subprocess, 'Popen', return_value=dead) as spawn:
            worker = native_monitor.Worker('control')
            with self.assertRaises(ValueError):
                worker.call('apply', {})
            with self.assertRaisesRegex(ValueError, '重启'):
                worker.call('capabilities')
            self.assertEqual(spawn.call_count, 1)
            self.assertEqual(dead.stdin.write.call_count, 1)

    def test_unreadable_history_does_not_allow_a_second_capture(self):
        from types import SimpleNamespace
        (self.service.root / ('b' * 32 + '.json')).write_text('{')
        with patch.object(long_trace.stat, 'S_ISBLK', return_value=True), patch.object(
                Path, 'is_file', return_value=True), patch.object(long_trace.shutil, 'disk_usage',
                return_value=SimpleNamespace(free=4 * 2**30)), patch.object(long_trace, '_launch') as launch:
            with self.assertRaisesRegex(ValueError, '记录'):
                self.service.start(None, None, ['/dev/null'], str(self.root), {})
            launch.assert_not_called()

    def test_change_while_publishing_removes_only_our_new_links(self):
        state = self.queue()
        real_link = os.link
        def changing_link(source, target):
            real_link(source, target)
            self.raw.write_bytes(self.row)
        with patch.object(long_trace.native_trace, 'command', return_value=None), patch.object(
                long_trace.os, 'link', side_effect=changing_link), self.assertRaises(ValueError):
            long_trace._export(self.path, state)
        self.assertNotEqual(state['export']['status'], 'done')
        self.assertFalse((self.root / 'sda.trace').exists())

    def test_worker_failure_does_not_replay_and_next_read_can_recover(self):
        for broken in (False, True):
            with self.subTest(broken=broken):
                worker = native_monitor.Worker('process')
                dead, good = Mock(), Mock()
                dead.stdin = Mock(wraps=io.StringIO())
                if broken:
                    dead.stdin.flush.side_effect = BrokenPipeError()
                dead.stdout = io.StringIO('')
                good.stdout = io.StringIO('{"ok":true,"data":12}\n')
                with patch.dict(os.environ, REDESK_NATIVE_MONITOR='fake'), patch.object(
                        native_monitor.subprocess, 'Popen', side_effect=[dead, good]) as spawn:
                    with self.assertRaises(ValueError):
                        worker.call('stop', {})
                    self.assertEqual(spawn.call_count, 1)
                    self.assertEqual(dead.stdin.write.call_count, 1)
                    self.assertEqual(worker.call('lookup', {}), 12)
                    self.assertEqual(spawn.call_count, 2)
                    self.assertTrue(dead.stdout.closed)
