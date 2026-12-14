'use strict';

const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');
const { encryptSecret, decryptSecret } = require('../utils/secret-crypto');

const settingsStore = new Map([
  ['billing_rates_enabled', false],
  ['billing_rates_official_bearer_token', encryptSecret('existing-bearer')],
  ['billing_rates_channel_api_key', encryptSecret('existing-api-key')],
]);
const pool = {
  async query(sql, params = []) {
    if (sql.includes('SELECT key,value FROM settings')) {
      return { rows: params[0].filter(key => settingsStore.has(key)).map(key => ({ key, value: settingsStore.get(key) })) };
    }
    if (sql.includes('SELECT value FROM settings')) return { rows: [] };
    if (sql.includes('billing_rate_source_status') || sql.includes('FROM billing_rate_quotes')) return { rows: [] };
    return { rows: [] };
  },
  async connect() {
    return {
      async query(sql, params = []) {
        if (sql.startsWith('INSERT INTO settings')) settingsStore.set(params[0], JSON.parse(params[1]));
        return { rows: [] };
      },
      release() {},
    };
  },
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
    return { readSettings: async () => ({ billing_rates_enabled: false }), refreshConfiguredPriceSources: async () => ({ refreshed: true }) };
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
    let result = await request('PUT', '/billing-rates/settings', { official_url: 'https://official.example/prices', channel_url: '', official_bearer_token: 'new-bearer', channel_api_key: 'new-api-key' });
    assert.equal(result.status, 200);
    assert.equal(decryptSecret(settingsStore.get('billing_rates_official_bearer_token')), 'new-bearer');
    assert.equal(decryptSecret(settingsStore.get('billing_rates_channel_api_key')), 'new-api-key');
    assert.notEqual(settingsStore.get('billing_rates_official_bearer_token'), 'new-bearer');

    result = await request('PUT', '/billing-rates/settings', { official_url: '', channel_url: '', official_auth_type: 'api_key', official_credential: 'replacement-api-key' });
    assert.equal(result.status, 200);
    assert.equal(decryptSecret(settingsStore.get('billing_rates_official_api_key')), 'replacement-api-key');
    assert.equal(settingsStore.get('billing_rates_official_bearer_token'), '');

    result = await request('PUT', '/billing-rates/settings', { official_url: '', channel_url: '', official_bearer_token: '', channel_api_key: '' });
    assert.equal(result.status, 200);
    assert.equal(decryptSecret(settingsStore.get('billing_rates_official_api_key')), 'replacement-api-key');
    assert.equal(decryptSecret(settingsStore.get('billing_rates_channel_api_key')), 'new-api-key');

    result = await request('PUT', '/billing-rates/settings', { official_url: '', channel_url: '', official_auth_type: 'none' });
    assert.equal(result.status, 200);
    assert.equal(settingsStore.get('billing_rates_official_api_key'), '');

    for (const url of ['https://prices.example/quotes?key=secret', 'ftp://prices.example/quotes', 'https://user:pass@prices.example/quotes']) {
      result = await request('PUT', '/billing-rates/settings', { official_url: url, channel_url: '' });
      assert.equal(result.status, 400, `must reject ${url}`);
    }

    result = await request('GET', '/billing-rates');
    assert.equal(result.status, 200);
    const serialized = JSON.stringify(result.body);
    for (const secret of ['replacement-api-key', 'new-bearer', 'new-api-key', 'aesgcm:']) assert.equal(serialized.includes(secret), false);
    assert.equal(result.body.settings.official_bearer_token_set, false);
    assert.equal(result.body.settings.channel_api_key_set, true);

    for (const body of [{ key: 'billing_rates_official_bearer_token', value: 'plaintext' }, { billing_rates_channel_api_key: 'plaintext' }]) {
      result = await request('PUT', '/settings', body);
      assert.equal(result.status, 400);
    }
    console.log('BILLING_RATE_CREDENTIALS_ROUTE_OK');
  } finally {
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
