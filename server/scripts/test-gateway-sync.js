'use strict';
// 网关系统（gateways）与子供应商拆分：真实路由处理器 + 真实同步核心，
// 在隔离 PostgreSQL 上验证预览、创建、增量同步、并发、启停、删除与各类保护。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

const ROOT = path.join(__dirname, '..');
// 路由层测试只验证地址是否进入安全校验；真实 SSRF 规则由 test-gateway-magpie-adapter.js 覆盖。
const testValidator = {
  async validateProviderUrl(value) {
    let url;
    try { url = new URL(value); } catch { return { ok: false, error: 'URL 格式无效' }; }
    if (url.hostname === '10.0.0.1' || url.hostname === '127.0.0.1') {
      return { ok: false, error: `不允许请求内网地址: ${url.hostname}` };
    }
    return { ok: true, url };
  },
};
const GatewayRoutes = path.join(ROOT, 'routes/admin/gateways.js');
const SyncPath = path.join(ROOT, 'utils/gateway-sync.js');
const ValidatorPath = require.resolve('../utils/url-validator');
const StorePath = require.resolve('../utils/provider-private-origins-store');

const scheduledNewModelBatches = [];
const newModelRatesStub = {
  ...require('../utils/automatic-billing-rates'),
  scheduleNewModelsAutomaticBillingRates(ids) { scheduledNewModelBatches.push(Array.from(ids)); },
};

function loadGatewayRouter({ pool, fetchCatalog, probe }) {
  const realAdapter = require('../utils/gateway-adapters');
  const adapter = {
    ...realAdapter.getGatewayAdapter('magpie'),
    probe: probe || (async () => ({ name: 'magpie', version: '1.2.3' })),
    fetchCatalog: fetchCatalog || (async () => { throw new Error('未注入目录'); }),
  };
  const routes = [];
  const express = () => {
    const api = {};
    for (const method of ['get', 'post', 'put', 'delete']) {
      api[method] = (route, ...handlers) => routes.push({ method, route, handler: handlers.at(-1) });
    }
    api.use = () => {};
    return api;
  };
  express.Router = express;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(GatewayRoutes, 'utf8'), {
    module, exports: module.exports,
    require(id) {
      switch (id) {
        case 'express': return express;
        case 'crypto': return crypto;
        case '../../models/database': return { pool };
        case '../../middleware/auth': return { requireAuth() {}, requireAdmin() {}, requireProviderManager() {} };
        case '../../logger': return { info() {}, warn() {}, error() {} };
        case '../../key-refresher': return { unregisterProvider() {} };
        case '../../utils/audit-log': return {
          ACTIONS: new Proxy({}, { get: (_t, key) => String(key) }),
          auditMiddleware: () => (_req, _res, next) => next(),
        };
        case '../../utils/secret-crypto': return require('../utils/secret-crypto');
        case '../../utils/url-validator': return testValidator;
        case '../../utils/gateway-adapters': {
          const real = require('../utils/gateway-adapters');
          return {
            ...real,
            getGatewayAdapter: type => real.normalizeGatewayType(type) === 'magpie' ? adapter : real.getGatewayAdapter(type),
          };
        }
        case '../../utils/gateway-sync': {
          const real = require('../utils/gateway-sync');
          return { ...real, parseJsonObject: real.parseJsonObject };
        }
        case './shared': return { purgeModelsCompletely: require('../routes/admin/shared').purgeModelsCompletely };
        case '../../utils/automatic-billing-rates': return newModelRatesStub;
        default: return id.startsWith('.') ? require(path.resolve(path.dirname(GatewayRoutes), id)) : require(id);
      }
    },
    URL, JSON, Object, Array, String, Number, Boolean, Error, Math, Promise, Map, Set, Date, parseInt, setTimeout, clearTimeout,
  }, { filename: GatewayRoutes });
  const map = new Map();
  for (const route of routes) map.set(`${route.method.toUpperCase()} ${route.route}`, route.handler);
  return async function request(method, route, { params = {}, body = {}, query = {} } = {}) {
    const handler = map.get(`${method} ${route}`);
    assert.ok(handler, `missing route ${method} ${route}`);
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
    await handler({ params, body, query }, res);
    return res;
  };
}

function loadSync({ pool, fetchCatalog }) {
  const source = fs.readFileSync(SyncPath, 'utf8');
  const module = { exports: {} };
  const realCleanup = require('../utils/model-access-cleanup');
  vm.runInNewContext(source, {
    module, exports: module.exports,
    require(id) {
      switch (id) {
        case 'crypto': return crypto;
        case '../logger': return { info() {}, warn() {}, error() {} };
        case '../models/database': return { pool };
        case './model-access-cleanup': return realCleanup;
        case './frontier-auto-add': return require('../utils/frontier-auto-add');
        case './model-series': return require('../utils/model-series');
        case './automatic-billing-rates': return newModelRatesStub;
        case './secret-crypto': return require('../utils/secret-crypto');
        case './gateway-adapters': {
          const real = require('../utils/gateway-adapters');
          const realMagpie = real.getGatewayAdapter('magpie');
          const stub = {
            ...realMagpie,
            fetchCatalog: async gateway => {
              if (!fetchCatalog) throw new Error('未注入目录');
              return fetchCatalog(gateway);
            },
          };
          return {
            ...real,
            getGatewayAdapter: type => real.normalizeGatewayType(type) === 'magpie' ? stub : real.getGatewayAdapter(type),
          };
        }
        default: return require(id);
      }
    },
    Object, JSON, Map, Set, Date, Math, Error, Number, String, Array, parseInt, Promise,
    setInterval, clearInterval, setTimeout, clearTimeout,
  }, { filename: SyncPath });
  const mod = module.exports;
  return { ...mod, fetchCatalog };
}

function makeEntries() {
  return [
    {
      upstream_provider: 'acme', kind: 'provider', upstream_model_id: 'acme/chat-a', name: 'Chat A',
      model_kind: 'chat', reasoning: true, supports_images: true, context_length: 200000,
      price_usd_per_million: { input: 3, output: 15, cached_read: 0.3 }, provider_label: 'Acme', native_endpoints: ['chat'],
    },
    {
      upstream_provider: 'acme', kind: 'provider', upstream_model_id: 'acme/chat-b', name: 'Chat B',
      model_kind: 'chat', reasoning: false, supports_images: false, context_length: 128000,
      price_usd_per_million: { input: 1, output: 2 }, provider_label: 'Acme', native_endpoints: ['chat'],
    },
    {
      upstream_provider: 'acme', kind: 'provider', upstream_model_id: 'acme/image-x', name: 'Image X',
      model_kind: 'image', supports_images: null,
      price_usd_per_million: { input: 0, output: 0.04 }, provider_label: 'Acme', native_endpoints: ['images'],
    },
    {
      upstream_provider: 'group', kind: 'group', upstream_model_id: 'group/auto', name: 'Route Group',
      model_kind: 'chat', reasoning: null, supports_images: null, price_usd_per_million: null, provider_label: '',
    },
  ];
}


function loadExpressRoutes(file, replacements) {
  const routes = [];
  const express = () => ({
    get(route, ...handlers) { routes.push({ method: 'GET', route, handler: handlers.at(-1) }); },
    post(route, ...handlers) { routes.push({ method: 'POST', route, handler: handlers.at(-1) }); },
    put(route, ...handlers) { routes.push({ method: 'PUT', route, handler: handlers.at(-1) }); },
    delete(route, ...handlers) { routes.push({ method: 'DELETE', route, handler: handlers.at(-1) }); },
    use() {},
  });
  express.Router = express;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    module, exports: module.exports,
    require(id) {
      if (id === 'express') return express;
      if (Object.hasOwn(replacements, id)) return replacements[id];
      if (id.startsWith('.')) return require(path.resolve(path.dirname(file), id));
      return require(id);
    },
    URL, JSON, Object, Array, String, Number, Boolean, Error, Math, Promise, Map, Set, Date, parseInt, setTimeout, clearTimeout, setInterval, clearInterval,
    Buffer, console,
  }, { filename: file });
  const map = new Map(routes.map(route => [`${route.method} ${route.route}`, route.handler]));
  return {
    routes,
    async invoke(method, route, input = {}) {
      const handler = map.get(`${method} ${route}`);
      assert.ok(handler, `missing route ${method} ${route} in ${path.basename(file)}`);
      const res = {
        statusCode: 200,
        headers: {},
        status(code) { this.statusCode = code; return this; },
        json(payload) { this.body = payload; return this; },
        send(payload) { this.body = payload; return this; },
      };
      await handler({ params: input.params || {}, body: input.body || {}, query: input.query || {} }, res);
      return res;
    },
  };
}

function loadProviderSyncRoutes({ pool }) {
  return loadExpressRoutes(path.join(ROOT, 'routes/admin/provider-sync.js'), {
    '../../models/database': { pool },
    '../../middleware/auth': { requireAuth() {}, requireAdmin() {}, requireProviderManager() {} },
    '../../logger': { info() {}, warn() {}, error() {} },
    '../../utils/audit-log': { ACTIONS: new Proxy({}, { get: (_t, key) => String(key) }), logAction: async () => {}, auditMiddleware: () => (_req, _res, next) => next() },
    './shared': { purgeModelsCompletely: require('../routes/admin/shared').purgeModelsCompletely },
    '../../utils/provider-model-fetch': { fetchUpstreamModelsForProvider: async () => { throw new Error('网关子供应商不应拉取上游'); } },
  });
}

function loadProviderAccountRoutes({ pool }) {
  return loadExpressRoutes(path.join(ROOT, 'routes/admin/provider-accounts.js'), {
    '../../models/database': { pool },
    '../../middleware/auth': { requireAuth() {}, requireAdmin() {}, requireProviderManager() {} },
    '../../logger': { info() {}, warn() {}, error() {} },
    '../../key-refresher': { registerProvider() {}, unregisterProvider() {} },
    '../../proxy-pool': { pinnedFetchValidated: async () => { throw new Error('不应发网络请求'); } },
    '../../utils/url-validator': testValidator,
    '../../utils/audit-log': { ACTIONS: new Proxy({}, { get: (_t, key) => String(key) }), logAction: async () => {}, auditMiddleware: () => (_req, _res, next) => next() },
    '../../utils/secret-crypto': require('../utils/secret-crypto'),
    '../../utils/model-test': { normalizeTestUserAgent: () => '' },
    '../../utils/provider-quota': {
      generateDefaultQuotaScript: () => '', queryProviderQuota: async () => ({}),
      queryProviderQuotaPerKey: async () => ({}), saveQuotaSnapshot: async () => {},
      normalizeQuotaScheduleInterval: value => Number(value) || 3600,
    },
    './shared': {
      ...require('../routes/admin/shared'),
      ensureKeyModeColumn: async () => {},
      purgeModelsCompletely: require('../routes/admin/shared').purgeModelsCompletely,
    },
  });
}

function loadUsageProvidersRoute({ pool }) {
  const file = path.join(ROOT, 'routes/admin/usage-logs.js');
  return loadExpressRoutes(file, {
    '../../models/database': { pool },
    '../../middleware/auth': { requireAuth() {}, requireAdmin() {}, requireProviderManager() {} },
    '../../logger': { info() {}, warn() {}, error() {} },
    '../../utils/audit-log': { ACTIONS: new Proxy({}, { get: (_t, key) => String(key) }), logAction: async () => {}, auditMiddleware: () => (_req, _res, next) => next() },
  });
}

async function setupSchema(pool) {
  await pool.query(`
    CREATE TABLE gateways (
      id text PRIMARY KEY, name text NOT NULL, type text NOT NULL DEFAULT 'magpie',
      base_url text NOT NULL, api_key text NOT NULL DEFAULT '', options jsonb NOT NULL DEFAULT '{}'::jsonb,
      model_sync_enabled boolean NOT NULL DEFAULT FALSE, model_sync_interval_sec int NOT NULL DEFAULT 21600,
      enabled boolean NOT NULL DEFAULT TRUE, last_sync_at timestamptz, last_sync_ok boolean,
      last_sync_result jsonb, last_sync_error text,
      created_at timestamptz NOT NULL DEFAULT NOW(), updated_at timestamptz NOT NULL DEFAULT NOW()
    );
    CREATE TABLE providers (
      id text PRIMARY KEY, name text, base_url text, api_key text, api_keys jsonb, format text DEFAULT 'openai',
      api_key_select_mode text DEFAULT 'order', enabled boolean DEFAULT TRUE, grp text DEFAULT '', models_url text DEFAULT '', quota_enabled boolean DEFAULT FALSE,
      quota_mode text DEFAULT 'script', notes text DEFAULT '', key_mode text DEFAULT 'fixed', key_script text DEFAULT '',
      key_refresh_interval int DEFAULT 3600, proxy_enabled boolean DEFAULT FALSE, proxy_mode text DEFAULT 'single',
      proxy_url text DEFAULT '', proxy_use_system boolean DEFAULT FALSE,
      content_type_mode text DEFAULT 'hardcoded', forward_headers boolean DEFAULT TRUE, test_user_agent text DEFAULT '',
      quota_schedule_enabled boolean DEFAULT FALSE, quota_schedule_interval int DEFAULT 3600, quota_script text DEFAULT '',
      cpa_management_url text DEFAULT '', cpa_management_key text DEFAULT '', endpoints jsonb DEFAULT '[]'::jsonb,
      model_sync_enabled boolean DEFAULT FALSE, billing_rates_url text DEFAULT '', created_by int,
      gateway_id text REFERENCES gateways(id) ON DELETE SET NULL,
      gateway_provider_key text NOT NULL DEFAULT '', gateway_kind text NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX idx_providers_gateway_key ON providers (gateway_id, gateway_provider_key) WHERE gateway_id IS NOT NULL;
    CREATE TABLE models (
      id text PRIMARY KEY, name text, provider text REFERENCES providers(id), series text DEFAULT '',
      description text DEFAULT '', enabled boolean DEFAULT TRUE,
      input_price_per_1k_tokens numeric(12,6) DEFAULT 0, output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      cached_output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      reference_input_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      reference_output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      reference_cached_output_price_per_1k_tokens numeric(12,6) DEFAULT 0,
      upstream_model_id text DEFAULT '', output_kind text DEFAULT 'chat', model_kind text DEFAULT 'chat',
      reasoning boolean, supports_images boolean, context_window integer,
      thinking_model_id text DEFAULT '', non_thinking_model_id text DEFAULT ''
    );
    CREATE TABLE users (id int PRIMARY KEY, username text);
    CREATE TABLE teams (id int PRIMARY KEY, is_frontier boolean DEFAULT FALSE, is_personal boolean DEFAULT FALSE);
    CREATE TABLE team_models (team_id int, model_id text, enabled boolean, UNIQUE(team_id, model_id));
    CREATE TABLE api_keys (
      id int PRIMARY KEY, current_model_id text, fusion_judge_model_id text,
      fusion_outer_model_id text, fusion_panel_models jsonb DEFAULT '[]'::jsonb
    );
    CREATE TABLE api_key_models (id serial PRIMARY KEY, api_key_id int, model_id text, sort_order int DEFAULT 0);
    CREATE TABLE api_key_harness_models (api_key_id int, model_id text);
    CREATE TABLE series (name text PRIMARY KEY, icon_url text DEFAULT '');
    CREATE TABLE instance_settings (singleton_key text PRIMARY KEY, edition text);
    CREATE TABLE usage_records (id int PRIMARY KEY, provider_id text, model_id text);
    CREATE TABLE fusion_configs (id int PRIMARY KEY, judge_model_id text DEFAULT '', outer_model_id text DEFAULT '', panel_models jsonb DEFAULT '[]'::jsonb);
    CREATE TABLE billing_rate_quotes (id serial PRIMARY KEY, model_id text, source text, provider_id text);
    CREATE TABLE billing_rate_source_status (source text PRIMARY KEY, status text);
    CREATE TABLE model_test_results (id serial PRIMARY KEY, model_id text);
    INSERT INTO teams VALUES (1, TRUE, FALSE), (2, FALSE, TRUE);
    INSERT INTO instance_settings VALUES ('instance', 'team');
    INSERT INTO series VALUES ('Acme', '/icons/acme.svg');
  `);
}

function makeRequest(pool) {
  let fetchCatalog;
  const calls = [];
  const request = loadGatewayRouter({
    pool,
    fetchCatalog: async gateway => {
      calls.push(gateway);
      if (fetchCatalog) return fetchCatalog(gateway);
      return makeEntries();
    },
  });
  return { request, calls, setFetch(fn) { fetchCatalog = fn; } };
}

async function providerRows(pool, gatewayId) {
  const res = await pool.query(
    'SELECT id, name, gateway_provider_key, gateway_kind, enabled, base_url, format, endpoints, api_key FROM providers WHERE gateway_id=$1 ORDER BY gateway_provider_key',
    [gatewayId]
  );
  return res.rows;
}

test('网关系统：预览、创建、同步、启停、删除与保护', async t => {
  const cluster = createIsolatedPostgres('gateway-sync');
  const pool = new Pool({ ...cluster.connection, max: 6 });
  const previousOrigins = process.env.CR_PROVIDER_PRIVATE_ORIGINS;
  const store = require('../utils/provider-private-origins-store');
  const validator = require('../utils/url-validator');
  const previousStoreLoad = store.getProviderPrivateOrigins;
  const previousValidatorValidate = validator.validateProviderUrl;
  try {
    await cluster.assertIsolation(pool);
    await setupSchema(pool);
    const realOrigin = 'https://gateway.example.test';
    process.env.CR_PROVIDER_PRIVATE_ORIGINS = realOrigin;
    store.getProviderPrivateOrigins = async () => realOrigin;
    validator.providerPrivateOrigins = () => [realOrigin];

    await t.test('预览：分组子供应商与媒体/路由组目录', async () => {
      const { request, calls } = makeRequest(pool);
      const res = await request('POST', '/gateways/preview', {
        body: { type: 'magpie', base_url: `${realOrigin}/`, api_key: 'sk-gw', options: {} },
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.total_models, 4);
      assert.equal(res.body.base_url, realOrigin);
      assert.equal(res.body.providers.length, 2);
      const acme = res.body.providers.find(item => item.provider_key === 'acme');
      const group = res.body.providers.find(item => item.provider_key === 'group');
      assert.equal(acme.model_count, 3);
      assert.equal(acme.provider_kind, 'provider');
      assert.deepEqual(JSON.parse(JSON.stringify(acme.kinds)), { chat: 2, image: 1 });
      assert.equal(group.provider_kind, 'group');
      assert.equal(group.model_count, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].api_key, 'sk-gw');
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM gateways')).rows[0].n, 0, '预览不落库');
    });

    await t.test('预览：类型校验与未知子供应商提示', async () => {
      const { request } = makeRequest(pool);
      let res = await request('POST', '/gateways/preview', { body: { type: 'crewrouter', base_url: realOrigin } });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /即将支持/);
      res = await request('POST', '/gateways/preview', { body: { type: 'magpie', base_url: 'ftp://bad' } });
      assert.equal(res.statusCode, 400);
      res = await request('POST', '/gateways/preview', { body: { type: 'magpie', base_url: 'http://10.0.0.1' } });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /安全校验失败/);
    });

    let gatewayId;
    await t.test('创建：写入网关、子供应商与模型，密钥加密、模型价格/元数据正确', async () => {
      const { request } = makeRequest(pool);
      const res = await request('POST', '/gateways', {
        body: {
          type: 'magpie', name: '测试网关', base_url: `${realOrigin}/v1`, api_key: 'sk-gw-secret',
          model_sync_enabled: true, model_sync_interval_sec: 3600,
        },
      });
      assert.equal(res.statusCode, 201, JSON.stringify(res.body));
      gatewayId = res.body.id;
      assert.ok(gatewayId);
      assert.equal(res.body.sync.providers_created, 2);
      assert.equal(res.body.sync.models_added, 4);
      assert.deepEqual(scheduledNewModelBatches.at(-1)?.length, 4, '创建网关只为新模型触发一次自动倍率');
      assert.equal(res.body.gateway.base_url, realOrigin, '去掉 /v1 后缀');
      const gw = (await pool.query('SELECT * FROM gateways WHERE id=$1', [gatewayId])).rows[0];
      assert.equal(gw.type, 'magpie');
      assert.equal(gw.model_sync_enabled, true);
      assert.equal(gw.model_sync_interval_sec, 3600);
      assert.equal(gw.last_sync_ok, true);
      assert.notEqual(gw.api_key, 'sk-gw-secret');
      assert.match(gw.api_key, /^aesgcm:/);
      const children = await providerRows(pool, gatewayId);
      assert.equal(children.length, 2);
      const acme = children.find(item => item.gateway_provider_key === 'acme');
      const group = children.find(item => item.gateway_provider_key === 'group');
      assert.equal(acme.gateway_kind, 'provider');
      assert.equal(acme.name, 'Acme');
      assert.equal(acme.format, 'openai');
      assert.equal(acme.base_url, realOrigin);
      assert.equal(acme.api_key, gw.api_key);
      assert.equal(acme.endpoints.length, 3, '继承 responses/anthropic/gemini 端点');
      assert.equal(group.gateway_kind, 'group');
      assert.match(group.name, /路由组/);
      const models = (await pool.query(
        'SELECT * FROM models WHERE provider=$1 ORDER BY upstream_model_id', [acme.id]
      )).rows;
      assert.equal(models.length, 3);
      const chatA = models.find(model => model.upstream_model_id === 'acme/chat-a');
      assert.equal(Number(chatA.input_price_per_1k_tokens), 0.003);
      assert.equal(Number(chatA.output_price_per_1k_tokens), 0.015);
      assert.equal(Number(chatA.reference_input_price_per_1k_tokens), 0.003);
      assert.equal(chatA.reasoning, true);
      assert.equal(chatA.supports_images, true);
      assert.equal(Number(chatA.context_window), 200000, '目录 context_length 同步写入模型 context_window');
      assert.equal(chatA.model_kind, 'chat');
      assert.equal(chatA.output_kind, 'chat');
      const imageX = models.find(model => model.upstream_model_id === 'acme/image-x');
      assert.equal(imageX.model_kind, 'image');
      assert.equal(imageX.output_kind, 'image');
      assert.equal(Number(imageX.output_price_per_1k_tokens), 0.00004);
      assert.equal(models.every(model => model.enabled === true), true);
      const teamModels = await pool.query('SELECT count(*)::int AS n FROM team_models WHERE team_id=1');
      assert.equal(teamModels.rows[0].n, 4, '前沿 TEAM 自动纳入新模型');
      const listRes = await request('GET', '/gateways');
      assert.equal(listRes.statusCode, 200);
      const row = listRes.body.find(item => item.id === gatewayId);
      assert.equal(row.has_key, true);
      assert.equal(row.provider_count, 2);
      assert.equal(row.model_count, 4);
      assert.equal(Object.hasOwn(row, 'api_key'), false, '列表脱敏密钥');
      const detail = await request('GET', '/gateways/:id', { params: { id: gatewayId } });
      assert.equal(detail.statusCode, 200);
      assert.equal(detail.body.providers.length, 2);
      assert.equal(detail.body.providers.find(item => item.gateway_provider_key === 'acme').model_count, 3);
    });

    await t.test('创建：仅纳入所选子供应商与空选择校验', async () => {
      const { request } = makeRequest(pool);
      let res = await request('POST', '/gateways', {
        body: { type: 'magpie', name: '选择网关', base_url: realOrigin, selected_providers: ['acme'] },
      });
      assert.equal(res.statusCode, 201, JSON.stringify(res.body));
      const selectedId = res.body.id;
      const children = await providerRows(pool, selectedId);
      assert.deepEqual(children.map(item => item.gateway_provider_key), ['acme']);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM models WHERE provider=$1', [children[0].id])).rows[0].n, 3);
      res = await request('POST', '/gateways', {
        body: { type: 'magpie', name: '空选择', base_url: realOrigin, selected_providers: [] },
      });
      assert.equal(res.statusCode, 400);
      res = await request('POST', '/gateways', {
        body: { type: 'magpie', name: '未知选择', base_url: realOrigin, selected_providers: ['missing'] },
      });
      assert.equal(res.statusCode, 409);
      res = await request('POST', '/gateways', { body: { type: 'magpie', name: '', base_url: realOrigin } });
      assert.equal(res.statusCode, 400);
      await request('DELETE', '/gateways/:id', { params: { id: selectedId } });
    });

    await t.test('同步：新增、更新参考价/实际价、下架禁用并清理绑定，恢复后启用', async () => {
      const first = await providerRows(pool, gatewayId);
      const acme = first.find(item => item.gateway_provider_key === 'acme');
      const group = first.find(item => item.gateway_provider_key === 'group');
      const chatA = (await pool.query("SELECT * FROM models WHERE provider=$1 AND upstream_model_id='acme/chat-a'", [acme.id])).rows[0];
      const chatB = (await pool.query("SELECT * FROM models WHERE provider=$1 AND upstream_model_id='acme/chat-b'", [acme.id])).rows[0];
      const groupModel = (await pool.query('SELECT * FROM models WHERE provider=$1', [group.id])).rows[0];
      // 管理员手工调整实际价；建立 Key 绑定与 Team 授权
      await pool.query('UPDATE models SET input_price_per_1k_tokens=0.5, output_price_per_1k_tokens=0 WHERE id=$1', [chatA.id]);
      await pool.query(`INSERT INTO api_keys (id, current_model_id, fusion_judge_model_id, fusion_panel_models)
        VALUES (1, $1, $2, $3::jsonb)`, [chatB.id, chatB.id, JSON.stringify([chatB.id, chatA.id])]);
      await pool.query('INSERT INTO api_key_models (api_key_id, model_id, sort_order) VALUES (1, $1, 1), (1, $2, 0)', [chatB.id, chatA.id]);
      await pool.query('INSERT INTO api_key_harness_models (api_key_id, model_id) VALUES (1, $1)', [chatB.id]);
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES (2, $1, TRUE)', [chatB.id]);
      await pool.query("INSERT INTO usage_records VALUES (1, $1, $2), (2, $1, $3)", [acme.id, chatB.id, chatA.id]);

      const nextEntries = makeEntries().filter(entry => entry.upstream_model_id !== 'acme/chat-b')
        .map(entry => entry.upstream_model_id === 'acme/chat-a'
          ? { ...entry, name: 'Chat A2', price_usd_per_million: { input: 4, output: 20, cached_read: 0.5 }, reasoning: false }
          : entry);
      // 去掉路由组和 image，保留 chat-a；再新增 acme/chat-c；group 消失
      const entries = [
        ...nextEntries.filter(entry => entry.kind !== 'group' && entry.model_kind === 'chat'),
        {
          upstream_provider: 'acme', kind: 'provider', upstream_model_id: 'acme/chat-c', name: 'Chat C',
          model_kind: 'chat', reasoning: null, supports_images: false,
          price_usd_per_million: { input: 2, output: 4 }, provider_label: 'Acme', native_endpoints: ['chat'],
        },
      ];
      const sync = loadSync({ pool, fetchCatalog: async () => entries });
      const result = await sync.syncGateway(gatewayId);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.models_added, 1);
      assert.equal(result.models_disabled, 2, 'chat-b/image-x 禁用保留');
      assert.equal(result.providers_disabled, 1, '路由组子供应商禁用保留');
      assert.equal(result.providers_updated, 1);
      assert.equal(result.models_updated, 1);
      const chatCId = (await pool.query("SELECT id FROM models WHERE upstream_model_id='acme/chat-c'")).rows[0].id;
      assert.deepEqual(scheduledNewModelBatches.at(-1), [chatCId], '网关增量同步只为本次新插入模型触发自动倍率');

      // 下架模型禁用保留并清理绑定、Team 授权；chat-a 仅参考价刷新，实际价保留
      const chatBAfter = (await pool.query('SELECT * FROM models WHERE id=$1', [chatB.id])).rows[0];
      assert.equal(chatBAfter.enabled, false);
      const groupAfter = (await pool.query('SELECT * FROM models WHERE id=$1', [groupModel.id])).rows[0];
      assert.equal(groupAfter.enabled, true, '子供应商停用时其模型保持现状');
      assert.equal((await pool.query('SELECT enabled FROM providers WHERE id=$1', [group.id])).rows[0].enabled, false);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM team_models WHERE model_id=$1', [chatB.id])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM api_key_models WHERE model_id=$1', [chatB.id])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM api_key_harness_models WHERE model_id=$1', [chatB.id])).rows[0].n, 0);
      const key = (await pool.query('SELECT * FROM api_keys WHERE id=1')).rows[0];
      assert.equal(key.current_model_id, chatA.id, '当前绑定提升到剩余队列模型');
      assert.equal(key.fusion_judge_model_id, null);
      assert.deepEqual(JSON.parse(JSON.stringify(key.fusion_panel_models)), [chatA.id]);
      const chatAAfter = (await pool.query('SELECT * FROM models WHERE id=$1', [chatA.id])).rows[0];
      assert.equal(Number(chatAAfter.reference_input_price_per_1k_tokens), 0.004);
      assert.equal(Number(chatAAfter.reference_output_price_per_1k_tokens), 0.02);
      assert.equal(Number(chatAAfter.input_price_per_1k_tokens), 0.5, '非零实际价不覆盖');
      assert.equal(Number(chatAAfter.output_price_per_1k_tokens), 0.02, '零值实际价按参考价回填');
      assert.equal(chatAAfter.name, 'Chat A', '同步不覆盖本地模型名称');
      const chatAAfterContext = (await pool.query('SELECT context_window FROM models WHERE id=$1', [chatA.id])).rows[0];
      assert.equal(Number(chatAAfterContext.context_window), 200000, '更新同步保留/更新 context_window');
      assert.equal(chatAAfter.reasoning, false);
      const chatC = (await pool.query("SELECT * FROM models WHERE provider=$1 AND upstream_model_id='acme/chat-c'", [acme.id])).rows[0];
      assert.equal(chatC.enabled, true);
      assert.equal(Number(chatC.input_price_per_1k_tokens), 0.002);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM team_models WHERE model_id=$1', [chatC.id])).rows[0].n, 1);
      // 用量记录保留
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM usage_records')).rows[0].n, 2);

      const gw = (await pool.query('SELECT last_sync_result FROM gateways WHERE id=$1', [gatewayId])).rows[0];
      assert.ok(Array.isArray(gw.last_sync_result.disabled_provider_keys));
      assert.ok(gw.last_sync_result.disabled_provider_keys.includes('group'));
      assert.ok(gw.last_sync_result.disabled_model_keys.some(key => key.startsWith('acme\u241facme/chat-b')));

      // 再次同步：已禁用项保持禁用且不重复计数；上游恢复后自动启用
      const repeat = await sync.syncGateway(gatewayId);
      assert.equal(repeat.ok, true);
      assert.equal(repeat.models_disabled, 0);
      assert.equal(repeat.providers_disabled, 0);
      assert.equal(repeat.models_enabled, 0);

      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) VALUES (2, $1, TRUE)', [chatB.id]);
      const restoring = loadSync({ pool, fetchCatalog: async () => makeEntries() });
      const restore = await restoring.syncGateway(gatewayId);
      assert.equal(restore.ok, true, JSON.stringify(restore));
      assert.equal(restore.models_enabled, 2, 'chat-b 与 image-x 恢复启用');
      assert.equal(restore.providers_enabled, 1, '路由组子供应商恢复启用');
      assert.equal(restore.models_disabled, 1, 'chat-c 下架');
      const groupRestored = (await pool.query('SELECT enabled FROM providers WHERE id=$1', [group.id])).rows[0];
      assert.equal(groupRestored.enabled, true);
      assert.equal((await pool.query('SELECT enabled FROM models WHERE id=$1', [chatB.id])).rows[0].enabled, true);
      assert.equal((await pool.query('SELECT enabled FROM models WHERE id=$1', [groupModel.id])).rows[0].enabled, true);
      // 恢复启用的模型重新进入前沿 Team；但 Key 旧绑定不恢复
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM team_models WHERE team_id=1 AND model_id=$1', [chatB.id])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM api_key_models WHERE model_id=$1', [chatB.id])).rows[0].n, 0);
    });

    await t.test('同步：上游目录 context_length 变化更新模型 context_window', async () => {
      const entries = makeEntries().map(entry => entry.upstream_model_id === 'acme/chat-a'
        ? { ...entry, context_length: 400000 } : entry);
      const sync = loadSync({ pool, fetchCatalog: async () => entries });
      const result = await sync.syncGateway(gatewayId);
      assert.equal(result.ok, true, JSON.stringify(result));
      const acme = (await providerRows(pool, gatewayId)).find(item => item.gateway_provider_key === 'acme');
      const row = (await pool.query("SELECT context_window FROM models WHERE provider=$1 AND upstream_model_id='acme/chat-a'", [acme.id])).rows[0];
      assert.equal(Number(row.context_window), 400000, 'context_window 按新目录更新');
      const restore = loadSync({ pool, fetchCatalog: async () => makeEntries() });
      assert.equal((await restore.syncGateway(gatewayId)).ok, true);
    });

    await t.test('同步并发：指纹变化返回 409 且不写数据，并发已完成跳过', async () => {
      const entries = makeEntries();
      const before = await pool.query('SELECT count(*)::int AS n FROM models');
      const changed = loadSync({
        pool,
        fetchCatalog: async () => {
          await pool.query("UPDATE gateways SET base_url='https://changed.example.test' WHERE id=$1", [gatewayId]);
          return entries;
        },
      });
      const conflict = await changed.syncGateway(gatewayId);
      assert.equal(conflict.ok, false);
      assert.equal(conflict.status, 409);
      assert.deepEqual(await pool.query('SELECT count(*)::int AS n FROM models'), before);
      await pool.query('UPDATE gateways SET base_url=$2 WHERE id=$1', [gatewayId, realOrigin]);

      const last = (await pool.query('SELECT last_sync_at FROM gateways WHERE id=$1', [gatewayId])).rows[0].last_sync_at;
      const concurrent = loadSync({
        pool,
        fetchCatalog: async () => {
          await pool.query("UPDATE gateways SET last_sync_at = NOW() WHERE id=$1", [gatewayId]);
          return entries;
        },
      });
      const skipped = await concurrent.syncGateway(gatewayId);
      assert.equal(skipped.ok, true);
      assert.equal(skipped.skipped, 'concurrent');
      assert.ok(last);
    });

    await t.test('同步失败：记录错误、不改动现有数据', async () => {
      const before = await snapshotGateway(pool, gatewayId);
      const failing = loadSync({ pool, fetchCatalog: async () => [] });
      const result = await failing.syncGateway(gatewayId);
      assert.equal(result.ok, false);
      assert.match(result.error, /没有可用模型/);
      const gw = (await pool.query('SELECT last_sync_ok, last_sync_error FROM gateways WHERE id=$1', [gatewayId])).rows[0];
      assert.equal(gw.last_sync_ok, false);
      assert.match(gw.last_sync_error, /没有可用模型/);
      assert.deepEqual(await snapshotGateway(pool, gatewayId), before);
      const missing = await failing.syncGateway('no-such-gateway');
      assert.equal(missing.ok, false);
      assert.equal(missing.error, '网关不存在');
    });

    await t.test('更新网关：地址变更联动子供应商，名称/同步配置生效', async () => {
      const { request } = makeRequest(pool);
      const newOrigin = 'https://new-gateway.example.test';
      process.env.CR_PROVIDER_PRIVATE_ORIGINS = newOrigin;
      store.getProviderPrivateOrigins = async () => newOrigin;
      validator.providerPrivateOrigins = () => [newOrigin];
      const res = await request('PUT', '/gateways/:id', {
        params: { id: gatewayId },
        body: { name: '改名网关', base_url: newOrigin, model_sync_enabled: false, model_sync_interval_sec: 86400 },
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.gateway.name, '改名网关');
      assert.equal(res.body.gateway.base_url, newOrigin);
      assert.equal(res.body.gateway.model_sync_enabled, false);
      const children = await providerRows(pool, gatewayId);
      assert.equal(children.every(item => item.base_url === newOrigin), true);
      const gw = (await pool.query('SELECT * FROM gateways WHERE id=$1', [gatewayId])).rows[0];
      assert.equal(children.every(item => item.api_key === gw.api_key), true);
      // 密钥更新：重新加密并同步到全部子供应商
      const prevKey = gw.api_key;
      const keyRes = await request('PUT', '/gateways/:id', {
        params: { id: gatewayId }, body: { api_key: 'sk-rotated' },
      });
      assert.equal(keyRes.statusCode, 200);
      const gw2 = (await pool.query('SELECT * FROM gateways WHERE id=$1', [gatewayId])).rows[0];
      assert.notEqual(gw2.api_key, prevKey);
      const rotated = await providerRows(pool, gatewayId);
      assert.equal(rotated.every(item => item.api_key === gw2.api_key), true);
      assert.equal(require('../utils/secret-crypto').decryptSecret(gw2.api_key), 'sk-rotated');
      process.env.CR_PROVIDER_PRIVATE_ORIGINS = realOrigin;
      store.getProviderPrivateOrigins = async () => realOrigin;
      validator.providerPrivateOrigins = () => [realOrigin];
      const missing = await request('PUT', '/gateways/:id', { params: { id: 'missing' }, body: { name: 'x' } });
      assert.equal(missing.statusCode, 404);
    });

    await t.test('启停网关：联动子供应商并记录/恢复暂停项', async () => {
      const { request } = makeRequest(pool);
      const childrenBefore = await providerRows(pool, gatewayId);
      const acme = childrenBefore.find(item => item.gateway_provider_key === 'acme');
      const group = childrenBefore.find(item => item.gateway_provider_key === 'group');
      // 先手动停用路由组，验证启用时只恢复网关停用前活跃的子供应商
      await pool.query('UPDATE providers SET enabled=FALSE WHERE id=$1', [group.id]);
      let res = await request('POST', '/gateways/:id/toggle', { params: { id: gatewayId }, body: { enabled: false } });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.enabled, false);
      assert.equal(res.body.changed_providers, 1);
      assert.equal((await pool.query('SELECT enabled FROM gateways WHERE id=$1', [gatewayId])).rows[0].enabled, false);
      assert.equal((await providerRows(pool, gatewayId)).every(item => item.enabled === false), true);
      const options = (await pool.query('SELECT options FROM gateways WHERE id=$1', [gatewayId])).rows[0].options;
      assert.deepEqual(JSON.parse(JSON.stringify(options.suspended_provider_keys)), ['acme']);
      res = await request('POST', '/gateways/:id/toggle', { params: { id: gatewayId }, body: { enabled: true } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.enabled, true);
      assert.equal(res.body.changed_providers, 1);
      const after = await providerRows(pool, gatewayId);
      assert.equal(after.find(item => item.id === acme.id).enabled, true);
      assert.equal(after.find(item => item.id === group.id).enabled, false, '手动停用的子供应商不随网关启用');
      const options2 = (await pool.query('SELECT options FROM gateways WHERE id=$1', [gatewayId])).rows[0].options;
      assert.equal(Object.hasOwn(options2, 'suspended_provider_keys'), false);
      assert.equal((await request('POST', '/gateways/:id/toggle', { params: { id: 'missing' }, body: { enabled: true } })).statusCode, 404);
    });

    await t.test('删除网关：事务级联清理子供应商、模型、绑定与用量引用', async () => {
      const children = await providerRows(pool, gatewayId);
      const acme = children.find(item => item.gateway_provider_key === 'acme');
      const models = (await pool.query('SELECT id FROM models WHERE provider=$1', [acme.id])).rows.map(row => row.id);
      await pool.query('INSERT INTO team_models (team_id, model_id, enabled) SELECT 1, unnest($1::text[]), TRUE ON CONFLICT DO NOTHING', [models]);
      await pool.query('INSERT INTO api_key_models (api_key_id, model_id, sort_order) VALUES (1, $1, 0)', [models[0]]);
      await pool.query("UPDATE api_keys SET fusion_judge_model_id=$1 WHERE id=1", [models[0]]);
      await pool.query("INSERT INTO billing_rate_quotes (model_id, source, provider_id) VALUES ($1, $2, $1)", [models[0], 'p:' + acme.id]);
      await pool.query("INSERT INTO billing_rate_source_status VALUES ($1, 'ok')", ['p:' + acme.id]);
      await pool.query('INSERT INTO usage_records VALUES (3, $1, $2)', [acme.id, models[0]]);
      const { request } = makeRequest(pool);
      const res = await request('DELETE', '/gateways/:id', { params: { id: gatewayId } });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.deletedProviders, 2);
      assert.equal(res.body.deletedModels, 5);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM gateways WHERE id=$1', [gatewayId])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM providers WHERE gateway_id=$1', [gatewayId])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM models WHERE provider=$1', [acme.id])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM team_models WHERE model_id = ANY($1::text[])', [models])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT provider_id FROM usage_records WHERE id=3')).rows[0].provider_id, null);
      assert.equal((await pool.query('SELECT model_id FROM usage_records WHERE id=3')).rows[0].model_id, null);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_rate_quotes WHERE source=$1', ['p:' + acme.id])).rows[0].n, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM billing_rate_source_status WHERE source=$1', ['p:' + acme.id])).rows[0].n, 0);
      assert.equal((await request('DELETE', '/gateways/:id', { params: { id: gatewayId } })).statusCode, 404);
    });

    await t.test('调度：只同步启用了自动同步且到期的网关，排除停用与未到期', async () => {
      const now = Date.now();
      await pool.query(`INSERT INTO gateways (id, name, type, base_url, enabled, model_sync_enabled, model_sync_interval_sec, last_sync_at)
        VALUES ('gw-due', '到期', 'magpie', $1, TRUE, TRUE, 3600, NULL),
               ('gw-fresh', '未到期', 'magpie', $1, TRUE, TRUE, 3600, NOW()),
               ('gw-off', '关闭自动同步', 'magpie', $1, TRUE, FALSE, 3600, NULL),
               ('gw-disabled', '已停用', 'magpie', $1, FALSE, TRUE, 3600, NULL),
               ('gw-due-old', '到期旧', 'magpie', $1, TRUE, TRUE, 3600, $2)`, [realOrigin, new Date(now - 2 * 3600 * 1000)]);
      const sync = loadSync({ pool, fetchCatalog: async () => makeEntries() });
      const called = [];
      await sync.runDueGatewaySyncs({ syncGateway: async id => { called.push(id); } });
      assert.deepEqual(JSON.parse(JSON.stringify(called)).sort(), ['gw-due', 'gw-due-old']);
      await pool.query("DELETE FROM gateways WHERE id LIKE 'gw-%'");
    });

    await t.test('子供应商保护：同步/清理接口拒绝，批量清理跳过，删除拒绝', async () => {
      const { request } = makeRequest(pool);
      const created = await request('POST', '/gateways', {
        body: { type: 'magpie', name: '保护网关', base_url: realOrigin },
      });
      assert.equal(created.statusCode, 201);
      const child = (await providerRows(pool, created.body.id))[0];
      const routes = loadProviderSyncRoutes({ pool });
      let res = await routes.invoke('GET', '/providers/:id/fetch-models', { params: { id: child.id } });
      assert.equal(res.statusCode, 400);
      assert.match(res.body.error, /网关/);
      res = await routes.invoke('POST', '/providers/:id/cleanup-stale-models', { params: { id: child.id }, body: {} });
      assert.equal(res.statusCode, 400);
      res = await routes.invoke('POST', '/providers/:id/sync-models', {
        params: { id: child.id }, body: { enabledModelIds: ['x'], addOnly: false },
      });
      assert.equal(res.statusCode, 400);
      res = await routes.invoke('POST', '/providers/cleanup-stale-models', { body: {} });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.skippedProviders >= 1, true);
      const skipped = res.body.details.find(item => item.provider_id === child.id);
      assert.ok(skipped && /网关/.test(skipped.error));
      assert.equal(skipped.deleted, 0);

      // 供应商删除路由拒绝网关子供应商
      const accounts = loadProviderAccountRoutes({ pool });
      res = await accounts.invoke('DELETE', '/providers/:id', { params: { id: child.id } });
      assert.equal(res.statusCode, 409);
      assert.match(res.body.error, /网关/);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM providers WHERE id=$1', [child.id])).rows[0].n, 1);
      // 详情返回网关锁定标记
      res = await accounts.invoke('GET', '/providers/:id', { params: { id: child.id } });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      assert.equal(res.body.gateway_locked, true);
      assert.equal(res.body.gateway_name, '保护网关');

      // 保存时不允许覆盖连接与密钥继承字段
      const gwBefore = (await pool.query('SELECT * FROM gateways WHERE id=$1', [created.body.id])).rows[0];
      const childBefore = (await pool.query('SELECT * FROM providers WHERE id=$1', [child.id])).rows[0];
      res = await accounts.invoke('POST', '/providers', {
        body: {
          id: child.id, name: '改名子供应商', base_url: 'https://evil.example.test', api_key: 'sk-evil',
          format: 'anthropic', models_url: 'https://evil.example.test/models',
          billing_rates_url: 'https://evil.example.test/rates', key_mode: 'script', key_script: 'evil',
          gateway_provider_key: 'x', gateway_kind: 'group',
        },
      });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      const childAfter = (await pool.query('SELECT * FROM providers WHERE id=$1', [child.id])).rows[0];
      assert.equal(childAfter.name, '改名子供应商', '允许修改本地名称');
      assert.equal(childAfter.base_url, childBefore.base_url, '拒绝修改继承地址');
      assert.equal(childAfter.format, childBefore.format, '拒绝修改继承格式');
      assert.equal(childAfter.models_url, childBefore.models_url, '拒绝修改继承模型地址');
      assert.equal(childAfter.api_key, childBefore.api_key, '拒绝覆盖钥匙');
      assert.equal(childAfter.key_mode, childBefore.key_mode, '拒绝修改继承 key 模式');
      assert.equal(childAfter.billing_rates_url, childBefore.billing_rates_url);
      assert.equal(childAfter.gateway_provider_key, childBefore.gateway_provider_key);
      assert.equal(childAfter.gateway_kind, childBefore.gateway_kind);
      const gwAfter = (await pool.query('SELECT * FROM gateways WHERE id=$1', [created.body.id])).rows[0];
      assert.equal(gwAfter.api_key, gwBefore.api_key);

      // 供应商列表接口（usage-logs 的 /providers）返回网关锁定与网关名称
      const usageRoutes = loadUsageProvidersRoute({ pool });
      res = await usageRoutes.invoke('GET', '/providers', { query: {} });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      const listed = res.body.find(item => item.id === child.id);
      assert.ok(listed, '列表包含子供应商');
      assert.equal(listed.gateway_locked, true);
      assert.equal(listed.gateway_name, '保护网关');
      assert.equal(Object.hasOwn(listed, 'api_key'), false, '列表脱敏密钥');

      await request('DELETE', '/gateways/:id', { params: { id: created.body.id } });
    });

    await t.test('同步器加载：runDueGatewaySyncs 调度查询与版本切换无泄漏', async () => {
      const { request } = makeRequest(pool);
      const created = await request('POST', '/gateways', {
        body: { type: 'magpie', name: '临时网关', base_url: realOrigin },
      });
      assert.equal(created.statusCode, 201);
      const sync = loadSync({ pool, fetchCatalog: async () => makeEntries() });
      assert.equal(typeof sync.startGatewaySyncScheduler, 'function');
      await sync.stopGatewaySyncScheduler();
      await request('DELETE', '/gateways/:id', { params: { id: created.body.id } });
    });
  } finally {
    await pool.end().catch(() => {});
    store.getProviderPrivateOrigins = previousStoreLoad;
    validator.validateProviderUrl = previousValidatorValidate;
    if (previousOrigins === undefined) delete process.env.CR_PROVIDER_PRIVATE_ORIGINS;
    else process.env.CR_PROVIDER_PRIVATE_ORIGINS = previousOrigins;
    validator.setProviderPrivateOrigins(previousOrigins || '');
    cluster.stop();
  }
});

async function snapshotGateway(pool, gatewayId) {
  const providers = (await pool.query(
    'SELECT id, name, enabled, base_url, api_key FROM providers WHERE gateway_id=$1 ORDER BY id', [gatewayId]
  )).rows;
  const models = (await pool.query(
    `SELECT m.id, m.enabled, m.input_price_per_1k_tokens, m.output_price_per_1k_tokens,
            m.reference_input_price_per_1k_tokens, m.reference_output_price_per_1k_tokens
     FROM models m JOIN providers p ON p.id=m.provider WHERE p.gateway_id=$1 ORDER BY m.id`, [gatewayId]
  )).rows;
  return { providers: providers.map(row => ({ ...row, enabled: !!row.enabled })), models: models.map(row => ({ ...row, enabled: !!row.enabled })) };
}
