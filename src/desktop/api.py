"""ReDesk 桌面服务入口。"""

from pathlib import Path
import threading
import psutil
from .resources import ProcessService
from ..platforms import system


class DesktopApi:
    def __init__(self, settings_dir=None):
        self._closed = False
        self._lock = threading.RLock()
        self._processes = ProcessService()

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
            return {**{'theme':'light','model':'','models':[],'has_key':False,'settings_error':''}, 'platform': 'Linux', 'home': str(Path.home()), 'app_sources': []}
        if action == 'state':
            return {
                'memory': self._processes.state(),
                'files': {'workspaces':{}},
                'apps': {'busy':False,'generation':0},
                'dependencies': {'busy':False,'generation':0},
                'control': {'capabilities':{},'managed':[]},
                'directories': {'vault':[],'roots':[],'generation':0},
                'python_environments': {'busy':False,'files_seen':0,'phase':'idle','generation':0},
                'long_trace': {'sessions':[]},
                'ai': {'busy':False},
                'demo': {'running':False,'path':''},
            }
        routes = {
            'process_rows': self._processes.rows,
            'process_icons': self._processes.icons,
            'process_select': self._processes.select,
        }
        if action in routes:
            return routes[action](**data)
        raise ValueError('不支持的操作')

    def _shutdown(self):
        if self._closed:
            return
        self._closed = True
        self._processes.shutdown()
