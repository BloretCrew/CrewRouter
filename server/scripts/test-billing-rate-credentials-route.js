'use strict';

// Route regression for automatic billing settings after price sources moved to
// per-provider catalogs. Old global source/credential keys must stay rejected.
const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');

const settingsStore = new Map([
  ['billing_rates_enabled', false],
  ['billing_rates_official_bearer_token', 'legacy-secret'],
  ['billing_rates_channel_api_key', 'legacy-secret'],
  ['billing_rates_pending_preview', { generated_at: 'old-preview', models: [] }],
]);
const statements = [];
const poolQueries = [];
let disableModelCalls = 0;
const fixtureQuotes = Array.from({ length: 25 }, (_, index) => ({
  model_id: `fixture-model-${index + 1}`,
  model_name: `Fixture Model ${index + 1}`,
  source: 'p:1',
  upstream_model_id: `fixture-upstream-${index + 1}`,
  currency: 'USD',
  unit: 'per_million_tokens',
  input_price: 1,
  output_price: 2,
  cached_input_price: null,
  image_input_price: null,
  fetched_at: '2026-12-17T00:00:00.000Z',
  source_status: 'ok',
  source_error: null,
  provider_name: 'Fixture Provider',
  provider_id: 1,
  eligible_for_fit: true,
  exchange_rate: 7,
}));
const fixturePreviewModels = Array.from({ length: 25 }, (_, index) => ({
  model_id: `fixture-model-${index + 1}`,
  name: `Fixture Model ${index + 1}`,
  status: 'ready',
}));
const client = {
  async query(sql, params = []) {
    statements.push(sql);
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('SELECT value FROM settings')) return { rows: [] };
    if (sql.includes('INSERT INTO settings')) {
      if (params.length === 2) settingsStore.set(params[0], JSON.parse(params[1]));
      else if (sql.includes('billing_rates_enabled')) settingsStore.set('billing_rates_enabled', params.length ? JSON.parse(params[0]) : false);
      else if (sql.includes('billing_rates_pending_preview')) settingsStore.set('billing_rates_pending_preview', params.length ? JSON.parse(params[0]) : null);
    }
    if (sql.includes('UPDATE models SET automatic_billing_rates_enabled=FALSE')) disableModelCalls += 1;
    return { rows: [] };
  },
  release() {},
};
const pool = {
  async query(sql, params = []) {
    statements.push(sql);
    poolQueries.push({ sql, params: [...params] });
    if (/SELECT key,\s*value FROM settings/.test(sql)) {
      return { rows: params[0].filter(key => settingsStore.has(key)).map(key => ({ key, value: settingsStore.get(key) })) };
    }
    if (/SELECT value FROM settings/.test(sql)) return { rows: [] };
    if (sql.includes('SELECT COUNT(*)::int AS count FROM billing_rate_quotes')) return { rows: [{ count: 25 }] };
    if (sql.includes('FROM billing_rate_quotes') && sql.includes('LIMIT $1 OFFSET $2')) {
      const [limit, offset] = params;
      return { rows: fixtureQuotes.slice(offset, offset + limit) };
    }
    if (sql.includes('billing_rate_source_status') || sql.includes('FROM billing_rate_quotes')) return { rows: [] };
    return { rows: [] };
  },
  async connect() { return client; },
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === '../../models/database' && parent?.filename.endsWith('/routes/admin/settings.js')) return { pool };
  if (request === '../../middleware/auth' && parent?.filename.endsWith('/routes/admin/settings.js')) {
    const pass = (_req, _res, next) => next();
    return { requireAuth: pass, requireAdmin: pass, requireProviderManager: pass };
  }
  if (request === '../../utils/audit-log' && parent?.filename.endsWith('/routes/admin/settings.js')) {
    return { ACTIONS: { ADMIN_SETTINGS: 'admin_settings' }, logAction: async () => {}, auditMiddleware: () => (_req, _res, next) => next() };
  }
  if (request === '../../utils/automatic-billing-rates' && parent?.filename.endsWith('/routes/admin/settings.js')) {
    return {
      readSettings: async () => ({
        billing_rates_enabled: settingsStore.get('billing_rates_enabled') === true,
        billing_rates_pending_preview: settingsStore.get('billing_rates_pending_preview') || null,
      }),
      refreshConfiguredPriceSources: async () => ({ modelCount: 0, updatedSources: [], rates: {}, multipliersUpdated: false, failedSources: [] }),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const router = require('../routes/admin/settings');
Module._load = originalLoad;
const app = express();
app.use(express.json());
app.use('/api/admin', router);
const server = app.listen(0);

async function request(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path}`, {
    method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

(async () => {
  try {
    let result = await request('GET', '/billing-rates');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.settings, {
      enabled: false, interval_days: 7, max_change_percent: 10, window_days: 30,
    });
    assert.deepEqual(result.body.sources, []);
    assert.deepEqual(result.body.quotes, []);
    assert.deepEqual(result.body.pending_preview, { generated_at: 'old-preview', models: [] });
    assert.equal(Object.prototype.hasOwnProperty.call(result.body.settings, 'official_url'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(result.body.settings, 'channel_url'), false);

    poolQueries.length = 0;
    result = await request('GET', '/billing-rates?view=quotes&page_size=100&page=1');
    assert.equal(result.status, 200);
    assert.equal(result.body.quotes.length, 20);
    assert.deepEqual(result.body.pagination, { page: 1, page_size: 20, total: 25, total_pages: 2 });
    let quoteQuery = poolQueries.find(query => query.sql.includes('FROM billing_rate_quotes') && query.sql.includes('LIMIT $1 OFFSET $2'));
    assert.deepEqual(quoteQuery.params, [20, 0]);

    result = await request('GET', '/billing-rates?view=quotes&page_size=100&page=2');
    assert.equal(result.status, 200);
    assert.equal(result.body.quotes.length, 5);
    assert.deepEqual(result.body.pagination, { page: 2, page_size: 20, total: 25, total_pages: 2 });
    quoteQuery = [...poolQueries].reverse().find(query => query.sql.includes('FROM billing_rate_quotes') && query.sql.includes('LIMIT $1 OFFSET $2'));
    assert.deepEqual(quoteQuery.params, [20, 20]);

    settingsStore.set('billing_rates_pending_preview', {
      generated_at: 'fixture-preview',
      models: fixturePreviewModels,
    });
    result = await request('GET', '/billing-rates?view=summary&page_size=100');
    assert.equal(result.status, 200);
    assert.equal(result.body.pending_preview.model_count, 25);
    assert.equal(result.body.quote_count, 25);

    result = await request('GET', '/billing-rates?view=preview&page_size=100&page=1');
    assert.equal(result.status, 200);
    assert.equal(result.body.pending_preview.models.length, 20);
    assert.deepEqual(result.body.pagination, { page: 1, page_size: 20, total: 25, total_pages: 2 });

    result = await request('GET', '/billing-rates?view=preview&page_size=100&page=2');
    assert.equal(result.status, 200);
    assert.equal(result.body.pending_preview.models.length, 5);
    assert.deepEqual(result.body.pagination, { page: 2, page_size: 20, total: 25, total_pages: 2 });

    result = await request('PUT', '/billing-rates/settings', { enabled: false });
    assert.equal(result.status, 200);
    assert.equal(settingsStore.get('billing_rates_enabled'), false);
    assert.equal(settingsStore.get('billing_rates_pending_preview'), null);
    assert.ok(disableModelCalls >= 1, 'disabling clears automatic_billing_rates_enabled on models');
    assert.ok(statements.some(sql => sql.includes('SELECT pg_advisory_xact_lock')));

    result = await request('PUT', '/billing-rates/settings', { enabled: true });
    assert.equal(result.status, 409);
    assert.match(result.body.error, /预览/);
    assert.equal(settingsStore.get('billing_rates_enabled'), false);

    const disableCallsBefore = disableModelCalls;
    result = await request('POST', '/billing-rates/disable');
    assert.equal(result.status, 200);
    assert.equal(settingsStore.get('billing_rates_enabled'), false);
    assert.ok(disableModelCalls > disableCallsBefore);

    for (const body of [
      { key: 'billing_rates_official_bearer_token', value: 'plaintext' },
      { billing_rates_channel_api_key: 'plaintext' },
      { key: 'billing_rates_enabled', value: true },
      { billing_rates_enabled: true },
      { key: 'billing_rates_interval_days', value: 1 },
      { key: 'billing_rates_pending_preview', value: { generated_at: 'forged', models: [] } },
    ]) {
      result = await request('PUT', '/settings', body);
      assert.equal(result.status, 400);
      assert.match(result.body.error, /价格源|自动倍率/);
    }
    assert.equal(settingsStore.get('billing_rates_enabled'), false);
    console.log('BILLING_RATE_CREDENTIALS_ROUTE_OK');
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
