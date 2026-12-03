"""ReDesk 桌面服务入口。"""

from pathlib import Path
import threading
import psutil
from .resources import ProcessService
from .process_control import ProcessControl
from .files import FileService
from .python_environments import PythonEnvironmentService
from .directory_governance import DirectoryService
from .dependencies import DependencyService
from .resources import AppService
from ..platforms import system


class DesktopApi:
    def __init__(self, settings_dir=None):
        self._closed = False
        self._lock = threading.RLock()
        self._processes = ProcessService()
        self._control = ProcessControl()
        self._file_workspaces = {tool: FileService(purpose=tool) for tool in ('cleanup','large','duplicates','matrix')}
        self._files = self._file_workspaces['cleanup']
        self._python_environments = PythonEnvironmentService()
        self._directories = DirectoryService()
        self._processes.set_trace_listener(self._directories.notify)
        self._apps = AppService()
        self._dependencies = DependencyService(self._directories.preview, recycle_residue=self._directories.recycle_residue)

    def call(self, action, payload=None):
        try:
            if self._closed:
                raise ValueError('应用已关闭')
            if not isinstance(action, str) or (payload is not None and not isinstance(payload, dict)):
                raise ValueError('无效的请求')
            return {'ok': True, 'data': self._dispatch(action, payload or {})}
        except (ValueError, OSError, TypeError, KeyError, RuntimeError, psutil.Error) as error:
            message = str(error) or '操作未完成'
            return {'ok': False, 'error': message[:1500]}

    def _dispatch(self, action, data):
        if action == 'bootstrap':
            return {**{'theme':'light','model':'','models':[],'has_key':False,'settings_error':''}, 'platform': 'Linux', 'home': str(Path.home()), 'app_sources': list(system.APP_SOURCES)}
        if action == 'state':
            workspaces = {tool: service.state() for tool, service in self._file_workspaces.items()}
            return {
                'memory': self._processes.state(),
                'files': {**workspaces['cleanup'], 'workspaces': workspaces},
                'apps': self._apps.state(),
                'dependencies': self._dependencies.state(),
                'control': self._control.state(),
                'directories': self._directories.state(),
                'python_environments': self._python_environments.state(),
                'long_trace': {'sessions':[]},
                'ai': {'busy':False},
                'demo': {'running':False,'path':''},
            }
        file_routes = {'scan': 'scan', 'scan_cancel': 'cancel', 'file_groups': 'groups', 'file_rows': 'rows',
                       'duplicates': 'duplicates', 'duplicates_cancel': 'cancel_duplicates', 'matrix': 'matrix',
                       'cleanup_preview': 'preview', 'cleanup_execute': 'execute', 'reports': 'reports'}
        if action in ('cleanup_execute', 'cleanup_preview', 'duplicates', 'duplicates_cancel', 'file_groups', 'file_rows', 'matrix', 'reports', 'scan', 'scan_cancel'):
            arguments = dict(data)
            workspace = arguments.pop('workspace', 'cleanup')
            if workspace not in self._file_workspaces:
                raise ValueError('未知的文件工具')
            return getattr(self._file_workspaces[workspace], file_routes[action])(**arguments)
        if action in ('process_limit_apply', 'process_limit_clear'):
            with self._lock:
                selected = self._processes.state().get('selected')
                if not selected or list(selected['key']) != data.get('key'):
                    raise ValueError('只能管控当前选中的进程身份')
                operation = self._control.apply if action == 'process_limit_apply' else self._control.clear
                return operation(**data)
        routes = {
            'process_rows': self._processes.rows,
            'process_icons': self._processes.icons,
            'process_select': self._processes.select,
            'process_stop': self._processes.stop,
            'process_trace': self._processes.trace,
            'python_env_start': self._python_environments.start,
            'python_env_cancel': self._python_environments.cancel,
            'python_env_rows': self._python_environments.rows,
            'python_env_preview': self._python_environments.preview,
            'python_env_recycle': self._python_environments.recycle,
            'directory_add': self._directories.add,
            'directory_remove': self._directories.remove,
            'directory_rows': self._directories.rows,
            'vault_preview': self._directories.preview,
            'vault_recycle': self._directories.recycle,
            'vault_restore': self._directories.restore,
            'vault_purge': self._vault_purge,
            'deps_scan': self._dependencies.scan,
            'deps_rows': self._dependencies.rows,
            'deps_details': self._dependencies.details,
            'deps_preview': self._dependencies.preview,
            'deps_uninstall': self._dependencies.uninstall,
            'deps_residues': self._dependencies.residues,
            'deps_residue_recycle': self._dependencies.residue_recycle,
            'portable_register': self._dependencies.portable_register,
            'portable_keep': self._dependencies.portable_keep,
            'portable_preview': self._dependencies.portable_preview,
            'apps_scan': self._apps.scan,
            'app_rows': self._apps.rows,
        }
        if action in routes:
            return routes[action](**data)
        raise ValueError('不支持的操作')

    def _vault_purge(self, ids, confirmed, confirmation=''):
        if confirmation != '删除':
            raise ValueError('请输入「删除」以确认')
        return self._directories.purge(ids, confirmed=confirmed)

    def _shutdown(self):
        if self._closed:
            return
        self._closed = True
        self._processes.shutdown()
        self._control.shutdown()
        for service in self._file_workspaces.values():
            service.shutdown()
        self._python_environments.shutdown()
        self._directories.shutdown()
        self._apps.shutdown()
        self._dependencies.shutdown()
