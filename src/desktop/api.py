"""本地网页唯一业务入口；只公开白名单动作，不公开内部服务或凭据。"""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import threading

import psutil

from ..core.files import validate_cleanup_path
from ..platforms import system
from ..demo.workload import create_demo_directory, launch_demo
from .ai import AiService
from .settings import DesktopSettings
from .files import FileService
from .resources import AppService, ProcessService
from .process_control import ProcessControl
from .pressure_guard import guard_config
from .directory_governance import DirectoryService, _MATRIX
from .dependencies import DependencyService
from .python_environments import PythonEnvironmentService


class DesktopApi:
    def __init__(self, settings=None, files=None, processes=None, apps=None,
                 control=None, directories=None, dependencies=None, settings_dir=None, protected_pids=(),
                 process_host=None, file_host=None):
        self._settings = settings or DesktopSettings()
        self._long_trace = None
        if system.NAME == 'Linux':
            from ..platforms.linux.long_trace import LongTraceService
            self._long_trace = LongTraceService(settings_dir)
        self._files = files or FileService(purpose='cleanup')
        self._file_host = file_host if file_host in protected_pids else None
        self._file_workspaces = {'cleanup': self._files,
                                 **{tool: FileService(purpose=tool) for tool in ('large', 'duplicates', 'matrix')}}
        self._control = control or ProcessControl(protected_pids=protected_pids,
                                                  pressure_config=self._settings.pressure_guard())
        self._processes = processes or ProcessService(
            on_refresh=self._refresh_processes, process_host=process_host,
            needs_rows=(lambda: self._control.needs_refresh(self._settings.process_limit_rules()))
            if isinstance(self._control, ProcessControl) else None)
        self._apps = apps or AppService()
        self._directories = directories or DirectoryService()
        self._dependencies = dependencies or DependencyService(self._directories.preview,
            recycle_residue=self._directories.recycle_residue)
        self._processes.set_trace_listener(self._directories.notify)
        if hasattr(self._directories, 'set_replay_listener') and hasattr(self._processes, 'note_growth'):
            self._directories.set_replay_listener(self._processes.note_growth)
        self._ai = AiService()
        self._python_environments = PythonEnvironmentService()
        self._closed = False
        self._demo_process, self._demo_root = None, None
        self._lock = threading.RLock()

    def _refresh_processes(self, rows, pressure):
        self._control.refresh(rows, self._settings.process_limit_rules(), pressure)

    def _save_pressure_guard(self, **data):
        if system.NAME != 'Linux':
            raise ValueError('压力护栏仅支持 Linux')
        if not {'enabled', 'threshold', 'low_priority', 'allowlist'} <= data.keys():
            raise ValueError('护栏策略不完整')
        with self._lock:
            current = self._settings.pressure_guard()
            config = guard_config(**{'mode': current['mode'], **data})
            self._control.configure_pressure(config, persist=lambda: self._settings.save_pressure_guard(**config))
            return config

    def call(self, action, payload=None):
        try:
            if self._closed: raise ValueError('应用已关闭')
            if not isinstance(action, str) or (payload is not None and not isinstance(payload, dict)):
                raise ValueError('无效的请求')
            payload = payload or {}
            return {'ok': True, 'data': self._dispatch(action, payload)}
        except (ValueError, OSError, TypeError, KeyError, RuntimeError, psutil.Error) as error:
            message = str(error) or '操作未完成'
            key, _ = self._settings.credentials()
            if key: message = message.replace(key, '[已隐藏]')
            return {'ok': False, 'error': message[:1500]}

    def _dispatch(self, action, data):
        if action == 'incident_replay':
            return self._processes.incident_replay()
        if action == 'system_tools':
            if system.NAME != 'Linux':
                return {}
            from .system_tools import linux_tool_status
            return linux_tool_status()
        if action == 'bootstrap':
            return {**self._settings.public(), 'platform': system.NAME,
                    'can_disk_scan': system.HAS_DISK_SCAN, 'can_force_stop': getattr(system, 'CAN_FORCE_STOP', False),
                    'can_trace': system.NAME in ('Linux', 'Windows'), 'home': str(Path.home()),
                    'disks': [str(path) for path in system.list_disks()] if system.HAS_DISK_SCAN else [],
                    'app_sources': list(system.APP_SOURCES)}
        if action in ('state', '_stream_state'):
            live = action == '_stream_state'
            workspaces = {tool: service.state() for tool, service in self._file_workspaces.items()}
            files = {**workspaces['cleanup'], 'workspaces': workspaces}
            return {'files': files, 'memory': self._processes.stream_state() if live else self._processes.state(),
                    'apps': self._apps.state(),
                    'ai': self._ai.state(), 'operation': next((state['operation'] for state in workspaces.values()
                                                              if state.get('operation', {}).get('busy')), {}),
                    'control': self._control.state(live=True) if live else self._control.state(),
                    'directories': self._directories.state(),
                    'dependencies': self._dependencies.state(),
                    'python_environments': self._python_environments.state(),
                    'long_trace': self._long_trace.state(live=live) if self._long_trace else {'sessions': []},
                    'demo': self._demo_snapshot()}
        if action == 'process_select':
            with self._lock:
                previous = self._processes.state().get('selected')
                selected = self._processes.select(**data)
                if not previous or list(previous['key']) != list(selected['key']):
                    self._ai.reset_process()
                return selected
        if action in ('process_limit_apply', 'process_limit_clear'):
            with self._lock:
                selected = self._processes.state().get('selected')
                if not selected or list(selected['key']) != data.get('key'):
                    raise ValueError('只能管控当前选中的进程身份')
                operation = self._control.apply if action == 'process_limit_apply' else self._control.clear
                return operation(**data)
        if action == '_file_query_snapshot':
            if system.NAME != 'Linux' or not self._file_host or data.get('host') != self._file_host:
                raise ValueError('无效的文件索引宿主')
            workspace = data.get('workspace')
            if workspace not in ('cleanup', 'large', 'duplicates'):
                raise ValueError('未知的文件工具')
            return self._file_workspaces[workspace].query_snapshot(host=self._file_host, fd=data.get('fd'))
        file_routes = {'scan': 'scan', 'scan_cancel': 'cancel', 'file_groups': 'groups', 'file_rows': 'rows',
                       'duplicates': 'duplicates', 'duplicates_cancel': 'cancel_duplicates', 'matrix': 'matrix',
                       'cleanup_preview': 'preview', '_cleanup_preview_native': 'preview',
                       'cleanup_execute': 'execute', 'reports': 'reports'}
        if action in file_routes:
            arguments = dict(data)
            workspace = arguments.pop('workspace', 'cleanup')
            if workspace not in self._file_workspaces:
                raise ValueError('未知的文件工具')
            if action == 'scan':
                arguments['exclude_paths'] = (self._settings.matrix_exclusions() if workspace == 'matrix'
                                              else self._settings.file_exclusions())
            if file_routes[action] == 'preview':
                arguments['native_estimate'] = action == '_cleanup_preview_native' and system.NAME == 'Linux'
            return getattr(self._file_workspaces[workspace], file_routes[action])(**arguments)
        if action in ('file_reveal', 'file_exclude', 'file_include'):
            return self._file_action(action, **data)
        if action in ('matrix_vault_preview', 'matrix_exclude'):
            path = self._file_workspaces['matrix'].matrix_target(**data)
            if action == 'matrix_vault_preview':
                return self._directories.preview([path], source=_MATRIX)
            return self._settings.set_matrix_exclusion(path, True)
        if action == 'matrix_include':
            return self._settings.set_matrix_exclusion(data['path'], False)
        routes = {
            'matrix_exclusions': self._settings.matrix_exclusions,
            'file_exclusions': self._settings.file_exclusions,
            'process_rows': self._processes.rows, 'process_icons': self._processes.icons,
            'process_command_line': self._processes.command_line,
            'process_stop': self._processes.stop,
            'process_trace': self._processes.trace, 'apps_scan': self._apps.scan,
            'app_rows': self._apps.rows, 'settings_save': self._settings.save,
            'settings_clear_key': self._settings.clear_key, 'ai_cancel': self._ai.cancel,
            'ai_request': self._ai.request_data,
            'cleanup_directory_check': self._cleanup_directory_check,
            'process_limit_rules': self._settings.process_limit_rules,
            'pressure_guard_save': self._save_pressure_guard,
            'pressure_guard_restore': self._control.restore_pressure,
            'pressure_diagnostics': self._control.pressure_diagnostics,
            'pressure_experiment_start': self._control.start_pressure_experiment,
            'pressure_experiment_cancel': self._control.cancel_pressure_experiment,
            'process_limit_rule_save': self._settings.save_process_limit_rule,
            'process_limit_rule_delete': self._settings.delete_process_limit_rule,
            'directory_add': self._directories.add, 'directory_remove': self._directories.remove,
            'directory_rows': self._directories.rows,
            'directory_growth': self._directories.growth_history,
            'directory_growth_preview': self._directories.growth_preview, 'vault_preview': self._directories.preview,
            'vault_recycle': self._directories.recycle, 'vault_restore': self._directories.restore,
            'vault_purge': self._vault_purge,
            'deps_scan': self._dependencies.scan, 'deps_rows': self._dependencies.rows,
            'deps_details': self._dependencies.details, 'deps_preview': self._dependencies.preview,
            'deps_uninstall': self._dependencies.uninstall,
            'deps_residues': self._dependencies.residues,
            'deps_residue_recycle': self._dependencies.residue_recycle,
            'portable_register': self._dependencies.portable_register,
            'portable_keep': self._dependencies.portable_keep,
            'portable_preview': self._dependencies.portable_preview,
            'python_env_start': self._python_environments.start,
            'python_env_cancel': self._python_environments.cancel,
            'python_env_rows': self._python_environments.rows,
            'python_env_preview': self._python_environments.preview,
            'python_env_recycle': self._python_environments.recycle,
        }
        if action in routes: return routes[action](**data)
        if action.startswith('long_trace_'):
            if self._long_trace is None:
                raise ValueError('长时块采集仅支持 Linux')
            if action == 'long_trace_start':
                minimum = self._settings.public()['long_trace_min_free_mib'] * 1024**2
                data.setdefault('created', None)
                return self._long_trace.start(**data, minimum_free_bytes=minimum)
            operations = {'long_trace_stop': self._long_trace.stop,
                          'long_trace_convert': self._long_trace.convert,
                          'long_trace_devices': self._long_trace_devices,
                          'long_trace_output': self._long_trace.output_directories,
                          'long_trace_open': self._long_trace_open,
                          'long_trace_fio_profile': self._long_trace.fio_profile,
                          'long_trace_fio_text': self._long_trace.fio_text}
            if action in operations:
                return operations[action](**data)
        if action == 'block_trace':
            return self._processes.block_trace(**data)
        if action == 'ai':
            return self._ask_ai(data)
        if action == 'demo': return self._demo(bool(data.get('enabled', True)))
        raise ValueError('不支持的操作')

    def _ask_ai(self, data):
        mode = data.get('mode', 'analyze')
        key, model = self._settings.credentials()
        if not key:
            raise ValueError('请先在设置中保存 DeepSeek API Key。')
        if mode == 'cleanup':
            file = dict(data['file'])
            workspace = file.pop('workspace', 'cleanup')
            if workspace not in ('cleanup', 'large', 'duplicates') or file.get('tool', workspace) != workspace:
                raise ValueError('未知的文件工具')
            summary = self._file_workspaces[workspace].summary(**{'tool': workspace, **file})
            result = self._ai.ask(summary, mode, key, model, summary.get('name', '清理项'))
            return {**result, 'snapshot': summary}
        if mode not in ('analyze', 'predict', 'process'):
            raise ValueError('不支持的分析方式')
        if mode == 'process':
            summary, identity, sample = self._processes.ai_context(data['key'])
        else:
            # 详情入口只发送数值摘要，图表和本地系统压力另走一次性返回值。
            summary, identity, sample = self._processes.summary(data.get('key'))
        name, pid = summary['process']['name'], identity[0]
        subject = identity if system.NAME == 'Linux' else None
        if mode == 'process' and subject is not None:
            config = self._settings.pressure_guard()
            control = self._control.state()
            match = name.lower()
            active = (control.get('pressure_guard') or {}).get('active')
            summary['can_suggest_low_priority'] = match not in config['allowlist'] + config['low_priority']
            summary['pressure_guard'] = {
                'enabled': config['enabled'], 'threshold': config['threshold'], 'mode': config.get('mode', 'live'),
                'low_priority': match in config['low_priority'], 'allowlisted': match in config['allowlist'],
                'protecting_target': bool(active and tuple(active['key']) == identity),
            }
        result = self._ai.ask(summary, mode, key, model, f'{name} · PID {pid}', subject)
        return {**result, 'snapshot': sample}

    def _file_action(self, action, *, confirmed=False, **target):
        if confirmed is not True:
            raise ValueError('请先核对并确认文件操作')
        if action == 'file_include':
            if set(target) != {'path'} or target['path'] not in self._settings.file_exclusions():
                raise ValueError('文件排除项已失效，请刷新')
            return self._settings.set_file_exclusion(target['path'], False)
        workspace = target.pop('workspace', None)
        if (workspace not in ('cleanup', 'large', 'duplicates') or target.get('tool') != workspace
                or set(target) - {'tool', 'scope', 'id', 'generation'}):
            raise ValueError('请从原扫描结果重新选择文件')
        # 目标始终由本地扫描记录解析；不接受模型或调用方提供的路径。
        path = self._file_workspaces[workspace].verified_file(**target)
        if action == 'file_reveal':
            return DesktopApi._open_folder(path.parent)
        return self._settings.set_file_exclusion(str(path), True)

    @staticmethod
    def _cleanup_directory_check(path):
        directory = Path(path).expanduser()
        if not directory.is_absolute() or not directory.is_dir():
            raise ValueError('建议的目录不存在，请重新选择')
        return str(validate_cleanup_path(directory))

    def _vault_purge(self, ids, confirmed, confirmation=''):
        if confirmation != '删除':
            raise ValueError('请输入「删除」以确认')
        return self._directories.purge(ids, confirmed=confirmed)

    @staticmethod
    def _long_trace_devices(key=None):
        from ..platforms.linux.long_trace import capture_target
        from ..platforms.linux.block_trace import _disk_node
        suggested = set()
        if key is not None:
            process, _, _ = capture_target(*key)
            root = Path('/proc', str(process.pid), 'root')
            try:
                open_files = process.open_files()
            except psutil.AccessDenied:
                open_files = []
            for item in open_files:
                try:
                    suggested.add(str(_disk_node(root / item.path.lstrip('/'))))
                except (OSError, ValueError):
                    continue
        def lsblk(column):
            return subprocess.check_output(
                ['/usr/bin/lsblk', '--json', '--paths', '--tree', '--output', 'NAME,SIZE,MODEL,RO,' + column],
                text=True, timeout=5, stderr=subprocess.DEVNULL)

        try:
            try:
                result = lsblk('MOUNTPOINTS')
            except subprocess.CalledProcessError:
                result = lsblk('MOUNTPOINT')  # 兼容不支持多挂载点的旧版 util-linux。
        except (OSError, subprocess.SubprocessError) as error:
            raise ValueError('无法读取可用块设备') from error

        def describe(item):
            # 仅展示可采集的顶层设备；系统盘、交换区可能实际挂载在分区或逻辑卷上。
            mounts = set()
            nodes = [item]
            while nodes:
                node = nodes.pop()
                mounts.update(node.get('mountpoints') or [node.get('mountpoint')])
                nodes.extend(node.get('children') or [])
            roles = [role for role, present in (
                ('system', '/' in mounts), ('swap', '[SWAP]' in mounts),
                ('readonly', item.get('ro') in (True, '1'))) if present]
            size = (item.get('size') or '').strip()
            label = ' · '.join(value for value in ((item.get('model') or '').strip(), size) if value)
            return {'path': item['name'], 'label': label or item['name'], 'size': size, 'roles': roles,
                    'suggested': item['name'] in suggested}

        return [describe(item) for item in json.loads(result)['blockdevices']
                if Path(item['name']).is_block_device()]

    def _long_trace_open(self, id, kind):
        if kind not in ('raw', 'mqsim'):
            raise ValueError('未知的导出类型')
        session = next((item for item in self._long_trace.state()['sessions'] if item['id'] == id), None)
        if not session:
            raise ValueError('采集会话不存在')
        location = session['directory'] if kind == 'raw' else session['export'].get('path')
        if not location or not Path(location).exists():
            raise ValueError('输出尚未生成')
        path = Path(location)
        folder = path if kind == 'raw' or path.is_dir() else path.parent
        if not folder.is_dir():
            raise ValueError(f'找不到输出目录 {folder}')
        return DesktopApi._open_folder(folder)

    @staticmethod
    def _open_folder(folder):
        # PyInstaller 的私有动态库不应传给系统文件管理器。
        env = os.environ.copy()
        if getattr(sys, 'frozen', False):
            env['LD_LIBRARY_PATH'] = env.get('LD_LIBRARY_PATH_ORIG', '')
        options = dict(stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       env=env, start_new_session=True)
        if os.environ.get('WSL_DISTRO_NAME') or 'microsoft' in os.uname().release.lower():
            try:
                windows_path = subprocess.check_output(
                    ['wslpath', '-w', str(folder)], text=True, stderr=subprocess.DEVNULL, env=env, timeout=3)
                # Explorer 成功打开目录时也可能返回 1。
                subprocess.Popen(['explorer.exe', windows_path.rstrip('\n')], **options)
                return {'path': str(folder)}
            except (OSError, subprocess.SubprocessError):
                pass
        for command in (['xdg-open', str(folder)], ['gio', 'open', str(folder)]):
            try:
                if subprocess.Popen(command, **options).wait(timeout=1) == 0:
                    return {'path': str(folder)}
            except subprocess.TimeoutExpired:
                return {'path': str(folder)}
            except OSError:
                continue
        raise ValueError(f'无法打开目录 {folder}，请手动打开。Linux 请安装 xdg-utils 和文件管理器，WSL 请检查 Windows 互操作。')

    def _demo_snapshot(self):
        with self._lock:
            root, process = self._demo_root, self._demo_process
            log_bytes = None
            if root is not None:
                try:
                    log = (root / '运行日志.log').lstat()
                    if stat.S_ISREG(log.st_mode):
                        log_bytes = log.st_size
                except OSError:
                    pass
            return {'running': bool(process and process.poll() is None),
                    'path': str(root) if root is not None else '', 'log_bytes': log_bytes}

    def _demo(self, enabled):
        if type(enabled) is not bool:
            raise ValueError('无效的演示开关')
        with self._lock:
            process = self._demo_process
            running = process is not None and process.poll() is None
            if enabled and not running:
                workspace = self._files.state()
                if workspace['busy'] or workspace['duplicates']['busy']:
                    raise ValueError('请等待当前文件扫描完成后再启动演示')
                root = create_demo_directory()
                self._files.scan([str(root)], 'folder')
                self._demo_process = launch_demo(root)
                self._demo_root = root
            if not enabled and running:
                process.terminate()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    raise ValueError('演示仍在停止，请稍后重试')
            return self._demo_snapshot()

    def _shutdown(self):
        if self._closed: return
        self._closed = True
        self._ai.shutdown()
        self._processes.shutdown()
        self._dependencies.shutdown()
        self._directories.shutdown()
        self._python_environments.shutdown()
        if self._long_trace:
            self._long_trace.shutdown()
        for service in self._file_workspaces.values():
            service.shutdown()
        self._apps.shutdown()
        self._settings.shutdown()
        if self._demo_process and self._demo_process.poll() is None:
            self._demo_process.terminate()
        self._control.shutdown()
