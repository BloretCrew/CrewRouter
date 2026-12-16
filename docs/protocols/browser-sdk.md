# Browser application SDK

The browser entry is origin-bound Fetch/SSE code. Serve it from the same origin
as the application API. It does not run binaries, accept daemon bearers, or
redirect to another origin. The SDK-only gateway and loopback daemon are not
application backends.

## Node reference adapter

Mount `createApplicationBackend` from `@bloret-crew/blora-agent-sdk/application-backend`
on your application server, for example:

```js
const backend = createApplicationBackend({
  origin: "https://app.example.com",
  dataDirectory: "/srv/private/blora-data",
  authenticate: async request => (await sessions.fromCookie(request))?.userId ?? null,
  agentOptions: async userId => ({
    profile: "web",
    provider: await modelConfigFor(userId),
  }),
});
// Delegate requests beneath /api/blora/ to backend.handle(req, res).
```

`sessions` and `modelConfigFor` are host application functions. Return a stable
tenant identity from a validated cookie (Secure, HttpOnly, SameSite); do not
accept an identity from the request body. The adapter requires the configured
`Origin` and `X-Blora-App-Request: 1` for POSTs, disallows foreign Origins, and
does not enable CORS. Use HTTPS and a trusted reverse proxy in production.

With `agentOptions`, the adapter uses one stdio child and private SQLite database
per principal. Provide request/connection quotas and a deployment-specific
isolation boundary. For `profile: "full"`, use a dedicated
absolute workspace and an OS sandbox or container per trust domain. The sidecar
alone does not isolate files, processes or environment variables; do not enable
full tools for mutually untrusted principals in a shared process environment.
Configure credentials and tools only on the server.

Approval defaults to deny. A browser's `allow: true` requires an affirmative
`authorizeApproval` result from the host after inspecting the server-side
request. Timeouts deny approval or dismiss input. Call `await backend.close()`
on shutdown to dismiss pending decisions and close each Agent. Use one backend
process per data directory.

### Host-provided Agent

Provide exactly one of `agentOptions` and `createAgent`. With `createAgent`,
the adapter calls the factory with the identity returned by `authenticate`
and reuses the resulting `ApplicationAgent` for that principal. For example,
the host can supply its own implementation with

```js
const backend = createApplicationBackend({
  origin: "https://app.example.com",
  dataDirectory: "/srv/private/blora-data",
  authenticate: async request => (await sessions.fromCookie(request))?.userId ?? null,
  createAgent: (userId, callbacks) => openAgentForUser(userId, callbacks),
});
```

`openAgentForUser` is a host application function, and the returned Agent must
isolate session creation, listing, and opening by principal. For a session
outside that principal's scope, reject `openSession` with `error.data.kind` set
to `session_not_found` or `not_found` to produce HTTP 404. The host manages the
injected Agent's provider, workspace, and storage. The adapter still keeps its
request ledger in `dataDirectory` and handles HTTP/SSE, idempotency, event
filtering, and browser decisions.

`ApplicationSession.events(afterSequence, { limit })` must return consecutive
canonical events in ascending order, after the exclusive cursor and up to the
requested limit. Keep a stable sequence within each session across reconnects.
The adapter forwards assistant text only for events with `visibility: "user"`.
`ApplicationRun.events()` must finish without a call to `wait()`. The adapter
drains the iterator before calling `wait()` for the terminal outcome. It maps
`completed` to browser `succeeded` and passes through `cancelled`. On loss of
the Agent connection before a terminal outcome, reject the iterator or `wait()`
so the adapter records `interrupted`.

`ApplicationRun.cancel()` must target its own run ID, including when a newer
run has started in the same session. Daemons advertising the
`runs.cancel_by_request` capability accept
`POST /api/sessions/:id/runs/:request_id/cancel`, which resolves the target from
the persisted request ledger under the run-admission lock. A terminal request
rejects with HTTP 409 and kind `run_not_active`; an unknown request rejects with
404 and kind `run_request_not_found`. Callers must not fall back to the legacy
`POST /api/sessions/:id/cancel`, which still cancels whichever run is active now.
When the capability is absent, run-scoped cancellation is unavailable.

A reference adapter is available from
`@bloret-crew/blora-agent-sdk/daemon-application-agent`. It wraps one connected
`DaemonAgent` per principal, pages canonical event history with contiguous
sequences, and maps a lost or `interrupted` daemon outcome to a rejected wait so
the application ledger records `interrupted` instead of replaying. It reports
status, RunId and last sequence in `wait()`, not final text or usage.

While a run is active the adapter polls the daemon's pending approvals and
input and forwards them to `onApproval`/`onQuestion`, resolving each decision on
the daemon. The same approval or question ID is delivered to the callback only
once, different decisions proceed concurrently, approvals whose `run_id` does
not match the current canonical run are ignored, and approvals without a RunId
(parent-session decisions) stay on the daemon's native API. Closing the adapter
stops polling and denies outstanding approvals.

Cancellation is cooperative. It does not guarantee that an already-started
provider request or external tool side effect is undone. Device pairing,
revocation, and TOTP/2FA are not part of this contract; do not describe the
loopback daemon or the SDK gateway as a safely exposed remote service.

Use the supplied `onApproval` and `onQuestion` callbacks for pending decisions
and include the session ID and run ID in each request. Only an explicit `true`
from `onApproval` allows the action. The injected Agent's `close()` must release
its resources and allow any outstanding run event iterators and waits to settle.

## HTTP contract

All paths are relative to the API prefix (`/api/blora` by default). POSTs use
JSON. Session creation accepts only `title`; run submission accepts a prompt and
request ID, not a provider, path, tool permission or model credential.

| Method and path | Result |
|---|---|
| `GET /sessions` | Session IDs and titles for this principal |
| `POST /sessions` | Creates a session, returns `{id}` |
| `GET /sessions/:id` | ID, transcript and last sequence (not raw projection) |
| `POST /sessions/:id/runs` | Accepts `{request_id,prompt}`; same ID and prompt reuse the original request |
| `GET /sessions/:id/runs/:request_id` | `running`, `succeeded`, `failed`, `cancelled` or `interrupted` |
| `POST /sessions/:id/runs/:request_id/cancel` | Requests cancellation only for this active request |
| `POST /sessions/:id/cancel` | Cancels the current session run; prefer the request-scoped endpoint |
| `GET /sessions/:id/events?after=N` | SSE `id` and JSON `data`, exclusive cursor, canonical sequence preserved; nonpublic payloads are omitted |
| `GET /sessions/:id/pending` | Pending input and approval IDs and display details |
| `POST /sessions/:id/pending/:id/approval` | `{allow:boolean}`, also checked against host policy |
| `POST /sessions/:id/pending/:id/input` | `{answer:string|null}` |
| `POST /sessions/:id/runs/:request_id/review` | `{reviewed:true}` after a human checks an interruption |

Keep the last consumed event sequence and reconnect with it, or use
`session.events({ reconnect: true, signal })`. The stream tails the entire
session; break on a relevant terminal event or abort it when the UI closes.
Use `run.wait()` for the terminal status even when the SSE stream disconnects.

Before starting a run, the adapter records its request and prompt digest. Upon
restart a still-running request is marked `interrupted`, not retried. Inspect
the session history and check any external side effects through trusted host
tools before acknowledging it. An acknowledgement allows a **new** request; it
does not replay the interrupted one. The reference ledger protects process
restarts, not concurrent writers or storage loss.
