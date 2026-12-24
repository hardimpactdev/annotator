#!/usr/bin/env python3
"""Exercise the real core over its private pipes, with an isolated home and server."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import queue
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request

ROOT = Path(__file__).resolve().parents[3]
MAC = ROOT / 'apps/mac'


def wait_for(fn, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = fn()
        if result:
            return result
        time.sleep(0.05)
    raise AssertionError('Timed out waiting for expected state')


@contextmanager
def core(home, helper):
    binary = Path(os.environ.get('CARGO_TARGET_DIR', MAC / 'build/rust')) / 'debug/annotator'
    environment = {'HOME': str(home), 'PATH': str(home / 'bin'), 'TMPDIR': str(home),
                   'ANNOTATOR_HELPER': str(helper)}
    with (home / 'core.log').open('a') as stderr:
        process = subprocess.Popen([str(binary.resolve())], cwd=home, env=environment,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, text=True, bufsize=1)
        messages = queue.Queue()
        events = []

        def read():
            for line in process.stdout:
                messages.put(json.loads(line))

        threading.Thread(target=read, daemon=True).start()
        serial = 0

        def call(operation, **args):
            nonlocal serial
            serial += 1
            identity = str(serial)
            process.stdin.write(json.dumps({'id': identity, 'command': operation, 'args': args}) + '\n')
            process.stdin.flush()
            while True:
                message = messages.get(timeout=15)
                if message.get('id') == identity:
                    if 'error' in message:
                        raise RuntimeError(message['error'])
                    return message.get('result')
                events.append(message)

        try:
            yield process, call, events
        finally:
            if process.poll() is None:
                process.terminate()
                process.wait(timeout=5)


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body):
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(json.dumps(body).encode())

    def do_GET(self):
        self.server.paths.append(self.path)
        self.reply({'meta': {'service': '@nckrtl/annotator'}, 'data': []})

    def do_POST(self):
        self.server.paths.append(self.path)
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.server.ids.append(body['id'])
        self.reply({'data': body})


@contextmanager
def stub(port=0):
    with ThreadingHTTPServer(('127.0.0.1', port), Stub) as server:
        server.paths = []
        server.ids = []
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield server
        finally:
            server.shutdown()


@contextmanager
def legacy(home, port, state, lock, reused):
    script = home / 'serve.mjs'
    script.write_text("""
import http.server, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"ok":true,"service":"@nckrtl/annotator"}')
server = http.server.HTTPServer(('127.0.0.1', int(sys.argv[2])), Handler)
print('ready', flush=True)
server.serve_forever()
""")
    process = subprocess.Popen([sys.executable, str(script), 'serve', str(port)],
        env={'HOME': str(home)}, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
    try:
        assert process.stdout.readline().strip() == 'ready'
        state.write_text(json.dumps({'pid': process.pid, 'port': port,
                                     'url': f'http://127.0.0.1:{port}/annotations'}))
        lock.write_text(str(process.pid))
        if reused:
            past = time.time() - 3600
            for file in (state, lock):
                os.utime(file, (past, past))
        yield process
    finally:
        if process.poll() is None:
            process.terminate()
            process.wait(timeout=5)


def fresh_home(temp, name, port):
    home = temp / name
    settings_dir = home / 'Library/Application Support/com.nckrtl.annotator'
    settings_dir.mkdir(parents=True)
    (settings_dir / 'settings.json').write_text(json.dumps({
        'serverURL': f'http://localhost:{port}/annotations/', 'operatorEnabled': False}))
    (home / 'bin').mkdir()
    (home / 'bin/python3').symlink_to(sys.executable)
    return home


def older_store_and_busy_quit(temp, helper, port):
    base = f'http://127.0.0.1:{port}/annotations'
    state_name = f'.annotator/server-{port}.json'

    # A single-file store in the older T3 location migrates once and stays in use.
    home = fresh_home(temp, 't3-home', port)
    t3 = home / '.t3/dev'
    t3.mkdir(parents=True)
    (t3 / 'annotations').write_text(json.dumps([
        {'id': 'events', 'number': 3, 'comment': 'Fixture', 'status': 'in_progress',
         'claimedBy': 'agent', 'screenshot': 'data:image/png;base64,aGVsbG8='}]))
    for _ in range(2):
        with core(home, helper) as (process, call, _):
            wait_for(lambda: call('get_state')['localServer']['running'])
            items = wait_for(lambda: call('get_queue'))
            assert [(i['id'], i['claimedBy']) for i in items] == [('events', 'agent')]
            assert call('get_screenshot', id='events').startswith('data:image/png;')
            assert (t3 / 'annotations.d/.server.pid').read_text() == str(process.pid)
            process.stdin.close()
            assert process.wait(timeout=5) == 0
    assert (t3 / 'annotations.legacy').exists()
    assert not (home / '.annotator/annotations').exists()
    print('PASS a migrated T3 store survives a restart, and the events id reads as a record')

    # Quit while a large queue keeps the store busy and requests wait for it.
    home = fresh_home(temp, 'busy-home', port)
    todo = home / '.annotator/annotations/todo'
    todo.mkdir(parents=True)
    picture = 'data:image/png;base64,' + 'A' * 400_000
    for n in range(1, 151):
        (todo / f'busy-{n}.json').write_text(json.dumps({
            'id': f'busy-{n}', 'number': n, 'comment': 'Fixture', 'status': 'todo',
            'revision': n, 'createdAt': n, 'screenshot': picture}))
    with core(home, helper) as (process, call, _):
        wait_for(lambda: call('get_state')['localServer']['running'], timeout=30)

        def fetch():
            try:
                with urllib.request.urlopen(base, timeout=20) as reply:
                    reply.read()
            except Exception:
                pass

        workers = [threading.Thread(target=fetch, daemon=True) for _ in range(12)]
        for worker in workers:
            worker.start()
        time.sleep(0.3)
        start = time.monotonic()
        process.stdin.close()
        process.terminate()
        assert process.wait(timeout=5) == 0
        assert time.monotonic() - start < 5
    assert not (home / state_name).exists()
    assert not (home / '.annotator/annotations/.server.pid').exists()
    # Bind as a relaunched core does. Closed connections stay in TIME_WAIT, and
    # tokio sets SO_REUSEADDR. Without it, macOS refuses the bind. A live
    # listener still fails this check.
    with socket.socket() as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(('127.0.0.1', port))
        sock.listen()
    print('PASS quitting with a busy store frees the port and removes the lock and discovery files')


def main():
    with tempfile.TemporaryDirectory(prefix='annotator-smoke-') as directory:
        temp = Path(directory)
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        base = f'http://127.0.0.1:{port}/annotations'
        settings_dir = temp / 'Library/Application Support/com.nckrtl.annotator'
        settings_dir.mkdir(parents=True)
        (settings_dir / 'settings.json').write_text(json.dumps({
            'serverURL': base, 'serverAutoStart': False, 't3Enabled': False, 't3Nudge': True,
            'operatorEnabled': False, 'operatorAutoStart': False,
        }))
        permissions_file = temp / 'permissions.json'
        permissions_file.write_text(json.dumps({'accessibility': True, 'screenRecording': True}))
        helper = temp / 'helper.py'
        helper.write_text('''#!/usr/bin/env python3
import json, sys, uuid
from pathlib import Path

def emit(value):
    print(json.dumps(value), flush=True)

for line in sys.stdin:
    command = json.loads(line)
    action = command.get('action')
    if action == 'ping': emit({'type': 'online'})
    if action == 'permissions': emit({'type': 'permissions'} | json.loads(Path(__file__).with_name('permissions.json').read_text()))
    if action == 'resume':
        Path(__file__).with_name('resume.json').write_text(json.dumps(command))
    if action in ('resume', 'fixture-select') or (action == 'annotate' and command.get('on')):
        record = {'id': str(uuid.uuid4()), 'comment': '', 'element': 'AXButton "Save"',
            'url': 'app://com.example.fixture', 'screenshot': 'data:image/png;base64,aGVsbG8=',
            'native': {'app': {'name': 'Fixture', 'bundleId': 'com.example.fixture', 'pid': 123},
                       'window': {'title': 'Fixture window'}, 'mode': 'element', 'project': None}}
        emit({'type': 'selected', 'record': record, 'frame': {'x': 40, 'y': 80, 'width': 150, 'height': 35},
              'label': 'Fixture · Save', 'mode': 'element'})
''')
        helper.chmod(0o700)
        (temp / 'bin').mkdir()
        (temp / 'bin/python3').symlink_to(sys.executable)
        state = temp / f'.annotator/server-{port}.json'
        lock = temp / '.annotator/annotations/.server.pid'
        with core(temp, helper) as (process, call, events):
            wait_for(lambda: call('get_state')['localServer']['running'])
            assert json.loads(state.read_text())['pid'] == process.pid
            assert lock.read_text() == str(process.pid)
            wait_for(lambda: call('get_state')['permissions']['accessibility'])
            assert any(e.get('event') == 'register-hotkey' for e in events)
            for ax, screen in [(False, False), (True, False), (False, True), (True, True)]:
                permissions = {'accessibility': ax, 'screenRecording': screen}
                permissions_file.write_text(json.dumps(permissions))
                call('menu_opened')
                wait_for(lambda: call('get_state')['permissions'] == permissions)
                assert call('get_permissions') == permissions
            print('PASS menu-open and activation permission refresh, including grant and revocation')
            settings = call('get_settings')
            assert 'serverAutoStart' not in settings
            assert not any(key.startswith('t3') for key in settings), 'Old Conn keys are ignored'
            settings['operatorAutoStart'] = True
            assert call('save_settings', settings=settings)['operatorAutoStart'] is True
            saved = json.loads((settings_dir / 'settings.json').read_text())
            assert saved['operatorAutoStart'] is True and not any(key.startswith('t3') for key in saved)
            assert call('save_projects', routes={'projects': [{'id': 'fixture', 'name': 'Fixture project',
                'root': str(temp), 'bundleIds': ['com.example.fixture'], 'notes': 'Old notes'}]}) is None
            routes = call('get_projects')['routes']['projects']
            project = routes[0]
            assert project['instructions'] == 'Old notes' and 'notes' not in project
            project.update(name='Renamed project', instructions='Run checks', urlPrefixes=[])
            other = dict(project, id='other', name='Other project', bundleIds=['com.example.other'])
            assert call('save_projects', routes={'projects': [other, project]}) is None
            assert call('get_projects')['routes']['projects'] == [other, project]
            assert call('save_projects', routes={'projects': [project, other]}) is None
            assert call('get_projects')['routes']['projects'] == [project, other]
            call('toggle_annotating')
            wait_for(lambda: any(e.get('event') == 'comment-opened' for e in events) or (call('get_state') and False))
            assert call('get_state')['annotating'], 'Selection must stay active'
            assert call('get_state')['commentOpen'], 'Selection must preserve the draft'
            def draft_id():
                return next(e['payload']['id'] for e in reversed(events) if e.get('event') == 'comment-opened')
            original = draft_id()
            call('update_comment', id=original, text='Native bridge smoke test', excludeScreenshot=False)
            call('submit_comment', id=original)
            wait_for(lambda: call('get_state')['annotating'] and draft_id() != original)
            assert json.loads((temp / 'resume.json').read_text()) == {'action': 'resume', 'id': original}
            call('submit_comment', id=original, text='Stale submit')
            assert call('get_state')['commentOpen']
            items = wait_for(lambda: call('get_queue'))
            first = items[0]
            assert first['comment'] == 'Native bridge smoke test'
            assert first['native']['project'] == 'Renamed project'
            assert call('save_projects', routes={'projects': [other]}) is None
            assert call('get_projects')['routes']['projects'] == [other]
            assert call('get_queue')[0]['id'] == first['id']
            assert call('get_screenshot', id=first['id']).startswith('data:image/png;')
            assert any(e.get('event') == 'queue' for e in events)
            outgoing = draft_id()
            call('update_comment', id=outgoing, text='Initial', excludeScreenshot=False)
            call('helper', command={'action': 'fixture-select'})
            wait_for(lambda: call('get_state')['annotating'] and draft_id() != outgoing)
            call('update_comment', id=outgoing, text='Initial plus edit', excludeScreenshot=True)
            assert len(call('get_queue')) == 1
            call('update_comment', id=outgoing, text='Initial plus final edit', excludeScreenshot=True,
                 includedAttempt=0, final=True)
            handoff = wait_for(lambda: next((item for item in call('get_queue') if item['id'] == outgoing), None))
            assert handoff['comment'] == 'Initial plus final edit'
            assert call('get_screenshot', id=outgoing) is None
            assert call('get_state')['commentOpen']
            print('PASS outgoing editor snapshot preserves the last edit and excludes its screenshot')
            for item in call('get_queue'):
                call('delete_annotation', id=item['id'])
            wait_for(lambda: call('get_queue') == [])

            # A different path is a remote queue even on loopback.
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                remote_port = sock.getsockname()[1]
            settings['serverURL'] = f'http://127.0.0.1:{remote_port}/queue'
            call('save_settings', settings=settings)
            wait_for(lambda: not state.exists() and not lock.exists())
            assert call('get_state')['localServer'] is None
            second = draft_id()
            call('submit_comment', id=second, text='Saved while offline')
            wait_for(lambda: call('get_state')['annotating'] and draft_id() != second)
            assert json.loads((temp / 'resume.json').read_text()) == {'action': 'resume', 'id': second}
            wait_for(lambda: call('get_state')['pending']['lastError'])
            assert call('get_state')['pending']['count'] == 1
            with stub(remote_port) as remote:
                call('retry_now')
                wait_for(lambda: call('get_state')['pending']['count'] == 0)
                assert remote.ids == [second]

            # Even a successful HTTP response must not consume this comment.
            with stub() as foreign:
                settings['serverURL'] = f'http://localhost:{foreign.server_port}/annotations'
                call('save_settings', settings=settings)
                reason = wait_for(lambda: call('get_state')['localServer']['error'])
                assert str(foreign.server_port) in reason
                third = draft_id()
                call('submit_comment', id=third, text='Keep this until the port is free')
                wait_for(lambda: call('get_state')['pending']['count'] == 1)
                call('retry_now')
                wait_for(lambda: call('get_state')['pending']['lastError'])
                assert not foreign.paths
            wait_for(lambda: call('get_state')['localServer']['running'])
            wait_for(lambda: call('get_state')['pending']['count'] == 0)
            assert [item['id'] for item in wait_for(lambda: call('get_queue'))] == [third]
            settings['serverURL'] = base
            call('save_settings', settings=settings)
            wait_for(lambda: state.exists() and call('get_state')['localServer']['running'])
            assert call('get_state')['localServer']['mcpURL'] == f'http://127.0.0.1:{port}/mcp'
            try:
                call('save_settings', settings='invalid')
                raise AssertionError('Malformed settings accepted')
            except RuntimeError as error:
                assert 'settings:' in str(error)
            try:
                call('does_not_exist')
                raise AssertionError('Unknown command accepted')
            except RuntimeError as error:
                assert 'Unknown command' in str(error)
            assert call('get_state')['annotating']
            call('cancel_comment')
            assert not call('get_state')['annotating'], 'Escape must not resume the overlay'
            assert not call('get_state')['commentOpen'], 'Escape must close the draft'
            with urllib.request.urlopen(base + '/events', timeout=5) as stream:
                assert stream.readline().strip() == b'data: {}'
                process.stdin.close()
                process.terminate()
                assert process.wait(timeout=5) == 0
                assert not stream.read().strip()
            assert not state.exists() and not lock.exists()

        with core(temp, helper) as (first_core, first_call, _):
            wait_for(lambda: first_call('get_state')['localServer']['running'])
            assert [item['id'] for item in wait_for(lambda: first_call('get_queue'))] == [third]
            with core(temp, helper) as (_, second_call, _):
                assert str(port) in wait_for(lambda: second_call('get_state')['localServer']['error'])
                assert first_core.poll() is None
                assert json.loads(state.read_text())['pid'] == first_core.pid
            first_core.stdin.close()
            assert first_core.wait(timeout=5) == 0
            assert not state.exists() and not lock.exists()

        # Existing installations can keep the queue in the older T3 location.
        existing = temp / '.t3/dev/annotations'
        existing.parent.mkdir(parents=True)
        lock.parent.rename(existing)
        lock = existing / '.server.pid'
        with legacy(temp, port, state, lock, reused=True) as old:
            with core(temp, helper) as (_, call, _):
                assert str(port) in wait_for(lambda: call('get_state')['localServer']['error'])
                assert old.poll() is None
        with legacy(temp, port, state, lock, reused=False) as old:
            with core(temp, helper) as (process, call, _):
                assert old.wait(timeout=10) == -signal.SIGTERM
                wait_for(lambda: call('get_state')['localServer']['running'])
                assert json.loads(state.read_text())['pid'] == process.pid
                assert lock.read_text() == str(process.pid)
                assert [item['id'] for item in wait_for(lambda: call('get_queue'))] == [third]
        assert not state.exists() and not lock.exists()
        for log in temp.rglob('*.log'):
            assert 'Keep this until the port is free' not in log.read_text()
        older_store_and_busy_quit(temp, helper, port)
        print('Core smoke passed. Checked capture, routing, remote retry, port conflicts, takeover and shutdown.')


if __name__ == '__main__':
    main()
