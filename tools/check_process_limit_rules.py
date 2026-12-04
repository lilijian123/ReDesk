"""Regression checks for persisted and automatically applied limits."""
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import Mock, patch

from src.desktop.process_control import ProcessControl
from src.desktop.settings import DesktopSettings


class RuleTests(TestCase):
    def test_persistence_and_priority_with_temporary_override(self):
        with TemporaryDirectory() as root, patch('src.desktop.settings.ai.read_secret', return_value=''):
            (Path(root) / '.desktop-settings.json').write_text('{"theme":"light"}', encoding='utf-8')
            settings = DesktopSettings(root)
            for name, dimension, value in (
                ('keyword', 'cmdline', '--worker'),
                ('old name', 'name', 'worker'),
                ('new name', 'name', 'worker'),
                ('path', 'exe', '/usr/bin/worker'),
            ):
                settings.save_process_limit_rule(name=name, dimension=dimension, value=value, limits={'cpu_weight': 50})
            settings.save(theme='dark')
            settings = DesktopSettings(root)
            self.assertEqual(len(settings.process_limit_rules()), 4)

            backend = Mock()
            backend.capabilities.return_value = {'platform': 'Linux', 'cpu': True}
            backend.apply.return_value = {}
            backend.is_attached.return_value = True
            with patch('src.desktop.process_control.matching_process') as process:
                process.return_value.exe.return_value = '/usr/bin/worker'
                process.return_value.cmdline.return_value = ['/usr/bin/worker', '--worker']
                control = ProcessControl(backend, protected_pids=(12344,))
                self.addCleanup(control.shutdown)
                row = SimpleNamespace(key=(12345, 1), name='worker')
                control.apply_rules([SimpleNamespace(key=(12344, 1), name='worker'), row], settings.process_limit_rules())
                self.assertEqual(control.state()['managed'][0]['rule']['name'], 'path')
                self.assertEqual(backend.apply.call_args.kwargs['cpu_weight'], 50)
                control.apply_rules([row], settings.process_limit_rules())
                self.assertEqual(backend.apply.call_count, 1)

                control.apply(row.key, cpu_cores=0.5, confirmed=True)
                settings.delete_process_limit_rule(settings.process_limit_rules()[-1]['id'])
                control.apply_rules([row], settings.process_limit_rules())
                self.assertEqual(backend.apply.call_count, 2)

                restarted = SimpleNamespace(key=(12345, 2), name='worker')
                control.apply_rules([restarted], settings.process_limit_rules())
                entry = next(item for item in control.state()['managed'] if item['key'] == [12345, 2])
                self.assertEqual(entry['rule']['name'], 'new name')
                self.assertEqual(entry['rule']['dimension'], 'name')

                newest = settings.process_limit_rules()[-1]
                settings.save_process_limit_rule(name='edited', dimension='name', value='worker',
                                                 limits={'cpu_weight': 75}, id=newest['id'])
                control.apply_rules([restarted], settings.process_limit_rules())
                self.assertEqual(backend.apply.call_args.kwargs['cpu_weight'], 75)
                older = next(rule for rule in settings.process_limit_rules() if rule['name'] == 'old name')
                updated = settings.save_process_limit_rule(name='old name', dimension='name', value='worker',
                                                           limits={'cpu_weight': 90}, id=older['id'])
                # Rule order in storage must not override the most recent timestamp.
                control.apply_rules([restarted], list(reversed(settings.process_limit_rules())))
                self.assertGreater(updated['updated_at'], newest['updated_at'])
                entry = next(item for item in control.state()['managed'] if item['key'] == [12345, 2])
                self.assertEqual(entry['rule']['id'], older['id'])
                self.assertEqual(backend.apply.call_args.kwargs['cpu_weight'], 90)
                settings.delete_process_limit_rule(older['id'])
                settings.delete_process_limit_rule(newest['id'])
                control.apply_rules([restarted], settings.process_limit_rules())
                entry = next(item for item in control.state()['managed'] if item['key'] == [12345, 2])
                self.assertEqual(entry['rule']['dimension'], 'cmdline')
                control.apply_rules([restarted], [])
                backend.clear.assert_called_once_with(restarted.key)
                self.assertFalse(next(item for item in control.state()['managed'] if item['key'] == [12345, 2])['active'])


if __name__ == '__main__':
    main()
