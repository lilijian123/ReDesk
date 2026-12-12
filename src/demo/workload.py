"""有界演示负载，仅向新建且带有标记的临时目录内写入数据。"""
import argparse
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time


MARKER = '.resource-observatory-demo'


def create_demo_directory(base=None):
    root = Path(tempfile.mkdtemp(prefix='resource-observatory-demo-', dir=base))
    (root / MARKER).write_text('Resource Observatory disposable demo data', encoding='utf-8')
    cache = root / '演示缓存.tmp'
    cache.write_bytes(b'\0' * (8 * 1024 * 1024))
    # 仅将演示缓存标为超过 7 天未修改的临时文件。
    expired = time.time() - 8 * 86400
    os.utime(cache, (expired, expired))
    (root / '示例资料.txt').write_text('这是自建的演示资料。文件大小不能用于自动判断是否应该删除。\n', encoding='utf-8')
    (root / '运行日志.log').write_bytes(b'demo started\n')
    return root


def run_workload(root, duration=120):
    root = Path(root)
    if root.is_symlink() or not (root / MARKER).is_file():
        raise ValueError('演示仅可在带有自建标记的临时目录中运行')
    chunks = []
    started = time.monotonic()
    while time.monotonic() - started < duration:
        if len(chunks) < 8:
            # 实际访问内存页，仅预留虚拟地址空间无法演示 RSS 增长。
            chunks.append(bytearray(b'R' * (4 * 1024 * 1024)))
        with (root / '运行日志.log').open('ab') as stream:
            stream.write(b'demo data ' * 26000)
        time.sleep(2)


def launch_demo(root, duration=120):
    from ..platforms import system
    if getattr(sys, 'frozen', False):
        arguments = [sys.executable, '--demo-workload', str(root)]
    else:
        arguments = [system.python_executable(), str(Path(__file__).resolve()), '--directory', str(root)]
    return subprocess.Popen(
        [*arguments, '--duration', str(duration)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        **system.process_options(),
    )


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--directory', type=Path, required=True)
    parser.add_argument('--duration', type=float, default=120)
    args = parser.parse_args()
    run_workload(args.directory, args.duration)
