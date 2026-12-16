# Blora Local Connector Protocol

**Protocol Version:** `1.0`  
**Transport:** Outbound WebSocket over TLS (`wss://`) from the local connector CLI (`blora-connector`, shipped by `@bloret-crew/blora-agent-sdk`) to the CrewRouter relay server.

This document specifies the wire protocol between a Blora local connector (`@bloret-crew/blora-agent-sdk/connector-host`) and the CrewRouter server relay. CrewRouter can implement its server-side relay solely from this specification without modifying the Blora Daemon protocol.

---

## 1. Architecture & Trust Boundaries

- **Blora Daemon** listens exclusively on loopback (`127.0.0.1` or `[::1]`) and is never exposed to the public internet.
- **Blora Connector** runs on the user's machine, attaches to the local Daemon, and opens an **outbound** `wss://` connection to CrewRouter. It never opens inbound listening ports.
- **CrewRouter** is responsible for user login, 2FA/TOTP, pairing code issuance/verification, connector token issuance/revocation, server-side relay/routing, and the Web UI.
- **Secret isolation:**
  - Blora **never** sends the local Daemon control token (`daemon.control`) or model provider API keys to CrewRouter.
  - Blora **never** collects, stores, or transmits user TOTP/2FA codes.
  - CrewRouter **never** supplies workspace overrides or provider credentials. Shell input is allowed only through the explicitly enabled native PTY extension (§5.18). It may select an opaque workspace ID returned by `workspaces.list`/`workspaces.add`, and it may request a mode switch. `workspaces.add` accepts a path only under the daemon's configured roots (`BLORA_WORKSPACE_ROOTS` or its startup workspace); the daemon canonicalizes the path and enforces the allowlist before storing it.

---

### 1.1 Hosting modes

- **Daemon-hosted (default)**: `blora daemon` owns `connector.json` and the WebSocket. `blora connect start|stop|status|logout|pair` and the TUI `/connect` dialog call the Daemon's `/api/connector/*` endpoints (`status`, `pair`, `reconnect`, `import`, `pause`, `unpair`). `stop` pauses the socket but keeps credentials; `logout`/unpair deletes the file.
  - A daemon started with a non-default `--home` (or `BLORA_HOME`/`BLORA_DAEMON_HOME`) treats the profile as isolated and **does not auto-connect** the shared `~/.config/blora/connector.json`, so tests and throwaway profiles cannot hijack the user's connector. Set `BLORA_CONNECTOR_CONFIG` explicitly to opt in.
- **Standalone fallback**: the npm package's Node connector (`sdks/node/connector-cli`) runs only when the native binary or Daemon is unavailable (for example Windows without discovery). It speaks the same protocol and shares the same `connector.json`, so running both hosts for one connector would fight over the relay session.

### 1.2 OAuth enrollment (no pairing code)

`blora connect login` performs one OAuth device authorization and then registers the machine:

```http
POST /api/user/connectors/enroll
Authorization: Bearer crh_...
{"name": "...", "platform": "linux", "version": "0.1.0", "previousConnectorId": "conn_..."}
→ 200 {"connectorId": "conn_...", "token": "crc_...", "wsUrl": "wss://.../api/connectors/ws", "replacedConnectorId": "conn_..." | null}
```

The raw `crc_` token appears only in this response. The connector is bound to the OAuth authorization: revoking the app authorization rejects new WebSocket upgrades and the relay disconnects existing sessions. `previousConnectorId` lets a re-login rotate the same device instead of creating a duplicate; the Daemon applies the credentials through `POST /api/connector/import`.

## 2. Authentication & Pairing

### 2.1 Pairing (HTTP)

The user generates a short-lived pairing code in the CrewRouter Web UI (after completing login and 2FA on CrewRouter) and runs `blora-connector pair --server <https://...> --code <code> --name <name>`.

The connector sends an HTTPS `POST` request to `<server>/api/connectors/pair`:

```json
{
  "code": "<pairing-code>",
  "name": "<connector-name>",
  "platform": "linux",
  "version": "27.0.0-beta.5"
}
```

CrewRouter responds with `200 OK`:

```json
{
  "connectorId": "conn_01J...",
  "token": "crc_...",
  "wsUrl": "wss://crew.example.com/api/connectors/ws"
}
```

- `wsUrl` is optional; if omitted, the connector derives `wss://<server-host>/api/connectors/ws` from `--server`.
- `token` is a CrewRouter-issued connector Bearer token. The connector stores it locally with mode `0600` (`~/.config/blora/connector.json`) and never logs the full token or pairing code.

### 2.2 WebSocket Authentication

When opening the `wss://` connection to CrewRouter, the connector **MUST** pass the token exclusively in the HTTP upgrade `Authorization` header:

```http
Authorization: Bearer <connector-token>
```

- **MUST NOT** place the token in the URL query string or fragment.
- If authentication fails or the token has been revoked, CrewRouter **MUST** reject the WebSocket upgrade with `401 Unauthorized` or `403 Forbidden` (or close with policy violation `1008`). The connector will not infinitely retry on `401`/`403` when revoked.

---

## 3. Message Envelopes

All WebSocket frames are UTF-8 JSON objects. The limit is 2 MiB (2,097,152 bytes) per complete encoded message including escaping and envelope, even if fragmented. Oversized inbound messages can close the connection; an oversized result returns `invalid_request` rather than partial JSON.

### 3.1 Request

Sent by CrewRouter to the connector (for RPC methods) or by the connector to CrewRouter (`hello`, `ping`).

```json
{
  "type": "request",
  "id": "req_123",
  "method": "runs.start",
  "params": {}
}
```

- `id`: Non-empty string matching `^[A-Za-z0-9._:-]{1,128}$`.
- `method`: Whitelisted method name.
- `params`: JSON object (optional; defaults to `{}`).

### 3.2 Response

Sent in reply to a `request` with the matching `id`.

Success:
```json
{
  "type": "response",
  "id": "req_123",
  "ok": true,
  "result": {}
}
```

Error:
```json
{
  "type": "response",
  "id": "req_123",
  "ok": false,
  "error": {
    "code": "session_busy",
    "message": "Session ses_1 already has an active run"
  }
}
```

### 3.3 Event (Notification)

One-way notification emitted by the connector to CrewRouter.

```json
{
  "type": "event",
  "event": "run.event",
  "payload": {}
}
```

---

## 4. Handshake, Heartbeat & Timeouts

### 4.1 `hello` Handshake

Immediately after the WebSocket connects, the connector sends a `hello` request:

```json
{
  "type": "request",
  "id": "req_hello_1",
  "method": "hello",
  "params": {
    "protocolVersion": "1.0",
    "connector": {
      "id": "conn_01J...",
      "name": "My Workstation",
      "version": "27.0.0-beta.5"
    },
    "capabilities": [
      "sessions.read",
      "sessions.create",
      "runs.status",
      "events.history",
      "runs.cancel_by_request",
      "runs.model",
      "sessions.permission",
      "sessions.mode",
      "workspaces",
      "daemon.status",
      "recap.events",
      "runs.recap",
      "files.read",
      "files.write",
      "processes.read",
      "processes.kill"
    ],
    "limits": {
      "maxPromptBytes": 262144,
      "maxEventBatch": 200,
      "heartbeatMs": 15000,
      "requestTimeoutMs": 30000
    }
  }
}
```

CrewRouter should respond with:

```json
{
  "type": "response",
  "id": "req_hello_1",
  "ok": true,
  "result": {
    "protocolVersion": "1.0"
  }
}
```

CrewRouter may also include optional reconnect cursor hints in the `hello` response (e.g., `lastSequences: { [sessionId]: number }`) or immediately issue `events.subscribe` with `after` cursors after `hello`.

If `hello` fails (e.g., `unsupported_capability` for an incompatible protocol version), the connector emits an `error` event and closes the connection.

### 4.2 Heartbeat (`ping` / `pong`) & Timeouts

- Every `heartbeatMs` (default `15000` ms), the connector sends:
  `{ "type": "request", "id": "req_...", "method": "ping", "params": { "ts": 1733400000000 } }`
- CrewRouter replies:
  `{ "type": "response", "id": "req_...", "ok": true, "result": { "pong": true, "ts": 1733400000000 } }`
- CrewRouter may also send `ping` to the connector; the connector replies with `{ "pong": true, "ts": <now> }`.
- If a `ping` or outbound request receives no response within `requestTimeoutMs` (default `30000` ms), the connector emits `error` (`heartbeat_timeout` / `request_timeout`) and closes the transport so the CLI can reconnect with exponential backoff + jitter.

---

## 5. Whitelisted Methods (CrewRouter -> Connector)

Only the following methods are accepted by the connector. Any other method (or prototype-pollution key) is rejected with `unsupported_capability`. All string identifiers (`sessionId`, `requestId`, `runId`, `approvalId`, `inputRequestId`, `subscriptionId`, `processId`) must match `^[A-Za-z0-9._:-]{1,128}$` and must not be `.` or `..`.

### 5.1 `hello`
- **Params:** `{}`
- **Result:** `{ protocolVersion, connector, capabilities }`

### 5.2 `sessions.list`
- **Params:** `{}`
- **Result:**
  ```json
  {
    "sessions": [
      {
        "sessionId": "ses_1",
        "title": "Project setup",
        "status": "idle",
        "lastSequence": 42,
        "runStatus": null
      }
    ]
  }
  ```

### 5.3 `sessions.create`
- **Params:** `{ "title"?: string, "workspaceId"?: string, "mode"?: "code" | "work" | "agent" }` (title max 256 UTF-8 bytes)
  - `workspaceId` must come from `workspaces.list`/`workspaces.add`; the daemon resolves it locally. Omit it to use the daemon startup workspace.
  - `mode` defaults to `code`.
- **Result:** `{ "sessionId": string, "title": string | null, "mode": string, "workspace": string, "workspaceId": string, "lastSequence": 0 }`

### 5.2.1 `workspaces.list`
- **Params:** `{}`
- **Result:**
  ```json
  {
    "workspaces": [
      {
        "id": "ws_0123456789abcdef01234567",
        "name": "project",
        "path": "/home/me/project",
        "lastSessionId": "ses_1",
        "updatedAt": "2026-12-11T00:00:00Z",
        "default": true
      }
    ],
    "defaultId": "ws_0123456789abcdef01234567",
    "roots": ["/home/me/project"]
  }
  ```
  Includes the daemon startup workspace and workspaces previously used by sessions. `default` marks the startup workspace; CrewRouter selects it when the user has not chosen another project.

### 5.2.2 `workspaces.add`
- **Params:** `{ "path": string }`
- The daemon requires an existing directory, canonicalizes it, and requires it to equal or be under `BLORA_WORKSPACE_ROOTS` (platform path list) or the startup workspace.
- **Result:** the workspace object shown above.
- **Errors:** `invalid_request`

### 5.2.3 `workspaces.browse`
- **Params:** `{ "path"?: string }` (omit or send an empty string to start at the daemon startup workspace)
- Lists immediate subdirectories of a directory inside the allowed roots, for the CrewRouter folder picker. Only directory names and paths are returned; file contents are never exposed.
- **Result:**
  ```json
  {
    "path": "/home/me/project",
    "parent": null,
    "default": "/home/me/project",
    "roots": ["/home/me/project", "/home/me/projects"],
    "entries": [
      { "name": "crates", "path": "/home/me/project/crates", "type": "dir" }
    ]
  }
  ```
  `parent` is `null` when the parent directory is outside the allowed roots.
- **Errors:** `invalid_request`

### 5.4 `sessions.open`
- **Params:** `{ "sessionId": string }`
- **Result:**
  ```json
  {
    "sessionId": "ses_1",
    "title": "Project setup",
    "mode": "work",
    "workspace": "/home/me/project",
    "workspaceId": "ws_0123456789abcdef01234567",
    "status": "idle",
    "lastSequence": 42,
    "pendingInput": null,
    "permissionMode": "default",
    "plan": {
      "steps": [{ "title": "inspect the code", "status": "in_progress" }],
      "note": null
    }
  }
  ```
- `permissionMode` is the effective setting for the next run (`plan`, `default`, `acceptEdits`, `auto`, `bypassPermissions`), not only the last run's mode.
- `plan` is the latest checklist from `update_plan` (`pending`, `in_progress`, `done`), so clients can restore it when reopening a session.
- **Errors:** `session_not_found`

### 5.4.1 `sessions.permission`
Updates the session permission mode so both the local TUI and CrewRouter-started runs use the same setting.
- **Params:** `{ "sessionId": string, "permission": string, "confirmed"?: boolean }` (canonical names or aliases accepted by `PermissionMode::parse`)
- **Result:** `{ "sessionId": string, "permissionMode": string }`
- **Errors:** `session_not_found`, `invalid_request`

Full Access (`bypassPermissions` and aliases) requires explicit `confirmed: true` for both `sessions.permission` and `runs.start`. `auto` is independent review, not an alias for bypass.

### 5.4.2 `sessions.mode`
Updates the session mode for the next run.
- **Params:** `{ "sessionId": string, "mode": "code" | "work" | "agent" }`
- **Result:** `{ "sessionId": string, "mode": string }`
- A run already in flight is not changed.
- **Errors:** `session_not_found`, `invalid_request`

### 5.5 `runs.start`
Starts a run on a session with idempotency and single-active-run enforcement.
- **Params:**
  ```json
  {
    "sessionId": "ses_1",
    "requestId": "req_uuid",
    "prompt": "Explain this module",
    "model": "model-uuid",
    "permission": "default"
  }
  ```
  - `prompt`: non-empty string, `<= maxPromptBytes`.
  - `recap` (optional boolean, requires `runs.recap`): omit to inherit the daemon policy (default: tool work), `false` skips review and `true` enables it for this run.
  - `model` (optional, `<= 200` bytes): a CrewRouter model id selected in the CR console. When present, the connector runs the request through the locally configured `crewrouter` provider with that model and records it as the session's routing. CR must only send ids from its own model library. Connectors advertise the `runs.model` capability when they accept this field; omit it otherwise.
  - `permission` (optional): `default` (confirm writes/shell), `plan` (read-only), `acceptEdits` (auto-approve ordinary workspace edits), `auto` (review eligible requests), or `bypassPermissions` (skip approvals; hard restrictions still apply). Unknown values are rejected. CR must treat `bypassPermissions` as an explicit user choice and never enable it implicitly.
- **Result:**
  ```json
  {
    "sessionId": "ses_1",
    "requestId": "req_uuid",
    "runId": "run_1" | null,
    "status": "running",
    "lastSequence": 42
  }
  ```
- **Idempotency & Concurrency Rules:**
  - If `(sessionId, requestId)` already exists with the **same** `prompt`, returns the existing run state without starting a new run.
  - If `(sessionId, requestId)` already exists with a **different** `prompt`, returns `request_conflict`.
  - If `sessionId` already has a different active (`running`) run, returns `session_busy`.
- **Errors:** `session_not_found`, `request_conflict`, `session_busy`, `invalid_request`

### 5.6 `runs.cancel`
Cancels only the run associated with `requestId` (requires daemon capability `runs.cancel_by_request`). Never falls back to cancelling a newer active run.
- **Params:** `{ "sessionId": string, "requestId": string }`
- **Result:** `{ "cancelled": true, "sessionId": string, "requestId": string, "runId": string | null }`
- **Errors:** `unsupported_capability`, `session_not_found`, `request_not_found`, `run_not_active` (if already in a terminal state)

### 5.7 `runs.status`
- **Params:** `{ "sessionId": string, "requestId": string }`
- **Result:**
  ```json
  {
    "sessionId": "ses_1",
    "requestId": "req_uuid",
    "runId": "run_1" | null,
    "status": "running" | "succeeded" | "failed" | "cancelled" | "interrupted",
    "lastSequence": 48
  }
  ```
- **Errors:** `session_not_found`, `request_not_found`

### 5.8 `pending.list`
Lists pending approvals and pending input prompts for a session (optionally filtered by `runId`). Approvals with `run_id == null` are never exposed to the connector.
- **Params:** `{ "sessionId": string, "runId"?: string }`
- **Result:**
  ```json
  {
    "approvals": [
      {
        "approvalId": "apr_1",
        "sessionId": "ses_1",
        "runId": "run_1",
        "capability": "shell.exec",
        "summary": "Run npm test"
      }
    ],
    "inputs": [
      {
        "inputRequestId": "inp_1",
        "sessionId": "ses_1",
        "runId": "run_1",
        "question": "Continue?",
        "options": ["yes", "no"]
      }
    ]
  }
  ```
- **Errors:** `session_not_found`

### 5.9 `approval.resolve`
- **Params:** `{ "sessionId": string, "runId": string, "approvalId": string, "allow": boolean }`
- **Result:** `{ "resolved": string, "allow": boolean }`
- **Errors:** `session_not_found`, `approval_expired` (if already resolved, run ended, or `runId` mismatch)

### 5.10 `input.answer`
- **Params:** `{ "sessionId": string, "runId": string, "inputRequestId": string, "answer": string | null }`
- **Result:** `{ "answered": true, "inputRequestId": string }`
- **Errors:** `session_not_found`, `approval_expired`

### 5.11 `events.subscribe`
Subscribes to canonical session events starting strictly after `after` (exclusive cursor). Immediately backfills historical events in batches up to `maxEventBatch` and continues streaming live events.
- **Params:** `{ "sessionId": string, "runId"?: string, "after": number }` (`after >= 0` integer; defaults to `0`)
- **Result:** `{ "subscriptionId": string, "sessionId": string, "runId": string | null, "after": number }`
- **Errors:** `session_not_found`, `invalid_request`

### 5.12 `events.unsubscribe`
- **Params:** `{ "subscriptionId": string }`
- **Result:** `{ "unsubscribed": true, "subscriptionId": string }`

### 5.13 `daemon.status`
Read-only daemon diagnostics used by the CrewRouter console. Connectors advertise the `daemon.status` capability; older connectors reject the method with `unsupported_capability`.
- **Params:** `{}`
- **Result:**
  ```json
  {
    "version": "27.0.0-beta.5",
    "pid": 12345,
    "uptimeMs": 3600000,
    "binaryReplaced": false,
    "sessions": { "total": 4, "running": 1 },
    "connector": {
      "state": "online",
      "connected": true,
      "name": "My Workstation",
      "connectedAt": "2026-12-10T12:00:00Z",
      "lastHeartbeatAt": "2026-12-10T12:30:00Z",
      "reconnectAttempt": 0,
      "lastError": null
    }
  }
  ```
- `binaryReplaced` is `true` on Linux when the executable on disk was replaced after the daemon started; restart the daemon to run the new binary.

### 5.14 `events.history`
Bounded canonical event history for a session, used to backfill transcripts when CrewRouter binds an existing local session or opens a thread that was also used from the TUI.
- **Params:** `{ "sessionId": string, "after"?: number, "limit"?: number }` (`after` defaults to `0`; `limit` is clamped to `1..2000`, default `200`).
- **Result:**
  ```json
  {
    "sessionId": "ses_1",
    "events": [
      { "sequence": 12, "type": "user.input", "payload": { "text": "hi" } },
      { "sequence": 13, "type": "assistant.delta", "payload": { "text": "hello" } }
    ],
    "lastSequence": 42,
    "nextAfter": 13,
    "hasMore": true
  }
  ```
- **Errors:** `session_not_found`, `invalid_request`

### 5.15 `ping` / `pong`
- **Params:** `{}`
- **Result:** `{ "pong": true, "ts": number }` (for `ping`) or `{ "ok": true }` (for `pong`)

### 5.16 Workspace files

| Method | Capability | Params | Result |
|---|---|---|---|
| `files.list` | `files.read` | `{ sessionId, path? }` | `{ entries: [{ name, directory }] }` |
| `files.read` | `files.read` | `{ sessionId, path }` | `{ contents, revision }` |
| `files.write` | `files.write` | `{ sessionId, path, contents, expectedRevision }` | `{ written: true, revision }` |

`sessionId` must identify an existing session. Paths are relative to its bounded workspace, never a caller-supplied root. The empty or omitted list path selects the root. Paths are at most 4096 UTF-8 bytes. Absolute paths, traversal, symlinks, `.git` and `.blora/processes` are disallowed. Listing returns immediate children only, directories first, and rejects directories over 4096 entries. Files are UTF-8 text without NUL, up to 2 MiB **and** subject to the encoded message limit above. Sessions sharing a workspace share its ordinary files.

`revision` is the lowercase SHA-256 hex digest of the exact file bytes. Pass the last revision as `expectedRevision` to atomically replace the file, or `"absent"` to create a new file in an existing directory. Writes require an idle session. A stale revision (including creation/deletion races) returns `revision_conflict` without overwriting; read again before retrying. Other errors include `invalid_request`, `session_not_found`, and `session_busy`.

### 5.17 Session background processes

| Method | Capability | Params | Result |
|---|---|---|---|
| `processes.list` | `processes.read` | `{ sessionId }` | `{ processes: [{ id, command, status }] }` |
| `processes.output` | `processes.read` | `{ sessionId, processId }` | `{ output, truncated, status }` |
| `processes.kill` | `processes.kill` | `{ sessionId, processId }` | `{ message }` |

Only background jobs registered to the exact session at launch are accessible, even when another session uses the same directory. The registry is daemon-local and in memory. Use the opaque `id` from the list, not an OS PID. Unknown and other-session IDs are indistinguishable (`process_not_found`). Output is the first 64 KiB of the captured log, decoded with UTF-8 replacement; `truncated` indicates more bytes. Kill only targets a running job. No global process listing, command execution, stdin or PTY is provided by these methods.

Both the connector `hello` and local `/health` advertise these capabilities. A fallback host must use the session-scoped daemon routes in [local-api.md](local-api.md), never substitute the legacy global process endpoints.

### 5.18 Optional interactive terminal (`terminal.pty`)

Only the Unix daemon's built-in connector can advertise `terminal.pty` in `hello.capabilities`, and only with **`BLORA_CONNECTOR_PTY=1`** in the daemon environment. Otherwise the methods return `unsupported_capability`. There is no HTTP endpoint or SDK fallback. Wait for successful `hello` before sending requests.

**Trust boundary:** this grants interactive shell access as the daemon OS user, not a sandbox or an agent tool subject to approval modes. The session workspace is the starting directory, not a filesystem jail. CrewRouter must enforce account and connector ownership, recent second-factor verification and exclusive terminal routing on every operation and event. The daemon authenticates its paired relay, not individual browser users. Never log or persist terminal input/output; audit lifecycle metadata only.

| Method | Exact params | Result |
| --- | --- | --- |
| `terminal.open` | `{ sessionId, cols, rows }` | `{ terminalId }` |
| `terminal.input` | `{ sessionId, terminalId, data }` | `{ ok: true }` |
| `terminal.resize` | `{ sessionId, terminalId, cols, rows }` | `{ ok: true }` |
| `terminal.close` | `{ sessionId, terminalId }` | `{ ok: true }` |

The daemon starts `/bin/sh -i` with a fresh allowlisted environment, setting both cwd and HOME to the validated session workspace. No command, shell, environment or directory overrides. Dimensions are integers 1–500. Input is **UTF-8 text**, 1–16384 bytes, including any desired line ending; success means queued, not executed. At most four terminals per connection, with 64 KiB pending input each. `terminal_busy` rejects a whole input when full; `terminal_limit` rejects excess opens; `terminal_unavailable` indicates a PTY failure. Malformed requests return `invalid_request`.

An opaque terminal ID belongs to one WebSocket and one exact session, even for sessions sharing a directory. Unknown, closed and foreign IDs return `terminal_not_found` for valid sessions. Close, socket loss, 15 minutes without accepted input/resize or four hours total terminate the shell and release the PTY. Detached programs are not guaranteed to stop. No resume or replay on reconnect.

---

## 6. Events (Connector -> CrewRouter)

### 6.1 `run.event`
```json
{
  "type": "event",
  "event": "run.event",
  "payload": {
    "sessionId": "ses_1",
    "runId": "run_1",
    "requestId": "req_uuid",
    "sequence": 43,
    "event": { "sequence": 43, "type": "assistant.delta", "payload": {} }
  }
}
```

When the connector advertises `recap.events`, `run.event` may also carry these
canonical completion-review types:

- `recap.started { cycle }`
- `recap.feedback { cycle, summary, remaining, reasons }` — the run is
  continuing; no user notification is expected.
- `recap.completed { status, summary, reasons, evidence, needed_from_user,
  cycle }` — `status` is `completed`, `paused`, or `impossible`. CrewRouter
  should include `summary` in the corresponding notification and suppress the
  generic `run.completed` / `run.failed` notification for the same `runId` to
  avoid duplicates.
- `recap.failed { error, cycle }` — review was unavailable; the run proceeds
  as completed.

Example:

```json
{
  "type": "event",
  "event": "run.event",
  "payload": {
    "sessionId": "ses_1",
    "runId": "run_1",
    "requestId": "req_uuid",
    "sequence": 47,
    "event": {
      "sequence": 47,
      "type": "recap.completed",
      "payload": {
        "status": "completed",
        "summary": "修改了登录流程并补充了回归测试",
        "reasons": ["测试已通过"],
        "evidence": ["cargo test login"],
        "cycle": 1
      }
    }
  }
}
```

A `paused` review parks the run in `run.paused` (non-terminal). The next user
message resumes the same `runId` and emits `run.started` followed by
`user.input`; no new `run.created` is emitted.

### 6.2 `run.status`
```json
{
  "type": "event",
  "event": "run.status",
  "payload": {
    "sessionId": "ses_1",
    "runId": "run_1",
    "requestId": "req_uuid",
    "status": "succeeded",
    "lastSequence": 48
  }
}
```

### 6.3 `approval.requested`
Emitted at most once per `approvalId`, strictly bound to the active `runId`. Approvals with `run_id == null` or belonging to older runs are ignored.
```json
{
  "type": "event",
  "event": "approval.requested",
  "payload": {
    "sessionId": "ses_1",
    "runId": "run_1",
    "approvalId": "apr_1",
    "capability": "shell.exec",
    "summary": "Run npm test"
  }
}
```

### 6.4 `input.requested`
Emitted at most once per `inputRequestId`, bound to the active `runId`.
```json
{
  "type": "event",
  "event": "input.requested",
  "payload": {
    "sessionId": "ses_1",
    "runId": "run_1",
    "inputRequestId": "inp_1",
    "question": "Choose environment",
    "options": ["staging", "prod"]
  }
}
```

### 6.5 `error`
```json
{
  "type": "event",
  "event": "error",
  "payload": {
    "code": "heartbeat_timeout",
    "message": "Connector heartbeat timed out"
  }
}
```

### 6.6 `terminal.output` and `terminal.exit`

These are direct WebSocket events, independent of `events.subscribe` and session history. Send the RPC response before any resulting events. Output `data` is standard padded base64 of up to 8192 raw PTY bytes per event, not UTF-8 text. Decode each chunk independently and stream the bytes to the terminal. The daemon pumps at most eight chunks per terminal per poll and applies kernel backpressure. An exit event ends the stream after the final bounded drain, provided the socket remains connected.

```json
{"type":"event","event":"terminal.output","payload":{"sessionId":"ses_1","terminalId":"pty_abc","data":"b2sNCg=="}}
{"type":"event","event":"terminal.exit","payload":{"sessionId":"ses_1","terminalId":"pty_abc","exitCode":0}}
```

---

## 7. Sequence Semantics, Deduplication & Reconnect Resume

- Canonical session events carry monotonically increasing 1-based integer `sequence` numbers (`1, 2, 3, ...`) per session.
- `events.subscribe` accepts an exclusive `after` cursor (`0` means from the beginning; `N` means events with `sequence > N`).
- The connector guarantees contiguous delivery (`sequence === cursor + 1`) and deduplication within each subscription.
- **Disconnect & Reconnect:**
  - When the WebSocket disconnects or the connector closes:
    - All pending approvals on the connector are **automatically denied** (`allow: false`) and pending inputs are **dismissed** (`answer: null`).
    - Active runs on the disconnected host are marked `interrupted` locally and are **never** automatically replayed.
  - When the connector CLI reconnects with exponential backoff + jitter:
    - CrewRouter should re-subscribe to active/viewed sessions using `events.subscribe` with `after: <lastSequenceSeenByServer>`.
    - CrewRouter can query `runs.status` for any in-flight `requestId` to reconcile terminal status without re-issuing `runs.start`.

---

## 8. Error Codes

| Code | Origin | Meaning |
|---|---|---|
| `connector_offline` | CrewRouter | Target connector is not currently connected to the relay. |
| `session_not_found` | Connector | `sessionId` does not exist on the local Daemon. |
| `revision_conflict` | Connector | Workspace file no longer matches `expectedRevision`. |
| `process_not_found` | Connector | Process is unknown or not owned by this session. |
| `request_not_found` | Connector | `requestId` does not exist for the given `sessionId`. |
| `request_conflict` | Connector | `requestId` was already used with a different `prompt`. |
| `run_not_active` | Connector | `runs.cancel` targeted a run already in a terminal state. |
| `session_busy` | Connector | Another run is already active on `sessionId`. |
| `approval_expired` | Connector | Approval or input prompt already resolved, expired, or run ended. |
| `unsupported_capability` | Connector | Method not allowed or Daemon lacks required capability (e.g., `runs.cancel_by_request`). |
| `rate_limited` | Either | Too many requests; caller should back off. |
| `invalid_request` | Connector | Malformed JSON, missing/invalid field, or parameter exceeds size limit. |
| `request_timeout` | Either | Request or heartbeat exceeded `requestTimeoutMs`. |
| `internal_error` | Connector | Unexpected internal or Daemon error. |
