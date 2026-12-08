#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const rootDir = path.join(__dirname, '..');

function createHostStub() {
  const attrs = new Map();
  const classes = new Set();
  return {
    tagName: 'DIV',
    dataset: {},
    style: { setProperty() {} },
    hidden: false,
    _innerHTML: '',
    classList: {
      add: (...n) => n.forEach(x => classes.add(x)),
      toggle: (n, f) => (f === undefined ? !classes.has(n) : !!f) ? classes.add(n) : classes.delete(n),
      contains: n => classes.has(n)
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: k => attrs.get(k) ?? null,
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll: () => [],
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 0, width: 900, top: 0 }),
    set innerHTML(v) { this._innerHTML = String(v); },
    get innerHTML() { return this._innerHTML; }
  };
}

test('PageFilterBar: 支持 sticky=false、hideSearch、date-range 字段与别名导出', () => {
  const host = createHostStub();
  const context = {
    window: {
      location: { hash: '#stats?days=custom&start=2026-12-01&end=2026-12-08' },
      history: { replaceState: (_s, _t, h) => { context.window.location.hash = h; } },
      addEventListener() {},
      removeEventListener() {}
    },
    URLSearchParams,
    setTimeout,
    clearTimeout
  };
  context.window.window = context.window;
  vm.runInNewContext(fs.readFileSync(path.join(rootDir, 'public/js/shared/model-library-filter-bar.js'), 'utf8'), context);

  assert.equal(context.window.PageFilterBar, context.window.ModelLibraryFilterBar);
  const bar = new context.window.PageFilterBar({
    container: host,
    sticky: false,
    hideSearch: true,
    hashPrefix: '#stats',
    defaults: { days: '30', start: '', end: '', model_id: '' },
    quickChips: [{ id: 'c', key: 'days', value: 'custom', label: '自定义' }],
    advancedFields: [
      { key: 'model_id', label: '模型', allLabel: '全部模型' },
      { type: 'date-range', key: 'range', startKey: 'start', endKey: 'end', label: '日期范围', visible: s => s.days === 'custom' }
    ]
  });

  bar.mount();
  assert.equal(bar.getState().days, 'custom');
  assert.equal(bar.getState().start, '2026-12-01');
  assert.equal(bar.getState().end, '2026-12-08');
  assert.doesNotMatch(host.innerHTML, /ml-filter-sticky-sentinel/);
  assert.doesNotMatch(host.innerHTML, /data-ml-filter="q"/);
  assert.match(host.innerHTML, /data-ml-filter="start"/);
  assert.match(host.innerHTML, /data-ml-filter="end"/);
  bar.destroy();
});

test('操作日志后端: 支持 q / status / start / end 筛选与 ILIKE 转义', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('COUNT(*)')) return { rows: [{ count: 1 }] };
      return { rows: [{ id: 1, action: 'api_key.create', status: 200 }] };
    }
  };
  let handler;
  const source = fs.readFileSync(path.join(rootDir, 'server/routes/user/audit.js'), 'utf8');
  vm.runInNewContext(source, {
    require: (id) => {
      if (id === 'express') return { Router: () => ({ get(_p, _auth, fn) { handler = fn; } }) };
      if (id.includes('database')) return { pool };
      if (id.includes('auth')) return { requireAuth: () => {}, requireProviderAccessContext: () => {} };
      if (id.includes('logger')) return { error() {} };
      throw new Error(id);
    },
    module: { exports: {} }
  });

  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { this.data = d; } };
  await handler({
    authUser: { id: 9 },
    query: { q: '100%_test', status: 'error', start: '2026-12-01', end: '2026-12-08', resource_type: 'api_key' }
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.data.total, 1);
  assert.match(calls[0].sql, /status >= 400/);
  assert.match(calls[0].sql, /created_at >= \$\d+::date/);
  assert.ok(calls[0].params.includes('%100\\%\\_test%'));
});

test('排行榜后端: 支持 days=all 与用户名搜索 q', async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('FROM users u')) {
        return { rows: [{ user_id: 1, username: 'alice', total_requests: '5', total_tokens: '100', total_points: '1.5', balance: '10' }] };
      }
      return { rows: [{ user_id: 1, total_prompt: '100', total_cached: '50' }] };
    }
  };
  const routes = {};
  const source = fs.readFileSync(path.join(rootDir, 'server/routes/user/usage-logs.js'), 'utf8');
  vm.runInNewContext(source, {
    require: (id) => {
      if (id === 'express') return { Router: () => ({ get(p, _auth, fn) { routes[p] = fn; } }) };
      if (id.includes('database')) return { pool };
      if (id.includes('auth')) return { requireAuth: () => {}, requireProviderAccessContext: () => {} };
      if (id.includes('logger')) return { error() {} };
      return {};
    },
    module: { exports: {} }
  });

  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(d) { this.data = d; } };
  await routes['/leaderboard']({ authUser: { id: 1 }, query: { days: 'all', q: 'ali_ce', sort: 'tokens' } }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.data.leaderboard.length, 1);
  assert.doesNotMatch(calls[0].sql, /NOW\(\) -/);
  assert.ok(calls[0].params.includes('%ali\\_ce%'));
});
