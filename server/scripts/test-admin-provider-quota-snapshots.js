'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const routesDir = path.resolve(__dirname, '../routes');
const logger = { error() {}, warn() {}, info() {} };

function loadRoutes({ providers = [], failQuery = false } = {}) {
  const routes = [];
  const queries = [];
  let quotaQueryCalls = 0;
  const pool = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('FROM provider_quota_account_providers')) return { rows: [{ last_valid_at: '2026-12-27T08:00:00Z' }] };
      if (sql.startsWith('SELECT id, name, quota_last_ok') && sql.includes('WHERE id = $1')) {
        const found = providers.find(p => p.id === params[0]);
        return { rows: found ? [{ id: found.id, name: found.name, quota_last_ok: found.afterOk ?? true, quota_last_result: found.afterResult || found.quota_last_result, quota_last_checked_at: '2026-12-27T09:00:00Z' }] : [] };
      }
      if (sql.includes('FROM providers WHERE enabled = TRUE AND quota_enabled = TRUE')) {
        return { rows: sql.startsWith('SELECT *') ? providers : providers.map(p => ({ id: p.id, name: p.name, quota_last_ok: p.quota_last_ok, quota_last_result: p.quota_last_result, quota_last_checked_at: p.quota_last_checked_at })) };
      }
      return { rows: [] };
    }
  };
  const requireAuth = (req, res, next) => next();
  const requireProviderManager = (req, res, next) => next();
  const context = {
    module: { exports: {} },
    console, process, setTimeout, clearTimeout,
    require(name) {
      if (name === 'express') return { Router: () => ({ get: (route, ...handlers) => routes.push({ method: 'get', route, handlers }), post: (route, ...handlers) => routes.push({ method: 'post', route, handlers }) }) };
      if (name === '../../models/database') return { pool };
      if (name === '../../middleware/auth') return { requireAuth, requireAdmin: (req, res, next) => next(), requireProviderManager };
      if (name === '../../logger') return logger;
      if (name === '../../utils/provider-quota') return {
        generateDefaultQuotaScript: () => '',
        queryProviderQuota: async () => ({}),
        queryProviderQuotaPerKey: async provider => {
          quotaQueryCalls++;
          if (failQuery) throw new Error('upstream failed');
          provider.quota_last_ok = true;
          provider.quota_last_result = JSON.stringify({ unit: 'balance', remaining: 80, total: 100 });
          return { ok: true, remaining: 80 };
        },
        saveQuotaSnapshot: async () => ({ recorded: true }),
        normalizeQuotaScheduleInterval: v => v
      };
      throw new Error(`unexpected require: ${name}`);
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(routesDir, 'admin/provider-quota-script.js'), 'utf8'), context);
  return { routes, queries, get quotaQueryCalls() { return quotaQueryCalls; }, requireAuth, requireProviderManager, async call(method, route, req = {}) {
    const entry = routes.find(r => r.method === method && r.route === route);
    assert.ok(entry, `${method} ${route} 路由已注册`);
    const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(data) { this.body = data; return this; } };
    for (const handler of entry.handlers) await handler({ ...req }, res, () => {});
    return res;
  } };
}

const sample = {
  id: 'p1', name: 'Alpha', quota_last_ok: true,
  quota_last_result: JSON.stringify({ unit: 'percent', periods: [{ key: 'monthly', label: '每月', percent: 42.4 }], keys: [{ ok: true, label: 'K1' }], aggregated: { remaining: 58 } }),
  quota_last_checked_at: '2026-12-27T08:00:00Z'
};

test('admin quota snapshot routes use providerManager permission and mount before /providers/:id', () => {
  const source = fs.readFileSync(path.join(routesDir, 'admin.js'), 'utf8');
  assert.ok(source.indexOf("require('./admin/provider-quota-script')") < source.indexOf("require('./admin/provider-accounts')"), '额度路由必须先于 /providers/:id 挂载');

  const f = loadRoutes({ providers: [sample] });
  for (const [method, route] of [['get', '/providers/quota'], ['post', '/providers/quota/refresh']]) {
    const entry = f.routes.find(r => r.method === method && r.route === route);
    assert.ok(entry.handlers[0] === f.requireAuth && entry.handlers[1] === f.requireProviderManager);
  }
});

test('GET /providers/quota returns console-compatible cached snapshot cards without calling upstream', async () => {
  const f = loadRoutes({ providers: [sample] });
  const res = await f.call('get', '/providers/quota');
  assert.equal(res.statusCode, 200);
  assert.equal(f.quotaQueryCalls, 0, '读取缓存不得实时调用上游');
  assert.equal(res.body.providers.length, 1);
  const card = res.body.providers[0];
  assert.equal(card.id, 'p1');
  assert.equal(card.name, 'Alpha');
  assert.equal(card.quota.periods[0].percent, 42.4);
  assert.equal(card.keys.length, 1);
  assert.equal(card.aggregated.remaining, 58);
  assert.equal(card.status, 'success');
  assert.equal(card.cached, true);
  assert.equal(card.last_valid_at, '2026-12-27T08:00:00Z');
});

test('POST /providers/quota/refresh refreshes upstream and returns both summary counts and snapshots', async () => {
  const f = loadRoutes({ providers: [{ ...sample, afterResult: JSON.stringify({ periods: [{ key: 'monthly', label: '每月', percent: 66 }] }) }] });
  const res = await f.call('post', '/providers/quota/refresh');
  assert.equal(res.statusCode, 200);
  assert.equal(f.quotaQueryCalls, 1);
  assert.equal(res.body.total, 1);
  assert.equal(res.body.failed, 0);
  assert.equal(res.body.providers.length, 1);
  assert.equal(res.body.providers[0].cached, false);
  assert.equal(res.body.providers[0].quota.periods[0].percent, 66);
  assert.equal(res.body.providers[0].history.recorded, true);
});

test('POST /providers/quota/refresh keeps failed/total stats and safe failure snapshots when upstream fails', async () => {
  const f = loadRoutes({ providers: [sample], failQuery: true });
  const res = await f.call('post', '/providers/quota/refresh');
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.failed, 1);
  assert.equal(res.body.total, 1);
  assert.equal(res.body.providers[0].status, 'failed');
  assert.ok(res.body.providers[0].error);
});
