import assert from "node:assert/strict";
import test from "node:test";
import { EmbeddedAgent } from "../index.js";
import { resolveWorkerPath } from "../worker-platform.js";

let hasWorker = false;
try { hasWorker = Boolean(resolveWorkerPath()); } catch {}

const options = { mode: "embedded", model: "fixture", provider: async () => ({ text: "ok" }) };

test("embedded mode will not fall back when the worker is absent", { skip: hasWorker }, async () => {
  await assert.rejects(EmbeddedAgent.start(options));
});

test("embedded worker dispatches only declared tools and keeps session history", { skip: !hasWorker, timeout: 10_000 }, async t => {
  let toolCalls = 0;
  const agent = await EmbeddedAgent.start({ ...options, tools: [{
    name: "inventory", inputSchema: { type: "object" },
    validate: input => input.sku === "A",
    authorize: () => true,
    execute: () => { toolCalls++; return "available"; },
  }], provider: async ({ messages }) => {
    switch (messages.at(-1).content) {
      case "first": return { toolCalls: [{ id: "c1", name: "inventory", input: { sku: "A" } }] };
      case "available": return { text: "in stock" };
      case "follow-up":
        assert.ok(messages.some(message => message.content === "in stock"));
        return { text: "remembered" };
      default: return { toolCalls: [{ id: "c2", name: "not_registered", input: {} }] };
    }
  } });
  t.after(() => agent.close());
  const session = await agent.createSession();
  const first = await session.run("first", { requestId: "first" });
  assert.equal((await first.wait()).finalText, "in stock");
  assert.equal((await session.run("first", { requestId: "first" })), first);
  const types = [];
  for await (const event of session.events()) {
    types.push(event.type);
    if (event.type === "run.completed") break;
  }
  assert.ok(types.includes("tool.completed"));
  assert.equal((await (await session.run("follow-up")).wait()).finalText, "remembered");
  assert.equal((await (await session.run("unknown tool")).wait()).status, "failed");
  assert.equal(toolCalls, 1);
});

test("cancellation does not wait for an uncooperative host callback", { skip: !hasWorker, timeout: 10_000 }, async t => {
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  const agent = await EmbeddedAgent.start({ ...options, provider: () => { notify(); return new Promise(() => {}); } });
  t.after(() => agent.close());
  const session = await agent.createSession();
  const run = await session.run("wait");
  await started;
  await run.cancel();
  assert.equal((await run.wait()).status, "cancelled");
});
