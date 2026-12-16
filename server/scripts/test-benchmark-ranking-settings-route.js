'use strict';

// Regression tests for the database-backed benchmark sync settings route.
const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');
const { decryptSecret } = require('../utils/secret-crypto');

const settingsRows = new Map();

const pool = {
  async query(sql, params = []) {
    if (/SELECT value FROM settings/.test(sql)) {
      const row = settingsRows.get(params[0]);
      return { rows: row === undefined ? [] : [{ value: row }] };
    }
    if (/INSERT INTO settings/.test(sql)) {
      settingsRows.set(params[0], params[1]);
      return { rowCount: 1, rows: [] };
    }
    return { rows: [] };
  },
};

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === '../../models/database' && parent?.filename.endsWith('/routes/admin/benchmark-ranking-settings.js')) {
    return { pool };
  }
  if (request === '../models/database' && parent?.filename.endsWith('/utils/benchmark-ranking-config.js')) {
    return { pool };
  }
  if (request === '../../middleware/auth' && (parent?.filename.endsWith('/routes/admin/benchmark-ranking-settings.js')
      || parent?.filename.endsWith('/middleware/auth.js'))) {
    const pass = (_req, _res, next) => next();
    return { requireAuth: pass, requireAdmin: pass };
  }
  if (request === '../../utils/audit-log' && parent?.filename.endsWith('/routes/admin/benchmark-ranking-settings.js')) {
    return {
      ACTIONS: { ADMIN_SETTINGS: 'admin_settings' },
      auditMiddleware: () => (_req, _res, next) => next(),
    };
  }
  if (request === './url-validator' && parent?.filename.endsWith('/utils/benchmark-ranking-config.js')) {
    return {
      async validateUrl(value) {
        const parsed = new URL(value);
        if (parsed.hostname === 'localhost' || parsed.hostname.endsWith('.local')) {
          return { ok: false, error: '不允许请求内网地址' };
        }
        return { ok: true, url: parsed };
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const router = require('../routes/admin/benchmark-ranking-settings');

const app = express();
app.use(express.json());
app.use('/api/admin', router);
const server = app.listen(0);

async function request(method, path, body) {
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/admin${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

(async () => {
  try {
    let result = await request('GET', '/benchmark-rankings');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, {
      hasApiKey: false,
      apiKey: '',
      baseUrl: 'https://artificialanalysis.ai',
      dataset: 'lmarena-ai/leaderboard-dataset',
      arenaConfigs: ['webdev'],
      source: 'default',
    });

    const rawSecret = 'aa-secret-abc123';
    result = await request('PUT', '/benchmark-rankings', {
      apiKey: rawSecret,
      baseUrl: 'https://example.com',
      dataset: 'org/ranking-dataset',
      arenaConfigs: ['webdev', 'Agent'],
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.hasApiKey, true);
    assert.equal(result.body.apiKey, '********');
    assert.equal(result.body.baseUrl, 'https://example.com');
    assert.deepEqual(result.body.arenaConfigs, ['webdev', 'agent']);
    const stored = JSON.parse(settingsRows.get('benchmark_rankings'));
    assert.match(stored.apiKey, /^aesgcm:/);
    assert.equal(decryptSecret(stored.apiKey), rawSecret);
    assert.equal(JSON.stringify(stored).includes(rawSecret), false);

    result = await request('PUT', '/benchmark-rankings', { baseUrl: 'https://example.org' });
    assert.equal(result.status, 200);
    assert.equal(result.body.hasApiKey, true);
    assert.equal(decryptSecret(JSON.parse(settingsRows.get('benchmark_rankings')).apiKey), rawSecret);

    result = await request('PUT', '/benchmark-rankings', { clearApiKey: true });
    assert.equal(result.status, 200);
    assert.equal(result.body.hasApiKey, false);
    assert.equal(result.body.apiKey, '');
    assert.equal(JSON.parse(settingsRows.get('benchmark_rankings')).apiKey, '');

    for (const body of [
      { baseUrl: 'not-a-url' },
      { baseUrl: 'https://localhost' },
      { baseUrl: 'https://example.com/path' },
      { arenaConfigs: [] },
      { arenaConfigs: ['webdev', 'bad config'] },
      { dataset: 'not-a-dataset' },
    ]) {
      result = await request('PUT', '/benchmark-rankings', body);
      assert.equal(result.status, 400);
      assert.ok(result.body.error);
    }

    // Environment variables must not override database settings or the defaults.
    process.env.ARTIFICIAL_ANALYSIS_API_KEY = 'env-only-secret';
    process.env.CR_ARTIFICIAL_ANALYSIS_API_KEY = 'env-only-secret';
    settingsRows.clear();
    result = await request('GET', '/benchmark-rankings');
    assert.equal(result.status, 200);
    assert.equal(result.body.hasApiKey, false);
    assert.equal(result.body.apiKey, '');
    assert.equal(result.body.source, 'default');
    delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
    delete process.env.CR_ARTIFICIAL_ANALYSIS_API_KEY;

    console.log('BENCHMARK_RANKING_SETTINGS_ROUTE_OK');
  } finally {
    server.close();
    Module._load = originalLoad;
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
