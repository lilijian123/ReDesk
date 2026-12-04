"""桌面偏好与只写凭据接口；网页永远不取得保存的API Key。"""
import json
import math
import os
from pathlib import Path
import tempfile
import threading
import time
from uuid import uuid4

from ..core import ai
from .process_control import normalize_limits
from .pressure_guard import guard_config


def _rule_fields(name, dimension, value, limits):
    if not isinstance(name, str) or not name.strip() or not isinstance(value, str) or not value.strip():
        raise ValueError('请填写规则名称和匹配值')
    if dimension not in ('name', 'exe', 'cmdline'):
        raise ValueError('未知的匹配方式')
    value = value.strip()
    if dimension == 'exe' and not value.startswith('/'):
        raise ValueError('请输入可执行文件的绝对路径')
    limits = normalize_limits(**limits)
    if limits['memory_bytes'] is not None:
        limits['memory_max' if limits['hard_memory'] else 'memory_high'] = limits['memory_bytes']
        limits.update(memory_bytes=None, hard_memory=False)
    return {'name': name.strip(), 'dimension': dimension, 'value': value, 'limits': limits}


class DesktopSettings:
    def __init__(self, root=None):
        self._root = Path(root) if root is not None else ai.SECRET_ROOT
        self._path = self._root / '.desktop-settings.json'
        self._lock = threading.RLock()
        self._theme, self._model, self._key, self._error = 'light', ai.MODELS[0], '', ''
        self._rules = []
        self._matrix_exclusions = []
        self._pressure_guard = guard_config()
        self._long_trace_min_free_mib = 2048
        try:
            if self._path.exists():
                values = json.loads(self._path.read_text(encoding='utf-8'))
                if not isinstance(values, dict): raise ValueError('无效的本地配置')
                self._theme = values.get('theme', 'light')
                self._model = values.get('model', ai.MODELS[0])
                min_free = values.get('long_trace_min_free_mib', 2048)
                if type(min_free) is int and 16 <= min_free < 2**43:
                    self._long_trace_min_free_mib = min_free
                else:
                    self._error = '磁盘预留空间配置无效，已使用默认值。'
                exclusions = values.get('matrix_exclusions', [])
                if isinstance(exclusions, list):
                    self._matrix_exclusions = [path for path in exclusions
                                               if isinstance(path, str) and Path(path).is_absolute()]
                rules = []
                for rule in values.get('process_limit_rules', []):
                    id, stamp = rule['id'], rule['updated_at']
                    if not isinstance(id, str) or not isinstance(stamp, (int, float)) or not 0 < stamp < math.inf:
                        raise ValueError('无效的限额规则')
                    fields = _rule_fields(rule['name'], rule['dimension'], rule['value'], rule['limits'])
                    rules.append({**fields, 'id': id, 'updated_at': stamp})
                self._rules = rules
                self._pressure_guard = guard_config(**values.get('pressure_guard', {}))
            else:
                # 延续旧版主题/模型偏好；这一步不创建Qt界面。
                from PySide6.QtCore import QSettings
                old = QSettings(QSettings.Format.IniFormat, QSettings.Scope.UserScope, 'ResourceObserver', 'settings')
                self._theme = old.value('theme', 'light')
                self._model = old.value('ai/model', ai.MODELS[0])
        except (OSError, ValueError, TypeError, KeyError):
            self._error = '本地配置未能读取，请检查配置文件或重新保存。'
        try:
            self._key = ai.read_secret()
        except (OSError, ValueError, RuntimeError):
            self._error = '本地加密密钥未能读取，请恢复凭据文件，或在设置中移除后重新保存。'
        if self._theme not in ('dark', 'light'): self._theme = 'dark'
        if self._model not in ai.MODELS: self._model = ai.MODELS[0]

    def public(self):
        with self._lock:
            return {'theme': self._theme, 'model': self._model, 'models': list(ai.MODELS),
                    'has_key': bool(self._key), 'settings_error': self._error,
                    'long_trace_min_free_mib': self._long_trace_min_free_mib}

    def credentials(self):
        with self._lock:
            return self._key, self._model

    def save(self, theme=None, model=None, key=None, long_trace_min_free_mib=None):
        with self._lock:
            theme = self._theme if theme is None else theme
            model = self._model if model is None else model
            if theme not in ('dark', 'light') or model not in ai.MODELS:
                raise ValueError('无效的主题或模型')
            min_free = self._long_trace_min_free_mib if long_trace_min_free_mib is None else long_trace_min_free_mib
            if type(min_free) is not int or not 16 <= min_free < 2**43:
                raise ValueError('磁盘预留空间必须是至少 16 MiB 的整数')
            if key is not None and key.strip():
                validated = ai.validate_key(key)
                ai.store_secret(validated)
                self._key = validated
            self._write(theme, model, self._rules, min_free)
            self._long_trace_min_free_mib = min_free
            self._theme, self._model, self._error = theme, model, ''
            return self.public()

    def _write(self, theme, model, rules, min_free, exclusions=None, pressure_guard=None):
        if exclusions is None:
            exclusions = self._matrix_exclusions
        if pressure_guard is None:
            pressure_guard = self._pressure_guard
        self._root.mkdir(parents=True, exist_ok=True)
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=self._root,
                    prefix='.desktop-settings.', suffix='.tmp', delete=False) as stream:
                temporary = Path(stream.name)
                json.dump({'theme': theme, 'model': model, 'process_limit_rules': rules,
                           'long_trace_min_free_mib': min_free, 'matrix_exclusions': exclusions,
                           'pressure_guard': pressure_guard}, stream)
            os.replace(temporary, self._path)
        finally:
            if temporary is not None and temporary.exists(): temporary.unlink()

    def process_limit_rules(self):
        with self._lock:
            return list(self._rules)

    def save_process_limit_rule(self, name, dimension, value, limits, id=None):
        fields = _rule_fields(name, dimension, value, limits)
        with self._lock:
            if id is not None and not any(rule['id'] == id for rule in self._rules):
                raise ValueError('规则不存在')
            rule = {**fields, 'id': id or uuid4().hex, 'updated_at': time.time()}
            rules = [existing for existing in self._rules if existing['id'] != id] + [rule]
            self._write(self._theme, self._model, rules, self._long_trace_min_free_mib)
            self._rules = rules
            return rule

    def delete_process_limit_rule(self, id):
        with self._lock:
            rules = [rule for rule in self._rules if rule['id'] != id]
            if len(rules) == len(self._rules):
                raise ValueError('规则不存在')
            self._write(self._theme, self._model, rules, self._long_trace_min_free_mib)
            self._rules = rules

    def matrix_exclusions(self):
        with self._lock:
            return list(self._matrix_exclusions)

    def set_matrix_exclusion(self, path, exclude):
        with self._lock:
            paths = list(self._matrix_exclusions)
            if exclude and path not in paths:
                paths.append(path)
            elif not exclude and path in paths:
                paths.remove(path)
            self._write(self._theme, self._model, self._rules, self._long_trace_min_free_mib, paths)
            self._matrix_exclusions = paths
            return paths

    def pressure_guard(self):
        with self._lock:
            return dict(self._pressure_guard)

    def save_pressure_guard(self, enabled, threshold, low_priority, allowlist):
        config = guard_config(enabled, threshold, low_priority, allowlist)
        with self._lock:
            self._write(self._theme, self._model, self._rules, self._long_trace_min_free_mib, pressure_guard=config)
            self._pressure_guard = config
            return config

    def clear_key(self):
        with self._lock:
            ai.store_secret(None)
            self._key = ''
            return self.public()

    def shutdown(self):
        with self._lock: self._key = ''
