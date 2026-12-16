# ADR-005: Local daemon and terminal clients

## Status

Proposed — implementation in progress.

## Context

The full terminal UI currently owns a concrete in-process `Runtime`. Closing that process therefore closes its Agent loop. The local HTTP server owns Runtime, persists canonical events in SQLite, and publishes SSE updates. A limited daemon session viewer now consumes SSE with cursor-based reconnect and bounded canonical-history recovery, and uses client leases; the complete interactive TUI operation surface is not yet an HTTP client.

## Decision

Use one local Rust service process as the owner of Runtime and session execution. TUI/Web/CLI processes connect to it; they do not run competing copies of a session. Session event log and projection remain canonical state. Client presence is transient and expires through a lease, so abrupt terminal death does not cancel work.

The server offers asynchronous run submission plus the existing synchronous endpoint. A session lease is created per client, renewed by heartbeat, and explicitly released on normal disconnect. The `clients/:id/exit` operation atomically decides whether a stopping client is last and only cancels work if no other lease remains; an exit-cancel choice retains/renews the lease. Abrupt disconnect defaults to leaving work alone. SSE accepts a sequence cursor, replays canonical history before buffered live events, deduplicates by sequence and uses latest-sequence fallback to signal a tail gap. The limited viewer consumes the SSE stream through a bounded queue, reconnects from the last delivered cursor, and recovers missed events from paginated canonical history.

## Security and scope

Initial implementation is single-user and loopback-only; daemon `start/status/stop` and a private discovery/control token exist, with foreground and explicit Unix `--background` start modes; stop waits until the discovery endpoint is unreachable and the home lock can be acquired. Daemon home/control files use current-user-only permissions (Unix mode or Windows SID-protected DACL); Windows ACL code is implemented but awaits runner validation, Windows background start remains unsupported, and macOS lifecycle remains runner-gated. This does not imply a public or multi-host service. The bearer token is readable by the owning user and loopback is not a process-authentication boundary: any same-user process that can read `daemon.control` can call ordinary daemon APIs. Do not describe this token as isolating same-user processes, and do not bind the daemon to a non-loopback address until a separate device-identity and remote-authentication design is implemented and tested. Remote pairing, device revocation, HTTPS policy, TOTP, rate limiting, recovery, Origin/CSRF protections and explicit plaintext warnings remain out of scope and are blockers for remote exposure. HTTP endpoint additions alone do not make the complete TUI remotely attachable: default `blora` attaches a limited viewer when a daemon exists, while the full TUI still directly calls many Runtime APIs and requires staged migration. Ordinary current-version CLI Runtime opens hold a shared owner lock; daemon holds it exclusively. This does not constrain older binaries or external programs opening SQLite directly.

## Consequences

- The main interactive entry now starts or discovers the local daemon; `daemon attach` retains the limited viewer. Explicit local TUI is deprecated and still refuses a daemon-owned home. Legacy Web is separate pending a scoped browser bootstrap and browser acceptance.
- Discovery is published under the exclusive owner lock after migration and recovery. New records carry an instance ID checked against unauthenticated health before the native client uses the private token; old instance-less v1 records remain compatible. PID is diagnostic only.
- Multiple clients can observe one Runtime and its sequence-ordered canonical event stream.
- Connection registrations are leases, not canonical session events.
- Startup repairs a leftover `running` request from a committed terminal event only when the ledger already identifies that session and canonical RunId; other unfinished entries become `interrupted` and are never replayed. Provider/tool side effects still require a separate recovery decision.
- TUI transport conversion is incremental and must not claim full support until all required operations are available through the client API.

See the [local API ownership ledger](../protocols/local-api.md#daemon-所有权与迁移台账) and [event replay contract](../protocols/event-stream.md) for supported paths and pending release gates.
