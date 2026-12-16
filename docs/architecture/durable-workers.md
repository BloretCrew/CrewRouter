<!-- SPDX-License-Identifier: GPL-3.0-or-later -->

# Durable worker protocol decision

## Status

Proposed boundary. Durable workers are not implemented by this document.

## Context

Subagents currently run as daemon-owned background tasks. Their Agent records, session events, team dispatches, and inbox messages are durable, while the executing future is process-local. Startup reconciliation can mark an interrupted worker, but it does not resume arbitrary model or tool execution. Resuming may repeat a tool side effect after a crash.

Team task dispatch and Agent admission already have transactional compare-and-set operations. Follow-up runs use an owner-session-scoped request key and input digest. Reservation, the follow-up task ledger row, Agent admission, and the `subagent.resumed` plus `agent.follow_up_task_created` events commit in one storage transaction. Repeating the same request key and input returns the recorded task and run IDs. Reusing the key for another Agent or input fails. The admitted worker still executes in a process-local future, leaving a lifecycle boundary between durable admission and worker launch. Startup reconciliation records completed, failed, cancelled, or interrupted task state from the child run's canonical terminal event. It does not relaunch an interrupted worker.

## Decision

Do not make Agent execution automatically resume across daemon restarts until a durable worker protocol is designed and reviewed. Existing restart recovery may report a worker as interrupted and allow an explicit user or orchestrator retry.

Before implementing durable workers, define all of the following together:

- a durable task identity, request idempotency key, input digest, and immutable run/session/Agent references
- transactional task creation and admission, including behavior when a response is lost or a process exits between reservation and launch
- at-least-once execution semantics and an explicit way for tools with external side effects to accept idempotency keys or report non-replayable outcomes
- lease ownership, heartbeat, cancellation, shutdown, upgrade, and stale-lease recovery behavior
- task state transitions and canonical events, with projections rebuildable from those events or a documented transaction boundary
- retry limits, terminal result storage, and owner-scoped activity queries

An idempotency key reused with a different input digest must fail. Replaying a completed request must return its stored result. Replaying a request whose worker is still active must return the existing task and must not start another worker.

## Consequences

The current follow-up endpoint provides request-key idempotency and a durable admission/terminal ledger for a bounded run in an existing Agent transcript. The ledger does not make execution durable. A crash after admission may leave a task that startup reconciliation marks interrupted, and retry requires a new explicit request key. Daemon restart recovery does not re-execute arbitrary model or tool work. A future durable worker implementation may warrant a separate orchestration crate after the protocol and storage boundaries are stable.
