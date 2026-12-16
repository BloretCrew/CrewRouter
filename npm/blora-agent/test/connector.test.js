const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { execFileSync, spawn } = require("node:child_process");
const { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");

const pkgRoot = path.resolve(__dirname, "..");
const pkgJson = require(path.join(pkgRoot, "package.json"));

function runBin(binPath, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(binPath, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("exit", (code, signal) => {
      resolve({ code, signal, stdout, stderr, output: stdout + stderr });
    });
  });
}

function encodeWsText(obj) {
  const payload = Buffer.from(JSON.stringify(obj), "utf8");
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function encodeWsClose(code = 1000, reason = "") {
  const reasonBuf = Buffer.from(reason, "utf8");
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
}

function decodeWsFrames(buffer, onMessage) {
  while (buffer.length >= 2) {
    const b0 = buffer[0];
    const b1 = buffer[1];
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buffer.length < 4) break;
      len = buffer.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      break;
    }
    const maskLen = masked ? 4 : 0;
    if (buffer.length < offset + maskLen + len) break;
    let payload = buffer.subarray(offset + maskLen, offset + maskLen + len);
    if (masked) {
      const mask = buffer.subarray(offset, offset + 4);
      payload = Buffer.from(payload);
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    }
    buffer = buffer.subarray(offset + maskLen + len);
    if (opcode === 0x1) {
      try {
        onMessage(JSON.parse(payload.toString("utf8")));
      } catch {}
    }
  }
  return buffer;
}

async function startMockDaemonHttp(t, daemonToken = "dmn_control_secret_xyz") {
  const deniedApprovals = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        service: "blora-daemon",
        protocol_version: 1,
        status: "ready",
        capabilities: [
          "sessions.read",
          "sessions.create",
          "runs.status",
          "events.history",
          "runs.cancel_by_request",
        ],
      }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${daemonToken}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (url.pathname === "/api/sessions" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: "ses_1", title: "Demo", status: "idle", last_sequence: 0 }]));
      return;
    }
    if (url.pathname === "/api/sessions/ses_1" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ses_1", last_sequence: 0, transcript: [], pending_input: null }));
      return;
    }
    if (url.pathname === "/api/sessions/ses_1/events/history" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ events: [], after: 0, next_after: 0, has_more: false }));
      return;
    }
    if (url.pathname === "/api/approvals" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([
        { id: "apr_pending_1", session_id: "ses_1", run_id: "run_1", status: "pending", capability: "shell.exec", summary: "ls" },
      ]));
      return;
    }
    if (url.pathname === "/api/approvals/apr_pending_1/resolve" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += String(chunk); });
      req.on("end", () => {
        try {
          deniedApprovals.push(JSON.parse(body));
        } catch {}
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ resolved: "apr_pending_1", allow: false }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections?.();
    server.close();
  });

  const { port } = server.address();
  const bloraHome = mkdtempSync(path.join(tmpdir(), "blora-dmn-home-"));
  t.after(() => rmSync(bloraHome, { recursive: true, force: true }));
  mkdirSync(bloraHome, { recursive: true, mode: 0o700 });
  writeFileSync(
    path.join(bloraHome, "daemon.json"),
    JSON.stringify({
      service: "blora-daemon",
      protocol_version: 1,
      endpoint: `127.0.0.1:${port}`,
    }) + "\n",
    { mode: 0o600 },
  );
  writeFileSync(path.join(bloraHome, "daemon.control"), daemonToken, { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(bloraHome, 0o700);
    chmodSync(path.join(bloraHome, "daemon.json"), 0o600);
    chmodSync(path.join(bloraHome, "daemon.control"), 0o600);
  }

  return {
    bloraHome,
    endpoint: `http://127.0.0.1:${port}`,
    daemonToken,
    deniedApprovals,
  };
}

async function startMockCrewRouterServer(t, { connectorToken, onConnection }) {
  const sockets = new Set();
  const server = createServer((req, res) => {
    if (req.url === "/api/connectors/pair" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += String(chunk); });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          connectorId: "conn_e2e_1",
          token: connectorToken,
          name: parsed.name,
        }));
      });
      return;
    }
    res.writeHead(404).end();
  });

  server.on("upgrade", (req, socket) => {
    if (req.headers.authorization !== `Bearer ${connectorToken}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));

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

    let buf = Buffer.alloc(0);
    const messages = [];
    socket.on("data", (chunk) => {
      buf = decodeWsFrames(Buffer.concat([buf, chunk]), (msg) => {
        messages.push(msg);
        if (msg.method === "hello" && msg.id) {
          socket.write(encodeWsText({
            jsonrpc: "2.0",
            id: msg.id,
            result: { accepted: true },
          }));
        }
      });
    });

    onConnection?.({ req, socket, messages });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    server.close();
  });

  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}/api/connectors/ws`,
  };
}

test("fresh single-package install, help, blora-connector alias, pair/status/doctor/logout, and background lifecycle", async (t) => {
  const packDir = mkdtempSync(path.join(tmpdir(), "blora-pack-"));
  const consumerDir = mkdtempSync(path.join(tmpdir(), "blora-consumer-"));
  const userHome = mkdtempSync(path.join(tmpdir(), "blora-user-home-"));
  t.after(() => {
    rmSync(packDir, { recursive: true, force: true });
    rmSync(consumerDir, { recursive: true, force: true });
    rmSync(userHome, { recursive: true, force: true });
  });

  const npmCacheDir = path.join(packDir, "npm-cache");
  const tarballName = execFileSync("npm", ["pack", pkgRoot, "--pack-destination", packDir], {
    encoding: "utf8",
    env: { ...process.env, npm_config_cache: npmCacheDir },
  }).trim().split(/\r?\n/).pop();
  const tarballPath = path.join(packDir, tarballName);

  // Verify lightweight package without 37MB worker binary
  const tarballSize = statSync(tarballPath).size;
  assert.ok(tarballSize < 256 * 1024, `expected compact package tarball, got ${tarballSize} bytes`);

  const tarList = execFileSync("tar", ["-tzf", tarballPath], { encoding: "utf8" });
  assert.ok(tarList.includes("package/bin/blora.js"));
  assert.ok(tarList.includes("package/bin/blora-connector.js"));
  assert.ok(tarList.includes("package/connector/connector-cli/cli.js"));
  assert.ok(tarList.includes("package/connector/connector-host.js"));
  assert.ok(tarList.includes("package/connector/local.js"));
  assert.ok(!tarList.includes("blora-agent-worker"), "must not bundle 37MB worker binary");

  // Offline fresh install of single package
  execFileSync(
    "npm",
    ["install", "--prefix", consumerDir, "--offline", "--no-audit", "--no-fund", tarballPath],
    {
      env: { ...process.env, BLORA_SKIP_BINARY_DOWNLOAD: "1", npm_config_cache: npmCacheDir },
      stdio: "pipe",
    },
  );

  const bloraBin = path.join(consumerDir, "node_modules", ".bin", "blora");
  const aliasBin = path.join(consumerDir, "node_modules", ".bin", "blora-connector");
  assert.ok(existsSync(bloraBin));
  assert.ok(existsSync(aliasBin));

  // Verify --help and --version on both blora and blora-connector
  const helpRes = await runBin(bloraBin, ["--help"], { HOME: userHome });
  assert.equal(helpRes.code, 0);
  assert.ok(helpRes.output.includes("blora connect pair"));
  assert.ok(helpRes.output.includes("blora connect start --background"));
  assert.ok(helpRes.output.includes("npm install -g @bloret-crew/blora-agent"));

  const connectHelpRes = await runBin(bloraBin, ["connect", "--help"], { HOME: userHome });
  assert.equal(connectHelpRes.code, 0);
  assert.ok(connectHelpRes.output.includes("blora connect stop"));

  const verBlora = await runBin(bloraBin, ["connect", "--version"], { HOME: userHome });
  assert.equal(verBlora.code, 0);
  assert.equal(verBlora.stdout.trim(), pkgJson.version);

  const verAlias = await runBin(aliasBin, ["--version"], { HOME: userHome });
  assert.equal(verAlias.code, 0);
  assert.equal(verAlias.stdout.trim(), pkgJson.version);

  // Start mock daemon & CrewRouter
  const daemon = await startMockDaemonHttp(t, "dmn_control_secret_only_local");
  const connectorToken = "crc_e2e_secret_token_123456789";
  let wsConnections = 0;
  let activeSocket = null;
  let lastAuth = null;

  const router = await startMockCrewRouterServer(t, {
    connectorToken,
    onConnection({ req, socket }) {
      wsConnections++;
      activeSocket = socket;
      lastAuth = req.headers.authorization;
    },
  });

  // 1. Pair (must save 0600 and NOT auto-connect)
  const baseEnv = { HOME: userHome, BLORA_HOME: daemon.bloraHome };
  const pairRes = await runBin(
    bloraBin,
    ["connect", "pair", "--server", router.baseUrl, "--code", "PAIR-999", "--name", "e2e-box"],
    baseEnv,
  );
  assert.equal(pairRes.code, 0, pairRes.output);
  assert.equal(wsConnections, 0, "pair must not auto-connect by default");
  assert.ok(pairRes.output.includes("默认不自动外连"));
  assert.ok(!pairRes.output.includes(connectorToken));

  const cfgPath = path.join(userHome, ".config", "blora", "connector.json");
  if (process.platform !== "win32") {
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
  }

  // 2. Status & Doctor via blora connect and blora-connector alias
  const statusRes = await runBin(bloraBin, ["connect", "status"], baseEnv);
  assert.equal(statusRes.code, 0, statusRes.output);
  assert.ok(statusRes.output.includes("后台进程: 未运行"), statusRes.output);
  assert.ok(statusRes.output.includes("本机 Daemon: 已连接"), statusRes.output);

  const aliasStatusRes = await runBin(aliasBin, ["status"], baseEnv);
  assert.equal(aliasStatusRes.code, 0, aliasStatusRes.output);
  assert.ok(aliasStatusRes.output.includes("conn_e2e_1"));

  const doctorRes = await runBin(bloraBin, ["connect", "doctor"], baseEnv);
  assert.equal(doctorRes.code, 0, doctorRes.output);
  assert.ok(doctorRes.output.includes("[PASS] 本机 Daemon 可达"));

  // 3. Daemon unreachable fails closed for both foreground and --background
  const badDaemonEnv = { HOME: userHome, BLORA_HOME: path.join(userHome, "missing-daemon") };
  const unavailFg = await runBin(bloraBin, ["connect", "start"], badDaemonEnv);
  assert.equal(unavailFg.code, 1);
  assert.ok(unavailFg.output.includes("blora daemon start --background"));

  const unavailBg = await runBin(bloraBin, ["connect", "start", "--background"], badDaemonEnv);
  assert.equal(unavailBg.code, 1);
  assert.ok(unavailBg.output.includes("blora daemon start --background"));

  // 4. Background start -> status -> duplicate start rejected -> disconnect reconnect -> graceful stop
  const bgStart = await runBin(bloraBin, ["connect", "start", "--background"], baseEnv);
  assert.equal(bgStart.code, 0, bgStart.output);
  assert.ok(bgStart.output.includes("连接器已在后台启动"));

  for (let i = 0; i < 60 && wsConnections < 1; i++) {
    await delay(50);
  }
  assert.equal(wsConnections, 1);
  assert.equal(lastAuth, `Bearer ${connectorToken}`);

  const pidPath = path.join(userHome, ".config", "blora", "connector.pid");
  const logPath = path.join(userHome, ".config", "blora", "connector.log");
  assert.ok(existsSync(pidPath));
  assert.ok(existsSync(logPath));
  if (process.platform !== "win32") {
    assert.equal(statSync(pidPath).mode & 0o777, 0o600);
    assert.equal(statSync(logPath).mode & 0o777, 0o600);
  }

  const runningStatus = await runBin(bloraBin, ["connect", "status"], baseEnv);
  assert.equal(runningStatus.code, 0);
  assert.ok(runningStatus.output.includes("后台进程: 运行中"));

  const dupStart = await runBin(bloraBin, ["connect", "start", "--background"], baseEnv);
  assert.equal(dupStart.code, 1);
  assert.ok(dupStart.output.includes("已在后台运行"));

  // Trigger transient disconnect and verify reconnect
  activeSocket.destroy();
  for (let i = 0; i < 80 && wsConnections < 2; i++) {
    await delay(50);
  }
  assert.ok(wsConnections >= 2, `expected automatic reconnect, got ${wsConnections}`);

  // Send a pending.list or wait briefly so host tracks apr_pending_1, then stop gracefully
  await delay(350);
  const stopRes = await runBin(bloraBin, ["connect", "stop"], baseEnv);
  assert.equal(stopRes.code, 0, stopRes.output);
  assert.ok(stopRes.output.includes("已停止后台连接器"), `stopRes=${stopRes.output}\nlog=${readFileSync(logPath, "utf8")}`);
  assert.ok(!existsSync(pidPath), "PID file must be removed on stop");

  const stoppedStatus = await runBin(bloraBin, ["connect", "status"], baseEnv);
  assert.equal(stoppedStatus.code, 0);
  assert.ok(stoppedStatus.output.includes("后台进程: 未运行"));

  // 5. Token revoked (WS 1008) stops background worker without reconnecting
  let revokedSocket = null;
  const revokedRouter = await startMockCrewRouterServer(t, {
    connectorToken,
    onConnection({ socket }) {
      revokedSocket = socket;
      setTimeout(() => {
        socket.write(encodeWsClose(1008, "token revoked"));
        socket.end();
      }, 30);
    },
  });

  const revokedEnv = {
    ...baseEnv,
    BLORA_CONNECTOR_WS_URL: revokedRouter.wsUrl,
  };
  const revokedStart = await runBin(bloraBin, ["connect", "start", "--background"], revokedEnv);
  assert.equal(revokedStart.code, 0, revokedStart.output);
  for (let i = 0; i < 60 && existsSync(pidPath); i++) {
    await delay(50);
  }
  assert.ok(!existsSync(pidPath), "revoked connector must exit and clean up PID file");
  assert.ok(readFileSync(logPath, "utf8").includes("1008"));
  assert.ok(revokedSocket);

  // 6. Logout cleans config
  const logoutRes = await runBin(bloraBin, ["connect", "logout"], baseEnv);
  assert.equal(logoutRes.code, 0);
  assert.ok(!existsSync(cfgPath));
});
