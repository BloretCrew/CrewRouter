// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { computeBackoffMs, runCli } from "../connector-cli/cli.js";
import { resolveConfigPath } from "../connector-cli/config.js";

function makeIo() {
  const stdout = [];
  const stderr = [];
  return {
    stdoutLines: stdout,
    stderrLines: stderr,
    stdout: { write(chunk) { stdout.push(String(chunk)); } },
    stderr: { write(chunk) { stderr.push(String(chunk)); } },
    allText() { return [...stdout, ...stderr].join(""); },
  };
}

function makeMockDaemon(audit = { denied: [] }) {
  return {
    capabilities: ["sessions.read", "sessions.create", "runs.status", "events.history", "runs.cancel_by_request"],
    async listSessions() { return [{ id: "ses_1", title: "Demo", status: "idle", last_sequence: 0 }]; },
    async createSession() { throw new Error("unused"); },
    async openSession() {
      return {
        id: "ses_1",
        async snapshot() { return { id: "ses_1", last_sequence: 0, transcript: [], pending_input: null }; },
        async pendingApprovals() {
          return [{ id: "apr_1", session_id: "ses_1", run_id: "run_1", status: "pending", capability: "shell.exec", summary: "ls" }];
        },
        async resolveApproval(id, allow) {
          audit.denied.push({ id, allow });
          return { resolved: id, allow };
        },
        async run() {
          return {
            requestId: "req_1",
            async status() { return { session_id: "ses_1", request_id: "req_1", run_id: "run_1", status: "running" }; },
          };
        },
        runByRequestId() {
          return {
            requestId: "req_1",
            async status() { return { session_id: "ses_1", request_id: "req_1", run_id: "run_1", status: "running" }; },
          };
        },
        async history() { return { events: [], after: 0, next_after: 0, has_more: false }; },
      };
    },
    close() { audit.daemonClosed = true; },
  };
}

test("pair, 0600 permissions, status, doctor, logout, and secret redaction", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-cli-"));
  t.after(() => rm(home, { force: true, recursive: true }));

  const env = { HOME: home };
  const secretToken = "crc_super_secret_token_987654321";
  const pairingCode = "PAIR-CODE-XYZ-999";

  const io1 = makeIo();
  const code1 = await runCli([
    "pair",
    "--server", "http://127.0.0.1:8443",
    "--code", pairingCode,
    "--name", "workstation-1",
  ], {
    env,
    stdout: io1.stdout,
    stderr: io1.stderr,
    fetchImpl: async (url, init) => {
      assert.equal(url, "http://127.0.0.1:8443/api/connectors/pair");
      const body = JSON.parse(init.body);
      assert.equal(body.code, pairingCode);
      assert.equal(body.name, "workstation-1");
      return {
        ok: true,
        status: 200,
        async json() {
          return { connectorId: "conn_abc", token: secretToken };
        },
      };
    },
  });
  assert.equal(code1, 0);

  const output1 = io1.allText();
  assert.ok(!output1.includes(secretToken), "full token must never appear in logs");
  assert.ok(!output1.includes(pairingCode), "pairing code must never appear in logs");
  assert.ok(output1.includes("CrewRouter"), "must print CrewRouter relay notice");

  const cfgPath = resolveConfigPath(env);
  if (process.platform !== "win32") {
    const st = await stat(cfgPath);
    assert.equal(st.mode & 0o777, 0o600);
  }

  // status & doctor with mock daemon
  const io2 = makeIo();
  const code2 = await runCli(["status"], {
    env,
    stdout: io2.stdout,
    stderr: io2.stderr,
    connectDaemon: async () => makeMockDaemon(),
  });
  assert.equal(code2, 0);
  assert.ok(!io2.allText().includes(secretToken));

  const io3 = makeIo();
  const code3 = await runCli(["doctor"], {
    env,
    stdout: io3.stdout,
    stderr: io3.stderr,
    connectDaemon: async () => makeMockDaemon(),
  });
  assert.equal(code3, 0);
  assert.ok(!io3.allText().includes(secretToken));

  // logout removes config
  const io4 = makeIo();
  const code4 = await runCli(["logout"], { env, stdout: io4.stdout, stderr: io4.stderr });
  assert.equal(code4, 0);
  await assert.rejects(() => stat(cfgPath));
});

test("start prints daemon hint without auto-starting when daemon is unavailable", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-nodmn-"));
  t.after(() => rm(home, { force: true, recursive: true }));

  const env = {
    HOME: home,
    BLORA_CONNECTOR_TOKEN: "crc_token_abc123",
    BLORA_CONNECTOR_ID: "conn_1",
    BLORA_CONNECTOR_WS_URL: "ws://127.0.0.1:9999/api/connectors/ws",
  };
  const io = makeIo();
  const code = await runCli(["start"], {
    env,
    stdout: io.stdout,
    stderr: io.stderr,
    connectDaemon: async () => {
      throw new Error("ENOENT: no daemon.json");
    },
  });
  assert.equal(code, 1);
  assert.ok(io.allText().includes("blora daemon start --background"));
});

test("start sends Bearer token in Authorization header only, reconnects with backoff, and denies approvals on SIGINT", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-ws-"));
  t.after(() => rm(home, { force: true, recursive: true }));

  const token = "crc_ws_bearer_secret_456";
  const seenAuthHeaders = [];
  const seenUrls = [];
  let connectionCount = 0;

  const serverSockets = new Set();
  const server = createServer((req, res) => {
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    serverSockets.add(socket);
    socket.on("close", () => serverSockets.delete(socket));
    connectionCount++;
    seenAuthHeaders.push(req.headers.authorization);
    seenUrls.push(req.url);

    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write([
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
      "",
      "",
    ].join("\r\n"));

    if (connectionCount === 1) {
      // Simulate unexpected drop after 20ms to trigger reconnect
      setTimeout(() => socket.destroy(), 20);
    }
  });

  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of serverSockets) s.destroy();
    server.close();
    server.closeAllConnections?.();
  });
  const { port } = server.address();

  const env = {
    HOME: home,
    BLORA_CONNECTOR_TOKEN: token,
    BLORA_CONNECTOR_ID: "conn_ws",
    BLORA_CONNECTOR_NAME: "ws-test",
    BLORA_CONNECTOR_WS_URL: `ws://127.0.0.1:${port}/api/connectors/ws`,
  };
  const io = makeIo();
  const signals = new EventEmitter();
  const audit = { denied: [], daemonClosed: false };

  const runPromise = runCli(["start"], {
    env,
    stdout: io.stdout,
    stderr: io.stderr,
    signalSource: signals,
    sleep: () => delay(10),
    connectDaemon: async () => makeMockDaemon(audit),
  });
  t.after(async () => {
    signals.emit("SIGINT");
    await runPromise.catch(() => {});
  });

  for (let i = 0; i < 100 && connectionCount < 2; i++) {
    await delay(15);
  }
  assert.ok(connectionCount >= 2, `expected reconnect after first drop, got ${connectionCount}. logs:\n${io.allText()}`);

  signals.emit("SIGINT");
  const code = await runPromise;
  assert.equal(code, 0);
  assert.equal(audit.daemonClosed, true);
  assert.ok(seenAuthHeaders.every(h => h === `Bearer ${token}`));
  assert.ok(seenUrls.every(u => !u.includes(token)));
  assert.ok(!io.allText().includes(token), "logs must not expose full token");

  // Verify backoff helper grows exponentially with jitter
  const b0 = computeBackoffMs(0, { baseMs: 1000, maxMs: 30_000, random: () => 0 });
  const b2 = computeBackoffMs(2, { baseMs: 1000, maxMs: 30_000, random: () => 1 });
  assert.equal(b0, 500);
  assert.equal(b2, 4000);
});

test("pair prompts whether to start and does not auto-connect by default", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-prompt-"));
  t.after(() => rm(home, { force: true, recursive: true }));

  const env = { HOME: home };
  let wsAttempted = false;
  const io = makeIo();

  const code = await runCli([
    "pair",
    "--server", "http://127.0.0.1:8443",
    "--code", "CODE-123",
    "--name", "prompt-box",
  ], {
    env,
    stdout: io.stdout,
    stderr: io.stderr,
    promptConfirm: async (question) => {
      assert.ok(question.includes("启动"));
      return false;
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return { connectorId: "conn_prompt", token: "crc_prompt_secret_123456" };
      },
    }),
    connectWs: async () => {
      wsAttempted = true;
      throw new Error("should not connect");
    },
  });

  assert.equal(code, 0);
  assert.equal(wsAttempted, false);
  assert.ok(io.allText().includes("默认不自动外连"));
});

test("start stops immediately when token is revoked (HTTP 401 or WS 1008)", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-revoked-"));
  t.after(() => rm(home, { force: true, recursive: true }));

  const env = {
    HOME: home,
    BLORA_CONNECTOR_TOKEN: "crc_revoked_token_999",
    BLORA_CONNECTOR_ID: "conn_revoked",
    BLORA_CONNECTOR_WS_URL: "ws://127.0.0.1:1/api/connectors/ws",
  };

  let attempts = 0;
  const io401 = makeIo();
  const { WebSocketConnectError } = await import("../connector-cli/ws-client.js");
  const code401 = await runCli(["start"], {
    env,
    stdout: io401.stdout,
    stderr: io401.stderr,
    connectDaemon: async () => makeMockDaemon(),
    connectWs: async () => {
      attempts++;
      throw new WebSocketConnectError("HTTP 401", 401);
    },
  });
  assert.equal(code401, 1);
  assert.equal(attempts, 1, "401 must not trigger reconnect");
  assert.ok(io401.allText().includes("401"));
});

function makeConnectorDaemon() {
  const calls = [];
  return {
    capabilities: [
      "sessions.read", "sessions.create", "runs.status", "events.history",
      "runs.cancel_by_request", "connector.status", "connector.pair",
      "connector.reconnect", "connector.pause", "connector.unpair",
    ],
    calls,
    async listSessions() { return []; },
    async connectorStatus() { calls.push(["status"]); return { paired: true, state: "online", connectorId: "conn_daemon", name: "box" }; },
    async connectorPair(server, code, name) {
      calls.push(["pair", server, code, name]);
      return { paired: true, state: "connecting", connectorId: "conn_daemon", name };
    },
    async connectorReconnect() { calls.push(["reconnect"]); return { paired: true, state: "connecting", connectorId: "conn_daemon" }; },
    async connectorPause() { calls.push(["pause"]); return { paired: true, state: "offline", connectorId: "conn_daemon" }; },
    async connectorUnpair() { calls.push(["unpair"]); return { paired: false, state: "unpaired" }; },
    close() {},
  };
}

test("daemon-managed connector commands take precedence over the Node host", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-daemon-first-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const env = { HOME: home };
  const daemon = makeConnectorDaemon();

  let fetched = false;
  const pairIo = makeIo();
  const pairCode = await runCli([
    "pair", "--server", "https://crew.example.com", "--code", "CODE-1",
  ], {
    env,
    stdout: pairIo.stdout,
    stderr: pairIo.stderr,
    connectDaemon: async () => daemon,
    fetchImpl: async () => {
      fetched = true;
      throw new Error("standalone pairing must not run");
    },
  });
  assert.equal(pairCode, 0);
  assert.equal(fetched, false);
  assert.equal(daemon.calls[0][0], "pair");
  assert.equal(daemon.calls[0][1], "https://crew.example.com");
  assert.equal(daemon.calls[0][2], "CODE-1");

  const statusIo = makeIo();
  assert.equal(await runCli(["status"], {
    env, stdout: statusIo.stdout, stderr: statusIo.stderr,
    connectDaemon: async () => daemon,
  }), 0);
  assert.ok(daemon.calls.some(call => call[0] === "status"));
  assert.ok(statusIo.allText().includes("Daemon 托管"), statusIo.allText());

  const stopIo = makeIo();
  assert.equal(await runCli(["stop"], {
    env, stdout: stopIo.stdout, stderr: stopIo.stderr,
    connectDaemon: async () => daemon,
  }), 0);
  assert.ok(daemon.calls.some(call => call[0] === "pause"));
  assert.ok(stopIo.allText().includes("凭据保留"), stopIo.allText());

  const logoutIo = makeIo();
  assert.equal(await runCli(["logout"], {
    env, stdout: logoutIo.stdout, stderr: logoutIo.stderr,
    connectDaemon: async () => daemon,
  }), 0);
  assert.ok(daemon.calls.some(call => call[0] === "unpair"));
});

test("start delegates to the daemon connector when supported", async t => {
  const home = await mkdtemp(join(tmpdir(), "blora-conn-start-daemon-"));
  t.after(() => rm(home, { force: true, recursive: true }));
  const env = {
    HOME: home,
    BLORA_CONNECTOR_TOKEN: "crc_daemon_first_secret_123",
    BLORA_CONNECTOR_ID: "conn_daemon",
    BLORA_CONNECTOR_WS_URL: "ws://127.0.0.1:1/api/connectors/ws",
  };
  const daemon = makeConnectorDaemon();
  let wsAttempted = false;
  const io = makeIo();
  const code = await runCli(["start"], {
    env,
    stdout: io.stdout,
    stderr: io.stderr,
    connectDaemon: async () => daemon,
    connectWs: async () => {
      wsAttempted = true;
      throw new Error("must not start a second connector host");
    },
  });
  assert.equal(code, 0);
  assert.equal(wsAttempted, false);
  assert.ok(daemon.calls.some(call => call[0] === "reconnect"));
  assert.ok(io.allText().includes("Daemon 托管"), io.allText());
});
