import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { DaemonAgent } from "../index.js";
import { modelEnv, startFakeModelServer } from "./fake-model-server.js";

const binary = process.env.BLORA_DAEMON_BIN;

test("two SDK clients attach to a real daemon-backed provider", {
  skip: !binary || process.platform === "win32", timeout: 20_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "blora-sdk-local-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const modelBaseUrl = await startFakeModelServer(t);
  const child = spawn(binary, ["--home", home, "--workspace", workspace,
    "daemon", "start", "--bind", "127.0.0.1:0"], {
    env: { ...process.env, ...modelEnv(modelBaseUrl) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const done = once(child, "exit");
  t.after(async () => {
    child.kill("SIGKILL");
    await done.catch(() => {});
    await rm(root, { force: true, recursive: true });
  });
  const options = { mode: "local", home };
  let first;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { first = await DaemonAgent.connect(options); break; }
    catch (error) {
      if (attempt === 99 || child.exitCode !== null) throw error;
      await delay(50);
    }
  }
  t.after(() => first.close());
  const second = await DaemonAgent.connect(options);
  t.after(() => second.close());
  const session = await first.createSession({ title: "SDK smoke test" });
  const observer = await second.openSession(session.id);
  const run = await session.run("Say hello");
  first.close();
  const result = await observer.runByRequestId(run.requestId).wait({ timeoutMs: 5000 });
  assert.equal(result.status, "succeeded");
  assert.ok(result.run_id);
  let cursor = 0;
  for await (const event of observer.events()) {
    assert.equal(event.sequence, ++cursor);
    if (event.type === "run.completed") break;
  }
  assert.ok(cursor > 1);
});
