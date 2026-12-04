"""Read system pressure and swap usage from Linux kernel interfaces."""
from pathlib import Path


def _avg10(path):
    try:
        result = {}
        for line in path.read_text(encoding='ascii').splitlines():
            name, *fields = line.split()
            if name in ('some', 'full'):
                value = next((field[6:] for field in fields if field.startswith('avg10=')), '')
                average = float(value)
                if 0 <= average <= 100:
                    result[name] = average
        return result if result.keys() == {'some', 'full'} else None
    except (OSError, ValueError):
        return None


def _swap(path):
    try:
        total = used = 0
        for line in path.read_text(encoding='utf-8', errors='replace').splitlines()[1:]:
            _, _, size, occupied, _ = line.rsplit(maxsplit=4)
            total += int(size)
            used += int(occupied)
        return dict(total_bytes=total * 1024, used_bytes=used * 1024)
    except (OSError, ValueError):
        return None


def _zram(block):
    try:
        count = capacity = logical = physical = 0
        for device in block.glob('zram[0-9]*'):
            size = int((device / 'disksize').read_text(encoding='ascii'))
            if not size:
                continue
            original, _, memory, *_ = map(int, (device / 'mm_stat').read_text(encoding='ascii').split())
            count += 1
            capacity += size
            logical += original
            physical += memory
        return dict(devices=count, capacity_bytes=capacity, logical_bytes=logical, memory_bytes=physical)
    except (OSError, ValueError):
        return None


def read_pressure(proc=Path('/proc'), block=Path('/sys/block')):
    return dict(memory=_avg10(proc / 'pressure/memory'), io=_avg10(proc / 'pressure/io'),
                swap=_swap(proc / 'swaps'), zram=_zram(block))
