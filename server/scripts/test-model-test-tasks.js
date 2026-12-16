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
    jobs: new Map(), calls: [], created: 0, recovered: 0, first: null,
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
      return { ...job, model_ids: [...job.model_ids], results: [...job.results] };
    },
    async renew(id) { return this.active([...this.jobs.values()].find(job => job.id === id)); },
    async finishResult(id, modelId, result) {
      const job = [...this.jobs.values()].find(job => job.id === id);
      if (!this.active(job)) return;
      job.results.push({ ...result, modelId });
      job.completed = job.results.length;
      if (job.completed === job.total) { job.status = 'completed'; job.error = null; }
    },
    async finish(id, status, error) {
      const job = [...this.jobs.values()].find(job => job.id === id);
      if (!this.active(job)) return;
      job.status = status; job.error = error;
    },
    async cancel(userId, id) {
      const job = await this.get(userId, id);
      if (this.active(job)) job.status = 'canceled';
      return job;
    },
    async failActiveIfQueued(ids) {
      for (const job of this.jobs.values()) if (ids.includes(job.id) && job.status === 'pending') job.status = 'failed';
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
