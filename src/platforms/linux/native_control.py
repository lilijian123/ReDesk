"""Desktop adapter for the stateful Linux cgroup controller."""
from .identity import _clock
from .native_monitor import Worker


class NativeController:
    def __init__(self):
        self.worker = Worker('control')

    def configure_pressure(self, config, protected):
        return self.worker.call('configure', {'config': config, 'protected': sorted(protected),
                                              'epoch': _clock()[0]})

    def start_pressure_experiment(self, phase, foreground):
        return self.worker.call('pressure_experiment_start', {'phase': phase, 'foreground': foreground})

    def cancel_pressure_experiment(self):
        return self.worker.call('pressure_experiment_cancel')

    def restore_pressure(self):
        return self.worker.call('restore_pressure')

    @staticmethod
    def _rows(rows):
        return [{'key': row.key, 'name': row.name, 'rss': getattr(row, 'rss', None)} for row in rows]

    @staticmethod
    def _memory_some(sample):
        return ((sample or {}).get('memory') or {}).get('some')

    def refresh(self, rows, rules, sample):
        return self.worker.call('refresh', {'rows': self._rows(rows), 'rules': rules,
                                            'sampled_at': (sample or {}).get('sampled_at'),
                                            'memory_some': self._memory_some(sample)})

    def apply_rules(self, rows, rules):
        return self.worker.call('rules', {'rows': self._rows(rows), 'rules': rules})

    def update_pressure(self, rows, sample):
        return self.worker.call('update_pressure', {'rows': self._rows(rows),
                                                    'sampled_at': (sample or {}).get('sampled_at'),
                                                    'memory_some': self._memory_some(sample)})['pressure_guard']

    def capabilities(self):
        return self.worker.call('capabilities')

    def apply(self, key, **limits):
        return self.worker.call('apply', {'key': key, 'limits': limits})

    def clear(self, key):
        return self.worker.call('clear', {'key': key})

    def usage(self, key):
        return self.worker.call('usage', {'key': key})

    def shutdown(self):
        try:
            self.worker.call('shutdown')
        finally:
            self.worker.close()
