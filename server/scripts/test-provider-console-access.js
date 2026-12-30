'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const editionUtils = require('../utils/instance-edition');
const { normalizeProviderEndpoints, countProviderEndpoints } = require('../utils/provider-endpoints');
const { normalizeProviderKeyEntries, getApiKeySelectMode } = require('../utils/provider-keys');
const read = file => require('./test-support/router-source').read(file);
const logger = { info() {}, warn() {}, error() {} };

function response() {
  return {
    statusCode: 200,
    headers: {},
    set(name, value) { this.headers[String(name).toLowerCase()] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(data) { this.data = data; return this; },
  };
}

function loadMiddleware(options = {}) {
  const calls = [];
  const config = { runtime: options.runtime || 'server', edition: options.configuredEdition };
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (options.fail) throw new Error('database unavailable');
      if (sql.includes('instance_settings')) return { rows: options.edition == null ? [] : [{ edition: options.edition }] };
      return { rows: options.deleted ? [] : [{ id: 7, is_admin: options.admin === true }] };
    },
  };
  const context = {
    module: { exports: {} },
    require(name) {
      if (name === '../models/database') return { pool };
      if (name === '../config-loader') return config;
      if (name === '../utils/instance-edition') return editionUtils;
      if (name === '../utils/plugin-auth') return { applyAuthSession: async () => ({}) };
      throw new Error(name);
    },
  };
  vm.runInNewContext(read('middleware/auth.js'), context);
  return { ...context.module.exports, calls };
}

async function testProviderManagerMatrix() {
  const cases = [
    { edition: 'team', admin: true, expected: 200, providerManager: true },
    { edition: 'team', admin: false, expected: 403, providerManager: false },
    { edition: 'team', admin: false, sessionAdmin: true, expected: 403, providerManager: false, label: 'revoked admin' },
    { edition: 'personal', admin: false, expected: 200, providerManager: true },
    { edition: 'personal', admin: true, expected: 200, providerManager: true },
    { runtime: 'desktop-local', edition: 'personal', expected: 200, providerManager: true },
    { runtime: 'desktop-local', edition: 'team', admin: false, expected: 403, providerManager: false },
    { runtime: 'desktop-local', edition: 'team', admin: true, expected: 200, providerManager: true },
  ];
  for (const item of cases) {
    const middleware = loadMiddleware(item);
    const req = { session: { user: { id: 7, isAdmin: item.sessionAdmin === true } } };
    const res = response();
    let passed = false;
    await middleware.requireProviderManager(req, res, () => { passed = true; });
    assert.equal(passed ? 200 : res.statusCode, item.expected, item.label || JSON.stringify(item));
    if (item.sessionAdmin === true) assert.equal(req.session.user.isAdmin, false, 'revoked admin must be refreshed from DB');
    const access = await middleware.resolveProviderManagerAccess(item.admin === true);
    assert.equal(access.providerManager, item.providerManager, `providerManager capability ${JSON.stringify(item)}`);
  }
}

function extractRoute(source, method, route) {
  const marker = `router.${method}('${route}'`;
  const start = source.indexOf(marker);
  assert(start >= 0, `${method} ${route} not found`);
  // Find the balanced statement ending at "\n});" after start.
  const end = source.indexOf('\n});', start);
  assert(end > start, `end of ${route} not found`);
  return source.slice(start, end + 4);
}

async function testAuthMeCapability() {
  const source = fs.readFileSync(path.join(__dirname, '../routes/auth.js'), 'utf8');
  const routeText = extractRoute(source, 'get', '/me');
  for (const item of [
    { edition: 'team', admin: true, expected: true },
    { edition: 'team', admin: false, expected: false },
    { edition: 'team', admin: false, sessionAdmin: true, expected: false },
    { edition: 'personal', admin: false, expected: true },
    { edition: null, runtime: 'desktop-local', configuredEdition: 'personal', admin: false, expected: true },
  ]) {
    const middleware = loadMiddleware(item);
    let handler;
    const context = {
      router: { get(_path, ...callbacks) { handler = callbacks.at(-1); } },
      pool: {
        async query(sql) {
          if (sql.includes('FROM users')) return { rows: [{ password_hash: 'hash', is_admin: item.admin, suspended_at: null, policy_bypass: false, api_signature_enabled: false, api_signature_template: '', cloud_agent_enabled: false, cloud_agent_mode: 'light' }] };
          return { rows: [] };
        },
      },
      Logger: logger,
      process: { env: {} },
      isPasswordMissing: () => false,
      suspensionState: () => ({ suspended: false }),
      require(name) {
        if (name === '../middleware/auth') return middleware;
        throw new Error(name);
      },
    };
    vm.runInNewContext(routeText, context);
    const req = { session: { user: { id: 7, username: 'u', isAdmin: item.sessionAdmin === true ? true : !item.admin } } };
    const res = response();
    await handler(req, res);
    assert.equal(res.statusCode, 200, JSON.stringify(res.data));
    assert.equal(res.data.providerManager, item.expected, `auth/me providerManager ${JSON.stringify(item)}`);
    assert.equal(req.session.user.isAdmin, item.admin, 'auth/me refreshes admin flag from DB');
  }
}

async function testProviderDetailNoStore() {
  const source = fs.readFileSync(path.join(__dirname, '../routes/admin/provider-accounts.js'), 'utf8');
  const routeText = extractRoute(source, 'get', '/providers/:id');
  let handler;
  const provider = {
    id: 'p1', name: 'Provider', base_url: 'https://example.test/v1', format: 'openai',
    enabled: true, api_key: 'enc', api_keys: null, cpa_management_key: 'cpa-secret', magpie_gateway_key: 'magpie-secret',
    gateway_id: null, quota_mode: 'script', quota_script: '', created_by: null,
  };
  const context = {
    router: { get(_path, ...callbacks) { handler = callbacks.at(-1); } },
    requireAuth() {}, requireProviderManager() {},
    pool: {
      async query(sql) {
        if (sql.includes('SELECT * FROM providers')) return { rows: [provider] };
        if (sql.includes('provider_tags')) return { rows: [] };
        throw new Error(sql);
      },
    },
    Logger: logger,
    normalizeProviderKeyEntries,
    countProviderEndpoints,
    normalizeProviderEndpoints,
    getApiKeySelectMode,
  };
  vm.runInNewContext(routeText, context);
  const res = response();
  await handler({ params: { id: 'p1' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.data));
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.data.id, 'p1');
  assert(!('cpa_management_key' in res.data), 'cpa key must not leak');
  assert(!('magpie_gateway_key' in res.data), 'magpie key must not leak');
}

async function testQuickAddRoutePreviewAndAudit() {
  const source = fs.readFileSync(path.join(__dirname, '../routes/admin/providers.js'), 'utf8');
  const start = source.indexOf('const quickAddAudit = auditMiddleware');
  assert(start >= 0);
  const end = source.indexOf('\n});', source.indexOf("router.post('/providers/quick-add'", start)) + 4;
  const routeText = source.slice(start, end);
  for (const previewOnly of [true, false]) {
    let handlers = [];
    let auditCalls = 0;
    let registered = 0;
    const calls = [];
    const context = {
      router: { post(_path, ...callbacks) { handlers = callbacks; } },
      requireAuth(req, res, next) { next(); },
      requireProviderManager(req, res, next) { next(); },
      ACTIONS: { ADMIN_PROVIDER_CREATE: 'provider.create' },
      auditMiddleware() { return (req, res, next) => { auditCalls++; next(); }; },
      Logger: logger,
      AbortController,
      keyRefresher: { registerProvider() { registered++; } },
      async quickAddSystemProvider(args) {
        calls.push(args);
        if (args.previewOnly) return { preview: true, draft: { name: 'A', base_url: 'https://a.test/v1', api_key: 'sk-preview', format: 'openai', models_url: '', notes: '', has_api_key: true }, duplicates: [] };
        return { id: 'new-id', name: 'A', base_url: 'https://a.test/v1', format: 'openai', has_api_key: true };
      },
    };
    vm.runInNewContext(routeText, context);
    const req = { authUser: { id: 7 }, body: { text: 'A https://a.test/v1 key sk-preview', previewOnly }, on() {}, removeListener() {} };
    const res = response();
    const run = async (index) => {
      const fn = handlers[index];
      if (!fn) return;
      let nextCalled = false;
      await fn(req, res, () => { nextCalled = true; });
      if (nextCalled) await run(index + 1);
    };
    await run(0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].previewOnly, previewOnly);
    if (previewOnly) {
      assert.equal(auditCalls, 0, 'preview must not write create audit');
      assert.equal(registered, 0, 'preview must not register key refresher');
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.data.preview, true);
      assert.equal(res.data.draft.api_key, 'sk-preview');
    } else {
      assert.equal(auditCalls, 1, 'create mode keeps audit');
      assert.equal(registered, 1);
      assert.equal(res.headers['cache-control'], undefined);
      assert.equal(res.data.id, 'new-id');
    }
  }
}

async function testQuickAddPreviewUtility() {
  const dbPath = require.resolve('../models/database');
  const oauthPath = require.resolve('../utils/internal-oauth');
  const originalDb = require.cache[dbPath];
  const originalOauth = require.cache[oauthPath];
  const originalFetch = global.fetch;
  const queries = [];
  try {
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool: {
      async query(sql, params) {
        queries.push({ sql, params });
        if (sql.includes("ak.name ILIKE 'crewrouter'")) {
          return { rows: [{ id: 1, current_model_id: 'm1', queued_model_id: 'm1' }] };
        }
        if (sql.startsWith('SELECT id, name, base_url, format FROM providers')) {
          return { rows: [{ id: 'existing-1', name: 'DeepSeek', base_url: 'https://api.deepseek.com/v1', format: 'openai' }] };
        }
        if (sql.startsWith('INSERT INTO providers')) return { rows: [] };
        return { rows: [] };
      },
    } } };
    require.cache[oauthPath] = { id: oauthPath, filename: oauthPath, loaded: true, exports: { getInternalAccessToken: async () => 'internal-token' } };
    global.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"name":"DeepSeek","base_url":"https://api.deepseek.com/v1/chat/completions","api_key":"sk-test123456","format":"openai","models_url":"https://api.deepseek.com/v1/models","notes":"按量"}' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    delete require.cache[require.resolve('../utils/quick-add-provider')];
    const { quickAddSystemProvider } = require('../utils/quick-add-provider');
    const result = await quickAddSystemProvider({ userId: 7, text: 'DeepSeek https://api.deepseek.com/v1 sk-test123456', previewOnly: true });
    assert.equal(result.preview, true);
    assert.equal(result.draft.name, 'DeepSeek');
    assert.equal(result.draft.base_url, 'https://api.deepseek.com/v1');
    assert.equal(result.draft.api_key, 'sk-test123456');
    assert.equal(result.draft.format, 'openai');
    assert.equal(result.draft.models_url, 'https://api.deepseek.com/v1/models');
    assert.equal(result.draft.notes, '按量');
    assert.equal(result.duplicates.length, 1);
    assert.equal(result.duplicates[0].id, 'existing-1');
    assert(!queries.some(q => q.sql.startsWith('INSERT')), 'preview must not insert');
    assert(queries.some(q => q.sql.startsWith('SELECT id, name, base_url, format FROM providers')), 'duplicate detection query must run');
  } finally {
    global.fetch = originalFetch;
    if (originalDb) require.cache[dbPath] = originalDb; else delete require.cache[dbPath];
    if (originalOauth) require.cache[oauthPath] = originalOauth; else delete require.cache[oauthPath];
    delete require.cache[require.resolve('../utils/quick-add-provider')];
  }
}

async function testCsrf() {
  const { csrfProtection } = require('../middleware/csrf');
  const session = { user: { id: 7 }, csrfToken: 'expected-token' };
  for (const scenario of [
    { name: 'missing token', headers: {}, body: {}, expected: 403 },
    { name: 'valid header token', headers: { 'x-csrf-token': 'expected-token' }, body: {}, expected: 200 },
    { name: 'valid origin', headers: { origin: 'http://example.test', host: 'example.test' }, body: {}, expected: 200 },
  ]) {
    const req = {
      method: 'POST', baseUrl: '/api/admin', path: '/providers', session,
      headers: scenario.headers, body: scenario.body,
      protocol: 'http',
      get(name) { return this.headers[String(name).toLowerCase()] || ''; },
      app: { locals: { csrfAllowedOrigins: [] } },
    };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json() { return this; } };
    let passed = false;
    csrfProtection(req, res, () => { passed = true; });
    assert.equal(passed ? 200 : res.statusCode, scenario.expected, scenario.name);
  }
}

(async () => {
  await testProviderManagerMatrix();
  await testAuthMeCapability();
  await testProviderDetailNoStore();
  await testQuickAddRoutePreviewAndAudit();
  await testQuickAddPreviewUtility();
  await testCsrf();
  console.log('PASS provider console access: providerManager matrix, auth/me, no-store, quick-add preview/audit, CSRF');
})().catch(error => { console.error(error); process.exitCode = 1; });
