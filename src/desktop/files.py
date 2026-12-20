"""网页桌面的扫描快照、有限分页和核心清理安全边界。"""
from collections import OrderedDict, deque
from dataclasses import dataclass, replace
import os
import math
from pathlib import Path
import secrets
import stat
import threading
import time

from ..core.ai import summarize_cleanup
from ..core.analysis import DirectoryEntry
from ..core.batch import ScanBatch, analyze_batch, build_matrix, record_key, scan_batch
from ..core.batch_cleanup import execute_batch_cleanup, prepare_batch_cleanup
from ..core.cleanup import CATEGORIES
from ..core.files import FileRecord, validate_plain_path
from ..core.storage import find_duplicates
from ..platforms import system


@dataclass(frozen=True)
class _Group:
    key: str
    name: str
    records: tuple
    risk: str = 'medium'
    reason: str = ''
    category: str = ''
    recommended: bool = False
    keep_one: bool = False


class FileService:
    def __init__(self, purpose=None):
        self._purpose = purpose
        self._lock = threading.RLock()
        self._threads = []
        self._closed = False
        self._generation = 0
        self._installed_generation = None
        self._cancel = threading.Event()
        self._duplicate_cancel = threading.Event()
        self._duplicate_job = 0
        self._busy = False
        self._status = '请选择扫描位置'
        self._progress = {'done': 0, 'total': 0, 'stage': ''}
        self._roots = []
        self._errors = []
        self._batch = None
        self._analysis = None
        self._metrics = dict(files=0, bytes=0, completed=False, targets=0, free=None)
        self._operation = dict(busy=False, message='')
        self._duplicate_state = self._empty_duplicates()
        self._duplicate_result = None
        self._group_index = {'cleanup': {}, 'large': {}, 'duplicates': {}}
        self._record_groups = {'cleanup': {}, 'large': {}, 'duplicates': {}}
        self._records = {}
        self._readonly = {}
        self._row_cache = OrderedDict()
        self._matrix_worker = None
        self._matrix_scope = None
        self._matrix_lock = threading.Lock()
        self._matrices = {}
        self._matrix_parents = {}
        self._previews = {}
        self._reports = deque(maxlen=20)

    @staticmethod
    def _empty_duplicates():
        return dict(busy=False, stage='', done=0, total=0, groups=0, redundant=0, complete=False,
                    minimum=None, scope='')

    @staticmethod
    def _tool(tool):
        tool = 'duplicates' if tool == 'duplicate' else tool
        if tool not in ('cleanup', 'large', 'duplicates'):
            raise ValueError('未知的文件工具')
        return tool

    def _available(self):
        if self._closed:
            raise ValueError('文件服务已关闭')
        if self._operation['busy']:
            raise ValueError('正在核验或执行清理，请稍后重试')

    def _scope(self, scope):
        if not scope:
            return ''
        if not isinstance(scope, str):
            raise ValueError('无效的扫描范围')
        key = os.path.normcase(os.path.abspath(scope))
        if self._batch is None or key not in {os.path.normcase(str(root)) for root in self._batch.roots}:
            raise ValueError('范围必须是本次扫描根目录')
        return key

    @staticmethod
    def _in_scope(record, scope):
        return not scope or os.path.normcase(str(record.root)) == scope

    def _start(self, action):
        self._threads = [thread for thread in self._threads if thread.is_alive()]
        thread = threading.Thread(target=action, daemon=True, name='desktop-files')
        self._threads.append(thread)
        thread.start()

    def state(self):
        with self._lock:
            return dict(generation=self._generation, busy=self._busy, status=self._status,
                        progress=dict(self._progress), metrics=dict(self._metrics), roots=list(self._roots),
                        errors=list(self._errors), categories=[dict(id=key, name=name) for key, name in CATEGORIES.items()],
                        duplicates={**self._duplicate_state, 'job': self._duplicate_job}, operation=dict(self._operation))

    def scan(self, roots, kind='folder', minimum=1024**2, *, exclude_paths=()):
        if type(minimum) is not int or minimum < 1:
            raise ValueError('最小文件大小必须大于0')
        if kind not in ('folder', 'disk'):
            raise ValueError('未知的扫描入口')
        if not isinstance(roots, (list, tuple)) or not roots:
            raise ValueError('请选择具体扫描目录')
        if kind == 'disk' and system.NAME != 'Windows':
            raise ValueError('当前平台不支持整盘扫描，请选择具体目录')
        exclusions = tuple(map(Path, exclude_paths))
        files_only = self._purpose in ('cleanup', 'large', 'duplicates')
        paths = []
        for value in roots:
            if not isinstance(value, (str, os.PathLike)) or not str(value).strip():
                raise ValueError('请选择具体扫描目录')
            path = Path(value)
            if not path.is_absolute():
                raise ValueError('扫描目录必须是绝对路径')
            path = Path(os.path.abspath(path))
            root = path == Path(path.anchor)
            if kind == 'folder' and root:
                raise ValueError('文件夹入口不接受根目录；Windows整盘扫描请使用磁盘入口')
            if kind == 'disk' and root and path not in system.list_disks():
                raise ValueError('请选择可用的磁盘根目录')
            validate_plain_path(path)
            if not path.is_dir():
                raise ValueError('请选择可访问的目录')
            if files_only or not any(path.is_relative_to(excluded) for excluded in exclusions):
                paths.append(path)
        if not paths:
            raise ValueError('所选目录均在扫描排除列表中')
        with self._lock:
            self._available()
            self._cancel.set()
            self._duplicate_cancel.set()
            self._generation += 1
            generation = self._generation
            cancel = self._cancel = threading.Event()
            self._duplicate_job += 1
            self._duplicate_state = self._empty_duplicates()
            self._duplicate_result = None
            self._previews.clear()
            self._batch = self._analysis = None
            self._records = {}
            self._readonly = {}
            self._group_index = {'cleanup': {}, 'large': {}, 'duplicates': {}}
            self._record_groups = {'cleanup': {}, 'large': {}, 'duplicates': {}}
            self._row_cache.clear()
            self._close_matrix()
            self._matrices.clear()
            self._matrix_parents.clear()
            self._roots = [str(path) for path in paths]
            self._errors = []
            self._busy, self._status = True, '正在扫描…'
            self._progress = dict(done=0, total=0, stage='扫描')
            self._metrics = dict(files=0, bytes=0, completed=False, targets=len(paths), free=None)
            observed = {}

            def progress(root, update):
                with self._lock:
                    if generation == self._generation and not cancel.is_set():
                        observed[str(root)] = (update.files, update.skipped)
                        self._progress = dict(done=sum(files for files, _ in observed.values()), total=0,
                                              skipped=sum(skipped for _, skipped in observed.values()),
                                              stage=update.stage)

            def work():
                try:
                    batch = scan_batch(paths, cancel=cancel, progress=progress,
                                       minimum_bytes=minimum if self._purpose == 'duplicates' else 0,
                                       exclude_paths=() if files_only else exclusions)
                    # 矩阵的路径剪枝会跳过整棵目录。单文件仅按普通文件键排除，即使扫描中
                    # 同名路径变为目录也不会漏扫子项。此时新快照尚未建立索引或参与内容比对。
                    if files_only and exclusions:
                        for snapshot in batch.snapshots:
                            for item in exclusions:
                                if item.is_relative_to(snapshot.root):
                                    snapshot.files.pop(item.relative_to(snapshot.root).as_posix(), None)
                    with self._lock:
                        if generation != self._generation:
                            return
                        self._progress = dict(done=len(batch.files), total=len(batch.files),
                                              skipped=batch.skipped, stage='整理结果')
                    analysis = analyze_batch(batch, purpose=self._purpose)
                    with self._lock:
                        if generation != self._generation:
                            return
                        if cancel.is_set() and not batch.cancelled:
                            batch = replace(batch, _cancelled=True)
                        self._install(batch, analysis)
                        if batch.cancelled:
                            self._status = '已停止 · 部分结果'
                        else:
                            self._status = '扫描完成' if batch.complete else '扫描完成 · 覆盖不完整'
                        self._progress = dict(done=len(batch.files), total=len(batch.files), skipped=batch.skipped,
                                              stage='已停止' if batch.cancelled else '完成')
                        if self._purpose == 'duplicates' and not batch.cancelled:
                            self._busy = False
                            self.duplicates(minimum=minimum)
                except Exception as error:
                    with self._lock:
                        if generation == self._generation:
                            self._errors = [str(error)]
                            self._status = '扫描未完成'
                finally:
                    with self._lock:
                        if generation == self._generation:
                            self._busy = False
            self._start(work)
            return self.state()

    def _install(self, batch, analysis):
        self._batch, self._analysis = batch, analysis
        self._roots = [str(root) for root in batch.roots]
        self._errors = list(batch.errors)
        # ScanBatch.files owns the canonical id -> immutable FileRecord map. Keep the
        # authorization maps keyed by those same records, not extra absolute path strings.
        self._records = batch.files
        self._readonly = {record: item.reason for item in analysis.cleanup.items
                          if item.risk == 'high' for record in item.records}
        cleanup = {_item.key: _Group(_item.key, _item.name, tuple(_item.records), _item.risk,
                    _item.reason, _item.category, _item.recommended) for _item in analysis.cleanup.items
                   if self._purpose in (None, 'cleanup')}
        large = _Group('large', '大文件', tuple(analysis.large_records), reason='大文件不一定无用；请确认用途后手动选择。')
        self._group_index = {'cleanup': cleanup, 'large': {'large': large} if large.records else {}, 'duplicates': {}}
        self._record_groups = {tool: {record: group for group in groups.values() for record in group.records}
                               for tool, groups in self._group_index.items()}
        self._row_cache.clear()
        self._close_matrix()
        self._matrices.clear()
        self._matrix_parents.clear()
        self._metrics = dict(files=len(batch.files), bytes=batch.total_bytes, completed=batch.complete,
                             targets=len(batch.roots), free=batch.free_bytes)
        self._installed_generation = self._generation

    def query_snapshot(self, *, host, fd):
        """One read-only handoff per settled desktop workspace; never a cleanup authority."""
        from ..platforms.linux.native_scanner import write_query_snapshot
        with self._lock:
            if (self._closed or self._batch is None or self._busy or self._duplicate_state['busy']
                    or self._operation['busy'] or self._purpose not in self._group_index):
                return None
            generation, job = self._generation, self._duplicate_job
            roots, readonly = self._batch.roots, self._readonly
            groups = tuple(self._group_index[self._purpose].values())
        # The immutable groups outlive a concurrent rescan. Do not hold the service
        # lock while writing: cancellation and the state publisher must stay responsive.
        result = write_query_snapshot(host, fd, roots, groups, readonly)
        with self._lock:
            if self._closed or (generation, job) != (self._generation, self._duplicate_job):
                return None
            return dict(result, generation=generation, job=job)

    def cancel(self):
        with self._lock:
            if self._operation['busy']:
                return self.state()
            if self._busy:
                self._cancel.set()
                self._status = '正在停止…'
                return self.state()
            self._cancel.set()
            self._cancel = threading.Event()
            self._duplicate_cancel.set()
            self._generation += 1
            self._duplicate_job += 1
            self._previews.clear()
            self._busy = False
            self._duplicate_state['busy'] = False
            if self._duplicate_result is None:
                self._duplicate_state['complete'] = False
            self._status = '已停止'
            return self.state()

    def _selection(self, tool, group, scope, query, minimum):
        tool = self._tool(tool)
        scope = self._scope(scope)
        if not isinstance(query, str) or not isinstance(group, str):
            raise ValueError('无效的文件筛选条件')
        if type(minimum) not in (int, float) or minimum < 0:
            raise ValueError('文件大小下限必须非负')
        query = query.strip().casefold()
        key = tool, group, scope, query, minimum
        if key not in self._row_cache:
            groups = self._group_index[tool]
            if group and group not in groups:
                raise ValueError('文件分组已失效，请刷新')
            source = groups[group].records if group else (record for item in groups.values() for record in item.records)
            records = tuple(sorted((record for record in source if self._in_scope(record, scope)
                                   and record.size >= minimum and (not query or query in str(record.path).casefold())),
                                   key=lambda record: (-record.size, record_key(record))))
            self._row_cache[key] = records
            # Keep Python fallback/AI queries bounded, even for million-file scans.
            while len(self._row_cache) > 1 and (len(self._row_cache) > 32
                   or sum(map(len, self._row_cache.values())) > 1_200_000):
                self._row_cache.popitem(last=False)
        self._row_cache.move_to_end(key)
        return self._row_cache[key]

    def _metadata(self, tool, record):
        group = self._record_groups[tool][record]
        if record in self._readonly:
            return group, 'high', self._readonly[record], True
        return group, group.risk, group.reason, False

    def groups(self, tool='cleanup', scope='', risk='', query='', category='', minimum=0):
        with self._lock:
            tool = self._tool(tool)
            records = self._selection(tool, '', scope, query, minimum)
            by_group = {}
            for record in records:
                group, item_risk, _, _ = self._metadata(tool, record)
                if not risk or risk == item_risk:
                    by_group.setdefault(group.key, []).append(record)
            result = []
            for key, group in self._group_index[tool].items():
                if category and group.category != category:
                    continue
                selected = by_group.get(key)
                if selected:
                    result.append(dict(id=key, name=group.name, category=group.category, risk=group.risk,
                                       reason=group.reason, recommended=group.recommended, count=len(selected),
                                       bytes=sum(record.size for record in selected),
                                       readonly=all(record in self._readonly for record in selected),
                                       keep_one=group.keep_one))
                    if group.keep_one:
                        result[-1]['keep_suggestions'] = {
                            rule: str(self._duplicate_keep(group.records, rule).path)
                            for rule in ('oldest', 'newest', 'shallowest')
                        }
            return result

    def rows(self, tool='cleanup', group='', scope='', query='', minimum=0, offset=0, limit=100,
             risk='', category='', sort='bytes', descending=True):
        if type(offset) is not int or offset < 0 or type(limit) is not int or limit < 1:
            raise ValueError('无效的分页参数')
        if sort not in ('name', 'path', 'bytes', 'risk', 'group') or type(descending) is not bool:
            raise ValueError('无效的排序条件')
        with self._lock:
            tool = self._tool(tool)
            records = self._selection(tool, group, scope, query, minimum)
            if risk or category:
                records = [record for record in records if (not risk or self._metadata(tool, record)[1] == risk)
                           and (not category or self._record_groups[tool][record].category == category)]
            if sort != 'bytes' or not descending:
                sort_keys = {
                    'name': lambda record: record.path.name.casefold(),
                    'path': lambda record: str(record.path).casefold(),
                    'bytes': lambda record: record.size,
                    'risk': lambda record: ('low', 'medium', 'high').index(self._metadata(tool, record)[1]),
                    'group': lambda record: self._record_groups[tool][record].name,
                }
                records = sorted(records, key=sort_keys[sort], reverse=descending)
            rows = []
            for record in records[offset:offset + min(limit, 200)]:
                item, risk, reason, readonly = self._metadata(tool, record)
                rows.append(dict(id=record_key(record), name=record.path.name, path=str(record.path), bytes=record.size,
                                 modified=record.modified_ns, risk=risk, reason=reason, readonly=readonly, group=item.key))
            return dict(total=len(records), rows=rows)

    def _scoped_batch(self, scope):
        scope = self._scope(scope)
        if self._batch is None:
            raise ValueError('请先完成扫描')
        if not scope:
            return self._batch
        return ScanBatch(tuple(snapshot for snapshot in self._batch.snapshots
                               if os.path.normcase(str(snapshot.root)) == scope), self._batch.errors,
                         self._batch.elapsed, self._batch.cancelled)

    def duplicates(self, minimum=1024**2, scope=''):
        if type(minimum) is not int or minimum < 1:
            raise ValueError('最小文件大小必须大于0')
        with self._lock:
            self._available()
            if self._busy:
                raise ValueError('请等待扫描完成')
            batch = self._scoped_batch(scope)
            self._duplicate_cancel.set()
            self._duplicate_job += 1
            job, generation = self._duplicate_job, self._generation
            cancel = self._duplicate_cancel = threading.Event()
            self._duplicate_result = None
            self._previews.clear()
            self._group_index['duplicates'] = {}
            self._record_groups['duplicates'] = {}
            self._row_cache.clear()
            self._duplicate_state = self._empty_duplicates()
            self._duplicate_state.update(busy=True, stage='比对文件内容', minimum=minimum, scope=scope)

            def current():
                return job == self._duplicate_job and generation == self._generation and not cancel.is_set()

            def progress(stage, done, total):
                with self._lock:
                    if current():
                        self._duplicate_state.update(stage=stage, done=done, total=total)

            def work():
                try:
                    result = None
                    if system.NAME == 'Linux':
                        from ..platforms.linux import native_scanner
                        if native_scanner.available():
                            workers = min((system.duplicate_workers(root) for root in batch.roots), default=1)
                            result = native_scanner.duplicates(batch, cancel, progress, minimum, workers)
                    if result is None:
                        result = find_duplicates(batch, cancel, progress, minimum_bytes=minimum)
                    with self._lock:
                        if not current():
                            return
                        self._duplicate_result = result
                        groups = {f'duplicate/{number}': _Group(f'duplicate/{number}', f'重复组 {number+1:03} · {records[0].path.name}',
                                  tuple(self._records[record_key(record)] for record in records),
                                  reason='已确认内容相同，但用途可能不同；每组至少保留一份。', keep_one=True)
                                  for number, records in enumerate(result.groups)}
                        self._group_index['duplicates'] = groups
                        self._record_groups['duplicates'] = {record: group for group in groups.values() for record in group.records}
                        self._row_cache.clear()
                        self._duplicate_state.update(stage='比对完成', groups=len(result.groups), redundant=result.redundant_bytes,
                                                     complete=result.complete, done=result.checked, total=result.checked)
                        self._errors.extend(result.errors)
                except Exception as error:
                    with self._lock:
                        if current():
                            self._errors.append(str(error))
                            self._duplicate_state['stage'] = '比对未完成'
                finally:
                    with self._lock:
                        if current():
                            self._duplicate_state['busy'] = False
            self._start(work)
            return self.state()

    def cancel_duplicates(self):
        with self._lock:
            self._available()
            self._duplicate_cancel.set()
            self._duplicate_job += 1
            self._duplicate_state = self._empty_duplicates()
            self._duplicate_state['stage'] = '已停止比对'
            self._duplicate_result = None
            self._group_index['duplicates'] = {}
            self._record_groups['duplicates'] = {}
            self._row_cache.clear()
            self._previews.clear()
            return self.state()

    def _close_matrix(self):
        if self._matrix_worker:
            self._matrix_worker.close()
            self._matrix_worker = self._matrix_scope = None

    def _matrix_page(self, batch, scope, relative, generation):
        from ..platforms.linux import native_scanner
        from ..platforms.linux.native_monitor import Worker

        with self._matrix_lock:
            with self._lock:
                if self._closed or generation != self._generation:
                    raise ValueError('扫描结果已更新，请刷新矩阵')
                if self._matrix_worker is None:
                    self._matrix_worker = Worker('matrix', os.environ['REDESK_NATIVE_SCANNER'])
                worker = self._matrix_worker
                load = scope != self._matrix_scope
            try:
                request = dict(relative=relative)
                if load:
                    request['snapshot'] = native_scanner.matrix_snapshot(batch)
                page = worker.call('load' if load else 'page', request)
            except (OSError, ValueError):
                with self._lock:
                    if worker is self._matrix_worker:
                        self._close_matrix()
                raise
            with self._lock:
                if worker is not self._matrix_worker or generation != self._generation:
                    raise ValueError('扫描结果已更新，请刷新矩阵')
                self._matrix_scope = scope
            page['breadcrumbs'].insert(0, dict(relative='', name=scope or '所有位置'))
            return dict(relative=relative, generation=generation, **page)

    def matrix(self, scope='', relative=''):
        with self._lock:
            if self._busy:
                raise ValueError('请等待扫描完成')
            batch = self._scoped_batch(scope)
            scope = self._scope(scope)
            generation = self._generation
            analysis = self._matrices.get(scope)
            parents = self._matrix_parents.get(scope, {})
            cancel = self._cancel
        if not isinstance(relative, str):
            raise ValueError('矩阵目录已失效，请返回根目录')
        if system.NAME == 'Linux' and os.environ.get('REDESK_NATIVE_SCANNER') and all(
                snapshot.backend == 'rust' for snapshot in batch.snapshots):
            return self._matrix_page(batch, scope, relative, generation)
        if analysis is None:
            analysis = build_matrix(batch, cancel=cancel)
            with self._lock:
                if generation != self._generation or analysis is None:
                    raise ValueError('扫描结果已更新，请刷新矩阵')
                self._matrices[scope] = analysis
                self._matrix_parents[scope] = {
                    entry.relative: (parent, entry.name) for parent, entries in analysis.children.items()
                    for entry in entries if isinstance(entry, DirectoryEntry)}
                parents = self._matrix_parents[scope]
        children = analysis.children
        if relative not in children:
            raise ValueError('矩阵目录已失效，请返回根目录')
        nodes = self._matrix_nodes(batch, children[relative])
        breadcrumbs = []
        cursor = relative
        while cursor:
            parent, label = parents[cursor]
            breadcrumbs.append(dict(relative=cursor, name=label))
            cursor = parent
        breadcrumbs.append(dict(relative='', name=scope or '所有位置'))
        breadcrumbs.reverse()
        with self._lock:
            if generation != self._generation:
                raise ValueError('扫描结果已更新，请刷新矩阵')
        return dict(relative=relative, generation=generation, breadcrumbs=breadcrumbs, nodes=nodes)

    @staticmethod
    def _matrix_nodes(batch, entries):
        nodes = []
        displayed = entries if len(entries) <= 200 else entries[:199]
        total = sum(entry.size for entry in entries)
        for entry in displayed:
            directory = isinstance(entry, DirectoryEntry)
            path = None
            if directory:
                components = entry.relative.split('/', 2)
                if len(components) == 3 and '\0' not in components[2]:
                    path = batch.snapshots[int(components[1])].root / components[2]
            else:
                path = entry.record.path
            nodes.append(dict(id=entry.relative if directory else record_key(entry.record), name=entry.name,
                              bytes=entry.size, count=entry.count, directory=directory,
                              modified_ns=entry.modified_ns or None,
                              share=entry.size / total if total else 0,
                              path=str(path) if path is not None else None,
                              relative=entry.relative if directory else ''))
        if len(entries) > 200:
            remainder = entries[199:]
            size = sum(entry.size for entry in remainder)
            nodes.append(dict(id='', name='其它', bytes=size, count=sum(entry.count for entry in remainder),
                              modified_ns=max(entry.modified_ns for entry in remainder) or None,
                              share=size / total if total else 0, path=None, directory=False, relative=''))
        return nodes

    def matrix_target(self, scope, relative, id, generation):
        matrix = self.matrix(scope, relative)
        if matrix['generation'] != generation:
            raise ValueError('矩阵结果已更新，请重新选择')
        path = next((node['path'] for node in matrix['nodes'] if node['id'] == id), None)
        if path is None:
            raise ValueError('只能操作当前矩阵中的实际文件或子目录')
        return path

    @staticmethod
    def _duplicate_keep(records, rule):
        keys = {
            'oldest': lambda record: record.modified_ns,
            'newest': lambda record: -record.modified_ns,
            'shallowest': lambda record: len(record.path.parts),
        }
        key = keys[rule]
        return min(records, key=lambda record: (key(record), record_key(record)))

    def _resolve_ids(self, selection, tool):
        if not isinstance(selection, dict):
            return selection
        if set(selection) - {'groups', 'ids', 'excluded', 'recommended', 'scope', 'query', 'risk', 'minimum', 'category', 'keep'}:
            raise ValueError('无效的选择描述')
        group_ids, explicit, excluded = (selection.get(field, []) for field in ('groups', 'ids', 'excluded'))
        if any(not isinstance(items, list) or any(not isinstance(key, str) for key in items)
               for items in (group_ids, explicit, excluded)) or type(selection.get('recommended', False)) is not bool:
            raise ValueError('无效的选择描述')
        scope = self._scope(selection.get('scope', ''))
        query, risk, minimum = selection.get('query', ''), selection.get('risk', ''), selection.get('minimum', 0)
        category = selection.get('category', '')
        keep = selection.get('keep', '')
        if (not isinstance(query, str) or risk not in ('', 'low', 'medium', 'high')
                or not isinstance(category, str) or keep not in ('', 'oldest', 'newest', 'shallowest')
                or type(minimum) not in (int, float) or not math.isfinite(minimum) or minimum < 0):
            raise ValueError('无效的选择筛选条件')
        query = query.strip().casefold()
        def matches(record):
            return (self._in_scope(record, scope) and record.size >= minimum
                    and (not query or query in str(record.path).casefold())
                    and (not category or self._record_groups[tool][record].category == category)
                    and (not risk or self._metadata(tool, record)[1] == risk))
        groups, members = self._group_index[tool], self._record_groups[tool]
        if any(key not in groups for key in group_ids):
            raise ValueError('文件分组已失效，请刷新')
        if any(self._records.get(key) not in members or not matches(self._records[key]) for key in explicit):
            raise ValueError('文件不属于当前工具或扫描范围')
        if any(self._records.get(key) not in members or not self._in_scope(self._records[key], scope) for key in excluded):
            raise ValueError('排除项不属于当前工具或扫描范围')
        chosen = {}
        excluded = set(excluded)
        for group in groups.values():
            if group.key not in group_ids and not (selection.get('recommended') and group.recommended):
                continue
            records = tuple(record for record in group.records if matches(record))
            # 整组选择会避开只读文件；明确传入只读文件仍在preview拒绝。
            candidates = [record for record in records if record not in self._readonly
                          and record_key(record) not in excluded]
            if group.keep_one and len(candidates) == len(group.records):
                retained = self._duplicate_keep(candidates, keep) if keep else candidates[0]
                candidates.remove(retained)
            chosen.update((record_key(record), None) for record in candidates)
        chosen.update((key, None) for key in explicit if key not in excluded)
        return list(chosen)

    def preview(self, ids, tool='cleanup', *, native_estimate=False):
        with self._lock:
            self._available()
            if self._busy:
                raise ValueError('请等待扫描完成')
            tool = self._tool(tool)
            ids = self._resolve_ids(ids, tool)
            if not isinstance(ids, (tuple, list)) or not ids or any(not isinstance(key, str) for key in ids):
                raise ValueError('请选择已扫描文件')
            if len(set(ids)) != len(ids):
                raise ValueError('清理清单包含重复文件')
            members = self._record_groups[tool]
            if any(self._records.get(key) not in members for key in ids):
                raise ValueError('文件不属于当前工具的已扫描记录')
            batch, generation = self._batch, self._generation
            records = tuple(self._records[key] for key in ids)
            notes = []
            for record in records:
                group, risk, reason, readonly = self._metadata(tool, record)
                if readonly:
                    raise ValueError('高风险文件仅供查看，不支持清理')
                notes.append((record_key(record), group.name, risk, reason))
            duplicate_groups = self._duplicate_result.groups if tool == 'duplicates' and self._duplicate_result else ()
            readonly = tuple(self._readonly)
            self._operation = dict(busy=True, message='正在核验清理清单…')
        try:
            plan = prepare_batch_cleanup(batch, records, risk_notes=tuple(notes), duplicate_groups=duplicate_groups, readonly=readonly)
            with self._lock:
                if generation != self._generation or self._closed:
                    raise ValueError('扫描结果已更新，请重新预览')
                token = secrets.token_urlsafe(32)
                medium = any(note[2] == 'medium' for note in notes)
                # 仅保留最近一次确认清单，避免长期保留旧文件身份快照。
                self._previews = {token: (generation, plan, medium)}
                distinct = dict.fromkeys((name, risk, reason) for _, name, risk, reason in notes)
                result = dict(token=token, count=len(plan.records), bytes=sum(record.size for record in plan.records),
                              medium=medium, notes=[dict(name=name, risk=risk, reason=reason) for name, risk, reason in distinct],
                              files=[dict(path=str(record.path), bytes=record.size) for record in plan.records[:100]])
                if native_estimate:
                    result['_estimate_inputs'] = [dict(path=str(record.path), device=record.device, inode=record.inode,
                                                       bytes=record.size, changed_ns=record.ctime_ns)
                                                  for record in plan.records[:4096]]
                return result
        finally:
            with self._lock:
                self._operation = dict(busy=False, message='清理仅移入回收站，同盘回收通常不会立即释放空间。')

    def execute(self, token, confirm_medium=False):
        with self._lock:
            self._available()
            if not isinstance(token, str) or token not in self._previews:
                raise ValueError('清理预览已失效，请重新预览')
            generation, plan, medium = self._previews[token]
            if generation != self._generation:
                self._previews.pop(token, None)
                raise ValueError('扫描结果已更新，请重新预览')
            if medium and confirm_medium is not True:
                raise ValueError('中风险文件需要明确确认')
            self._previews.pop(token)
            self._duplicate_cancel.set()
            self._duplicate_job += 1
            self._duplicate_state = self._empty_duplicates()
            self._operation = dict(busy=True, message='正在移入回收站…')
            batch = self._batch
        try:
            result = execute_batch_cleanup(plan)
            counts = {state: sum(item.state == state for item in result.results) for state in ('成功', '跳过', '失败')}
            message = f"已移入回收站 {counts['成功']} 项 · 跳过 {counts['跳过']} · 失败 {counts['失败']}；同盘回收通常不会立即释放空间。"
            report = dict(timestamp=time.time(), count=len(result.results), success=counts['成功'], skipped=counts['跳过'],
                          failed=counts['失败'], bytes=result.recycled_bytes, before_free=result.before_free,
                          after_free=result.after_free, message=message,
                          results_truncated=len(result.results) > 200,
                          results=[dict(id=record_key(item.record), path=str(item.record.path), bytes=item.record.size,
                                        state=item.state, message=item.message) for item in result.results[:200]])
            with self._lock:
                self._reports.appendleft({**report, 'results': [dict(item) for item in report['results']]})
            excluded = {record_key(item.record) for item in result.results if item.state in ('成功', '跳过')}
            snapshots = tuple(replace(snapshot, files={key: record for key, record in snapshot.files.items()
                              if record_key(record) not in excluded}) for snapshot in batch.snapshots)
            updated = ScanBatch(snapshots, batch.errors, batch.elapsed, batch.cancelled)
            analysis = analyze_batch(updated, purpose=self._purpose)
            with self._lock:
                if analysis is not None:
                    self._install(updated, analysis)
                self._duplicate_result = None
                self._status = '清理结果已更新'
                self._operation['message'] = message
            return report
        finally:
            with self._lock:
                self._operation['busy'] = False

    def reports(self):
        with self._lock:
            # 返回独立容器，调用方无法改写服务端审计记录。
            return [{**report, 'results': [dict(item) for item in report['results']]} for report in self._reports]

    def _require_generation(self, generation):
        # 停止任务可能保留旧行用于查看；新代号不能让旧行重新获得操作权限。
        if (self._closed or type(generation) is not int or generation != self._generation
                or generation != self._installed_generation):
            raise ValueError('扫描结果已更新，请重新选择文件')

    def verified_file(self, *, id, generation, tool, scope='') -> Path:
        """只供打开所在目录、排除扫描；不是清理授权，绝不从请求路径构造目标。"""
        with self._lock:
            self._available()
            self._require_generation(generation)
            compared = not self._duplicate_state['busy'] and self._duplicate_state['complete']
            if self._busy or not self._batch.complete or (tool == 'duplicates' and not compared):
                raise ValueError('扫描或比对不完整，请重新扫描')
            if tool != self._purpose or tool not in self._record_groups or not isinstance(id, str):
                raise ValueError('文件不属于当前工具')
            record = self._records.get(id)
            if (record is None or record not in self._record_groups[tool] or record.root not in self._batch.roots
                    or scope not in ('', str(record.root))):
                raise ValueError('文件不属于当前工具或扫描范围')
            try:
                path = validate_plain_path(record.path)
                # 同一次 lstat 核对类型、硬链接数及完整身份，不读取文件内容。
                info = path.lstat()
                if (not stat.S_ISREG(info.st_mode) or system.is_link(info) or info.st_nlink != 1
                        or not info.st_ino or FileRecord.from_stat(path, record.root, info) != record):
                    raise ValueError('文件身份不匹配')
            except (OSError, ValueError) as error:
                raise ValueError('文件已变化、包含链接或无法核实身份，请重新扫描') from error
            return path

    def summary(self, tool='cleanup', group='', id='', scope='', generation=None):
        with self._lock:
            if generation is not None:
                self._require_generation(generation)
            tool = self._tool(tool)
            record = None
            if id:
                record = self._records.get(id)
                if record is None or record not in self._record_groups[tool] or not self._in_scope(record, self._scope(scope)):
                    raise ValueError('文件记录已失效，请刷新')
                original = self._record_groups[tool][record]
                if group and original.key != group:
                    raise ValueError('文件不属于指定分组')
                _, risk, reason, readonly = self._metadata(tool, record)
                classified = self._analysis.cleanup.by_file.get(id)
                target = replace(original, risk=risk, reason=reason,
                                 category=classified.category if readonly and classified else original.category)
            else:
                records = self._selection(tool, group, scope, '', 0)
                if not group or group not in self._group_index[tool]:
                    raise ValueError('请选择具体文件或分组')
                target = replace(self._group_index[tool][group], records=records)
                readonly = any(item in self._readonly for item in records)
            return summarize_cleanup(target, record, platform=system.NAME,
                                     complete=bool(self._batch and self._batch.complete), read_only=readonly)

    def shutdown(self):
        with self._lock:
            self._closed = True
            self._close_matrix()
            self._cancel.set()
            self._duplicate_cancel.set()
            self._generation += 1
            self._duplicate_job += 1
            self._previews.clear()
            self._busy = False
            self._duplicate_state['busy'] = False
