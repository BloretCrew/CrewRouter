import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgent } from "@bloret-crew/blora-agent-sdk";

assert.ok(!process.env.BLORA_BIN);
await assert.rejects(openAgent(), /explicit mode/);
const workspace = await mkdtemp(join(tmpdir(), "blora-npm-smoke-"));
const options = { mode: "managed", profile: "full", workspace,
  persistence: { kind: "file", path: join(workspace, "sessions.sqlite") },
  callbacks: { approval: "manual" }, requestTimeoutMs: 15_000,
};
const tool = (name, args) => ({ finish_reason: "tool_calls",
  tool_calls: [{ id: `smoke_${name}`, name, arguments: JSON.stringify(args) }],
});
let agent;
try {
  const approvals = [];
  agent = await openAgent({ ...options, onApproval: request => { approvals.push(request); return true; },
    provider: { kind: "scripted", completions: [
      tool("write_file", { path: "hello.txt", contents: "managed runtime" }),
      tool("shell", { command: "echo smoke" }), { text: "done", finish_reason: "stop" },
    ] },
  });
  const session = await agent.createSession();
  const run = await session.run("Verify managed tools");
  let text = "";
  for await (const event of run.events()) if (event.type === "assistant.delta") text += event.payload.text;
  assert.equal((await run.wait()).status, "completed");
  assert.equal(text, "done");
  assert.equal(await readFile(join(workspace, "hello.txt"), "utf8"), "managed runtime");
  assert.ok(approvals.length >= 1);
  assert.ok((await session.events()).some(event => event.type === "tool.completed" && event.payload.tool === "shell" && event.payload.ok));
  await agent.close();
  agent = await openAgent({ ...options, provider: { kind: "scripted", completions: [] } });
  const reopened = await agent.openSession(session.id);
  assert.equal((await reopened.events(0, { limit: 1 })).length, 1);
  assert.ok((await reopened.events()).some(event => event.type === "run.completed"));
} finally {
  await agent?.close();
  await rm(workspace, { recursive: true, force: true });
}
