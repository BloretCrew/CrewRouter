# SPDX-License-Identifier: GPL-3.0-or-later
# Copyright (C) 2026 Blora Agent contributors

import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from blora_agent import Agent, BloraError, open_agent

BINARY = os.environ.get("BLORA_BIN")


class AgentTests(unittest.TestCase):
    def test_managed_mode_is_explicit_and_spawn_errors_are_sdk_errors(self):
        with self.assertRaises(TypeError):
            open_agent()
        with TemporaryDirectory() as root, self.assertRaisesRegex(BloraError, "CLI could not start"):
            Agent.start(binary_path=str(Path(root) / "missing"))

    def test_default_provider_uses_environment(self):
        import queue

        class Stdout:
            def __init__(self):
                self.lines = queue.Queue()

            def __iter__(self):
                while True:
                    line = self.lines.get()
                    if line is None:
                        return
                    yield line

            def close(self):
                self.lines.put(None)

        class Stdin:
            def __init__(self, stdout):
                self.stdout = stdout
                self.last = None

            def write(self, text):
                message = json.loads(text)
                self.last = message
                response = {
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "result": {"protocolVersion": "1.0", "eventSchemaVersion": 1},
                }
                self.stdout.lines.put(json.dumps(response) + "\n")

            def flush(self):
                pass

            def close(self):
                pass

        class Process:
            def __init__(self):
                self.stdout = Stdout()
                self.stdin = Stdin(self.stdout)

            def kill(self):
                pass

            def wait(self, timeout=None):
                return 0

        process = Process()
        agent = Agent(process, {})
        result = agent._initialize()
        self.assertEqual(result["protocolVersion"], "1.0")
        self.assertEqual(process.stdin.last["params"]["provider"], {"kind": "env"})
        agent.close()

    def test_scripted_chat(self):
        agent = Agent.start(
            binary_path=BINARY,
            profile="web",
            provider={
                "kind": "scripted",
                "completions": [{"text": "hello from python", "finish_reason": "stop"}],
            },
        )
        try:
            session = agent.create_session()
            run = session.run("hi")
            text = ""
            for event in run.events():
                if event["type"] == "assistant.delta":
                    text += event["payload"].get("text", "")
            outcome = run.wait()
            self.assertEqual(outcome["status"], "completed")
            self.assertEqual(outcome["finalText"], "hello from python")
            self.assertEqual(text, "hello from python")
        finally:
            agent.close()

    def test_single_completion_returns_tool_calls_without_dispatch(self):
        agent = Agent.start(
            binary_path=BINARY,
            profile="web",
            provider={
                "kind": "scripted",
                "completions": [{
                    "text": "reviewing",
                    "tool_calls": [{"id": "call_list", "name": "list_models", "arguments": "{}"}],
                    "input_tokens": 9,
                    "output_tokens": 3,
                    "cached_tokens": 2,
                    "finish_reason": "tool_calls",
                }],
            },
            tools=[{"name": "list_models", "read_only": True,
                    "handler": lambda _args: self.fail("completion mode dispatched a tool")}],
        )
        try:
            result = agent.complete({
                "model": "test-model",
                "messages": [{"role": "user", "content": "list models"}],
                "tools": [{"name": "list_models", "description": "List models",
                           "parameters": {"type": "object"}}],
            })
            self.assertEqual(result["completion"]["finish_reason"], "tool_calls")
            self.assertEqual(result["completion"]["tool_calls"][0]["name"], "list_models")
            self.assertEqual(result["completion"]["input_tokens"], 9)
            self.assertEqual(result["completion"]["cached_tokens"], 2)
            self.assertTrue(any(event["type"] == "tool_call" for event in result["events"]))
        finally:
            agent.close()

    def _reentrant_tool(self, args):
        self._callback_session.project()
        return f"echo:{args.get('text', '')}"

    def test_host_tool(self):
        agent = Agent.start(
            binary_path=BINARY,
            profile="web",
            provider={
                "kind": "scripted",
                "completions": [
                    {
                        "tool_calls": [
                            {
                                "id": "call_echo",
                                "name": "echo",
                                "arguments": '{"text":"hi"}',
                            }
                        ],
                        "finish_reason": "tool_calls",
                    },
                    {"text": "done", "finish_reason": "stop"},
                ],
            },
            tools=[
                {
                    "name": "echo",
                    "description": "Echo text",
                    "parameters": {
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                    },
                    "read_only": True,
                    "handler": lambda args: self._reentrant_tool(args),
                }
            ],
        )
        try:
            session = agent.create_session()
            self._callback_session = session
            run = session.run("use echo")
            outcome = run.wait()
            self.assertEqual(outcome["status"], "completed")
            self.assertEqual(outcome["finalText"], "done")
        finally:
            agent.close()


if __name__ == "__main__":
    unittest.main()
