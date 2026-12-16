import assert from "node:assert/strict";
import test from "node:test";
import { BrowserAgent, BrowserAgentError } from "../browser.js";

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

test("browser client rejects cross-origin backend URLs", () => {
  const location = globalThis.location;
  globalThis.location = { origin: "https://app.example" };
  try {
    assert.throws(() => BrowserAgent.connect({ baseUrl: "https://other.example/api" }), BrowserAgentError);
  } finally {
    if (location === undefined) delete globalThis.location;
    else globalThis.location = location;
  }
});
