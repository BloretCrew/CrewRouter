'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { consoleScope } = require('../utils/oauth-scopes');

function stub(relativePath, exports) {
  const filename = require.resolve(relativePath);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

const queries = [];
const fakePool = {
  async query(sql, params = []) {
    queries.push({ sql, params });
    if (/FROM shortcuts/.test(sql)) return { rows: [] };
    if (/SELECT model.* FROM|FROM unnest\(/.test(sql) || /requested\.input/.test(sql)) {
      const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
      return { rows: ids.filter(id => id !== 'denied-model').map(id => ({ input: id })) };
    }
    return { rows: [] };
  },
};

stub('../models/database', { pool: fakePool });
stub('../logger', { info() {}, warn() {}, error() {}, debug() {} });

let currentSetting = { model_ids: ['model-a', 'model-b'], harness_models: { blora_agent: 'harness-model' } };
stub('../utils/oauth-app-models', {
  resolveEffectiveSetting: async () => currentSetting,
  getClientSetting: async () => currentSetting,
  listSettings: async () => [currentSetting],
  normalizeModelIds: require('../utils/oauth-app-models').normalizeModelIds,
  normalizeHarnessModels: require('../utils/oauth-app-models').normalizeHarnessModels,
  upsertSetting: async (_db, input) => ({ scope_type: input.authorizationId ? 'authorization' : 'client', ...input }),
  assertModelsAllowed: async (_db, _userId, ids) => (ids.includes('denied-model') ? '模型不存在或当前账户无权使用：denied-model' : null),
  MAX_MODEL_QUEUE_SIZE: 10,
});
stub('../utils/resolved-model-access', {
  getAuthorizedModelMatches: async (_db, _userId, ids) => new Map(ids.filter(id => id !== 'denied-model').map(id => [id, { upstreamOnly: false }])),
  getAuthorizedModelInputs: async (_db, _userId, ids) => new Set(ids.filter(id => id !== 'denied-model')),
});

const { refreshApiUserModelAuthorization, resolveModelQueueForRequest } = require('../routes/gateway/model-queue');

test('OAuth scope mapping lets keys:manage tokens manage oauth-app-models', () => {
  assert.equal(consoleScope('GET', '/api/user/oauth-app-models'), 'keys:manage');
  assert.equal(consoleScope('PUT', '/api/user/oauth-app-models'), 'keys:manage');
});

test('account-level OAuth routes through the app model queue instead of key queue or raw model', async () => {
  currentSetting = { model_ids: ['model-a', 'model-b'], harness_models: { blora_agent: 'harness-model' } };
  const apiUser = {
    userId: 1, keyId: null, oauthAuthorizationId: 7, oauthClientId: 'blora-agent',
  };
  await refreshApiUserModelAuthorization(apiUser);
  assert.deepEqual(apiUser.modelQueue, ['model-a', 'model-b']);
  assert.deepEqual(apiUser.harnessModels, { blora_agent: 'harness-model' });

  // model: "auto" uses the app queue in order
  const autoResolved = resolveModelQueueForRequest(apiUser, { body: { model: 'auto' }, headers: {} });
  assert.deepEqual(autoResolved.queue, ['model-a', 'model-b']);
  assert.equal(autoResolved.oauthAppQueue, true);

  // A bound explicit model moves to the front, keeping the rest as fallbacks.
  const explicit = resolveModelQueueForRequest(apiUser, { body: { model: 'model-b' }, headers: {} });
  assert.deepEqual(explicit.queue, ['model-b', 'model-a']);

  // An unbound raw model name cannot bypass the bound queue.
  const unbound = resolveModelQueueForRequest(apiUser, { body: { model: 'other-model' }, headers: {} });
  assert.deepEqual(unbound.queue, ['model-a', 'model-b']);

  // Harness-specific binding overrides the app default queue.
  const harness = resolveModelQueueForRequest(apiUser, { body: { model: 'auto' }, headers: { 'x-crewrouter-client': 'blora-agent' } });
  assert.deepEqual(harness.queue, ['harness-model']);
  assert.equal(harness.harnessOverride, true);
});

test('unauthorized models in app settings are filtered out of the effective queue', async () => {
  currentSetting = { model_ids: ['model-a', 'denied-model', 'model-b'], harness_models: {} };
  const apiUser = { userId: 1, keyId: null, oauthAuthorizationId: 7, oauthClientId: 'blora-agent' };
  await refreshApiUserModelAuthorization(apiUser);
  assert.deepEqual(apiUser.modelQueue, ['model-a', 'model-b']);
});

test('API key users keep their key queue behavior unchanged', () => {
  const apiUser = {
    userId: 1, keyId: 42, modelQueue: ['key-model'], harnessModels: {},
    requestModelBindings: [], modelAuthorization: { deniedRequestModelBindings: [] },
  };
  const resolved = resolveModelQueueForRequest(apiUser, { body: { model: 'requested-model' }, headers: {} });
  assert.deepEqual(resolved.queue, ['key-model']);
});

function loadRoutes({ actorType = 'oauth_app', clientId = 'blora-agent', userId = 1 } = {}) {
  const routes = new Map();
  const router = {
    get(route, ...handlers) { routes.set(`GET ${route}`, handlers); },
    put(route, ...handlers) { routes.set(`PUT ${route}`, handlers); },
  };
  const pool = {
    async query(sql) {
      if (/SELECT id FROM oauth_authorizations/.test(sql)) return { rows: [] };
      return { rows: [] };
    },
  };
  const mocks = {
    express: { Router: () => router },
    '../../models/database': { pool },
    '../../logger': { error() {}, warn() {}, info() {} },
    '../../middleware/auth': { requireAuth(_req, _res, next) { next(); } },
    '../../utils/oauth-app-models': {
      MAX_MODEL_QUEUE_SIZE: 10,
      normalizeModelIds: require('../utils/oauth-app-models').normalizeModelIds,
      normalizeHarnessModels: require('../utils/oauth-app-models').normalizeHarnessModels,
      listSettings: async () => [],
      getClientSetting: async () => null,
      resolveEffectiveSetting: async () => null,
      assertModelsAllowed: async (_db, _userId, ids) => (ids.includes('denied-model') ? '模型不可用：denied-model' : null),
      upsertSetting: async (_db, input) => ({
        scope_type: input.authorizationId != null ? 'authorization' : 'client',
        client_id: input.clientId,
        authorization_id: input.authorizationId,
        model_ids: input.modelIds,
        harness_models: input.harnessModels,
      }),
    },
    '../../utils/oauth-clients': { resolveClient: async (_pool, _cfg, id) => (id === 'blora-agent' ? { client_id: id } : null) },
    '../../config-loader': {},
  };
  const file = path.resolve(__dirname, '../routes/user/oauth-app-models.js');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module,
    exports: module.exports,
    require(name) {
      if (mocks[name]) return mocks[name];
      return name.startsWith('.') ? require(path.resolve(path.dirname(file), name)) : require(name);
    },
  }, { filename: file });

  async function call(method, route, { body = {}, query = {} } = {}) {
    const handlers = routes.get(`${method} ${route}`);
    const req = {
      method, path: route, body, query, headers: {},
      authUser: { id: userId },
      authActor: actorType === 'oauth_app'
        ? { type: 'oauth_app', clientId, authorizationId: 99, scopes: ['keys:manage'] }
        : { type: 'session', user: { id: userId } },
    };
    const res = {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(value) { this.body = value; return this; },
    };
    for (const handler of handlers) {
      let nextCalled = false;
      await handler(req, res, () => { nextCalled = true; });
      if (!nextCalled || res.body !== null) break;
    }
    return res;
  }
  return { call };
}

test('OAuth app can update its own binding and cannot target another client or foreign authorization', async () => {
  const { call } = loadRoutes();
  const ok = await call('PUT', '/oauth-app-models', { body: { model_ids: ['model-a', 'model-b'] } });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body.model_ids, ['model-a', 'model-b']);
  assert.equal(ok.body.client_id, 'blora-agent');
  assert.equal(ok.body.scope_type, 'client');

  // Even if a forged client_id is passed in body, OAuth actor is bound to its own client_id.
  const forged = await call('PUT', '/oauth-app-models', { body: { client_id: 'other-client', model_ids: ['model-a'] } });
  assert.equal(forged.statusCode, 200);
  assert.equal(forged.body.client_id, 'blora-agent');

  const invalid = await call('PUT', '/oauth-app-models', { body: { model_ids: ['denied-model'] } });
  assert.equal(invalid.statusCode, 400);
});

test('settings validation enforces queue size and valid harness names', () => {
  const file = require.resolve('../utils/oauth-app-models');
  delete require.cache[file];
  const real = require(file);
  delete require.cache[file];
  require.cache[file] = {
    id: file,
    filename: file,
    loaded: true,
    exports: {
      resolveEffectiveSetting: async () => currentSetting,
      getClientSetting: async () => currentSetting,
      listSettings: async () => [currentSetting],
      normalizeModelIds: real.normalizeModelIds,
      normalizeHarnessModels: real.normalizeHarnessModels,
      upsertSetting: async () => ({}),
      assertModelsAllowed: async () => null,
      MAX_MODEL_QUEUE_SIZE: 10,
    },
  };
  assert.deepEqual(real.normalizeModelIds(['a', 'a', ' b ']), ['a', 'b']);
  assert.ok(real.normalizeModelIds(Array.from({ length: 11 }, (_, i) => `m${i}`)).error);
  assert.ok(real.normalizeHarnessModels({ not_a_harness: 'm' }).error);
  assert.deepEqual(real.normalizeHarnessModels({ blora_agent: 'm1' }), { blora_agent: 'm1' });
});
