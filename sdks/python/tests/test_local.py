# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Blora Agent contributors

import json
import os
import subprocess
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from blora_agent import BloraError, DaemonAgent, open_agent


class LocalDaemonTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        calls = self.calls

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def send_json(self, payload, status=200):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                calls.append((self.path, self.headers.get("Authorization")))
                if self.path == "/health":
                    return self.send_json({"service": "blora-daemon", "protocol_version": 1,
                                           "status": "ready", "capabilities": [
                                               "sessions.read", "sessions.create", "runs.status", "events.history"]})
                if self.path == "/api/sessions":
                    return self.send_json([{"id": "ses_1"}])
                if self.path == "/api/sessions/ses_1":
                    return self.send_json({"id": "ses_1", "transcript": [], "pending_input": {"request_id": "question-1"}})
                if self.path == "/api/approvals?session=ses_1":
                    return self.send_json([{"id": "approval-1"}])
                if self.path == "/api/sessions/ses_1/runs/req-1":
                    return self.send_json({"status": "succeeded", "run_id": "run_1"})
                if self.path == "/api/sessions/ses_1/events/history?after=1&limit=100":
                    return self.send_json({"events": [{"sequence": 2, "type": "assistant.delta"}],
                                           "after": 1, "next_after": 2, "has_more": False})
                if self.path == "/api/sessions/ses_1/events?after=0":
                    body = ("data: {\"type\":\"snapshot\",\"sequence\":0}\n\n"
                            "data: {\"type\":\"assistant.delta\",\r\ndata: \"sequence\":1}\r\n\r\n"
                            "data: {\"type\":\"resync_required\",\"sequence\":1}\n\n")
                    self.send_response(200)
                    self.send_header("Content-Type", "text/event-stream")
                    self.send_header("Content-Length", str(len(body.encode())))
                    self.end_headers()
                    self.wfile.write(body.encode())
                    return
                if self.path == "/api/sessions/ses_1/events?after=2":
                    return self.send_json({"events": [], "has_more": False})
                if self.path == "/api/sessions/redirect":
                    self.send_response(302)
                    self.send_header("Location", "/api/sessions/target")
                    self.end_headers()
                    return
                if self.path == "/api/sessions/ses_1/events?after=99":
                    return self.send_json({}, 401)
                if self.path == "/api/sessions/large":
                    return self.send_json({"payload": "x" * 512})
                return self.send_json({}, 404)

            def do_POST(self):
                calls.append((self.path, self.headers.get("Authorization")))
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length) or b"{}")
                if self.path == "/api/sessions":
                    return self.send_json({"id": "ses_1"})
                if self.path == "/api/sessions/ses_1/runs":
                    self.server.last_run = body
                    return self.send_json({"status": "accepted"}, 202)
                if self.path in {"/api/sessions/ses_1/cancel", "/api/sessions/ses_1/input", "/api/approvals/approval-1/resolve"}:
                    return self.send_json(body)
                return self.send_json({}, 404)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def test_local_connection_and_durable_request_lookup(self):
        agent = open_agent(mode="local", endpoint=self.endpoint, token="test-token")
        self.assertIsInstance(agent, DaemonAgent)
        session = agent.open_session("ses_1")
        run = session.run("hello", request_id="req-1")
        self.assertEqual(self.server.last_run, {"request_id": "req-1", "prompt": "hello"})
        self.assertEqual(run.wait(timeout=1)["run_id"], "run_1")
        self.assertEqual(session.run_by_request_id("req-1").status()["status"], "succeeded")
        events = iter(session.events())
        self.assertEqual([next(events)["sequence"], next(events)["sequence"]], [1, 2])
        agent.close()
        with self.assertRaises(StopIteration):
            next(events)
        self.assertTrue(all(auth in {None, "Bearer test-token"} for _, auth in self.calls))
        self.assertTrue(any(path == "/health" and auth is None for path, auth in self.calls))

    def test_rejects_non_loopback_and_missing_mode(self):
        with self.assertRaisesRegex(Exception, "loopback"):
            DaemonAgent.connect(endpoint="http://example.com:8787", token="x")
        with self.assertRaisesRegex(Exception, "mode"):
            open_agent(mode="automatic")

    def test_input_approval_cancel_and_missing_capability(self):
        with DaemonAgent.connect(endpoint=self.endpoint, token="test-token") as agent:
            session = agent.create_session(title="parity")
            self.assertEqual(session.list_inputs(), [{"request_id": "question-1"}])
            self.assertEqual(agent.list_approvals(session.id), [{"id": "approval-1"}])
            self.assertEqual(agent.resolve_approval("approval-1", False), {"allow": False})
            self.assertEqual(session.answer_input("question-1", None), {"request_id": "question-1", "answer": None})
            self.assertEqual(session.cancel_active_run(), {})
            with self.assertRaises(TypeError):
                session.run("hello", mock=True)

    def test_redirect_and_sse_http_errors_do_not_retry(self):
        with DaemonAgent.connect(endpoint=self.endpoint, token="test-token") as agent:
            with self.assertRaises(BloraError) as redirected:
                agent.open_session("redirect")
            self.assertEqual(redirected.exception.data, {"status": 302})
            self.assertFalse(any(path.endswith("/target") for path, _ in self.calls))
            session = agent.open_session("ses_1")
            with self.assertRaises(BloraError) as rejected:
                next(session.events(after=99))
            self.assertEqual(rejected.exception.data, {"status": 401})
            with patch("blora_agent.local._MAX_RESPONSE", 256), self.assertRaisesRegex(BloraError, "size limit"):
                agent.open_session("large")


class _FakeModelHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        self.rfile.read(length)
        body = (
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"scripted reply\"},"
            "\"finish_reason\":null}]}\n\n"
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],"
            "\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":1}}\n\n"
            "data: [DONE]\n\n"
        ).encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


@unittest.skipUnless(os.environ.get("BLORA_BIN") and os.name != "nt", "requires a native Blora daemon")
class NativeDaemonTests(unittest.TestCase):
    def test_python_attaches_and_replays_real_daemon_events(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            home = root / "home"
            workspace = root / "workspace"
            workspace.mkdir()
            model_server = ThreadingHTTPServer(("127.0.0.1", 0), _FakeModelHandler)
            model_thread = threading.Thread(target=model_server.serve_forever, daemon=True)
            model_thread.start()
            env = os.environ.copy()
            env.update({
                "BLORA_PROVIDER": "openai",
                "BLORA_API_BASE": f"http://127.0.0.1:{model_server.server_port}/v1",
                "BLORA_API_KEY": "sdk-test-key",
                "BLORA_MODEL": "sdk-test-model",
            })
            command = [os.environ["BLORA_BIN"], "--home", str(home), "--workspace", str(workspace),
                       "daemon", "start", "--bind", "127.0.0.1:0"]
            daemon = subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL)
            try:
                deadline = time.monotonic() + 8
                while True:
                    try:
                        record = json.loads((home / "daemon.json").read_text(encoding="utf-8"))
                        token = (home / "daemon.control").read_text(encoding="utf-8").strip()
                        agent = DaemonAgent.connect(endpoint=f"http://{record['endpoint']}", token=token)
                        break
                    except (OSError, ValueError, KeyError, BloraError):
                        if daemon.poll() is not None or time.monotonic() >= deadline:
                            raise
                        time.sleep(0.05)
                with agent:
                    session = agent.create_session(title="Python conformance")
                    request = session.run("hello")
                    self.assertEqual(request.wait(timeout=5)["status"], "succeeded")
                    stream = session.events()
                    try:
                        cursor = next(stream)["sequence"]
                    finally:
                        stream.close()
                    self.assertEqual(cursor, 1)
                    stream = session.events(after=cursor)
                    try:
                        for event in stream:
                            cursor += 1
                            self.assertEqual(event["sequence"], cursor)
                            if event["type"] == "run.completed":
                                break
                    finally:
                        stream.close()
                    self.assertGreater(cursor, 1)
            finally:
                daemon.kill()
                daemon.wait(timeout=5)
                model_server.shutdown()
                model_server.server_close()
                model_thread.join()


if __name__ == "__main__":
    unittest.main()
