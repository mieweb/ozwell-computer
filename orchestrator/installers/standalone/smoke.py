#!/usr/bin/env python3
"""Exercise the shipped installer with no Node/npm/npx on PATH against an isolated localhost registry."""
import argparse
import http.server
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import time


def check_terminal_cancel(command, root, env):
    import pty
    import select
    master, slave = pty.openpty()
    process = subprocess.Popen(command, cwd=root, env=env, stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)
    shown = bytearray()
    try:
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline and b'[x] Files' not in shown:
            if select.select([master], [], [], 0.5)[0]:
                shown.extend(os.read(master, 8192))
        if not all(name in shown for name in (b'[x] Desktop', b'[x] Shells', b'[x] Files')):
            raise RuntimeError('The interactive sharing checklist did not offer the three default shares')
        os.write(master, b'\x1b')
        if not process.wait(timeout=10):
            raise RuntimeError('Escape unexpectedly completed pairing')
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
        os.close(master)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('template', type=Path)
    args = parser.parse_args()
    token = secrets.token_urlsafe(32)
    enrollments = []

    class Registry(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            if self.path == '/device/v1/enroll' and body.get('token') == token and body.get('public_key'):
                enrollments.append(True)
            self.send_response(401)
            self.end_headers()

        def log_message(self, *args):
            return

    with http.server.ThreadingHTTPServer(('127.0.0.1', 0), Registry) as mock, tempfile.TemporaryDirectory(prefix='Ozwell Test & ') as root:
        worker = threading.Thread(target=mock.serve_forever, daemon=True)
        worker.start()
        root = Path(root)
        exe = root / ('Ozwell Test.exe' if os.name == 'nt' else 'Ozwell Test.sh')
        shutil.copyfile(args.template, exe)
        with exe.open('ab') as f:
            f.write(f'\nhttp://127.0.0.1:{mock.server_port}/pair/{token}\n'.encode())
        exe.chmod(0o700)
        temp = root / 'temporary files'
        temp.mkdir()
        policy = root / 'sharing.json'
        if os.name == 'nt':
            system = Path(os.environ['SystemRoot'])
            path = os.pathsep.join(map(str, [system / 'System32', system, system / 'System32/WindowsPowerShell/v1.0']))
            command = [str(exe)]
        else:
            tools = root / 'system tools'
            tools.mkdir()
            for name in ['sh', 'uname', 'mktemp', 'rm', 'tail', 'head', 'sha256sum', 'tar', 'gzip']:
                (tools / name).symlink_to(shutil.which(name))
            path = str(tools)
            command = [str(tools / 'sh'), str(exe)]
        if any(shutil.which(name, path=path) for name in ['node', 'npm', 'npx']):
            raise RuntimeError('The standalone smoke requires a PATH without Node/npm/npx')
        env = {**os.environ, 'PATH': path, 'HOME': str(root), 'USERPROFILE': str(root),
               'LOCALAPPDATA': str(root), 'APPDATA': str(root), 'TMPDIR': str(temp), 'TMP': str(temp), 'TEMP': str(temp),
               'NEB_SHARING_FILE': str(policy), 'NEB_TOKEN_FILE': str(root / 'token'),
               'NEB_CONNECTOR_STATE_FILE': str(root / 'identity.json'), 'NEB_PORT': '0', 'NEB_OPEN': 'false'}
        try:
            def run():
                return subprocess.run(command, cwd=root, env=env, input='', capture_output=True, text=True, timeout=120)
            if os.name != 'nt':
                check_terminal_cancel(command, root, env)
                if policy.exists() or enrollments:
                    raise RuntimeError('Cancelling the owner checklist must leave the device unpaired')
            fresh = run()
            if f'Connecting Neb to http://127.0.0.1:{mock.server_port}\n' not in fresh.stdout or token in fresh.stdout + fresh.stderr:
                raise RuntimeError('Launcher must display only the validated destination before setup')
            if fresh.returncode == 0 or enrollments or 'choose what to share' not in (fresh.stdout + fresh.stderr):
                raise RuntimeError('New user without a terminal must choose shares before enrollment: ' + fresh.stderr)
            policy.write_text(json.dumps({'version': 1, 'assets': [], 'fs_root': str(root)}))
            rejected = run()
            if rejected.returncode == 0 or enrollments != [True] or 'key is invalid, expired' not in (rejected.stdout + rejected.stderr):
                raise RuntimeError('Bundled CLI failed isolated enrollment test: ' + rejected.stderr)
            if list(temp.glob('ozwell-neb-*')):
                raise RuntimeError('Launcher left behind temporary runtime files')
            print('Passed: no host Node/npm/npx, first-run sharing consent, bundled CLI, one loopback enrollment, expired key handling, and cleanup.')
        finally:
            mock.shutdown()
            worker.join()


if __name__ == '__main__':
    main()
