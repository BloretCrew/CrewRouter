# blora-agent-sdk

Python client for Blora Agent's stdio protocol and existing local daemon.

```bash
pip install blora-agent-sdk
```

The managed Agent resolves a compatible `blora` from `binary_path`, `BLORA_BIN`,
the installed platform wheel, or `PATH`, in that order. The release workflow
builds Python 3.9+ platform wheels for Linux x64 (glibc 2.39+), macOS x64/arm64,
and Windows x64. An sdist, older wheel, or unsupported platform requires an
explicit binary or a compatible `blora` on `PATH`; installation does not download
or execute a separate installer.

Use `open_agent(mode="managed", ...)` to start a separate full-runtime stdio
Agent or `open_agent(mode="local", endpoint=..., token=...)` to attach to an
already-running loopback daemon. These are explicit, separate modes; there is
no automatic daemon discovery or fallback. Closing a local client does not
stop the daemon or cancel its runs.

## Managed stdio Agent

```python
from blora_agent import Agent

agent = Agent.start(
    binary_path="/path/to/blora",
    profile="full",
    workspace=".",
    persistence={"kind": "file", "path": "./.blora-sdk.sqlite"},
    provider={
        "kind": "openai-compatible",
        "baseUrl": "https://api.example.com/v1",
        "apiKey": "…",
        "model": "chat-model",
    },
    on_approval=lambda request: "deny",
)
try:
    session = agent.create_session()
    run = session.run("How do I reset my password?")
    for event in run.events():
        if event["type"] == "assistant.delta":
            print(event["payload"].get("text", ""), end="")
    print(run.wait())
finally:
    agent.close()
```

The stdio process uses the full Rust runtime and protocol, but is a child
process, not an OS sandbox. Persisted sessions require a file-backed persistence
configuration; in-memory sessions do not survive process exit.

For hosts that own conversation state and tool dispatch, call
`agent.complete({"model": "chat-model", "messages": [{"role": "user", "content": "Hello"}]})`.
It sends one request to the configured provider and returns `completion` and
`events`. The host handles any returned tool calls and session state. The event
trace is available when the request completes.

## Connect to an existing local daemon

```python
from blora_agent import open_agent

agent = open_agent(mode="local", endpoint="http://127.0.0.1:8787", token="…")
try:
    session = agent.open_session("ses_…")
    run = session.run("Summarize this workspace", request_id="request-001")
    print(run.wait())
    for event in session.events(after=0):
        print(event)
finally:
    agent.close()
```

Only numeric loopback HTTP endpoints are accepted. The daemon bearer grants
broad local authority; keep it in trusted server-side code, never in browser
code, logs, or model context. `events(after=...)` resumes by canonical sequence
and backfills gaps from bounded event history. Use `agent.list_approvals(id)` /
`agent.resolve_approval(...)` for approvals and `session.list_inputs()` /
`session.answer_input(...)` for input. Missing capabilities or endpoints fail
without silently substituting another mode. If a run is `interrupted`, its
outcome and side effects are unknown; inspect the returned recovery guidance
and do not automatically retry.

## Browser applications

The browser-safe client is `@bloret-crew/blora-agent-sdk/browser`; it connects
to an application-owned same-origin API. Use the Node reference backend or
implement the [browser contract](https://github.com/BloretCrew/Blora-Agent/blob/main/docs/protocols/browser-sdk.md)
in your Python backend using application authentication and the managed Agent API. Browser code
must not receive daemon control tokens, model credentials, or direct access to
local tools.

## License

GPL-3.0-or-later. See the repository `LICENSE`.
