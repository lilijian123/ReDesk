"""Snapshot transport; changing several sections produces one atomic frame."""

# Only descend into the fixed, bounded containers. A new process identity,
# a reordered session list or a changed object shape replaces that whole branch.
_CONTAINERS = {'memory', 'selected', 'report', 'control', 'pressure_guard',
               'directories', 'files', 'workspaces', 'long_trace'}


def _changes(previous, current, path=()):
    if previous is current or previous == current:
        return
    if (isinstance(previous, dict) and isinstance(current, dict)
            and previous.keys() == current.keys() and len(path) < 5
            and (not path or path[-1] in _CONTAINERS or isinstance(path[-1], int)
                 or path[:2] == ('files', 'workspaces'))
            and (path != ('memory', 'selected') or previous.get('key') == current.get('key'))):
        for key, value in current.items():
            yield from _changes(previous[key], value, (*path, key))
    elif (path == ('long_trace', 'sessions') and isinstance(previous, list)
          and isinstance(current, list) and len(previous) == len(current)
          and all(a.get('id') == b.get('id') for a, b in zip(previous, current))):
        for index, value in enumerate(current):
            yield from _changes(previous[index], value, (*path, index))
    else:
        yield path, current


def publication(previous, current, incremental):
    if not incremental or previous is None or previous.keys() != current.keys():
        if previous != current:
            return {'event': 'python-state', 'payload': current}
        return None
    changes = list(_changes(previous, current))
    if changes:
        return {'event': 'python-delta', 'payload': changes}
    return None
