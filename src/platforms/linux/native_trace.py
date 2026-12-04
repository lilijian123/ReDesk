"""Line-framed requests to the unprivileged Rust trace worker."""
import json
import os
import subprocess


def command(operation):
    executable = os.environ.get('REDESK_NATIVE_TRACE')
    return [executable, '--native-trace', operation] if executable else None


def json_line(value):
    return json.dumps(value).encode('utf-8') + b'\n'


def reply(process, progress=None):
    for line in process.stdout:
        message = json.loads(line)
        if 'progress' in message:
            progress(*message['progress'])
        elif message['ok']:
            return message['data']
        else:
            raise ValueError(message['error'])
    raise ValueError('原生追踪工作进程提前退出')


def exchange(process, request, chunk=b''):
    process.stdin.write(json_line(request))
    if chunk:
        process.stdin.write(chunk)
    process.stdin.flush()
    return reply(process)


def run(command, *, stdin=None, rows=(), header=None, progress=None):
    with subprocess.Popen(command, stdin=stdin if stdin is not None else subprocess.PIPE,
                          stdout=subprocess.PIPE) as process:
        if stdin is None:
            if header is not None:
                process.stdin.write(json_line(header))
            process.stdin.writelines(map(json_line, rows))
            process.stdin.close()
        result = reply(process, progress)
        if process.wait():
            raise ValueError('原生追踪工作进程异常退出')
        return result
