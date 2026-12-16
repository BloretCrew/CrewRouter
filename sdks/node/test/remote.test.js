import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as tlsServer } from "node:https";
import { createServer as tcpServer, connect } from "node:net";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { DaemonAgent } from "../index.js";
import { modelEnv, startFakeModelServer } from "./fake-model-server.js";

const binary = process.env.BLORA_DAEMON_BIN;

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

test("HTTPS client uses the dedicated gateway and refuses untrusted certificates", {
  skip: !binary || process.platform !== "linux", timeout: 25_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "blora-remote-sdk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = join(dir, "tls.key");
  const cert = join(dir, "tls.pem");
  execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
    "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  const home = join(dir, "home");
  const workspace = join(dir, "workspace");
  await mkdir(workspace);
  const createUser = name => execFileSync(binary, ["--home", home, "user", "add", name], { encoding: "utf8" })
    .match(/token=(blt_[\w]+)/)[1];
  const token = createUser("sdk-fixture");
  const otherToken = createUser("sdk-other-fixture");
  const reserve = tcpServer();
  const upstream = await listen(reserve);
  await new Promise(resolve => reserve.close(resolve));
  const modelBaseUrl = await startFakeModelServer(t);
  const gateway = spawn(binary, ["--home", home, "gateway", "--sdk-only", "--workspace", workspace,
    "--bind", `127.0.0.1:${upstream}`], {
    env: { ...process.env, ...modelEnv(modelBaseUrl) },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(gateway, "exit");
  t.after(async () => { gateway.kill("SIGKILL"); await exited; });
  for (let attempt = 0; ; attempt++) {
    const socket = connect(upstream, "127.0.0.1");
    try { await once(socket, "connect"); break; }
    catch (error) { if (attempt >= 100 || gateway.exitCode !== null) throw error; await delay(25); }
    finally { socket.destroy(); }
  }
  const proxy = tlsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    assert.ok(req.url.startsWith("/api/sdk/v1/"));
    const next = request({ host: "127.0.0.1", port: upstream, path: req.url,
      method: req.method, headers: req.headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
    });
    next.on("error", () => res.destroy());
    res.on("close", () => next.destroy());
    req.pipe(next);
  });
  const port = await listen(proxy);
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const endpoint = `https://127.0.0.1:${port}`;
  await assert.rejects(DaemonAgent.connect({ mode: "remote", endpoint, getToken: () => token }),
    error => error.cause?.code === "DEPTH_ZERO_SELF_SIGNED_CERT");

  const program = `
    import assert from 'node:assert/strict';
    import { DaemonAgent } from ${JSON.stringify(new URL("../index.js", import.meta.url).href)};
    const endpoint = process.env.TEST_ENDPOINT;
    const remote = token => DaemonAgent.connect({ mode: 'remote', endpoint, getToken: () => token });
    await assert.rejects(remote('blt_wrong'), { status: 401 });
    const alice = await remote(process.env.TEST_TOKEN);
    const bob = await remote(process.env.TEST_OTHER_TOKEN);
    try {
      const session = await alice.createSession({ title: 'TLS SDK test' });
      await assert.rejects(bob.openSession(session.id), { status: 403 });
      const run = await session.run('hello');
      assert.equal((await run.wait()).status, 'succeeded');
      let cursor = 0;
      for await (const frame of session.events()) {
        assert.equal(frame.sequence, ++cursor);
        if (frame.type === 'run.completed') break;
      }
      for await (const frame of session.events({ after: cursor - 1 })) {
        assert.equal(frame.sequence, cursor);
        break;
      }
    } finally { alice.close(); bob.close(); }
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program], {
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, TEST_ENDPOINT: endpoint, TEST_TOKEN: token, TEST_OTHER_TOKEN: otherToken },
    stdio: ["ignore", "inherit", "inherit"],
  });
  t.after(() => child.kill("SIGKILL"));
  const [code] = await once(child, "exit");
  assert.equal(code, 0);
});
