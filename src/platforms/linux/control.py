"""cgroup v2 controls in an explicitly delegated subtree only."""
import os
from pathlib import Path
import re
import select
import uuid

import psutil

from ...core.processes import matching_process


_CRITICAL_NAMES = {
    'systemd', 'systemd-logind', 'systemd-udevd', 'dbus-daemon', 'dbus-broker',
    'redesk', 'redesk-python', 'gnome-shell', 'gnome-session-b', 'kwin_wayland', 'kwin_x11',
    'plasmashell', 'cinnamon', 'xfwm4', 'xfce4-session', 'mate-session', 'mutter',
    'xorg', 'xwayland', 'sway', 'weston', 'hyprland',
}


class Controller:
    def __init__(self, root=None, mount=Path('/sys/fs/cgroup')):
        configured = root if root is not None else os.environ.get('REDESK_CGROUP_ROOT')
        self.root = Path(configured).resolve() if configured else None
        self.mount = Path(mount).resolve()
        self.groups = {}

    def capabilities(self):
        reason, controllers = '', set()
        if self.root is None:
            reason = '未配置 REDESK_CGROUP_ROOT。需由 systemd Delegate=yes 或管理员委派 cgroup v2 子树，并在上级启用 cpu、memory、io 控制器；本应用不提权。'
        elif self.root == self.mount or self.mount not in self.root.parents:
            reason = '只接受 cgroup v2 挂载内的专用委派子树，不能使用挂载根目录'
        elif not (self.mount / 'cgroup.controllers').exists():
            reason = '当前环境未挂载 cgroup v2'
        elif not os.access(self.root, os.W_OK) or not os.access(self.root / 'cgroup.procs', os.W_OK):
            reason = '委派子树不可写，请核对目录和 cgroup.procs 权限；未尝试提权'
        else:
            try: controllers = set((self.root / 'cgroup.subtree_control').read_text().split())
            except OSError as error: reason = str(error)
        return {'platform': 'Linux', 'cpu': 'cpu' in controllers, 'memory': 'memory' in controllers,
                'memory_soft': 'memory' in controllers, 'io': 'io' in controllers,
                'reason': reason or ('上级未委派或未启用控制器：' + '、'.join(sorted({'cpu', 'memory', 'io'} - controllers)) if controllers != {'cpu', 'memory', 'io'} else ''),
                'root': str(self.root) if self.root else '',
                'scope': '所选进程和迁移后创建且未自行移出组的子进程；已有子进程不迁移',
                'memory_label': 'cgroup memory.current（整组已计费内存，含页缓存，不等同 RSS；迁移前的页仍计费于原组）',
                'io_label': 'io.max 指定块设备实际存储 I/O；缓存写入可能不立即落盘',
                'clear_note': '清除本应用限制；进程可留在无限制的受管组，组内其他上级限制仍有效'}

    def apply(self, key, *, cpu_cores, memory_bytes, hard_memory, device, read_bps, write_bps,
              cpu_weight=None, memory_high=None, memory_max=None):
        if memory_bytes is not None:
            if hard_memory:
                memory_max = memory_bytes
            else:
                memory_high = memory_bytes
        capabilities = self.capabilities()
        required = [('cpu', cpu_cores is not None or cpu_weight is not None),
                    ('memory', memory_high is not None or memory_max is not None),
                    ('io', read_bps is not None or write_bps is not None)]
        for controller, requested in required:
            if requested and not capabilities[controller]:
                raise ValueError(f'{controller} 控制器不可用：' + capabilities['reason'])
        if cpu_cores is not None and cpu_cores < .01:
            raise ValueError('当前 CPU 周期下最小限制为 0.01 核心当量')
        if read_bps is not None or write_bps is not None:
            if not device or not re.fullmatch(r'\d+:\d+', device):
                raise ValueError('I/O 限制需选择 major:minor 形式的真实块设备')
            if not (Path('/sys/dev/block') / device).exists():
                raise ValueError('块设备不存在；WSL、网络盘或不支持的挂载不能宣称已限速')
        # A pidfd prevents treating an exited process as a still-live identity.
        if not hasattr(os, 'pidfd_open'): raise ValueError('需要 pidfd 身份校验支持，未附加')
        descriptor = os.pidfd_open(key[0], 0)
        try:
            poller = select.poll()
            poller.register(descriptor, select.POLLIN)
            matching_process(key)
            if poller.poll(0): raise ValueError('目标进程已退出')
            source = self._membership(key[0])
            if source is None or (source != self.root and self.root not in source.parents):
                raise ValueError('目标不在委派子树内；请在该委派环境中启动目标后重选，不迁移系统其他组的进程')
            if key not in self.groups:
                group = self.root / ('redesk-' + str(key[0]) + '-' + uuid.uuid4().hex[:8])
                group.mkdir()
                self.groups[key] = {'path': group, 'device': None}
            record = self.groups[key]
            group = record['path']
            # Replacement semantics: omitted fields clear this app's prior limit.
            old = {name: (group / name).read_text() for name in ('cpu.max', 'cpu.weight', 'memory.high', 'memory.max') if (group / name).exists()}
            old_device = record['device']
            requested_device = device if read_bps is not None or write_bps is not None else None
            old_io = (group / 'io.max').read_text().splitlines() if (group / 'io.max').exists() else []
            try:
                if (group / 'cpu.max').exists():
                    (group / 'cpu.max').write_text(f'{max(1000, round(cpu_cores * 100000)) if cpu_cores is not None else "max"} 100000')
                if (group / 'cpu.weight').exists():
                    (group / 'cpu.weight').write_text(str(cpu_weight or 100))
                if (group / 'memory.high').exists():
                    (group / 'memory.high').write_text(str(memory_high) if memory_high is not None else 'max')
                    # O_NONBLOCK avoids waiting indefinitely for reclaim/OOM on the desktop request.
                    fd = os.open(group / 'memory.max', os.O_WRONLY | os.O_NONBLOCK)
                    try: os.write(fd, str(memory_max).encode() if memory_max is not None else b'max')
                    finally: os.close(fd)
                if old_device and old_device != requested_device:
                    (group / 'io.max').write_text(f'{old_device} rbps=max wbps=max')
                if device and (read_bps is not None or write_bps is not None):
                    (group / 'io.max').write_text(f'{device} rbps={read_bps or "max"} wbps={write_bps or "max"}')
                matching_process(key)
                if poller.poll(0): raise ValueError('目标进程已退出')
                (group / 'cgroup.procs').write_text(str(key[0]))
                if poller.poll(0): raise ValueError('目标进程已退出，限制未确认')
            except (OSError, ValueError):
                for name, content in old.items(): (group / name).write_text(content)
                if device: (group / 'io.max').write_text(f'{device} rbps=max wbps=max')
                for content in old_io: (group / 'io.max').write_text(content)
                raise
            record['device'] = requested_device
            if requested_device: record['monitored_device'] = requested_device
            return {'scope': capabilities['scope'], 'group': str(group), 'device': record['device'],
                    'memory_metric': 'memory.current', 'memory_mode': 'hard' if memory_max is not None else 'pressure'}
        finally:
            os.close(descriptor)

    def _membership(self, pid):
        lines = Path(f'/proc/{pid}/cgroup').read_text().splitlines()
        relative = next((line[3:] for line in lines if line.startswith('0::')), None)
        return (self.mount / relative.lstrip('/')).resolve() if relative is not None else None

    @staticmethod
    def _write_high(group, value):
        with os.fdopen(os.open(group / 'memory.high', os.O_WRONLY | os.O_NONBLOCK), 'wb') as stream:
            stream.write(str(value).encode('ascii'))

    def pressure_allowed(self, key, name, protected_pids, allowlist, lease=None):
        target = matching_process(key)
        if target.name() != name:
            return False
        record = self.groups.get(key)
        if lease and lease.get('shadow') and self._membership(key[0]) != lease['source']:
            return False
        group = lease['group'] if lease else record['path'] if record else None
        members = [key[0]]
        if group is not None:
            if (group / 'cgroup.subtree_control').read_text().strip():
                return False
            members = list(map(int, (group / 'cgroup.procs').read_text().split()))
            if key[0] not in members:
                return False
        excluded_names = _CRITICAL_NAMES | allowlist
        for pid in members:
            if pid in protected_pids:
                return False
            try:
                process = psutil.Process(pid)
                if (process.uids().effective != os.geteuid() or
                        process.name().casefold() in excluded_names or
                        int(Path(f'/proc/{pid}/oom_score_adj').read_text()) <= -900):
                    return False
            except (psutil.NoSuchProcess, FileNotFoundError):
                if pid == key[0]:
                    return False
        return True

    def pressure_preview(self, key, rss):
        return self._pressure_candidate(key, rss, shadow=True)

    def pressure_apply(self, key, rss):
        return self._pressure_candidate(key, rss, shadow=False)

    def _pressure_candidate(self, key, rss, *, shadow):
        capabilities = self.capabilities()
        if not capabilities['memory']:
            raise ValueError(capabilities['reason'])
        if not hasattr(os, 'pidfd_open'):
            raise ValueError('需要 pidfd 身份校验支持')
        descriptor = os.pidfd_open(key[0], 0)
        try:
            poller = select.poll()
            poller.register(descriptor, select.POLLIN)
            matching_process(key)
            source = self._membership(key[0])
            if source is None or not source.is_relative_to(self.root):
                raise ValueError('目标不在 ReDesk 的 cgroup 委派子树内')
            record = self.groups.get(key)
            if record is not None and source != record['path']:
                raise ValueError('目标已离开原受管组')
            usage = int((source / 'memory.current').read_text()) if record else rss
            page_size = os.sysconf('SC_PAGE_SIZE')
            high = max(32 * 1024**2, usage * 4 // 5 // page_size * page_size)
            if high >= usage:
                return None
            if record:
                previous = (source / 'memory.high').read_text().strip()
                if previous != 'max' and int(previous) <= high:
                    return None
                if poller.poll(0) or self._membership(key[0]) != source:
                    raise ValueError('目标进程已退出或离开原组')
                if shadow:
                    return dict(kind='managed', group=source, source=source, high_bytes=high, shadow=True)
                self._write_high(source, high)
                return dict(kind='managed', group=source, previous=previous, high_bytes=high)

            if any(item['path'] == source for item in self.groups.values()):
                raise ValueError('目标属于另一 ReDesk 受管组')
            if source != self.root:
                defaults = {'cpu.max': 'max 100000', 'cpu.weight': '100', 'memory.high': 'max',
                            'memory.max': 'max', 'memory.swap.max': 'max', 'memory.low': '0',
                            'memory.min': '0', 'memory.oom.group': '0', 'memory.zswap.max': 'max',
                            'cpuset.cpus': '', 'cpuset.mems': '', 'cpu.idle': '0',
                            'cpu.uclamp.min': '0.00', 'cpu.uclamp.max': 'max',
                            'io.max': '', 'io.weight': 'default 100', 'pids.max': 'max'}
                if any((source / file).exists() and (source / file).read_text().strip() != value
                       for file, value in defaults.items()):
                    raise ValueError('目标原组已有独立资源策略，不自动迁移')
            if shadow:
                if poller.poll(0) or self._membership(key[0]) != source:
                    raise ValueError('目标进程已退出或离开原组')
                return dict(kind='temporary', group=None, source=source, high_bytes=high, shadow=True)
            identity = source.stat()
            parent = source if source == self.root else source.parent
            group = parent / ('redesk-guard-' + str(key[0]) + '-' + uuid.uuid4().hex[:8])
            group.mkdir()
            try:
                self._write_high(group, high)
                matching_process(key)
                if poller.poll(0) or self._membership(key[0]) != source:
                    raise ValueError('目标进程已退出或离开原组')
                (group / 'cgroup.procs').write_text(str(key[0]))
            except (OSError, ValueError, psutil.Error):
                group.rmdir()
                raise
            return dict(kind='temporary', group=group, source=source, high_bytes=high,
                        source_identity=(identity.st_dev, identity.st_ino))
        finally:
            os.close(descriptor)

    def pressure_restore(self, lease):
        group = lease['group']
        try:
            group.stat()
        except FileNotFoundError:
            return ''
        # Other lookup failures must keep the live lease visible for retry.
        if lease['kind'] == 'managed':
            if (group / 'memory.high').read_text().strip() == str(lease['high_bytes']):
                self._write_high(group, lease['previous'])
            return ''

        self._write_high(group, 'max')
        source = lease['source']
        try:
            identity = source.stat()
        except FileNotFoundError:
            identity = None
        if identity is None or (identity.st_dev, identity.st_ino) != lease['source_identity']:
            if not (group / 'cgroup.procs').read_text().strip():
                group.rmdir()
            return '原 cgroup 已失效，临时组的限额已解除。'
        for pid in map(int, (group / 'cgroup.procs').read_text().split()):
            try:
                descriptor = os.pidfd_open(pid, 0)
                try:
                    poller = select.poll()
                    poller.register(descriptor, select.POLLIN)
                    if not poller.poll(0) and self._membership(pid) == group:
                        (source / 'cgroup.procs').write_text(str(pid))
                finally:
                    os.close(descriptor)
            except (ProcessLookupError, FileNotFoundError):
                continue
        group.rmdir()
        return ''

    def is_attached(self, key):
        record = self.groups.get(key)
        return record is not None and str(key[0]) in (record['path'] / 'cgroup.procs').read_text().splitlines()

    def retire(self, key):
        self.clear(key)
        record = self.groups[key]
        try:
            record['path'].rmdir()
        except OSError:
            return  # Keep the unlimited group for shutdown if a child still uses it.
        del self.groups[key]

    def clear(self, key):
        record = self.groups[key]
        group = record['path']
        for name, content in (('cpu.max', 'max 100000'), ('cpu.weight', '100'), ('memory.high', 'max'), ('memory.max', 'max')):
            if (group / name).exists(): (group / name).write_text(content)
        if record['device']:
            (group / 'io.max').write_text(f'{record["device"]} rbps=max wbps=max')
        record['device'] = None

    def memory_usage(self, key):
        path = self.groups[key]['path'] / 'memory.current'
        return int(path.read_text()) if path.exists() else None

    def io_usage(self, key):
        record = self.groups[key]
        device = record.get('monitored_device')
        result = {'device': device, 'read_bytes': None, 'write_bytes': None}
        path = record['path'] / 'io.stat'
        if device and path.exists():
            for line in path.read_text().splitlines():
                parts = line.split()
                if parts and parts[0] == device:
                    counters = dict(part.split('=', 1) for part in parts[1:])
                    result.update(read_bytes=int(counters['rbytes']) if 'rbytes' in counters else None,
                                  write_bytes=int(counters['wbytes']) if 'wbytes' in counters else None)
        return result

    def shutdown(self):
        errors = []
        for key, record in self.groups.items():
            try:
                self.clear(key)
                # Populated cgroups remain unlimited; never move or signal their members.
                try: record['path'].rmdir()
                except OSError: pass
            except OSError as error: errors.append(str(error))
        if errors: raise OSError('清除 cgroup 限制失败：' + '; '.join(errors))
