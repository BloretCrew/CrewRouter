import assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createApplicationBackend } from "../application-backend.js";
import { BrowserAgent } from "../browser.js";

const binaryPath = process.env.BLORA_BIN;

async function fixture(t, provider, overrides = {}) {
  const directory = await mkdtemp(join(tmpdir(), "blora-browser-contract-"));
  const workspace = join(directory, "workspace");
  await mkdir(workspace);
  let backend;
  const clientModule = await readFile(process.env.BLORA_BROWSER_BUNDLE ?? new URL("../browser.js", import.meta.url));
  const server = createServer((request, response) => {
    if (request.url === "/browser.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      return response.end(clientModule);
    }
    if (request.url === "/contract") {
      response.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": "fixture=alice; HttpOnly; SameSite=Strict" });
      return response.end(`<!doctype html><body>
        <form><label>Prompt <input name="prompt" required></label><button disabled>Run</button></form>
        <output></output>
        <script type="module">
          import {BrowserAgent} from '/browser.js';
          const form = document.querySelector('form');
          const output = document.querySelector('output');
          form.addEventListener('submit', async event => {
            event.preventDefault();
            const agent = BrowserAgent.connect();
            try {
              const session = await agent.createSession({title:'Chromium smoke'});
              const run = await session.run(new FormData(form).get('prompt'), {requestId:'browser-hello'});
              const signal = AbortSignal.timeout(10000);
              for await (const event of session.events({signal})) {
                if (event.type === 'assistant.delta') output.value += event.payload.text;
                if (event.type === 'run.completed') break;
              }
              if ((await run.wait({signal})).status !== 'succeeded') throw new Error('Run failed');
              const restored = await agent.openSession(session.id);
              const snapshot = await restored.snapshot();
              if (!snapshot.transcript.some(item => item.text === output.value)) throw new Error('Missing transcript');
              await fetch('/result', {method:'POST', body:'PASS'});
            } catch (error) {
              await fetch('/result', {method:'POST', body:String(error)});
            } finally { agent.close(); }
          });
          form.querySelector('button').disabled = false;
        </script>`);
    }
    if (request.url === "/result" && request.method === "POST") {
      const parts = [];
      request.on("data", chunk => parts.push(chunk));
      return request.on("end", () => { report(Buffer.concat(parts).toString()); response.end(); });
    }
    return backend.handle(request, response);
  });
  let report;
  const browserResult = new Promise(resolve => { report = resolve; });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dataDirectory = join(directory, "data");
  function start() {
    backend = createApplicationBackend({ origin, dataDirectory, authenticate: request => {
      const principal = /^fixture=(alice|bob)$/.exec(request.headers.cookie ?? "");
      return principal?.[1] ?? null;
    }, agentOptions: principal => ({ binaryPath, provider,
      ...(overrides.profile === "full" ? { profile: "full", workspace } : {}),
    }), ...overrides });
  }
  start();
  t.after(async () => {
    await backend.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  function client(user = "alice") {
    return BrowserAgent.connect({ baseUrl: `${origin}/api/blora`, fetch: (url, init) => fetch(url, {
      ...init, headers: { ...init.headers, origin, ...(user ? { cookie: `fixture=${user}` } : {}) },
    }) });
  }
  return { client, dataDirectory, origin, workspace, browserResult,
    async stop() { await backend.close(); }, start };
}

const scripted = (...completions) => ({ kind: "scripted", completions });
const done = { text: "hello from CLI", finish_reason: "stop" };
const tool = (name, args) => ({ tool_calls: [{ id: `fixture_${name}`, name, arguments: JSON.stringify(args) }], finish_reason: "tool_calls" });

test("application Fetch/SSE contract: auth, CSRF, isolation, idempotency, replay and recovery", {
  skip: !binaryPath, timeout: 25_000,
}, async t => {
  const server = await fixture(t, scripted(done));
  const agent = server.client();
  const session = await agent.createSession({ title: "Contract" });
  assert.equal((await agent.listSessions())[0].id, session.id);
  await assert.rejects(server.client(null).listSessions(), { status: 401 });
  await assert.rejects(server.client("bob").openSession(session.id), { status: 404 });
  const blocked = await fetch(`${server.origin}/api/blora/sessions`, {
    method: "POST", headers: { cookie: "fixture=alice", origin: "https://other.example", "x-blora-app-request": "1" },
  });
  assert.equal(blocked.status, 403);

  const [first, repeat] = await Promise.all([session.run("hi", { requestId: "same" }), session.run("hi", { requestId: "same" })]);
  assert.deepEqual(await first.wait(), await repeat.status());
  await assert.rejects(session.run("different", { requestId: "same" }), { status: 409 });
  let cursor = 0;
  const signal = AbortSignal.timeout(5000);
  for await (const event of session.events({ signal })) { cursor = event.sequence; break; }
  assert.equal(cursor, 1);
  let output = "";
  for await (const event of session.events({ after: cursor, signal })) {
    assert.equal(event.sequence, ++cursor);
    if (event.type === "assistant.delta") output += event.payload.text;
    if (event.type === "run.completed") break;
  }
  assert.equal(output, done.text);
  assert.ok((await session.snapshot()).transcript.some(item => item.text === done.text));
  await server.stop();

  const { createHash } = await import("node:crypto");
  const ledgerPath = join(server.dataDirectory, createHash("sha256").update("alice").digest("hex"), "requests.json");
  const ledger = JSON.parse(await readFile(ledgerPath));
  ledger[`session:${session.id}`]["request:same"].status = "running";
  await writeFile(ledgerPath, JSON.stringify(ledger));
  server.start();
  const reopened = await agent.openSession(session.id);
  assert.equal((await reopened.runByRequestId("same").status()).status, "interrupted");
  await assert.rejects(reopened.run("new", { requestId: "new" }), { status: 409 });
  assert.equal((await reopened.run("hi", { requestId: "same" }).then(run => run.status())).status, "interrupted");
  await reopened.runByRequestId("same").acknowledgeInterruption();
  assert.equal((await reopened.run("new", { requestId: "new" }).then(run => run.wait())).status, "succeeded");
});

test("application approval defaults to deny, input round trips, and cancellation is request scoped", {
  skip: !binaryPath, timeout: 25_000,
}, async t => {
  const question = tool("ask_user", { questions: [{ type: "text", question: "Which label?", header: "Label" }] });
  const server = await fixture(t, scripted(tool("write_file", { path: "denied.txt", contents: "no" }), question, done, question, done), { profile: "full" });
  const session = await server.client().createSession();
  const pending = async kind => {
    for (let attempt = 0; attempt < 60; attempt++) {
      const item = (await session.listPending()).find(item => item.kind === kind);
      if (item) return item;
      await delay(50);
    }
    assert.fail(`no ${kind} pending`);
  };
  const first = await session.run("first", { requestId: "first" });
  await session.resolveApproval((await pending("approval")).id, true);
  await session.answerInput((await pending("input")).id, "a label");
  assert.equal((await first.wait()).status, "succeeded");
  await assert.rejects(readFile(join(server.workspace, "denied.txt")), { code: "ENOENT" });
  const second = await session.run("second", { requestId: "second" });
  await pending("input");
  await assert.rejects(first.cancel(), { status: 409 });
  await second.cancel();
  assert.equal((await second.wait()).status, "cancelled");
});

test("Chrome imports the browser entry and streams from the real application backend", {
  skip: !binaryPath || !process.env.BLORA_BROWSER_PLAYWRIGHT, timeout: 25_000,
}, async t => {
  const server = await fixture(t, scripted(done));
  const { chromium } = await import(pathToFileURL(process.env.BLORA_BROWSER_PLAYWRIGHT));
  const browser = await chromium.launch({ timeout: 8000 });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${server.origin}/contract`, { timeout: 8000 });
    await page.getByLabel("Prompt").fill("Browser hello");
    await page.getByRole("button", { name: "Run" }).click({ timeout: 8000 });
    assert.equal(await Promise.race([server.browserResult,
      delay(12_000, "Chromium backend contract timed out", { ref: false })]), "PASS", errors.join("\n"));
    assert.equal(await page.locator("output").textContent(), done.text);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
