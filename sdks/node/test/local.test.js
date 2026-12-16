import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { DaemonAgent } from "../index.js";

const health = {
  service: "blora-daemon", protocol_version: 1, status: "ready",
  capabilities: ["sessions.read", "sessions.create", "runs.status", "events.history"],
};

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

function json(res, value, status = 200) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
}

function sse(res, values) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of values) res.write(`data: ${JSON.stringify(event)}\r\n\r\n`);
  res.end();
}

const event = sequence => ({ sequence, type: "assistant.delta", payload: { text: "你" } });

test("local attach, ledger lookup and cursor resumption", async t => {
  const calls = [];
  const endpoint = await listen(t, async (req, res) => {
    calls.push(req.url);
    if (req.url === "/health") {
      assert.equal(req.headers.authorization, undefined);
      return json(res, health);
    }
    assert.equal(req.headers.authorization, "Bearer local-test");
    if (req.url === "/api/sessions") return json(res, [{ id: "ses_test" }]);
    if (req.url === "/api/sessions/ses_test") return json(res, { id: "ses_test" });
    if (req.url === "/api/sessions/ses_test/runs") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { request_id: "req-A", prompt: "hello" });
      return json(res, { status: "accepted:succeeded" }, 202);
    }
    if (req.url === "/api/sessions/ses_test/runs/req-A") return json(res, { status: "succeeded", run_id: "run-A" });
    if (req.url.endsWith("/events?after=0")) return sse(res, [{ type: "snapshot", sequence: 3 }, event(1)]);
    if (req.url.endsWith("/events?after=1")) return sse(res, [event(1), event(3)]);
    if (req.url.endsWith("/events/history?after=1&limit=100")) return json(res, { events: [event(2), event(3)], has_more: false });
    json(res, {}, 404);
  });
  const agent = await DaemonAgent.connect({ mode: "local", endpoint, token: "local-test" });
  t.after(() => agent.close());
  const session = await agent.openSession("ses_test");
  const run = await session.run("hello", { requestId: "req-A" });
  assert.equal((await run.wait()).run_id, "run-A");
  assert.equal((await session.runByRequestId("req-A").status()).status, "succeeded");
  const seen = [];
  for await (const frame of session.events()) {
    seen.push(frame.sequence);
    if (seen.length === 3) break;
  }
  assert.deepEqual(seen, [1, 2, 3]);
  agent.close();
  assert.ok(!calls.some(path => path.endsWith("/cancel") || path.startsWith("/daemon/")));
});

test("rejects non-loopback, unsupported mode, bad token and redirects", async t => {
  const destination = await listen(t, () => assert.fail("redirect was followed"));
  const endpoint = await listen(t, (req, res) => {
    if (req.url === "/health") return json(res, health);
    if (req.headers.authorization === "Bearer redirect") {
      res.writeHead(302, { location: `${destination}/` }).end();
    } else json(res, {}, 401);
  });
  await assert.rejects(DaemonAgent.connect({ mode: "remote", endpoint, getToken: () => "blt_test" }), /HTTPS origin/);
  await assert.rejects(DaemonAgent.connect({ mode: "remote", endpoint, token: "x" }), /own getToken/);
  await assert.rejects(DaemonAgent.connect({ mode: "local", endpoint: "http://localhost:8787", token: "x" }), /numeric loopback/);
  await assert.rejects(DaemonAgent.connect({ mode: "local", endpoint, token: "bad" }), { status: 401 });
  await assert.rejects(DaemonAgent.connect({ mode: "local", endpoint, token: "redirect" }), { status: 302 });
});
