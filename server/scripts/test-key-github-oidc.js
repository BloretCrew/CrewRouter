'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const realOidc = require('../utils/github-oidc');
const realPerms = require('../utils/api-key-permissions');

const source = fs.readFileSync(path.resolve(__dirname, '../routes/user/keys-core.js'), 'utf8');

function loadRoutes(dbState = {}) {
  const routes = new Map();
  const queries = [];
  const dbQuery = async (sql, params) => {
    queries.push({ sql, params });
    if (sql.startsWith('INSERT INTO api_keys')) return { rows: [{ id: 7, name: params[3], key_prefix: params[2], permissions: JSON.parse(params[6]) }] };
    if (sql.startsWith('UPDATE api_keys SET github_oidc_enabled')) {
      if (sql.includes('RETURNING')) return { rows: [{ github_oidc_enabled: params[0], github_oidc_repositories: JSON.parse(params[1]) }] };
      return { rows: [] };
    }
    if (sql.startsWith('SELECT permissions FROM api_keys')) return { rows: [{ permissions: dbState.permissions || ['gateway.chat'] }] };
    if (sql.includes('FROM api_keys')) return { rows: [] };
    return { rows: [] };
  };
  const noop = () => {};
  const router = {
    get: (p, ...h) => routes.set('GET ' + p, h.at(-1)),
    post: (p, ...h) => routes.set('POST ' + p, h.at(-1)),
    put: (p, ...h) => routes.set('PUT ' + p, h.at(-1)),
    delete: noop,
    patch: noop,
  };
  const sandboxRequire = (name) => {
    if (name === 'express') return { Router: () => router };
    if (name === 'crypto' || name === 'node:crypto') return require('node:crypto');
    if (name === '../../utils/key-hash') return { sha256Hex: v => 'h' + v };
    if (name === '../../models/database') return { pool: { query: dbQuery, connect: async () => ({ query: dbQuery, release() {} }) } };
    if (name === '../../middleware/auth') return { requireAuth: noop, requireProviderAccessContext: noop };
    if (name === '../../logger') return { info: noop, warn: noop, error: noop };
    if (name === '../../utils/api-key-permissions') return realPerms;
    if (name === '../../utils/expected-multiplier') return { attachExpectedMultiplier: noop };
    if (name === '../../utils/benchmark-rankings') return { attachBenchmarkRankings: noop };
    if (name === '../../utils/model-series') return { attachModelSeriesIcons: noop };
    if (name === '../../utils/audit-log') return { ACTIONS: { API_KEY_CREATE: 'c', API_KEY_UPDATE: 'u' }, logAction: noop, auditMiddleware: () => noop };
    if (name === './shared') {
      return {
        getApiKeyAccess: async () => null,
        withApiKeyWrite: async (req, res, opts, write) => {
          const reply = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
          await write({ query: dbQuery }, reply, noop, { is_owner: true });
          return res.status(reply.statusCode).json(reply.body);
        },
      };
    }
    if (name === '../../utils/api-key-secret') return { encryptApiKeySecret: () => 'enc', revealApiKeySecret: () => '' };
    if (name === '../../utils/github-oidc') return realOidc;
    if (name === '../../plugins/hooks') return { hasSubscribers: () => false };
    if (name === '../../utils/plugin-key-events') return { emitKeyLifecycle: async () => {}, emitKeyEvent: noop };
    throw new Error('unexpected require: ' + name);
  };
  const module = { exports: {} };
  vm.runInNewContext(source, { require: sandboxRequire, module, exports: module.exports, Logger: { info: noop, warn: noop, error: noop } });
  return { routes, queries };
}

function makeRes() {
  return { statusCode: 200, body: undefined, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };
}

test('POST /api-keys creates a key with per-key GitHub OIDC enabled and repository list', async () => {
  const { routes, queries } = loadRoutes();
  const res = makeRes();
  await routes.get('POST /api-keys')({ authUser: { id: 5 }, body: { name: 'ci', githubOidcEnabled: true, githubOidcRepositories: 'octocat/app' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.github_oidc_enabled, true);
  assert.deepEqual(Array.from(res.body.github_oidc_repositories), ['octocat/app']);
  const update = queries.find(q => q.sql.includes('UPDATE api_keys SET github_oidc_enabled'));
  assert.ok(update, 'persists github_oidc columns');
});

test('POST /api-keys rejects invalid repository format or missing gateway.chat permission for OIDC', async () => {
  const { routes, queries } = loadRoutes();
  const r1 = makeRes();
  await routes.get('POST /api-keys')({ authUser: { id: 5 }, body: { githubOidcEnabled: true, githubOidcRepositories: 'bad*repo' } }, r1);
  assert.equal(r1.statusCode, 400);
  const r2 = makeRes();
  await routes.get('POST /api-keys')({ authUser: { id: 5 }, body: { githubOidcEnabled: true, permissions: [] } }, r2);
  assert.equal(r2.statusCode, 400);
  assert.equal(queries.some(q => q.sql.startsWith('INSERT INTO api_keys')), false);
});

test('PUT /api-keys/:id/github-oidc updates repositories and enforces gateway.chat permission', async () => {
  const { routes } = loadRoutes();
  const res = makeRes();
  await routes.get('PUT /api-keys/:id/github-oidc')({ authUser: { id: 5 }, params: { id: '7' }, body: { enabled: true, repositories: 'octocat/app' } }, res);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.github_oidc_enabled, true);
  assert.deepEqual(Array.from(res.body.github_oidc_repositories), ['octocat/app']);

  const noPerm = loadRoutes({ permissions: ['models.read'] });
  const r2 = makeRes();
  await noPerm.routes.get('PUT /api-keys/:id/github-oidc')({ authUser: { id: 5 }, params: { id: '7' }, body: { enabled: true } }, r2);
  assert.equal(r2.statusCode, 400);
});
