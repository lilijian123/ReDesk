"""AI 文件解读使用真实扫描记录；测试只在隔离目录中操作自建样本。"""
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from unittest import TestCase, main
from unittest.mock import patch

from src.core.batch import scan_batch
from src.desktop.files import FileService
from src.desktop.settings import DesktopSettings


class FileActionTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory(prefix='redesk-actions-')
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.left, self.right = self.base / '左侧', self.base / 'right'
        self.left.mkdir()
        self.right.mkdir()
        self.target = self.left / '本地模型.gguf'
        self.peer = self.right / self.target.name
        for path in (self.target, self.peer, self.right / 'third.gguf'):
            with path.open('wb') as stream:
                stream.truncate(1024**2)
        self.service = FileService(purpose='cleanup')
        self.addCleanup(self.service.shutdown)

    def scan(self, service=None, *, roots=None, exclusions=()):
        service = service or self.service
        service.scan(roots or [self.left, self.right], exclude_paths=exclusions)
        deadline = time.monotonic() + 10
        while True:
            state = service.state()
            if not state['busy'] and not state['duplicates']['busy']:
                self.assertFalse(state['errors'], state)
                return state
            if time.monotonic() > deadline:
                self.fail(str(state))
            time.sleep(.01)

    def target_args(self):
        generation = self.scan()['generation']
        row, = self.service.rows(scope=str(self.left))['rows']
        self.assertTrue(row['readonly'])
        return dict(id=row['id'], tool='cleanup', scope=str(self.left), generation=generation)

    def test_read_only_record_allows_navigation_but_not_cleanup(self):
        args = self.target_args()
        self.assertEqual(self.service.verified_file(**args), self.target)
        with self.assertRaises(ValueError):
            self.service.preview([args['id']])
        self.assertTrue(self.service.summary(**args)['read_only'])
        self.assertTrue(self.service.summary(id=args['id'])['read_only'])
        for change in (dict(tool='large'), dict(tool='matrix'), dict(scope=str(self.right)),
                       dict(scope=str(self.left) + '/other/..'), dict(scope=False), dict(id=[]),
                       dict(id=str(self.base / 'outside')), dict(id=str(self.left)), dict(generation=True),
                       dict(generation=None), dict(generation=float(args['generation']))):
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.service.verified_file(**{**args, **change})

    def test_same_path_new_scan_and_cancel_do_not_reauthorize_stale_actions(self):
        args = self.target_args()
        self.scan()
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)
        with self.assertRaises(ValueError):
            self.service.summary(**args)
        args['generation'] = self.service.cancel()['generation']
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)

    def test_partial_scan_and_unclassified_records_are_not_action_targets(self):
        other = self.right / 'ordinary.txt'
        other.touch()
        args = self.target_args()
        with self.assertRaises(ValueError):
            self.service.verified_file(id=str(other), generation=args['generation'], tool='cleanup')
        (self.left / 'skipped').symlink_to(self.target)
        state = self.scan()
        self.assertFalse(state['metrics']['completed'])
        with self.assertRaises(ValueError):
            self.service.verified_file(**{**args, 'generation': state['generation']})

    def test_changed_metadata_invalidates_actions_without_reading_file_contents(self):
        args = self.target_args()
        before = self.target.stat()
        self.target.chmod(0o400)
        self.assertEqual(self.target.stat().st_mtime_ns, before.st_mtime_ns)
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)

    def test_replaced_or_disappeared_file_is_not_the_scanned_target(self):
        args = self.target_args()
        before = self.target.stat()
        self.target.rename(self.base / 'original')
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)
        with self.target.open('wb') as stream:
            stream.truncate(before.st_size)
        os.utime(self.target, ns=(before.st_atime_ns, before.st_mtime_ns))
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)

    def test_rejects_hardlinks_and_rebound_parent_even_for_identical_inode(self):
        os.link(self.target, self.base / 'alias')
        args = self.target_args()
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)
        args = dict(args, id=str(self.peer), scope=str(self.right))
        self.assertEqual(self.service.verified_file(**args), self.peer)
        moved = self.right.rename(self.base / 'moved')
        self.right.symlink_to(moved, target_is_directory=True)
        with self.assertRaises(ValueError):
            self.service.verified_file(**args)

    def settings(self):
        config = self.base / '.desktop-settings.json'
        if not config.exists():
            config.write_text('{"theme":"dark"}', encoding='utf-8')
        with patch('src.desktop.settings.ai.read_secret', return_value=''):
            return DesktopSettings(self.base)

    def test_exact_file_exclusion_applies_to_three_tools_and_not_matrix(self):
        settings = self.settings()
        args = self.target_args()
        path = str(self.service.verified_file(**args))
        settings.set_file_exclusion(path, True)
        self.assertEqual(self.service.verified_file(**args), self.target)
        settings.set_matrix_exclusion(str(self.right), True)
        for tool in ('cleanup', 'large', 'duplicates'):
            service = FileService(purpose=tool)
            self.addCleanup(service.shutdown)
            state = self.scan(service, exclusions=self.settings().file_exclusions())
            self.assertEqual(state['metrics']['files'], 2)
            rows = service.rows(tool=tool)['rows']
            self.assertEqual({row['id'] for row in rows}, {str(self.peer), str(self.right / 'third.gguf')})
            self.assertEqual(service.verified_file(tool=tool, id=str(self.peer),
                                                   generation=state['generation']), self.peer)
        matrix = FileService(purpose='matrix')
        self.addCleanup(matrix.shutdown)
        state = self.scan(matrix, exclusions=self.settings().matrix_exclusions())
        self.assertEqual((state['roots'], state['metrics']['files']), ([str(self.left)], 1))
        self.assertEqual(settings.set_file_exclusion(path, False), [])
        self.assertEqual(self.scan(exclusions=self.settings().file_exclusions())['metrics']['files'], 3)

    def test_excluded_file_reused_as_directory_never_prunes_children_or_root(self):
        exclusions = [str(self.target)]
        child = self.target / 'keep.gguf'

        def swap_before_walk(*args, **kwargs):
            self.target.rename(self.base / 'saved')
            self.target.mkdir()
            child.touch()
            return scan_batch(*args, **kwargs)

        with patch('src.desktop.files.scan_batch', side_effect=swap_before_walk):
            self.scan(roots=[self.left], exclusions=exclusions)
        self.assertEqual([row['id'] for row in self.service.rows()['rows']], [str(child)])
        self.scan(roots=[self.target], exclusions=exclusions)
        self.assertEqual([row['id'] for row in self.service.rows()['rows']], [str(child)])

    def test_persisted_exclusions_are_bounded_independent_and_reversible(self):
        settings = self.settings()
        self.assertEqual(settings.file_exclusions(), [])
        path = str(self.target)
        rule = settings.save_process_limit_rule('worker', 'name', 'worker', {'cpu_weight': 50})
        settings.set_file_exclusion(path, True).clear()
        self.assertEqual(settings.file_exclusions(), [path])
        settings.set_file_exclusion(path, True)
        settings.set_matrix_exclusion(str(self.left), True)
        settings.save(long_trace_min_free_mib=100)
        settings = self.settings()
        self.assertEqual(settings.file_exclusions(), [path])
        self.assertEqual(settings.matrix_exclusions(), [str(self.left)])
        self.assertEqual(settings.process_limit_rules(), [rule])
        self.assertEqual(settings.public()['theme'], 'dark')
        self.assertEqual(settings.public()['long_trace_min_free_mib'], 100)
        with patch('src.desktop.settings._FILE_EXCLUSION_LIMIT', 1), self.assertRaises(ValueError):
            settings.set_file_exclusion(str(self.peer), True)
        self.target.rename(self.base / 'moved')
        with patch('src.desktop.settings.os.replace', side_effect=OSError()), self.assertRaises(OSError):
            settings.set_file_exclusion(path, False)
        self.assertEqual(settings.file_exclusions(), [path])
        settings.set_file_exclusion(path, False)
        self.assertEqual(self.settings().file_exclusions(), [])
        self.assertEqual(self.settings().matrix_exclusions(), [str(self.left)])

    def test_bad_settings_cannot_turn_file_exclusions_into_directory_rules(self):
        path = str(self.target)
        bad = [None, 0, [], '/', 'relative', '/' + path, path + '/..', path + '\0', '/\ud800', '/' + '甲' * 1400]
        config = self.base / '.desktop-settings.json'
        config.write_text(json.dumps(dict(file_exclusions=[*bad, path, path])), encoding='utf-8')
        settings = self.settings()
        self.assertEqual(settings.file_exclusions(), [path])
        os.link(self.peer, self.base / 'alias')
        for value in [*bad, str(self.left), str(self.peer)]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                settings.set_file_exclusion(value, True)
        with self.assertRaises(ValueError):
            settings.set_file_exclusion(path, 'false')


if __name__ == '__main__':
    main()
