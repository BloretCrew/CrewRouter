// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

// Reference adapter that exposes a connected DaemonAgent as the structural
// Agent interface accepted by createApplicationBackend({ createAgent }).

import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DaemonAgent, DaemonError } from "./local.js";

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
const MAX_LIMIT = 2000;

function adapterFailure(message, kind, cause) {
  const error = new Error(message, { cause });
  error.name = "DaemonApplicationAgentError";
  error.kind = kind;
  return error;
}

// The application protocol expects the stdio transcript shape, not the
// daemon's display-oriented TranscriptJson items.
function transcriptView(items) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (item?.kind === "user") out.push({ User: { text: String(item.text ?? "") } });
    else if (item?.kind === "assistant") out.push({ Assistant: { text: String(item.text ?? "") } });
  }
  return out;
}

export class DaemonApplicationAgent {
  #daemon;
  #pollMs;
  #runTimeoutMs;
  #closed = false;
  #controllers = new Set();
  #inflight = new Map();

  /**
   * @param daemon Connected DaemonAgent. Build one per principal; identity
   *   must come from the host, never from a request body.
   * @param callbacks onApproval/onQuestion are bridged to the daemon for the
   *   lifetime of each run. Approvals whose run_id is null (parent-session
   *   decisions) stay on the daemon's native API and are skipped here.
   */
  constructor(daemon, callbacks = {}, options = {}) {
    if (!daemon || typeof daemon.listSessions !== "function"
      || typeof daemon.openSession !== "function" || typeof daemon.close !== "function") {
      throw new TypeError("expected a connected DaemonAgent");
    }
    this.#daemon = daemon;
    this.callbacks = callbacks;
    this.#pollMs = options.pollMs ?? 250;
    this.#runTimeoutMs = options.runTimeoutMs ?? 86_400_000;
  }

  static async connect(options, callbacks, adapterOptions) {
    return new DaemonApplicationAgent(await DaemonAgent.connect(options), callbacks, adapterOptions);
  }

  get capabilities() { return this.#daemon.capabilities; }

  async listSessions() {
    return (await this.#daemon.listSessions())
      .map(({ id, title }) => ({ sessionId: id, title: title ?? null }));
  }

  async createSession(options = {}) {
    return this.#session(await this.#daemon.createSession({ title: options.title }));
  }

  async openSession(id) {
    try {
      return this.#session(await this.#daemon.openSession(id));
    } catch (error) {
      if (error instanceof DaemonError && error.status === 404) {
        error.data = { kind: "session_not_found" };
      }
      throw error;
    }
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const controller of this.#controllers) controller.abort();
    this.#controllers.clear();
    const pending = [...this.#inflight.values()].filter(item => !item.resolved);
    this.#inflight.clear();
    await Promise.allSettled(pending.map(item => {
      item.resolved = true;
      return item.kind === "approval"
        ? item.session.resolveApproval(item.id, false)
        : item.session.answerInput(item.id, null);
    }));
    this.#daemon.close();
  }

  #session(session) {
    /* eslint-disable-next-line @typescript-eslint/no-this-alias */
    const agent = this;
    return Object.freeze({
      id: session.id,
      async project() {
        const snapshot = await session.snapshot();
        return {
          last_sequence: Number.isSafeInteger(snapshot?.last_sequence) ? snapshot.last_sequence : 0,
          transcript: transcriptView(snapshot?.transcript),
        };
      },
      events: (afterSequence, { limit = 100 } = {}) => agent.#historyPage(session, afterSequence, limit),
      async run(prompt) {
        const requestId = randomUUID();
        const run = await session.run(prompt, { requestId });
        return agent.#run(session, run, requestId);
      },
    });
  }

  async #historyPage(session, afterSequence, limit) {
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw adapterFailure("event cursor must be a non-negative integer", "invalid_cursor");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      throw adapterFailure("event limit must be between 1 and 2000", "invalid_limit");
    }
    const page = await session.history({ after: afterSequence, limit });
    if (!Array.isArray(page?.events)) {
      throw adapterFailure("invalid daemon event history page", "invalid_history_page");
    }
    let expected = afterSequence;
    for (const event of page.events) {
      if (event?.sequence !== expected + 1) {
        throw adapterFailure("daemon event history is not contiguous", "non_contiguous_events");
      }
      expected = event.sequence;
    }
    return page.events;
  }

  #run(session, run, requestId) {
    /* eslint-disable-next-line @typescript-eslint/no-this-alias */
    const agent = this;
    const controller = new AbortController();
    this.#controllers.add(controller);
    if (typeof this.callbacks?.onApproval === "function"
      || typeof this.callbacks?.onQuestion === "function") {
      void this.#decisionLoop(session, run, requestId, controller);
    }
    return Object.freeze({
      id: requestId,
      async *events() {
        let cursor = 0;
        let runId = null;
        try {
          for (;;) {
            const status = await run.status();
            runId ??= status.run_id ?? null;
            for (const event of await agent.#historyPage(session, cursor, 100)) {
              cursor = event.sequence;
              if (runId !== null && event.run_id === runId) yield event;
            }
            // Emitting nothing for an unbound RunId is deliberate: a canonical
            // run ID is only trustworthy once the daemon has persisted it.
            if (TERMINAL.has(status.status)) return;
            await delay(agent.#pollMs);
          }
        } finally {
          controller.abort();
        }
      },
      async wait() {
        try {
          let status;
          try {
            status = await run.wait({ timeoutMs: agent.#runTimeoutMs });
          } catch (error) {
            throw adapterFailure("daemon run outcome is unknown", "interrupted", error);
          }
          if (status.status === "interrupted") {
            throw adapterFailure("daemon run outcome is unknown (interrupted)", "interrupted");
          }
          return {
            runId: status.run_id ?? requestId,
            status: status.status === "succeeded" ? "completed" : status.status,
            finalText: "",
            lastSequence: await agent.#lastSequence(session),
            usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
          };
        } finally {
          controller.abort();
        }
      },
      async cancel() {
        try {
          return await run.cancel();
        } finally {
          controller.abort();
        }
      },
    });
  }

  async #decisionLoop(session, run, requestId, controller) {
    const seenApprovals = new Set();
    const seenQuestions = new Set();
    try {
      while (!controller.signal.aborted && !this.#closed) {
        let status;
        try {
          status = await run.status();
        } catch {
          return;
        }
        if (TERMINAL.has(status.status)) return;
        const canonicalRunId = status.run_id ?? null;
        if (typeof this.callbacks.onApproval === "function") {
          try {
            const approvals = await session.pendingApprovals();
            for (const approval of Array.isArray(approvals) ? approvals : []) {
              if (controller.signal.aborted || this.#closed) return;
              if (approval?.status !== "pending" || approval.session_id !== session.id) continue;
              // A null run ID is a parent-session decision; leave it native.
              if (approval.run_id === null || approval.run_id === undefined) continue;
              // Never attribute an old run's approval to the current run.
              if (canonicalRunId === null || approval.run_id !== canonicalRunId) continue;
              if (seenApprovals.has(approval.id)) continue;
              seenApprovals.add(approval.id);
              void this.#handleApproval(session, approval, requestId);
            }
          } catch {}
        }
        if (typeof this.callbacks.onQuestion === "function") {
          try {
            const snapshot = await session.snapshot();
            const input = snapshot?.pending_input;
            if (input && typeof input.request_id === "string"
              && !seenQuestions.has(input.request_id)) {
              if (input.run_id == null
                || (canonicalRunId !== null && input.run_id === canonicalRunId)) {
                seenQuestions.add(input.request_id);
                void this.#handleQuestion(session, run, input, requestId);
              }
            }
          } catch {}
        }
        try {
          await delay(this.#pollMs, undefined, { signal: controller.signal });
        } catch {
          return;
        }
      }
    } finally {
      this.#controllers.delete(controller);
    }
  }

  async #handleApproval(session, approval, runId) {
    const key = `${session.id}\u0000approval\u0000${approval.id}`;
    const entry = { session, kind: "approval", id: approval.id, resolved: false };
    this.#inflight.set(key, entry);
    let allow = false;
    try {
      if (!this.#closed) {
        allow = (await this.callbacks.onApproval({
          sessionId: session.id,
          runId,
          approvalId: approval.id,
          capability: approval.capability,
        })) === true;
      }
    } catch {
      allow = false;
    }
    if (this.#closed) allow = false;
    if (entry.resolved) return;
    entry.resolved = true;
    this.#inflight.delete(key);
    try {
      await session.resolveApproval(approval.id, allow);
    } catch {
      // A 409 means the run already ended; never retry or escalate.
    }
  }

  async #handleQuestion(session, run, input, runId) {
    const key = `${session.id}\u0000question\u0000${input.request_id}`;
    const entry = { session, kind: "question", id: input.request_id, resolved: false };
    this.#inflight.set(key, entry);
    let answer = null;
    try {
      if (!this.#closed) {
        const status = await run.status();
        if (TERMINAL.has(status.status)) return;
        const result = await this.callbacks.onQuestion({
          sessionId: session.id,
          runId,
          requestId: input.request_id,
          question: typeof input.question === "string" ? input.question : "",
          options: Array.isArray(input.options) ? input.options : [],
          questions: Array.isArray(input.questions) ? input.questions : [],
        });
        answer = typeof result === "string" ? result : null;
      }
    } catch {
      answer = null;
    } finally {
      this.#inflight.delete(key);
    }
    if (this.#closed) answer = null;
    if (entry.resolved) return;
    entry.resolved = true;
    try {
      await session.answerInput(input.request_id, answer);
    } catch {
      // A 409 means the run already ended; never retry or escalate.
    }
  }

  async #lastSequence(session) {
    try {
      const snapshot = await session.snapshot();
      return Number.isSafeInteger(snapshot?.last_sequence) ? snapshot.last_sequence : 0;
    } catch {
      return 0;
    }
  }
}

export function createDaemonApplicationAgent(daemon, callbacks, options) {
  return new DaemonApplicationAgent(daemon, callbacks, options);
}

export async function connectDaemonApplicationAgent(options, callbacks, adapterOptions) {
  return DaemonApplicationAgent.connect(options, callbacks, adapterOptions);
}