# SDK Protocol

`blora sdk --stdio` speaks newline-delimited JSON-RPC 2.0 on stdin/stdout.
One JSON object per line; empty lines are ignored.

The protocol is transport-neutral. The first transport is stdio; a WebSocket
transport may reuse the same messages later.

## Versions

- `protocolVersion`: `"1.0"` (negotiated by `initialize`). Unsupported explicit
  versions are rejected; omission is accepted for older peers.
- `initialize.result.capabilities.singleTurnCompletion`: when true, `completion.create` is available. `hostOwnedSessionStore` is false; sessions and pending approvals are still stored by the SDK runtime.
- Event schema: `EventEnvelope.schema_version`, currently `1`.

Clients must ignore unknown event types and unknown fields. New fields are
additive and carry `#[serde(default)]` semantics.

## Client requests

| Method | Params | Result |
|---|---|---|
| `initialize` | `protocolVersion`, `profile`, `persistence`, `provider`, `workspace`, `features`, `hostTools`, `callbacks`, `search?`, `fetch?` | `serverInfo`, `capabilities` |
| `agent.shutdown` | `cancelRunning`, `timeoutMs` | `{}` |
| `session.create` | `title?`, `mode?`, `workspace?`, `permission?` | `sessionId`, `sequence` |
| `session.resume` / `session.fork` / `session.archive` | `sessionId` | `sessionId` |
| `session.list` | `limit?`, `cursor?` | `sessions[]` |
| `session.project` | `sessionId` | projection |
| `session.events` | `sessionId`, `afterSequence?`, `limit?` (1–500 when present) | `events[]`, `nextSequence` |
| `session.subscribe` / `session.unsubscribe` | `sessionId`, `afterSequence?` | `sequence` |
| `completion.create` | `model`, `messages[]`, `tools[]?`, `maxOutputTokens?`, `cacheKey?`, `responseFormat?`, `toolChoice?`, `capabilities?` | `completion` (including tool calls and usage), `events[]` |
| `run.start` | `sessionId`, `prompt`, `attachments?`, `outputSchema?`, `maxTurns?`, `model?`, `permission?` | `runId`, `startSequence` |
| `run.wait` | `runId`, `timeoutMs?` | outcome |
| `run.cancel` | `runId` | `{}` |
| `run.steer` | `sessionId`, `message` | `{}` |
| `approval.resolve` | `approvalId`, `decision` | `{}` |
| `input.answer` | `sessionId`, `requestId`, `answer` | `{}` |
| `host_tools.register` | `tools[]` | `registered[]` |

`completion.create` performs exactly one provider request and does not run the Agent Loop, dispatch tools, retry, persist a session, or emit canonical session events. Stream items are returned in `events[]` with `type` values `text_delta`, `reasoning_delta`, `reasoning_complete`, and `tool_call`; the final `completion` carries text, tool calls, finish reason, and token usage. This stdio method uses the provider configured by `initialize` and currently supports a single explicit provider only; it returns stream items after completion rather than as live notifications and does not expose request cancellation yet. Hosts that need per-request dynamic provider credentials can use the Rust `ModelClient` with their own `Provider`. The embedded Rust Agent API also lets hosts compose custom tools, approval/question policies, a `RuntimeStore`, session resume, and event replay; see `crates/blora-sdk/examples/host_composition.rs`. With the stdio protocol, `hostTools` are callbacks into the client while the SDK runtime still owns the run loop and its configured Store. `session.resume` restores session/event history, not an executing RunHandle or its suspended approval continuation. Host-owned Store injection through stdio, resumable pending runs, and a host-driven full Agent Loop are not available.

## Server notifications

- `event`: a full canonical `EventEnvelope` in `params.event`.
- Generated interfaces arrive through that generic `event` notification as `ui.presented` envelopes; the SDK adds no dedicated method for them, and hosts that cannot render components can still show `document.summary`.
- `approval.requested`: `approvalId`, `sessionId`, `runId`, `capability`,
  `summary`, `policyVersion`, `timeoutMs`.
- `input.requested`: `sessionId`, `requestId`, `question`, `options`,
  `questions`, `timeoutMs`.
- `stream.lagged`: `sessionId`, `lastDeliveredSequence`, `latestSequence`.
  The client should call `session.events` to backfill.
- `run.finished`: `runId`, `status`, `finalText?`, `usage?`, `error?`.

Decision notifications accompany live canonical events when the corresponding
callback policy is `manual`. Replaying session history does not invoke callbacks.

## Server requests

- `host_tool.invoke`: JSON-RPC request whose `id` is the tool `callId`.
  Params: `callId`, `tool`, `arguments`, `sessionId`, `runId`, `timeoutMs`.
  Result: `{ parts, metadata?, is_error? }`.
- `host_tool.cancelled`: notification with `callId` and `reason`.

## Errors

Standard JSON-RPC codes cover parsing and method errors. Business errors use
`-32001..-32014` and carry `data.kind`: `invalid_config`, `session_not_found`,
`session_busy`, `provider_error`, `policy_denied`, `approval_required`,
`unsupported`, `cancelled`, `host_tool_failed`, `host_tool_timeout`,
`storage_error`, `protocol_version_unsupported`, `invalid_state`.

## Security

- stdio `initialize` is written by the host into the child process stdin.
  Keys must never be echoed, logged, or persisted in events.
- `host_tools.register` must complete before the first `run.start`; tool names
  match `^[a-zA-Z0-9_-]{1,64}$` and must not collide with built-ins, `mcp__*`,
  or `plugin__*`.
- Line limit 8 MiB; prompt limit 1 MiB; tool result text limit 1 MiB.
