#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Blora Agent contributors
"""Exercise the local daemon against loopback-only mock model and search APIs."""
import argparse
import json
import os
import sys
import subprocess
import tempfile
import threading
import time
import urllib.request
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        assert self.path.startswith('/search?q=webtest&format=json')
        self.server.searches += 1
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"results":[{"url":"https://example.invalid/","title":"loopback-hit","content":"verified"}]}')

    def do_POST(self):
        assert self.path == '/v1/chat/completions'
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        tools = [t['function']['name'] for t in body.get('tools', [])]
        delta = {'content': 'done'}
        if tools:
            self.server.tools.append(tools)
            msg = body['messages'][-1]
            if msg['role'] == 'tool':
                self.server.output.append(msg['content'])
            elif 'web_search' in tools:
                delta = {'tool_calls': [{'index': 0, 'type': 'function', 'id': 'mock-search',
                                         'function': {'name': 'web_search', 'arguments': '{"query":"webtest"}'}}]}
        event = {'choices': [{'index': 0, 'delta': delta, 'finish_reason': 'tool_calls' if 'tool_calls' in delta else 'stop'}]}
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        self.wfile.write(('data: ' + json.dumps(event) + '\n\ndata: [DONE]\n\n').encode())


def until(fn):
    end = time.monotonic() + 15
    while time.monotonic() < end:
        value = fn()
        if value:
            return value
        time.sleep(0.05)
    raise TimeoutError('local daemon did not settle')


@contextmanager
def daemon(binary, root, server, blocked=False):
    home = root / 'data'
    url = f'http://127.0.0.1:{server.server_port}'
    env = dict(HOME=str(root), PATH=os.environ['PATH'], BLORA_API_BASE=url+'/v1',
               BLORA_PROVIDER='openai', BLORA_MODEL='mock', BLORA_API_KEY='loopback-only', SEARXNG_URL=url)
    if blocked:
        env['BLORA_NETWORK'] = '0'
    command = [binary, '--home', home, '--workspace', root, 'daemon']
    child = subprocess.Popen([*command, 'start', '--bind', '127.0.0.1:0'], env=env, cwd=root)
    try:
        discovery = home / 'daemon.json'
        until(discovery.exists)
        info = json.loads(discovery.read_bytes())
        assert child.pid == info['pid'] and info['endpoint'].startswith('127.0.0.1:')
        token = (home / 'daemon.control').read_text().strip()
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def api(path, data=None, method=None):
            request = urllib.request.Request('http://' + info['endpoint'] + '/api/' + path,
                data=None if data is None else json.dumps(data).encode(), method=method,
                headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
            with client.open(request, timeout=5) as response:
                return json.load(response)

        yield api
        assert child.poll() is None and child.pid == json.loads(discovery.read_bytes())['pid']
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=20)


def run(api, session, key):
    path = f'sessions/{session}/runs'
    api(path, {'prompt': 'local mock check', 'request_id': key, 'provider': 'openai', 'model': 'mock'})
    state = until(lambda: (s if (s := api(path+'/'+key)['status']) not in ('pending', 'reserved', 'accepted', 'running', 'queued') else None))
    assert state == 'succeeded', state


def smoke(binary, root, server):
    server.searches, server.tools, server.output = 0, [], []
    with daemon(binary, root, server) as api:
        session = api('sessions', {'title': 'mock'})['id']
        path = 'web-access?session=' + session
        assert api(path)['version'] == 0
        prefs = dict(search='allow', fetch='deny', background=False, backend='auto', fallback=False, version=0)
        assert api(path, prefs, 'PUT')['version'] == 1
        run(api, session, 'enabled')
        assert server.searches == 1 and any('loopback-hit' in output for output in server.output), (server.searches, server.output)
        assert 'web_fetch' not in server.tools[-1]
        prefs.update(version=1, search='deny', fetch='ask')
        assert api(path, prefs, 'PUT')['version'] == 2
        run(api, session, 'disabled')
        assert 'web_search' not in server.tools[-1] and 'web_fetch' in server.tools[-1]
        assert server.searches == 1
    with daemon(binary, root, server, blocked=True) as api:
        assert api(path)['version'] == 2 and api(path)['network'] == 'deny'
        prefs.update(version=2, search='allow', fetch='allow')
        assert api(path, prefs, 'PUT')['version'] == 3
        run(api, session, 'blocked')
        assert not {'web_fetch','web_search'}.intersection(server.tools[-1]) and server.searches == 1
    print('PASS: daemon hot update, search result, revocation, restart, explicit host denial')


def web_smoke(binary, root):
    if not sys.platform.startswith('linux'):
        return
    env = dict(HOME=str(root), PATH=str(root / 'no-browser'))
    cmd = [binary, '--home', root / 'web-data', '--workspace', root, '--web', '--bind', '127.0.0.1:0']
    child = subprocess.Popen(cmd, cwd=root, env=env, stdout=subprocess.PIPE, text=True)
    try:
        base = child.stdout.readline().strip().split()[-1]
        assert base.startswith('http://127.0.0.1:')
        client = urllib.request.build_opener(urllib.request.ProxyHandler({}))

        def api(path, data=None, method=None):
            request = urllib.request.Request(base+'/api/'+path, method=method,
                data=None if data is None else json.dumps(data).encode(),
                headers={'Content-Type': 'application/json', 'Origin': base})
            with client.open(request, timeout=5) as response:
                return json.load(response)

        session = api('sessions', {'title': 'web-test'})['id']
        path = 'web-access?session=' + session
        assert api(path)['version'] == 0
        prefs = dict(search='deny', fetch='ask', background=False, backend='auto', fallback=False, version=0)
        assert api(path, prefs, 'PUT')['version'] == 1
        assert api(path)['fetch'] == 'ask'
        assert b'web-access.js' in client.open(base, timeout=5).read()
        print('PASS: standalone Web settings and assets')
    finally:
        if child.poll() is None:
            child.terminate()
        child.wait(timeout=20)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('binary', type=Path, nargs='?', default=Path('target/debug/blora'))
    with tempfile.TemporaryDirectory(dir=os.getenv('TMPDIR')) as tmp, ThreadingHTTPServer(('127.0.0.1', 0), Mock) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            binary = parser.parse_args().binary.resolve()
            smoke(binary, Path(tmp), server)
            web_smoke(binary, Path(tmp))
        finally:
            server.shutdown()
