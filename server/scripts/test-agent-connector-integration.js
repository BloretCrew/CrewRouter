'use strict';

// Full relay smoke: isolated PostgreSQL, real HTTP server, published beta.4 CLI,
// raw protocol client, browser-facing routes and outbound WebSocket lifecycle.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { randomBytes, createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const speakeasy = require('speakeasy');
const { WebSocket } = require('ws');
const { createCluster } = require('./test-oauth-clients-postgres');
const { CliClient } = require('../../cli/lib/client');
const { loginPassword } = require('../../cli/lib/auth');

// Published beta.4 packages live outside this repo, so point BLORA_CONSUMER_DIR
// at an install root such as:
//   npm install --prefix /tmp/blora-consumer-beta4 \
//     @bloret-crew/blora-agent-sdk@27.0.0-beta.4 \
//     @bloret-crew/blora-connector@27.0.0-beta.4
const CONSUMER_DIR = process.env.BLORA_CONSUMER_DIR || path.join(os.tmpdir(), 'blora-consumer-beta4');
const SDK = path.join(CONSUMER_DIR, 'node_modules/@bloret-crew/blora-agent-sdk');
const CLI = path.join(CONSUMER_DIR, 'node_modules/.bin/blora-connector');
if (!fs.existsSync(path.join(SDK, 'connector-host.js'))) {
  throw new Error(`Published beta.4 SDK not found in ${CONSUMER_DIR}. ` +
    `Install it there or set BLORA_CONSUMER_DIR to an existing install root.`);
}
const { createConnectorHost } = require(path.join(SDK, 'connector-host.js'));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function until(fn, timeoutMs = 15000, label = 'condition') {
  const started = Date.now();
  while (true) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started >= timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await sleep(50);
  }
}

function connect(url, token, suffix = '') {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url + suffix, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    ws.once('open', () => resolve(ws));
    ws.once('unexpected-response', (_request, response) => reject(Object.assign(new Error(`HTTP ${response.statusCode}`), { statusCode: response.statusCode })));
    ws.once('error', reject);
  });
}

function reader(ws) {
  const queue = [];
  const waiters = [];
  ws.on('message', raw => {
    const frame = JSON.parse(String(raw));
    const waiter = waiters.shift();
    if (waiter) waiter(frame); else queue.push(frame);
  });
  return {
    send(frame) { ws.send(JSON.stringify(frame)); },
    next(match = () => true, timeoutMs = 8000) {
      const index = queue.findIndex(match);
      if (index >= 0) return Promise.resolve(queue.splice(index, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('WebSocket frame timeout')), timeoutMs);
        const waiter = frame => {
          if (!match(frame)) { queue.push(frame); waiters.unshift(waiter); return; }
          clearTimeout(timer);
          resolve(frame);
        };
        waiters.push(waiter);
      });
    },
    request(method, match = () => true) {
      return this.next(frame => frame.type === 'request' && frame.method === method && match(frame.params));
    },
    response(id) { return this.next(frame => frame.type === 'response' && frame.id === id); },
  };
}

async function hello(io, connectorId) {
  io.send({ type: 'request', id: 'hello_test', method: 'hello', params: {
    protocolVersion: '1.0',
    connector: { id: connectorId, name: 'Integration host', version: '27.0.0-beta.4' },
    capabilities: ['sessions.read', 'sessions.create', 'runs.status', 'events.history', 'runs.cancel_by_request', 'runs.model'],
    limits: { maxPromptBytes: 262144, maxEventBatch: 200, heartbeatMs: 15000, requestTimeoutMs: 30000 },
  } });
  const response = await io.response('hello_test');
  assert.equal(response.ok, true);
  assert.equal(response.result.protocolVersion, '1.0');
}

function sdkDaemon() {
  const sessions = new Map();
  const audit = { approvals: [], inputs: [] };
  let sequence = 0;
  const makeSession = id => ({
    id,
    async snapshot() {
      return { id, title: 'Published SDK session', status: 'idle', last_sequence: sequence, transcript: [] };
    },
    async run(prompt, options = {}) {
      const runId = `run_sdk_${++sequence}`;
      return {
        requestId: options.requestId,
        async status() { return { session_id: id, request_id: options.requestId, run_id: runId, status: 'running' }; },
        async cancel() { return { cancelled: true, session_id: id, request_id: options.requestId, run_id: runId }; },
      };
    },
    runByRequestId(requestId) {
      return { requestId, async status() { return { session_id: id, request_id: requestId, run_id: null, status: 'running' }; }, async cancel() { return { cancelled: false }; } };
    },
    async history({ after = 0 } = {}) { return { events: [], after, next_after: after, has_more: false }; },
    async pendingApprovals() { return []; },
    async resolveApproval(approvalId, allow) { audit.approvals.push({ sessionId: id, approvalId, allow }); return { resolved: approvalId, allow }; },
    async answerInput(inputRequestId, answer) { audit.inputs.push({ sessionId: id, inputRequestId, answer }); return { answered: true }; },
  });
  return {
    audit,
    capabilities: ['sessions.read', 'sessions.create', 'runs.status', 'events.history', 'runs.cancel_by_request', 'runs.model'],
    async listSessions() { return [{ id: 'ses_sdk', title: 'Published SDK session', status: 'idle', last_sequence: sequence, run_status: null }]; },
    async createSession() { sessions.set('ses_sdk', true); return makeSession('ses_sdk'); },
    async openSession(id) { return makeSession(id); },
  };
}

async function verifyPublishedSdk(wsUrl, connectorId, connectorName, token, browser) {
  const connectModule = await import(path.join(CONSUMER_DIR, 'node_modules/@bloret-crew/blora-connector/src/ws-client.js'));
  const transport = await connectModule.connectWebSocket(wsUrl, { token });
  const daemon = sdkDaemon();
  const host = createConnectorHost({ daemon, transport,
    connector: { id: connectorId, name: connectorName, version: '27.0.0-beta.4' },
    limits: { heartbeatMs: 1000, requestTimeoutMs: 5000, pollMs: 20 },
  });
  await host.start();
  await until(async () => (await browser.get('/api/connectors')).find(item => item.id === connectorId)?.online === true,
    5000, 'published SDK hello');
  await host.close();
  await until(async () => (await browser.get('/api/connectors')).find(item => item.id === connectorId)?.online === false,
    5000, 'published SDK disconnect');
}

async function sseEvent(readerStream) {
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    if (!buffer.includes('\n\n')) {
      const chunk = await readerStream.read();
      if (chunk.done) throw new Error('SSE ended before event');
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const boundary = buffer.indexOf('\n\n');
    if (boundary < 0) continue;
    const block = buffer.slice(0, boundary);
    buffer = buffer.slice(boundary + 2);
    const eventName = block.split('\n').find(line => line.startsWith('event: '));
    if (eventName?.slice(7) === 'ready') continue;
    const data = block.split('\n').find(line => line.startsWith('data: '));
    if (data) return JSON.parse(data.slice(6));
  }
}

const verifyPty = process.env.BLORA_TEST_PTY === '1';

async function verifyDaemonPanel(binary, root, base, browser, saved, wsUrl, secret) {
  const workspace = path.join(root, 'workspace');
  const config = path.join(root, 'daemon-connector.json');
  fs.mkdirSync(workspace);
  fs.writeFileSync(config, JSON.stringify({ ...saved, server: base, wsUrl }), { mode: 0o600 });
  const file = '测试 #1.txt';
  fs.writeFileSync(path.join(workspace, file), 'before');
  const daemon = spawn(binary, ['--home', path.join(root, 'home'), '--workspace', workspace,
    'daemon', 'start', '--bind', '127.0.0.1:0'], {
    env: { ...process.env, BLORA_CONNECTOR_CONFIG: config, BLORA_CONNECTOR_PTY: verifyPty ? '1' : '0' }, stdio: ['pipe', 'ignore', 'inherit'],
  });
  const stopped = new Promise((resolve, reject) => {
    daemon.once('error', reject);
    daemon.once('exit', resolve);
  });
  const connector = async () => (await browser.get('/api/connectors')).find(item => item.id === saved.connectorId);
  try {
    await until(async () => (await connector())?.online, 15000, 'daemon hello');
    const { capabilities } = await connector();
    for (const name of ['files.read', 'files.write', 'processes.read', 'processes.kill']) assert.ok(capabilities.includes(name));
    const create = `/api/connectors/${saved.connectorId}/sessions`;
    const main = await browser.post(create, { title: 'Workspace' });
    const threads = '/api/connectors/threads';
    const prefix = `${threads}/${main.id}`;
    assert.ok((await browser.get(`${prefix}/files`)).entries.some(entry => entry.name === file));
    const content = `${prefix}/files/content`;
    const read = await browser.get(`${content}?path=${encodeURIComponent(file)}`);
    assert.equal(read.contents, 'before');
    const update = { path: file, expectedRevision: read.revision, contents: 'after' };
    assert.ok((await browser.put(content, update)).written);
    await assert.rejects(browser.put(content, update), e => e.statusCode === 409 && e.code === 'revision_conflict');
    assert.equal(fs.readFileSync(path.join(workspace, file), 'utf8'), 'after');
    assert.deepEqual((await browser.get(`${prefix}/processes`)).processes, []);
    const side = await browser.post(create, { kind: 'side', parentThreadId: main.id, workspaceId: main.workspaceId, mode: 'code' });
    assert.notEqual(side.daemonSessionId, main.daemonSessionId);
    assert.equal(side.workspaceId, main.workspaceId);
    assert.equal((await browser.get(`${threads}?kind=side&parentThreadId=${main.id}`))[0].id, side.id);
    assert.ok(!(await browser.get(threads)).some(item => item.id === side.id));
    assert.equal(capabilities.includes('terminal.pty'), verifyPty);
    if (verifyPty) {
      const path = `${prefix}/terminal`;
      const size = { cols: 80, rows: 24 };
      await assert.rejects(browser.post(`${path}/open`, size), e => e.statusCode === 401);
      const totp = speakeasy.totp({ secret, encoding: 'base32', time: Math.floor(Date.now() / 1000) + 30 });
      await browser.post('/api/security/step-up', { scope: 'connector.terminal', totp });
      const { terminalId } = await browser.post(`${path}/open`, size);
      const terminal = `${path}/${terminalId}`;
      const stream = await fetch(`${base}${terminal}/events`, { signal: AbortSignal.timeout(10000),
        headers: { Origin: base, Cookie: browser.cookieJar.map(item => `${item.name}=${item.value}`).join('; ') } });
      assert.equal(stream.status, 200);
      await browser.post(`${terminal}/resize`, { cols: 98, rows: 27 });
      await browser.post(`${terminal}/input`, { data: 'echo $((1234 + 5678)); exit 0\n' });
      const output = await stream.text();
      const frames = output.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
      assert.ok(frames.filter(f => f.kind === 'terminal.output').map(f => Buffer.from(f.data, 'base64').toString()).join('').includes('6912'));
      assert.equal(frames.at(-1).kind, 'terminal.exit');
      assert.equal(frames.at(-1).exitCode, 0);
      console.log('Real PTY: dedicated step-up, open, resize, input, streamed output and exit passed.');
    }
  } finally {
    if (daemon.exitCode === null) daemon.kill('SIGTERM');
    await stopped;
  }
  await until(async () => !(await connector())?.online, 15000, 'daemon disconnected');
  console.log('Real daemon: handshake, workspace edits, conflicts, processes, side thread and disconnect passed.');
}

async function main() {
  assert.equal(fs.existsSync(CLI), true, 'published connector CLI is required');
  assert.equal(fs.existsSync(SDK), true, 'published connector SDK is required');
  const cluster = createCluster();
  const pool = new Pool({ ...cluster.connection, max: 10 });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-connector-int-'));
  const config = path.join(root, 'config.json');
  const connectorConfig = path.join(root, 'blora', 'connector.json');
  let service;
  let logs = '';
  let rawWs;
  try {
    fs.writeFileSync(config, JSON.stringify({ demo: false, runtime: 'server', edition: 'team',
      app: { sessionSecret: randomBytes(32).toString('hex') },
      loginReport: { enabled: false }, statsReport: { enabled: false } }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(CR_|CRW_|CREWROUTER_|PG|DATABASE_URL$|ORIGIN$|RP_ID$|OAUTH_ISSUER$)/.test(key)));
    Object.assign(env, { CR_CONNECTOR_PTY: verifyPty ? '1' : '0', CR_SKIP_AUTOSTART: '1', CR_CONFIG_PATH: config, CR_EDITION: 'team', CR_DEMO: 'false',
      CR_DB_HOST: cluster.connection.host, CR_DB_PORT: String(cluster.connection.port), CR_DB_NAME: 'postgres',
      CR_DB_USER: 'postgres', CR_DB_PASSWORD: cluster.connection.password,
      CR_APP_PUBLIC_ORIGIN: 'https://crew.example.test', CR_SESSION_SECRET: randomBytes(32).toString('hex'),
      CR_LOGIN_REPORT_ENABLED: 'false', CR_STATS_REPORT_ENABLED: 'false' });
    service = spawn(process.execPath, ['-e', `process.on('unhandledRejection',error=>{console.error('UNHANDLED',error);process.exit(1)});process.on('uncaughtException',error=>{console.error('UNCAUGHT',error);process.exit(1)});require('./server/index').startServer({port:${port},host:'127.0.0.1',backgroundTasks:false,plugins:false,store:false}).catch(error=>{console.error(error);process.exit(1)})`],
      { cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
    service.stdout.on('data', chunk => { logs += chunk; });
    service.stderr.on('data', chunk => { logs += chunk; });
    await until(async () => {
      if (service.exitCode !== null) throw new Error(`Server exited ${service.exitCode}\n${logs}`);
      try { return (await fetch(`${base}/api/version`)).ok; } catch { return false; }
    }, 60000, 'server startup');

    const setup = new CliClient({ baseUrl: base });
    await setup.post('/api/setup/edition', { edition: 'team' });
    await setup.post('/api/setup/mode', { mode: 'passport' });
    const password = randomBytes(18).toString('hex');
    const admin = await setup.post('/api/setup/admin', { username: 'connector-admin', email: 'connector-admin@example.test', password });
    const hash = await bcrypt.hash(password, 10);
    const owner = (await pool.query(`INSERT INTO users (username,email,password_hash,balance,team_id)
      SELECT $1,$2,$3,20,team_id FROM users WHERE id=$4 RETURNING id`,
      ['connector-owner', 'connector-owner@example.test', hash, admin.user.id])).rows[0];
    await pool.query(`INSERT INTO user_teams (user_id,team_id) SELECT id,team_id FROM users WHERE id=$1`, [owner.id]);
    await pool.query(`INSERT INTO users (username,email,password_hash,balance) VALUES ($1,$2,$3,20)`,
      ['connector-other', 'connector-other@example.test', await bcrypt.hash(randomBytes(18).toString('hex'), 10)]);

    const secret = speakeasy.generateSecret({ length: 20 }).base32;
    await pool.query('UPDATE users SET two_factor_enabled=TRUE, totp_secret=$2 WHERE id=$1', [owner.id, JSON.stringify({ base32: secret })]);
    const browser = new CliClient({ baseUrl: base });
    const login = await loginPassword(browser, { login: 'connector-owner', password, otp: speakeasy.totp({ secret, encoding: 'base32' }) });
    assert.equal(login.username, 'connector-owner');
    // 登录 2FA 本身会授予会话 sudo；先退出，才能验证连接器配对仍要求二次验证。
    await browser.delete('/api/security/sudo');

    let error;
    try { await browser.post('/api/connectors/pairing', { totp: '000000' }); } catch (caught) { error = caught; }
    assert.equal(error.statusCode, 401);
    const pairing = await browser.post('/api/connectors/pairing', { name: 'Integration laptop', totp: speakeasy.totp({ secret, encoding: 'base32' }) });
    assert.match(pairing.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const cli = spawnSync(CLI, ['pair', '--server', base, '--code', pairing.code, '--name', 'Published beta.4'],
      { env: { ...process.env, BLORA_CONNECTOR_CONFIG: connectorConfig }, encoding: 'utf8', timeout: 20000 });
    assert.equal(cli.status, 0, cli.stderr || cli.stdout);
    assert.doesNotMatch(cli.stdout, /crc_[A-Za-z0-9_-]{20,}/);
    const saved = JSON.parse(fs.readFileSync(connectorConfig, 'utf8'));
    assert.equal(fs.statSync(connectorConfig).mode & 0o777, 0o600);
    assert.equal(saved.wsUrl, 'wss://crew.example.test/api/connectors/ws');
    const row = (await pool.query('SELECT * FROM agent_connectors WHERE id=$1', [saved.connectorId])).rows[0];
    assert.equal(row.user_id, owner.id);
    assert.equal(row.token_hash, createHash('sha256').update(saved.token).digest('hex'));
    assert.equal(row.token_hash, row.token_hash.toLowerCase());
    assert.equal(row.token_hash.includes(saved.token), false);
    assert.equal(row.token_prefix, saved.token.slice(0, 12));
    await assert.rejects(browser.post('/api/connectors/pair', { code: pairing.code, name: 'replay' }), e => e.statusCode === 401);

    const wsUrl = `ws://127.0.0.1:${port}/api/connectors/ws`;
    if (process.env.BLORA_DAEMON_BIN) {
      return await verifyDaemonPanel(process.env.BLORA_DAEMON_BIN, root, base, browser, saved, wsUrl, secret);
    }
    await verifyPublishedSdk(wsUrl, saved.connectorId, saved.name, saved.token, browser);
    await assert.rejects(connect(wsUrl, saved.token, '?token=leak'), e => e.statusCode === 401);
    rawWs = await connect(wsUrl, saved.token);
    const io = reader(rawWs);
    await hello(io, saved.connectorId);
    assert.equal((await browser.get('/api/connectors')).find(item => item.id === saved.connectorId).online, true);

    const createdPromise = browser.post(`/api/connectors/${saved.connectorId}/sessions`, { title: 'Local integration' });
    createdPromise.catch(() => {});
    const create = await io.request('sessions.create');
    assert.deepEqual(create.params, { title: 'Local integration' });
    io.send({ type: 'response', id: create.id, ok: true, result: { sessionId: 'ses_integration', title: 'Local integration', lastSequence: 0 } });
    const thread = await createdPromise;
    assert.equal(thread.daemonSessionId, 'ses_integration');

    const runPromise = browser.post(`/api/connectors/threads/${thread.id}/runs`, { prompt: 'Explain integration', requestId: 'req_integration_1', model: 'integration-model', permission: 'acceptEdits' });
    runPromise.catch(() => {});
    const run = await io.request('runs.start');
    assert.deepEqual(run.params, { sessionId: 'ses_integration', requestId: 'req_integration_1', prompt: 'Explain integration', model: 'integration-model', permission: 'acceptEdits' });
    io.send({ type: 'response', id: run.id, ok: true, result: { sessionId: 'ses_integration', requestId: 'req_integration_1', runId: 'run_integration_1', status: 'running', lastSequence: 0 } });
    assert.equal((await runPromise).status, 'running');
    assert.equal((await pool.query('SELECT model_id, permission_mode FROM agent_threads WHERE id=$1', [thread.id])).rows[0].model_id, 'integration-model');
    assert.equal((await pool.query('SELECT permission_mode FROM agent_threads WHERE id=$1', [thread.id])).rows[0].permission_mode, 'acceptEdits');
    const detailPromise = browser.get(`/api/connectors/threads/${thread.id}`);
    const open = await io.request('sessions.open');
    assert.deepEqual(open.params, { sessionId: 'ses_integration' });
    io.send({ type: 'response', id: open.id, ok: true, result: { sessionId: 'ses_integration', workspaceId: 'ws_test' } });
    const history = await io.request('events.history');
    io.send({ type: 'response', id: history.id, ok: true, result: { events: [], hasMore: false } });
    const detail = await detailPromise;
    assert.equal(detail.modelId, 'integration-model');
    assert.equal(detail.permissionMode, 'acceptEdits');
    assert.equal(detail.workspaceId, 'ws_test');
    assert.equal(detail.kind, 'main');

    // The background run watcher is run-scoped. Thread watchers and browser
    // SSE subscriptions also follow runs started locally in this session.
    const runWatch = await io.request('events.subscribe', params => !!params.runId);
    assert.deepEqual(runWatch.params, { sessionId: 'ses_integration', runId: 'run_integration_1', after: 0 });
    io.send({ type: 'response', id: runWatch.id, ok: true, result: { subscriptionId: 'sub_run' } });
    const threadWatch = await io.request('events.subscribe');
    assert.deepEqual(threadWatch.params, { sessionId: 'ses_integration', after: 0 });
    io.send({ type: 'response', id: threadWatch.id, ok: true, result: { subscriptionId: 'sub_thread' } });
    const activeSse = await fetch(`${base}/api/connectors/threads/${thread.id}/events?after=0`, { headers: { Cookie: browser.cookieJar.map(item => `${item.name}=${item.value}`).join('; ') } });
    const activeSubscribe = await io.request('events.subscribe');
    assert.deepEqual(activeSubscribe.params, { sessionId: 'ses_integration', after: 0 });
    io.send({ type: 'response', id: activeSubscribe.id, ok: true, result: { subscriptionId: 'sub_active' } });
    await activeSse.body.cancel();

    const pendingPromise = browser.get(`/api/connectors/threads/${thread.id}/pending?runId=run_integration_1`);
    pendingPromise.catch(() => {});
    const pending = await io.request('pending.list');
    assert.deepEqual(pending.params, { sessionId: 'ses_integration', runId: 'run_integration_1' });
    io.send({ type: 'response', id: pending.id, ok: true, result: { approvals: [], inputs: [] } });
    assert.deepEqual(await pendingPromise, { approvals: [], inputs: [] });

    const approvalPromise = browser.post(`/api/connectors/threads/${thread.id}/pending/apr_interaction/approval`, { allow: false, runId: 'run_integration_1' });
    approvalPromise.catch(() => {});
    const approval = await io.request('approval.resolve');
    assert.deepEqual(approval.params, { sessionId: 'ses_integration', runId: 'run_integration_1', approvalId: 'apr_interaction', allow: false });
    io.send({ type: 'response', id: approval.id, ok: true, result: { resolved: 'apr_interaction', allow: false } });
    assert.equal((await approvalPromise).resolved, 'apr_interaction');

    const inputPromise = browser.post(`/api/connectors/threads/${thread.id}/pending/inp_interaction/input`, { answer: 'staging', runId: 'run_integration_1' });
    inputPromise.catch(() => {});
    const input = await io.request('input.answer');
    assert.deepEqual(input.params, { sessionId: 'ses_integration', runId: 'run_integration_1', inputRequestId: 'inp_interaction', answer: 'staging' });
    io.send({ type: 'response', id: input.id, ok: true, result: { answered: true, inputRequestId: 'inp_interaction' } });
    assert.equal((await inputPromise).answered, true);

    // The documented browser body may omit runId. One active server-side run
    // supplies the wire runId and prevents a client from redirecting the answer.
    const derivedInputPromise = browser.post(`/api/connectors/threads/${thread.id}/pending/inp_derived/input`, { answer: null });
    derivedInputPromise.catch(() => {});
    const derivedInput = await io.request('input.answer');
    assert.deepEqual(derivedInput.params, { sessionId: 'ses_integration', runId: 'run_integration_1', inputRequestId: 'inp_derived', answer: null });
    io.send({ type: 'response', id: derivedInput.id, ok: true, result: { answered: true, inputRequestId: 'inp_derived' } });
    assert.equal((await derivedInputPromise).answered, true);

    const cancelPromise = browser.post(`/api/connectors/threads/${thread.id}/runs/req_integration_1/cancel`, {});
    cancelPromise.catch(() => {});
    const cancel = await io.request('runs.cancel');
    assert.deepEqual(cancel.params, { sessionId: 'ses_integration', requestId: 'req_integration_1' });
    io.send({ type: 'response', id: cancel.id, ok: true, result: { cancelled: true, sessionId: 'ses_integration', requestId: 'req_integration_1', runId: 'run_integration_1' } });
    assert.equal((await cancelPromise).cancelled, true);

    const sseResponse = await fetch(`${base}/api/connectors/threads/${thread.id}/events?after=0`, { headers: { Cookie: browser.cookieJar.map(item => `${item.name}=${item.value}`).join('; ') } });
    assert.equal(sseResponse.status, 200);
    const subscribe = await io.request('events.subscribe');
    assert.deepEqual(subscribe.params, { sessionId: 'ses_integration', after: 0 });
    io.send({ type: 'response', id: subscribe.id, ok: true, result: { subscriptionId: 'sub_interaction', sessionId: 'ses_integration', runId: null, after: 0 } });
    const sseReader = sseResponse.body.getReader();
    io.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_integration', runId: 'run_integration_1', requestId: 'req_integration_1', sequence: 1, event: { sequence: 1, type: 'assistant.delta', payload: { text: 'hello' } } } });
    const event = await sseEvent(sseReader);
    assert.equal(event.sequence, 1);
    assert.equal(event.event.payload.text, 'hello');
    io.send({ type: 'event', event: 'run.event', payload: { sessionId: 'ses_integration', runId: 'run_integration_1', requestId: 'req_integration_1', sequence: 1, event: { sequence: 1, type: 'assistant.delta', payload: { text: 'duplicate' } } } });
    await until(async () => (await pool.query('SELECT connector_sequence FROM agent_threads WHERE id=$1', [thread.id])).rows[0].connector_sequence === 1);
    assert.equal((await pool.query("SELECT content FROM agent_messages WHERE thread_id=$1 AND role='assistant'", [thread.id])).rows[0].content, 'hello');
    await sseReader.cancel().catch(() => {});
    await until(async () => (await pool.query('SELECT connector_sequence FROM agent_threads WHERE id=$1', [thread.id])).rows[0].connector_sequence === 1);

    await pool.query(`INSERT INTO agent_connector_runs (thread_id,connector_id,user_id,request_id,run_id,status,prompt_digest)
      VALUES ($1,$2,$3,'req_interrupt','run_interrupt','running',$4)`, [thread.id, saved.connectorId, owner.id, 'b'.repeat(64)]);
    rawWs.close();
    await until(async () => !(await browser.get('/api/connectors')).find(item => item.id === saved.connectorId).online);
    await until(async () => (await pool.query("SELECT status FROM agent_connector_runs WHERE request_id='req_interrupt'")).rows[0].status === 'interrupted', 40000, 'disconnect grace period');
    await assert.rejects(browser.post(`/api/connectors/threads/${thread.id}/runs`, { prompt: 'retry', requestId: 'req_after_interrupt' }), e => e.statusCode === 409 && e.code === 'interrupted_review_required');
    assert.equal((await browser.post(`/api/connectors/threads/${thread.id}/runs/req_interrupt/review`, { reviewed: true })).reviewed, true);

    const rotated = await browser.post(`/api/connectors/${saved.connectorId}/rotate`, { totp: speakeasy.totp({ secret, encoding: 'base32' }) });
    assert.match(rotated.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal('token' in rotated, false);
    // Safe rotation keeps the old connector until the replacement pairs.
    assert.equal((await browser.get('/api/connectors')).find(item => item.id === saved.connectorId).status, 'active');
    const rotationStatus = await browser.get(`/api/connectors/pairings/${rotated.pairingId}`);
    assert.equal(rotationStatus.status, 'pending');
    assert.equal(rotationStatus.purpose, 'rotate');
    assert.equal(rotationStatus.replacesConnectorId, saved.connectorId);
    const replacement = spawnSync(CLI, ['pair', '--server', base, '--code', rotated.code, '--name', 'Published beta.4 replacement'],
      { env: { ...process.env, BLORA_CONNECTOR_CONFIG: connectorConfig }, encoding: 'utf8', timeout: 20000 });
    assert.equal(replacement.status, 0, replacement.stderr || replacement.stdout);
    const replacementConfig = JSON.parse(fs.readFileSync(connectorConfig, 'utf8'));
    assert.notEqual(replacementConfig.connectorId, saved.connectorId);
    assert.equal((await browser.get('/api/connectors')).find(item => item.id === saved.connectorId).status, 'revoked');
    assert.equal((await browser.get(`/api/connectors/pairings/${rotated.pairingId}`)).status, 'paired');
    await assert.rejects(connect(wsUrl, saved.token), e => e.statusCode === 403);
    const revoked = await browser.post(`/api/connectors/${replacementConfig.connectorId}/revoke`, { totp: speakeasy.totp({ secret, encoding: 'base32' }) });
    assert.equal(revoked.status, 'revoked');
    await assert.rejects(connect(wsUrl, replacementConfig.token), e => e.statusCode === 403);

    console.log('Connector integration: published CLI pairing and SDK hello, hash storage, raw WS forwarding, SSE, approvals, cancellation, interruption, review, rotation and revocation passed.');
  } catch (error) {
    console.error(logs.replace(/crc_[A-Za-z0-9_-]+|[A-Z2-9]{4}-[A-Z2-9]{4}/g, '[redacted]'));
    throw error;
  } finally {
    try { rawWs?.close(); } catch (_) {}
    if (service && service.exitCode === null) {
      service.kill('SIGTERM');
      await Promise.race([new Promise(resolve => service.once('exit', resolve)), sleep(5000)]);
    }
    await pool.end().catch(() => {});
    cluster.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  if (error && error.stdout) console.error(String(error.stdout));
  if (error && error.stderr) console.error(String(error.stderr));
  console.error(error);
  process.exitCode = 1;
});
