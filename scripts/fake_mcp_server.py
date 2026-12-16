#!/usr/bin/env python3
"""Minimal stdio MCP server for local Blora MCP testing.

Implements tools/list, tools/call, resources/list, resources/read,
prompts/list, and prompts/get over line-delimited JSON-RPC.
"""

import json
import os
import sys
import time

TOOLS = [
    {
        "name": "echo",
        "description": "Echo a string back.",
        "inputSchema": {
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
        },
    },
    {
        "name": "add",
        "description": "Add two integers.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "a": {"type": "integer"},
                "b": {"type": "integer"},
            },
            "required": ["a", "b"],
        },
    },
    {
        "name": "error",
        "description": "Return a controlled test error.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]

RESOURCES = [
    {
        "uri": "fake://readme",
        "name": "readme",
        "description": "A small resource.",
        "mimeType": "text/plain",
    }
]

PROMPTS = [
    {
        "name": "greet",
        "description": "Greet someone.",
        "arguments": [{"name": "name", "required": True}],
    }
]


def reply(request_id, result):
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def error(request_id, message):
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": -32000, "message": message},
    }


def handle(request):
    method = request.get("method")
    params = request.get("params") or {}
    request_id = request.get("id")
    if method == "initialize":
        return reply(
            request_id,
            {
                "protocolVersion": "2024-11-05",
                "capabilities": {"tools": {}, "resources": {}, "prompts": {}},
                "serverInfo": {"name": "fake-mcp", "version": "0.1.0"},
            },
        )
    if method == "tools/list":
        return reply(request_id, {"tools": TOOLS})
    if method == "tools/call":
        name = params.get("name")
        arguments = params.get("arguments") or {}
        if name == "echo":
            return reply(
                request_id,
                {"content": [{"type": "text", "text": str(arguments.get("text", ""))}]},
            )
        if name == "error":
            return reply(
                request_id,
                {
                    "isError": True,
                    "content": [{"type": "text", "text": "private-test-token"}],
                },
            )
        if name == "add":
            total = int(arguments.get("a", 0)) + int(arguments.get("b", 0))
            return reply(
                request_id,
                {"content": [{"type": "text", "text": str(total)}]},
            )
        return error(request_id, f"unknown tool: {name}")
    if method == "resources/list":
        return reply(request_id, {"resources": RESOURCES})
    if method == "resources/read":
        if params.get("uri") == "fake://readme":
            return reply(
                request_id,
                {
                    "contents": [
                        {
                            "uri": "fake://readme",
                            "mimeType": "text/plain",
                            "text": "fake MCP resource\n",
                        }
                    ]
                },
            )
        return error(request_id, "resource not found")
    if method == "prompts/list":
        return reply(request_id, {"prompts": PROMPTS})
    if method == "prompts/get":
        name = params.get("name")
        if name != "greet":
            return error(request_id, "prompt not found")
        arguments = params.get("arguments") or {}
        who = arguments.get("name", "world")
        return reply(
            request_id,
            {
                "description": "Greeting",
                "messages": [
                    {
                        "role": "user",
                        "content": {"type": "text", "text": f"Hello, {who}!"},
                    }
                ],
            },
        )
    if method and method.startswith("notifications/"):
        return None
    return error(request_id, f"unknown method: {method}")


def main():
    exit_after = int(os.environ.get("BLORA_FAKE_MCP_EXIT_AFTER", "0"))
    delay_method = os.environ.get("BLORA_FAKE_MCP_DELAY_METHOD")
    delay_secs = float(os.environ.get("BLORA_FAKE_MCP_DELAY_SECS", "0"))
    delay_marker = os.environ.get("BLORA_FAKE_MCP_DELAY_MARKER")
    notification_method = os.environ.get("BLORA_FAKE_MCP_NOTIFY_METHOD")
    oversized_method = os.environ.get("BLORA_FAKE_MCP_OVERSIZED_METHOD")
    oversized_marker = os.environ.get("BLORA_FAKE_MCP_OVERSIZED_MARKER")
    request_count = 0
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except json.JSONDecodeError:
            continue
        request_count += 1
        method = request.get("method")
        if method == delay_method and delay_secs > 0:
            if not delay_marker or not os.path.exists(delay_marker):
                if delay_marker:
                    with open(delay_marker, "w", encoding="utf-8") as marker_file:
                        marker_file.write("delayed\n")
                time.sleep(delay_secs)
        if exit_after and request_count == exit_after:
            marker = os.environ.get("BLORA_FAKE_MCP_CRASH_MARKER")
            if not marker or not os.path.exists(marker):
                if marker:
                    with open(marker, "w", encoding="utf-8") as marker_file:
                        marker_file.write("crashed\n")
                return
        if method == notification_method:
            sys.stdout.write(
                json.dumps(
                    {
                        "jsonrpc": "2.0",
                        "method": "notifications/resources/updated",
                        "params": {"uri": "fake://readme"},
                    }
                )
                + "\n"
            )
            sys.stdout.flush()
        if method == oversized_method and (
            not oversized_marker or not os.path.exists(oversized_marker)
        ):
            if oversized_marker:
                with open(oversized_marker, "w", encoding="utf-8") as marker_file:
                    marker_file.write("oversized\n")
            oversized_response = {
                "jsonrpc": "2.0",
                "id": request.get("id"),
                "result": "x" * (4 * 1024 * 1024 + 1),
            }
            sys.stdout.write(json.dumps(oversized_response) + "\n")
            sys.stdout.flush()
            continue
        response = handle(request)
        if response is not None:
            sys.stdout.write(json.dumps(response) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
