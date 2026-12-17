'use strict';

// No application server or production API credentials are needed by this test.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const express = require('express');
const session = require('express-session');

const { createTestRunner, createModelTestRouter } = require('../utils/model-test-tasks');

function fixture(t, overrides = {}) {
  const store = {
    jobs: new Map(), calls: [], finishedResults: [], created: 0, recovered: 0, first: null,
    active(job) { return ['pending', 'running'].includes(job?.status); },
    async create(userId, modelIds, requestId) {
      const id = requestId || crypto.randomUUID();
      const existing = this.jobs.get(`${userId}/${id}`);
      if (existing) return { created: false, job: existing };
      const list = [...new Set(modelIds)];
      if (!list.length || list.length > 500 || list.some(item => typeof item !== 'string' || !item || item.length > 256 || item.includes('\0'))) {
        throw Object.assign(new Error('请提供不超过 500 个有效 modelIds'), { status: 400 });
      }
      const job = { id: crypto.randomUUID(), user_id: userId, request_id: id, model_ids: list, total: list.length, results: [], status: 'pending', completed: 0 };
      this.jobs.set(`${userId}/${id}`, job);
      return { created: true, job };
    },
    async list(userId) { return [...this.jobs.values()].filter(job => job.user_id === userId); },
    async listActive() { return [...this.jobs.values()].filter(job => this.active(job)).map(job => ({ id: job.id, user_id: job.user_id, status: job.status })); },
    async get(userId, id) {
      const job = [...this.jobs.values()].find(job => job.id === id);
      if (!job || job.user_id !== userId) throw Object.assign(new Error('任务不存在'), { status: 404 });
      return job;
    },
    async claim(id) {
      const job = [...this.jobs.values()].find(job => job.id === id);
      if (!job || !this.active(job)) return null;
      job.status = 'running';
      job.leaseToken = crypto.randomUUID();
      return { ...job, model_ids: [...job.model_ids], results: [...job.results], leaseToken: job.leaseToken };
    },
    async renew(id) { return this.active([...this.jobs.values()].find(job => job.id === id)); },
    async finishResult(id, modelId, result, leaseToken) {
      const job = [...this.jobs.values()].find(job => job.id === id);
      if (!job || job.status !== 'running' || job.leaseToken !== leaseToken) return false;
      if (job.results.some(entry => entry.modelId === modelId)) return false;
      this.finishedResults.push({ id, modelId, result, leaseToken });
      job.results.push({ ...result, modelId });
      job.completed = job.results.length;
      if (job.completed >= job.total) { job.status = 'completed'; job.error = null; job.leaseToken = null; return false; }
      return true;
    },
    async finish(id, status, error, leaseToken) {
      const job = [...this.jobs.values()].find(job => job.id === id);
      if (!job || job.status !== 'running' || (leaseToken && job.leaseToken !== leaseToken)) return false;
      job.status = status; job.error = error; job.leaseToken = null;
      job.finishedAt = new Date().toISOString();
      return true;
    },
    async cancel(userId, id) {
      const job = await this.get(userId, id);
      if (this.active(job)) { job.status = 'canceled'; job.leaseToken = null; }
      return job;
    },
    async boot() {
      for (const job of this.jobs.values()) {
        job.completed = Math.min(job.total, Array.isArray(job.results) ? job.results.length : 0);
        if (this.active(job)) {
          job.status = job.completed >= job.total ? 'completed' : 'pending';
          job.leaseToken = null;
        }
      }
    },
    async runTest(id, user) { this.calls.push([id, user]); return { ok: true, model: id }; },
  };
  return Object.assign(store, overrides);
}
async function expressFixture(t, store, runTest) {
  store.runTest = runTest || store.runTest;
  const router = createModelTestRouter({ store });
  await router.initialize();
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test-secret', resave: false, saveUninitialized: false }));
  const csrf = 'test-csrf-token';
  app.get('/test-login', (req, res) => { req.session.user = { id: 1 }; req.session.csrfToken = csrf; res.end(); });
  app.use('/api/user/model-tests', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { await router.shutdown(); await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }); });
  return { router, server };
}
function post(server, cookie, route, body) {
  return fetch(`http://127.0.0.1:${server.address().port}${route}`, {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-csrf-token' },
    body: JSON.stringify(body || {}),
  });
}
const tick = () => new Promise(resolve => setImmediate(resolve));
async function finished(store, calls = store.calls) {
  for (let i = 0; i < 100 && calls > store.calls.length; i++) await tick();
  await tick();
}
async function until(check, attempts = 100) {
  for (let i = 0; i < attempts; i++) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  assert.fail('condition was not met');
}

test('background jobs resume after shutdown without repeating a committed result', { concurrency: false }, async t => {
  let release;
  const store = fixture(t);
  const gate = new Promise(resolve => { release = resolve; });
  let alternate = false;
  const runTest = async (modelId, user, options) => {
    const id = modelId;
    store.calls.push([id, user]);
    if (id !== 'first') return { ok: false, model: id, error: 'error' };
    if (!alternate) return gate;
    assert.equal(options.signal.aborted, false);
    return { ok: true, model: id };
  };
  store.runTest = runTest;
  const { router, server } = await expressFixture(t, store, runTest);
  const base = 'http://127.0.0.1:' + server.address().port;
  const cookie = (await fetch(base + '/test-login')).headers.get('set-cookie').split(';')[0];
  const response = await post(server, cookie, '/api/user/model-tests', { modelIds: ['first', 'second', 'first'], requestId: 'batch-1' });
  assert.equal(response.status, 202);
  assert.equal(store.jobs.size, 1);
  for (let i = 0; i < 30 && !store.calls.length; i++) await tick();
  assert.equal(store.calls.length, 1);
  const job = (await response.json()).job;
  assert.equal(job.total, 2);
  await finished(store, 1);
  assert.deepEqual(store.calls.map(call => call[0]), ['first']);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal((await store.get(1, job.id)).completed, 0);
  const duplicate = await post(server, cookie, '/api/user/model-tests', { modelIds: ['first'], requestId: 'batch-1' });
  assert.equal(duplicate.status, 200);
  assert.equal((await duplicate.json()).job.id, job.id);
  assert.equal((await fetch(base + '/api/user/model-tests', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(base + '/api/user/model-tests/' + job.id, { headers: { Cookie: cookie } })).status, 200);
  assert.equal(router.runner.idle(), false);
  await router.shutdown();
  release({ ok: true, model: 'first' });
  await tick();
  assert.equal((await store.get(1,job.id)).status, 'running');
  await new Promise(resolve => setTimeout(resolve, 20));
  alternate = true;
  const resumedRouter = createModelTestRouter({ store });
  await resumedRouter.initialize();
  t.after(() => resumedRouter.shutdown());
  await finished(store, 2);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal((await store.get(1,job.id)).status, 'completed');
  assert.equal((await store.get(1, job.id)).completed, 2);
  assert.deepEqual(store.calls.map(call => call[0]), ['first', 'first', 'second']);
});

test('canceling a task prevents late HTTP completion from overwriting canceled state', { concurrency: false }, async t => {
  let release;
  const store = fixture(t);
  const running = new Promise(resolve => { release = resolve; });
  const { router, server } = await expressFixture(t, store, () => running);
  const base = 'http://127.0.0.1:' + server.address().port;
  const cookie = (await fetch(base + '/test-login')).headers.get('set-cookie').split(';')[0];
  const input = (await (await post(server, cookie, '/api/user/model-tests', { modelIds: ['one'], requestId: 'cancel-1' })).json()).job;
  await finished(store, 1);
  const canceled = await post(server, cookie, '/api/user/model-tests/' + input.id + '/cancel');
  assert.equal(canceled.status, 200);
  assert.equal((await canceled.json()).job.status, 'canceled');
  release({ ok: true, model: 'one' });
  await finished(store);
  assert.equal((await store.get(1, input.id)).status, 'canceled');
  assert.equal((await store.get(1, input.id)).results.length, 0);
});

test('controller enforces CSRF and task ownership and rejects malformed requests', { concurrency: false }, async t => {
  const store = fixture(t);
  const { router, server } = await expressFixture(t, store);
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/test-login`);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const bad = await fetch(`${base}/api/user/model-tests`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(bad.status, 403);
  const missing = await fetch(`${base}/api/user/model-tests/${crypto.randomUUID()}`, { headers: { Cookie: cookie } });
  assert.equal(missing.status, 404);
  const noModels = await post(server, cookie, '/api/user/model-tests', { modelIds: [] });
  assert.equal(noModels.status, 400);
  assert.equal((await post(server, cookie, '/api/user/model-tests', { modelIds: [4] })).status, 400);
  assert.equal(store.jobs.size, 0);
  const unauthenticated = await fetch(`${base}/api/user/model-tests`);
  assert.equal(unauthenticated.status, 401);
  await router.shutdown();
});

test('runner isolates per-model timeouts and persists results itself', { concurrency: false }, async t => {
  const store = fixture(t);
  const optionsSeen = new Map();
  store.runTest = (modelId, user, options) => {
    store.calls.push([modelId, user]);
    optionsSeen.set(modelId, options);
    if (modelId === 'slow') return options.signal.aborted ? Promise.resolve({ ok: false, error: 'aborted' }) : new Promise(() => {});
    return Promise.resolve({ ok: true, model: modelId, latency_ms: 12, tokens_per_second: 5 });
  };
  const { job } = await store.create(1, ['slow', 'fast'], 'timeout-1');
  const runner = createTestRunner({ store, concurrency: 1, modelTimeoutMs: 15 });
  runner.enqueue(job);
  t.after(() => runner.stop());
  await until(() => store.jobs.get('1/timeout-1').status === 'completed');
  const saved = await store.get(1, job.id);
  assert.deepEqual(store.calls.map(call => call[0]), ['slow', 'fast']);
  assert.equal(optionsSeen.get('slow').persistResult, false);
  assert.ok(optionsSeen.get('slow').signal instanceof AbortSignal);
  await until(() => optionsSeen.get('slow').signal.aborted);
  assert.equal(saved.results[0].ok, false);
  assert.equal(saved.results[0].error, '测试超时');
  assert.equal(saved.results[1].ok, true);
  assert.equal(saved.results[1].latency_ms, 12);
});

test('late result after cancellation is not committed', { concurrency: false }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const store = fixture(t);
  store.runTest = (modelId, user, options) => {
    store.calls.push([modelId, user, options]);
    return gate;
  };
  const { job } = await store.create(1, ['later'], 'late-cancel');
  const runner = createTestRunner({ store, concurrency: 1 });
  runner.enqueue(job);
  t.after(() => runner.stop());
  await until(() => store.calls.length === 1);
  const canceled = await store.cancel(1, job.id);
  assert.equal(canceled.status, 'canceled');
  runner.cancel(job.id);
  release({ ok: true, model: 'later' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(store.finishedResults.length, 0);
  assert.equal((await store.get(1, job.id)).status, 'canceled');
  assert.equal((await store.get(1, job.id)).results.length, 0);
});

test('shutdown leaves queued tasks resumable', { concurrency: false }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const store = fixture(t);
  store.runTest = (modelId, user, options) => {
    store.calls.push([modelId, user, options]);
    return gate;
  };
  const first = (await store.create(1, ['first'], 'queued-first')).job;
  const second = (await store.create(1, ['second'], 'queued-second')).job;
  const runner = createTestRunner({ store, concurrency: 1 });
  runner.enqueue(first);
  runner.enqueue(second);
  await until(() => store.calls.length === 1);
  await runner.stop();
  release({ ok: true, model: 'first' });
  await tick();
  assert.equal((await store.get(1, first.id)).status, 'running');
  assert.equal((await store.get(1, second.id)).status, 'pending');
  assert.equal((await store.listActive()).length, 2);
});

test('router initialization is idempotent under concurrent calls', async t => {
  const store = fixture(t);
  const counts = { ready: 0, boot: 0, listActive: 0 };
  const originalListActive = store.listActive.bind(store);
  store.ready = async () => { counts.ready++; await tick(); };
  store.boot = async () => { counts.boot++; await tick(); };
  store.listActive = async () => { counts.listActive++; await tick(); return originalListActive(); };
  const router = createModelTestRouter({ store });
  t.after(() => router.shutdown());
  await Promise.all([router.initialize(), router.initialize(), router.initialize()]);
  await router.initialize();
  assert.deepEqual(counts, { ready: 1, boot: 1, listActive: 1 });
});

test('resume skips committed models and finishes remaining ones', { concurrency: false }, async t => {
  const store = fixture(t);
  const { job } = await store.create(1, ['one', 'two'], 'partial-resume');
  const stored = await store.get(1, job.id);
  stored.status = 'running';
  stored.results = [{ modelId: 'one', ok: true, tested_at: new Date().toISOString() }];
  stored.completed = 1;
  const router = createModelTestRouter({ store });
  t.after(() => router.shutdown());
  await router.initialize();
  await until(() => store.jobs.get('1/partial-resume').status === 'completed');
  assert.deepEqual(store.calls.map(call => call[0]), ['two']);
  const resumed = await store.get(1, job.id);
  assert.equal(resumed.completed, 2);
  assert.deepEqual(resumed.results.map(entry => entry.modelId), ['one', 'two']);
});

test('late result after lease loss does not commit and duplicate result is ignored', { concurrency: false }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const store = fixture(t);
  store.runTest = () => gate;
  const { job } = await store.create(1, ['one'], 'lease-loss');
  const runner = createTestRunner({ store });
  runner.enqueue(job);
  t.after(() => runner.stop());
  await until(() => store.jobs.get('1/lease-loss').leaseToken);
  store.jobs.get('1/lease-loss').leaseToken = 'replaced';
  release({ ok: true, model: 'one' });
  await tick();
  assert.equal(store.finishedResults.length, 0);
  const again = await store.finishResult(job.id, 'one', { ok: true }, null);
  assert.equal(again, false);
  assert.equal((await store.get(1, job.id)).results.length, 0);
  assert.equal((await store.claim(job.id)).leaseToken !== 'replaced', true);
});
