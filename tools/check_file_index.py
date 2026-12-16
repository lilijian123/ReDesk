"""Read-only desktop index contract; Rust also compares its pages with this real API."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch

from src.desktop.api import DesktopApi
from src.desktop.settings import DesktopSettings


@contextmanager
def desktop_fixture(host, *, grant_host=True):
    with TemporaryDirectory(prefix='redesk-query-') as temp:
        base = Path(temp)
        left, right = base / 'Straße', base / '右侧'
        (left / '__pycache__').mkdir(parents=True)
        right.mkdir()
        for i in range(213):
            (left / '__pycache__' / f'item{i:03}.pyc').write_bytes(bytes([i]))
        for path in (left / '张量.gguf', right / 'first.bin', right / 'sub\n "name".bin'):
            with path.open('wb') as stream:
                stream.truncate(1024**2)
        (left / 'ß.bin').write_bytes(b'same')
        (right / 'SS.bin').write_bytes(b'same')
        (right / '子目录').mkdir()
        (right / '子目录' / 'ß.BIN').write_bytes(b'same')
        now = int(time.time())
        os.utime(left / 'ß.bin', (now - 200, now - 200))
        os.utime(right / 'SS.bin', (now - 100, now - 100))
        with patch('src.core.ai.SECRET_ROOT', base):
            api = DesktopApi(settings=DesktopSettings(base), settings_dir=base, protected_pids=(host,),
                             file_host=host if grant_host else None)
            try:
                yield api, [str(left), str(right)]
            finally:
                api._shutdown()


def call(api, action, **params):
    result = api.call(action, params)
    if not result['ok']:
        raise AssertionError(result)
    return result['data']


def scan(api, workspace, roots):
    call(api, 'scan', workspace=workspace, roots=roots, minimum=1)
    deadline = time.monotonic() + 15
    while True:
        snapshot = call(api, 'state')['files']['workspaces'][workspace]
        if not snapshot['busy'] and not snapshot['duplicates']['busy']:
            assert snapshot['metrics']['files'] == 219, snapshot
            return snapshot
        if time.monotonic() > deadline:
            raise AssertionError(snapshot)
        time.sleep(.01)


@unittest.skipUnless(sys.platform == 'linux', 'Linux memfd')
class FileQueryTests(unittest.TestCase):
    def test_protecting_a_process_does_not_grant_index_access(self):
        host = os.getpid()
        with desktop_fixture(host, grant_host=False) as (api, roots):
            scan(api, 'large', roots)
            with os.fdopen(os.memfd_create('redesk-file-index'), 'rb') as handoff:
                payload = dict(workspace='large', host=host, fd=handoff.fileno())
                self.assertFalse(api.call('_file_query_snapshot', payload)['ok'])
                self.assertEqual(handoff.read(), b'')

    def test_snapshot_is_host_only_never_an_arbitrary_file_writer(self):
        host = os.getpid()
        with desktop_fixture(host) as (api, roots):
            scan(api, 'large', roots)
            path = Path(roots[0]) / 'ß.bin'
            with path.open('r+b') as ordinary:
                for pid in (host + 1, host):
                    self.assertFalse(api.call('_file_query_snapshot', dict(
                        workspace='large', host=pid, fd=ordinary.fileno()))['ok'])
            self.assertEqual(path.read_bytes(), b'same')
            with os.fdopen(os.memfd_create('redesk-file-index'), 'rb') as handoff:
                args = dict(host=host, fd=handoff.fileno(), workspace='large')
                snapshot = call(api, '_file_query_snapshot', **args)
                self.assertEqual(snapshot['count'], 3)
                self.assertTrue(handoff.read())
                # A descriptor cannot be reused to overwrite the previous snapshot.
                self.assertFalse(api.call('_file_query_snapshot', args)['ok'])

    def test_displayed_ids_still_require_matching_tool_scope_and_live_identity(self):
        with desktop_fixture(os.getpid()) as (api, roots):
            scan(api, 'large', roots)
            args = dict(workspace='large', tool='large')
            rows = call(api, 'file_rows', **args)['rows']
            readonly, = [row for row in rows if row['readonly']]
            normal = next(row for row in rows if not row['readonly'])
            for choice in ([readonly['id']], dict(ids=[normal['id']], scope=roots[0])):
                self.assertFalse(api.call('cleanup_preview', dict(**args, ids=choice))['ok'])
            self.assertEqual(call(api, 'cleanup_preview', **args, ids=[normal['id']])['count'], 1)
            Path(normal['id']).write_bytes(b'changed')
            self.assertFalse(api.call('cleanup_preview', dict(**args, ids=[normal['id']]))['ok'])


def export_comparisons(host, descriptors):
    """Called by the Rust integration test with one private memfd per workspace."""
    with desktop_fixture(host) as (api, roots):
        for workspace, fd in zip(('cleanup', 'large', 'duplicates'), descriptors, strict=True):
            state = scan(api, workspace, roots)
            common = dict(workspace=workspace, tool=workspace)
            metadata = call(api, '_file_query_snapshot', workspace=workspace, host=host, fd=fd)
            assert (metadata['generation'], metadata['job']) == (state['generation'], state['duplicates']['job'])
            probes = []

            def compare(action, **params):
                query = {**common, **params}
                probes.append([action, query, api.call(action, query)])

            group = call(api, 'file_groups', **common)[0]['id']
            for filters in ({}, dict(query=' strASSE '), dict(scope=roots[1]),
                            dict(query='ß.bin'), dict(query='张量'), dict(category='ai'),
                            dict(minimum=1.25), dict(risk='high'), dict(risk='medium'),
                            dict(category='ai', risk='high'), dict(category='ai', risk='medium'),
                            dict(query='ß', scope=roots[1], risk='medium')):
                compare('file_groups', **filters)
                compare('file_rows', limit=3, **filters)
            for sort in ('bytes', 'name', 'path', 'risk', 'group'):
                for descending in (True, False):
                    compare('file_rows', sort=sort, descending=descending, offset=1, limit=5)
            for params in (dict(group=group), dict(group=group, risk='high'),
                           dict(offset=100, limit=8), dict(offset=10000), dict(limit=1000),
                           dict(group='missing'), dict(scope='/'), dict(limit=0),
                           dict(sort='unsupported'), dict(offset=True), dict(minimum=-1),
                           dict(minimum=True), dict(descending=0), dict(sort='name', limit=5),
                           dict(sort='path', limit=5), dict(sort='name', limit=5)):
                compare('file_rows', **params)
            print(json.dumps([metadata, probes], ensure_ascii=False), flush=True)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--export']:
        export_comparisons(int(sys.argv[2]), list(map(int, sys.argv[3:])))
    else:
        unittest.main()
