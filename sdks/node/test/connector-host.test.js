// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createConnectorHost } from "../connector-host.js";
import { DaemonError } from "../local.js";

function createFakeTransport() {
  const messageHandlers = new Set();
  const closeHandlers = new Set();
  const sent = [];
  let closed = false;

  return {
    sent,
    get closed() { return closed; },
    send(msg) {
      if (closed) throw new Error("transport closed");
      sent.push(msg);
    },
    onMessage(fn) {
      messageHandlers.add(fn);
      return () => messageHandlers.delete(fn);
    },
    onClose(fn) {
      closeHandlers.add(fn);
      return () => closeHandlers.delete(fn);
    },
    close() {
      if (closed) return;
      closed = true;
      for (const fn of closeHandlers) fn({ code: 1000 });
    },
    receive(msg) {
      for (const fn of messageHandlers) fn(msg);
    },
    disconnect(reason = { code: 1006 }) {
      if (closed) return;
      closed = true;
      for (const fn of closeHandlers) fn(reason);
    },
    async rpc(id, method, params = {}) {
      this.receive({ type: "request", id, method, params });
      for (let i = 0; i < 200; i++) {
        const hit = sent.find(m => m.type === "response" && m.id === id);
        if (hit) return hit;
        await delay(5);
      }
      throw new Error(`Timed out waiting for response to ${method} (${id})`);
    },
  };
}

function createMockDaemon({ cancelCapability = true } = {}) {
  const sessions = new Map();
  const audit = {
    starts: [],
    cancels: [],
    resolvedApprovals: [],
    answeredInputs: [],
  };
  let sesSeq = 0;
  let runSeq = 0;

  function makeSessionObj(s) {
    return {
      id: s.id,
      async snapshot() {
        return {
          id: s.id,
          title: s.title,
          status: s.runs.some(r => r.status === "running") ? "running" : "idle",
          last_sequence: s.events.length,
          transcript: [],
          pending_input: s.pendingInput,
        };
      },
      async run(prompt, { requestId }) {
        const existing = s.runs.find(r => r.requestId === requestId);
        if (existing) {
          if (existing.prompt !== prompt) {
            throw new DaemonError("request_conflict", 409, undefined, "request_conflict");
          }
          return makeRunObj(s, existing);
        }
        if (s.runs.some(r => r.status === "running")) {
          throw new DaemonError("session is running", 409, undefined, "session_busy");
        }
        const run = {
          requestId,
          prompt,
          runId: `run_${++runSeq}`,
          status: "running",
        };
        s.runs.push(run);
        audit.starts.push({ sessionId: s.id, requestId, runId: run.runId, prompt });
        return makeRunObj(s, run);
      },
      runByRequestId(requestId) {
        const run = s.runs.find(r => r.requestId === requestId) ?? null;
        return makeRunObj(s, run, requestId);
      },
      async history({ after = 0, limit = 100 } = {}) {
        const slice = s.events.filter(e => e.sequence > after).slice(0, limit);
        const last = slice.length > 0 ? slice[slice.length - 1].sequence : after;
        return {
          events: slice,
          after,
          next_after: last,
          has_more: s.events.some(e => e.sequence > last),
        };
      },
      async pendingApprovals() {
        return s.approvals.map(a => ({ ...a }));
      },
      async resolveApproval(approvalId, allow) {
        const a = s.approvals.find(x => x.id === approvalId);
        if (!a) throw new DaemonError("approval not found", 404, undefined, "approval_not_found");
        if (a.status !== "pending") throw new DaemonError("already resolved", 409, undefined, "run_not_active");
        a.status = allow ? "allowed" : "denied";
        audit.resolvedApprovals.push({ sessionId: s.id, approvalId, allow });
        return { resolved: approvalId, allow };
      },
      async answerInput(inputRequestId, answer) {
        if (!s.pendingInput || s.pendingInput.request_id !== inputRequestId) {
          throw new DaemonError("input not found", 404, undefined, "request_not_found");
        }
        s.pendingInput = null;
        audit.answeredInputs.push({ sessionId: s.id, inputRequestId, answer });
        return { answered: true };
      },
    };
  }

  function makeRunObj(s, run, fallbackReqId) {
    return {
      requestId: run?.requestId ?? fallbackReqId,
      async status() {
        if (!run) throw new DaemonError("request not found", 404, undefined, "request_not_found");
        return {
          session_id: s.id,
          request_id: run.requestId,
          run_id: run.runId,
          status: run.status,
        };
      },
      async cancel() {
        if (!run) throw new DaemonError("request not found", 404, undefined, "request_not_found");
        if (run.status !== "running") {
          throw new DaemonError("run_not_active", 409, undefined, "run_not_active");
        }
        run.status = "cancelled";
        audit.cancels.push({ sessionId: s.id, requestId: run.requestId, runId: run.runId });
        return {
          cancelled: true,
          session_id: s.id,
          request_id: run.requestId,
          run_id: run.runId,
        };
      },
    };
  }

  return {
    audit,
    sessions,
    capabilities: [
      "sessions.read",
      "sessions.create",
      "runs.status",
      "events.history",
      ...(cancelCapability ? ["runs.cancel_by_request"] : []),
    ],
    async listSessions() {
      return [...sessions.values()].map(s => ({
        id: s.id,
        title: s.title,
        status: s.runs.some(r => r.status === "running") ? "running" : "idle",
        last_sequence: s.events.length,
        run_status: s.runs.at(-1)?.status ?? null,
      }));
    },
    async createSession({ title } = {}) {
      const s = {
        id: `ses_${++sesSeq}`,
        title: title ?? null,
        runs: [],
        events: [],
        approvals: [],
        pendingInput: null,
      };
      sessions.set(s.id, s);
      return makeSessionObj(s);
    },
    async openSession(id) {
      const s = sessions.get(id);
      if (!s) throw new DaemonError("session not found", 404);
      return makeSessionObj(s);
    },
    pushEvent(sessionId, runId, type, payload = {}) {
      const s = sessions.get(sessionId);
      const ev = {
        event_id: `${sessionId}-${s.events.length + 1}`,
        schema_version: 1,
        session_id: sessionId,
        run_id: runId,
        sequence: s.events.length + 1,
        type,
        visibility: "public",
        payload,
      };
      s.events.push(ev);
      return ev;
    },
    close() {},
  };
}

test("hello handshake, idempotent runs.start, request_conflict, and session_busy", async t => {
  const daemon = createMockDaemon();
  const transport = createFakeTransport();
  const host = createConnectorHost({
    daemon,
    transport,
    connector: { id: "conn_1", name: "dev-box", version: "27.0.0-beta.5" },
    limits: { heartbeatMs: 0, pollMs: 10 },
  });
  t.after(() => host.close());

  await host.start();
  const hello = transport.sent.find(m => m.type === "request" && m.method === "hello");
  assert.ok(hello);
  assert.equal(hello.params.protocolVersion, "1.0");
  assert.equal(hello.params.connector.id, "conn_1");
  transport.receive({ type: "response", id: hello.id, ok: true, result: { protocolVersion: "1.0" } });

  const created = await transport.rpc("r1", "sessions.create", { title: "Demo" });
  assert.equal(created.ok, true);
  const sessionId = created.result.sessionId;

  const start1 = await transport.rpc("r2", "runs.start", {
    sessionId,
    requestId: "req_a",
    prompt: "hello",
  });
  assert.equal(start1.ok, true);
  assert.equal(start1.result.status, "running");

  // Duplicate requestId + same prompt -> idempotent, only 1 run started
  const startDup = await transport.rpc("r3", "runs.start", {
    sessionId,
    requestId: "req_a",
    prompt: "hello",
  });
  assert.equal(startDup.ok, true);
  assert.equal(startDup.result.runId, start1.result.runId);
  assert.equal(daemon.audit.starts.length, 1);

  // Duplicate requestId + different prompt -> request_conflict
  const conflict = await transport.rpc("r4", "runs.start", {
    sessionId,
    requestId: "req_a",
    prompt: "different prompt",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, "request_conflict");

  // Concurrent different requestId on busy session -> session_busy
  const busy = await transport.rpc("r5", "runs.start", {
    sessionId,
    requestId: "req_b",
    prompt: "another",
  });
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, "session_busy");
});

test("runs.cancel is request-scoped, rejects terminal with run_not_active, and old cancel does not affect new run", async t => {
  const daemon = createMockDaemon();
  const transport = createFakeTransport();
  const host = createConnectorHost({
    daemon,
    transport,
    connector: { id: "conn_1", name: "dev-box" },
    limits: { heartbeatMs: 0, pollMs: 10 },
  });
  t.after(() => host.close());
  await host.start();

  const { result: { sessionId } } = await transport.rpc("c1", "sessions.create", {});
  const s1 = await transport.rpc("c2", "runs.start", { sessionId, requestId: "req_1", prompt: "first" });
  assert.equal(s1.ok, true);

  // Finish req_1
  daemon.sessions.get(sessionId).runs[0].status = "succeeded";
  await delay(30);

  // Start req_2
  const s2 = await transport.rpc("c3", "runs.start", { sessionId, requestId: "req_2", prompt: "second" });
  assert.equal(s2.ok, true);

  // Cancel req_1 (terminal) -> run_not_active, and req_2 stays running
  const cancelOld = await transport.rpc("c4", "runs.cancel", { sessionId, requestId: "req_1" });
  assert.equal(cancelOld.ok, false);
  assert.equal(cancelOld.error.code, "run_not_active");
  assert.equal(daemon.sessions.get(sessionId).runs[1].status, "running");

  // Cancel missing request -> request_not_found
  const cancelMissing = await transport.rpc("c5", "runs.cancel", { sessionId, requestId: "req_missing" });
  assert.equal(cancelMissing.ok, false);
  assert.equal(cancelMissing.error.code, "request_not_found");

  // Cancel req_2 -> succeeds
  const cancelActive = await transport.rpc("c6", "runs.cancel", { sessionId, requestId: "req_2" });
  assert.equal(cancelActive.ok, true);
  assert.equal(cancelActive.result.cancelled, true);
  assert.equal(daemon.sessions.get(sessionId).runs[1].status, "cancelled");
});

test("events.subscribe backfills after cursor without duplicates or gaps and resumes on reconnect", async t => {
  const daemon = createMockDaemon();
  const transport1 = createFakeTransport();
  const host1 = createConnectorHost({
    daemon,
    transport: transport1,
    connector: { id: "conn_1", name: "dev-box" },
    limits: { heartbeatMs: 0, pollMs: 10, maxEventBatch: 2 },
  });
  await host1.start();

  const { result: { sessionId } } = await transport1.rpc("e1", "sessions.create", {});
  daemon.pushEvent(sessionId, "run_1", "run.started");
  daemon.pushEvent(sessionId, "run_1", "assistant.delta", { text: "a" });
  daemon.pushEvent(sessionId, "run_1", "assistant.delta", { text: "b" });

  const sub = await transport1.rpc("e2", "events.subscribe", { sessionId, after: 0 });
  assert.equal(sub.ok, true);

  await delay(40);
  const events1 = transport1.sent.filter(m => m.type === "event" && m.event === "run.event").map(m => m.payload.sequence);
  assert.deepEqual(events1, [1, 2, 3]);

  await host1.close();

  // Simulate new events while disconnected, then reconnect with after=2
  daemon.pushEvent(sessionId, "run_1", "assistant.delta", { text: "c" });
  daemon.pushEvent(sessionId, "run_1", "run.completed");

  const transport2 = createFakeTransport();
  const host2 = createConnectorHost({
    daemon,
    transport: transport2,
    connector: { id: "conn_1", name: "dev-box" },
    limits: { heartbeatMs: 0, pollMs: 10, maxEventBatch: 2 },
  });
  t.after(() => host2.close());
  await host2.start();

  const sub2 = await transport2.rpc("e3", "events.subscribe", { sessionId, after: 2 });
  assert.equal(sub2.ok, true);
  await delay(40);

  const events2 = transport2.sent.filter(m => m.type === "event" && m.event === "run.event").map(m => m.payload.sequence);
  assert.deepEqual(events2, [3, 4, 5]);
});

test("approvals bind to run_id, ignore null/old run_id, deliver once, and deny on close/disconnect", async t => {
  const daemon = createMockDaemon();
  const transport = createFakeTransport();
  const host = createConnectorHost({
    daemon,
    transport,
    connector: { id: "conn_1", name: "dev-box" },
    limits: { heartbeatMs: 0, pollMs: 10 },
  });
  await host.start();

  const { result: { sessionId } } = await transport.rpc("a1", "sessions.create", {});
  const started = await transport.rpc("a2", "runs.start", { sessionId, requestId: "req_1", prompt: "go" });
  const activeRunId = started.result.runId;

  const s = daemon.sessions.get(sessionId);
  // Null run_id, old run_id, and active run_id
  s.approvals.push(
    { id: "apr_null", session_id: sessionId, run_id: null, status: "pending", capability: "fs.write", summary: "parent" },
    { id: "apr_old", session_id: sessionId, run_id: "run_old", status: "pending", capability: "shell.exec", summary: "old" },
    { id: "apr_cur", session_id: sessionId, run_id: activeRunId, status: "pending", capability: "shell.exec", summary: "cur" },
  );
  s.pendingInput = { request_id: "inp_cur", run_id: activeRunId, question: "Proceed?", options: ["y", "n"] };

  await delay(45);

  const approvalEvents = transport.sent.filter(m => m.type === "event" && m.event === "approval.requested");
  assert.equal(approvalEvents.length, 1);
  assert.equal(approvalEvents[0].payload.approvalId, "apr_cur");
  assert.equal(approvalEvents[0].payload.runId, activeRunId);

  const inputEvents = transport.sent.filter(m => m.type === "event" && m.event === "input.requested");
  assert.equal(inputEvents.length, 1);
  assert.equal(inputEvents[0].payload.inputRequestId, "inp_cur");

  // Disconnect transport -> must deny pending approval & dismiss input, and NOT auto-replay
  transport.disconnect();
  await delay(30);

  assert.equal(daemon.audit.resolvedApprovals.length, 1);
  assert.deepEqual(daemon.audit.resolvedApprovals[0], { sessionId, approvalId: "apr_cur", allow: false });
  assert.equal(daemon.audit.answeredInputs.length, 1);
  assert.deepEqual(daemon.audit.answeredInputs[0], { sessionId, inputRequestId: "inp_cur", answer: null });
  assert.equal(daemon.audit.starts.length, 1);
  assert.equal(host.closed, true);
});

test("rejects non-whitelisted methods and out-of-bounds parameters", async t => {
  const daemon = createMockDaemon();
  const transport = createFakeTransport();
  const host = createConnectorHost({
    daemon,
    transport,
    connector: { id: "conn_1", name: "dev-box" },
    limits: { maxPromptBytes: 16, heartbeatMs: 0 },
  });
  t.after(() => host.close());
  await host.start();

  const badMethod = await transport.rpc("v1", "shell.exec", { cmd: "id" });
  assert.equal(badMethod.ok, false);
  assert.equal(badMethod.error.code, "unsupported_capability");

  const protoMethod = await transport.rpc("v2", "constructor", {});
  assert.equal(protoMethod.ok, false);
  assert.equal(protoMethod.error.code, "unsupported_capability");

  const { result: { sessionId } } = await transport.rpc("v3", "sessions.create", {});
  const tooLong = await transport.rpc("v4", "runs.start", {
    sessionId,
    requestId: "req_1",
    prompt: "this prompt is definitely longer than 16 bytes",
  });
  assert.equal(tooLong.ok, false);
  assert.equal(tooLong.error.code, "invalid_request");

  const badId = await transport.rpc("v5", "sessions.open", { sessionId: "../etc/passwd" });
  assert.equal(badId.ok, false);
  assert.equal(badId.error.code, "invalid_request");

  const badOption = await transport.rpc("v6", "runs.start", {
    sessionId,
    requestId: "req_2",
    prompt: "ok",
    options: { workspace: "/etc" },
  });
  assert.equal(badOption.ok, false);
  assert.equal(badOption.error.code, "invalid_request");
});
