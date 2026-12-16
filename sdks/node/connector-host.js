// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { DaemonError } from "./local.js";

export const CONNECTOR_PROTOCOL_VERSION = "1.0";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "interrupted"]);
function workspaceId(path) {
  return path ? `ws_${createHash("sha256").update(path).digest("hex").slice(0, 24)}` : undefined;
}

const WORKSPACE_METHODS = new Map([
  ["files.list", "files.read"], ["files.read", "files.read"], ["files.write", "files.write"],
  ["processes.list", "processes.read"], ["processes.output", "processes.read"], ["processes.kill", "processes.kill"],
]);
const ALLOWED_METHODS = new Set([
  ...WORKSPACE_METHODS.keys(),
  "events.history",
  "hello",
  "sessions.list",
  "sessions.create",
  "sessions.open",
  "runs.start",
  "runs.cancel",
  "runs.status",
  "pending.list",
  "approval.resolve",
  "input.answer",
  "events.subscribe",
  "events.unsubscribe",
  "ping",
  "pong",
]);

const DEFAULT_LIMITS = Object.freeze({
  maxPromptBytes: 256 * 1024,
  maxEventBatch: 200,
  heartbeatMs: 15_000,
  requestTimeoutMs: 30_000,
  pollMs: 250,
});

const MAX_EVENT_BATCH_CAP = 2000;
const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

class ProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ConnectorProtocolError";
    this.code = code;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function assertSafeId(value, field) {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value) || value === "." || value === "..") {
    throw new ProtocolError("invalid_request", `${field} must be a valid identifier`);
  }
  return value;
}

function assertOptionalString(value, field, maxBytes) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ProtocolError("invalid_request", `${field} must be a string`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new ProtocolError("invalid_request", `${field} exceeds maximum size of ${maxBytes} bytes`);
  }
  return value;
}

function assertRequiredString(value, field, maxBytes) {
  if (typeof value !== "string" || value.length === 0) {
    throw new ProtocolError("invalid_request", `${field} must be a non-empty string`);
  }
  if (Buffer.byteLength(value, "utf8") > maxBytes) {
    throw new ProtocolError("invalid_request", `${field} exceeds maximum size of ${maxBytes} bytes`);
  }
  return value;
}

function assertNonNegativeInt(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ProtocolError("invalid_request", `${field} must be a non-negative integer`);
  }
  return value;
}

function mapDaemonError(error, fallbackCode = "internal_error") {
  if (error instanceof ProtocolError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof DaemonError || error?.name === "DaemonError") {
    const kind = error.kind;
    if (kind === "unsupported_capability") {
      return { code: "unsupported_capability", message: error.message };
    }
    if (kind === "run_not_active") {
      return { code: "run_not_active", message: error.message };
    }
    if (kind === "request_conflict") {
      return { code: "request_conflict", message: error.message };
    }
    if (kind === "session_busy") {
      return { code: "session_busy", message: error.message };
    }
    if (error.status === 404) {
      if (kind === "request_not_found" || error.message.includes("request")) {
        return { code: "request_not_found", message: error.message };
      }
      if (kind === "approval_not_found") {
        return { code: "approval_expired", message: error.message };
      }
      return { code: "session_not_found", message: error.message };
    }
    if (error.status === 409) {
      if (error.message.includes("running") || error.message.includes("busy")) {
        return { code: "session_busy", message: error.message };
      }
      return { code: "run_not_active", message: error.message };
    }
    if (error.status === 429) {
      return { code: "rate_limited", message: error.message };
    }
  }
  return { code: fallbackCode, message: error?.message || "Unexpected connector error" };
}

function normalizeLimits(limits = {}) {
  if (!isPlainObject(limits) && limits !== undefined) {
    throw new TypeError("limits must be an object");
  }
  const merged = { ...DEFAULT_LIMITS, ...limits };
  if (!Number.isSafeInteger(merged.maxPromptBytes) || merged.maxPromptBytes < 1) {
    throw new TypeError("limits.maxPromptBytes must be a positive integer");
  }
  if (!Number.isSafeInteger(merged.maxEventBatch) || merged.maxEventBatch < 1 || merged.maxEventBatch > MAX_EVENT_BATCH_CAP) {
    throw new TypeError(`limits.maxEventBatch must be an integer between 1 and ${MAX_EVENT_BATCH_CAP}`);
  }
  if (!Number.isSafeInteger(merged.heartbeatMs) || merged.heartbeatMs < 0) {
    throw new TypeError("limits.heartbeatMs must be a non-negative integer");
  }
  if (!Number.isSafeInteger(merged.requestTimeoutMs) || merged.requestTimeoutMs < 1) {
    throw new TypeError("limits.requestTimeoutMs must be a positive integer");
  }
  if (!Number.isSafeInteger(merged.pollMs) || merged.pollMs < 1) {
    throw new TypeError("limits.pollMs must be a positive integer");
  }
  return Object.freeze(merged);
}

function normalizeConnectorInfo(connector) {
  if (!connector || typeof connector !== "object") {
    throw new TypeError("connector metadata { id, name, version } is required");
  }
  const id = assertSafeId(connector.id, "connector.id");
  const name = assertRequiredString(connector.name, "connector.name", 256);
  const version = assertRequiredString(connector.version ?? "0.0.0", "connector.version", 64);
  return Object.freeze({ id, name, version });
}

export class ConnectorHost {
  #daemon;
  #transport;
  #connector;
  #limits;
  #started = false;
  #closed = false;
  #closingPromise = null;
  #heartbeatTimer = null;
  #outboundPending = new Map();
  #runs = new Map(); // key: `${sessionId}\0${requestId}`
  #activeRunBySession = new Map(); // sessionId -> runEntry
  #sessionLocks = new Map(); // sessionId -> Promise
  #subscriptions = new Map(); // subscriptionId -> subEntry
  #pendingApprovals = new Map(); // key: `${sessionId}\0${approvalId}` -> entry
  #pendingInputs = new Map(); // key: `${sessionId}\0${inputRequestId}` -> entry
  #seenApprovals = new Set();
  #seenInputs = new Set();
  #unsubMessage = null;
  #unsubClose = null;

  constructor({ daemon, transport, connector, limits } = {}) {
    if (!daemon || typeof daemon.listSessions !== "function"
      || typeof daemon.createSession !== "function"
      || typeof daemon.openSession !== "function") {
      throw new TypeError("expected a connected DaemonAgent");
    }
    if (!transport || typeof transport.send !== "function"
      || typeof transport.onMessage !== "function"
      || typeof transport.onClose !== "function") {
      throw new TypeError("expected a transport with send, onMessage, onClose, close");
    }
    this.#daemon = daemon;
    this.#transport = transport;
    this.#connector = normalizeConnectorInfo(connector);
    this.#limits = normalizeLimits(limits);
  }

  get closed() {
    return this.#closed;
  }

  get capabilities() {
    const raw = Array.isArray(this.#daemon.capabilities) ? this.#daemon.capabilities : [];
    return Object.freeze([...raw]);
  }

  async start() {
    if (this.#closed) throw new Error("ConnectorHost is already closed");
    if (this.#started) return;
    this.#started = true;

    this.#unsubMessage = this.#transport.onMessage(message => {
      void this.#onMessage(message);
    });
    this.#unsubClose = this.#transport.onClose(() => {
      void this.#handleDisconnect();
    });

    this.#sendRequest("hello", {
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      connector: this.#connector,
      capabilities: this.capabilities,
      limits: {
        maxPromptBytes: this.#limits.maxPromptBytes,
        maxEventBatch: this.#limits.maxEventBatch,
        heartbeatMs: this.#limits.heartbeatMs,
        requestTimeoutMs: this.#limits.requestTimeoutMs,
      },
    }).catch(error => {
      if (!this.#closed) {
        this.#emitEvent("error", {
          code: error instanceof ProtocolError ? error.code : "handshake_failed",
          message: error?.message || "Connector handshake failed",
        });
      }
    });

    if (this.#limits.heartbeatMs > 0) {
      this.#heartbeatTimer = setInterval(() => {
        if (this.#closed) return;
        this.#sendRequest("ping", { ts: Date.now() }).catch(() => {
          if (!this.#closed) {
            this.#emitEvent("error", {
              code: "heartbeat_timeout",
              message: "Connector heartbeat timed out",
            });
            void this.close();
          }
        });
      }, this.#limits.heartbeatMs);
      this.#heartbeatTimer.unref?.();
    }
  }

  async close() {
    if (this.#closingPromise) return this.#closingPromise;
    this.#closingPromise = this.#shutdown(true);
    return this.#closingPromise;
  }

  async #handleDisconnect() {
    if (this.#closingPromise) return this.#closingPromise;
    this.#closingPromise = this.#shutdown(false);
    return this.#closingPromise;
  }

  async #shutdown(closeTransport) {
    this.#closed = true;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }

    for (const pending of this.#outboundPending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("ConnectorHost closed"));
    }
    this.#outboundPending.clear();

    for (const sub of this.#subscriptions.values()) {
      sub.controller.abort();
    }
    this.#subscriptions.clear();

    for (const run of this.#runs.values()) {
      run.controller.abort();
      if (!TERMINAL_STATUSES.has(run.status)) {
        run.status = "interrupted";
      }
    }
    this.#activeRunBySession.clear();

    const pendingApprovals = [...this.#pendingApprovals.values()].filter(item => !item.resolved);
    this.#pendingApprovals.clear();
    const pendingInputs = [...this.#pendingInputs.values()].filter(item => !item.resolved);
    this.#pendingInputs.clear();

    await Promise.allSettled([
      ...pendingApprovals.map(item => {
        item.resolved = true;
        return item.session.resolveApproval(item.id, false);
      }),
      ...pendingInputs.map(item => {
        item.resolved = true;
        return item.session.answerInput(item.id, null);
      }),
    ]);

    if (typeof this.#unsubMessage === "function") this.#unsubMessage();
    if (typeof this.#unsubClose === "function") this.#unsubClose();

    if (closeTransport && typeof this.#transport.close === "function") {
      try {
        await this.#transport.close();
      } catch {}
    }
  }

  #send(frame) {
    if (this.#closed) return;
    try {
      this.#transport.send(frame);
    } catch {}
  }

  #emitEvent(event, payload) {
    this.#send({ type: "event", event, payload });
  }

  #sendRequest(method, params) {
    const id = `req_${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#outboundPending.delete(id);
        reject(new ProtocolError("request_timeout", `Request ${method} timed out`));
      }, this.#limits.requestTimeoutMs);
      timer.unref?.();
      this.#outboundPending.set(id, { resolve, reject, timer });
      try {
        this.#transport.send({ type: "request", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#outboundPending.delete(id);
        reject(error);
      }
    });
  }

  async #onMessage(raw) {
    if (this.#closed) return;
    let message = raw;
    if (typeof message === "string") {
      try {
        message = JSON.parse(message);
      } catch {
        this.#emitEvent("error", { code: "invalid_request", message: "Invalid JSON frame" });
        return;
      }
    }
    if (!isPlainObject(message)) {
      this.#emitEvent("error", { code: "invalid_request", message: "Frame must be a JSON object" });
      return;
    }

    if (message.type === "response") {
      const id = typeof message.id === "string" ? message.id : null;
      const pending = id ? this.#outboundPending.get(id) : null;
      if (!pending) return;
      this.#outboundPending.delete(id);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message.result);
      } else {
        const err = message.error;
        pending.reject(new ProtocolError(
          typeof err?.code === "string" ? err.code : "request_failed",
          typeof err?.message === "string" ? err.message : "Remote request failed",
        ));
      }
      return;
    }

    if (message.type === "pong") return;

    if (message.type !== "request") {
      this.#emitEvent("error", { code: "invalid_request", message: "Unsupported frame type" });
      return;
    }

    const id = message.id;
    if (typeof id !== "string" || !SAFE_ID_RE.test(id)) {
      this.#emitEvent("error", { code: "invalid_request", message: "Invalid request id" });
      return;
    }

    try {
      const result = await this.#dispatchRequest(message.method, message.params);
      if (!this.#closed) {
        this.#send({ type: "response", id, ok: true, result });
      }
    } catch (error) {
      if (!this.#closed) {
        this.#send({
          type: "response",
          id,
          ok: false,
          error: mapDaemonError(error),
        });
      }
    }
  }

  async #dispatchRequest(method, rawParams) {
    if (typeof method !== "string" || !ALLOWED_METHODS.has(method)) {
      throw new ProtocolError("unsupported_capability", `Method ${String(method)} is not allowed`);
    }
    if (rawParams !== undefined && !isPlainObject(rawParams)) {
      throw new ProtocolError("invalid_request", "params must be a JSON object");
    }
    const params = rawParams ?? {};

    if (WORKSPACE_METHODS.has(method)) return this.#workspace(method, params);
    switch (method) {
      case "events.history": {
        const sessionId = assertSafeId(params.sessionId, "sessionId");
        const after = assertNonNegativeInt(params.after ?? 0, "after");
        const limit = Math.max(1, Math.min(2000, assertNonNegativeInt(params.limit ?? 200, "limit")));
        const session = await this.#openSession(sessionId);
        const page = await session.history({ after, limit });
        return { sessionId, events: page.events, nextAfter: page.next_after, hasMore: page.has_more,
          lastSequence: (await session.snapshot()).last_sequence };
      }
      case "hello":
        return {
          protocolVersion: CONNECTOR_PROTOCOL_VERSION,
          connector: this.#connector,
          capabilities: this.capabilities,
        };
      case "ping":
        return { pong: true, ts: Date.now() };
      case "pong":
        return { ok: true };
      case "sessions.list":
        return await this.#handleSessionsList();
      case "sessions.create":
        return await this.#handleSessionsCreate(params);
      case "sessions.open":
        return await this.#handleSessionsOpen(params);
      case "runs.start":
        return await this.#handleRunsStart(params);
      case "runs.cancel":
        return await this.#handleRunsCancel(params);
      case "runs.status":
        return await this.#handleRunsStatus(params);
      case "pending.list":
        return await this.#handlePendingList(params);
      case "approval.resolve":
        return await this.#handleApprovalResolve(params);
      case "input.answer":
        return await this.#handleInputAnswer(params);
      case "events.subscribe":
        return await this.#handleEventsSubscribe(params);
      case "events.unsubscribe":
        return this.#handleEventsUnsubscribe(params);
      default:
        throw new ProtocolError("unsupported_capability", `Method ${method} is not supported`);
    }
  }

  async #workspace(method, params) {
    if (!this.capabilities.includes(WORKSPACE_METHODS.get(method)) || !this.#daemon.connectorWorkspace) {
      throw new ProtocolError("unsupported_capability", "Workspace operation unavailable");
    }
    const args = { sessionId: assertSafeId(params.sessionId, "sessionId") };
    if (method.startsWith("files.")) {
      args.path = method === "files.list" ? assertOptionalString(params.path, "path", 4096) ?? ""
        : assertRequiredString(params.path, "path", 4096);
      if (method === "files.write") {
        if (typeof params.contents !== "string") throw new ProtocolError("invalid_request", "Missing contents");
        args.contents = assertOptionalString(params.contents, "contents", 2 * 1024 * 1024);
        args.expectedRevision = assertRequiredString(params.expectedRevision, "expectedRevision", 64);
      }
    } else if (method !== "processes.list") args.processId = assertSafeId(params.processId, "processId");
    let result;
    try {
      result = await this.#daemon.connectorWorkspace(method, args);
    } catch (error) {
      if (error.status === 400 && error.message.includes("session is running")) {
        throw new ProtocolError("session_busy", "Session is running");
      }
      if ([400, 403, 422].includes(error.status)) throw new ProtocolError("invalid_request", "Invalid workspace request");
      if (error.status === 404 && method.startsWith("processes.")) {
        throw new ProtocolError("process_not_found", "Process not found");
      }
      if (error.status === 409 && method === "files.write" && /changed since/.test(error.message)) {
        throw new ProtocolError("revision_conflict", "File changed since it was read");
      }
      throw error;
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024 - 1024) {
      throw new ProtocolError("invalid_request", "Result exceeds connector frame limit");
    }
    return result;
  }

  async #handleSessionsList() {
    const sessions = await this.#daemon.listSessions();
    return {
      sessions: (Array.isArray(sessions) ? sessions : []).map(s => ({
        sessionId: s.id,
        title: s.title ?? null,
        status: s.status ?? "idle",
        lastSequence: Number.isSafeInteger(s.last_sequence) ? s.last_sequence : 0,
        runStatus: s.run_status ?? null,
      })),
    };
  }

  async #handleSessionsCreate(params) {
    const title = assertOptionalString(params.title, "title", 256);
    const options = title !== undefined ? { title } : {};
    if (params.workspaceId !== undefined) {
      const id = assertSafeId(params.workspaceId, "workspaceId");
      const match = (await this.#daemon.listSessions()).find(s => workspaceId(s.workspace_path) === id);
      if (!match) throw new ProtocolError("invalid_request", "Unknown workspace");
      options.workspace = match.workspace_path;
    }
    if (params.mode !== undefined) {
      if (!["code", "work", "agent"].includes(params.mode)) throw new ProtocolError("invalid_request", "Invalid mode");
      options.mode = params.mode;
    }
    const session = await this.#daemon.createSession(options);
    const snapshot = await session.snapshot();
    return {
      sessionId: session.id,
      title: title ?? null,
      workspace: snapshot.workspace_path,
      workspaceId: workspaceId(snapshot.workspace_path),
      mode: snapshot.mode,
      lastSequence: 0,
    };
  }

  async #openSession(sessionId) {
    try {
      return await this.#daemon.openSession(sessionId);
    } catch (error) {
      if (error instanceof DaemonError && error.status === 404) {
        throw new ProtocolError("session_not_found", `Session ${sessionId} not found`);
      }
      throw error;
    }
  }

  async #handleSessionsOpen(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const session = await this.#openSession(sessionId);
    const snapshot = await session.snapshot();
    return {
      sessionId: session.id,
      title: snapshot?.title ?? null,
      workspaceId: workspaceId(snapshot?.workspace_path),
      workspace: snapshot?.workspace_path,
      mode: snapshot?.mode,
      status: snapshot?.status ?? "idle",
      lastSequence: Number.isSafeInteger(snapshot?.last_sequence) ? snapshot.last_sequence : 0,
      pendingInput: snapshot?.pending_input
        ? {
            inputRequestId: snapshot.pending_input.request_id,
            runId: snapshot.pending_input.run_id ?? null,
            question: snapshot.pending_input.question ?? "",
            options: Array.isArray(snapshot.pending_input.options) ? snapshot.pending_input.options : [],
          }
        : null,
    };
  }

  #withSessionLock(sessionId, fn) {
    const prev = this.#sessionLocks.get(sessionId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => {
      if (this.#sessionLocks.get(sessionId) === tail) {
        this.#sessionLocks.delete(sessionId);
      }
    }, () => {
      if (this.#sessionLocks.get(sessionId) === tail) {
        this.#sessionLocks.delete(sessionId);
      }
    });
    this.#sessionLocks.set(sessionId, tail);
    return next;
  }

  async #handleRunsStart(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const requestId = assertSafeId(params.requestId, "requestId");
    const prompt = assertRequiredString(params.prompt, "prompt", this.#limits.maxPromptBytes);
    if (params.options !== undefined) {
      if (!isPlainObject(params.options)) {
        throw new ProtocolError("invalid_request", "options must be an object");
      }
      const unsupported = Object.keys(params.options)[0];
      if (unsupported !== undefined) {
        throw new ProtocolError("invalid_request", `Unsupported run option: ${unsupported}`);
      }
    }

    return this.#withSessionLock(sessionId, async () => {
      const key = `${sessionId}\0${requestId}`;
      const existing = this.#runs.get(key);
      if (existing) {
        if (existing.prompt !== prompt) {
          throw new ProtocolError("request_conflict", "requestId already exists with a different prompt");
        }
        return {
          sessionId,
          requestId,
          runId: existing.runId,
          status: existing.status,
          lastSequence: existing.lastSequence,
        };
      }

      const active = this.#activeRunBySession.get(sessionId);
      if (active && !TERMINAL_STATUSES.has(active.status)) {
        throw new ProtocolError("session_busy", `Session ${sessionId} already has an active run`);
      }

      const session = await this.#openSession(sessionId);
      let daemonRun;
      try {
        daemonRun = await session.run(prompt, { requestId });
      } catch (error) {
        if (error instanceof DaemonError && error.status === 409) {
          if (error.kind === "request_conflict") {
            throw new ProtocolError("request_conflict", error.message);
          }
          throw new ProtocolError("session_busy", error.message);
        }
        throw error;
      }

      const snapshot = await session.snapshot().catch(() => null);
      const initialSeq = Number.isSafeInteger(snapshot?.last_sequence) ? snapshot.last_sequence : 0;
      const entry = {
        sessionId,
        requestId,
        prompt,
        session,
        daemonRun,
        runId: null,
        status: "running",
        lastSequence: initialSeq,
        controller: new AbortController(),
      };
      this.#runs.set(key, entry);
      this.#activeRunBySession.set(sessionId, entry);

      // Try an immediate status read to populate runId if already assigned
      try {
        const st = await daemonRun.status();
        if (st?.run_id) entry.runId = st.run_id;
        if (st?.status) entry.status = st.status;
      } catch {}

      this.#emitEvent("run.status", {
        sessionId,
        runId: entry.runId,
        requestId,
        status: entry.status,
        lastSequence: entry.lastSequence,
      });

      if (!TERMINAL_STATUSES.has(entry.status)) {
        void this.#monitorRun(entry);
      } else if (this.#activeRunBySession.get(sessionId) === entry) {
        this.#activeRunBySession.delete(sessionId);
      }

      return {
        sessionId,
        requestId,
        runId: entry.runId,
        status: entry.status,
        lastSequence: entry.lastSequence,
      };
    });
  }

  async #monitorRun(entry) {
    const { session, daemonRun, sessionId, requestId, controller } = entry;
    try {
      while (!controller.signal.aborted && !this.#closed) {
        let st;
        try {
          st = await daemonRun.status();
        } catch {
          return;
        }
        if (controller.signal.aborted || this.#closed) return;

        const prevStatus = entry.status;
        const prevRunId = entry.runId;
        if (st?.run_id) entry.runId = st.run_id;
        if (st?.status) entry.status = st.status;

        const snapshot = await session.snapshot().catch(() => null);
        if (Number.isSafeInteger(snapshot?.last_sequence)) {
          entry.lastSequence = snapshot.last_sequence;
        }

        if (entry.runId !== prevRunId || entry.status !== prevStatus) {
          this.#emitEvent("run.status", {
            sessionId,
            runId: entry.runId,
            requestId,
            status: entry.status,
            lastSequence: entry.lastSequence,
          });
        }

        if (TERMINAL_STATUSES.has(entry.status)) {
          return;
        }

        if (entry.runId !== null) {
          await this.#pollApprovalsAndInputs(entry, snapshot);
        }

        try {
          await delay(this.#limits.pollMs, undefined, { signal: controller.signal });
        } catch {
          return;
        }
      }
    } finally {
      if (this.#activeRunBySession.get(sessionId) === entry && TERMINAL_STATUSES.has(entry.status)) {
        this.#activeRunBySession.delete(sessionId);
      }
    }
  }

  async #pollApprovalsAndInputs(entry, snapshot) {
    const { session, sessionId, runId, controller } = entry;
    if (controller.signal.aborted || this.#closed || runId === null) return;

    try {
      const approvals = await session.pendingApprovals();
      for (const approval of Array.isArray(approvals) ? approvals : []) {
        if (controller.signal.aborted || this.#closed) return;
        if (approval?.status !== "pending" || approval.session_id !== sessionId) continue;
        // Ignore approvals without a run_id or belonging to another/older run
        if (approval.run_id === null || approval.run_id === undefined) continue;
        if (approval.run_id !== runId) continue;
        const seenKey = `${sessionId}\0${approval.id}`;
        if (this.#seenApprovals.has(seenKey)) continue;
        this.#seenApprovals.add(seenKey);
        this.#pendingApprovals.set(seenKey, {
          id: approval.id,
          sessionId,
          runId,
          capability: approval.capability ?? "",
          summary: approval.summary ?? "",
          session,
          resolved: false,
        });
        this.#emitEvent("approval.requested", {
          sessionId,
          runId,
          approvalId: approval.id,
          capability: approval.capability ?? "",
          summary: approval.summary ?? "",
        });
      }
    } catch {}

    try {
      const input = snapshot?.pending_input;
      if (input && typeof input.request_id === "string" && input.request_id.length > 0) {
        if (input.run_id !== null && input.run_id !== undefined && input.run_id !== runId) {
          return;
        }
        const seenKey = `${sessionId}\0${input.request_id}`;
        if (!this.#seenInputs.has(seenKey)) {
          this.#seenInputs.add(seenKey);
          this.#pendingInputs.set(seenKey, {
            id: input.request_id,
            sessionId,
            runId,
            question: typeof input.question === "string" ? input.question : "",
            options: Array.isArray(input.options) ? input.options : [],
            session,
            resolved: false,
          });
          this.#emitEvent("input.requested", {
            sessionId,
            runId,
            inputRequestId: input.request_id,
            question: typeof input.question === "string" ? input.question : "",
            options: Array.isArray(input.options) ? input.options : [],
          });
        }
      }
    } catch {}
  }

  async #handleRunsCancel(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const requestId = assertSafeId(params.requestId, "requestId");

    if (!this.capabilities.includes("runs.cancel_by_request")) {
      throw new ProtocolError(
        "unsupported_capability",
        "Daemon does not advertise runs.cancel_by_request",
      );
    }

    const session = await this.#openSession(sessionId);
    const daemonRun = session.runByRequestId(requestId);
    let current;
    try {
      current = await daemonRun.status();
    } catch (error) {
      if (error instanceof DaemonError && error.status === 404) {
        throw new ProtocolError("request_not_found", `Request ${requestId} not found`);
      }
      throw error;
    }

    if (TERMINAL_STATUSES.has(current?.status)) {
      throw new ProtocolError("run_not_active", `Request ${requestId} is already ${current.status}`);
    }

    let result;
    try {
      result = await daemonRun.cancel();
    } catch (error) {
      if (error instanceof DaemonError && error.status === 404) {
        throw new ProtocolError("request_not_found", `Request ${requestId} not found`);
      }
      if (error instanceof DaemonError && error.status === 409) {
        throw new ProtocolError("run_not_active", error.message);
      }
      throw error;
    }

    const ledgerEntry = this.#runs.get(`${sessionId}\0${requestId}`);
    if (ledgerEntry) {
      ledgerEntry.status = "cancelled";
      ledgerEntry.runId = result?.run_id ?? ledgerEntry.runId;
      ledgerEntry.controller.abort();
      if (this.#activeRunBySession.get(sessionId) === ledgerEntry) {
        this.#activeRunBySession.delete(sessionId);
      }
      this.#emitEvent("run.status", {
        sessionId,
        runId: ledgerEntry.runId,
        requestId,
        status: "cancelled",
        lastSequence: ledgerEntry.lastSequence,
      });
    }

    return {
      cancelled: true,
      sessionId,
      requestId,
      runId: result?.run_id ?? current?.run_id ?? null,
    };
  }

  async #handleRunsStatus(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const requestId = assertSafeId(params.requestId, "requestId");
    const session = await this.#openSession(sessionId);

    let st;
    try {
      st = await session.runByRequestId(requestId).status();
    } catch (error) {
      if (error instanceof DaemonError && error.status === 404) {
        throw new ProtocolError("request_not_found", `Request ${requestId} not found`);
      }
      throw error;
    }
    const snapshot = await session.snapshot().catch(() => null);
    const lastSequence = Number.isSafeInteger(snapshot?.last_sequence) ? snapshot.last_sequence : 0;

    return {
      sessionId,
      requestId,
      runId: st?.run_id ?? null,
      status: st?.status ?? "unknown",
      lastSequence,
    };
  }

  async #handlePendingList(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const runId = params.runId !== undefined ? assertSafeId(params.runId, "runId") : null;
    const session = await this.#openSession(sessionId);

    const [rawApprovals, snapshot] = await Promise.all([
      session.pendingApprovals().catch(() => []),
      session.snapshot().catch(() => null),
    ]);

    const approvals = [];
    for (const a of Array.isArray(rawApprovals) ? rawApprovals : []) {
      if (a?.status !== "pending" || a.session_id !== sessionId) continue;
      if (a.run_id === null || a.run_id === undefined) continue;
      if (runId !== null && a.run_id !== runId) continue;
      approvals.push({
        approvalId: a.id,
        sessionId,
        runId: a.run_id,
        capability: a.capability ?? "",
        summary: a.summary ?? "",
      });
    }

    const inputs = [];
    const input = snapshot?.pending_input;
    if (input && typeof input.request_id === "string" && input.request_id.length > 0) {
      if (runId === null || input.run_id === runId || input.run_id == null) {
        inputs.push({
          inputRequestId: input.request_id,
          sessionId,
          runId: input.run_id ?? null,
          question: typeof input.question === "string" ? input.question : "",
          options: Array.isArray(input.options) ? input.options : [],
        });
      }
    }

    return { approvals, inputs };
  }

  async #handleApprovalResolve(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const runId = assertSafeId(params.runId, "runId");
    const approvalId = assertSafeId(params.approvalId, "approvalId");
    if (typeof params.allow !== "boolean") {
      throw new ProtocolError("invalid_request", "allow must be a boolean");
    }

    const session = await this.#openSession(sessionId);
    const key = `${sessionId}\0${approvalId}`;
    const tracked = this.#pendingApprovals.get(key);

    if (tracked) {
      if (tracked.resolved || tracked.runId !== runId) {
        throw new ProtocolError("approval_expired", "Approval is no longer pending for this run");
      }
    } else {
      const approvals = await session.pendingApprovals().catch(() => []);
      const match = (Array.isArray(approvals) ? approvals : []).find(
        a => a?.id === approvalId && a?.status === "pending" && a?.session_id === sessionId && a?.run_id === runId,
      );
      if (!match) {
        throw new ProtocolError("approval_expired", "Approval is not pending or does not match runId");
      }
    }

    try {
      const res = await session.resolveApproval(approvalId, params.allow);
      if (tracked) {
        tracked.resolved = true;
        this.#pendingApprovals.delete(key);
      }
      return { resolved: res?.resolved ?? approvalId, allow: params.allow };
    } catch (error) {
      if (error instanceof DaemonError && (error.status === 404 || error.status === 409)) {
        if (tracked) {
          tracked.resolved = true;
          this.#pendingApprovals.delete(key);
        }
        throw new ProtocolError("approval_expired", error.message);
      }
      throw error;
    }
  }

  async #handleInputAnswer(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const runId = assertSafeId(params.runId, "runId");
    const inputRequestId = assertSafeId(params.inputRequestId, "inputRequestId");
    let answer = params.answer;
    if (answer !== null) {
      answer = assertOptionalString(answer, "answer", this.#limits.maxPromptBytes);
      if (answer === undefined) {
        throw new ProtocolError("invalid_request", "answer must be a string or null");
      }
    }

    const session = await this.#openSession(sessionId);
    const key = `${sessionId}\0${inputRequestId}`;
    const tracked = this.#pendingInputs.get(key);

    if (tracked) {
      if (tracked.resolved || tracked.runId !== runId) {
        throw new ProtocolError("approval_expired", "Input request is no longer pending for this run");
      }
    } else {
      const snapshot = await session.snapshot().catch(() => null);
      const input = snapshot?.pending_input;
      if (!input || input.request_id !== inputRequestId
        || (input.run_id != null && input.run_id !== runId)) {
        throw new ProtocolError("approval_expired", "Input request is not pending or does not match runId");
      }
    }

    try {
      await session.answerInput(inputRequestId, answer);
      if (tracked) {
        tracked.resolved = true;
        this.#pendingInputs.delete(key);
      }
      return { answered: true, inputRequestId };
    } catch (error) {
      if (error instanceof DaemonError && (error.status === 404 || error.status === 409)) {
        if (tracked) {
          tracked.resolved = true;
          this.#pendingInputs.delete(key);
        }
        throw new ProtocolError("approval_expired", error.message);
      }
      throw error;
    }
  }

  async #handleEventsSubscribe(params) {
    const sessionId = assertSafeId(params.sessionId, "sessionId");
    const runId = params.runId !== undefined ? assertSafeId(params.runId, "runId") : null;
    const after = assertNonNegativeInt(params.after ?? 0, "after");

    const session = await this.#openSession(sessionId);
    const subscriptionId = `sub_${randomUUID()}`;
    const sub = {
      id: subscriptionId,
      sessionId,
      runId,
      cursor: after,
      session,
      controller: new AbortController(),
    };
    this.#subscriptions.set(subscriptionId, sub);

    void this.#pumpSubscription(sub);

    return { subscriptionId, sessionId, runId, after };
  }

  #handleEventsUnsubscribe(params) {
    const subscriptionId = assertSafeId(params.subscriptionId, "subscriptionId");
    const sub = this.#subscriptions.get(subscriptionId);
    if (sub) {
      sub.controller.abort();
      this.#subscriptions.delete(subscriptionId);
    }
    return { unsubscribed: true, subscriptionId };
  }

  #findRequestIdForRun(sessionId, runId) {
    if (!runId) return null;
    for (const run of this.#runs.values()) {
      if (run.sessionId === sessionId && run.runId === runId) {
        return run.requestId;
      }
    }
    return null;
  }

  async #pumpSubscription(sub) {
    const { session, sessionId, runId, controller } = sub;
    const emitPageEvents = events => {
      for (const event of events) {
        if (controller.signal.aborted || this.#closed) return;
        const seq = event?.sequence;
        if (!Number.isSafeInteger(seq)) continue;
        if (seq <= sub.cursor) continue;
        if (seq !== sub.cursor + 1) {
          throw new ProtocolError("internal_error", `Non-contiguous event sequence ${seq} after ${sub.cursor}`);
        }
        sub.cursor = seq;
        const eventRunId = event.run_id ?? null;
        if (runId !== null && eventRunId !== runId) continue;
        this.#emitEvent("run.event", {
          sessionId,
          runId: eventRunId,
          requestId: this.#findRequestIdForRun(sessionId, eventRunId),
          sequence: seq,
          event,
        });
      }
    };

    try {
      // Backfill history from `after`
      let hasMore = true;
      while (hasMore && !controller.signal.aborted && !this.#closed) {
        const page = await session.history({ after: sub.cursor, limit: this.#limits.maxEventBatch });
        const events = Array.isArray(page?.events) ? page.events : [];
        emitPageEvents(events);
        hasMore = Boolean(page?.has_more) && events.length > 0;
      }

      // Tail live events
      while (!controller.signal.aborted && !this.#closed) {
        const page = await session.history({ after: sub.cursor, limit: this.#limits.maxEventBatch });
        const events = Array.isArray(page?.events) ? page.events : [];
        emitPageEvents(events);
        if (page?.has_more && events.length > 0) continue;
        try {
          await delay(this.#limits.pollMs, undefined, { signal: controller.signal });
        } catch {
          return;
        }
      }
    } catch (error) {
      if (!controller.signal.aborted && !this.#closed) {
        this.#emitEvent("error", {
          code: error instanceof ProtocolError ? error.code : "subscription_failed",
          message: error?.message || "Event subscription failed",
        });
      }
    } finally {
      this.#subscriptions.delete(sub.id);
    }
  }
}

export function createConnectorHost(options) {
  return new ConnectorHost(options);
}
