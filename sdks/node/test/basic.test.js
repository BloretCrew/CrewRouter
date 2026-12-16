// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, openAgent } from "../index.js";

const binaryPath = process.env.BLORA_BIN;

test("openAgent requires an explicit mode", async () => {
  await assert.rejects(openAgent(), /requires an explicit mode/);
  await assert.rejects(openAgent({ mode: "automatic" }), /unsupported agent mode/);
});

test("missing executable reports an SDK error instead of an unhandled child error", async () => {
  await assert.rejects(Agent.start({ binaryPath: join(tmpdir(), "blora-sdk-nonexistent", "blora") }), /CLI not found/);
});

test("default provider initializes from the environment", async () => {
  const { PassThrough } = await import("node:stream");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let initialize;
  stdin.on("data", chunk => {
    const message = JSON.parse(String(chunk));
    initialize = message;
    stdout.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result: { protocolVersion: "1.0", eventSchemaVersion: 1 },
    })}\n`);
  });
  const child = { stdin, stdout, pid: 1, kill() {}, on() {}, once() {} };
  const agent = new Agent(child, {});
  const result = await agent.initialize();
  assert.equal(result.protocolVersion, "1.0");
  assert.deepEqual(initialize.params.provider, { kind: "env" });
});

test("basic scripted chat", async () => {
  const agent = await Agent.start({
    binaryPath,
    profile: "web",
    provider: {
      kind: "scripted",
      completions: [{ text: "hello from node", finish_reason: "stop" }],
    },
  });
  const session = await agent.createSession();
  const run = await session.run("hi");
  let text = "";
  for await (const event of run.events()) {
    if (event.type === "assistant.delta") text += event.payload.text ?? "";
  }
  const outcome = await run.wait();
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.finalText, "hello from node");
  assert.equal(text, "hello from node");
  await agent.close();
});

test("managed transport accepts an explicit OpenAI-compatible provider", { timeout: 8000 }, async t => {
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push({ path: request.url, ...JSON.parse(Buffer.concat(chunks)) });
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    response.end('data: {"choices":[{"index":0,"delta":{"content":"external fixture"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const agent = await openAgent({ mode: "managed", binaryPath, profile: "web", provider: {
    kind: "openai-compatible", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "fixture", model: "generic-model",
  } });
  try {
    const run = await (await agent.createSession()).run("hello");
    assert.equal((await run.wait({ timeoutMs: 5000 })).finalText, "external fixture");
    assert.equal(requests[0]?.path, "/v1/chat/completions");
    assert.equal(requests[0]?.model, "generic-model");
  } finally { await agent.close(); }
});

test("single completion returns tool calls without dispatching them", async () => {
  const agent = await Agent.start({
    binaryPath,
    profile: "web",
    provider: {
      kind: "scripted",
      completions: [{
        text: "reviewing",
        tool_calls: [{ id: "call_list", name: "list_models", arguments: "{}" }],
        input_tokens: 9,
        output_tokens: 3,
        cached_tokens: 2,
        finish_reason: "tool_calls",
      }],
    },
    tools: [{
      name: "list_models",
      readOnly: true,
      handler: async () => { throw new Error("must not dispatch in completion mode"); },
    }],
  });
  const result = await agent.completion({
    model: "test-model",
    messages: [{ role: "user", content: "list models" }],
    tools: [{ name: "list_models", description: "List models", parameters: { type: "object" } }],
  });
  assert.equal(result.completion.finish_reason, "tool_calls");
  assert.equal(result.completion.tool_calls[0].name, "list_models");
  assert.equal(result.completion.input_tokens, 9);
  assert.equal(result.completion.cached_tokens, 2);
  assert.ok(result.events.some((event) => event.type === "tool_call"));
  await agent.close();
});

test("host tool round-trip", async () => {
  const agent = await Agent.start({
    binaryPath,
    profile: "web",
    provider: {
      kind: "scripted",
      completions: [
        {
          tool_calls: [
            { id: "call_echo", name: "echo", arguments: '{"text":"hi"}' },
          ],
          finish_reason: "tool_calls",
        },
        { text: "done", finish_reason: "stop" },
      ],
    },
    tools: [
      {
        name: "echo",
        description: "Echo text",
        parameters: { type: "object", properties: { text: { type: "string" } } },
        readOnly: true,
        handler: async ({ text }) => {
          const session = await agent.createSession();
          await session.project();
          return `echo:${text}`;
        },
      },
    ],
  });
  const session = await agent.createSession();
  const run = await session.run("use echo");
  const outcome = await run.wait();
  assert.equal(outcome.status, "completed");
  assert.equal(outcome.finalText, "done");
  await agent.close();
});
