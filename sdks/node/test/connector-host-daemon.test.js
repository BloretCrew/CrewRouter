// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createConnectorHost } from "../connector-host.js";
import { DaemonAgent } from "../local.js";
import { modelEnv, startFakeModelServer } from "./fake-model-server.js";

const binary = process.env.BLORA_DAEMON_BIN;

test("ConnectorHost bridges a real daemon-backed provider", {
  skip: !binary || process.platform === "win32",
  timeout: 20_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "blora-connector-daemon-"));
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

  let daemon;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      daemon = await DaemonAgent.connect({ mode: "local", home });
      break;
    } catch (error) {
      if (attempt === 99 || child.exitCode !== null) throw error;
      await delay(50);
    }
  }
  t.after(() => daemon.close());

  const messageHandlers = new Set();
  const closeHandlers = new Set();
  const sent = [];
  const transport = {
    send(m) { sent.push(m); },
    onMessage(fn) { messageHandlers.add(fn); return () => messageHandlers.delete(fn); },
    onClose(fn) { closeHandlers.add(fn); return () => closeHandlers.delete(fn); },
    close() {},
  };

  const host = createConnectorHost({
    daemon,
    transport,
    connector: { id: "conn_real", name: "real-daemon-test" },
    limits: { heartbeatMs: 0, pollMs: 50 },
  });
  t.after(() => host.close());
  await host.start();

  const rpc = async (id, method, params = {}) => {
    for (const fn of messageHandlers) fn({ type: "request", id, method, params });
    for (let i = 0; i < 200; i++) {
      const hit = sent.find(m => m.type === "response" && m.id === id);
      if (hit) return hit;
      await delay(25);
    }
    throw new Error(`timeout ${method}`);
  };

  const created = await rpc("1", "sessions.create", { title: "Real daemon" });
  assert.equal(created.ok, true);
  const sessionId = created.result.sessionId;

  const file = { sessionId, path: "test #你好.txt" };
  const write = await rpc("write", "files.write", { ...file, contents: "abc", expectedRevision: "absent" });
  assert.equal(write.ok, true, JSON.stringify(write.error));
  const listing = await rpc("list", "files.list", { sessionId });
  assert.ok(listing.result.entries.some(entry => entry.name === file.path));
  const read = await rpc("read", "files.read", file);
  assert.equal(read.result.contents, "abc");
  assert.equal(read.result.revision, write.result.revision);
  const stale = await rpc("stale", "files.write", { ...file, contents: "", expectedRevision: "absent" });
  assert.equal(stale.error.code, "revision_conflict");
  assert.equal((await rpc("escape", "files.read", { sessionId, path: "../outside" })).ok, false);
  assert.deepEqual((await rpc("processes", "processes.list", { sessionId })).result.processes, []);
  const main = await rpc("open", "sessions.open", { sessionId });
  assert.ok(main.result.workspaceId);
  const side = await rpc("side", "sessions.create", { workspaceId: main.result.workspaceId, mode: "code" });
  assert.equal(side.result.workspaceId, main.result.workspaceId);
  assert.notEqual(side.result.sessionId, sessionId);
  assert.equal((await rpc("history", "events.history", { sessionId })).ok, true);

  await rpc("2", "events.subscribe", { sessionId, after: 0 });
  const rejected = await rpc("3", "runs.start", {
    sessionId,
    requestId: "req_mock",
    prompt: "Say hello",
    options: { mock: true },
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error.message, /Unsupported run option: mock/);
  const started = await rpc("4", "runs.start", {
    sessionId,
    requestId: "req_real_1",
    prompt: "Say hello",
  });
  assert.equal(started.ok, true);

  for (let i = 0; i < 100; i++) {
    const st = await rpc(`st_${i}`, "runs.status", { sessionId, requestId: "req_real_1" });
    if (st.result.status === "succeeded") break;
    await delay(50);
  }

  const events = sent.filter(m => m.type === "event" && m.event === "run.event");
  assert.ok(events.length > 0);
  for (let i = 0; i < events.length; i++) {
    assert.equal(events[i].payload.sequence, i + 1);
  }
});
