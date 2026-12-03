"""Small, unprivileged smoke tests for the Python environment scanner."""
import os
from pathlib import Path
import tempfile
import threading
import time
import unittest

from src.desktop.python_environments import PythonEnvironmentService


class EnvironmentScanTest(unittest.TestCase):
    def test_reports_owned_cache_and_protects_project_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            project = home / 'project'
            project.mkdir()
            (project / '.git').mkdir()
            env = project / '.venv'
            env.mkdir()
            (env / 'pyvenv.cfg').write_text('home = /missing', encoding='utf-8')
            cache = home / '__pycache__'
            cache.mkdir()
            (cache / 'module.pyc').write_bytes(b'cache')
            uv = home / '.cache' / 'uv'
            uv.mkdir(parents=True)
            (uv / 'cached').write_bytes(b'123')
            old = time.time() - 90 * 86400
            for path in (cache / 'module.pyc', cache, uv / 'cached', uv):
                os.utime(path, (old, old))

            moved = []
            service = PythonEnvironmentService(home=home, recycle_path=moved.append)
            try:
                started = service.start()
                self.assertTrue(started['job_id'])
                service.wait(timeout=10)
                rows = {row['kind']: row for row in service.rows()['rows']}
                self.assertTrue(rows['venv']['broken'])
                self.assertTrue(rows['venv']['active'])
                self.assertFalse(rows['venv']['recyclable'])
                self.assertFalse(rows['uv_cache']['recyclable'])
                self.assertEqual(rows['pycache']['bytes'], 5)
                self.assertEqual(service.rows(kind='uv_cache')['total'], 1)

                candidate = service.preview(rows['pycache']['id'])
                (cache / 'module.pyc').write_bytes(b'changed')
                with self.assertRaises(ValueError):
                    service.recycle(candidate['token'], confirmed=True)
                self.assertFalse(moved)
                os.utime(cache / 'module.pyc', (old, old))
                service.start()
                service.wait(timeout=10)
                row = service.rows(kind='pycache')['rows'][0]
                candidate = service.preview(row['id'])
                service.recycle(candidate['token'], confirmed=True)
                self.assertEqual(moved, [cache])
            finally:
                service.shutdown()


    def test_broken_interpreter_symlink_is_measured_without_following(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            env = home / 'old-venv'
            env.mkdir()
            binary = env / 'bin'
            binary.mkdir()
            (binary / 'python').symlink_to(home / 'missing')
            marker = env / 'pyvenv.cfg'
            marker.write_text('home = /removed', encoding='utf-8')
            old = time.time() - 90 * 86400
            for path in (binary / 'python', marker, binary, env):
                os.utime(path, (old, old), follow_symlinks=False)

            moved = []
            service = PythonEnvironmentService(home=home, recycle_path=moved.append)
            try:
                service.start()
                service.wait(timeout=10)
                row = service.rows(kind='venv')['rows'][0]
                self.assertTrue(row['broken'])
                self.assertTrue(row['recyclable'])
                self.assertEqual(row['bytes'], marker.stat().st_size)
                preview = service.preview(row['id'])
                service.recycle(preview['token'], confirmed=True)
                self.assertEqual(moved, [env])
            finally:
                service.shutdown()

    def test_cancelled_inventory_cannot_be_recycled(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            cache = home / '__pycache__'
            cache.mkdir()
            (cache / 'module.pyc').write_bytes(b'cache')
            old = time.time() - 90 * 86400
            for path in (cache / 'module.pyc', cache):
                os.utime(path, (old, old))

            entered, release = threading.Event(), threading.Event()

            class PausedInventory(PythonEnvironmentService):
                def _inspect(self, path, *args):
                    value = super()._inspect(path, *args)
                    if path == cache:
                        entered.set()
                        release.wait(5)
                    return value

            service = PausedInventory(home=home)
            try:
                service.start()
                self.assertTrue(entered.wait(5))
                service.cancel()
                release.set()
                service.wait(timeout=10)
                self.assertEqual(service.state()['phase'], 'cancelled')
                rows = service.rows()['rows']
                self.assertTrue(rows)
                with self.assertRaises(ValueError):
                    service.preview(rows[0]['id'])
            finally:
                release.set()
                service.shutdown()

    def test_rejects_protected_and_symlink_roots(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            path = home / 'shortcut'
            path.symlink_to('/usr', target_is_directory=True)
            service = PythonEnvironmentService(home=home)
            with self.assertRaises(ValueError):
                service.start(['/usr'])
            with self.assertRaises(ValueError):
                service.start([str(path)])
            self.assertEqual(service.state()['phase'], 'idle')


if __name__ == '__main__':
    unittest.main()
