'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const realOidc = require('../utils/github-oidc');

const source = fs.readFileSync(path.resolve(__dirname, '../utils/github-actions-oidc-config.js'), 'utf8');
const appConfig = {
  app: { publicOrigin: 'https://router.example.com' },
  githubActionsOidc: {
    enabled: true, userId: 3, eventName: 'push',
    audience: 'https://router.example.com/oauth/github-actions',
    repositories: ['file/repo'], refs: ['refs/heads/main'],
    workflows: ['file/repo/.github/workflows/ci.yml@refs/heads/main'],
    subjects: ['repo:file/repo:ref:refs/heads/main'],
  },
};

function loadStore() {
  let row = null;
  let failDb = false;
  const queries = [];
  const query = async (sql, params) => {
    queries.push({ sql, params });
    if (failDb) throw new Error('db offline');
    if (sql.includes('SELECT value FROM settings')) return { rows: row ? [{ value: row }] : [] };
    if (sql.includes('INSERT INTO settings')) { row = params[1]; return { rows: [] }; }
    if (sql.includes('DELETE FROM settings')) { row = null; return { rows: [] }; }
    throw new Error('unexpected SQL: ' + sql);
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    require(name) {
      if (name === '../models/database') return { pool: { query } };
      if (name === '../config-loader') return appConfig;
      if (name === '../logger') return { warn() {}, info() {}, error() {} };
      if (name === './github-oidc') return realOidc;
      throw new Error('unexpected require: ' + name);
    },
    module, exports: module.exports,
  });
  return { store: module.exports, queries, fail: () => { failDb = true; } };
}

const validBody = {
  enabled: true,
  userId: 7,
  eventNames: ['issue_comment'],
  repositories: ['BloretCrew/Blora-Agent'],
  refs: ['refs/heads/main'],
  workflows: ['BloretCrew/Blora-Agent/.github/workflows/blora.yml@refs/heads/main'],
  subjects: ['repo:BloretCrew/Blora-Agent:ref:refs/heads/main'],
};

test('store persists policy to settings table, applies immediately without cache, and supports reset', async () => {
  const { store } = loadStore();

  const initial = await store.getAdminView();
  assert.equal(initial.source, 'config');
  assert.equal(initial.userId, 3);
  assert.deepEqual(Array.from(initial.eventNames), ['push']);
  assert.equal(initial.active, true);

  const { value, error } = realOidc.buildValidatedPolicyConfig(validBody, 'https://router.example.com');
  assert.equal(error, undefined);
  await store.saveStoredPolicy(value);

  const policy1 = await store.getEffectiveTrustPolicy();
  assert.equal(policy1.userId, 7);
  assert.deepEqual(Array.from(policy1.allowedEventNames), ['issue_comment']);
  assert.deepEqual(Array.from(policy1.allowedRepositories), ['BloretCrew/Blora-Agent']);

  // Overwrite with disabled settings while file config remains enabled: immediately reflected.
  await store.saveStoredPolicy({ ...value, enabled: false });
  assert.equal(await store.getEffectiveTrustPolicy(), null);
  const disabledView = await store.getAdminView();
  assert.equal(disabledView.source, 'settings');
  assert.equal(disabledView.enabled, false);
  assert.equal(disabledView.active, false);

  // Reset deletes DB row -> falls back to config.json again.
  await store.deleteStoredPolicy();
  const resetPolicy = await store.getEffectiveTrustPolicy();
  assert.equal(resetPolicy.userId, 3);
  const resetView = await store.getAdminView();
  assert.equal(resetView.source, 'config');
  assert.equal(resetView.userId, 3);
});

test('DB failure falls back to file policy without throwing', async () => {
  const { store, fail } = loadStore();
  const { value } = realOidc.buildValidatedPolicyConfig(validBody, 'https://router.example.com');
  await store.saveStoredPolicy(value);
  fail();
  const trust = await store.getEffectiveTrustPolicy();
  assert.equal(trust.userId, 3, 'falls back to file userId on DB failure');
  const view = await store.getAdminView();
  assert.equal(view.source, 'config');
  assert.equal(view.userId, 3);
});

function loadAdminHandlers(store) {
  const adminSource = fs.readFileSync(path.resolve(__dirname, '../routes/admin/settings.js'), 'utf8');
  const routes = new Map();
  const genericFn = () => {};
  const sandboxRequire = (name) => {
    if (name === 'express') {
      return { Router: () => ({
        get(path, ...handlers) { routes.set('GET ' + path, handlers[handlers.length - 1]); },
        put(path, ...handlers) { routes.set('PUT ' + path, handlers[handlers.length - 1]); },
        delete(path, ...handlers) { routes.set('DELETE ' + path, handlers[handlers.length - 1]); },
        post(path, ...handlers) { routes.set('POST ' + path, handlers[handlers.length - 1]); },
        patch(path, ...handlers) { routes.set('PATCH ' + path, handlers[handlers.length - 1]); },
        use() {},
      }) };
    }
    if (name === '../../config-loader') return appConfig;
    if (name === '../../utils/github-oidc') return realOidc;
    if (name === '../../utils/github-actions-oidc-config') return store;
    if (name === '../../logger') return { warn() {}, info() {}, error() {} };
    return new Proxy({}, {
      get(_t, prop) {
        if (prop === 'ADMIN_SETTINGS') return 'ADMIN_SETTINGS';
        return genericFn;
      },
    });
  };
  const module = { exports: {} };
  vm.runInNewContext(adminSource, {
    require: sandboxRequire,
    module, exports: module.exports,
    Logger: { info() {}, warn() {}, error() {} },
  });
  return routes;
}

test('admin GET/PUT/DELETE handlers round-trip settings that drive effective policy', async () => {
  const { store } = loadStore();
  const routes = loadAdminHandlers(store);
  const makeRes = () => ({ statusCode: 200, body: undefined, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });

  // Initial GET shows config.json fallback.
  let res = makeRes();
  await routes.get('GET /github-actions-oidc')({ body: {} }, res);
  assert.equal(res.body.source, 'config');
  assert.equal(res.body.publicOrigin, 'https://router.example.com');

  // Invalid PUT rejected with 400 and does not overwrite settings.
  res = makeRes();
  await routes.get('PUT /github-actions-oidc')({
    authUser: { username: 'admin' },
    body: { ...validBody, repositories: ['bad*repo'] },
  }, res);
  assert.equal(res.statusCode, 400);
  assert.ok(res.body.error);

  // Valid PUT saves and returns settings source, and exchange-side trust policy changes immediately.
  res = makeRes();
  await routes.get('PUT /github-actions-oidc')({ authUser: { username: 'admin' }, body: validBody }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.success, true);
  assert.equal(res.body.source, 'settings');
  assert.equal(res.body.userId, 7);
  assert.deepEqual(Array.from(res.body.eventNames), ['issue_comment']);
  assert.equal(res.body.active, true);

  const trust = await store.getEffectiveTrustPolicy();
  assert.equal(trust.userId, 7);

  // DELETE restores config.json policy.
  res = makeRes();
  await routes.get('DELETE /github-actions-oidc')({ authUser: { username: 'admin' } }, res);
  assert.equal(res.body.source, 'config');
  assert.equal(res.body.userId, 3);
  assert.equal((await store.getEffectiveTrustPolicy()).userId, 3);
});
