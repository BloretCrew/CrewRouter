import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { createApplicationBackend } from "../application-backend.js";
import { BrowserAgent, BrowserSession } from "../browser.js";

const origin = "https://app.example";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

// Run the browser client and the application handler together without a socket.
function fetchThrough(backend, principal, url, { method, headers, body, signal }) {
  const { pathname, search } = new URL(url);
  const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(body)]), {
    method, url: pathname + search,
    headers: { ...headers, origin, cookie: principal },
  });
  const { promise, resolve, reject } = deferred();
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

function fakeSession(id, title) {
  const log = [];
  const transcript = [];
  const runs = [];
  const pages = [];
  const cancellations = [];
  function append(runId, type, visibility, payload) {
    const sequence = log.length + 1;
    const event = { event_id: `${id}-${sequence}`, schema_version: 1,
      sequence, session_id: id, run_id: runId, type, visibility, payload };
    log.push(event);
    return event;
  }
  return {
    id, title, runs, pages, cancellations,
    async project() { return { last_sequence: log.length, transcript }; },
    async events(after, { limit }) {
      pages.push({ after, limit });
      return log.slice(after, after + limit);
    },
    async run(prompt) {
      const runId = `run-${runs.length + 1}`;
      const { promise, resolve } = deferred();
      const started = append(runId, "run.started", "internal", { prompt });
      transcript.push({ User: { text: prompt } });
      function result(status, finalText = "") {
        return { runId, status, finalText, lastSequence: log.length,
          usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 } };
      }
      const run = {
        id: runId, prompt,
        async *events() {
          yield started;
          const outcome = await promise;
          if (outcome.status === "disconnected") throw new Error("agent disconnected");
        },
        wait() { return promise; },
        complete(text) {
          append(runId, "assistant.delta", "user", { text, privateDetail: "filtered" });
          append(runId, "run.completed", "internal", { privateDetail: "filtered" });
          transcript.push({ Assistant: { text } });
          resolve(result("completed", text));
        },
        async cancel() { cancellations.push(runId); resolve(result("cancelled")); },
        disconnect() { resolve(result("disconnected")); },
      };
      runs.push(run);
      return run;
    },
  };
}

async function fixture(t, options = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), "blora-injected-backend-"));
  const users = new Map();
  const agents = [];
  function start() {
    return createApplicationBackend({ origin, dataDirectory, ...options,
      authenticate: request => request.headers.cookie ?? null,
      async createAgent(principal, callbacks) {
        if (!users.has(principal)) users.set(principal, new Map());
        const sessions = users.get(principal);
        const agent = {
          principal, callbacks, closed: false,
          async listSessions() {
            if (options.listSessions) return options.listSessions(sessions);
            return [...sessions.values()].map(({ id, title }) => ({ sessionId: id, title }));
          },
          async createSession({ title }) {
            const id = `${principal}-session-${sessions.size + 1}`;
            const session = fakeSession(id, title);
            sessions.set(id, session);
            return session;
          },
          async openSession(id) {
            const session = sessions.get(id);
            if (!session) throw Object.assign(new Error("unknown session"), { data: { kind: "session_not_found" } });
            return session;
          },
          async close() {
            if (agent.closed) return;
            agent.closed = true;
            for (const session of sessions.values()) {
              for (const run of session.runs) run.disconnect();
            }
          },
        };
        agents.push(agent);
        return agent;
      },
    });
  }
  let backend = start();
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await backend.close();
    await rm(dataDirectory, { recursive: true, force: true });
  });
  return {
    agents, users,
    client(principal) {
      const client = BrowserAgent.connect({ baseUrl: `${origin}/api/blora`,
        fetch: (url, init) => fetchThrough(backend, principal, url, init),
      });
      clients.push(client);
      return client;
    },
    stop: () => backend.close(),
    restart() { backend = start(); },
  };
}

test("application backend requires exactly one agent factory option", () => {
  const common = { origin, dataDirectory: tmpdir(), authenticate: () => null };
  const agentOptions = () => ({});
  const createAgent = () => ({});
  assert.throws(() => createApplicationBackend(common), TypeError);
  assert.throws(() => createApplicationBackend({ ...common, agentOptions, createAgent }), TypeError);
  assert.throws(() => createApplicationBackend({ ...common, createAgent: {} }), TypeError);
  assert.throws(() => createApplicationBackend({ ...common, agentOptions, createAgent: {} }), TypeError);
});

test("injected application agents isolate authenticated users and provide runs and resumable SSE", {
  timeout: 5000,
}, async t => {
  const { agents, users, client } = await fixture(t);
  await assert.rejects(client().listSessions(), { status: 401 });
  assert.equal(agents.length, 0);
  const alice = client("alice");
  const bob = client("bob");
  const [session, bobSession] = await Promise.all([
    alice.createSession({ title: "Alice" }), bob.createSession({ title: "Bob" }),
    alice.listSessions(), bob.listSessions(),
  ]);
  assert.deepEqual(agents.map(agent => agent.principal).sort(), ["alice", "bob"]);
  assert.deepEqual(await alice.listSessions(), [{ id: session.id, title: "Alice" }]);
  assert.deepEqual(await bob.listSessions(), [{ id: bobSession.id, title: "Bob" }]);
  await assert.rejects(alice.openSession(bobSession.id), { status: 404 });
  await assert.rejects(bob.openSession(session.id), { status: 404 });
  const otherSession = new BrowserSession(bob, session.id);
  await assert.rejects(otherSession.run("try to write", { requestId: "foreign" }), { status: 404 });
  await assert.rejects(alice.requestJson("/sessions", { method: "POST", body: { principal: "bob" } }), { status: 400 });

  const fake = users.get("alice").get(session.id);
  const [first, repeat] = await Promise.all([session.run("hello", { requestId: "same" }),
    session.run("hello", { requestId: "same" })]);
  const [started] = fake.runs;
  assert.deepEqual(fake.runs.map(run => run.prompt), ["hello"]);
  assert.deepEqual(await first.status(), { request_id: "same", status: "running", run_id: started.id });
  assert.deepEqual(await first.status(), await repeat.status());
  await assert.rejects(session.run("different", { requestId: "same" }), { status: 409 });
  await assert.rejects(otherSession.runByRequestId("same").status(), { status: 404 });
  await assert.rejects(otherSession.runByRequestId("same").cancel(), { status: 404 });
  assert.deepEqual(fake.cancellations, []);

  const signal = AbortSignal.timeout(3000);
  let cursor;
  for await (const event of session.events({ signal })) {
    assert.deepEqual(event, { sequence: 1, type: "run.started", run_id: started.id, payload: null });
    cursor = event.sequence;
    break;
  }
  started.complete("injected reply");
  const resumed = [];
  for await (const event of session.events({ after: cursor, signal })) {
    resumed.push(event);
    if (event.type === "run.completed") break;
  }
  assert.deepEqual(resumed, [
    { sequence: 2, type: "assistant.delta", run_id: started.id, payload: { text: "injected reply" } },
    { sequence: 3, type: "run.completed", run_id: started.id, payload: null },
  ]);
  assert.deepEqual(fake.pages, [{ after: 0, limit: 100 }, { after: 1, limit: 100 }]);
  assert.equal((await first.wait({ signal })).status, "succeeded");
  assert.deepEqual(await session.snapshot(), { id: session.id, last_sequence: 3, transcript: [
    { role: "user", text: "hello" }, { role: "assistant", text: "injected reply" },
  ] });

  const next = await session.run("next", { requestId: "next" });
  await assert.rejects(first.cancel(), { status: 409 });
  assert.deepEqual(fake.cancellations, []);
  assert.equal((await next.status()).status, "running");
  await next.cancel();
  assert.equal((await next.wait({ signal })).status, "cancelled");
  assert.deepEqual(fake.cancellations, [fake.runs[1].id]);
});

test("injected run disconnection is persisted as interrupted without retry", { timeout: 5000 }, async t => {
  const server = await fixture(t);
  const alice = server.client("alice");
  const session = await alice.createSession();
  const run = await session.run("disconnect", { requestId: "before" });
  const fake = server.users.get("alice").get(session.id);
  fake.runs[0].disconnect();
  assert.equal((await run.wait({ timeoutMs: 2000 })).status, "interrupted");
  await server.stop();
  assert.equal(server.agents[0].closed, true);
  server.restart();
  const reopened = await alice.openSession(session.id);
  const repeat = await reopened.run("disconnect", { requestId: "before" });
  assert.equal((await repeat.status()).status, "interrupted");
  await assert.rejects(reopened.run("next", { requestId: "after" }), { status: 409 });
  assert.equal(fake.runs.length, 1);
  await repeat.acknowledgeInterruption();
  await reopened.run("next", { requestId: "after" });
  assert.deepEqual(fake.runs.map(run => run.prompt), ["disconnect", "next"]);
});

test("injected agent decisions default to deny, expire, and carry browser input", { timeout: 5000 }, async t => {
  const { client, users, agents } = await fixture(t, { decisionTimeoutMs: 500 });
  const session = await client("alice").createSession();
  await session.run("decisions", { requestId: "decisions" });
  const { id: runId } = users.get("alice").get(session.id).runs[0];
  const { onApproval, onQuestion } = agents[0].callbacks;
  const details = { sessionId: session.id, runId };
  const approval = onApproval({ ...details, approvalId: "approval", capability: "write" });
  const question = onQuestion({ ...details, requestId: "question", question: "Which label?" });
  assert.deepEqual(await session.listPending(), [
    { kind: "approval", id: "approval", details: { capability: "write" } },
    { kind: "input", id: "question", details: { question: "Which label?" } },
  ]);
  await session.resolveApproval("approval", true);
  assert.equal(await approval, false);
  await session.answerInput("question", "label");
  assert.equal(await question, "label");

  const expired = onApproval({ ...details, approvalId: "expired", capability: "write" });
  const dismissed = onQuestion({ ...details, requestId: "dismissed", question: "Which label?" });
  assert.deepEqual(await Promise.all([expired, dismissed]), [null, null]);
  await assert.rejects(session.resolveApproval("expired", true), { status: 404 });
  await assert.rejects(session.answerInput("dismissed", "label"), { status: 404 });
});

test("injected agents close and outstanding host authorization cannot allow an approval", {
  timeout: 5000,
}, async t => {
  const authorization = deferred();
  const checked = deferred();
  const server = await fixture(t, {
    authorizeApproval(principal, details) {
      if (details.approvalId === "approved") return principal === "alice" && details.capability === "write";
      checked.resolve({ principal, details });
      return authorization.promise;
    },
  });
  const session = await server.client("alice").createSession();
  await server.client("bob").createSession();
  await session.run("approval on shutdown", { requestId: "closing" });
  const { id: runId } = server.users.get("alice").get(session.id).runs[0];
  const details = { sessionId: session.id, runId, approvalId: "approval", capability: "write" };
  const approved = server.agents[0].callbacks.onApproval({ ...details, approvalId: "approved" });
  await session.resolveApproval("approved", true);
  assert.equal(await approved, true);

  const decision = server.agents[0].callbacks.onApproval(details);
  const resolution = assert.rejects(session.resolveApproval("approval", true), { status: 409 });
  try {
    assert.deepEqual(await checked.promise, { principal: "alice", details });
    await server.stop();
    assert.notEqual(await decision, true);
    assert.ok(server.agents.every(agent => agent.closed));
  } finally {
    authorization.resolve(true);
  }
  await resolution;
});

test("injected agent work started before close cannot respond after shutdown", async t => {
  const listed = deferred();
  const release = deferred();
  const server = await fixture(t, {
    async listSessions() {
      listed.resolve();
      await release.promise;
      return [];
    },
  });
  const listing = server.client("alice").listSessions();
  await listed.promise;
  await server.stop();
  release.resolve();
  await assert.rejects(listing, { status: 503 });
});
