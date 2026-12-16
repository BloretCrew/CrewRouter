import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from blora_agent import open_agent


def tool(name, arguments):
    return {"tool_calls": [{"id": f"smoke_{name}", "name": name, "arguments": json.dumps(arguments)}],
            "finish_reason": "tool_calls"}


assert not os.environ.get("BLORA_BIN")
with TemporaryDirectory(prefix="blora-wheel-smoke-") as workspace:
    options = {"profile": "full", "workspace": workspace, "persistence": {
        "kind": "file", "path": str(Path(workspace) / "sessions.sqlite")},
        "callbacks": {"approval": "manual"}}
    approvals = []
    with open_agent(mode="managed", **options, on_approval=lambda request: approvals.append(request) or True,
                    provider={"kind": "scripted", "completions": [
                        tool("write_file", {"path": "hello.txt", "contents": "managed runtime"}),
                        tool("shell", {"command": "echo smoke"}), {"text": "done", "finish_reason": "stop"},
                    ]}) as agent:
        session = agent.create_session()
        run = session.run("Verify managed tools")
        assert "".join(event["payload"]["text"] for event in run.events() if event["type"] == "assistant.delta") == "done"
        assert run.wait()["status"] == "completed"
        assert approvals
        assert (Path(workspace) / "hello.txt").read_text(encoding="utf-8") == "managed runtime"
        assert any(event["type"] == "tool.completed" and event["payload"]["tool"] == "shell"
                   and event["payload"]["ok"] for event in session.events())
    with open_agent(mode="managed", **options, provider={"kind": "scripted", "completions": []}) as resumed:
        assert any(event["type"] == "run.completed" for event in resumed.open_session(session.id).events())
