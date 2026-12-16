import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createApplicationBackend } from "../application-backend.js";
import { BrowserAgent } from "../browser.js";
import { createDaemonApplicationAgent } from "../daemon-application-agent.js";
import { DaemonAgent } from "../local.js";

const origin = "https://app.example";
const TOKEN = "test-token";

function json(res, value, status = 200) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function fail(res, status, text) {
  res.writeHead(status, { "content-type": "text/plain" }).end(text);
}

async function body(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

// A loopback daemon stub with one active run per session, a session-scoped
// request ledger, canonical event history and request-scoped cancellation.
function fakeDaemon({ cancelCapability = true } = {}) {
  const sessions = new Map();
  const audit = { cancels: [], runs: [], resolve: [], answers: [] };
  let sessionCounter = 0;
  let runCounter = 0;

  function createSession(title) {
    const id = `ses_${++sessionCounter}`;
    const session = { id, title: title ?? null, events: [], transcript: [],
      lastSequence: 0, runs: new Map(), approvals: new Map(), pendingInput: null };
    sessions.set(id, session);
    return session;
  }

  function append(session, run, type, visibility, payload) {
    const event = { event_id: `${session.id}-${++session.lastSequence}`, schema_version: 1,
      session_id: session.id, run_id: run?.runId ?? null, sequence: session.lastSequence,
      type, visibility, payload };
    session.events.push(event);
    return event;
  }

  function running(session) {
    return [...session.runs.values()].find(run => run.status === "running");
  }

  async function handler(request, response) {
    const url = new URL(request.url, "http://127.0.0.1");
    const path = url.pathname.split("/").filter(Boolean);
    if (path[0] === "health") {
      assert.equal(request.headers.authorization, undefined);
      return json(response, {
        service: "blora-daemon", protocol_version: 1, status: "ready",
        capabilities: ["sessions.read", "sessions.create", "runs.status", "events.history",
          ...(cancelCapability ? ["runs.cancel_by_request"] : [])],
      });
    }
    assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    if (path[0] === "api" && path[1] === "approvals") {
      if (path.length === 2 && request.method === "GET") {
        const sessionId = url.searchParams.get("session");
        const rows = sessionId
          ? [...(sessions.get(sessionId)?.approvals.values() ?? [])]
          : [...sessions.values()].flatMap(session => [...session.approvals.values()]);
        return json(response, rows);
      }
      if (path.length === 4 && path[3] === "resolve" && request.method === "POST") {
        const payload = await body(request);
        const owner = [...sessions.values()].find(session => session.approvals.has(path[2]));
        const approval = owner?.approvals.get(path[2]);
        if (!approval) return fail(response, 404, "not_found: approval_not_found");
        if (approval.run_id) {
          const run = [...owner.runs.values()].find(candidate => candidate.runId === approval.run_id);
          if (!run || run.status !== "running") {
            return fail(response, 409, "conflict: run_not_active");
          }
        }
        const allow = payload.allow === true;
        approval.status = allow ? "allowed" : "denied";
        audit.resolve.push({ id: approval.id, allow });
        return json(response, { resolved: approval.id, allow });
      }
      return fail(response, 404, "not_found: route");
    }
    if (path[0] !== "api" || path[1] !== "sessions") return fail(response, 404, "not_found: route");
    if (path.length === 2) {
      if (request.method === "GET") {
        return json(response, [...sessions.values()].map(session => ({ id: session.id, title: session.title })));
      }
      const created = createSession((await body(request)).title);
      return json(response, { id: created.id });
    }
    const session = sessions.get(path[2]);
    if (!session) return fail(response, 404, "not_found: session not found");
    if (path.length === 3 && request.method === "GET") {
      return json(response, { id: session.id, title: session.title, workspace_path: "/tmp",
        mode: "code", status: "idle", last_sequence: session.lastSequence,
        transcript: session.transcript, pending_input: session.pendingInput });
    }
    if (path.length === 4 && path[3] === "runs" && request.method === "POST") {
      const payload = await body(request);
      const existing = session.runs.get(payload.request_id);
      if (existing) {
        return json(response, { session_id: session.id, request_id: payload.request_id,
          status: `accepted:${existing.status}`, run_id: existing.runId }, 202);
      }
      if (running(session)) return fail(response, 409, "conflict: session is running");
      const run = { requestId: payload.request_id, runId: `run_${++runCounter}`,
        prompt: payload.prompt, status: "running", cancelRequested: false, session: session.id };
      session.runs.set(run.requestId, run);
      audit.runs.push({ session: session.id, requestId: run.requestId });
      session.transcript.push({ kind: "user", text: payload.prompt });
      append(session, run, "run.created", "internal", { request_id: run.requestId });
      return json(response, { session_id: session.id, request_id: run.requestId,
        status: "accepted", run_id: run.runId }, 202);
    }
    if (path.length === 5 && path[3] === "runs" && request.method === "GET") {
      const run = session.runs.get(path[4]);
      if (!run) return fail(response, 404, "not_found: run_request_not_found");
      return json(response, { session_id: session.id, request_id: run.requestId,
        run_id: run.runId, status: run.status });
    }
    if (path.length === 6 && path[3] === "runs" && path[5] === "cancel" && request.method === "POST") {
      audit.cancels.push({ session: session.id, requestId: path[4] });
      const run = session.runs.get(path[4]);
      if (!run) return fail(response, 404, "not_found: run_request_not_found");
      if (run.status !== "running") return fail(response, 409, "conflict: run_not_active");
      run.cancelRequested = true;
      return json(response, { cancelled: true, session_id: session.id,
        request_id: run.requestId, run_id: run.runId });
    }
    if (path.length === 5 && path[3] === "events" && path[4] === "history" && request.method === "GET") {
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const events = session.events.filter(event => event.sequence > after);
      return json(response, { events: events.slice(0, limit), after,
        next_after: events.slice(0, limit).at(-1)?.sequence ?? after,
        has_more: events.length > limit });
    }
    if (path.length === 4 && path[3] === "input" && request.method === "POST") {
      const payload = await body(request);
      if (!session.pendingInput || session.pendingInput.request_id !== payload.request_id) {
        return fail(response, 400, "bad_request: no pending question");
      }
      if (!running(session)) return fail(response, 409, "conflict: run_not_active");
      audit.answers.push({ session: session.id, requestId: payload.request_id,
        answer: payload.answer ?? null });
      session.pendingInput = null;
      return json(response, { answered: true });
    }
    return fail(response, 404, "not_found: route");
  }

  return {
    audit,
    session: id => sessions.get(id),
    run: (id, requestId) => sessions.get(id)?.runs.get(requestId),
    async listen(t) {
      const server = createServer((request, response) => {
        void handler(request, response).catch(error => fail(response, 500, String(error)));
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => { server.closeAllConnections(); server.close(); });
      return `http://127.0.0.1:${server.address().port}`;
    },
    active(id) {
      return [...sessions.get(id).runs.values()].find(run => run.status === "running");
    },
    complete(run, text) {
      const session = sessions.get(run.session);
      assert.equal(run.status, "running");
      session.transcript.push({ kind: "assistant", text });
      append(session, run, "assistant.delta", "user", { text });
      append(session, run, "run.completed", "internal", {});
      run.status = "succeeded";
    },
    settleCancel(run) {
      assert.equal(run.cancelRequested, true);
      if (run.status !== "running") return;
      append(sessions.get(run.session), run, "run.cancelled", "internal", {});
      run.status = "cancelled";
    },
    disconnect(run) {
      run.status = "interrupted";
    },
    requestApproval(id, { approvalId, runId = null, capability = "write", summary = "Approve write" }) {
      const session = sessions.get(id);
      const approval = { id: approvalId, summary, status: "pending",
        session_id: session.id, run_id: runId, capability };
      session.approvals.set(approvalId, approval);
      return approval;
    },
    askQuestion(id, { requestId, runId = null, question = "Proceed?", options = [], questions = [] }) {
      const session = sessions.get(id);
      session.pendingInput = { request_id: requestId, question, options, questions, run_id: runId };
      return session.pendingInput;
    },
    addTranscript(id, item) { sessions.get(id).transcript.push(item); },
    startCount(id) { return audit.runs.filter(run => run.session === id).length; },
  };
}

// Drive the browser client and application handler without a socket.
function fetchThrough(backend, principal, url, { method, headers, body: payload, signal } = {}) {
  const { pathname, search } = new URL(url);
  const request = Object.assign(Readable.from(payload === undefined ? [] : [Buffer.from(payload)]), {
    method, url: pathname + search,
    headers: { ...headers, origin, cookie: principal },
  });
  const { promise, resolve, reject } = promiseWithResolvers();
  const response = new EventEmitter();
  const close = () => {
    signal.removeEventListener("abort", abort);
    response.emit("close");
  };
  const abort = () => {
    reject(signal.reason);
    controller.error(signal.reason);
    close();
  };
  let controller;
  let status;
  let responseHeaders;
  const stream = new ReadableStream({
    start(c) { controller = c; },
    cancel: close,
  });
  Object.assign(response, {
    headersSent: false,
    writeHead(code, headers) {
      status = code;
      responseHeaders = headers;
    },
    flushHeaders() {
      if (response.headersSent || signal.aborted) return;
      response.headersSent = true;
      resolve(new Response(stream, { status, headers: responseHeaders }));
    },
    write(chunk, callback) {
      response.flushHeaders();
      if (!signal.aborted && !response.closed) controller.enqueue(Buffer.from(chunk));
      callback?.();
    },
    end(chunk) {
      if (chunk !== undefined) response.write(chunk);
      response.flushHeaders();
      if (!signal.aborted && !response.closed) controller.close();
      close();
    },
  });
  response.once("close", () => { response.closed = true; });
  if (signal.aborted) abort();
  else {
    signal.addEventListener("abort", abort, { once: true });
    void backend.handle(request, response).catch(reject);
  }
  return promise;
}

function promiseWithResolvers() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

async function until(condition, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    if (await condition()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function connectedDaemon(t, options) {
  const daemon = fakeDaemon(options);
  const endpoint = await daemon.listen(t);
  const agent = await DaemonAgent.connect({ mode: "local", endpoint, token: TOKEN });
  t.after(() => agent.close());
  return { daemon, agent };
}

test("DaemonRun.cancel is request scoped, idempotent and stale-safe", { timeout: 5000 },
  async t => {
    const { daemon, agent } = await connectedDaemon(t);
    const session = await agent.createSession({ title: "cancel" });
    const first = await session.run("first", { requestId: "req-a" });
    const runA = daemon.active(session.id);
    assert.equal(runA.requestId, "req-a");
    assert.equal((await first.cancel()).cancelled, true);
    // Still active in the ledger: a repeated cancel is idempotent.
    assert.equal((await first.cancel()).cancelled, true);
    daemon.settleCancel(runA);
    assert.equal((await first.wait({ timeoutMs: 1000 })).status, "cancelled");

    const second = await session.run("second", { requestId: "req-b" });
    const runB = daemon.active(session.id);
    await assert.rejects(first.cancel(), { status: 409, kind: "run_not_active" });
    assert.equal((await second.status()).status, "running");
    assert.equal(runB.cancelRequested, false);
    await second.cancel();
    daemon.settleCancel(runB);
    assert.equal((await second.wait({ timeoutMs: 1000 })).status, "cancelled");
    assert.deepEqual(daemon.audit.cancels.map(call => call.requestId),
      ["req-a", "req-a", "req-a", "req-b"]);
  });

test("DaemonRun.cancel fails closed without the daemon capability", { timeout: 5000 }, async t => {
  const { daemon, agent } = await connectedDaemon(t, { cancelCapability: false });
  const session = await agent.createSession({ title: "no-capability" });
  const run = await session.run("hello", { requestId: "req-x" });
  await assert.rejects(run.cancel(), { kind: "unsupported_capability" });
  assert.deepEqual(daemon.audit.cancels, []);
  daemon.complete(daemon.run(session.id, "req-x"), "ok");
  assert.equal((await run.wait({ timeoutMs: 1000 })).status, "succeeded");
});

test("daemon application adapter maps sessions, events and outcomes", { timeout: 5000 }, async t => {
  const { daemon, agent } = await connectedDaemon(t);
  const adapter = createDaemonApplicationAgent(agent, {}, { pollMs: 20 });
  t.after(() => adapter.close());
  assert.deepEqual(await adapter.listSessions(), []);

  const session = await adapter.createSession({ title: "Mapped" });
  assert.equal(session.id, daemon.session(session.id).id);
  daemon.addTranscript(session.id, { kind: "system", text: "ignored" });
  const run = await session.run("hello");
  daemon.complete(daemon.run(session.id, run.id), "mapped reply");

  const events = [];
  for await (const event of run.events()) events.push(event);
  assert.ok(events.length >= 2);
  assert.ok(events.every(event => event.run_id === daemon.run(session.id, run.id).runId));
  const outcome = await run.wait();
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.runId, daemon.run(session.id, run.id).runId);
  assert.deepEqual(await session.project(), {
    last_sequence: daemon.session(session.id).lastSequence,
    transcript: [{ User: { text: "hello" } }, { Assistant: { text: "mapped reply" } }],
  });

  const first = await session.events(0, { limit: 1 });
  assert.equal(first.length, 1);
  assert.equal(first[0].sequence, 1);
  await assert.rejects(adapter.openSession("ses_missing"),
    error => error?.data?.kind === "session_not_found");

  const interrupted = await session.run("disconnect");
  daemon.disconnect(daemon.run(session.id, interrupted.id));
  await assert.rejects(interrupted.wait(), { kind: "interrupted" });
});

test("application backend uses daemon run-scoped cancellation end to end",
  { timeout: 15_000 }, async t => {
    const { daemon, agent } = await connectedDaemon(t);
    const adapter = createDaemonApplicationAgent(agent, {}, { pollMs: 20 });
    const dataDirectory = await mkdtemp(join(tmpdir(), "blora-daemon-adapter-"));
    const backend = createApplicationBackend({
      origin, dataDirectory,
      authenticate: request => request.headers.cookie ?? null,
      createAgent: () => adapter,
    });
    t.after(async () => {
      await backend.close();
      await rm(dataDirectory, { recursive: true, force: true });
    });
    const client = BrowserAgent.connect({
      baseUrl: `${origin}/api/blora`,
      fetch: (url, init) => fetchThrough(backend, "alice", url, init),
    });
    t.after(() => client.close());

    const session = await client.createSession({ title: "End to end" });
    const id = session.id;

    // 1. Run A runs to completion.
    const first = await session.run("first", { requestId: "req-a" });
    const runA = daemon.active(id);
    daemon.complete(runA, "first reply");
    assert.equal((await first.wait({ timeoutMs: 5000 })).status, "succeeded");

    // 2. Run B starts.
    const second = await session.run("second", { requestId: "req-b" });
    const runB = daemon.active(id);
    assert.equal((await second.status()).status, "running");

    // 3. Cancelling finished A returns 409 and leaves B running.
    await assert.rejects(session.runByRequestId("req-a").cancel(), { status: 409 });
    assert.equal((await second.status()).status, "running");
    assert.deepEqual(daemon.audit.cancels, [], "stale cancel must not reach the daemon");
    const raw = await agent.openSession(id);
    await assert.rejects(raw.runByRequestId(runA.requestId).cancel(),
      { status: 409, kind: "run_not_active" });
    assert.equal(runB.status, "running");
    assert.equal(runB.cancelRequested, false);

    // 4. Cancelling active B succeeds and targets only the daemon run of B.
    await second.cancel();
    daemon.settleCancel(runB);
    assert.equal((await second.wait({ timeoutMs: 5000 })).status, "cancelled");
    assert.deepEqual(daemon.audit.cancels.map(call => call.requestId),
      [runA.requestId, runB.requestId]);
    assert.equal(runB.status, "cancelled");

    // 5. A lost daemon outcome becomes interrupted and is not retried.
    const third = await session.run("third", { requestId: "req-c" });
    daemon.disconnect(daemon.active(id));
    assert.equal((await third.wait({ timeoutMs: 5000 })).status, "interrupted");
    assert.equal(daemon.startCount(id), 3);
    await third.acknowledgeInterruption();

    // 6. Reusing a request ID never starts a second run.
    const [repeat, duplicate] = await Promise.all([
      session.run("fourth", { requestId: "req-d" }),
      session.run("fourth", { requestId: "req-d" }),
    ]);
    assert.equal(daemon.startCount(id), 4);
    assert.deepEqual(await repeat.status(), await duplicate.status());
    daemon.complete(daemon.active(id), "fourth reply");
    assert.equal((await repeat.wait({ timeoutMs: 5000 })).status, "succeeded");
  });

test("daemon application adapter bridges approvals and questions", { timeout: 10_000 }, async t => {
  const { daemon, agent } = await connectedDaemon(t);
  const calls = { approvals: [], questions: [] };
  const adapter = createDaemonApplicationAgent(agent, {
    async onApproval(request) {
      calls.approvals.push(request);
      if (request.approvalId === "appr-allow") return true;
      if (request.approvalId === "appr-deny") return false;
      return null;
    },
    async onQuestion(request) {
      calls.questions.push(request);
      return request.requestId === "q-answer" ? "yes" : null;
    },
  }, { pollMs: 20 });
  t.after(() => adapter.close());

  const session = await adapter.createSession({ title: "decisions" });
  const run = await session.run("needs approval");
  const daemonRun = daemon.active(session.id);

  daemon.requestApproval(session.id,
    { approvalId: "appr-allow", runId: daemonRun.runId, capability: "write" });
  daemon.requestApproval(session.id,
    { approvalId: "appr-deny", runId: daemonRun.runId, capability: "shell" });
  daemon.requestApproval(session.id,
    { approvalId: "appr-null", runId: daemonRun.runId, capability: "network" });
  await until(() => daemon.audit.resolve.length === 3, "approval resolves");
  const resolved = Object.fromEntries(daemon.audit.resolve.map(item => [item.id, item.allow]));
  assert.deepEqual(resolved, { "appr-allow": true, "appr-deny": false, "appr-null": false });
  const allowCall = calls.approvals.find(item => item.approvalId === "appr-allow");
  assert.equal(allowCall.capability, "write");
  assert.equal(allowCall.sessionId, session.id);
  assert.equal(allowCall.runId, run.id);

  // Repeated polling must not invoke the same approval again.
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(calls.approvals.length, 3);

  daemon.askQuestion(session.id, { requestId: "q-answer", runId: daemonRun.runId,
    question: "Ship?", options: ["yes", "no"] });
  await until(() => daemon.audit.answers.length === 1, "question answer");
  assert.deepEqual(daemon.audit.answers[0],
    { session: session.id, requestId: "q-answer", answer: "yes" });
  assert.equal(calls.questions[0].question, "Ship?");
  assert.deepEqual(calls.questions[0].options, ["yes", "no"]);

  daemon.askQuestion(session.id, { requestId: "q-dismiss", runId: daemonRun.runId });
  await until(() => daemon.audit.answers.length === 2, "question dismissal");
  assert.equal(daemon.audit.answers[1].answer, null);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(calls.questions.length, 2);

  daemon.complete(daemonRun, "done");
  assert.equal((await run.wait()).status, "completed");
});

test("daemon application adapter ignores approvals from an older run", { timeout: 10_000 }, async t => {
  const { daemon, agent } = await connectedDaemon(t);
  const calls = [];
  const adapter = createDaemonApplicationAgent(agent, {
    onQuestion: () => null,
    onApproval: async request => { calls.push(request.approvalId); return true; },
  }, { pollMs: 20 });
  t.after(() => adapter.close());

  const session = await adapter.createSession({ title: "stale approvals" });
  const first = await session.run("first");
  const firstRun = daemon.active(session.id);
  daemon.complete(firstRun, "first done");
  assert.equal((await first.wait()).status, "completed");

  const second = await session.run("second");
  const secondRun = daemon.active(session.id);
  daemon.requestApproval(session.id, { approvalId: "old-approval", runId: firstRun.runId });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.deepEqual(calls, []);
  assert.equal(daemon.session(session.id).approvals.get("old-approval").status, "pending");

  daemon.requestApproval(session.id, { approvalId: "new-approval", runId: secondRun.runId });
  await until(() => calls.length === 1, "new approval callback");
  assert.deepEqual(calls, ["new-approval"]);
  await until(() => daemon.audit.resolve.length === 1, "new approval resolve");
  assert.equal(daemon.audit.resolve[0].allow, true);
  daemon.complete(secondRun, "second done");
  assert.equal((await second.wait()).status, "completed");
});

test("adapter close denies pending approvals and stops callbacks", { timeout: 10_000 }, async t => {
  const { daemon, agent } = await connectedDaemon(t);
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let called = 0;
  const adapter = createDaemonApplicationAgent(agent, {
    onApproval: async () => { called += 1; return blocked; },
  }, { pollMs: 20 });
  const session = await adapter.createSession({ title: "close decisions" });
  await session.run("blocking approval");
  const daemonRun = daemon.active(session.id);
  daemon.requestApproval(session.id,
    { approvalId: "blocked-approval", runId: daemonRun.runId });
  await until(() => called === 1, "approval callback");

  const closing = adapter.close();
  await until(() => daemon.audit.resolve.length === 1, "denial during close");
  assert.equal(daemon.audit.resolve[0].allow, false);
  release(true);
  await closing;
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(called, 1);
  assert.equal(daemon.audit.resolve.length, 1);
});

test("application backend bridges daemon approvals and questions end to end",
  { timeout: 15_000 }, async t => {
    const { daemon, agent } = await connectedDaemon(t);
    const dataDirectory = await mkdtemp(join(tmpdir(), "blora-daemon-decisions-"));
    const backend = createApplicationBackend({
      origin, dataDirectory,
      authenticate: request => request.headers.cookie ?? null,
      authorizeApproval: () => true,
      createAgent: (principal, callbacks) =>
        createDaemonApplicationAgent(agent, callbacks, { pollMs: 20 }),
    });
    t.after(async () => {
      await backend.close();
      await rm(dataDirectory, { recursive: true, force: true });
    });
    const client = BrowserAgent.connect({
      baseUrl: `${origin}/api/blora`,
      fetch: (url, init) => fetchThrough(backend, "alice", url, init),
    });
    t.after(() => client.close());

    const session = await client.createSession({ title: "Decisions end to end" });
    const id = session.id;
    const run = await session.run("needs both", { requestId: "req-decisions" });
    const daemonRun = daemon.active(id);

    daemon.requestApproval(id,
      { approvalId: "web-appr", runId: daemonRun.runId, capability: "write" });
    await until(async () => (await session.listPending()).some(item => item.kind === "approval"),
      "browser approval pending");
    const pending = (await session.listPending()).find(item => item.kind === "approval");
    assert.deepEqual(pending.details, { capability: "write" });
    await session.resolveApproval("web-appr", true);
    await until(() => daemon.audit.resolve.length === 1, "daemon approval resolve");
    assert.deepEqual(daemon.audit.resolve[0], { id: "web-appr", allow: true });

    daemon.askQuestion(id, { requestId: "web-q", runId: daemonRun.runId,
      question: "Continue?", options: ["yes", "no"] });
    await until(async () => (await session.listPending()).some(item => item.kind === "input"),
      "browser input pending");
    const input = (await session.listPending()).find(item => item.kind === "input");
    assert.equal(input.details.question, "Continue?");
    await session.answerInput("web-q", "yes");
    await until(() => daemon.audit.answers.length === 1, "daemon input answer");
    assert.equal(daemon.audit.answers[0].answer, "yes");

    daemon.complete(daemonRun, "finished");
    assert.equal((await run.wait({ timeoutMs: 5000 })).status, "succeeded");
  });