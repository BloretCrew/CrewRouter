import assert from "node:assert/strict";
import test from "node:test";
import { BrowserAgent, BrowserAgentError } from "../browser.js";

test("browser client talks only to a same-origin application API", async () => {
  const requests = [];
  const agent = BrowserAgent.connect({
    baseUrl: "/api/blora",
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return new Response(JSON.stringify({ id: "ses_1" }), { status: 201 });
      }
      if (url.endsWith("/sessions/ses_1")) {
        return new Response(JSON.stringify({ id: "ses_1", transcript: [] }), { status: 200 });
      }
      return new Response("[]", { status: 200 });
    },
  });
  const session = await agent.createSession({ title: "Browser test" });
  assert.equal(session.id, "ses_1");
  assert.deepEqual(await session.snapshot(), { id: "ses_1", transcript: [] });
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.equal(requests[0].init.redirect, "error");
  assert.equal(requests[0].init.headers["x-blora-app-request"], "1");
  assert.deepEqual(JSON.parse(requests[0].init.body), { title: "Browser test" });
  agent.close();
  await assert.rejects(agent.listSessions(), /closed/);
});

test("browser client rejects cross-origin backend URLs", () => {
  const location = globalThis.location;
  globalThis.location = { origin: "https://app.example" };
  try {
    assert.throws(() => BrowserAgent.connect({ baseUrl: "https://other.example/api" }), BrowserAgentError);
    assert.throws(() => BrowserAgent.connect({ headers: { authorization: "Bearer denied" } }), BrowserAgentError);
  } finally {
    if (location === undefined) delete globalThis.location;
    else globalThis.location = location;
  }
});

test("SSE reconnect resumes at the last complete sequence", async () => {
  const cursors = [];
  const agent = BrowserAgent.connect({ fetch: async url => {
    const cursor = Number(new URL(url).searchParams.get("after"));
    cursors.push(cursor);
    return new Response(`data: {"sequence":${cursor + 1},"type":"future.event"}\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  } });
  for await (const event of agent.stream("/sessions/ses_1/events?after=0")) assert.equal(event.sequence, 1);
  const { BrowserSession } = await import("../browser.js");
  const session = new BrowserSession(agent, "ses_1");
  for await (const event of session.events({ reconnect: true, signal: AbortSignal.timeout(3000) })) {
    if (event.sequence === 2) break;
  }
  assert.deepEqual(cursors, [0, 0, 1]);
});

test("browser client supports application session, run and SSE endpoints", async () => {
  const requests = [];
  const agent = BrowserAgent.connect({
    baseUrl: "/api/blora",
    fetch: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith("/sessions") && init.method === "POST") {
        return new Response(JSON.stringify({ id: "ses_1" }), { status: 201 });
      }
      if (url.endsWith("/sessions/ses_1/runs")) return new Response(JSON.stringify({ request_id: "req_1" }), { status: 202 });
      if (url.endsWith("/sessions/ses_1/events?after=0")) {
        return new Response('data: {"sequence":1,"type":"assistant.delta"}\n\n', {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (url.endsWith("/sessions/ses_1")) {
        return new Response(JSON.stringify({ id: "ses_1", transcript: [] }), { status: 200 });
      }
      if (url.endsWith("/sessions/ses_1/runs/req_1")) return new Response(JSON.stringify({ status: "succeeded" }), { status: 200 });
      return new Response("[]", { status: 200 });
    },
  });
  const session = await agent.createSession({ title: "Browser test" });
  assert.equal(session.id, "ses_1");
  const run = await session.run("hello", { requestId: "req_1" });
  assert.equal(run.requestId, "req_1");
  assert.equal((await run.wait()).status, "succeeded");
  const events = [];
  for await (const event of session.events()) events.push(event);
  assert.equal(events[0].sequence, 1);
  assert.equal(requests[0].init.credentials, "same-origin");
  assert.equal(requests[0].init.redirect, "error");
  agent.close();
  await assert.rejects(agent.listSessions(), /closed/);
});
