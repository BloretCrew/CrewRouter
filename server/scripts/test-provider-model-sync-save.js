'use strict';
// Drives the real POST /providers handler (pre-split source) against an isolated
// PostgreSQL cluster: asserts explicit-only overwrite semantics for model sync fields.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const { createIsolatedPostgres } = require('./test-support/isolated-postgres');

test('供应商保存按显式传入覆盖模型同步字段，列表查询返回新字段', async () => {
  const cluster = createIsolatedPostgres('provider-model-sync-save');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE providers (
        id text PRIMARY KEY, name text, base_url text, api_key text, api_keys jsonb,
        api_key_select_mode varchar(20), format text, enabled boolean, grp text, models_url text,
        quota_enabled boolean, quota_mode varchar(32), notes text, key_mode varchar(20), key_script text,
        key_refresh_interval integer, proxy_enabled boolean, proxy_mode varchar(20), proxy_url text,
        proxy_use_system boolean, content_type_mode varchar(20), forward_headers boolean,
        test_user_agent text, ark_access_key text, ark_secret_key text, ark_region varchar(64),
        ark_service varchar(64), ark_usage_action varchar(64), ark_usage_params jsonb,
        quota_schedule_enabled boolean, quota_schedule_interval integer, quota_script text,
        cpa_management_url text, cpa_management_key text, endpoints jsonb,
        model_sync_enabled boolean DEFAULT FALSE, models_dev_provider_id varchar(200) DEFAULT '',
        billing_rates_url varchar(1000) NOT NULL DEFAULT '',
        model_sync_last_checked_at timestamptz, model_sync_last_ok boolean,
        model_sync_last_result jsonb, model_sync_last_error text,
        created_by integer
      )`);
    // Route's compat ALTERs reference tables it may touch; keep them no-op safe.
    await pool.query(`ALTER TABLE providers DROP COLUMN IF EXISTS api_key_select_mode`);
    await pool.query(`ALTER TABLE providers ADD COLUMN api_key_select_mode varchar(20)`);

    // Bind the real database pool into the handler's vm context.
    const source = require('./test-support/router-source').read('routes/admin.js');
    const start = source.indexOf("router.post('/providers'");
    const routeText = source.slice(start, source.indexOf('\n});', start) + 4);
    let run;
    vm.runInNewContext(routeText, {
      router: { post(_path, ...callbacks) { run = callbacks.at(-1); } },
      pool, crypto,
      requireAuth() {}, requireProviderManager() {},
      auditMiddleware: () => () => {}, ACTIONS: {},
      Logger: { info() {}, error() {}, warn() {} },
      encryptSecret: v => `enc:${v}`,
      normalizeKeysInput: (apiKeys, apiKey) => {
        if (Array.isArray(apiKeys) && apiKeys.length) return apiKeys.map(k => ({ key: String(k.key ?? k), weight: 1 }));
        if (apiKey) return [{ key: String(apiKey), weight: 1 }];
        return null;
      },
      toStorageFields: entries => ({ api_key: entries[0]?.key || '', api_keys: entries.map(e => ({ key: e.key, weight: 1 })) }),
      normalizeProviderKeyEntries: () => [],
      normalizeProviderEndpoints: () => [],
      normalizeEndpointsInput: () => ({ ok: true, endpoints: [] }),
      normalizeTestUserAgent: () => '',
      normalizeQuotaScheduleInterval: value => {
        const n = parseInt(value, 10);
        return [600, 1800, 3600, 7200, 21600, 43200, 86400].includes(n) ? n : 3600;
      },
      ensureKeyModeColumn: async () => {},
      keyRefresher: { registerProvider() {} },
      URL, validateUrl: async () => ({ ok: true }), validateProviderUrl: async () => ({ ok: true }),
    });
    const call = body => new Promise((resolve, reject) => {
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(payload) { resolve({ statusCode: this.statusCode, body: payload }); },
      };
      run({ body, params: {} }, res).catch(reject);
    });
    const read = async id => (await pool.query(
      'SELECT model_sync_enabled, models_dev_provider_id, model_sync_last_ok, billing_rates_url FROM providers WHERE id=$1', [id]
    )).rows[0];

    const base = { id: 'p-save', name: '保存测试', base_url: 'https://example.test/v1', api_key: 'sk-test', format: 'openai' };
    let result = await call({ ...base, model_sync_enabled: true, models_dev_provider_id: '  anthropic  ' });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.deepEqual(await read('p-save'), { model_sync_enabled: true, models_dev_provider_id: 'anthropic', model_sync_last_ok: null, billing_rates_url: '' });

    result = await call({ ...base, billing_rates_url: 'https://prices.example/catalog.json' });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.equal((await read('p-save')).billing_rates_url, 'https://prices.example/catalog.json');

    // 未显式传入：保留旧值
    result = await call({ ...base, name: '改名' });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.deepEqual(await read('p-save'), { model_sync_enabled: true, models_dev_provider_id: 'anthropic', model_sync_last_ok: null, billing_rates_url: 'https://prices.example/catalog.json' });

    // 显式传入 false/空串：按传入值覆盖
    result = await call({ ...base, model_sync_enabled: false, models_dev_provider_id: '' });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.deepEqual(await read('p-save'), { model_sync_enabled: false, models_dev_provider_id: '', model_sync_last_ok: null, billing_rates_url: 'https://prices.example/catalog.json' });
    result = await call({ ...base, billing_rates_url: '' });
    assert.equal(result.statusCode, 200, JSON.stringify(result.body));
    assert.equal((await read('p-save')).billing_rates_url, '');

    // 列表查询（p.*）必须带出新字段
    const listRow = (await pool.query('SELECT p.* FROM providers p WHERE p.id=$1', ['p-save'])).rows[0];
    for (const key of ['model_sync_enabled', 'models_dev_provider_id', 'model_sync_last_checked_at', 'model_sync_last_ok', 'model_sync_last_result', 'model_sync_last_error']) {
      assert.ok(Object.prototype.hasOwnProperty.call(listRow, key), `list must expose ${key}`);
    }
    assert.equal(listRow.model_sync_enabled, false);
    console.log('SAVE_ROUTE_EXPLICIT_OVERWRITE_OK');
    console.log('LIST_P_STAR_EXPOSES_SYNC_FIELDS_OK');
  } finally {
    await pool.end();
    cluster.stop();
  }
});

test('供应商列表接口返回模型同步字段并脱敏密钥', async () => {
  const cluster = createIsolatedPostgres('provider-model-sync-list');
  const pool = new Pool({ ...cluster.connection, max: 4 });
  try {
    await cluster.assertIsolation(pool);
    await pool.query(`
      CREATE TABLE providers (
        id text PRIMARY KEY, name text, base_url text, api_key text, api_keys jsonb, format text, enabled boolean,
        created_by integer, model_sync_enabled boolean, models_dev_provider_id varchar(200),
        model_sync_last_checked_at timestamptz, model_sync_last_ok boolean,
        model_sync_last_result jsonb, model_sync_last_error text
      );
      CREATE TABLE users (id integer PRIMARY KEY, username text);
      CREATE TABLE provider_tags (id integer PRIMARY KEY, name text, color text);
      CREATE TABLE provider_tag_assignments (provider_id text, tag_id integer);
      INSERT INTO providers VALUES
        ('p-list','清单','https://list.test/v1','sk-secret',NULL,'openai',TRUE,NULL,
         TRUE,'acme',NOW(),TRUE,'{"added":2,"disabled":1,"upstream_count":9}',NULL);
    `);
    const source = require('./test-support/router-source').read('routes/admin.js');
    const start = source.indexOf("router.get('/providers',");
    assert.ok(start >= 0, 'GET /providers must exist');
    let run;
    vm.runInNewContext(source.slice(start, source.indexOf('\n});', start) + 4), {
      router: { get(_path, ...callbacks) { run = callbacks.at(-1); } },
      pool,
      requireAuth() {}, requireProviderManager() {},
      ensureKeyModeColumn: async () => {},
      Logger: { warn() {}, error() {} },
      countProviderApiKeys: require('../utils/provider-keys').countProviderApiKeys,
      getApiKeySelectMode: require('../utils/provider-keys').getApiKeySelectMode,
      normalizeProviderEndpoints: require('../utils/provider-endpoints').normalizeProviderEndpoints,
      countProviderEndpoints: require('../utils/provider-endpoints').countProviderEndpoints,
    });
    const response = await new Promise((resolve, reject) => {
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        json(body) { resolve({ statusCode: this.statusCode, body }); },
      };
      run({ query: { page: '1', limit: '50' } }, res).catch(reject);
    });
    assert.equal(response.statusCode, 200, JSON.stringify(response.body));
    const item = response.body.items[0];
    for (const key of ['model_sync_enabled', 'models_dev_provider_id', 'model_sync_last_checked_at', 'model_sync_last_ok', 'model_sync_last_result', 'model_sync_last_error']) {
      assert.ok(Object.prototype.hasOwnProperty.call(item, key), `列表项缺少 ${key}`);
    }
    assert.equal(item.model_sync_enabled, true);
    assert.equal(item.models_dev_provider_id, 'acme');
    assert.equal(item.model_sync_last_result.disabled, 1);
    assert.equal(item.api_key, undefined, '列表不返回明文密钥');
    assert.equal(item.api_keys, undefined, '列表不返回密钥数组');
    console.log('LIST_ROUTE_MODEL_SYNC_FIELDS_OK');
  } finally {
    await pool.end();
    cluster.stop();
  }
});
