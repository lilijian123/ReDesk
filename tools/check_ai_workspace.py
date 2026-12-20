"""AI 工作区的本地快照、发送范围与用户操作边界。"""
import threading
import time
from types import SimpleNamespace
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from src.core.process_analysis import AnalysisHistory, AnalysisSample
from src.desktop.api import DesktopApi
from src.desktop.resources import ProcessService


class AiWorkspaceTest(unittest.TestCase):
    def setUp(self):
        # 只构造路由需要的依赖，避免读取真实设置、启用采集或访问网络。
        self.api = DesktopApi.__new__(DesktopApi)
        self.api._closed = False
        self.api._lock = threading.RLock()
        self.api._processes, self.api._apps = Mock(), Mock()
        self.api._directories, self.api._dependencies, self.api._python_environments = Mock(), Mock(), Mock()
        self.api._settings = Mock()
        self.api._settings.credentials.return_value = ('fixture', 'deepseek-flash')
        self.api._settings.pressure_guard.return_value = dict(
            low_priority=[], allowlist=[], enabled=False, threshold=9)
        self.api._control = Mock()
        self.api._control.state.return_value = {}
        self.api._ai = Mock()
        self.api._ai.ask.return_value = dict(busy=True, request=9)
        self.files = Mock()
        self.api._file_workspaces = {'large': self.files, 'matrix': Mock()}
        self.target = dict(workspace='large', tool='large', generation=3, id='item', scope='')

    def test_process_snapshot_is_local_and_bound_to_selection(self):
        service = self.api._processes = ProcessService.__new__(ProcessService)
        service._lock, service._closed = threading.RLock(), threading.Event()
        service._name, service._key = 'reader', (42, 2.0)
        service._pressure = {'memory': {'some': 1.5, 'full': 0}}
        history = AnalysisHistory(logical_cpus=1)
        service._sample_at = time.monotonic() - .5
        for i in range(61):
            service._report = history.add(AnalysisSample(service._key, service._sample_at - (60 - i),
                dict(rss=5000 if i == 3 else i, read_bytes=i, write_bytes=i * 2, user_seconds=i/10, system_seconds=0)))
        with patch('src.desktop.resources.matching_process'):
            stale = self.api.call('ai', dict(mode='predict', key=[42, 1]))
            self.assertFalse(stale['ok'])
            self.api._ai.ask.assert_not_called()
            reply = self.api._dispatch('ai', dict(mode='analyze', key=list(service._key)))
        sample = reply['snapshot']
        self.assertEqual(sample['sample_count'], 61)
        self.assertEqual(sample['trends']['rss'][3], [3, 5000])
        self.assertEqual(len(sample['trends']['rss']), 61)
        self.assertEqual(sample['trends']['read_bps'][0], [0, None])
        self.assertAlmostEqual(sample['captured_at'], time.time() - .5, delta=1)
        self.assertEqual(sample['system_pressure'], service._pressure)
        outgoing = self.api._ai.ask.call_args.args[0]
        self.assertLessEqual(len(outgoing['trends']['rss']), 30)
        self.assertNotIn('system_pressure', outgoing)
        self.assertNotIn('captured_at', outgoing)
        self.assertNotIn('cmdline', outgoing['process'])
        self.assertNotIn('snapshot', self.api._ai.ask.return_value)

    def test_inline_process_collects_a_minimum_trend_window(self):
        service = ProcessService.__new__(ProcessService)
        service._lock = threading.RLock()
        service._key, service._pressure = None, {}
        key = (42, 2.0)
        service._reading = Mock(return_value=SimpleNamespace(points=[], name='reader'))
        service._native_process = Mock()
        service._native_process.basic.side_effect = [
            (AnalysisSample(key, i, dict(rss=100+i, read_bytes=i*1024)),) for i in range(3)]
        with patch('src.desktop.resources.matching_process') as process, patch.object(
                Path, 'read_text', return_value=''), patch('src.desktop.resources.time.sleep') as pause:
            process.return_value.cmdline.return_value = []
            outgoing, _, sample = service.ai_context(key)
        self.assertEqual(pause.call_count, 2)
        self.assertEqual(outgoing['sample_count'], 3)
        self.assertEqual(sample['window_seconds'], 2)
        self.assertEqual(outgoing['metrics']['read_bps'], 1024)

    def test_recent_rss_respects_disclosed_limit_and_hides_arguments(self):
        service = ProcessService.__new__(ProcessService)
        service._lock = threading.RLock()
        service._key, service._pressure, service._sample_at = (42, 2.0), {}, time.monotonic()
        history = AnalysisHistory(logical_cpus=1)
        for i in range(3):
            service._report = history.add(AnalysisSample(service._key, service._sample_at - 2 + i, dict(rss=i)))
        service._reading = Mock(return_value=Mock(points=[(i,i) for i in range(60)]))
        service._reading.return_value.name = 'reader'
        with patch('src.desktop.resources.matching_process') as process, patch.object(Path, 'read_text', return_value=''):
            process.return_value.cmdline.return_value = ['/tmp/reader', '--config=private', 'hidden']
            outgoing, _, _ = service.ai_context(service._key)
        self.assertEqual(outgoing['process']['cmdline'], 'reader --config […]')
        points = outgoing['trends']['rss_recent']
        self.assertLessEqual(len(points), 30)
        self.assertEqual((points[0], points[-1]), ([0, 0], [59, 59]))

    def test_file_summary_keeps_local_generation_out_of_request(self):
        self.files.summary.return_value = {'name': 'weights', 'risk': 'high', 'read_only': True}
        reply = self.api._dispatch('ai', dict(mode='cleanup', file=self.target))
        self.assertEqual(reply['snapshot'], self.files.summary.return_value)
        self.files.summary.assert_called_once_with(tool='large', id='item', scope='', generation=3)
        self.assertNotIn('generation', self.api._ai.ask.call_args.args[0])

    def test_only_known_files_can_be_revealed_or_excluded_after_confirmation(self):
        self.files.verified_file.return_value = Path('/tmp/scan/report.txt')
        with patch.object(DesktopApi, '_open_folder') as reveal:
            for change in ({}, {'confirmed': 1}, {'confirmed': True, 'path': '/tmp/other'},
                           {'confirmed': True, 'tool': 'cleanup'}, {'confirmed': True, 'workspace': 'matrix'}):
                for action in ('file_reveal', 'file_exclude'):
                    self.assertFalse(self.api.call(action, {**self.target, **change})['ok'])
            reveal.assert_not_called()
            self.api._settings.set_file_exclusion.assert_not_called()
            self.api._dispatch('file_reveal', dict(self.target, confirmed=True))
            reveal.assert_called_once_with(Path('/tmp/scan'))
            self.files.verified_file.assert_called_once_with(tool='large', generation=3, id='item', scope='')
            self.api._dispatch('file_exclude', dict(self.target, confirmed=True))
            self.api._settings.set_file_exclusion.assert_called_once_with('/tmp/scan/report.txt', True)
        self.files.execute.assert_not_called()

    def test_scan_exclusions_are_independent_and_reversible(self):
        self.api._settings.file_exclusions.return_value = ['/tmp/scan/report.txt']
        self.api._settings.matrix_exclusions.return_value = ['/tmp/other']
        for tool, excluded in (('large', '/tmp/scan/report.txt'), ('matrix', '/tmp/other')):
            self.api._dispatch('scan', dict(workspace=tool, roots=['/tmp/scan']))
            self.api._file_workspaces[tool].scan.assert_called_once_with(roots=['/tmp/scan'], exclude_paths=[excluded])
        self.assertFalse(self.api.call('file_include', {'path': '/tmp/other', 'confirmed': True})['ok'])
        self.assertFalse(self.api.call('file_include', {'path': '/tmp/scan/report.txt'})['ok'])
        self.api._dispatch('file_include', dict(path='/tmp/scan/report.txt', confirmed=True))
        self.api._settings.set_file_exclusion.assert_called_once_with('/tmp/scan/report.txt', False)
