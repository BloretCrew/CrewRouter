# @bloret-crew/blora-agent-sdk

Node.js/TypeScript client for the Blora Agent stdio protocol, local daemon, and application backends.

## Install

```bash
npm install @bloret-crew/blora-agent-sdk@beta
```

`Agent.start()` runs a compatible `blora` over stdio from `binaryPath`,
`BLORA_BIN`, or `PATH`, in that order. The SDK does not bundle or download a
CLI: install `@bloret-crew/blora-agent` or provide your own compatible `blora`.
The release workflow publishes CLI binaries for Linux x64 (glibc 2.39+),
macOS x64/arm64, and Windows x64 as GitHub Release assets.

Use `openAgent()` only with an explicit `mode`: `managed` starts a private
stdio Agent, `local` attaches to an existing local daemon, `remote` connects to
a configured HTTPS gateway, and `embedded` starts the restricted worker.
These modes do not share session state or workspace, and there is no automatic
daemon discovery or fallback through `openAgent()`. Existing
`DaemonAgent.connect()` and `Agent.start()` APIs remain available.

## Browser client

Browser code imports only the browser-safe subpath. It connects to an
application-owned same-origin backend endpoint, not the local daemon API:

```js
import { BrowserAgent } from "@bloret-crew/blora-agent-sdk/browser";

const agent = BrowserAgent.connect({ baseUrl: "/api/blora" });
try {
  const session = await agent.createSession({ title: "Support chat" });
  const run = await session.run("Hello");
  for await (const event of session.events({ after: 0, reconnect: true })) {
    console.log(event);
    if (event.run_id && ["run.completed", "run.failed", "run.cancelled"].includes(event.type)) break;
  }
  console.log(await run.wait());
} finally {
  agent.close();
}
```

The Node-only `@bloret-crew/blora-agent-sdk/application-backend` export implements
the [application protocol](https://github.com/BloretCrew/Blora-Agent/blob/main/docs/protocols/browser-sdk.md)
over managed stdio. The host configures authentication, credentials, workspace
isolation, and tool authorization. Never pass daemon tokens or model keys to
browser code. The restricted SDK gateway is not a substitute for this backend.

## Attach to a local daemon

Requires Node.js 18.17 or newer and a daemon started separately, for example
`blora daemon start --background`. Use an explicit daemon home on Unix or pass
`{ mode: "local", endpoint, token }` with a numeric loopback address and
credentials supplied securely by the host. Discovery is not implemented on
Windows; explicit connection does not need discovery.

```js
import { randomUUID } from "node:crypto";
import { DaemonAgent } from "@bloret-crew/blora-agent-sdk";

const agent = await DaemonAgent.connect({ mode: "local", home: process.env.BLORA_HOME });
try {
  const session = await agent.createSession({ title: "Host integration" });
  const requestId = randomUUID();
  const run = await session.run("Say hello", { requestId });
  console.log(await run.wait());
} finally {
  agent.close();
}
```

The local bearer has broad authority, including daemon administration; keep it
inside a trusted backend, never in browser code, logs, or model context. Closing
this SDK connection does not stop the daemon or cancel runs.

Runs are addressed by the `request_id` used at submission. `DaemonRun.cancel()`
calls `POST /api/sessions/:id/runs/:request_id/cancel`, which cancels only that
request's run even after a newer run has started. It requires the daemon
capability `runs.cancel_by_request`; older daemons reject the call instead of
falling back to `cancelActiveRun()`. A finished request rejects with HTTP 409
and error kind `run_not_active`. `cancelActiveRun()` remains for legacy clients
and still targets whichever run is active now. Cancellation is cooperative: a
provider request or external tool side effect that already started is not
guaranteed to be undone.

## Daemon-backed application agent

`@bloret-crew/blora-agent-sdk/daemon-application-agent` adapts a connected
`DaemonAgent` to the structural Agent accepted by `createApplicationBackend`.
Construct one adapter per principal; the host decides which daemon connection
and credentials belong to that principal.

```js
import { createApplicationBackend } from "@bloret-crew/blora-agent-sdk/application-backend";
import { connectDaemonApplicationAgent } from "@bloret-crew/blora-agent-sdk/daemon-application-agent";

const agents = new Map();
const backend = createApplicationBackend({
  origin: "https://app.example.com",
  dataDirectory: "/srv/private/blora-data",
  authenticate: async request => (await sessions.fromCookie(request))?.userId ?? null,
  async createAgent(principal, callbacks) {
    if (!agents.has(principal)) {
      agents.set(principal, await connectDaemonApplicationAgent({
        mode: "local",
        endpoint: daemonEndpointFor(principal),
        token: daemonTokenFor(principal),
      }, callbacks));
    }
    return agents.get(principal);
  },
});
```

The adapter reads canonical event history in pages and maps a lost or
`interrupted` outcome to a rejected wait so the application ledger records
`interrupted`; it never replays a run. While a run is active it polls the
daemon's pending approvals and input and forwards them to
`onApproval`/`onQuestion`; the same approval or question ID is delivered once,
decisions are resolved on the daemon, and `close()` denies outstanding
approvals. Approvals without a run ID belong to a parent session and stay on
the daemon's native API. `ApplicationRun.wait()` reports status, RunId and last
sequence, not final text or usage. This reference adapter does not add device
pairing, revocation or TOTP/2FA.

## Managed stdio Agent

```js
import { Agent } from "@bloret-crew/blora-agent-sdk";

const agent = await Agent.start({
  binaryPath: process.env.BLORA_BIN,
  profile: "full",
  workspace: process.cwd(),
  persistence: { kind: "file", path: "./.blora-sdk.sqlite" },
  provider: {
    kind: "openai-compatible",
    baseUrl: "https://api.example.com/v1",
    apiKey: process.env.MODEL_KEY,
    model: "chat-model",
  },
  onApproval: async request => {
    console.log("Approval requested", request);
    return false;
  },
});
```

The local stdio process uses the full Rust runtime and stdio JSON-RPC protocol.
It is a child process, not an OS sandbox. Persistence and workspace are
explicit; setting persistence to `memory` loses sessions when the process exits.

## Remote gateway

Use a dedicated home and workspace for the gateway. Provision a dedicated
gateway user while the service is stopped, then start the SDK-only listener:

```sh
blora --home /srv/blora-sdk/state user add app-integration
BLORA_HOME=/srv/blora-sdk/state blora --home /srv/blora-sdk/state gateway --sdk-only --workspace /srv/blora-sdk/workspace --bind 127.0.0.1:8787
```

Terminate TLS in a trusted reverse proxy and forward only `/api/sdk/v1/`.
Restrict access to a private network or VPN; this is not a public or multi-tenant
deployment. The SDK verifies the server certificate and does not follow
redirects. Keep the dedicated `blt_` token in a secret manager.

## Restricted worker

`EmbeddedAgent.start({ mode: "embedded", model, provider })` uses the packaged
Linux x64/arm64 worker. This is a bounded Agent loop, not the full harness: it
has no host filesystem, shell, network, SQLite, or durable sessions by default.
Use it only when that restricted capability set is intentional.

## Single completion for host-owned loops

Use `completion()` when the host already owns conversation state, tool dispatch,
approvals, and billing. It makes one provider request and returns tool calls to
the host without executing them:

```js
const result = await agent.completion({
  model: "chat-1",
  messages: [{ role: "user", content: "List available models" }],
  tools: [{
    name: "list_models",
    description: "List models visible to this account",
    parameters: { type: "object", properties: {} },
  }],
});

for (const event of result.events) {
  if (event.type === "text_delta") process.stdout.write(event.text);
}
const { tool_calls, input_tokens, output_tokens } = result.completion;
// The host decides whether and how to dispatch tool_calls.
```

This stdio method uses the provider configured at `Agent.start()` and returns
its event trace after completion; it does not provide live stream notifications,
per-request provider credentials, session persistence, or cancellation. Rust
hosts can use the `ModelClient` facade with a custom `Provider` for dynamic
per-request routing and credentials.

## Local Connector Host

`@bloret-crew/blora-agent-sdk/connector-host` bridges a connected local
`DaemonAgent` over an outbound JSON transport (such as the bundled
`blora-connector` CLI's `wss://` transport) to a remote relay like CrewRouter:

```js
import { DaemonAgent } from "@bloret-crew/blora-agent-sdk";
import { createConnectorHost } from "@bloret-crew/blora-agent-sdk/connector-host";

const daemon = await DaemonAgent.connect({ mode: "local", home: process.env.BLORA_HOME });
const host = createConnectorHost({
  daemon,
  transport, // { send, onMessage, onClose, close }
  connector: { id: "conn_1", name: "workstation", version: "27.0.0-beta.5" },
  limits: { maxPromptBytes: 262144, maxEventBatch: 200, heartbeatMs: 15000, requestTimeoutMs: 30000 },
});
await host.start();
```

### Connector CLI

For end-user installation, install `@bloret-crew/blora-agent` and use `blora connect`:

```bash
npm install -g @bloret-crew/blora-agent
blora daemon start --background
blora connect pair --server https://crew.example.com --code <PAIRING_CODE> --name my-workstation
blora connect start --background
```

`blora connect status`, `doctor`, `stop`, and `logout` manage the saved pairing in
`~/.config/blora/connector.json` (mode `0600`) and background process.
`blora-connector` is retained as a compatibility alias. The standalone
`@bloret-crew/blora-connector` package is deprecated.

See [docs/protocols/connector.md](https://github.com/BloretCrew/Blora-Agent/blob/main/docs/protocols/connector.md)
for the wire protocol. The connector host never exposes the local Daemon token
or model API keys, enforces strict method whitelisting and parameter bounds,
binds approvals to `run_id`, and denies all pending approvals on disconnect or
close.

## License

GPL-3.0-or-later. See the repository `LICENSE`.
